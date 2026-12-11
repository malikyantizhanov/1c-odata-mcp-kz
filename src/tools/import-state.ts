import { createHash } from "node:crypto";
import { InputError } from "../errors.js";
import type { ODataEntity } from "../types/odata.js";
import type { ODataClient } from "../odata/client.js";
import { fetchByKeys } from "../odata/pagination.js";

export const importEntities: Record<string, string> = {
  "write.snt.create_draft": "Document_СНТ",
  "write.snt.create_import_draft": "Document_СНТ",
  "write.purchase.create_import_receipt": "Document_ПоступлениеТоваровУслуг",
  "write.catalog.copy_import_item": "Catalog_Номенклатура",
};

const stringOf = (value: unknown) => String(value ?? "").trim();
export const partyText = (v: unknown) =>
  stringOf(v)
    .toLocaleLowerCase("ru")
    .replace(/[«»"'№\s.]+/g, "");

export const partyInn = (party: ODataEntity) =>
  stringOf(party.ИдентификационныйКодЛичности) ||
  stringOf(party.ИНН) ||
  stringOf(party.НомерНалоговойРегистрацииВСтранеРезидентства);

type SupplierSource = { supplierInn?: string | undefined; supplierName?: string | undefined };

export function invoiceSupplier(party: ODataEntity, source: SupplierSource) {
  const names = [party.Description, party.НаименованиеПолное, party.НаименованиеДляПечати]
    .map(partyText)
    .filter(Boolean);
  const id = partyInn(party);
  if (
    party.DeletionMark ||
    party.IsFolder ||
    (source.supplierInn && id && source.supplierInn !== id) ||
    (source.supplierName &&
      source.supplierName !== source.supplierInn &&
      names.length > 0 &&
      !names.includes(partyText(source.supplierName)))
  )
    throw new InputError(
      "Поставщик в ТОРГ-12 отличается от карточки поступления. Сверьте наименование и ИНН.",
    );
  return names;
}

export function verifySupplier(
  cp: string,
  party: ODataEntity,
  snt: ODataEntity,
  source: SupplierSource = {},
) {
  const names = invoiceSupplier(party, source);
  if (!names.length) {
    const printed =
      source.supplierName && source.supplierName !== source.supplierInn
        ? source.supplierName
        : snt.ПоставщикНаименование;
    if (partyText(printed)) names.push(partyText(printed));
  }
  const inn = partyInn(party) || stringOf(source.supplierInn) || stringOf(snt.ПоставщикИдентификатор);
  if (
    !/^(?:\d{10}|\d{12})$/.test(inn) ||
    (source.supplierInn && source.supplierInn !== inn) ||
    ["Поставщик", "Грузоотправитель"].some(
      (role) =>
        stringOf(snt[role]).toLowerCase() !== cp ||
        !names.includes(partyText(snt[role + "Наименование"])) ||
        stringOf(snt[role + "Идентификатор"]) !== inn ||
        (snt[role + "_Type"] && snt[role + "_Type"] !== "StandardODATA.Catalog_Контрагенты"),
    )
  )
    throw new InputError(
      "Поставщик или грузоотправитель СНТ расходится с карточкой контрагента или ТОРГ-12. Сверьте наименование и идентификатор.",
    );
}

export const receiptHeaderFields = [
  "Организация_Key",
  "Контрагент_Key",
  "ДоговорКонтрагента_Key",
  "ВалютаДокумента_Key",
  "Склад_Key",
  "СчетУчетаРасчетовСКонтрагентом_Key",
  "СчетУчетаРасчетовПоАвансам_Key",
  "ВидУчетаНУ_Key",
  "УчитыватьКПН",
  "СобытиеОС_Key",
  "Автор_Key",
  "Ответственный_Key",
  "ПодразделениеОрганизации_Key",
  "СтруктурноеПодразделение_Key",
  "ВидОперации",
  "УчитыватьНДС",
  "СуммаВключаетНДС",
  "ТипЦен_Key",
];
export const receiptAccountingFields = [
  "СчетУчетаБУ_Key",
  "СчетУчетаНУ_Key",
  "НДСВидОборота",
  "НДСВидПоступления_Key",
];

const numericFields = new Set([
  "LineNumber",
  "НомерСтрокиСНТ",
  "СуммаДокумента",
  "КурсВзаиморасчетов",
  "КратностьВзаиморасчетов",
  "КурсВалюты",
  "Количество",
  "Цена",
  "Сумма",
  "Коэффициент",
  "КоэффициентПересчета",
  "СуммаБезНалогов",
  "ОборотПоРеализации",
  "СтавкаНДСЧисло",
  "СуммаНДС",
  "ВесНетто",
  "ВесБрутто",
]);

export function entityTag(row: ODataEntity): string | undefined {
  const tag = row["odata.etag"] ?? row["@odata.etag"];
  if (typeof tag === "string" && tag) return tag;
  const version = row.DataVersion;
  return typeof version === "string" && version ? 'W/"' + version + '"' : undefined;
}

// 1С дополняет сохранённые строки пустыми полями и отдаёт некоторые числа строками.
function values(row: ODataEntity, keys: string[]) {
  return keys.map((k) => {
    const v = row[k] ?? (k === "СтавкаНДСЧисло" || k === "СуммаНДС" ? 0 : undefined);
    if (
      v == null ||
      v === false ||
      v === "00000000-0000-0000-0000-000000000000" ||
      v === "StandardODATA.Undefined"
    )
      return "";
    if (k === "Date") return String(v).slice(0, 10);
    const text = String(v).trim();
    if (numericFields.has(k)) {
      const decimal = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
      if (decimal) {
        const fraction = decimal[3] ?? "";
        const digits = (decimal[2] + fraction).replace(/^0+/, "");
        if (!digits) return "0";
        const significant = digits.replace(/0+$/, "");
        const exponent =
          BigInt(decimal[4] ?? 0) + BigInt(digits.length - significant.length - fraction.length);
        return (decimal[1] === "-" ? "-" : "") + significant + "e" + exponent;
      }
    }
    return text;
  });
}
function rows(doc: ODataEntity, section: string, keys: string[]) {
  return [...((doc[section] as ODataEntity[] | undefined) ?? [])]
    .sort((a, b) => Number(a.LineNumber) - Number(b.LineNumber))
    .map((r) => values(r, keys));
}
function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
export function receiptFingerprint(doc: ODataEntity) {
  return digest([
    invoiceIdentity(doc),
    values(doc, [
      ...receiptHeaderFields,
      "Date",
      "СуммаДокумента",
      "КурсВзаиморасчетов",
      "КратностьВзаиморасчетов",
    ]),
    rows(doc, "Товары", [
      ...receiptAccountingFields,
      "LineNumber",
      "Номенклатура_Key",
      "ЕдиницаИзмерения_Key",
      "СтавкаНДС_Key",
      "СуммаНДС",
      "СтавкаНДСЧисло",
      "БезНДС",
      "Количество",
      "Цена",
      "Сумма",
      "Коэффициент",
    ]),
    ...["Услуги", "ОС"].map((section) => (doc[section] as unknown[] | undefined)?.length ?? 0),
  ]);
}
/** Согласованные реквизиты основания СНТ и состояние проведения. */
export function basisFingerprint(doc: ODataEntity, includeVersion = false) {
  return digest([
    receiptFingerprint(doc),
    invoiceSources(doc).conflict,
    ...(includeVersion ? [entityTag(doc) ?? ""] : []),
    values(doc, ["Ref_Key", "Number", "Posted", "DeletionMark", "ВидОперацииСНТ"]),
  ]);
}

export function saleBasisFingerprint(doc: ODataEntity) {
  const fields = ["Поставщик", "Получатель", "Грузоотправитель", "Грузополучатель"].flatMap((role) =>
    ["", "_Key", "_Type", "Наименование", "Идентификатор"].map((suffix) => role + suffix),
  );
  return (
    "sale:" +
    digest([
      basisFingerprint(doc, true),
      values(doc, [...fields, "АдресДоставки", "АдресОтправки"]),
      rows(doc, "Товары", ["ВесНетто", "ВесБрутто"]),
    ])
  );
}

const normalizedRef = (v: unknown) =>
  stringOf(v)
    .replace(/^00000000-0000-0000-0000-000000000000$/, "")
    .toLowerCase();

export function contractForParty(card: ODataEntity, party: unknown, org: unknown) {
  return (
    !card.DeletionMark &&
    !card.IsFolder &&
    (!normalizedRef(card.Owner_Key) || normalizedRef(card.Owner_Key) === normalizedRef(party)) &&
    (!normalizedRef(card.Организация_Key) || normalizedRef(card.Организация_Key) === normalizedRef(org))
  );
}

export function buyerContract(card: ODataEntity, party: unknown, org: unknown) {
  return (
    contractForParty(card, party, org) &&
    !!normalizedRef(card.Owner_Key) &&
    card.ВидДоговора === "СПокупателем"
  );
}

export function supplierContract(card: ODataEntity, party: unknown, org: unknown) {
  return (
    contractForParty(card, party, org) &&
    !!normalizedRef(card.Owner_Key) &&
    (!card.ВидДоговора || card.ВидДоговора === "СПоставщиком")
  );
}

/** Один снимок фактического основания и связанных карточек для предпросмотра, POST и сверки ответа. */
export async function saleSource(
  client: ODataClient,
  basis: ODataEntity,
  goods: unknown[],
  agreement: unknown,
  chooseAgreement?: (invalid: boolean) => Promise<ODataEntity | undefined>,
) {
  const refs = [...new Set(goods.map(normalizedRef))].sort();
  const contractRef = normalizedRef(agreement);
  const [items, contracts] = await Promise.all([
    fetchByKeys(client, "Catalog_Номенклатура", refs),
    fetchByKeys(client, "Catalog_ДоговорыКонтрагентов", contractRef ? [contractRef] : []),
  ]);
  const cards = items.rows.sort((a, b) => normalizedRef(a.Ref_Key).localeCompare(normalizedRef(b.Ref_Key)));
  if (cards.length !== refs.length || cards.some((r) => r.Услуга || r.DeletionMark || r.IsFolder))
    throw new InputError(
      "Сверьте номенклатуру реализации. Среди строк есть услуга, группа или недействующий товар.",
    );
  let contract = contracts.rows[0];
  if (chooseAgreement && (!contract || !buyerContract(contract, basis.Контрагент_Key, basis.Организация_Key)))
    contract = await chooseAgreement(!!contractRef);
  if (
    (contractRef && !contract) ||
    (contract && !buyerContract(contract, basis.Контрагент_Key, basis.Организация_Key))
  )
    throw new InputError(
      "Договор реализации недействителен или принадлежит другой стороне. Сверьте договор.",
    );
  const fingerprint = digest([
    saleBasisFingerprint(basis),
    normalizedRef(contract?.Ref_Key),
    contract &&
      values(contract, [
        "Owner_Key",
        "Организация_Key",
        "ВидДоговора",
        "НомерДоговора",
        "ДатаДоговора",
        "ВалютаВзаиморасчетов_Key",
      ]),
    cards.map((r) =>
      values(r, ["Ref_Key", "КодТНВЭД", "БазоваяЕдиницаИзмерения_Key", "Description", "НаименованиеПолное"]),
    ),
  ]);
  return { items: cards, contract, fingerprint };
}

export function importBasisFingerprint(receipt: ODataEntity, items: ODataEntity[]) {
  return digest([
    basisFingerprint(receipt),
    items
      .map((item) => [stringOf(item.Ref_Key).toLowerCase(), stringOf(item.КодТНВЭД)])
      .sort(([a], [b]) => a!.localeCompare(b!)),
  ]);
}

export function importBasisState(basis: ODataEntity, items: ODataEntity[]) {
  const current = importBasisFingerprint(basis, items);
  // Привязка переносит согласованную ТОРГ-12 в комментарий. До привязки её номер мог быть только в файле.
  const withIncomingSnt = basis.ВидВходящегоДокумента === "СНТ" && !!invoiceIdentity(basis);
  return {
    current,
    beforeLink: withIncomingSnt ? importBasisFingerprint({ ...basis, Комментарий: "" }, items) : undefined,
  };
}

export function sntFingerprint(doc: ODataEntity, header: string[]) {
  const keys = [
    "LineNumber",
    "НомерСтрокиСНТ",
    "Товар",
    "Товар_Type",
    "ТоварНаименование",
    "ПризнакПроисхождения",
    "ЕдиницаИзмерения_Key",
    "ЕдиницаИзмеренияКод",
    "КодТНВЭД",
    "GTIN",
    "КоэффициентПересчета",
    "Количество",
    "Цена",
    "СуммаБезНалогов",
    "Сумма",
    "ОборотПоРеализации",
    "СтавкаНДС_Key",
    "СтавкаНДСЧисло",
    "СуммаНДС",
    "БезНДС",
    "ВесНетто",
    "ВесБрутто",
  ];
  return digest([
    values(doc, header),
    (Array.isArray(doc.СведенияОГрузе) ? (doc.СведенияОГрузе as ODataEntity[]) : []).map((r) =>
      Object.entries(r)
        .filter(([k]) => k !== "Ref_Key" && !k.includes("@") && !k.startsWith("odata."))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key]) => [key, ...values(r, [key])]),
    ),
    ...["ТоварыВС", "ТоварыЭкспортныйКонтроль", "Товары"].map((section) => rows(doc, section, keys)),
  ]);
}

