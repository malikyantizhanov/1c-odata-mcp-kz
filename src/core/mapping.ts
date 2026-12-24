import { externalDate } from "./bank-dates.js";
import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { EMPTY_GUID, guidValue } from "../odata/guid.js";
import { nameKey, nameSimilarity } from "../odata/name-match.js";
import type { ODataEntity } from "../types/odata.js";
import { fromReadable, type Loose, type NamedCosts } from "../tools/readable-write.js";
import { getResource, resourceForEntitySet, resourceType } from "./registry/index.js";
import type { FieldSpec, ResourceDef } from "./registry/types.js";
import { firstPresent } from "./query.js";

/**
 * Маппинг полей (DECISIONS #5): в ответе общие поля на английском (id, number, date, organization, counterparty,
 * contract, amount, currency, vat, posted, deleted…), прочие реквизиты — именами 1С в `attributes`, табличные части —
 * в `tables`. Ссылка — `{id, type}` (type — путь ресурса), составное поле — ещё `onecType`. На входе записи — те же
 * английские имена, их синонимы, имена 1С; что исправлено — в warnings (autocorrected).
 */

/** Служебные поля OData, которых нет в ответе. */
const SERVICE = new Set(["odata.metadata", "odata.etag", "odata.type"]);

export interface ApiRef {
  id: string;
  type?: string;
  onecType?: string;
}

/** Реквизит 1С для общего поля у этого объекта (по $metadata; метаданных нет — по строке). */
export function onecFieldOf(
  spec: FieldSpec,
  props: ReadonlySet<string>,
  row?: ODataEntity,
): string | undefined {
  return firstPresent(spec.onec, props) ?? (row ? spec.onec.find((c) => Object.hasOwn(row, c)) : undefined);
}

/** Тип ссылки (путь ресурса) по типу 1С «StandardODATA.Catalog_Контрагенты». */
export function refTypeOf(onecType: unknown): string | undefined {
  if (typeof onecType !== "string") return undefined;
  const r = resourceForEntitySet(onecType.replace(/^StandardODATA\./, ""));
  return r ? resourceType(r) : undefined;
}

function refValue(spec: FieldSpec, value: unknown, typeValue: unknown): ApiRef | null | unknown {
  const guid = guidValue(value);
  if (!guid) return value === "" || value === null || value === undefined ? null : value;
  if (guid === EMPTY_GUID) return null;
  const onecType = typeof typeValue === "string" ? typeValue.replace(/^StandardODATA\./, "") : undefined;
  const target = onecType ? refTypeOf(onecType) : spec.ref ? resourceTypeOf(spec.ref) : undefined;
  return { id: guid, ...(target ? { type: target } : {}), ...(onecType ? { onecType } : {}) };
}

const resourceTypeOf = (name: string): string | undefined => {
  const r = getResource(name);
  return r ? resourceType(r) : undefined;
};

/**
 * Строка 1С → объект API. tables — табличные части (массивы) именами 1С; limitRows — сколько строк части отдать
 * (остальное — `tablesTruncated`).
 */
export function toApi(
  r: ResourceDef,
  row: ODataEntity,
  props: ReadonlySet<string>,
  opts: { limitRows?: number } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const used = new Set<string>();
  for (const spec of r.fields) {
    const field = onecFieldOf(spec, props, row);
    if (!field || !Object.hasOwn(row, field)) continue;
    if (!spec.preserveAttribute) used.add(field);
    if (spec.name === "incomingDate" && spec.preserveAttribute && !externalDate(row[field])) continue;
    const typeField = field.endsWith("_Key") ? undefined : `${field}_Type`;
    if (typeField) used.add(typeField);
    const value = row[field];
    if (spec.type === "month" && !/^\d{4}-\d{2}/.test(String(value ?? "").replace(/^0001-.*/, ""))) continue;
    out[spec.name] =
      spec.type === "ref"
        ? refValue(spec, value, typeField ? row[typeField] : undefined)
        : spec.type === "month"
          ? String(value).slice(0, 7)
          : value;
  }
  const etag = (row as Record<string, unknown>)["odata.etag"];
  if (out.version === undefined && typeof etag === "string") out.version = etag;
  const attributes: Record<string, unknown> = {};
  const tables: Record<string, unknown[]> = {};
  const truncated: Record<string, number> = {};
  for (const [k, v] of Object.entries(row)) {
    if (used.has(k) || SERVICE.has(k) || k.startsWith("odata.") || k.endsWith("@odata.navigationLinkUrl"))
      continue;
    if (Array.isArray(v)) {
      const limit = opts.limitRows ?? v.length;
      tables[k] = v.slice(0, limit);
      if (v.length > limit) truncated[k] = v.length;
    } else attributes[k] = v;
  }
  if (Object.keys(attributes).length) out.attributes = attributes;
  if (Object.keys(tables).length) out.tables = tables;
  if (Object.keys(truncated).length) out.tablesTruncated = truncated;
  return out;
}

