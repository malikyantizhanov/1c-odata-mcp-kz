import { sameRef } from "../odata/guid.js";
import { wrapExecution } from "../odata/write-operation-context.js";
import type { CallToolResult as ReceiptResult } from "@modelcontextprotocol/sdk/types.js";
import { WriteReview } from "../odata/write-verification.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SntForm, sntAnswers, catalogField, seriesExample, seriesOptions } from "./snt-questions.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import { sntNumberConflict } from "../odata/snt-series.js";
import { ODataError } from "../odata/errors.js";
import { docDate, kzNow } from "../odata/kz-time.js";
import { fetchAll, fetchByKeys } from "../odata/pagination.js";
import { requireEntity } from "../odata/publication.js";
import { and, or, contains, cmp, odataGuid, odataString } from "../odata/query.js";
import { createResultSchema, patchResultSchema } from "../schemas/output.js";
import type { ODataEntity } from "../types/odata.js";
import { databaseField, dateField, ok } from "./_shared.js";
import { fitToMetadata } from "./esf-create.js";
import { addressOf } from "./esf-fill.js";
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
  importLineKey,
  importTool,
  decisionSchema,
  type LineDecision,
  invoiceLineSchema,
  invoiceWeights,
  invoiceOrder,
  goodsSignature,
  weightsByLine,
  weightSchema,
  type Weight,
} from "./import-goods.js";
import {
  DEAD_STATUSES,
  getDoc,
  SAMPLE_STATUSES,
  SNT,
  sntNumberLike,
  planSntNumber,
  sntsOnBases,
} from "./snt-create.js";
import {
  entityTag,
  basisFingerprint,
  importBasisFingerprint,
  importBasisState,
  partyInn,
  partyText,
  verifySupplier,
  receiptFingerprint,
  sntState,
  recipientFields,
  supplierFields,
  termsFields,
  sntHeaderFields,
  invoiceIdentity,
  invoiceSources,
  invoiceKey,
} from "./import-state.js";
import { vatKey, vatRateRefs } from "./write-kz.js";
import { confirmField, createOrPreview, patchOrPreview } from "./write.js";

type Row = ODataEntity;
const IMPORT_DRAFT = "write.snt.create_import_draft";
const orgSet = "Catalog_Организации";
const label = (d: Row) => `№ ${d.НомерСНТ || d.Number} от ${stringOf(d.Date).slice(0, 10)}`;

function checkReceipt(doc: Row) {
  if (doc.DeletionMark || doc.ВидОперации !== "Импорт")
    throw new InputError("Выберите действующее поступление с видом операции «Импорт».");
  if (!rowsOf(doc, "Товары").length || ["Услуги", "ОС"].some((s) => rowsOf(doc, s).length))
    throw new InputError("Для СНТ нужно поступление только с товарными строками. Уточните основание.");
}

async function linkedSnts(
  conn: Connection,
  doc: Row,
  invoice = invoiceIdentity(doc),
  answers?: Record<string, string>,
) {
  const ref = requiredRef(doc.Ref_Key, "ссылку поступления");
  const bases = new Set([ref]);
  const receiptsByRef = new Map([[ref, doc]]);
  const form = new SntForm(answers);
  // При замене через F9 номер первички иногда появляется только в копии.
  const primary = invoice
    ? or(
        cmp("НомерВходящегоДокумента", "eq", odataString(invoice.number)),
        contains("Комментарий", "ТОРГ-12 № " + invoice.number + " от " + invoice.date),
      )
    : undefined;
  const parties = and(
    cmp("Организация_Key", "eq", odataGuid(stringOf(doc.Организация_Key))),
    cmp("Контрагент_Key", "eq", odataGuid(stringOf(doc.Контрагент_Key))),
  );
  const pending = new Set(await conn.client.pendingImportBases(stringOf(doc.Организация_Key)));
  const { rows: relatives, truncated } = await fetchAll(
    conn.client,
    RECEIPT,
    {
      filter: and(parties, or(primary, "DeletionMark eq true")),
      orderby: "Ref_Key",
      select: [
        "Ref_Key",
        "Date",
        "Number",
        "DeletionMark",
        "ВидОперации",
        "ВидВходящегоДокумента",
        "НомерВходящегоДокумента",
        "ДатаВходящегоДокумента",
        "Комментарий",
        "Товары",
        "ДоговорКонтрагента_Key",
      ],
    },
    conn.behavior.pageSize,
    Number.MAX_SAFE_INTEGER,
  );
  if (truncated) throw new InputError("Не удалось проверить все поступления по этой ТОРГ-12.");
  const uncertain = new Map<string, Row>();
  const itemRefs = (r: Row) =>
    new Set(
      rowsOf(r, "Товары")
        .map((line) => refOf(line.Номенклатура_Key))
        .filter(Boolean),
    );
  const currentItems = itemRefs(doc);
  for (const r of relatives) {
    if (r.ВидОперации !== "Импорт") continue;
    const { header, comment } = invoiceSources(r);
    const sameInvoice =
      invoice && [header, comment].some((s) => s?.number === invoice.number && s.date === invoice.date);
    if (!sameInvoice) {
      if (!r.DeletionMark || refOf(r.Ref_Key) === ref) continue;
      const previousItems = itemRefs(r);
      const shared = [...previousItems].filter((key) => currentItems.has(key)).length;
      const sameItems = shared === previousItems.size && shared === currentItems.size;
      const sameDayContract =
        sameRef(r.ДоговорКонтрагента_Key, doc.ДоговорКонтрагента_Key) &&
        stringOf(r.Date).slice(0, 10) === stringOf(doc.Date).slice(0, 10);
      if (!shared || !(sameItems || sameDayContract || pending.has(refOf(r.Ref_Key)))) continue;
      uncertain.set(refOf(r.Ref_Key), r);
    }
    bases.add(refOf(r.Ref_Key));
    if (!r.DeletionMark) receiptsByRef.set(refOf(r.Ref_Key), r);
  }
  const candidates = await sntsOnBases(conn, RECEIPT, bases);
  const live = candidates.filter((r) => !r.DeletionMark && !DEAD_STATUSES.has(stringOf(r.Статус)));
  const separate = new Set<string>();
  for (const [basis, r] of uncertain) {
    if (!pending.has(basis) && !live.some((snt) => refOf(snt.ДокументОснование) === basis)) continue;
    const match = form.field(
      "f9." + refOf(r.Ref_Key),
      "В 1С есть помеченное поступление № " +
        r.Number +
        " от " +
        stringOf(r.Date).slice(0, 10) +
        " с товарами этого поставщика. Это та же поставка или отдельная?",
      ["Та же поставка", "Отдельная поставка"],
    );
    if (match !== "Та же поставка") separate.add(basis);
  }
  form.check();
  await conn.client.checkRelatedImport(
    [...bases]
      .filter(
        (basis) =>
          basis !== ref &&
          pending.has(basis) &&
          !separate.has(basis) &&
          !live.some((snt) => refOf(snt.ДокументОснование) === basis),
      )
      .map((basis) => [IMPORT_DRAFT, basis.toUpperCase()]),
  );
  return {
    receipts: [...receiptsByRef.values()].map((r) => ({
      ref: r.Ref_Key,
      number: r.Number,
      date: stringOf(r.Date).slice(0, 10),
    })),
    live: candidates.filter((r) => !r.DeletionMark && !separate.has(refOf(r.ДокументОснование))),
    retired: candidates.filter((r) => r.DeletionMark).map((r) => refOf(r.Ref_Key)),
  };
}

function picked(source: Row, names: string[]): Row {
  return Object.fromEntries(names.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]));
}

const warehouseKey = (r: Row) =>
  JSON.stringify([
    refOf(r.СкладПолучатель),
    stringOf(r.СкладДоставкиИдентификатор),
    stringOf(r.АдресДоставки),
  ]);

const previousDeliverySchema = z.object({
  warehouse: guid,
  identifier: z.string().min(1),
  address: z.string().min(1),
});
type PreviousDelivery = z.infer<typeof previousDeliverySchema>;