export const recipientFields = [
  "Получатель",
  "Получатель_Type",
  "Грузополучатель",
  "Грузополучатель_Type",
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
export const supplierFields = [
  "ПоставщикНаименование",
  "ПоставщикИдентификатор",
  "ГрузоотправительНаименование",
  "ГрузоотправительИдентификатор",
  "АдресОтправки",
  "СкладОтправкиИдентификатор",
  "КодОГДПоставщика",
];
export const termsFields = [
  "ДоговорПоставкиДата",
  "ДоговорПоставкиНомер",
  "ДоговорПоставкиУсловияОплаты",
  "ДоговорПоставкиУсловияПоставки",
  "УникальныйНомерВалютногоКонтроля",
];

export const sntHeaderFields = [
  ...recipientFields,
  ...supplierFields,
  ...termsFields,
  "НомерСНТ",
  "Date",
  "ДатаОтгрузкиТовара",
  "Статус",
  "Состояние",
  "ТипСНТ",
  "Направление",
  "ВидОперации",
  "ВидВвоза",
  "Валюта_Key",
  "ВалютаКод",
  "КурсВалюты",
  "Организация_Key",
  "Контрагент_Key",
  "ДоговорПоставки_Key",
  "Поставщик",
  "Грузоотправитель",
  "ПоставщикНерезидент",
  "ГрузоотправительНерезидент",
  "ПолучательНерезидент",
  "ГрузополучательНерезидент",
  "Поставщик_Type",
  "Грузоотправитель_Type",
  "ПоставщикКодСтраны",
  "ПоставщикКодСтраныОтправки",
  "ГрузоотправительКодСтраныОтправки",
  "ПолучательКодСтраны",
  "ПолучательКодСтраныДоставки",
  "ГрузополучательКодСтраныДоставки",
  "ГрузополучательКодСтраныОтправки",
  "ДокументОснование",
  "ДокументОснование_Type",
  "СуммаДокумента",
  "ЕстьТоварыЭК",
  "АвтомобильныйТранспорт",
  "Перевозчик",
  "НомерТС",
  "ГосномерПрицепа",
  "Водитель",
];
export const sntState = (doc: ODataEntity) => sntFingerprint(doc, sntHeaderFields);

export function invoiceSources(doc: ODataEntity) {
  const marker = /ТОРГ-12 № ([^\r\n]+?) от (\d{4}-\d{2}-\d{2})(?=[\s,;.)]|$)/iu;
  const note = String(doc.Комментарий ?? "");
  const saved = new RegExp("Источник поступления:\\s*" + marker.source, "iu").exec(note) ?? marker.exec(note);
  const comment = saved ? { number: saved[1]!, date: saved[2]! } : undefined;
  const number = String(doc.НомерВходящегоДокумента ?? "").trim(),
    date = String(doc.ДатаВходящегоДокумента ?? "").slice(0, 10);
  const header =
    doc.ВидВходящегоДокумента !== "СНТ" && number && date && !date.startsWith("0001")
      ? { number, date }
      : undefined;
  return {
    comment,
    header,
    conflict: !!(header && comment && (header.number !== comment.number || header.date !== comment.date)),
  };
}

