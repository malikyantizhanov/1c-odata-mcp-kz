import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import { ODataError } from "./errors.js";
import { guidValue, isEmptyReferenceValue, isReferenceType, sameRef } from "./guid.js";
import { buildQuery, odataGuid } from "./query.js";
import { subcontoKinds } from "./subconto-kinds.js";

const SLOT = /^Субконто(Затрат(?:НДС)?|Доходов|Расходов|Себестоимости)(БУ|НУ)([1-9]\d*)$/u;
const COLLECTION = /^Collection\(StandardODATA\.(.+)_RowType\)$/;
const catalog = /^Catalog_[\p{L}\p{N}_]+$/u;
const canonical = (v: unknown) =>
  String(v ?? "")
    .trim()
    .replace(/^StandardODATA\./, "");

/** Поле аналитики строки: СубконтоЗатратБУ1, СубконтоДоходовНУ2. */
export const isDimension = (key: string): boolean => SLOT.test(key);

/** Счёт той же строки, который задаёт вид аналитики поля. */
export function dimensionAccount(
  key: string,
  navigations: EntityMeta["navigations"] | undefined,
): { field: string; book: string; chart: string; number: number } | undefined {
  const match = SLOT.exec(key);
  if (!match) return undefined;
  const [, family, book, num] = match;
  const name = "Счет" + family + book;
  return {
    field: name + "_Key",
    book: book!,
    chart:
      canonical(navigations?.find((n) => n.name === name)?.toType) ||
      (book === "БУ" ? "ChartOfAccounts_Типовой" : "ChartOfAccounts_Налоговый"),
    number: Number(num),
  };
}

/** Справочники аналитики поля по её счёту. undefined — счёт или его аналитика не читаются. */
export async function dimensionCatalogs(
  conn: Connection,
  account: { chart: string; number: number },
  accountRef: string,
): Promise<{ code: string; kind: string; catalogs: string[] } | undefined> {
  const published = await conn.available();
  if (!published.has(account.chart)) return undefined;
  const row = await conn.client.getEntity(
    account.chart +
      "(" +
      odataGuid(accountRef) +
      ")" +
      buildQuery({ select: ["Ref_Key", "Code", "ExtDimensionTypes"] }),
  );
  const slots = Array.isArray(row.ExtDimensionTypes) ? (row.ExtDimensionTypes as ODataEntity[]) : [];
  const slot = slots.find((d, i) => Number(d.LineNumber ?? i + 1) === account.number);
  const kind = (await subcontoKinds(conn)).get(String(slot?.ExtDimensionType_Key ?? "").toLowerCase());
  if (!kind) return undefined;
  return {
    code: String(row.Code ?? ""),
    kind: kind.name,
    catalogs: kind.types.map(canonical).filter((t) => catalog.test(t) && published.has(t)),
  };
}

export const touchesDimensions = (row: ODataEntity) =>
  Object.keys(row).some(
    (key) =>
      SLOT.test(key.replace(/_Type$/, "")) ||
      /^Счет(?:Затрат(?:НДС)?|Доходов|Расходов|Себестоимости)(?:БУ|НУ)_Key$/u.test(key),
  );

/**
 * Edm.String и парный _Type могут описывать и ссылку, и значение перечисления.
 * Уточняем допустимые варианты по счёту строки и ValueType выбранного вида субконто.
 * Не приписываем неопубликованному виду свойства другой конфигурации.
 */