async function recipientOf(
  conn: Connection,
  org: string,
  snt: Row,
  fill = false,
  previous?: PreviousDelivery,
  form?: SntForm,
) {
  if (
    refOf(snt.Получатель) !== org ||
    refOf(snt.Грузополучатель) !== org ||
    [snt.Получатель_Type, snt.Грузополучатель_Type].some((t) => t && t !== "StandardODATA." + orgSet) ||
    !refOf(snt.СкладПолучатель) ||
    snt.СкладПолучатель_Type !== "StandardODATA.Catalog_ВиртуальныеСклады" ||
    !stringOf(snt.СкладДоставкиИдентификатор) ||
    !stringOf(snt.АдресДоставки)
  )
    throw new InputError("Уточните грузополучателя и его виртуальный склад в СНТ.");
  const warehouseSet = "Catalog_ВиртуальныеСклады";
  const [orgCard, warehouse] = await Promise.all([
    getDoc(conn, orgSet, org, "Организация-получатель"),
    (await conn.available()).has(warehouseSet)
      ? getDoc(conn, warehouseSet, requiredRef(snt.СкладПолучатель, "виртуальный склад"), "Виртуальный склад")
      : undefined,
  ]);
  const owners = warehouse
    ? [
        warehouse.Организация_Key,
        warehouse.Владелец ?? warehouse.Владелец_Key,
        warehouse.Owner ?? warehouse.Owner_Key,
      ]
        .map(refOf)
        .filter(Boolean)
    : [];
  const wrongOwnerType =
    warehouse &&
    ["Владелец", "Owner"].some(
      (field) =>
        refOf(warehouse[field] ?? warehouse[field + "_Key"]) &&
        warehouse[field + "_Type"] &&
        warehouse[field + "_Type"] !== "StandardODATA." + orgSet,
    );
  if (
    warehouse?.DeletionMark ||
    wrongOwnerType ||
    owners.some((owner) => owner !== org) ||
    (warehouse && refOf(warehouse.Ref_Key) !== refOf(snt.СкладПолучатель))
  )
    throw new InputError(
      "Виртуальный склад в СНТ не принадлежит организации-грузополучателю. Сверьте склад.",
    );
  const external = stringOf(
    warehouse?.ИдентификаторСклада || warehouse?.Идентификатор || warehouse?.КодСклада,
  );
  const address = stringOf(warehouse?.Адрес || warehouse?.АдресДоставки);
  if (
    (external && external !== stringOf(snt.СкладДоставкиИдентификатор)) ||
    (address && partyText(address) !== partyText(snt.АдресДоставки))
  )
    throw new InputError(
      "Адрес или идентификатор доставки расходится с карточкой виртуального склада. Сверьте склад.",
    );
  if (!fill && !(owners.length && external && address)) {
    // Недостающие в карточке склада сведения подтверждает полный набор реквизитов в одной СНТ.
    const isImport = (r: Row) =>
      r.ВидОперации === "Ввоз" &&
      r.ВидВвоза === "Импорт" &&
      r.Направление === "Исходящий" &&
      SAMPLE_STATUSES.has(stringOf(r.Статус)) &&
      !sameRef(r.Ref_Key, snt.Ref_Key);
    let count = 0;
    const { rows } = await fetchAll(
      conn.client,
      SNT,
      {
        filter: and(
          "DeletionMark eq false",
          cmp("Организация_Key", "eq", odataGuid(org)),
          cmp("Date", "le", "datetime'" + stringOf(snt.Date).slice(0, 10) + "T23:59:59'"),
        ),
        orderby: "Date desc",
        select: [
          "Ref_Key",
          "ВидОперации",
          "ВидВвоза",
          "Направление",
          "Статус",
          "Получатель",
          "Грузополучатель",
          "СкладПолучатель",
          "СкладДоставкиИдентификатор",
          "АдресДоставки",
        ],
      },
      Math.min(20, conn.behavior.pageSize),
      conn.behavior.maxRows,
      (batch) => (count += batch.filter(isImport).length) >= RECENT_SNTS,
    );
    if (
      (rows.some(isImport) || !owners.length) &&
      !rows
        .filter(isImport)
        .slice(0, RECENT_SNTS)
        .some(
          (r) =>
            refOf(r.Получатель) === org &&
            refOf(r.Грузополучатель) === org &&
            refOf(r.СкладПолучатель) === refOf(snt.СкладПолучатель) &&
            ((!r.СкладДоставкиИдентификатор && owners.length) ||
              stringOf(r.СкладДоставкиИдентификатор) === stringOf(snt.СкладДоставкиИдентификатор)) &&
            ((!r.АдресДоставки && owners.length) ||
              partyText(r.АдресДоставки) === partyText(snt.АдресДоставки) ||
              (!address &&
                previous &&
                refOf(previous.warehouse) === refOf(r.СкладПолучатель) &&
                previous.identifier === stringOf(r.СкладДоставкиИдентификатор) &&
                partyText(previous.address) === partyText(r.АдресДоставки))),
        )
    )
      throw new InputError(
        "Реквизиты виртуального склада в записанной СНТ не подтверждаются карточкой склада или последними СНТ организации. Сверьте грузополучателя.",
      );
  }
  const names = [
    orgCard.Description,
    orgCard.НаименованиеПолное,
    orgCard.НаименованиеСокращенное,
    orgCard.НаименованиеДляПечати,
  ]
    .filter(Boolean)
    .map(partyText);
  const orgInn = stringOf(orgCard.ИдентификационныйКодЛичности || orgCard.БИН || orgCard.ИИН);
  const receiverId =
    orgInn ||
    stringOf(snt.ПолучательИдентификатор || snt.ГрузополучательИдентификатор) ||
    (fill &&
      form?.field("receiverId", "Какой БИН организации-получателя указать?", [], (v) => /^\d{12}$/.test(v)));
  const receiverName =
    stringOf(
      orgCard.НаименованиеПолное ||
        orgCard.НаименованиеДляПечати ||
        orgCard.Description ||
        orgCard.НаименованиеСокращенное ||
        snt.ПолучательНаименование ||
        snt.ГрузополучательНаименование,
    ) ||
    (fill && form?.field("receiverName", "Какое наименование организации-получателя указать?"));
  if (fill && (!receiverId || !receiverName)) form?.check();
  const result: Row = {};
  for (const role of ["Получатель", "Грузополучатель"]) {
    const nameField = role + "Наименование",
      idField = role + "Идентификатор";
    const name = stringOf(snt[nameField]) || (fill ? stringOf(receiverName) : "");
    const inn = stringOf(snt[idField]) || (fill ? stringOf(receiverId) : "");
    if (
      orgCard.DeletionMark ||
      !name ||
      !(names.length ? names.includes(partyText(name)) : partyText(name) === partyText(receiverName)) ||
      !inn ||
      (orgInn && orgInn !== inn)
    )
      throw new InputError(
        "Уточните наименование и идентификатор грузополучателя и его виртуальный склад по выбранной СНТ.",
      );
    result[nameField] = name;
    result[idField] = inn;
  }
  if (result.ПолучательИдентификатор !== result.ГрузополучательИдентификатор)
    throw new InputError("Идентификаторы получателя и грузополучателя в СНТ расходятся.");
  return result;
}

