import {
  SntForm,
  sntAnswers,
  seriesExample,
  seriesOptions,
  catalogField,
  lineTariff,
  lineOrigin,
} from "./snt-questions.js";
import { editSaleDraft, saleChanges } from "./snt-sale-edits.js";
import { currencyByRef } from "./currency-kz.js";
import { buyerContract, saleSource } from "./import-state.js";
import { numericSntNumber, sntNumberConflict } from "../odata/snt-series.js";
import { continuousSntNumbers, importTool } from "./import-goods.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import { ODataError } from "../odata/errors.js";
import { vatKey, vatPercent, isWithoutVat, vatRateRefs } from "./write-kz.js";
import { fetchAll, fetchByKeys } from "../odata/pagination.js";
import { requireEntity } from "../odata/publication.js";
import { and, buildQuery, cmp, odataGuid, or } from "../odata/query.js";
import { createResultSchema } from "../schemas/output.js";
import type { ODataEntity } from "../types/odata.js";
import { databaseField, dateField, ok } from "./_shared.js";
import { fitToMetadata } from "./esf-create.js";
import { formatNumber, planEsfNumber, splitNumber } from "./esf-fill.js";
import { confirmField, createOrPreview, stripForCopy } from "./write.js";
import { docDate, kzNow } from "../odata/kz-time.js";

/** Черновик по реализации: реквизиты текущей отгрузки сверяются с 1С, недостающие поля заполняет бухгалтер. */

