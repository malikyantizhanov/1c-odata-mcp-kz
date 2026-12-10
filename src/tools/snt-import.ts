import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import { ODataError } from "../odata/errors.js";
import { docDate, kzNow } from "../odata/kz-time.js";
import { fetchAll, fetchByKeys } from "../odata/pagination.js";
import { requireEntity } from "../odata/publication.js";
import { and, cmp, odataGuid, odataString } from "../odata/query.js";
import { createResultSchema, patchResultSchema } from "../schemas/output.js";
import type { ODataEntity } from "../types/odata.js";
import { databaseField, dateField, ok } from "./_shared.js";
import { fitToMetadata } from "./esf-create.js";
import { addressOf, planEsfNumber, checkEsfNumber } from "./esf-fill.js";
import {
  cents,
  CONTRACT,
  ITEM,
  PARTY,
  RECEIPT,
  UNIT,
  guid,
  positive,
  refOf,
  requiredRef,
  rowsOf,
  stringOf,
  importTables,
  importTool,
  decisionSchema,
  type LineDecision,
  invoiceLineSchema,
  invoiceWeights,
  weightsByLine,
  weightSchema,
  type Weight,
} from "./import-goods.js";
import { DEAD_STATUSES, getDoc, SAMPLE_STATUSES, SNT, sntNumberLike } from "./snt-create.js";
import { vatRateRefs } from "./write-kz.js";
import { confirmField, createOrPreview, patchOrPreview } from "./write.js";

type Row = ODataEntity;
const orgSet = "Catalog_Организации";
const label = (d: Row) => `№ ${d.НомерСНТ || d.Number} от ${stringOf(d.Date).slice(0, 10)}`;

function checkReceipt(doc: Row) {
  if (doc.DeletionMark || doc.ВидОперации !== "Импорт")
    throw new InputError("Выберите действующее поступление с видом операции «Импорт».");
  if (!rowsOf(doc, "Товары").length || ["Услуги", "ОС"].some((s) => rowsOf(doc, s).length))
    throw new InputError("Для СНТ нужно поступление только с товарными строками. Уточните основание.");
}

async function linkedSnts(conn: Connection, doc: Row, comparison: boolean) {
  const ref = requiredRef(doc.Ref_Key, "ссылку поступления");
  const select = [
    "Ref_Key",
    "Number",
    "НомерСНТ",
    "Date",
    "Статус",
    "ВидОперации",
    "Организация_Key",
    "Контрагент_Key",
    "ДокументОснование",
    "ДокументОснование_Type",
  ];
  const load = (filter: string) =>
    fetchAll(
      conn.client,
      SNT,
      {
        select,
        filter: and("DeletionMark eq false", filter),
      },
      conn.behavior.pageSize,
      conn.behavior.maxRows,
    );
  let page;
  try {
    page = await load(`ДокументОснование eq cast(${odataGuid(ref)}, '${RECEIPT}')`);
  } catch (e) {
    if (!(e instanceof ODataError && (e.kind === "bad_request" || e.kind === "server"))) throw e;
  }
  if (!page || (!page.rows.length && (comparison || doc.ВидВходящегоДокумента === "СНТ"))) {
    page = await load(
      and(
        cmp("Организация_Key", "eq", odataGuid(requiredRef(doc.Организация_Key, "организацию"))),
        cmp("Контрагент_Key", "eq", odataGuid(requiredRef(doc.Контрагент_Key, "поставщика"))),
      ),
    );
  }
  if (page.truncated) throw new InputError("Не удалось проверить все СНТ по этому поступлению.");
  return page.rows.filter(
    (r) =>
      refOf(r.ДокументОснование) === ref &&
      r.ДокументОснование_Type === `StandardODATA.${RECEIPT}` &&
      !DEAD_STATUSES.has(stringOf(r.Статус)),
  );
}

function picked(source: Row, names: string[]): Row {
  return Object.fromEntries(names.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]));
}