/** Общее поле ресурса по имени или синониму входа. */
export function fieldSpecOf(r: ResourceDef, key: string): FieldSpec | undefined {
  const k = nameKey(key);
  return (
    r.fields.find((f) => nameKey(f.name) === k) ??
    r.fields.find((f) => f.aliases.some((a) => nameKey(a) === k))
  );
}

export interface WriteWarning {
  code: string;
  param?: string;
  from?: unknown;
  to?: unknown;
  detail?: string;
}

/** Поле только для чтения (id, posted, deleted, version): 422 — меняются действиями, а не записью полей. */
export function readOnlyFieldError(key: string, spec: FieldSpec): ProblemError {
  return new ProblemError({
    code: "read_only_field",
    what: `Поле «${key}» нельзя записать напрямую.`,
    hint:
      spec.name === "posted"
        ? "Проведение — POST …/actions/post, отмена — …/actions/unpost."
        : spec.name === "deleted"
          ? "Пометка на удаление — DELETE, снять — POST …/actions/restore."
          : "Служебное поле (id, version) задаёт 1С.",
    param: key,
    status: 422,
  });
}

/** Ссылка на входе: GUID, {id, type|onecType}, {id, name} → значение для fromReadable ({guid, type}). */
function refInput(value: unknown): Loose {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value))
    return value as Loose;
  const o = value as Record<string, unknown>;
  const id = o.id ?? o.guid ?? o.ref;
  const typePath = typeof o.type === "string" ? o.type : undefined;
  const onecType =
    typeof o.onecType === "string"
      ? o.onecType
      : typePath
        ? (getResourceByType(typePath)?.onecNames[0] ?? (typePath.includes("_") ? typePath : undefined))
        : undefined;
  if (typePath && !onecType)
    throw new ProblemError({
      code: "invalid_value",
      what: `Тип ссылки «${typePath}» не найден в реестре.`,
      hint: "Передайте type как путь ресурса (catalogs/counterparties) или onecType (Catalog_Контрагенты).",
      param: "type",
      status: 422,
    });
  return {
    ...(typeof id === "string" ? { guid: id } : {}),
    ...(typeof o.name === "string" ? { name: o.name } : {}),
    ...(typeof o.code === "string" ? { code: o.code } : {}),
    ...(onecType ? { type: onecType } : {}),
  };
}