export const SNT = "Document_СНТ";
const SALE = "Document_РеализацияТоваровУслуг";
const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
const GUID = z.string().regex(/^\{?[0-9a-fA-F-]{36}\}?$/, "Ref_Key — GUID");
const guidOf = (s: string) => s.replace(/[{}']/g, "").toLowerCase();
const isRef = (v: unknown): v is string => typeof v === "string" && v !== "" && v !== EMPTY_GUID;
const same = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
const money = (v: unknown) => Math.round(Number(v ?? 0) * 100) / 100;
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const day = (v: unknown) => str(v).slice(0, 10);

function contractDay(value: unknown) {
  const iso = str(value)
    .replace(/^(\d{2})\.(\d{2})\.(\d{4})$/, "$3-$2-$1")
    .replace(/T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/, "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || iso.startsWith("0001")) return "";
  const date = new Date(iso + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso) ? iso : "";
}

/** СНТ, по которым новую по тому же основанию не создаём (живые): всё, кроме отозванных, аннулированных и ошибочных. */
export const DEAD_STATUSES = new Set(["Отозван", "Аннулирован", "Ошибочный"]);
/** Образец — исходящая СНТ, принятая ИС или черновик: её реквизиты проверены (ошибочная — нет). */
export const SAMPLE_STATUSES = new Set(["Подтвержден", "НеПросмотрен", "Доставленный", "Черновик"]);
/** Поля обмена с ИС ЭСФ и прошлого состояния — в новый черновик не переносим. */
export const SNT_EXCHANGE_FIELDS = [
  "Идентификатор",
  "РегистрационныйНомерИСЭСФ",
  "ДатаРегистрацииИСЭСФ",
  "ДатаОтзыва",
  "Причина",
  "НомерСНТ",
  "Статус",
  "Состояние",
  "Комментарий",
];
const EXCHANGE_PREFIXES = ["ЭЦП", "ДатаПодпис", "ДатаПодтвержд"];

export async function getDoc(
  conn: Connection,
  set: string,
  ref: string,
  label: string,
): Promise<ODataEntity> {
  try {
    return await conn.client.getEntity(`${set}(guid'${guidOf(ref)}')${buildQuery({})}`);
  } catch (e) {
    if (e instanceof ODataError && e.kind === "not_found")
      throw new InputError(`${label} ${ref} не найден в базе.`);
    throw e;
  }
}

/** НомерСНТ нового черновика — в формате образца: как номер документа без префикса или коротким числом. */
export function sntNumberLike(sample: ODataEntity, number: string): string | undefined {
  const was = str(sample["НомерСНТ"]);
  const sampleNo = splitNumber(sample["Number"]);
  const next = splitNumber(number);
  if (!was || !sampleNo || !next) return undefined;
  const sampleDigits = str(sample["Number"]).slice(sampleNo.prefix.length);
  if (was === sampleDigits) return number.slice(next.prefix.length);
  if (/^\d+$/.test(was) && Number(was) === sampleNo.value) return String(next.value);
  return undefined;
}

/** В некоторых публикациях фильтр по составному типу основания возвращает пустую выборку. */
export async function sntsOnBases(conn: Connection, set: string, bases: Set<string>) {
  const select = [
    "Ref_Key",
    "Number",
    "НомерСНТ",
    "Date",
    "Статус",
    "DeletionMark",
    "ВидОперации",
    "ВидВвоза",
    "Направление",
    "Организация_Key",
    "Контрагент_Key",
    "ДокументОснование",
    "ДокументОснование_Type",
  ];
  const load = async (filter?: string) => {
    const matched: ODataEntity[] = [];
    const top = conn.behavior.pageSize;
    for (let skip = 0; ; skip += top) {
      const { value } = await conn.client.getCollection(
        SNT + buildQuery({ filter, select, orderby: "Ref_Key", top, skip }),
      );
      matched.push(
        ...value.filter((r) => bases.has(guidOf(str(r.ДокументОснование))) && r.Направление === "Исходящий"),
      );
      if (value.length < top) return matched;
    }
  };
  let linked: ODataEntity[] = [];
  try {
    linked = await load(
      or(...[...bases].map((ref) => "ДокументОснование eq cast(" + odataGuid(ref) + ", '" + set + "')")),
    );
  } catch (error) {
    if (!(
      error instanceof ODataError &&
      (error.kind === "bad_request" || error.kind === "server" || error.status === 500)
    ))
      throw error;
  }
  if (bases.size > 1 || !linked.some((r) => !r.DeletionMark)) {
    // Даже ошибочные организация или контрагент в шапке не снимают связь с основанием.
    const fallback = await load();
    linked = [...new Map([...linked, ...fallback].map((r) => [r.Ref_Key, r])).values()];
  }
  return linked;
}

export async function planSntNumber(
  conn: Connection,
  date: string,
  org: string,
  sample: ODataEntity,
  identity: string[],
  source = identity,
) {
  const planned = await planEsfNumber(conn, SNT, date, org);
  const parts = splitNumber(planned.number);
  if (!parts) throw new InputError("Уточните серию и номер СНТ.");
  const { occupied, reserved } = await conn.client.pendingSntNumbers(org, date.slice(0, 4), identity, source);
  if (
    reserved?.Number &&
    reserved.НомерСНТ &&
    !occupied.has(numericSntNumber(reserved.НомерСНТ)) &&
    !(await sntNumberConflict(conn.client, {
      Организация_Key: org,
      Date: date,
      Number: reserved.Number,
      НомерСНТ: reserved.НомерСНТ,
    }))
  )
    return { ...planned, number: reserved.Number, short: reserved.НомерСНТ };
  for (let n = parts.value; Number.isSafeInteger(n); n++) {
    const number = formatNumber(parts.prefix, n, parts.width);
    const short = sntNumberLike(sample, number);
    if (!short) throw new InputError("Уточните формат короткого номера СНТ по образцу.");
    if (
      !occupied.has(numericSntNumber(short)) &&
      !(await sntNumberConflict(conn.client, {
        Организация_Key: org,
        Date: date,
        Number: number,
        НомерСНТ: short,
      }))
    )
      return { ...planned, number, short };
  }
  throw new InputError("Уточните серию номера СНТ.");
}

/** Порядок строк в двух разделах может отличаться от реализации; каждое вхождение товара учитывается отдельно. */
async function saleDifference(
  conn: Connection,
  sale: ODataEntity,
  snt: ODataEntity,
  answers: Record<string, string>,
): Promise<string | undefined> {
  for (const role of ["Поставщик", "Получатель", "Грузоотправитель", "Грузополучатель"]) {
    const ref = sale[role + "_Key"] || sale[role];
    if (
      (isRef(ref) && !same(ref, snt[role])) ||
      ["Наименование", "Идентификатор", "_Type"].some(
        (suffix) => str(sale[role + suffix]) && str(sale[role + suffix]) !== str(snt[role + suffix]),
      )
    )
      return (
        "СНТ № " +
        (snt.НомерСНТ || snt.Number) +
        " и реализация имеют разные реквизиты стороны «" +
        role +
        "». Сверьте получателя и отправителя."
      );
  }
  for (const field of ["АдресДоставки", "АдресОтправки"]) {
    const expected = answers["snt." + field] || str(sale[field]);
    if (expected && expected !== str(snt[field]))
      return (
        "Адрес в СНТ № " +
        (snt.НомерСНТ || snt.Number) +
        " расходится с реализацией. Сверьте поле «" +
        field +
        "»."
      );
  }
  const goods = (sale.Товары ?? []) as ODataEntity[];
  const actual = ["ТоварыВС", "ТоварыЭкспортныйКонтроль", "Товары"].flatMap(
    (section) => (snt[section] ?? []) as ODataEntity[],
  );
  const refs = [...goods, ...actual].map((r) => r.СтавкаНДС_Key).filter(isRef);
  const rates = new Map(
    (await fetchByKeys(conn.client, "Catalog_СтавкиНДС", refs)).rows.map((r) => [
      str(r.Ref_Key),
      vatKey(str(r.Description)),
    ]),
  );
  const { items, contract } = await saleSource(
    conn.client,
    sale,
    goods.map((g) => g.Номенклатура_Key),
    sale.ДоговорКонтрагента_Key,
  );
  const agreedDate = contractDay(contract?.ДатаДоговора) || contractDay(answers["snt.contractDate"]);
  if (
    !same(sale.ДоговорКонтрагента_Key, snt.ДоговорПоставки_Key) ||
    (str(contract?.НомерДоговора) && str(contract?.НомерДоговора) !== str(snt.ДоговорПоставкиНомер)) ||
    (agreedDate && agreedDate !== day(snt.ДоговорПоставкиДата))
  )
    return "Договор существующей СНТ расходится с договором реализации. Сверьте номер и дату.";
  const tariffs = new Map(items.map((r) => [guidOf(str(r.Ref_Key)), str(r.КодТНВЭД)]));
  const baseUnits = new Map(
    items.map((item) => [guidOf(str(item.Ref_Key)), str(item.БазоваяЕдиницаИзмерения_Key)]),
  );
  const knownUnits = new Set(
    goods
      .filter((g) => isRef(g.ЕдиницаИзмерения_Key) || isRef(baseUnits.get(guidOf(str(g.Номенклатура_Key)))))
      .map((g) => guidOf(str(g.Номенклатура_Key))),
  );
  const expectedTariffs = goods.map((g, i) => {
    const ref = guidOf(str(g.Номенклатура_Key));
    return answers["snt.line." + (i + 1) + "." + ref + ".tariff"] || tariffs.get(ref);
  });
  const knownTariffs = new Set(
    goods.filter((_, i) => expectedTariffs[i]).map((g) => guidOf(str(g.Номенклатура_Key))),
  );
  const signature = (row: ODataEntity, basis: boolean, index: number) => {
    const item = guidOf(str(basis ? row.Номенклатура_Key : row.Товар));
    const base = baseUnits.get(item);
    const unit = str(row.ЕдиницаИзмерения_Key);
    const factor = Number((basis ? row.Коэффициент : row.КоэффициентПересчета) ?? 1);
    const measured = basis && !row.keepUnit && base && factor !== 1 ? base : unit || base;

    const vat = money(row.СуммаНДС);
    const sum = money(row.Сумма);
    const net = basis ? money(sale.СуммаВключаетНДС ? sum - vat : sum) : money(row.СуммаБезНалогов);
    return JSON.stringify([
      item,
      knownTariffs.has(item) ? (basis ? expectedTariffs[index] : str(row.КодТНВЭД)) : "",
      Number(row.ВесНетто || 0),
      Number(row.ВесБрутто || 0),
      knownUnits.has(item) ? measured : "",
      Number(row.Количество) * factor,
      net,
      vat,
      basis ? money(net + vat) : sum,
      sale.УчитыватьНДС === false
        ? basis || isWithoutVat(rates.get(str(row.СтавкаНДС_Key)) ?? "")
        : str(row.СтавкаНДС_Key),
      basis
        ? sale.УчитыватьНДС === false ||
          isWithoutVat(rates.get(str(row.СтавкаНДС_Key)) ?? "") ||
          row.БезНДС === true
        : row.БезНДС === true,
      basis
        ? sale.УчитыватьНДС === false
          ? 0
          : vatPercent(rates.get(str(row.СтавкаНДС_Key)) ?? "") || Number(row.СтавкаНДСЧисло ?? 0)
        : Number(row.СтавкаНДСЧисло ?? 0),
    ]);
  };
  const remaining = [...actual];
  for (const [index, row] of goods.entries()) {
    const item = guidOf(str(row.Номенклатура_Key));
    const expected = answers["snt.line." + (index + 1) + "." + item + ".origin"];
    if (!expected) continue;
    const match = remaining.findIndex(
      (candidate) =>
        str(candidate.ПризнакПроисхождения) === expected &&
        signature(candidate, false, 0) === signature(row, true, index),
    );
    if (match < 0)
      return "Признак происхождения записанной СНТ расходится с уточнением для строки " + (index + 1) + ".";
    remaining.splice(match, 1);
  }
  if (
    (!((sale.Услуги as ODataEntity[]) ?? []).length &&
      sale.СуммаДокумента != null &&
      money(snt.СуммаДокумента) !== money(sale.СуммаДокумента)) ||
    Number(snt.КурсВалюты ?? 1) !== Number(sale.КурсВзаиморасчетов ?? 1) ||
    (isRef(sale.ВалютаДокумента_Key) && !same(sale.ВалютаДокумента_Key, snt.Валюта_Key)) ||
    goods
      .map((r, i) => signature(r, true, i))
      .sort()
      .join("|") !==
      actual
        .map((r, i) => signature(r, false, i))
        .sort()
        .join("|")
  )
    return (
      "СНТ № " +
      (snt.НомерСНТ || snt.Number) +
      " расходится с текущей реализацией. Сверьте товары, ТН ВЭД, количество, массу, валюту, сумму и НДС."
    );
}

async function saleHeader(
  conn: Connection,
  sale: ODataEntity,
  org: string,
  buyer: string,
  operation: string,
  form: SntForm,
  sample?: ODataEntity,
) {
  const header: ODataEntity = { ...sample, Направление: "Исходящий" };
  const props = (await conn.getMetadata()).entities.get(SNT)?.properties;
  const published = (key: string) => !sample || key in sample || props?.some((p) => p.name === key);
  if (published("ВидОперации") && !str(header.ВидОперации))
    header.ВидОперации =
      operation || form.field("operation", "Какой вид операции у СНТ покупателю?", ["Реализация", "Вывоз"]);

  const cards = new Map<string, ODataEntity>();
  const cardFor = async (set: string, ref: string, role: string) => {
    const key = set + ":" + ref;
    if (!cards.has(key)) cards.set(key, await getDoc(conn, set, ref, role));
    return cards.get(key)!;
  };
  for (const [legal, cargo, legalSet, legalRef, address] of [
    ["Поставщик", "Грузоотправитель", "Catalog_Организации", org, "АдресОтправки"],
    ["Получатель", "Грузополучатель", "Catalog_Контрагенты", buyer, "АдресДоставки"],
  ] as const) {
    for (const role of [legal, cargo]) {
      const stated = sale[role + "_Key"] || sale[role];
      const ref =
        role === legal
          ? legalRef
          : isRef(stated)
            ? stated
            : isRef(header[role])
              ? str(header[role])
              : legalRef;
      const changed = isRef(header[role]) && !same(header[role], ref);
      const type = str(sale[role + "_Type"] || (!changed && sample?.[role + "_Type"])).replace(
        /^StandardODATA\./,
        "",
      );
      let set = legalSet as string;
      if (!same(ref, legalRef)) {
        if (["Catalog_Организации", "Catalog_Контрагенты"].includes(type)) set = type;
        else {
          const candidates = ["Catalog_Организации", "Catalog_Контрагенты"];
          const matches = await Promise.all(candidates.map((s) => fetchByKeys(conn.client, s, [ref])));
          const found = candidates.filter((_, i) => matches[i]!.rows.length === 1);
          if (found.length !== 1)
            throw new InputError("В 1С не определена карточка стороны «" + role + "» по ссылке реализации.");
          set = found[0]!;
        }
      }
      if (published(role)) header[role] = ref;
      if (published(role + "_Type")) header[role + "_Type"] = "StandardODATA." + set;
      for (const [suffix, key] of [
        ["Наименование", "name"],
        ["Идентификатор", "id"],
      ] as const) {
        const field = role + suffix;
        if (!published(field)) continue;
        if (str(sale[field])) {
          header[field] = sale[field];
          continue;
        }
        if (!changed && str(header[field])) continue;
        if (role === cargo && same(ref, legalRef) && published(legal + suffix)) {
          header[field] = header[legal + suffix];
          continue;
        }
        const card = await cardFor(set, ref, role);
        header[field] =
          key === "name"
            ? str(card.НаименованиеПолное || card.НаименованиеДляПечати || card.Description) ||
              form.field(role + ".name", role + ". Какое наименование указать?")
            : str(
                card.ИдентификационныйКодЛичности ||
                  card.БИН ||
                  card.ИНН ||
                  card.НомерНалоговойРегистрацииВСтранеРезидентства,
              ) ||
              form.field(role + ".id", role + ". Какой налоговый идентификатор указать?", [], (v) =>
                /^\d{10,12}$/.test(v),
              );
      }
      if (role !== cargo || !published(address)) continue;
      const given =
        form.answers["snt." + address] || str(sale[address]) || (!changed && str(header[address]));
      if (given) header[address] = given;
      else {
        const card = await cardFor(set, ref, role);
        const suggestion = str(card.ЮридическийАдрес);
        header[address] = form.field(
          address,
          role === "Грузополучатель"
            ? "Какой адрес доставки у этой отгрузки?"
            : "Какой адрес отправки у этой отгрузки?",
          suggestion ? [suggestion] : [],
          () => true,
        );
      }
    }
  }
  return header;
}

export function registerSntCreateTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "write.snt.create_draft",
    {
      title: "Черновик исходящей СНТ по реализации",
      description:
        "Создаёт черновик исходящей СНТ по реализации. Валюта, единицы, коэффициенты, количества, суммы и НДС — из текущей реализации. Реквизиты берет из подходящей СНТ покупателя и карточек 1С. При отсутствии образца или значения возвращает questions с вариантами и возможностью своего ответа (answers). Сверяет уже существующую СНТ. Подписание и отправка выполняются в 1С. Для записи требуется согласованный предпросмотр и operationId.",
      inputSchema: {
        database: databaseField,
        answers: sntAnswers,
        edits: saleChanges,
        basisRef: GUID.describe("Ref_Key реализации товаров и услуг"),
        sampleRef: GUID.describe(
          "Ref_Key СНТ-образца (по умолчанию — последняя СНТ этому покупателю)",
        ).optional(),
        date: dateField("Дата СНТ (по умолчанию — сегодня)").optional(),
        shipmentDate: dateField("Дата отгрузки (по умолчанию — дата реализации)").optional(),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    (a) =>
      importTool(ctx, "write.snt.create_draft", a, async (conn, identity, confirm, questionBasis) => {
        const { basisRef, sampleRef, date, shipmentDate } = a;
        const form = new SntForm(a.answers);
        const set = await requireEntity(conn, [SNT], "Документ «СНТ» (сопроводительная накладная на товары)");
        const saleSet = await requireEntity(conn, [SALE], "Документ «Реализация товаров и услуг»");
        const warnings: string[] = [];
        const checks: string[] = [];
        const refuse: string[] = [];
        const source = await getDoc(conn, saleSet, basisRef, "Реализация");
        questionBasis(source);
        const { view: sale, header: changedFields } = a.edits
          ? await editSaleDraft(conn, source, a.edits, form)
          : { view: source, header: {} };
        if (a.edits) questionBasis(sale);
        if (a.edits)
          warnings.push(
            "Применены поправки бухгалтера к черновику. Сверьте изменённые реквизиты и итог с реализацией.",
          );
        if (sale["DeletionMark"] === true) refuse.push("Реализация помечена на удаление.");
        if (sale["Posted"] !== true) warnings.push("Реализация не проведена — проведите её до отправки СНТ.");
        const org = isRef(sale["Организация_Key"]) ? String(sale["Организация_Key"]) : undefined;
        const cp = isRef(sale["Контрагент_Key"]) ? String(sale["Контрагент_Key"]) : undefined;
        if (!org) refuse.push("В реализации не указана организация.");
        if (!cp) refuse.push("В реализации не указан контрагент.");
        const goods = (sale["Товары"] as ODataEntity[] | undefined) ?? [];
        if (goods.some((row) => !isRef(row.Номенклатура_Key)))
          refuse.push("Уточните номенклатуру в строках реализации: у одного из товаров отсутствует ссылка.");
        if (!goods.length) refuse.push("В реализации нет строк товаров — СНТ оформляют на товары.");
        if (refuse.length)
          throw new InputError(`СНТ не создана — проверки не пройдены:\n- ${refuse.join("\n- ")}`);

        const requestedOperation =
          str(sale.ВидОперацииСНТ) ||
          (["Вывоз", "Реализация"].includes(str(sale.ВидОперации)) ? str(sale.ВидОперации) : "");
        const sameSale = (s: ODataEntity) =>
          !s.DeletionMark &&
          s.Направление === "Исходящий" &&
          same(s.Организация_Key, org) &&
          same(s.Контрагент_Key, cp) &&
          (!requestedOperation || str(s.ВидОперации) === requestedOperation) &&
          s.ВидОперации !== "Ввоз" &&
          s.ДокументОснование_Type === "StandardODATA." + SALE &&
          (!isRef(s.Поставщик) || same(s.Поставщик, org)) &&
          (!isRef(s.Получатель) || same(s.Получатель, cp));
        const matchesSale = (s: ODataEntity) => sameSale(s) && SAMPLE_STATUSES.has(str(s.Статус));
        const retired = new Set<string>();
        const lookup = async () => {
          const related = await sntsOnBases(conn, SALE, new Set([guidOf(basisRef)]));
          for (const row of related) if (row.DeletionMark) retired.add(guidOf(str(row.Ref_Key)));
          const refs = related.filter((r) => !r.DeletionMark).map((r) => str(r.Ref_Key));
          if (refs.length > 1) throw new InputError("По реализации несколько СНТ. Сверьте их в 1С.");
          return refs.length ? getDoc(conn, SNT, refs[0]!, "СНТ") : undefined;
        };
        const live = await lookup();
        if (live) {
          const suitable = sameSale(live) && !!str(live.Статус) && !DEAD_STATUSES.has(str(live.Статус));
          const approval = suitable ? await conn.client.savedSntComparison(live, source) : undefined;
          const problem = suitable
            ? approval?.problem ||
              ((!approval || (!approval.sameRequest && (a.edits || Object.keys(form.answers).length))) &&
                (await saleDifference(conn, sale, live, form.answers).catch((error: unknown) => {
                  if (error instanceof InputError) return error.message;
                  throw error;
                }))) ||
              (Object.entries(changedFields).some(([k, v]) => live[k] !== v) ||
              (form.answers["snt.АдресДоставки"] &&
                str(live.АдресДоставки) !== form.answers["snt.АдресДоставки"])
                ? "Найденный черновик расходится с указанными поправками. Сверьте его реквизиты."
                : undefined) ||
              (confirm ? await conn.client.agreedImportDifference(live) : undefined)
            : "СНТ № " +
              (live.НомерСНТ || live.Number) +
              " по этой реализации имеет другой вид операции, стороны или статус (" +
              str(live.Статус) +
              "). Сверьте её в 1С.";
          return ok({
            dryRun: !confirm,
            existing: true,
            created: false,
            ref: live.Ref_Key,
            number: live.Number,
            sntNumber: live.НомерСНТ,
            payload: live,
            ...(problem ? { problem } : {}),
            note:
              "По реализации уже есть СНТ № " +
              (live.НомерСНТ || live.Number) +
              " от " +
              day(live.Date) +
              ", статус " +
              str(live.Статус) +
              ".",
          });
        }
        checks.push("по реализации живой СНТ ещё нет");

        const { rows: ofBuyer, truncated } = sampleRef
          ? { rows: [], truncated: false }
          : await fetchAll(
              conn.client,
              set,
              {
                filter: and(
                  cmp("DeletionMark", "eq", "false"),
                  cmp("Организация_Key", "eq", odataGuid(guidOf(org!))),
                  cmp("Контрагент_Key", "eq", odataGuid(guidOf(cp!))),
                ),
                // Без $select: строки ТоварыВС нужны, чтобы выбрать образец со всеми товарами реализации.
              },
              conn.behavior.pageSize,
              conn.behavior.maxRows,
            );
        if (truncated)
          throw new InputError(
            "Не удалось проверить все СНТ покупателя на дубли и выбрать образец по реализации.",
          );
        const sections = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"] as const;
        const sampleRows = (s: ODataEntity, section: string) =>
          (s[section] as ODataEntity[] | undefined) ?? [];
        let sample: ODataEntity | undefined;
        if (sampleRef) {
          sample = await getDoc(conn, set, sampleRef, "СНТ-образец");
          if (!matchesSale(sample))
            throw new InputError(
              "Образец должен быть исходящей СНТ по реализации этой организации этому покупателю.",
            );
        } else {
          const picks = ofBuyer.filter(matchesSale).sort((a, b) => str(b.Date).localeCompare(str(a.Date)));
          const operations = [...new Set(picks.map((r) => str(r.ВидОперации)))];
          const operation =
            operations.length > 1
              ? form.field("operation", "Какой вид операции СНТ выбрать для этой реализации?", operations)
              : operations[0];
          form.check();
          const eligible = picks.filter((r) => str(r.ВидОперации) === operation);
          const pick =
            eligible.find((r) =>
              goods.every((g) =>
                sections.some((section) =>
                  sampleRows(r, section).some((x) => same(x.Товар, g.Номенклатура_Key)),
                ),
              ),
            ) ?? eligible[0];
          if (pick) sample = pick;
        }
        const noHistory = !sample;
        const note = noHistory
          ? "У покупателя нет прошлой СНТ-образца."
          : "В образце нет строк для товаров реализации или отдельных реквизитов.";
        if (sample) checks.push("образец — СНТ № " + str(sample.Number) + " от " + day(sample.Date));
        sample = await saleHeader(conn, sale, org!, cp!, requestedOperation, form, sample);
        const docDay = date ?? kzNow().date;
        const seriesSample = sntNumberLike(sample, str(sample.Number))
          ? sample
          : (ofBuyer.find((r) => matchesSale(r) && sntNumberLike(r, str(r.Number))) ??
            seriesExample(form.field("numberStyle", "Как печатать короткий номер СНТ?", seriesOptions)));
        const payload = stripForCopy(sample);
        for (const k of Object.keys(payload))
          if (SNT_EXCHANGE_FIELDS.includes(k) || EXCHANGE_PREFIXES.some((p) => k.startsWith(p)))
            delete payload[k];
        if (Array.isArray(payload["Ошибки"])) payload["Ошибки"] = [];
        const baseRows = new Map<string, { section: (typeof sections)[number]; row: ODataEntity }>();
        const mixed = new Set<string>();
        for (const section of sections) {
          for (const row of sampleRows(sample, section)) {
            const ref = guidOf(str(row.Товар));
            if (
              baseRows.has(ref) &&
              baseRows.get(ref)!.section !== section &&
              goods.some((g) => same(g.Номенклатура_Key, ref))
            )
              mixed.add(ref);
            baseRows.set(ref, { section, row });
          }
        }
        const grouped: Record<(typeof sections)[number], ODataEntity[]> = {
          ТоварыВС: [],
          ТоварыЭкспортныйКонтроль: [],
        };
        const continuous = continuousSntNumbers(sample);
        const includesVat = sale["СуммаВключаетНДС"] === true;
        const exemptRef =
          sale.УчитыватьНДС === false ? (await vatRateRefs(conn, ["без ндс"])).get("без ндс") : undefined;
        if (sale.УчитыватьНДС === false && !exemptRef)
          throw new InputError("Для реализации без учёта НДС требуется ставка «Без НДС» в справочнике.");
        const rateRefs = exemptRef ? [] : goods.map((g) => g.СтавкаНДС_Key).filter(isRef);
        const rates = new Map(
          (await fetchByKeys(conn.client, "Catalog_СтавкиНДС", rateRefs)).rows.map((r) => [
            str(r.Ref_Key),
            vatKey(str(r.Description)),
          ]),
        );

        let contractRef =
          !form.answers["snt.saleContract"] && isRef(sale.ДоговорКонтрагента_Key)
            ? sale.ДоговорКонтрагента_Key
            : undefined;
        const readSource = (basis: ODataEntity, choose = false) =>
          saleSource(
            conn.client,
            basis,
            goods.map((g) => g.Номенклатура_Key),
            contractRef,
            choose
              ? async (invalid) => {
                  const selected = await catalogField(
                    conn,
                    form,
                    "Catalog_ДоговорыКонтрагентов",
                    "saleContract",
                    "По какому договору с покупателем оформить СНТ?",
                    (r) => buyerContract(r, cp, org),
                    !invalid,
                    cmp("Owner_Key", "eq", odataGuid(cp!)),
                  );
                  form.check();
                  return selected;
                }
              : undefined,
          );
        const { items: itemRows, contract, fingerprint: agreedBasis } = await readSource(source, true);
        contractRef = contract ? str(contract.Ref_Key) : undefined;
        const items = new Map(itemRows.map((item) => [guidOf(str(item.Ref_Key)), item]));
        questionBasis({
          ...sale,
          Товары: goods.map((g) => {
            const card = items.get(guidOf(str(g.Номенклатура_Key)));
            return {
              ...g,
              Артикул: card?.Артикул,
              Наименование: card?.НаименованиеПолное || card?.Description,
            };
          }),
        });
        const unitRefs = [
          ...goods.map((g) => g.ЕдиницаИзмерения_Key),
          ...itemRows.map((item) => item.БазоваяЕдиницаИзмерения_Key),
        ].filter(isRef);
        const units = new Map(
          (await fetchByKeys(conn.client, "Catalog_КлассификаторЕдиницИзмерения", unitRefs)).rows.map(
            (unit) => [guidOf(str(unit.Ref_Key)), str(unit.Code)],
          ),
        );
        const currency = isRef(sale.ВалютаДокумента_Key)
          ? await currencyByRef(conn, sale.ВалютаДокумента_Key)
          : undefined;
        if (isRef(sale.ВалютаДокумента_Key) && !currency)
          throw new InputError(
            "Ссылка на валюту реализации отсутствует в справочнике. Проверьте валюту в 1С.",
          );
        let selectedCurrency = currency
          ? undefined
          : await catalogField(
              conn,
              form,
              "Catalog_Валюты",
              "currency",
              "Какую валюту указать для этой реализации?",
              undefined,
              !(await conn.getMetadata()).entities
                .get(SALE)
                ?.properties.some((p) => p.name === "ВалютаДокумента_Key"),
            );
        if (
          selectedCurrency &&
          isRef(contract?.ВалютаВзаиморасчетов_Key) &&
          !same(contract.ВалютаВзаиморасчетов_Key, selectedCurrency.Ref_Key)
        ) {
          if (form.answers["snt.currency"])
            warnings.push(
              "Выбрана валюта " +
                str(selectedCurrency.Description) +
                ". В договоре указана другая валюта. Сверьте курс и сумму.",
            );
          else
            selectedCurrency = await catalogField(
              conn,
              form,
              "Catalog_Валюты",
              "currency",
              "Валюта договора отличается от единственной активной валюты. Какую валюту подтвердить по реализации?",
            );
        }
        if (selectedCurrency && !form.answers["snt.currency"])
          warnings.push(
            "В публикации реализации нет поля валюты. Выбрана единственная валюта справочника 1С: " +
              str(selectedCurrency.Description) +
              ". Проверьте валюту при согласовании.",
          );

        delete payload.Валюта_Key;
        delete payload.ВалютаКод;
        if (currency || selectedCurrency) {
          const code = str(currency?.code ?? selectedCurrency?.Code),
            name = str(currency?.name ?? selectedCurrency?.Description).toUpperCase();
          const iso =
            (
              { "398": "KZT", "643": "RUB", "840": "USD", "978": "EUR", "156": "CNY" } as Record<
                string,
                string
              >
            )[code] ||
            (/^[A-Z]{3}$/.test(name)
              ? name
              : form.field("currencyCode", "Какой буквенный код у валюты «" + name + "»?", [], (v) =>
                  /^[A-Z]{3}$/.test(v),
                ));
          Object.assign(payload, { Валюта_Key: currency?.ref ?? selectedCurrency?.Ref_Key, ВалютаКод: iso });
        }

        const rowSources: {
          base: ODataEntity;
          section: (typeof sections)[number];
          code: string;
          origin: string;
          name: string;
          item: ODataEntity | undefined;
          unitChoice: ODataEntity | undefined;
        }[] = [];
        for (const [i, g] of goods.entries()) {
          const ref = guidOf(str(g.Номенклатура_Key));
          const item = items.get(ref);
          const match = baseRows.get(ref);
          const base = match?.row ?? {};
          const label =
            "Строка " + (i + 1) + " «" + str(item?.Description || base.ТоварНаименование || ref) + "». ";
          const key = "line." + (i + 1) + "." + ref + ".";
          const name =
            str(item?.НаименованиеПолное || item?.Description || base.ТоварНаименование) ||
            form.field(key + "name", label + "Какое наименование товара указать?");
          const knownCode = str(item?.КодТНВЭД || base.КодТНВЭД);
          const code = lineTariff(form, key + "tariff", label, knownCode, [str(base.КодТНВЭД)]);
          const origin = lineOrigin(form, key + "origin", label, str(base.ПризнакПроисхождения));
          const section =
            (mixed.has(ref) ? undefined : match?.section) ??
            (form.field(key + "section", label + "В каком разделе указать товар?", ["ВС", "ЭК"]) === "ЭК"
              ? sections[1]
              : sections[0]);
          let unitChoice;
          if (!isRef(g.ЕдиницаИзмерения_Key) && !isRef(item?.БазоваяЕдиницаИзмерения_Key))
            unitChoice = await catalogField(
              conn,
              form,
              "Catalog_КлассификаторЕдиницИзмерения",
              key + "unit",
              label + "В какой единице указано количество?",
            );
          if (unitChoice) units.set(str(unitChoice.Ref_Key), str(unitChoice.Code));
          const chosenUnit = [
            g.ЕдиницаИзмерения_Key,
            item?.БазоваяЕдиницаИзмерения_Key,
            unitChoice?.Ref_Key,
          ].find(isRef);
          if (isRef(chosenUnit) && !units.get(guidOf(chosenUnit)))
            units.set(
              guidOf(chosenUnit),
              form.field(key + "unitCode", label + "Какой код у единицы измерения?", [], (v) =>
                /^\d{3,4}$/.test(v),
              ),
            );
          rowSources.push({ base, section, code, origin, name, item, unitChoice });
        }
        if (contractRef) {
          const changedContract = !same(contractRef, payload.ДоговорПоставки_Key);
          if (changedContract)
            warnings.push("Договор поставки взят из реализации. Проверьте условия поставки и оплаты.");
          payload.ДоговорПоставки_Key = guidOf(contractRef);
          if (contract || payload.ДоговорПоставкиНомер)
            payload.ДоговорПоставкиНомер =
              str(contract?.НомерДоговора) ||
              form.field("contractNumber", "Какой номер договора указан в реализации?");
          const date = contractDay(contract?.ДатаДоговора);
          if (date) payload.ДоговорПоставкиДата = date + "T00:00:00";
          else if (
            changedContract ||
            "ДоговорПоставкиДата" in payload ||
            (contract &&
              ("ДатаДоговора" in contract ||
                (await conn.getMetadata()).entities
                  .get(SNT)
                  ?.properties.some((p) => p.name === "ДоговорПоставкиДата")))
          ) {
            const suggestion = !changedContract && contractDay(payload.ДоговорПоставкиДата);
            const value = form.field(
              "contractDate",
              "Какая дата договора № " +
                str(payload.ДоговорПоставкиНомер) +
                "? Укажите ДД.ММ.ГГГГ или ГГГГ-ММ-ДД.",
              suggestion ? [suggestion] : [],
              (v) => !!contractDay(v),
            );
            if (value) payload.ДоговорПоставкиДата = contractDay(value) + "T00:00:00";
          } else delete payload.ДоговорПоставкиДата;
        } else {
          for (const field of Object.keys(payload))
            if (field.startsWith("ДоговорПоставки")) delete payload[field];
        }
        form.check(note);
        const planned = await planSntNumber(conn, docDay, org!, seriesSample, identity);
        checks.push("номер " + planned.number + " — " + planned.how.replace(/ЭСФ/g, "СНТ"));
        const rows = goods.map((g, i) => {
          const { base, section, code, origin, name, item, unitChoice } = rowSources[i]!;
          const baseUnit = isRef(item?.БазоваяЕдиницаИзмерения_Key)
            ? item.БазоваяЕдиницаИзмерения_Key
            : undefined;
          const saleUnit = isRef(g.ЕдиницаИзмерения_Key)
            ? g.ЕдиницаИзмерения_Key
            : (baseUnit ?? str(unitChoice?.Ref_Key));
          const factor = Number(g.Коэффициент ?? 1);
          if (!Number.isFinite(factor) || factor <= 0)
            throw new InputError(
              "Проверьте коэффициент единицы измерения строки " + (i + 1) + " реализации.",
            );
          const convert = !g.keepUnit && factor !== 1 && !!baseUnit;
          const unit = convert ? baseUnit : saleUnit;
          if (!unit || !units.get(guidOf(unit)))
            throw new InputError(
              "Проверьте код единицы измерения строки " + (i + 1) + " реализации в классификаторе 1С.",
            );
          const qty = Number(g.Количество) * (convert ? factor : 1);
          const vat = money(g["СуммаНДС"]);
          const sum = money(g["Сумма"]);
          const without = money(includesVat ? sum - vat : sum);
          const row: Record<string, unknown> = {
            ...Object.fromEntries(
              Object.entries(base).filter(
                ([k]) => !["Ref_Key", "LineNumber", "ВесНетто", "ВесБрутто"].includes(k) && !k.includes("@"),
              ),
            ),
            LineNumber: grouped[section].length + 1,
            НомерСтрокиСНТ: continuous ? i + 1 : grouped[section].length + 1,
            Товар: guidOf(str(g["Номенклатура_Key"])),
            Товар_Type: "StandardODATA.Catalog_Номенклатура",
            ТоварНаименование: name,
            КодТНВЭД: code,
            ПризнакПроисхождения: origin,
            ...(unit ? { ЕдиницаИзмерения_Key: unit, ЕдиницаИзмеренияКод: units.get(guidOf(unit)) } : {}),
            КоэффициентПересчета: convert ? 1 : factor,
            Количество: qty,
            ...(g.ВесНетто != null ? { ВесНетто: g.ВесНетто } : {}),
            ...(g.ВесБрутто != null ? { ВесБрутто: g.ВесБрутто } : {}),
            Цена: qty ? money(without / qty) : money(g["Цена"]),
            СуммаБезНалогов: without,
            ОборотПоРеализации: without,
            Сумма: money(without + vat),
          };
          const rateRef = exemptRef ?? str(g.СтавкаНДС_Key);
          const rate = exemptRef
            ? "без ндс"
            : isRef(rateRef)
              ? rates.get(rateRef)
              : g.БезНДС === true
                ? "без ндс"
                : g.СтавкаНДСЧисло != null && g.БезНДС === false
                  ? str(g.СтавкаНДСЧисло) + "%"
                  : undefined;
          if (
            !rate ||
            (!isWithoutVat(rate) && !/^\d+(?:[.,]\d+)?%$/.test(rate)) ||
            (vat !== 0 && vatPercent(rate) === 0) ||
            (!exemptRef && g.СтавкаНДСЧисло != null && Number(g.СтавкаНДСЧисло) !== vatPercent(rate)) ||
            (!exemptRef && typeof g.БезНДС === "boolean" && g.БезНДС !== isWithoutVat(rate))
          )
            throw new InputError("Сверьте ставку и сумму НДС строки реализации " + (i + 1) + ".");
          row.СтавкаНДС_Key = rateRef || EMPTY_GUID;
          row.СуммаНДС = vat;
          row.СтавкаНДСЧисло = vatPercent(rate);
          row.БезНДС = isWithoutVat(rate);
          grouped[section].push(row);
          return row;
        });
        const total = money(rows.reduce((s, r) => s + Number(r["Сумма"] ?? 0), 0));

        for (const [key, value] of Object.entries(payload)) {
          if (key.startsWith("Товары") && Array.isArray(value)) payload[key] = [];
          else if (Array.isArray(value) && value.length)
            warnings.push("Проверьте таблицу «" + key + "» из образца для этой отгрузки.");
          if (key.startsWith("ЕстьТовары")) payload[key] = false;
        }
        Object.assign(payload, {
          Number: planned.number,
          Date: docDate(docDay),
          Статус: "Черновик",
          Состояние: "Сформирован",
          ТипСНТ: "Первичная",
          НомерСНТ: planned.short,
          Организация_Key: guidOf(org!),
          Контрагент_Key: guidOf(cp!),
          ДокументОснование: guidOf(basisRef),
          ДокументОснование_Type: `StandardODATA.${SALE}`,
          ДатаОтгрузкиТовара: `${shipmentDate ?? day(sale["Date"])}T00:00:00`,
          КурсВалюты: Number(sale["КурсВзаиморасчетов"] ?? 1) || 1,
          ТоварыВС: grouped.ТоварыВС,
          ...(grouped.ТоварыЭкспортныйКонтроль.length || "ТоварыЭкспортныйКонтроль" in payload
            ? {
                ТоварыЭкспортныйКонтроль: grouped.ТоварыЭкспортныйКонтроль,
                ЕстьТоварыЭК: !!grouped.ТоварыЭкспортныйКонтроль.length,
              }
            : {}),
          СуммаДокумента: total,
        });
        warnings.push(
          "Черновик не проведён и не отправлен: проверьте в 1С грузоотправителя/получателя, транспорт и вагон, " +
            "подпишите ЭЦП и отправьте в ИС ЭСФ из 1С.",
        );
        delete payload["Posted"]; // создаётся непроведённой
        form.check();
        Object.assign(payload, changedFields);
        const fitted = await fitToMetadata(conn, set, payload, warnings, new Set(["Состояние"]));
        for (const key of [
          "Валюта_Key",
          "ВалютаКод",
          "ДоговорПоставки_Key",
          "ДоговорПоставкиНомер",
          "ДоговорПоставкиДата",
        ]) {
          if (payload[key] && !fitted[key])
            throw new InputError("Публикация СНТ не позволяет записать поле " + key + ".");
        }
        for (const section of sections) {
          const savedRows = (fitted[section] ?? []) as ODataEntity[];
          if (
            savedRows.length !== grouped[section].length ||
            grouped[section].some((r, i) =>
              [
                "ЕдиницаИзмерения_Key",
                "ЕдиницаИзмеренияКод",
                ...(Number(r.КоэффициентПересчета) !== 1 ? ["КоэффициентПересчета"] : []),
                "КодТНВЭД",
                ...(r.ВесНетто ? ["ВесНетто"] : []),
                ...(r.ВесБрутто ? ["ВесБрутто"] : []),
                "ПризнакПроисхождения",
                "Количество",
                "Сумма",
              ].some((key) => r[key] && !savedRows[i]?.[key]),
            )
          )
            throw new InputError(
              "Публикация СНТ не позволяет записать все реквизиты товара в разделе " + section + ".",
            );
        }
        return conn.client.withImportClaim(
          identity,
          confirm,
          () =>
            createOrPreview(
              conn,
              set,
              fitted,
              confirm,
              [...checks.map((c) => "Проверено: " + c), ...form.warnings, ...warnings],
              {
                findExisting: async () => {
                  const [current, found] = await Promise.all([
                    getDoc(conn, SALE, basisRef, "Реализация").then(readSource),
                    lookup(),
                  ]);
                  if (current.fingerprint !== agreedBasis)
                    throw new InputError(
                      "Реализация изменилась или изменились ТН ВЭД товара и реквизиты договора. Сверьте новый предпросмотр.",
                    );
                  return found;
                },
              },
            ),
          identity,
          [...retired],
          fitted,
          agreedBasis,
        );
      }),
  );
}