const recipientFields = [
  "ПолучательИдентификатор",
  "ПолучательНаименование",
  "ГрузополучательИдентификатор",
  "ГрузополучательНаименование",
  "АдресДоставки",
  "СкладДоставкиИдентификатор",
  "СкладПолучатель",
  "СкладПолучатель_Type",
  "ИдентификаторТерриторииСЭЗ",
  "КодОГДПолучателя",
  "УдалитьПунктВвозаВывоза",
];
const supplierFields = [
  "ПоставщикНаименование",
  "ПоставщикИдентификатор",
  "ГрузоотправительНаименование",
  "ГрузоотправительИдентификатор",
  "АдресОтправки",
  "СкладОтправкиИдентификатор",
  "КодОГДПоставщика",
];
const termsFields = [
  "ДоговорПоставкиДата",
  "ДоговорПоставкиНомер",
  "ДоговорПоставкиУсловияОплаты",
  "ДоговорПоставкиУсловияПоставки",
  "УникальныйНомерВалютногоКонтроля",
];

async function importHeader(
  conn: Connection,
  doc: Row,
  sample: Row,
  termsSample: Row | undefined,
  supplierInn?: string,
  source?: { contractNumber?: string | undefined; supplierName?: string | undefined },
) {
  const org = requiredRef(doc.Организация_Key, "организацию поступления");
  const cp = requiredRef(doc.Контрагент_Key, "поставщика поступления");
  const contract = requiredRef(doc.ДоговорКонтрагента_Key, "договор поступления");
  const currency = requiredRef(doc.ВалютаДокумента_Key, "валюту поступления");
  const party = await getDoc(conn, PARTY, cp, "Контрагент");
  const agreement = await getDoc(conn, CONTRACT, contract, "Договор");
  if (
    party.DeletionMark ||
    agreement.DeletionMark ||
    refOf(agreement.Owner_Key) !== cp ||
    (refOf(agreement.Организация_Key) && refOf(agreement.Организация_Key) !== org)
  )
    throw new InputError("Проверьте поставщика и принадлежность договора в поступлении.");
  const cur = await getDoc(conn, "Catalog_Валюты", currency, "Валюта");
  if (
    cur.DeletionMark ||
    !(stringOf(cur.Code) === "643" || stringOf(cur.Description).toUpperCase() === "RUB")
  )
    throw new InputError("Проверьте валюту поступления: для этой ТОРГ-12 ожидается RUB.");
  if (Number(doc.КратностьВзаиморасчетов) !== 1)
    throw new InputError("Уточните курс RUB: кратность в поступлении отличается от 1.");
  if (refOf(sample.Получатель) !== org || refOf(sample.Грузополучатель) !== org)
    throw new InputError(
      "Получатель и грузополучатель в образце СНТ отличаются от организации поступления. Уточните склад и получателя.",
    );
  requiredRef(sample.СкладПолучатель, "виртуальный склад получателя");
  if (sample.СкладПолучатель_Type !== "StandardODATA.Catalog_ВиртуальныеСклады")
    throw new InputError("Уточните виртуальный склад получателя: в образце СНТ указан другой тип склада.");
  const sameParty = refOf(sample.Поставщик) === cp && refOf(sample.Грузоотправитель) === cp;
  const supplier = sameParty ? picked(sample, supplierFields) : {};
  if (
    sameParty &&
    [sample.ПоставщикКодСтраны, sample.ПоставщикКодСтраныОтправки].some((c) => c && c !== "RU")
  )
    throw new InputError("Проверьте страну поставщика: образец СНТ не подтверждает ввоз из РФ.");
  if (!sameParty && refOf(party.СтранаРезидентства_Key)) {
    const country = await getDoc(
      conn,
      "Catalog_КлассификаторСтранМира",
      refOf(party.СтранаРезидентства_Key),
      "Страна поставщика",
    );
    if (country.КодАльфа2 !== "RU" && stringOf(country.Code) !== "643")
      throw new InputError("У поставщика в карточке страна резидентства отличается от РФ.");
  }
  // В подтверждённой СНТ-образце ИНН поставщика бывает пуст (есть только у грузоотправителя), а у нерезидента
  // он хранится в карточке как номер налоговой регистрации в стране резидентства.
  const inn =
    stringOf(supplier.ПоставщикИдентификатор) ||
    stringOf(supplier.ГрузоотправительИдентификатор) ||
    stringOf(party.ИдентификационныйКодЛичности) ||
    stringOf(party.ИНН) ||
    stringOf(party.НомерНалоговойРегистрацииВСтранеРезидентства) ||
    supplierInn;
  if (!inn || !/^(?:\d{10}|\d{12})$/.test(inn) || (supplierInn && supplierInn !== inn))
    throw new InputError(
      "Сверьте ИНН поставщика в ТОРГ-12 и в 1С. Укажите ИНН из ТОРГ-12, если в карточке он пуст.",
    );
  const name =
    stringOf(supplier.ПоставщикНаименование) ||
    stringOf(party.НаименованиеПолное) ||
    stringOf(party.Description);
  if (!supplier.АдресОтправки)
    supplier.АдресОтправки =
      stringOf(party.ЮридическийАдрес) ||
      (
        await addressOf(conn, PARTY, cp, ["ЮридическийАдресКонтрагента", "ФактическийАдресКонтрагента"], {
          warnings: [],
          checks: [],
        })
      )?.address;
  const terms = termsSample ? picked(termsSample, termsFields) : {};
  for (const [dest, src] of [
    ["ДоговорПоставкиНомер", "НомерДоговора"],
    ["ДоговорПоставкиДата", "ДатаДоговора"],
    ["ДоговорПоставкиУсловияОплаты", "УсловияОплаты"],
    ["ДоговорПоставкиУсловияПоставки", "УсловияПоставки"],
    ["УникальныйНомерВалютногоКонтроля", "УникальныйНомерВалютногоКонтроля"],
  ] as const)
    if (
      agreement[src] &&
      !stringOf(agreement[src]).startsWith("0001-") &&
      (!terms[dest] || dest === "ДоговорПоставкиНомер" || dest === "ДоговорПоставкиДата")
    )
      terms[dest] = agreement[src];
  const norm = (v: unknown) =>
    stringOf(v)
      .toLocaleLowerCase("ru")
      .replace(/[«»"'№\s.]+/g, "");
  if (source?.contractNumber && norm(source.contractNumber) !== norm(terms.ДоговорПоставкиНомер))
    throw new InputError("Договор поступления отличается от контракта в ТОРГ-12. Сверьте документы.");
  if (
    !supplierInn &&
    source?.supplierName &&
    ![name, party.Description, party.НаименованиеПолное].some((v) => norm(v) === norm(source.supplierName))
  )
    throw new InputError(
      "Поставщик в ТОРГ-12 отличается от поставщика поступления. Уточните ИНН по накладной.",
    );
  const header: Row = {
    ...picked(sample, recipientFields),
    ...supplier,
    ...terms,
    ТипСНТ: "Первичная",
    Направление: "Исходящий",
    ВидОперации: "Ввоз",
    ВидВвоза: "Импорт",
    Статус: "Черновик",
    Состояние: "Сформирован",
    Валюта_Key: currency,
    ВалютаКод: "RUB",
    КурсВалюты: positive(doc.КурсВзаиморасчетов, "курс RUB в поступлении"),
    Организация_Key: org,
    Контрагент_Key: cp,
    ДоговорПоставки_Key: contract,
    Поставщик: cp,
    Поставщик_Type: `StandardODATA.${PARTY}`,
    ПоставщикНерезидент: true,
    ПоставщикИдентификатор: inn,
    ПоставщикНаименование: name,
    ПоставщикКодСтраны: "RU",
    ПоставщикКодСтраныОтправки: "RU",
    Грузоотправитель: cp,
    Грузоотправитель_Type: `StandardODATA.${PARTY}`,
    ГрузоотправительНерезидент: true,
    ГрузоотправительИдентификатор: inn,
    ГрузоотправительНаименование: stringOf(supplier.ГрузоотправительНаименование) || name,
    ГрузоотправительКодСтраныОтправки: "RU",
    Получатель: org,
    Получатель_Type: `StandardODATA.${orgSet}`,
    ПолучательКодСтраны: "KZ",
    ПолучательКодСтраныДоставки: "KZ",
    Грузополучатель: org,
    Грузополучатель_Type: `StandardODATA.${orgSet}`,
    ГрузополучательКодСтраныОтправки: "KZ",
    АвтомобильныйТранспорт: false,
    Перевозчик_Type: "StandardODATA.Undefined",
    ...picked(doc, ["Автор_Key"]),
  };
  const required = [
    "АдресОтправки",
    "АдресДоставки",
    "СкладПолучатель",
    "СкладДоставкиИдентификатор",
    "ПоставщикНаименование",
    "ПолучательНаименование",
    "ПолучательИдентификатор",
    "ГрузополучательНаименование",
    "ГрузополучательИдентификатор",
    ...termsFields.slice(0, 4),
  ];
  const missing = required.filter((k) => !refOf(header[k]) || /^0001-01-01/.test(stringOf(header[k])));
  if (missing.length)
    throw new InputError(
      `Уточните реквизиты для ввоза: ${missing.join(", ")}. Проверьте карточку контрагента, договор и образец СНТ.`,
    );
  return header;
}

const RECENT_SNTS = 3;
/**
 * НДС строк — как в последних СНТ организации на ввоз: в одних базах «Без НДС», в других ставка 0 %.
 * Разнобой или ставка, которой больше нет, — 0 % без отметки «Без НДС» (так в инструкции бухгалтера).
 */
async function historyVat(conn: Connection, history: Row[]) {
  const sections = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"];
  const recent = history.filter((d) => sections.some((s) => rowsOf(d, s).length)).slice(0, RECENT_SNTS);
  const seen = new Set(
    recent.flatMap((d) =>
      sections.flatMap((s) => rowsOf(d, s).map((r) => `${r.БезНДС === true}|${refOf(r.СтавкаНДС_Key)}`)),
    ),
  );
  if (seen.size !== 1) return undefined;
  const [flag, key] = [...seen][0]!.split("|") as [string, string];
  const without = flag === "true";
  if (!key) return without ? { key: "00000000-0000-0000-0000-000000000000", without } : undefined;
  const rate = (await fetchByKeys(conn.client, "Catalog_СтавкиНДС", [key])).rows[0];
  return rate && !rate.DeletionMark ? { key: refOf(rate.Ref_Key), without } : undefined;
}

export async function prepareImportSnt(
  conn: Connection,
  receipt: Row,
  weights: Weight[],
  on: string,
  options: {
    reference?: Row | undefined;
    items?: Map<string, Row>;
    lineDecisions?: LineDecision[] | undefined;
    invoiceLines?: z.infer<typeof invoiceLineSchema>[] | undefined;
    invoiceTotal?: number | undefined;
    supplierInn?: string | undefined;
    supplierName?: string | undefined;
    contractNumber?: string | undefined;
  } = {},
) {
  await requireEntity(conn, [SNT], "Документ СНТ");
  checkReceipt(receipt);
  const goods = [...rowsOf(receipt, "Товары")].sort((a, b) => Number(a.LineNumber) - Number(b.LineNumber));
  if (!options.invoiceLines && !weights.length) weightsByLine(goods, weights);
  const items =
    options.items ??
    new Map(
      (
        await fetchByKeys(
          conn.client,
          ITEM,
          goods.map((g) => refOf(g.Номенклатура_Key)),
        )
      ).rows.map((r) => [refOf(r.Ref_Key), r]),
    );
  const masses = weightsByLine(
    goods,
    options.invoiceLines
      ? invoiceWeights(goods, items, options.invoiceLines, receipt.СуммаДокумента, options.invoiceTotal)
      : weights,
  );
  const org = requiredRef(receipt.Организация_Key, "организацию");
  const cp = requiredRef(receipt.Контрагент_Key, "поставщика");
  const reference = options.reference;
  // На части публикаций 1С сравнение перечислений в $filter возвращает пустую выборку.
  const scope = and(
    "DeletionMark eq false",
    cmp("Организация_Key", "eq", odataGuid(org)),
    cmp("Date", reference ? "lt" : "le", `datetime'${reference ? reference.Date : on + "T23:59:59"}'`),
  );
  const kinds = { ВидОперации: "Ввоз", ВидВвоза: "Импорт", Направление: "Исходящий" };
  const loadHistory = (filter: string) =>
    fetchAll(
      conn.client,
      SNT,
      {
        filter,
        select: [
          "Ref_Key",
          "Number",
          "Date",
          "Статус",
          "Контрагент_Key",
          "ДоговорПоставки_Key",
          ...Object.keys(kinds),
          "АвтомобильныйТранспорт",
          "ТоварыВС",
          "ТоварыЭкспортныйКонтроль",
        ],
        orderby: "Date desc",
      },
      conn.behavior.pageSize,
      conn.behavior.maxRows,
    );
  let page;
  try {
    page = await loadHistory(
      and(scope, ...Object.entries(kinds).map(([k, v]) => cmp(k, "eq", odataString(v)))),
    );
  } catch (e) {
    if (!(e instanceof ODataError && (e.kind === "bad_request" || e.kind === "server"))) throw e;
  }
  if (!page?.rows.length) page = await loadHistory(scope);
  if (page.truncated)
    throw new InputError(
      "История СНТ на ввоз прочитана не полностью. Нельзя однозначно проверить образцы товаров.",
    );
  const history = page.rows
    .filter(
      (r) =>
        Object.entries(kinds).every(([k, v]) => r[k] === v) &&
        SAMPLE_STATUSES.has(stringOf(r.Статус)) &&
        (!reference || refOf(r.Ref_Key) !== refOf(reference.Ref_Key)),
    )
    .sort((a, b) => stringOf(b.Date).localeCompare(stringOf(a.Date)));
  const chosen = history.find((r) => refOf(r.Контрагент_Key) === cp) ?? history[0];
  if (!chosen)
    throw new InputError(
      "У организации нет прошлой СНТ на ввоз. Уточните образец с виртуальным складом получателя.",
    );
  const sample = await getDoc(conn, SNT, String(chosen.Ref_Key), "СНТ-образец");
  const sameTerms = history.find(
    (r) =>
      refOf(r.Контрагент_Key) === cp &&
      refOf(r.ДоговорПоставки_Key) === refOf(receipt.ДоговорКонтрагента_Key),
  );
  const terms =
    sameTerms &&
    (sameTerms.Ref_Key === sample.Ref_Key
      ? sample
      : await getDoc(conn, SNT, String(sameTerms.Ref_Key), "СНТ по договору"));
  const header = await importHeader(conn, receipt, sample, terms, options.supplierInn, options);
  const unitRefs = goods.map(
    (g) =>
      refOf(g.ЕдиницаИзмерения_Key) ||
      refOf(items.get(refOf(g.Номенклатура_Key))?.БазоваяЕдиницаИзмерения_Key),
  );
  const units = new Map(
    (await fetchByKeys(conn.client, UNIT, unitRefs, { select: ["Ref_Key", "Code"] })).rows.map((r) => [
      refOf(r.Ref_Key),
      stringOf(r.Code),
    ]),
  );
  const vat = (await historyVat(conn, history)) ?? {
    key: requiredRef((await vatRateRefs(conn, ["0%"])).get("0%"), "ставку НДС 0 %"),
    without: false,
  };
  const tables = importTables(
    goods,
    items,
    units,
    masses,
    history,
    sample,
    vat,
    receipt.СуммаДокумента,
    options.lineDecisions,
  );
  const number = reference ? stringOf(reference.Number) : (await planEsfNumber(conn, SNT, on, org)).number;
  if (!reference) {
    const busy = await checkEsfNumber(conn, SNT, number, on, org);
    if (busy.refuse) throw new InputError(busy.refuse.replaceAll("ЭСФ", "СНТ"));
  }
  const short = sntNumberLike(sample, number);
  if (!short) throw new InputError("Формат номера СНТ в образце не распознан. Уточните нумерацию.");
  const payload: Row = {
    ...header,
    ...tables,
    Number: number,
    НомерСНТ: short,
    Date: reference ? reference.Date : docDate(on),
    ДатаОтгрузкиТовара: on + "T00:00:00",
    ДокументОснование: receipt.Ref_Key,
    ДокументОснование_Type: `StandardODATA.${RECEIPT}`,
  };
  const warnings: string[] = [];
  const fitted = await fitToMetadata(conn, SNT, payload, warnings, new Set(["Состояние"]));
  // Неполный черновик 1С сохранит молча, включая отсутствие веса или ставки в табличной части.
  for (const [key, value] of Object.entries(payload))
    if (value !== undefined && value !== "" && !Array.isArray(value) && !(key in fitted))
      throw new InputError(`В публикации СНТ отсутствует поле ${key}. Проверьте метаданные документа.`);
  for (const section of ["ТоварыВС", "ТоварыЭкспортныйКонтроль"] as const) {
    const before = tables[section];
    const after = rowsOf(fitted, section);
    if (
      before.length !== after.length ||
      before.some((r, i) => Object.keys(r).some((k) => r[k] && !(k in after[i]!)))
    )
      throw new InputError(
        `Публикация СНТ не содержит всех полей строк ${section}. Проверьте метаданные: ${warnings.join(" ")}`,
      );
  }
  const recent = history.slice(0, RECENT_SNTS);
  if (recent.length && recent.every((d) => d.АвтомобильныйТранспорт === true))
    warnings.push(
      "В прошлых СНТ организации указан автомобильный транспорт; в черновике перевозка пуста — заполните её по документам перевозки перед отправкой.",
    );
  return {
    payload: fitted,
    notes: [
      `Образец шапки: СНТ ${label(sample)}. Масса брутто из ТОРГ-12 записывается как вес нетто.`,
      ...warnings,
    ],
  };
}

export function registerSntImportTools(server: McpServer, ctx: ServerContext) {
  server.registerTool(
    "write.snt.create_import_draft",
    {
      title: "Черновик СНТ на ввоз по поступлению «Импорт»",
      description:
        "СНТ на ввоз из РФ по проведённому поступлению. Масса брутто каждой строки в кг обязательна. Только запись черновика. При дубле сообщает номер. comparisonRef позволяет заново рассчитать существующую СНТ только для сравнения, по истории до неё.",
      inputSchema: {
        database: databaseField,
        basisRef: guid.describe("Ref_Key поступления «Импорт»"),
        organizationRef: guid.optional().describe("Выбранная организация поступления"),
        weights: z.array(weightSchema).optional(),
        lineDecisions: z
          .array(decisionSchema)
          .optional()
          .describe("Раздел или признак происхождения по номерам строк, явно уточнённые бухгалтером"),
        invoiceLines: z
          .array(invoiceLineSchema)
          .optional()
          .describe("Строки ТОРГ-12 для сверки с поступлением по артикулу, количеству, цене и сумме"),
        invoiceTotal: z.number().positive().optional().describe("Напечатанный итог ТОРГ-12 в RUB"),
        date: dateField("Дата оформления и отгрузки, по умолчанию сегодня").optional(),
        supplierInn: z
          .string()
          .regex(/^(?:\d{10}|\d{12})$/)
          .optional(),
        supplierName: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Поставщик ТОРГ-12 для сверки, когда ИНН не указан"),
        contractNumber: z.string().trim().min(1).optional().describe("Номер контракта по ТОРГ-12 для сверки"),
        comparisonRef: guid.optional().describe("СНТ для контрольного предпросмотра"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    (a) =>
      importTool(ctx, "write.snt.create_import_draft", a, async (conn) => {
        if (a.comparisonRef && a.confirm)
          throw new InputError("Контрольный предпросмотр существующей СНТ доступен только без записи.");
        await requireEntity(conn, [SNT], "Документ СНТ");
        const doc = await getDoc(conn, RECEIPT, a.basisRef, "Поступление");
        checkReceipt(doc);
        if (a.organizationRef && refOf(doc.Организация_Key) !== refOf(a.organizationRef))
          throw new InputError("Поступление относится к другой организации.");
        const live = await linkedSnts(conn, doc, !!a.comparisonRef);
        const reference = a.comparisonRef
          ? live.find(
              (r) =>
                refOf(r.Ref_Key) === refOf(a.comparisonRef) &&
                r.ВидОперации === "Ввоз" &&
                r.Организация_Key === doc.Организация_Key &&
                r.Контрагент_Key === doc.Контрагент_Key,
            )
          : undefined;
        if (a.comparisonRef && !reference)
          throw new InputError("СНТ для сравнения не относится к этому поступлению на ввоз.");
        if (!reference && live.length)
          throw new InputError(
            `По поступлению уже есть СНТ ${label(live[0]!)} (Ref_Key ${live[0]!.Ref_Key}). Дубль не создаём.`,
          );
        if (!doc.Posted) throw new InputError("Сначала проведите поступление «Импорт».");
        const day = reference ? stringOf(reference.Date).slice(0, 10) : (a.date ?? kzNow().date);
        if (reference && a.date && a.date !== day)
          throw new InputError("Дата сравнения должна совпадать с датой исходной СНТ.");
        if (
          (a.invoiceTotal !== undefined) !== (a.invoiceLines !== undefined) ||
          (a.invoiceLines && a.weights)
        )
          throw new InputError("Передайте либо массы строк, либо строки ТОРГ-12 с итогом.");
        const { payload, notes } = await prepareImportSnt(conn, doc, a.weights ?? [], day, {
          reference,
          supplierInn: a.supplierInn,
          supplierName: a.supplierName,
          contractNumber: a.contractNumber,
          invoiceLines: a.invoiceLines,
          lineDecisions: a.lineDecisions,
          invoiceTotal: a.invoiceTotal,
        });
        if (reference)
          return ok({
            dryRun: true,
            comparisonRef: reference.Ref_Key,
            payload,
            notes,
            note: "Сравнение с существующей СНТ. Запись недоступна.",
          });
        const result = await createOrPreview(conn, SNT, payload, a.confirm, notes);
        return result.isError
          ? result
          : ok({
              ...result.structuredContent,
              basisNumber: doc.Number,
              basisDate: doc.Date,
              sntNumber: payload.НомерСНТ,
              currency: "RUB",
            });
      }),
  );
  server.registerTool(
    "write.snt.link_import_receipt",
    {
      title: "Указать входящую СНТ в поступлении и перепровести",
      description:
        "Сверяет основание СНТ, берёт НомерСНТ и дату из записанного документа, обновляет поступление и проверяет проведение.",
      inputSchema: {
        database: databaseField,
        basisRef: guid.describe("Ref_Key поступления"),
        sntRef: guid.describe("Ref_Key записанной СНТ"),
        confirm: confirmField,
      },
      outputSchema: patchResultSchema,
    },
    (a) =>
      importTool(ctx, "write.snt.link_import_receipt", a, async (conn) => {
        const doc = await getDoc(conn, RECEIPT, a.basisRef, "Поступление");
        checkReceipt(doc);
        const snt = await getDoc(conn, SNT, a.sntRef, "СНТ");
        if (
          snt.DeletionMark ||
          DEAD_STATUSES.has(stringOf(snt.Статус)) ||
          snt.ВидОперации !== "Ввоз" ||
          snt.ДокументОснование_Type !== `StandardODATA.${RECEIPT}` ||
          refOf(snt.ДокументОснование) !== refOf(a.basisRef) ||
          snt.Организация_Key !== doc.Организация_Key ||
          snt.Контрагент_Key !== doc.Контрагент_Key
        )
          throw new InputError("Выберите действующую СНТ на ввоз по этому поступлению.");
        if (
          cents(positive(snt.СуммаДокумента, "сумму СНТ")) !==
          cents(positive(doc.СуммаДокумента, "сумму поступления"))
        )
          throw new InputError(
            "Сумма записанной СНТ отличается от поступления. Сверьте документы перед привязкой.",
          );
        const number = stringOf(snt.НомерСНТ),
          day = stringOf(snt.Date).slice(0, 10);
        if (!number || !/^\d{4}-\d{2}-\d{2}$/.test(day))
          throw new InputError("В записанной СНТ отсутствует номер или дата.");
        if (
          doc.ВидВходящегоДокумента === "СНТ" &&
          stringOf(doc.НомерВходящегоДокумента) &&
          stringOf(doc.НомерВходящегоДокумента) !== number
        )
          throw new InputError("В поступлении уже указан другой номер СНТ. Сверьте входящий документ.");
        const fields = {
          ВидВходящегоДокумента: "СНТ",
          НомерВходящегоДокумента: number,
          ДатаВходящегоДокумента: day + "T00:00:00",
        };
        const matches = (r: Row) => Object.entries(fields).every(([k, v]) => stringOf(r[k]) === v);
        if (!a.confirm)
          return patchOrPreview(conn, RECEIPT, a.basisRef, fields, false, [
            "После записи входящих реквизитов поступление будет проведено заново.",
          ]);
        const path = `${RECEIPT}(${odataGuid(a.basisRef)})`;
        const post = () => conn.client.action(path + "/Post?$format=json");
        const read = () => getDoc(conn, RECEIPT, a.basisRef, "Поступление");
        if (!matches(doc)) {
          if (doc.Posted) {
            await conn.client.action(path + "/Unpost?$format=json");
            if ((await read()).Posted)
              throw new InputError("1С не подтвердила отмену проведения поступления. Проверьте документ.");
          }
          try {
            await patchOrPreview(conn, RECEIPT, a.basisRef, fields, true);
          } catch (error) {
            if (!doc.Posted) throw error;
            const restored = await post()
              .then(read)
              .then((r) => r.Posted === true)
              .catch(() => false);
            throw new InputError(
              `Ошибка записи входящих реквизитов СНТ: ${(error as Error).message}. ${
                restored
                  ? "Проведение поступления восстановлено. Сверьте входящие реквизиты."
                  : "Поступление требует проведения в 1С."
              }`,
            );
          }
        }
        let postError = "";
        if (!doc.Posted || !matches(doc)) {
          try {
            await post();
          } catch (e) {
            postError = (e as Error).message;
          }
        }
        const saved = await read();
        if (!saved.Posted && postError)
          throw new InputError(
            `Реквизиты СНТ записаны, перепроведение поступления не подтверждено. Проверьте проведение в 1С: ${postError}`,
          );
        if (!saved.Posted || !matches(saved))
          throw new InputError(
            "1С не подтвердила проведение или входящие реквизиты поступления. Проверьте документ.",
          );
        return ok({
          updated: true,
          ref: a.basisRef,
          entitySet: RECEIPT,
          number: saved.Number,
          total: saved.СуммаДокумента,
          currency: "RUB",
          note: `Поступление № ${saved.Number} от ${stringOf(saved.Date).slice(0, 10)} проведено. СНТ № ${number} от ${day} записана в поступление. Сумма ${saved.СуммаДокумента} RUB. Перед подписанием проверьте разделы ВС/ЭК, вес и реквизиты поставки в черновике.`,
          sntNumber: number,
          date: day,
          posted: true,
        });
      }),
  );
}