async function importHeader(
  conn: Connection,
  doc: Row,
  sample: Row,
  termsSample: Row | undefined,
  supplierInn?: string,
  source?: { contractNumber?: string | undefined; supplierName?: string | undefined },
  form?: SntForm,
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
    partyInn(party) ||
    stringOf(supplier.ПоставщикИдентификатор) ||
    stringOf(supplier.ГрузоотправительИдентификатор) ||
    supplierInn ||
    form?.field("supplierInn", "Какой ИНН поставщика указан в накладной?", [], (v) =>
      /^(?:\d{10}|\d{12})$/.test(v),
    );
  if (!inn) form?.check();
  if (!inn || !/^(?:\d{10}|\d{12})$/.test(inn) || (supplierInn && supplierInn !== inn))
    throw new InputError(
      "Сверьте ИНН поставщика в ТОРГ-12 и в 1С. Укажите ИНН из ТОРГ-12, если в карточке он пуст.",
    );
  const name =
    stringOf(party.НаименованиеПолное) ||
    stringOf(party.НаименованиеДляПечати) ||
    stringOf(party.Description) ||
    (source?.supplierName !== supplierInn && stringOf(source?.supplierName)) ||
    form?.field("supplierName", "Какое наименование поставщика напечатано в ТОРГ-12?");
  if (!name) form?.check();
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
    if (agreement[src] && !stringOf(agreement[src]).startsWith("0001-")) terms[dest] = agreement[src];
  if (
    source?.contractNumber &&
    terms.ДоговорПоставкиНомер &&
    partyText(source.contractNumber) !== partyText(terms.ДоговорПоставкиНомер)
  )
    throw new InputError("Договор поступления отличается от контракта в ТОРГ-12. Сверьте документы.");
  if (!terms.ДоговорПоставкиНомер && source?.contractNumber)
    terms.ДоговорПоставкиНомер = source.contractNumber;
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
    ГрузоотправительНаименование: name,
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
  verifySupplier(cp, party, header, { ...source, supplierInn });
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
  if (form && missing.length) {
    const labels: Record<string, string> = {
      АдресОтправки: "Адрес отправки",
      ДоговорПоставкиНомер: "Номер договора",
      ДоговорПоставкиДата: "Дата договора (ГГГГ-ММ-ДД)",
      ДоговорПоставкиУсловияОплаты: "Условия оплаты",
      ДоговорПоставкиУсловияПоставки: "Условия поставки",
    };
    for (const k of missing) {
      const date = k === "ДоговорПоставкиДата";
      const value = form.field(
        k,
        "Какое значение указать в поле «" + (labels[k] || k) + "»?",
        [],
        date
          ? (s) =>
              /^\d{4}-\d{2}-\d{2}$/.test(s) &&
              Number.isFinite(Date.parse(s)) &&
              new Date(s).toISOString().startsWith(s)
          : undefined,
      );
      header[k] = date ? value + "T00:00:00" : value;
    }
    form.check();
  } else if (missing.length)
    throw new InputError(
      `Уточните реквизиты для ввоза: ${missing.join(", ")}. Проверьте карточку контрагента, договор и образец СНТ.`,
    );
  return header;
}

const RECENT_SNTS = 3;
/**
 * В импортной СНТ ставка и сумма налога нулевые. Флаг «Без НДС» берём из последних СНТ организации.
 */
async function historyVat(conn: Connection, history: Row[]) {
  const sections = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"];
  const recentRows = history
    .map((d) => sections.flatMap((s) => rowsOf(d, s)))
    .filter((r) => r.length)
    .slice(0, RECENT_SNTS)
    .flat();
  const without = recentRows.length > 0 && recentRows.every((r) => r.БезНДС === true);
  const keys = new Set(recentRows.map((r) => refOf(r.СтавкаНДС_Key)));
  const key = [...keys][0];
  let warning = recentRows.some((r) => Number(r.СтавкаНДСЧисло) > 0 || Number(r.СуммаНДС) > 0);
  if (keys.size === 1 && key) {
    const rate = (await fetchByKeys(conn.client, "Catalog_СтавкиНДС", [key])).rows[0];
    const name = vatKey(stringOf(rate?.Description));
    if (rate && !rate.DeletionMark && (name === "0%" || (without && name === "без ндс")))
      return { key, without, warning };
    warning = true;
  }
  if (without && keys.size === 1 && !key)
    return { key: "00000000-0000-0000-0000-000000000000", without, warning };
  const zero = requiredRef((await vatRateRefs(conn, ["0%"])).get("0%"), "ставку НДС 0 %");
  return { key: zero, without, warning: warning || keys.size > 1 };
}