export function invoiceIdentity(doc: ODataEntity) {
  const { header, comment } = invoiceSources(doc);
  return header ?? comment;
}

export function invoiceKey(doc: ODataEntity, invoice = invoiceIdentity(doc)) {
  if (invoice)
    return ["Document_СНТ", doc.Организация_Key, doc.Контрагент_Key, invoice.number, invoice.date].map((v) =>
      String(v ?? "")
        .trim()
        .normalize()
        .toUpperCase(),
    );
}

export function importFingerprint(entitySet: string, doc: ODataEntity) {
  if (entitySet === "Document_СНТ") return sntState(doc);
  if (entitySet === "Document_ПоступлениеТоваровУслуг")
    return digest([receiptFingerprint(doc), invoiceSources(doc).conflict]);
  return digest(
    values(doc, [
      "Артикул",
      "Услуга",
      "IsFolder",
      "Description",
      "НаименованиеПолное",
      "КодТНВЭД",
      "ВидНДСПриИмпорте",
      "Parent_Key",
      "НоменклатурнаяГруппа_Key",
      "БазоваяЕдиницаИзмерения_Key",
      "СтавкаНДС_Key",
      "ВидНоменклатуры_Key",
      "КоэффициентРасчетаОблагаемойБазыАкциза",
    ]),
  );
}