const getResourceByType = (path: string): ResourceDef | undefined => {
  const name =
    path
      .replace(/^\/?v1\//, "")
      .split("/")
      .pop() ?? "";
  return getResource(name);
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

export interface OnecBody {
  fields: Record<string, unknown>;
  tables: Record<string, Array<Record<string, unknown>>>;
}

/** Display aliases use a calendar day. Native fields can round-trip a 1C timestamp unchanged. */
function assertBankNumberValue(specName: string, key: string, value: unknown): void {
  if (specName === "incomingNumber") {
    if (value === null) return;
    if (typeof value !== "string")
      throw new ProblemError({
        code: "invalid_value",
        what: `Поле «${key}» — строка (нули и префиксы значимы: «0123» ≠ «123»).`,
        hint: "Передайте номер строкой, например «0123».",
        param: key,
        status: 422,
      });
    return;
  }
  if (specName === "incomingDate") {
    if (value === null) return;
    const nativeDate = key === "ДатаВходящегоДокумента" || key === "attributes.ДатаВходящегоДокумента";
    if (typeof value !== "string" || !externalDate(value) || (!nativeDate && value.length !== 10))
      throw new ProblemError({
        code: "invalid_value",
        what: `Поле «${key}» — дата ISO «YYYY-MM-DD», например «2026-11-10».`,
        hint: "Передайте дату строкой «YYYY-MM-DD», например «2026-11-10».",
        param: key,
        status: 422,
      });
  }
}

/**
 * Тело записи API → реквизиты 1С. Общие английские поля и их синонимы, блоки `attributes` и `tables` (имена 1С),
 * имена 1С на верхнем уровне; ссылки — GUID, `{id,type}` или название (ищется в справочнике, как в
 * write.document.create_document). Только-чтение поля (id, posted, deleted, version) — 422 read_only_field:
 * они меняются действиями. Неизвестное поле — 422 unknown_field с подсказкой.
 */
export async function toOnec(
  conn: Connection,
  r: ResourceDef,
  entitySet: string,
  body: Record<string, unknown>,
  opts: { editing: boolean; costs?: "return" },
): Promise<OnecBody & { warnings: WriteWarning[]; costs?: NamedCosts }> {
  const meta = await conn.getMetadata();
  const em = meta.entities.get(entitySet) ?? { entitySet, properties: [], navigations: [] };
  const props = new Set(em.properties.map((p) => p.name));
  const warnings: WriteWarning[] = [];
  const fields: Record<string, Loose> = {};
  const tables: Record<string, Array<Record<string, Loose>>> = {};
  const put = (name: string, value: Loose, from: string) => {
    if (Object.hasOwn(fields, name) && JSON.stringify(fields[name]) !== JSON.stringify(value))
      throw new ProblemError({
        code: "conflicting_params",
        what: `Поле ${name} задано дважды по-разному (в т.ч. через «${from}»).`,
        param: from,
        status: 422,
      });
    fields[name] = value;
  };
  for (const [key, value] of Object.entries(body)) {
    if (key === "attributes" && isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) {
        // Служебное поле нельзя пронести через attributes в обход проверки ниже: Posted извне — отказ,
        // сервер выставляет его сам (prepareCreate) или действиями post/unpost.
        const attrSpec = fieldSpecOf(r, k);
        if (attrSpec?.readOnly) throw readOnlyFieldError(k, attrSpec);
        if (attrSpec && (attrSpec.name === "incomingNumber" || attrSpec.name === "incomingDate"))
          assertBankNumberValue(attrSpec.name, `attributes.${k}`, v);
        put(k, v as Loose, `attributes.${k}`);
      }
      continue;
    }
    if (key === "tables" && isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) {
        if (!Array.isArray(v))
          throw new ProblemError({
            code: "invalid_value",
            what: `tables.${k}: ожидается массив строк.`,
            param: `tables.${k}`,
            status: 422,
          });
        tables[k] = v as Array<Record<string, Loose>>;
      }
      continue;
    }
    const spec = fieldSpecOf(r, key);
    if (spec) {
      if (spec.readOnly) throw readOnlyFieldError(key, spec);
      const onec = onecFieldOf(spec, props);
      if (!onec)
        throw new ProblemError({
          code: "unknown_field",
          what: `Поле «${key}» (${spec.onec.join(" / ")}) отсутствует у ${entitySet}.`,
          hint: `Поля объекта — GET /v1/schema/${r.name}.`,
          param: key,
          status: 422,
        });
      if (key !== spec.name)
        warnings.push({
          code: "autocorrected",
          param: key,
          from: key,
          to: spec.name,
          detail: `Поле «${key}» принято как «${spec.name}» (${onec}).`,
        });
      const base = onec.replace(/_Key$/, "");
      if (spec.name === "incomingNumber" || spec.name === "incomingDate")
        assertBankNumberValue(spec.name, key, value);
      const month = spec.type === "month" && typeof value === "string" && /^\d{4}-\d{2}$/.test(value);
      put(
        base,
        spec.type === "ref" ? refInput(value) : month ? `${value}-01T00:00:00` : (value as Loose),
        key,
      );
      continue;
    }
    if (Array.isArray(value) && value.every(isPlainObject)) {
      tables[key] = value as Array<Record<string, Loose>>;
      continue;
    }
    put(key, isPlainObject(value) ? refInput(value) : (value as Loose), key);
  }
  const converted = await fromReadable(conn, em, fields, tables, opts.editing, {
    unknownFields: "keep",
    ...(opts.costs ? { costs: opts.costs } : {}),
  });
  // Проверка имён: всё, что не узнали словари, должно быть реквизитом объекта (иначе 1С ответит 400 без подсказки).
  if (props.size) {
    const known = (n: string) => props.has(n) || props.has(`${n}_Key`);
    const writable = [...props].filter((p) => !p.endsWith("_Type") && !SERVICE_WRITE.has(p));
    for (const name of Object.keys(converted.fields))
      if (!known(name) && !(name.endsWith("_Type") && props.has(name))) throw unknownField(name, writable, r);
    for (const name of Object.keys(converted.tables)) {
      const type = em.properties.find((p) => p.name === name)?.type ?? "";
      if (!props.has(name) || (type && !type.startsWith("Collection(")))
        throw unknownField(
          name,
          em.properties.filter((p) => (p.type ?? "").startsWith("Collection(")).map((p) => p.name),
          r,
          "tables",
        );
    }
  }
  return {
    fields: converted.fields,
    tables: converted.tables,
    warnings,
    ...(converted.costs ? { costs: converted.costs } : {}),
  };
}

/** Служебные реквизиты, которые запись не задаёт. */
export const SERVICE_WRITE = new Set([
  "Ref_Key",
  "DataVersion",
  "Posted",
  "DeletionMark",
  "Predefined",
  "PredefinedDataName",
  "IsFolder",
  "LineNumber",
]);

/** 422 unknown_field с ближайшим именем; where — fields (шапка), tables или columns (колонки строки части). */
export function unknownField(
  name: string,
  allowed: string[],
  r: ResourceDef,
  where: "fields" | "tables" | "columns" = "fields",
): ProblemError {
  const best = allowed
    .map((a) => ({ a, s: nameSimilarity(name, a) }))
    .sort((x, y) => y.s - x.s)
    .find((x) => x.s >= 0.6)?.a;
  return new ProblemError({
    code: "unknown_field",
    what:
      where === "columns"
        ? `Колонки «${name}» нет в табличной части.`
        : `${where === "tables" ? "Табличной части" : "Поля"} «${name}» нет у объекта.`,
    hint: `${best ? `Возможно, «${best}». ` : ""}Поля — GET /v1/schema/${r.name}.`,
    param: name,
    allowedValues: allowed.slice(0, 200),
    ...(best ? { suggestion: best } : {}),
    status: 422,
  });
}