export async function prepareImportSnt(
  conn: Connection,
  receipt: Row,
  weights: Weight[],
  on: string,
  options: {
    reference?: Row | undefined;
    items?: Map<string, Row>;
    answers?: Record<string, string> | undefined;
    lineDecisions?: LineDecision[] | undefined;
    invoiceLines?: z.infer<typeof invoiceLineSchema>[] | undefined;
    invoiceTotal?: number | undefined;
    supplierInn?: string | undefined;
    supplierName?: string | undefined;
    contractNumber?: string | undefined;
    warehouseSampleRef?: string | undefined;
  } = {},
) {
  await requireEntity(conn, [SNT], "Документ СНТ");
  checkReceipt(receipt);
  const goods = rowsOf(receipt, "Товары")
    .map((r) => ({ ...r }))
    .sort((a, b) => Number(a.LineNumber) - Number(b.LineNumber));
  const form = options.answers ? new SntForm(options.answers) : undefined;
  if (!form && !options.invoiceLines && !weights.length) weightsByLine(goods, weights);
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
  if (form && !options.invoiceLines) {
    weights = [...weights];
    for (const g of goods) {
      const line = Number(g.LineNumber),
        item = items.get(refOf(g.Номенклатура_Key));
      if (!weights.some((w) => w.line === line)) {
        const value = form.field(
          importLineKey(g, item) + "mass",
          "Строка " + line + " «" + stringOf(item?.Description) + "». Какая масса брутто в кг по ТОРГ-12?",
          [],
          (s) => /^\d+(?:[.,]\d+)?(?:\s*кг)?$/i.test(s) && parseFloat(s.replace(",", ".")) > 0,
        );
        if (value) weights.push({ line, grossKg: parseFloat(value.replace(",", ".")) });
      }
    }
    form.check();
  }
  const masses = weightsByLine(
    goods,
    options.invoiceLines
      ? invoiceWeights(
          goods,
          items,
          options.invoiceLines,
          receipt.СуммаДокумента,
          options.invoiceTotal,
          weights,
          stringOf(receipt.Комментарий).includes(invoiceOrder(options.invoiceLines)),
        )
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
          "НомерСНТ",
          "Контрагент_Key",
          "ДоговорПоставки_Key",
          ...Object.keys(kinds),
          "АвтомобильныйТранспорт",
          "ДокументОснование",
          "ДокументОснование_Type",
          "СкладПолучатель",
          "СкладДоставкиИдентификатор",
          "АдресДоставки",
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
  if (!chosen && !form)
    throw new InputError(
      "У организации нет прошлой СНТ на ввоз. Уточните образец с виртуальным складом получателя.",
    );
  const sample: Row = chosen
    ? await getDoc(conn, SNT, String(chosen.Ref_Key), "СНТ-образец")
    : { Получатель: org, Грузополучатель: org };
  const series = sntNumberLike(sample, stringOf(sample.Number))
    ? sample
    : (history.find((r) => sntNumberLike(r, stringOf(r.Number))) ??
      (form
        ? seriesExample(form.field("numberStyle", "Как печатать короткий номер СНТ на ввоз?", seriesOptions))
        : sample));
  const sameTerms = history.find(
    (r) =>
      refOf(r.Контрагент_Key) === cp &&
      refOf(r.ДоговорПоставки_Key) === refOf(receipt.ДоговорКонтрагента_Key),
  );
  const terms =
    sameTerms &&
    (sameRef(sameTerms.Ref_Key, sample.Ref_Key)
      ? sample
      : await getDoc(conn, SNT, String(sameTerms.Ref_Key), "СНТ по договору"));
  const physical = requiredRef(receipt.Склад_Key, "склад поступления");
  let delivery = sample;
  const basisOf = (r: Row) =>
    r.ДокументОснование_Type === "StandardODATA." + RECEIPT ? refOf(r.ДокументОснование) : "";
  // адрес получателя — по последним СНТ организации: старые СНТ (живая база: 2022 г.) хранят тот же склад в другой
  // записи адреса — это не второй вариант
  const recentLocations = history.slice(0, RECENT_SNTS);
  const locations = new Set(recentLocations.map(warehouseKey));
  const deliveryNotes: string[] = [];
  if (!options.warehouseSampleRef && locations.size === 1) {
    const latest = recentLocations[0]!;
    if (!sameRef(latest.Ref_Key, sample.Ref_Key))
      delivery = await getDoc(conn, SNT, String(latest.Ref_Key), "СНТ по адресу получателя");
    deliveryNotes.push(
      "В последних СНТ организации один адрес получателя. Виртуальный склад и адрес доставки взяты из этих СНТ — проверьте получателя перед отправкой.",
    );
  }
  if (options.warehouseSampleRef || locations.size > 1) {
    const prior = await fetchAll(
      conn.client,
      RECEIPT,
      {
        filter: and(
          "DeletionMark eq false",
          cmp("Организация_Key", "eq", odataGuid(org)),
          cmp("Склад_Key", "eq", odataGuid(physical)),
        ),
        select: ["Ref_Key"],
        orderby: "Date desc",
      },
      conn.behavior.pageSize,
      conn.behavior.maxRows,
    );
    const bases = new Set(prior.rows.map((r) => refOf(r.Ref_Key)));
    const matching = recentLocations.filter((r) => bases.has(basisOf(r)));
    const candidates = matching.length && !prior.truncated ? matching : recentLocations;
    let selected = options.warehouseSampleRef
      ? candidates.find((r) => refOf(r.Ref_Key) === refOf(options.warehouseSampleRef))
      : !prior.truncated && matching.length && new Set(matching.map(warehouseKey)).size === 1
        ? matching[0]
        : undefined;
    if (!selected && form && !options.warehouseSampleRef) {
      const distinct = [...new Map(candidates.map((r) => [warehouseKey(r), r])).values()];
      const ref = form.field(
        "deliverySample",
        "Какой из адресов и виртуальных складов последних СНТ подходит для этого поступления?",
        distinct.map((r) => ({ id: refOf(r.Ref_Key), label: label(r) + " · " + stringOf(r.АдресДоставки) })),
      );
      form.check();
      selected = distinct.find((r) => refOf(r.Ref_Key) === ref);
    }
    if (!selected)
      throw new InputError(
        "Уточните образец виртуального склада для склада поступления: " +
          [...new Map(candidates.map((r) => [warehouseKey(r), r])).values()]
            .map((r) => label(r) + " " + r.АдресДоставки + " (" + r.Ref_Key + ")")
            .join(", "),
      );
    delivery = sameRef(selected.Ref_Key, sample.Ref_Key)
      ? sample
      : await getDoc(conn, SNT, String(selected.Ref_Key), "СНТ по складу поступления");
  }
  const addressAnswer = form?.answers["snt.deliveryAddress"];
  const changedAddress =
    addressAnswer &&
    stringOf(delivery.АдресДоставки) &&
    partyText(addressAnswer) !== partyText(delivery.АдресДоставки);
  if (changedAddress && form) {
    const askAddress = () => {
      const choices = [...new Set(recentLocations.map((r) => stringOf(r.АдресДоставки)).filter(Boolean))];
      form.field(
        "deliveryAddress",
        "По указанному адресу не найден склад получателя в 1С. Какой адрес подтвердить?",
        choices,
        (v) => choices.some((choice) => partyText(v) === partyText(choice)),
      );
    };
    const matching = recentLocations.filter((r) => partyText(r.АдресДоставки) === partyText(addressAnswer));
    if (matching.length && new Set(matching.map(warehouseKey)).size === 1) {
      delivery = await getDoc(conn, SNT, String(matching[0]!.Ref_Key), "СНТ по выбранному адресу");
    } else if ((await conn.available()).has("Catalog_ВиртуальныеСклады")) {
      const warehouse = await catalogField(
        conn,
        form,
        "Catalog_ВиртуальныеСклады",
        "warehouse",
        "Какой виртуальный склад получателя относится к указанному адресу доставки?",
        (r) =>
          [r.Организация_Key, r.Владелец_Key, r.Owner_Key, r.Владелец, r.Owner].some(
            (owner) => refOf(owner) === org,
          ) && partyText(r.Адрес || r.АдресДоставки) === partyText(addressAnswer),
        true,
        undefined,
        "",
        askAddress,
      );
      form.check();
      delivery = {
        ...delivery,
        СкладПолучатель: warehouse!.Ref_Key,
        СкладДоставкиИдентификатор: "",
        АдресДоставки: addressAnswer,
      };
    } else {
      askAddress();
      form.check();
    }
  }
  if (
    form &&
    (!refOf(delivery.СкладПолучатель) ||
      !stringOf(delivery.СкладДоставкиИдентификатор) ||
      !stringOf(delivery.АдресДоставки))
  ) {
    const set = "Catalog_ВиртуальныеСклады";
    const warehouse = refOf(delivery.СкладПолучатель)
      ? await getDoc(conn, set, refOf(delivery.СкладПолучатель), "Виртуальный склад")
      : await catalogField(
          conn,
          form,
          set,
          "warehouse",
          "Какой виртуальный склад получателя использовать?",
          (r) =>
            [r.Организация_Key, r.Владелец_Key, r.Owner_Key, r.Владелец, r.Owner].some(
              (owner) => refOf(owner) === org,
            ),
          true,
        );
    if (warehouse) {
      delivery = {
        ...delivery,
        СкладПолучатель: warehouse.Ref_Key,
        СкладПолучатель_Type: "StandardODATA." + set,
        СкладДоставкиИдентификатор:
          delivery.СкладДоставкиИдентификатор ||
          warehouse.ИдентификаторСклада ||
          warehouse.Идентификатор ||
          warehouse.КодСклада ||
          form.field("warehouseId", "Какой внешний идентификатор у выбранного склада?"),
        АдресДоставки:
          delivery.АдресДоставки ||
          warehouse.Адрес ||
          warehouse.АдресДоставки ||
          form.field("deliveryAddress", "Какой адрес доставки у выбранного склада?"),
      };
    }
    form.check(chosen ? "" : "Это первая СНТ на ввоз организации.");
  }
  if (form?.answers["snt.deliveryAddress"])
    delivery = { ...delivery, АдресДоставки: form.answers["snt.deliveryAddress"] };
  const recipient = await recipientOf(conn, org, delivery, true, undefined, form);
  const header = await importHeader(
    conn,
    receipt,
    {
      ...Object.fromEntries(Object.entries(sample).filter(([k]) => !recipientFields.includes(k))),
      ...picked(delivery, recipientFields),
      ...recipient,
    },
    terms,
    options.supplierInn,
    options,
    form,
  );
  for (const g of goods) {
    const item = items.get(refOf(g.Номенклатура_Key));
    if (form && !refOf(g.ЕдиницаИзмерения_Key) && !refOf(item?.БазоваяЕдиницаИзмерения_Key)) {
      const unit = await catalogField(
        conn,
        form,
        UNIT,
        importLineKey(g, item) + "unit",
        "Строка " +
          g.LineNumber +
          " «" +
          stringOf(item?.Description) +
          "». В какой единице указано количество?",
      );
      g.ЕдиницаИзмерения_Key = unit?.Ref_Key;
    }
  }
  form?.check();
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
  const vat = await historyVat(conn, history);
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
    form,
  );
  const identity = [IMPORT_DRAFT, stringOf(receipt.Ref_Key).toUpperCase()];
  const { number, short } = reference
    ? { number: stringOf(reference.Number), short: sntNumberLike(series, stringOf(reference.Number)) }
    : await planSntNumber(conn, on, org, series, identity, invoiceKey(receipt) ?? identity);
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
  const warnings: string[] = vat.warning
    ? ["Ставки НДС в истории требуют сверки. В черновике применена ставка НДС 0 %, сумма НДС 0."]
    : [];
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
    sourceFingerprint: importBasisFingerprint(receipt, [...new Set(items.values())]),
    notes: [
      (chosen
        ? "Образец шапки: СНТ " + label(sample) + "."
        : "Первая СНТ организации, реквизиты из карточек и уточнений бухгалтера.") +
        " Масса брутто из ТОРГ-12 записывается как вес нетто.",
      ...deliveryNotes,
      ...(form?.warnings ?? []),
      ...warnings,
    ],
  };
}