export async function assertDocumentDimensions(
  conn: Connection,
  entities: Map<string, EntityMeta>,
  entitySet: string,
  data: ODataEntity,
  context: ODataEntity = {},
): Promise<void> {
  if (!entitySet.startsWith("Document_") || typeof conn.available !== "function") return;
  const org = guidValue(data.Организация_Key ?? context.Организация_Key);
  const cache = new Map<string, Promise<ODataEntity>>();
  const read = (set: string, ref: string, columns: string[]) => {
    const key = set + ":" + ref;
    const hit = cache.get(key);
    if (hit) return hit;
    const props = entities.get(set)?.properties ?? [];
    const select = columns.filter((c) => props.some((p) => p.name === c));
    const call = conn.client.getEntity(set + "(" + odataGuid(ref) + ")" + buildQuery({ select }));
    cache.set(key, call);
    return call;
  };
  async function validate(row: ODataEntity, schema: EntityMeta | undefined, prefix: string) {
    for (const [key, value] of Object.entries(row)) {
      const own = dimensionAccount(key, schema?.navigations);
      if (!own || isEmptyReferenceValue(value) || value === undefined) continue;
      const { chart, book, number: num } = own;
      const ref = guidValue(row[own.field]);
      if (!ref || isEmptyReferenceValue(ref)) continue;
      if (
        !/^ChartOfAccounts_[\p{L}\p{N}_]+$/u.test(chart) ||
        !entities.get(chart)?.properties.some((p) => p.name === "ExtDimensionTypes")
      )
        continue;
      const published = await conn.available();
      if (!published.has(chart)) continue;
      const param = prefix + key;
      const reject = (what: string, hint: string, allowedValues: string[] = []) => {
        throw new ProblemError({
          code: "invalid_value",
          what,
          hint,
          param,
          allowedValues,
          status: 422,
          useTool: "read.accounting.get_account",
        });
      };
      const account = await read(chart, ref, [
        "Ref_Key",
        "Code",
        "ExtDimensionTypes",
        "DeletionMark",
        "ЗапретитьИспользоватьВПроводках",
      ]);
      if (account.DeletionMark === true || account.ЗапретитьИспользоватьВПроводках === true)
        reject(param + ": выбран недоступный счёт.", "Укажите действующий счёт или субсчёт.");
      const dims = account.ExtDimensionTypes;
      if (!Array.isArray(dims)) continue;
      const slot = dims.find((d: ODataEntity, i: number) => Number(d.LineNumber ?? i + 1) === num);
      const title = param + ", счёт " + String(account.Code ?? book);
      if (!slot) reject(title + ": такого номера субконто нет.", "Уточните состав аналитики счёта.");
      const kind = (await subcontoKinds(conn)).get(String(slot.ExtDimensionType_Key ?? "").toLowerCase());
      if (!kind?.types.length) continue;
      const type = canonical(row[key + "_Type"]);
      const types = kind.types.map(canonical);
      const names = types.map((t) => "StandardODATA." + t);
      const label = title + " («" + kind.name + "»)";
      const hint =
        "Выберите значение по видам субконто счёта. Для ссылки найдите действующий элемент и передайте его Ref_Key и соответствующий тип.";
      if (type && !types.includes(type))
        reject(label + ": тип " + type + " не подходит. Допустимы " + types.join(", ") + ".", hint, names);
      const id = guidValue(value);
      if (!id && (type ? isReferenceType(type) : types.every(isReferenceType)))
        reject(label + ": нужна ссылка на элемент справочника, а не текст или категория.", hint, names);
      const concrete = type || (types.length === 1 ? types[0] : undefined);
      if (!concrete || !id || !catalog.test(concrete) || !published.has(concrete) || !entities.has(concrete))
        continue;
      const target = entities.get(concrete)!;
      const ownerOrg = target.navigations?.some(
        (n) => n.name === "Owner" && canonical(n.toType) === "Catalog_Организации",
      );
      let record: ODataEntity;
      try {
        record = await read(concrete, id, [
          "Ref_Key",
          "DeletionMark",
          "IsFolder",
          "Организация_Key",
          ...(ownerOrg ? ["Owner_Key"] : []),
        ]);
      } catch (e) {
        if (e instanceof ODataError && e.kind === "not_found")
          reject(label + ": ссылка в выбранном справочнике не найдена.", hint, names);
        throw e;
      }
      if (!sameRef(record.Ref_Key, id) || record.DeletionMark === true || record.IsFolder === true)
        reject(label + ": элемент не найден, является группой или помечен на удаление.", hint, names);
      const owner = record.Организация_Key ?? (ownerOrg ? record.Owner_Key : undefined);
      if (org && guidValue(owner) && !isEmptyReferenceValue(owner) && !sameRef(owner, org))
        reject(label + ": элемент принадлежит другой организации.", hint, names);
    }
  }
  const em = entities.get(entitySet);
  await validate(data, em, "");
  for (const [name, rows] of Object.entries(data)) {
    if (!Array.isArray(rows)) continue;
    const tp = em?.properties.find((p) => p.name === name)?.type ?? "";
    const meta = entities.get(COLLECTION.exec(tp)?.[1] ?? entitySet + "_" + name);
    for (const [i, row] of rows.entries())
      if (row && typeof row === "object") await validate(row, meta, name + "[" + (i + 1) + "].");
  }
}