function verifyContents(doc: Row, snt: Row) {
  const goods = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"].flatMap((section) => rowsOf(snt, section));
  if (goods.some((r) => Number(r.СтавкаНДСЧисло ?? 0) !== 0 || Number(r.СуммаНДС ?? 0) !== 0))
    throw new InputError(
      "В записанной СНТ на ввоз ставка и сумма НДС должны быть нулевыми. Сверьте ВС и ЭК.",
    );
  if (
    refOf(snt.Поставщик) !== refOf(doc.Контрагент_Key) ||
    refOf(snt.Грузоотправитель) !== refOf(doc.Контрагент_Key)
  )
    throw new InputError("Поставщик или грузоотправитель записанной СНТ расходится с поступлением.");
  if (
    goodsSignature(rowsOf(doc, "Товары"), "Номенклатура_Key") !== goodsSignature(goods, "Товар") ||
    rowsOf(snt, "Товары").length ||
    !sameRef(snt.ДоговорПоставки_Key, doc.ДоговорКонтрагента_Key) ||
    !sameRef(snt.Валюта_Key, doc.ВалютаДокумента_Key) ||
    snt.ВалютаКод !== "RUB" ||
    Number(snt.КурсВалюты) !== Number(doc.КурсВзаиморасчетов) ||
    Number(doc.КратностьВзаиморасчетов) !== 1
  )
    throw new InputError(
      "Состав строк, договор, валюта или курс СНТ отличаются от поступления. Сверьте документы перед привязкой.",
    );
  if (
    cents(positive(snt.СуммаДокумента, "сумму СНТ")) !==
    cents(positive(doc.СуммаДокумента, "сумму поступления"))
  )
    throw new InputError(
      "Сумма записанной СНТ отличается от поступления. Сверьте документы перед привязкой.",
    );
}

async function savedTax(conn: Connection, snt: Row) {
  const goods = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"].flatMap((k) => rowsOf(snt, k));
  const keys = [...new Set(goods.map((r) => refOf(r.СтавкаНДС_Key)).filter(Boolean))];
  const rates = new Map(
    (await fetchByKeys(conn.client, "Catalog_СтавкиНДС", keys)).rows.map((r) => [
      refOf(r.Ref_Key),
      vatKey(stringOf(r.Description)),
    ]),
  );
  if (
    goods.some((r) => {
      const key = refOf(r.СтавкаНДС_Key);
      return !(rates.get(key) === "0%" || (r.БезНДС === true && (!key || rates.get(key) === "без ндс")));
    })
  )
    throw new InputError("Проверьте ставку НДС в записанных строках ВС и ЭК: требуется нулевая ставка.");
}

async function tariffCards(conn: Connection, snt: Row) {
  const goods = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"].flatMap((s) => rowsOf(snt, s));
  const items = (
    await fetchByKeys(
      conn.client,
      ITEM,
      goods.map((r) => refOf(r.Товар)),
    )
  ).rows;
  const cards = new Map(items.map((r) => [refOf(r.Ref_Key), r]));
  for (const row of goods) {
    const item = cards.get(refOf(row.Товар));
    if (
      !item ||
      item.DeletionMark ||
      item.IsFolder ||
      item.Услуга ||
      !/^\d{10}$/.test(stringOf(row.КодТНВЭД))
    )
      throw new InputError(
        "Сверьте товар и код ТН ВЭД «" + row.ТоварНаименование + "». Карточка номенклатуры изменилась.",
      );
  }
  return items;
}

export async function verifyImportSource(conn: Connection, basis: Row, snt: Row) {
  const [, items] = await Promise.all([verifyParties(conn, basis, snt), tariffCards(conn, snt)]);
  return importBasisState(basis, items);
}

async function verifySavedImport(
  conn: Connection,
  basis: Row,
  snt: Row,
  source: Parameters<typeof verifyParties>[3] = {},
  answers?: Record<string, string>,
) {
  verifyContents(basis, snt);
  const [items] = await Promise.all([
    tariffCards(conn, snt),
    savedTax(conn, snt),
    verifyParties(conn, basis, snt, source),
  ]);
  // На шаге привязки это же поступление может ждать перепроведения.
  const posted = { ...basis, Posted: true };
  const approved = await conn.client.savedSntComparison(
    snt,
    posted,
    importBasisState(posted, items),
    source.previousDelivery ? { АдресДоставки: source.previousDelivery.address } : undefined,
  );
  if (approved?.problem) throw new InputError(approved.problem);
  const cards = new Map(items.map((r) => [refOf(r.Ref_Key), r]));
  if (!approved) {
    const conflict = await sntNumberConflict(conn.client, snt);
    if (conflict) throw new InputError(conflict);
    for (const row of [...rowsOf(snt, "ТоварыВС"), ...rowsOf(snt, "ТоварыЭкспортныйКонтроль")])
      if (stringOf(cards.get(refOf(row.Товар))?.КодТНВЭД) !== stringOf(row.КодТНВЭД))
        throw new InputError("ТН ВЭД записанной СНТ расходится с карточкой товара. Сверьте черновик.");
  }
  if (!answers) return;
  const remaining = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"].flatMap((k) => rowsOf(snt, k));
  for (const line of rowsOf(basis, "Товары")) {
    const ref = refOf(line.Номенклатура_Key);
    const key = "snt." + importLineKey(line, cards.get(ref));
    const code = answers[key + "tariff"];
    const origin = answers[key + "origin"];
    if (!code && !origin) continue;
    const index = remaining.findIndex(
      (r) =>
        refOf(r.Товар) === ref &&
        (!code || stringOf(r.КодТНВЭД) === code) &&
        (!origin || stringOf(r.ПризнакПроисхождения) === origin) &&
        Number(r.Количество) === Number(line.Количество) &&
        Number(r.Сумма) === Number(line.Сумма),
    );
    if (index < 0)
      throw new InputError(
        "ТН ВЭД или признак происхождения в записанной СНТ расходится с уточнением для строки " +
          line.LineNumber +
          " (" +
          (code || origin) +
          "). Сверьте черновик.",
      );
    remaining.splice(index, 1);
  }
}

async function verifyParties(
  conn: Connection,
  doc: Row,
  snt: Row,
  source: {
    supplierInn?: string | undefined;
    supplierName?: string | undefined;
    previousDelivery?: PreviousDelivery | undefined;
  } = {},
) {
  const cp = requiredRef(doc.Контрагент_Key, "поставщика");
  const org = requiredRef(doc.Организация_Key, "организацию");
  const [party] = await Promise.all([
    getDoc(conn, PARTY, cp, "Поставщик"),
    recipientOf(conn, org, snt, false, source.previousDelivery),
  ]);
  verifySupplier(cp, party, snt, source);
}

export function registerSntImportTools(server: McpServer, ctx: ServerContext) {
  server.registerTool(
    IMPORT_DRAFT,
    {
      title: "Черновик СНТ на ввоз по поступлению «Импорт»",
      description:
        "СНТ на ввоз из РФ по проведённому поступлению. Масса брутто каждой строки в кг обязательна. Только запись черновика. При дубле сообщает номер. comparisonRef позволяет заново рассчитать существующую СНТ только для сравнения, по истории до неё.",
      inputSchema: {
        database: databaseField,
        basisRef: guid.describe("Ref_Key поступления «Импорт»"),
        answers: sntAnswers,
        organizationRef: guid.optional().describe("Выбранная организация поступления"),
        inspectExisting: z
          .boolean()
          .optional()
          .describe("Вернуть фактическое состояние цепочки в предпросмотре"),
        invoiceNumber: z.string().trim().min(1).optional(),
        invoiceDate: dateField("Дата исходной ТОРГ-12").optional(),
        expectedReceipt: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional()
          .describe("Отпечаток поступления из согласованного предпросмотра"),
        matchedReceiptRef: guid
          .optional()
          .describe("Проверенное бухгалтером поступление без номера исходной накладной"),
        previousDelivery: previousDeliverySchema
          .optional()
          .describe("Адрес и склад из предыдущей согласованной карточки для сверки изменения адреса"),
        warehouseSampleRef: guid.optional().describe("СНТ с подтверждённым адресом и виртуальным складом"),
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
    (input) =>
      importTool(ctx, IMPORT_DRAFT, input, async (conn, identity, confirm, questionBasis) => {
        const a = { ...input, confirm };
        if (a.comparisonRef && a.confirm)
          throw new InputError("Контрольный предпросмотр существующей СНТ доступен только без записи.");
        await requireEntity(conn, [SNT], "Документ СНТ");
        const doc = await getDoc(conn, RECEIPT, a.basisRef, "Поступление");
        questionBasis(doc);
        checkReceipt(doc);
        if (a.organizationRef && refOf(doc.Организация_Key) !== refOf(a.organizationRef))
          throw new InputError("Поступление относится к другой организации.");
        if (a.expectedReceipt && a.expectedReceipt !== receiptFingerprint(doc))
          throw new InputError("Поступление изменилось после согласования. Нужен новый предпросмотр.");
        if (
          !!a.invoiceNumber !== !!a.invoiceDate ||
          (a.invoiceTotal !== undefined) !== (a.invoiceLines !== undefined)
        )
          throw new InputError("Передайте номер с датой ТОРГ-12 и все строки с итогом.");
        if (a.invoiceNumber) {
          const identity = invoiceIdentity(doc);
          if (invoiceSources(doc).conflict && refOf(a.matchedReceiptRef) !== refOf(a.basisRef))
            throw new InputError(
              "Подтвердите соответствие выбранного поступления ТОРГ-12: реквизиты шапки и комментария различаются.",
            );
          if (
            identity
              ? identity.number !== a.invoiceNumber || identity.date !== a.invoiceDate
              : refOf(a.matchedReceiptRef) !== refOf(a.basisRef)
          )
            throw new InputError(
              identity
                ? "Номер или дата ТОРГ-12 отличаются от источника поступления. Сверьте основание."
                : "В поступлении отсутствуют номер и дата исходной ТОРГ-12. Подтвердите соответствие выбранного поступления накладной.",
            );
        }
        const waybill =
          a.invoiceNumber && a.invoiceDate
            ? { number: a.invoiceNumber, date: a.invoiceDate }
            : invoiceIdentity(doc);
        if (a.answers?.["snt.receiptWarehouse"]) {
          const form = new SntForm(a.answers);
          const warehouse = await catalogField(
            conn,
            form,
            "Catalog_Склады",
            "receiptWarehouse",
            "Какой склад указан в поступлении?",
            (r) => !refOf(r.Организация_Key) || refOf(r.Организация_Key) === refOf(doc.Организация_Key),
          );
          form.check();
          if (refOf(warehouse?.Ref_Key) !== refOf(doc.Склад_Key))
            throw new InputError(
              "Склад выбранного поступления расходится с поправкой. Сначала согласуйте изменение поступления в 1С.",
            );
        }
        const { live, retired, receipts } = await linkedSnts(conn, doc, waybill, a.answers);
        if (!live.length && doc.ВидВходящегоДокумента === "СНТ" && doc.НомерВходящегоДокумента && !waybill)
          throw new InputError(
            "В поступлении указан входящий документ СНТ № " +
              doc.НомерВходящегоДокумента +
              ". Сверьте её основание и укажите исходную ТОРГ-12 для проверки копии поступления.",
          );
        const reference = a.comparisonRef
          ? live.find(
              (r) =>
                refOf(r.Ref_Key) === refOf(a.comparisonRef) &&
                refOf(r.ДокументОснование) === refOf(doc.Ref_Key) &&
                r.ВидОперации === "Ввоз" &&
                sameRef(r.Организация_Key, doc.Организация_Key) &&
                sameRef(r.Контрагент_Key, doc.Контрагент_Key),
            )
          : undefined;
        if (a.comparisonRef && !reference)
          throw new InputError("СНТ для сравнения не относится к этому поступлению на ввоз.");
        const receiptState = {
          ref: a.basisRef,
          number: doc.Number,
          date: doc.Date,
          posted: doc.Posted === true,
          total: doc.СуммаДокумента,
        };
        if (!reference && live.length) {
          const other = live.find((r) => refOf(r.ДокументОснование) !== refOf(doc.Ref_Key));
          if (other)
            return ok({
              dryRun: !a.confirm,
              ready: false,
              existing: true,
              receipt: receiptState,
              existingSnt: {
                ref: other.Ref_Key,
                number: other.НомерСНТ,
                date: stringOf(other.Date).slice(0, 10),
                status: other.Статус,
                basisRef: other.ДокументОснование,
              },
              problem:
                "По этой ТОРГ-12 уже есть СНТ " +
                label(other) +
                " по другому поступлению. Сверьте основание.",
              note: "По этой накладной уже записана СНТ " + label(other) + ".",
            });

          if (live.length === 1) {
            const existing = await getDoc(conn, SNT, String(live[0]!.Ref_Key), "СНТ");
            const fact = {
              dryRun: !a.confirm,
              created: false,
              existing: true,
              ref: existing.Ref_Key,
              sntNumber: existing.НомерСНТ,
              note:
                "По поступлению № " +
                doc.Number +
                " уже есть СНТ " +
                label(existing) +
                ", статус " +
                existing.Статус +
                ".",
              receipt: receiptState,
              existingSnt: {
                ref: existing.Ref_Key,
                number: existing.НомерСНТ,
                date: stringOf(existing.Date).slice(0, 10),
                status: existing.Статус,
              },
            };
            try {
              if (
                DEAD_STATUSES.has(stringOf(existing.Статус)) ||
                existing.ВидОперации !== "Ввоз" ||
                existing.ВидВвоза !== "Импорт" ||
                existing.ДокументОснование_Type !== "StandardODATA." + RECEIPT ||
                !sameRef(existing.Организация_Key, doc.Организация_Key) ||
                !sameRef(existing.Контрагент_Key, doc.Контрагент_Key)
              )
                throw new InputError(
                  "Найденная СНТ по поступлению имеет другой статус, вид операции или стороны. Сверьте её в 1С.",
                );
              const difference = a.confirm ? await conn.client.agreedImportDifference(existing) : undefined;
              if (difference) throw new InputError(difference);
              if (
                a.answers?.["snt.deliveryAddress"] &&
                partyText(a.answers["snt.deliveryAddress"]) !== partyText(existing.АдресДоставки)
              )
                throw new InputError(
                  "Адрес доставки существующей СНТ отличается от указанного. Сверьте черновик в 1С.",
                );
              await verifySavedImport(conn, doc, existing, a, a.answers);
            } catch (error) {
              if (error instanceof InputError) return ok({ ready: false, ...fact, problem: error.message });
              throw error;
            }
            if (a.contractNumber && partyText(a.contractNumber) !== partyText(existing.ДоговорПоставкиНомер))
              return ok({
                ready: false,
                ...fact,
                problem: "Поставщик или договор ТОРГ-12 расходится с существующей СНТ. Сверьте основание.",
              });
            if (a.invoiceLines || a.weights?.length) {
              const goods = [...rowsOf(doc, "Товары")].sort(
                (x, y) => Number(x.LineNumber) - Number(y.LineNumber),
              );
              let weights = a.weights ?? [];
              if (a.invoiceLines) {
                const items = new Map(
                  (
                    await fetchByKeys(
                      conn.client,
                      ITEM,
                      goods.map((r) => refOf(r.Номенклатура_Key)),
                    )
                  ).rows.map((r) => [refOf(r.Ref_Key), r]),
                );
                weights = invoiceWeights(
                  goods,
                  items,
                  a.invoiceLines,
                  doc.СуммаДокумента,
                  a.invoiceTotal,
                  a.weights,
                  stringOf(doc.Комментарий).includes(invoiceOrder(a.invoiceLines)),
                );
              }
              const masses = weightsByLine(goods, weights);
              const expected = goods
                .map((g) =>
                  [
                    refOf(g.Номенклатура_Key),
                    Number(g.Количество),
                    Number(g.Цена),
                    Number(g.Сумма),
                    masses.get(Number(g.LineNumber)),
                  ].join("|"),
                )
                .sort();
              const actual = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"]
                .flatMap((k) => rowsOf(existing, k))
                .map((g) =>
                  [
                    refOf(g.Товар),
                    Number(g.Количество),
                    Number(g.Цена),
                    Number(g.Сумма),
                    Number(g.ВесНетто),
                  ].join("|"),
                )
                .sort();
              if (JSON.stringify(expected) !== JSON.stringify(actual))
                return ok({
                  ready: false,
                  ...fact,
                  problem: "Реквизиты или массы ТОРГ-12 отличаются от существующей СНТ. Сверьте документы.",
                });
            }
            const day = stringOf(existing.Date).slice(0, 10),
              number = stringOf(existing.НомерСНТ);
            if (!number || !day) throw new InputError("Сверьте номер и дату найденной СНТ.");
            return ok({
              ready: false,
              ...fact,
              basisFingerprint: receiptFingerprint(doc),
              sntFingerprint: sntState(existing),
              ...(entityTag(doc) ? { basisVersion: entityTag(doc) } : {}),
              ...(entityTag(existing) ? { sntVersion: entityTag(existing) } : {}),
              sntFields: picked(existing, [
                ...sntHeaderFields,
                "ТоварыВС",
                "ТоварыЭкспортныйКонтроль",
                "СведенияОГрузе",
              ]),
              linked:
                doc.ВидВходящегоДокумента === "СНТ" &&
                stringOf(doc.НомерВходящегоДокумента) === number &&
                stringOf(doc.ДатаВходящегоДокумента).slice(0, 10) === day,
            });
          }
          throw new InputError(
            "По поступлению № " +
              doc.Number +
              " уже есть СНТ " +
              live.map((r) => label(r) + " (" + r.Статус + ")").join(", ") +
              ". Дубль не создаём.",
          );
        }
        if (!reference && receipts.length > 1)
          return ok({
            dryRun: !a.confirm,
            ready: false,
            receipt: receiptState,
            possibleDuplicates: receipts,
            problem:
              "По одной ТОРГ-12 найдены поступления " +
              receipts.map((r) => "№ " + r.number + " от " + r.date).join(", ") +
              ". Сверьте их перед созданием СНТ.",
          });
        if (!doc.Posted && (!a.inspectExisting || a.confirm))
          throw new InputError("Сначала проведите поступление «Импорт».");
        const day = reference ? stringOf(reference.Date).slice(0, 10) : (a.date ?? kzNow().date);
        if (reference && a.date && a.date !== day)
          throw new InputError("Дата сравнения должна совпадать с датой исходной СНТ.");
        const { payload, notes, sourceFingerprint } = await prepareImportSnt(
          conn,
          doc,
          a.weights ?? [],
          day,
          {
            reference,
            answers: a.answers,
            warehouseSampleRef: a.warehouseSampleRef,
            supplierInn: a.supplierInn,
            supplierName: a.supplierName,
            contractNumber: a.contractNumber,
            invoiceLines: a.invoiceLines,
            lineDecisions: a.lineDecisions,
            invoiceTotal: a.invoiceTotal,
          },
        );
        if (reference)
          return ok({
            dryRun: true,
            comparisonRef: reference.Ref_Key,
            payload,
            notes,
            note: "Сравнение с существующей СНТ. Запись недоступна.",
          });
        const agreedBasis = basisFingerprint(doc);
        const version = entityTag(doc);
        const result = await conn.client.withImportClaim(
          identity,
          a.confirm,
          () =>
            createOrPreview(conn, SNT, payload, a.confirm, notes, {
              findExisting: async () => {
                const basis = await getDoc(conn, RECEIPT, a.basisRef, "Поступление");
                if (
                  !basis.Posted ||
                  basis.DeletionMark ||
                  basisFingerprint(basis) !== agreedBasis ||
                  (version && entityTag(basis) !== version)
                )
                  throw new InputError(
                    "Поступление изменилось после согласования. Сверьте новый предпросмотр.",
                  );
                const [found] = await Promise.all([
                  linkedSnts(conn, basis, waybill, a.answers),
                  tariffCards(conn, payload).then((cards) => {
                    if (importBasisFingerprint(basis, cards) !== sourceFingerprint)
                      throw new InputError(
                        "Код ТН ВЭД в карточке товара изменился после согласования. Сверьте предпросмотр.",
                      );
                  }),
                  verifyParties(conn, basis, payload, {
                    supplierInn: a.supplierInn,
                    supplierName: a.supplierName,
                  }),
                ]);
                if (found.live.length > 1 || (found.receipts.length > 1 && !found.live.length))
                  throw new InputError(
                    "По этой ТОРГ-12 несколько документов. Сверьте основание до записи СНТ.",
                  );
                return found.live[0] ? getDoc(conn, SNT, String(found.live[0].Ref_Key), "СНТ") : undefined;
              },
            }),
          invoiceKey(doc, waybill) ?? identity,
          retired,
          payload,
          sourceFingerprint,
        );
        const decorate = (result: ReceiptResult, confirmed: boolean) =>
          result.isError
            ? result
            : ok({
                ...result.structuredContent,
                ...(a.inspectExisting
                  ? {
                      receipt: receiptState,
                      ...(entityTag(doc) ? { basisVersion: entityTag(doc) } : {}),
                      basisFingerprint: receiptFingerprint(doc),
                      sntFingerprint: sntState(payload),
                    }
                  : {}),
                basisNumber: doc.Number,
                basisDate: doc.Date,
                sntNumber: confirmed ? result.structuredContent?.sntNumber : payload.НомерСНТ,
                currency: confirmed ? result.structuredContent?.currency : payload.ВалютаКод,
              });
        wrapExecution(async (execute) => decorate(await execute(), true));
        return decorate(result, a.confirm);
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
        previousDelivery: previousDeliverySchema
          .optional()
          .describe("Предыдущие согласованные реквизиты склада при подтверждении нового адреса"),
        sntRef: guid.describe("Ref_Key записанной СНТ"),
        expectedReceipt: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        expectedReceiptVersion: z
          .string()
          .min(1)
          .optional()
          .describe("Версия поступления из согласованного предпросмотра"),
        expectedSntVersion: z
          .string()
          .min(1)
          .optional()
          .describe("Версия записанной СНТ из согласованного предпросмотра"),
        expectedSnt: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        invoiceNumber: z.string().trim().min(1).optional().describe("Номер сверенной ТОРГ-12"),
        invoiceDate: dateField("Дата сверенной ТОРГ-12").optional(),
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
          snt.ВидВвоза !== "Импорт" ||
          snt.Направление !== "Исходящий" ||
          snt.ДокументОснование_Type !== `StandardODATA.${RECEIPT}` ||
          refOf(snt.ДокументОснование) !== refOf(a.basisRef) ||
          !sameRef(snt.Организация_Key, doc.Организация_Key) ||
          !sameRef(snt.Контрагент_Key, doc.Контрагент_Key)
        )
          throw new InputError("Выберите действующую СНТ на ввоз по этому поступлению.");
        if (
          (a.expectedReceipt && receiptFingerprint(doc) !== a.expectedReceipt) ||
          (a.expectedSnt && sntState(snt) !== a.expectedSnt) ||
          (a.expectedReceiptVersion && entityTag(doc) !== a.expectedReceiptVersion) ||
          (a.expectedSntVersion && entityTag(snt) !== a.expectedSntVersion)
        )
          throw new InputError(
            "СНТ или поступление изменились после согласования. Нужен новый предпросмотр.",
          );
        if (a.previousDelivery && !a.expectedSnt)
          throw new InputError("Для изменения адреса требуется согласовать реквизиты записанной СНТ.");
        const delivery = a.previousDelivery ? { previousDelivery: a.previousDelivery } : {};
        await verifySavedImport(conn, doc, snt, delivery);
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
        const original = invoiceIdentity(doc);
        if (
          !!a.invoiceNumber !== !!a.invoiceDate ||
          (a.invoiceNumber &&
            original &&
            (a.invoiceNumber !== original.number || a.invoiceDate !== original.date))
        )
          throw new InputError("Номер или дата ТОРГ-12 отличаются от источника поступления.");
        const source = a.invoiceNumber ? { number: a.invoiceNumber, date: a.invoiceDate } : original;
        const comment = stringOf(doc.Комментарий);
        const recordedSource = invoiceSources(doc).comment;
        const sourceField =
          source && (source.number !== recordedSource?.number || source.date !== recordedSource?.date)
            ? {
                Комментарий: [
                  comment.replace(/Источник поступления:\s*/giu, ""),
                  "Источник поступления: ТОРГ-12 № " + source.number + " от " + source.date,
                ]
                  .filter(Boolean)
                  .join("\n"),
              }
            : {};
        const fields = {
          ...sourceField,
          ВидВходящегоДокумента: "СНТ",
          НомерВходящегоДокумента: number,
          ДатаВходящегоДокумента: day + "T00:00:00",
        };
        const matches = (r: Row) =>
          Object.entries(fields).every(([k, v]) =>
            k === "ДатаВходящегоДокумента" ? stringOf(r[k]).slice(0, 10) === day : stringOf(r[k]) === v,
          );
        if (!a.confirm)
          return patchOrPreview(conn, RECEIPT, a.basisRef, fields, false, [
            "После записи входящих реквизитов поступление будет проведено заново.",
          ]);
        const path = `${RECEIPT}(${odataGuid(a.basisRef)})`;
        let lastReceipt = doc,
          lastSnt = snt;
        const read = async () => (lastReceipt = await getDoc(conn, RECEIPT, a.basisRef, "Поступление"));
        const receiptSignature = a.expectedReceipt ?? receiptFingerprint(doc);
        const linkedSignature = receiptFingerprint({ ...doc, ...fields });
        const sntSignature = a.expectedSnt ?? sntState(snt);
        const incomingUnchanged = (r: Row) =>
          Object.keys(fields).every((k) => stringOf(r[k]) === stringOf(doc[k]));
        const verifyReceipt = (r: Row) => {
          if (r.DeletionMark || receiptFingerprint(r) !== (matches(r) ? linkedSignature : receiptSignature))
            throw new InputError("Поступление изменилось после согласования.");
          verifyContents(r, snt);
        };
        const verifySnt = async (savedSnt?: Row) => {
          const currentSnt = savedSnt ?? (await getDoc(conn, SNT, a.sntRef, "СНТ"));
          lastSnt = currentSnt;
          if (
            currentSnt.DeletionMark ||
            sntState(currentSnt) !== sntSignature ||
            (entityTag(snt) && entityTag(currentSnt) !== entityTag(snt))
          )
            throw new InputError("СНТ изменилась после согласования.");
          await verifySavedImport(conn, lastReceipt, currentSnt, delivery);
        };
        const postVerified = async (r: Row, restoring: boolean, patchVersion?: string) => {
          verifyReceipt(r);
          if (
            (patchVersion && patchVersion !== entityTag(r)) ||
            !(matches(r) || (restoring && incomingUnchanged(r)))
          )
            throw new InputError("Версия или входящие реквизиты поступления изменились после согласования.");
          await verifySnt();
          if (!r.Posted) await conn.client.action(path + "/Post?$format=json", r);
        };
        const statusLine = (r?: Row, draft?: Row) =>
          "Поступление № " +
          (r?.Number ?? doc.Number) +
          (r
            ? r.Posted
              ? " проведено."
              : " не проведено, требует проведения в 1С."
            : ": состояние проведения неизвестно.") +
          " Входящий документ: " +
          (r
            ? stringOf(r.ВидВходящегоДокумента) + " № " + (stringOf(r.НомерВходящегоДокумента) || "—")
            : "неизвестен") +
          ". " +
          (draft
            ? "СНТ № " + stringOf(draft.НомерСНТ) + " от " + stringOf(draft.Date).slice(0, 10) + "."
            : "Состояние СНТ неизвестно.");
        let writeVersion = entityTag(doc);
        if (!matches(doc)) {
          let unpostedConfirmed = false;
          try {
            let current = doc;
            if (doc.Posted) {
              const unposted = await conn.client.action<Row | undefined>(path + "/Unpost?$format=json", doc);
              unpostedConfirmed = unposted?.Posted === false;
              const unpostedVersion = unposted && entityTag(unposted);
              current = await read();
              if (unpostedVersion && entityTag(current) !== unpostedVersion)
                throw new InputError("Версия поступления изменилась после отмены проведения.");
              if (current.Posted) throw new InputError("1С не подтвердила отмену проведения.");
              verifyReceipt(current);
              if (!incomingUnchanged(current))
                throw new InputError("Входящие реквизиты изменились после согласования.");
            }
            writeVersion = entityTag(current);
            await verifySnt();
            const patched = await conn.client.patch(path + "?$format=json", fields, current, "step");
            writeVersion = patched && entityTag(patched);
          } catch (error) {
            if (error instanceof WriteReview) {
              if (unpostedConfirmed || (doc.Posted && error.report.posted === false))
                throw new WriteReview(
                  { ...error.report, incomplete: true, savedRef: a.basisRef },
                  error.details,
                );
              throw error;
            }
            let state = await read().catch(() => undefined);
            const locked = error instanceof ODataError && error.status === 412;
            if (locked && unpostedConfirmed)
              throw new WriteReview({
                entitySet: RECEIPT,
                ref: a.basisRef,
                outcome: "incomplete",
                incomplete: true,
                savedRef: a.basisRef,
                ...(typeof state?.Posted === "boolean" ? { posted: state.Posted } : {}),
                problem:
                  "1С отклонила запись после отмены проведения (HTTP 412). " + statusLine(state, lastSnt),
              });
            let reason = (error as Error).message;
            let restored = false;
            if (doc.Posted && state && !state.Posted && !locked) {
              try {
                await postVerified(state, true, writeVersion);
                restored = true;
              } catch (e) {
                if (e instanceof WriteReview) throw e;
                reason += ". " + (e as Error).message;
              }
              state = await read().catch(() => undefined);
            }
            const currentSnt = await getDoc(conn, SNT, a.sntRef, "СНТ").catch(() => undefined);
            if (restored && state?.Posted) {
              try {
                verifyReceipt(state);
              } catch (diff) {
                throw new InputError(
                  "Расхождение после проведения: " +
                    (diff as Error).message +
                    " " +
                    statusLine(state, currentSnt),
                );
              }
            }
            throw new InputError(
              statusLine(state, currentSnt) +
                "\n" +
                (restored && state?.Posted ? "Проведение поступления восстановлено. " : "") +
                reason,
            );
          }
        }
        let postError = "";
        let changed = false;
        if (!doc.Posted || !matches(doc)) {
          try {
            await postVerified(await read(), false, writeVersion);
          } catch (e) {
            if (e instanceof WriteReview) throw e;
            postError = (e as Error).message;
            changed = e instanceof InputError || (e instanceof ODataError && e.status === 412);
          }
        }
        const [saved, actualSnt] = await Promise.all([
          read().catch(() => undefined),
          getDoc(conn, SNT, a.sntRef, "СНТ").catch(() => undefined),
        ]);
        const fact =
          saved && actualSnt
            ? statusLine(saved, actualSnt)
            : "Последнее подтверждённое состояние. " +
              statusLine(saved ?? lastReceipt, actualSnt ?? lastSnt) +
              "\nПосле записи не удалось перечитать " +
              (!saved && !actualSnt ? "оба документа." : !saved ? "поступление." : "СНТ.");
        try {
          if (saved) verifyReceipt(saved);
          if (actualSnt) await verifySnt(actualSnt);
        } catch (error) {
          if (error instanceof InputError) {
            if (error.message.startsWith("Номер СНТ ")) throw new InputError(error.message + " " + fact);
            throw new InputError("Расхождение после проведения: " + error.message + " " + fact);
          }
          throw new InputError(
            fact + "\nПроверка СНТ после проведения не завершена. " + (error as Error).message,
          );
        }
        if (!saved || !actualSnt || !saved.Posted || !matches(saved) || changed)
          throw new InputError(
            fact +
              "\nПричина: перепроведение поступления не подтверждено. Проверьте проведение в 1С. " +
              (postError || "Состояние или реквизиты документов изменились после согласования."),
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
