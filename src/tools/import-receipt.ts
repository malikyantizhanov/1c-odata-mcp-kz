import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { receiptContractKey } from "../odata/write-journal.js";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import { docDate, kzNow } from "../odata/kz-time.js";
import { fetchAll, KEY_FILTER_BATCH } from "../odata/pagination.js";
import { and, buildQuery, cmp, contains, odataGuid, odataString, or } from "../odata/query.js";
import type { ODataEntity } from "../types/odata.js";
import { createResultSchema } from "../schemas/output.js";
import { databaseField, dateField, ok } from "./_shared.js";
import { currencyByRef, rateForDocument } from "./currency-kz.js";
import {
  cents,
  moneyCents,
  goodsSignature,
  invoiceOrder,
  checkLine,
  importTool,
  decisionSchema,
  CONTRACT,
  guid,
  ITEM,
  PARTY,
  RECEIPT,
  refOf,
  requiredRef,
  rowsOf,
  stringOf,
} from "./import-goods.js";
import { getDoc } from "./snt-create.js";
import {
  invoiceSupplier,
  receiptHeaderFields,
  receiptAccountingFields,
  receiptFingerprint,
  invoiceIdentity,
  invoiceSources,
} from "./import-state.js";
import { catalogField, SntForm, sntAnswers } from "./snt-questions.js";
import { prepareImportSnt } from "./snt-import.js";
import { confirmField, createOrPreview } from "./write.js";

type Row = ODataEntity;
const lineSchema = z.object({
  name: z.string().trim().min(1),
  article: z.string().trim().min(1).optional(),
  quantity: z.number().positive(),
  price: z.number().positive(),
  amount: z.number().positive(),
  grossKg: z.number().positive(),
  itemRef: guid.optional().describe("Найденная или созданная номенклатура"),
  sampleRef: guid.optional().describe("Выбранный бухгалтером образец той же группы для нового артикула"),
});
type Line = z.infer<typeof lineSchema>;
const receiptSchema = {
  answers: sntAnswers,
  database: databaseField,
  organizationRef: guid.describe("Ref_Key организации"),
  supplierRef: guid.describe("Ref_Key поставщика"),
  supplierName: z.string().trim().min(1).optional().describe("Поставщик по ТОРГ-12"),
  supplierInn: z
    .string()
    .regex(/^(?:\d{10}|\d{12})$/)
    .optional(),
  contractNumber: z.string().trim().min(1),
  invoiceNumber: z.string().trim().min(1),
  invoiceDate: dateField("Дата ТОРГ-12"),
  date: dateField("Дата поступления, по умолчанию сегодня").optional(),
  inspectExisting: z
    .boolean()
    .optional()
    .describe("Вернуть найденное поступление или кандидатов в предпросмотре"),
  warehouseSampleRef: guid.optional().describe("СНТ с подтверждённым адресом и виртуальным складом"),
  separateFrom: z
    .array(guid)
    .optional()
    .describe("Поступления без номера накладной, проверенные бухгалтером как другие поставки"),
  checkSnt: z.boolean().optional().describe("До первой записи цепочки проверить заполнение СНТ на ввоз"),
  lineDecisions: z.array(decisionSchema).optional(),
  total: z.number().positive(),
  lines: z.array(lineSchema).min(1),
  confirm: confirmField,
};
function articleOf(l: Pick<Line, "name" | "article">) {
  const codes = [...l.name.matchAll(/\(([\p{L}\d][\p{L}\d._/-]*)\)/gu)].map((m) => m[1]);
  const fromName =
    l.article && codes.includes(l.article) ? l.article : codes.length === 1 ? codes[0] : undefined;
  if (!fromName || (l.article && fromName !== l.article))
    throw new InputError(`Сверьте артикул в скобках наименования «${l.name}» с ТОРГ-12.`);
  return fromName;
}

async function itemsByArticle(conn: Connection, articles: string[]) {
  const unique = [...new Set(articles)],
    byArticle = new Map<string, Row>();
  for (let i = 0; i < unique.length; i += KEY_FILTER_BATCH) {
    const keys = unique.slice(i, i + KEY_FILTER_BATCH);
    const { rows, truncated } = await fetchAll(
      conn.client,
      ITEM,
      {
        filter: and(
          "DeletionMark eq false",
          "IsFolder eq false",
          or(...keys.map((a) => cmp("Артикул", "eq", odataString(a)))),
        ),
      },
      keys.length + 1,
      keys.length + 1,
    );
    if (truncated) throw new InputError(`Артикулы в справочнике не уникальны. Сверьте: ${keys.join(", ")}.`);
    for (const item of rows) {
      const key = stringOf(item.Артикул);
      if (item.Услуга || item.IsFolder || item.DeletionMark)
        throw new InputError(
          "Карточка артикула " + key + " не является действующим товаром. Сверьте номенклатуру.",
        );
      if (byArticle.has(key))
        throw new InputError(`Артикул ${key} встречается несколько раз. Уточните карточку товара.`);
      byArticle.set(key, item);
    }
  }
  return byArticle;
}

function copyFields(sample: Row, name: string, article: string) {
  if (sample.IsFolder || sample.DeletionMark || sample.Услуга || !/^\d{10}$/.test(stringOf(sample.КодТНВЭД)))
    throw new InputError(`Для артикула ${article} нужен действующий товар-образец с кодом ТН ВЭД.`);
  const result: Row = {
    ...fieldsOf(sample, ["КоэффициентРасчетаОблагаемойБазыАкциза", "ВидНоменклатуры_Key"]),
    Description: name,
    НаименованиеПолное: name,
    Артикул: article,
    КодТНВЭД: sample.КодТНВЭД,
    ВидНДСПриИмпорте: sample.ВидНДСПриИмпорте,
  };
  for (const k of ["Parent_Key", "НоменклатурнаяГруппа_Key", "БазоваяЕдиницаИзмерения_Key", "СтавкаНДС_Key"])
    result[k] = requiredRef(sample[k], `${k} образца для артикула ${article}`);
  if (!result.ВидНДСПриИмпорте) throw new InputError(`Уточните вид НДС при импорте для артикула ${article}.`);
  return result;
}

function termsOf(name: string): string[] {
  return (
    name
      .replace(/\([^()]+\)/g, "")
      .toLowerCase()
      .match(/[\p{L}\d-]{3,}/gu)
      ?.filter((w) => !["для", "под", "без", "при", "или", "компл"].includes(w)) ?? []
  );
}
async function similarItem(conn: Connection, line: Line, article: string, form?: SntForm) {
  const key = "sample." + article;
  const label =
    "Какой товар из той же группы взять за образец для артикула " + article + " «" + line.name + "»?";
  const permitted = (r: Row) => !r.Услуга && !!refOf(r.Parent_Key) && /^\d{10}$/.test(stringOf(r.КодТНВЭД));
  if (form?.answers["snt." + key]) {
    const picked = await catalogField(conn, form, ITEM, key, label, permitted);
    form.check();
    if (picked) return picked;
  }
  if (line.sampleRef) return getDoc(conn, ITEM, line.sampleRef, "Номенклатура-образец");
  const terms = [...new Set(termsOf(line.name))];
  const noun = terms.find((w) => /^[а-яё]{4,}$/.test(w));
  if (!noun && form) {
    await catalogField(conn, form, ITEM, key, label, permitted);
    form.check();
  }
  if (!noun) throw new InputError(`Укажите товар-образец из той же группы для нового артикула ${article}.`);
  const { rows, truncated } = await fetchAll(
    conn.client,
    ITEM,
    { filter: and("DeletionMark eq false", "IsFolder eq false", contains("Description", noun)) },
    100,
    conn.behavior.maxRows,
  );
  const ranked = rows
    .map((r) => {
      const words = termsOf(stringOf(r.Description));
      return { r, score: terms.filter((w) => words.includes(w)).length };
    })
    .filter((x) => x.score > 0 && refOf(x.r.Parent_Key) && x.r.КодТНВЭД && !x.r.Услуга)
    .sort((a, b) => b.score - a.score);
  const best = ranked.filter((x) => x.score === ranked[0]?.score);
  const signatures = new Set(
    best.map(({ r }) =>
      [
        r.Parent_Key,
        r.НоменклатурнаяГруппа_Key,
        r.КодТНВЭД,
        r.БазоваяЕдиницаИзмерения_Key,
        r.СтавкаНДС_Key,
        r.ВидНДСПриИмпорте,
      ].join("|"),
    ),
  );
  const productName = (name: string, sku: string) =>
    name
      .replaceAll("(" + sku + ")", "")
      .trim()
      .replace(/\s+/g, " ")
      .toLocaleLowerCase("ru");
  const sameProduct =
    best.length &&
    best.every(
      ({ r }) =>
        productName(stringOf(r.Description), stringOf(r.Артикул)) === productName(line.name, article),
    );
  if (truncated || !sameProduct || signatures.size !== 1 || best[0]!.score < 2) {
    if (form) {
      form.field(
        key,
        label,
        best.slice(0, 8).map(({ r }) => ({ id: stringOf(r.Ref_Key), label: stringOf(r.Description) })),
      );
      form.check();
    }
    throw new InputError(
      `Уточните товар-образец из той же группы для артикула ${article} «${line.name}». ${best
        .slice(0, 4)
        .map(({ r }) => String(r.Description) + " (" + String(r.Ref_Key) + ")")
        .join(", ")}`,
    );
  }
  return best[0]!.r;
}

function fieldsOf(r: Row, keys: string[]): Row {
  return Object.fromEntries(keys.filter((k) => k in r).map((k) => [k, r[k]]));
}

type ReceiptInput = z.infer<z.ZodObject<typeof receiptSchema>>;
function receiptScope(a: ReceiptInput) {
  return and(
    cmp("Организация_Key", "eq", odataGuid(a.organizationRef)),
    cmp("Контрагент_Key", "eq", odataGuid(a.supplierRef)),
  );
}
const receiptMarker = (a: ReceiptInput) => "ТОРГ-12 № " + a.invoiceNumber + " от " + a.invoiceDate;

async function receiptCandidates(conn: Connection, a: ReceiptInput) {
  const { rows: matches, truncated } = await fetchAll(
    conn.client,
    RECEIPT,
    {
      filter: and(
        receiptScope(a),
        or(
          cmp("НомерВходящегоДокумента", "eq", odataString(a.invoiceNumber)),
          cmp("СуммаДокумента", "eq", String(a.total)),
          contains("Комментарий", receiptMarker(a)),
        ),
      ),
      select: [
        "Ref_Key",
        "Number",
        "Date",
        "Posted",
        "Комментарий",
        "НомерВходящегоДокумента",
        "ДатаВходящегоДокумента",
        "DeletionMark",
        "ВидВходящегоДокумента",
        "ВидОперации",
        "Товары",
        "СуммаДокумента",
      ],
    },
    50,
    conn.behavior.maxRows,
  );
  if (truncated)
    throw new InputError("Не удалось полностью проверить дубли поступления. Уточните накладную.");
  return matches;
}

function contractMatches(contract: Row, a: ReceiptInput) {
  const norm = (s: unknown) => stringOf(s).replace(/^№\s*/, "").toLowerCase();
  return (
    !contract.DeletionMark &&
    refOf(contract.Owner_Key) === refOf(a.supplierRef) &&
    (!refOf(contract.Организация_Key) || refOf(contract.Организация_Key) === refOf(a.organizationRef)) &&
    (!contract.ВидДоговора || contract.ВидДоговора === "СПоставщиком") &&
    norm(contract.НомерДоговора) === norm(a.contractNumber)
  );
}

function matchesInvoice(a: ReceiptInput, doc: Row) {
  const { header, comment } = invoiceSources(doc);
  return (
    !doc.DeletionMark &&
    [header, comment].some((src) => src?.number === a.invoiceNumber && src.date === a.invoiceDate)
  );
}

function similarReceipts(a: ReceiptInput, candidates: Row[], goods: Row[]) {
  return candidates.filter(
    (r) =>
      !r.DeletionMark &&
      r.ВидОперации === "Импорт" &&
      !invoiceIdentity(r) &&
      cents(Number(r.СуммаДокумента)) === cents(a.total) &&
      goodsSignature(rowsOf(r, "Товары"), "Номенклатура_Key") === goodsSignature(goods, "Номенклатура_Key") &&
      !a.separateFrom?.includes(refOf(r.Ref_Key)),
  );
}

async function prepareReceipt(conn: Connection, a: ReceiptInput) {
  const on = a.date ?? kzNow().date,
    total = a.total;
  const form = a.answers ? new SntForm(a.answers) : undefined;
  const articles = a.lines.map(articleOf);
  const names = new Map<string, string>();
  for (const [i, article] of articles.entries()) {
    const name = a.lines[i]!.name.trim().toLowerCase().replace(/\s+/g, " ");
    if (names.has(article) && names.get(article) !== name)
      throw new InputError(
        `В ТОРГ-12 артикул ${article} указан с разными наименованиями. Сверьте строки накладной.`,
      );
    names.set(article, name);
  }
  const sumCents = a.lines.reduce(
    (sum, l, i) => sum + cents(checkLine(l.quantity, l.price, l.amount, i + 1).sum),
    0,
  );
  if (sumCents !== moneyCents(total, "итог ТОРГ-12"))
    throw new InputError(
      `Итог строк ${sumCents / 100} RUB расходится с итогом ТОРГ-12 ${total} RUB. Проверьте накладную.`,
    );
  const own = receiptScope(a),
    marker = receiptMarker(a);
  const matches = await receiptCandidates(conn, a);
  const describe = (r: Row) => ({
    ref: r.Ref_Key,
    number: r.Number,
    date: r.Date,
    posted: r.Posted === true,
    total: r.СуммаДокумента,
  });
  const candidates = matches.filter((r) => !r.DeletionMark);
  const exact = candidates.filter((r) => {
    const source = invoiceIdentity(r);
    return source && source.number === a.invoiceNumber && source.date === a.invoiceDate;
  });
  const conflicting = candidates.filter((r) => {
    const { header, comment, conflict } = invoiceSources(r);
    return (
      conflict &&
      [header, comment].some((source) => source?.number === a.invoiceNumber && source.date === a.invoiceDate)
    );
  });
  if (conflicting.length) {
    if (a.inspectExisting && !a.confirm)
      return {
        possibleDuplicates: [...new Set([...exact, ...conflicting])].map((r) => {
          const { header, comment } = invoiceSources(r);
          return { ...describe(r), headerInvoice: header, commentInvoice: comment };
        }),
        sourceConflict: true,
      };
    throw new InputError(
      "В шапке и комментарии найденного поступления разные ТОРГ-12. Сверьте поступление № " +
        conflicting.map((r) => r.Number).join(", ") +
        ".",
    );
  }
  if (exact.length) {
    if (exact.length === 1) {
      const found = await getDoc(conn, RECEIPT, String(exact[0]!.Ref_Key), "Найденное поступление");
      const [items, currency, contract] = await Promise.all([
        itemsByArticle(conn, articles),
        currencyByRef(conn, refOf(found.ВалютаДокумента_Key)),
        getDoc(
          conn,
          CONTRACT,
          requiredRef(found.ДоговорКонтрагента_Key, "договор найденного поступления"),
          "Договор",
        ),
      ]);
      const signature = (article: unknown, qty: unknown, price: unknown, amount: unknown) =>
        JSON.stringify([article, Number(qty), Number(price), Number(amount)]);
      const expected = a.lines
        .map((l, i) => signature(items.get(articles[i]!)?.Ref_Key, l.quantity, l.price, l.amount))
        .sort();
      const actual = rowsOf(found, "Товары")
        .map((l) => signature(l.Номенклатура_Key, l.Количество, l.Цена, l.Сумма))
        .sort();
      const issues = [];
      if (form?.answers["snt.receiptWarehouse"]) {
        const warehouse = await catalogField(
          conn,
          form,
          "Catalog_Склады",
          "receiptWarehouse",
          "Какой склад этой организации указать в поступлении?",
          (r) => !refOf(r.Организация_Key) || refOf(r.Организация_Key) === refOf(a.organizationRef),
        );
        form.check();
        if (refOf(found.Склад_Key) !== refOf(warehouse?.Ref_Key)) issues.push("склад");
      }
      if (
        form?.answers["snt.receiptContract"] &&
        ![contract.Ref_Key, contract.НомерДоговора, contract.Description, contract.Code].some(
          (v) => v && stringOf(v).toLowerCase() === form.answers["snt.receiptContract"]!.trim().toLowerCase(),
        )
      )
        issues.push("выбранный договор");
      if (refOf(found.Организация_Key) !== refOf(a.organizationRef)) issues.push("организация-получатель");
      if (found.ВидОперации !== "Импорт" || rowsOf(found, "ОС").length || rowsOf(found, "Услуги").length)
        issues.push("вид операции или состав поступления");
      if (Number(found.СуммаДокумента) !== total || JSON.stringify(expected) !== JSON.stringify(actual))
        issues.push("строки или итог ТОРГ-12");
      if (currency?.code !== "643") issues.push("валюта");
      if (
        stringOf(contract.НомерДоговора).replace(/^№\s*/, "").toLowerCase() !==
        a.contractNumber.replace(/^№\s*/, "").toLowerCase()
      )
        issues.push("договор");
      const difference = a.confirm ? await conn.client.agreedImportDifference(found) : undefined;
      return {
        existing: true,
        created: false,
        ref: found.Ref_Key,
        existingReceipt: describe(found),
        payload: found,
        note:
          "По ТОРГ-12 уже есть поступление № " +
          found.Number +
          " от " +
          stringOf(found.Date).slice(0, 10) +
          ".",
        ...(difference || issues.length
          ? {
              problem:
                difference ||
                "С найденным поступлением расходятся " + issues.join(", ") + ". Сверьте документы.",
            }
          : {}),
      };
    }
    throw new InputError(
      "По ТОРГ-12 уже есть поступление " +
        exact.map((r) => "№ " + r.Number + " от " + stringOf(r.Date).slice(0, 10)).join(", ") +
        ". Дубль не создаём.",
    );
  }
  const posted = and(
    "DeletionMark eq false",
    own,
    "Posted eq true",
    cmp("Date", "le", `datetime'${on}T23:59:59'`),
  );
  // Фильтр по перечислению «ВидОперации» на некоторых базах пропускает документы.
  const last = await conn.client.getCollection<Row>(
    RECEIPT +
      buildQuery({
        filter: posted,
        orderby: "Date desc",
        top: 1,
      }),
  );
  let sample = last.value[0];
  if (sample && sample.ВидОперации !== "Импорт") {
    sample = undefined;
    for (let skip = 1; skip < conn.behavior.maxRows;) {
      const top = Math.min(conn.behavior.pageSize, conn.behavior.maxRows - skip);
      const page = await conn.client.getCollection<Row>(
        RECEIPT +
          buildQuery({
            filter: posted,
            select: ["Ref_Key", "ВидОперации"],
            orderby: "Date desc",
            skip,
            top,
          }),
      );
      const match = page.value.find((r) => r.ВидОперации === "Импорт");
      if (match) {
        sample = await getDoc(conn, RECEIPT, String(match.Ref_Key), "Образец поступления");
        break;
      }
      if (page.value.length < top) break;
      skip += page.value.length;
      if (skip >= conn.behavior.maxRows)
        throw new InputError("Достигнут лимит поиска последнего импорта. Уточните образец поступления.");
    }
  }
  if (sample && form?.answers["snt.receiptContract"]) {
    const agreement = await catalogField(
      conn,
      form,
      CONTRACT,
      "receiptContract",
      "Какой договор этого поставщика соответствует ТОРГ-12?",
      (r) => contractMatches(r, a),
      false,
      cmp("Owner_Key", "eq", odataGuid(a.supplierRef)),
    );
    form.check();
    sample = { ...sample, ДоговорКонтрагента_Key: agreement!.Ref_Key };
  }
  if (sample && form?.answers["snt.receiptWarehouse"]) {
    const warehouse = await catalogField(
      conn,
      form,
      "Catalog_Склады",
      "receiptWarehouse",
      "Какой склад этой организации указать в поступлении?",
      (r) => !refOf(r.Организация_Key) || refOf(r.Организация_Key) === refOf(a.organizationRef),
    );
    form.check();
    sample = { ...sample, Склад_Key: warehouse!.Ref_Key };
  }
  if (!sample && form) {
    const agreement = await catalogField(
      conn,
      form,
      CONTRACT,
      "receiptContract",
      "Какой договор поставщика соответствует номеру " + a.contractNumber + "?",
      (r) =>
        (!refOf(r.Организация_Key) || refOf(r.Организация_Key) === refOf(a.organizationRef)) &&
        (!r.ВидДоговора || r.ВидДоговора === "СПоставщиком"),
      true,
      and(
        cmp("Owner_Key", "eq", odataGuid(a.supplierRef)),
        cmp("НомерДоговора", "eq", odataString(a.contractNumber)),
      ),
    );
    const warehouse = await catalogField(
      conn,
      form,
      "Catalog_Склады",
      "receiptWarehouse",
      "На какой склад оформить первое поступление?",
      (r) => !refOf(r.Организация_Key) || refOf(r.Организация_Key) === refOf(a.organizationRef),
    );
    const rub = await catalogField(
      conn,
      form,
      "Catalog_Валюты",
      "receiptCurrency",
      "Какая карточка валюты RUB соответствует накладной?",
      (r) => stringOf(r.Code) === "643",
      true,
      cmp("Code", "eq", odataString("643")),
    );
    const inventory = await catalogField(
      conn,
      form,
      "ChartOfAccounts_Типовой",
      "inventoryAccount",
      "Какой счёт 1330 использовать для товаров?",
      (r) => stringOf(r.Code) === "1330",
      true,
      cmp("Code", "eq", odataString("1330")),
    );
    const accounts: Row = {};
    for (const [field, question] of [
      ["СчетУчетаРасчетовСКонтрагентом_Key", "На каком счёте вести расчёты с поставщиком?"],
      ["СчетУчетаРасчетовПоАвансам_Key", "На каком счёте учитывать авансы поставщику?"],
    ] as const) {
      accounts[field] = (await catalogField(conn, form, "ChartOfAccounts_Типовой", field, question))?.Ref_Key;
    }
    form.check("У поставщика нет предыдущего проведённого поступления «Импорт».");
    sample = {
      ВидОперации: "Импорт",
      Организация_Key: a.organizationRef,
      Контрагент_Key: a.supplierRef,
      Склад_Key: warehouse!.Ref_Key,
      ДоговорКонтрагента_Key: agreement!.Ref_Key,
      ВалютаДокумента_Key: rub!.Ref_Key,
      ...accounts,
      Товары: [{ СчетУчетаБУ_Key: inventory!.Ref_Key }],
    };
  }
  if (!sample)
    throw new InputError(
      "У поставщика нет проведённого поступления «Импорт» в выбранной организации. Уточните поставщика или образец.",
    );
  requiredRef(sample.Склад_Key, "склад образца поступления");
  let contract = await getDoc(
    conn,
    CONTRACT,
    requiredRef(sample.ДоговорКонтрагента_Key, "договор образца"),
    "Договор",
  );
  if (!contractMatches(contract, a) && form) {
    const match = await catalogField(
      conn,
      form,
      CONTRACT,
      "receiptContract",
      "Какой договор поставщика соответствует номеру " + a.contractNumber + " в ТОРГ-12?",
      (r) => contractMatches(r, a),
      true,
      and(
        cmp("Owner_Key", "eq", odataGuid(a.supplierRef)),
        cmp("НомерДоговора", "eq", odataString(a.contractNumber)),
      ),
    );
    form.check();
    contract = match!;
    sample = { ...sample, ДоговорКонтрагента_Key: contract.Ref_Key };
  }
  if (!contractMatches(contract, a))
    throw new InputError(
      `Сверьте договор по ТОРГ-12: номер «${a.contractNumber}» не подтверждён договором последнего импорта поставщика.`,
    );
  if (!a.checkSnt) invoiceSupplier(await getDoc(conn, PARTY, a.supplierRef, "Поставщик"), a);
  const currency = await currencyByRef(conn, refOf(sample.ВалютаДокумента_Key));
  if (!currency || currency.code !== "643")
    throw new InputError("Валюта последнего импорта поставщика отличается от RUB. Проверьте образец.");
  const rate = await rateForDocument(conn, currency, on);
  if (!rate || rate.multiplier !== 1) throw new InputError(`Уточните курс RUB с кратностью 1 в 1С на ${on}.`);
  const sampleLines = rowsOf(sample, "Товары");
  const accounts = new Map<string, string>();
  const items = await itemsByArticle(conn, articles);
  const pendingItems: { article: string; name: string; sampleRef: string }[] = [];
  const goods: Row[] = [],
    byRef = new Map<string, Row>();
  for (const [i, l] of a.lines.entries()) {
    const article = articles[i]!;
    let item = items.get(article);
    if (l.itemRef && (!item || refOf(item.Ref_Key) !== refOf(l.itemRef)))
      throw new InputError(`Карточка артикула ${article} изменилась. Проверьте номенклатуру.`);
    if (!item) {
      const similar = await similarItem(conn, l, article, form);
      item = { ...copyFields(similar, l.name, article), Ref_Key: `@item_${i + 1}` };
      items.set(article, item);
      pendingItems.push({
        article,
        name: l.name,
        sampleRef: requiredRef(similar.Ref_Key, "ссылку образца товара"),
      });
    }
    if (!/^\d{10}$/.test(stringOf(item.КодТНВЭД))) {
      if (!a.answers || stringOf(item.КодТНВЭД))
        throw new InputError(`Уточните код ТН ВЭД для артикула ${article} в номенклатуре.`);
      const fields = new SntForm(a.answers);
      fields.field(
        "line." + (i + 1) + "." + article + ".tariff",
        "Строка " + (i + 1) + " «" + l.name + "». Какой код ТН ВЭД (10 цифр)?",
        [],
        (v) => /^\d{10}$/.test(v),
      );
      fields.check();
    }
    const ref = String(item.Ref_Key);
    byRef.set(ref, item);
    let copy = sampleLines.find((r) => refOf(r.Номенклатура_Key) === ref);
    if (!copy) {
      if (
        !sampleLines.length ||
        new Set(sampleLines.map((r) => JSON.stringify(fieldsOf(r, receiptAccountingFields)))).size !== 1
      )
        throw new InputError(
          `Учётные поля строк образца различаются. Уточните образец для артикула ${article}.`,
        );
      copy = sampleLines[0]!;
    }
    const account = requiredRef(copy.СчетУчетаБУ_Key, "счёт учёта БУ в образце");
    if (!accounts.has(account))
      accounts.set(
        account,
        stringOf((await getDoc(conn, "ChartOfAccounts_Типовой", account, "Счёт учёта БУ")).Code),
      );
    if (accounts.get(account) !== "1330")
      throw new InputError(
        `В образце у артикула ${article} счёт учёта отличается от 1330. Проверьте образец.`,
      );
    goods.push({
      ...fieldsOf(copy, receiptAccountingFields),
      LineNumber: String(i + 1),
      Номенклатура_Key: ref,
      ЕдиницаИзмерения_Key: requiredRef(item.БазоваяЕдиницаИзмерения_Key, `единицу артикула ${article}`),
      СтавкаНДС_Key: requiredRef(item.СтавкаНДС_Key, `ставку НДС при импорте артикула ${article}`),
      Коэффициент: 1,
      Количество: l.quantity,
      Цена: l.price,
      Сумма: l.amount,
    });
  }
  const similar = similarReceipts(a, candidates, goods);
  if (similar.length) {
    if (a.inspectExisting && !a.confirm) return { possibleDuplicates: similar.map(describe) };
    throw new InputError(
      "У поставщика уже есть поступление с этими товарами и суммой: " +
        similar.map((r) => "№ " + r.Number + " от " + stringOf(r.Date).slice(0, 10)).join(", ") +
        ". Сверьте его с ТОРГ-12.",
    );
  }
  const order = a.lines.map((l, i) => ({ ...l, article: articles[i]! }));
  const rowKeys = order.map((l) => JSON.stringify([l.article, l.quantity, l.price, l.amount]));
  const payload: Row = {
    ...fieldsOf(sample, receiptHeaderFields),
    Date: docDate(on),
    КурсВзаиморасчетов: rate.rate,
    КратностьВзаиморасчетов: 1,
    Комментарий: new Set(rowKeys).size < rowKeys.length ? marker + " " + invoiceOrder(order) : marker,
    НомерВходящегоДокумента: a.invoiceNumber,
    ДатаВходящегоДокумента: a.invoiceDate + "T00:00:00",
    Товары: goods,
    СуммаДокумента: total,
  };
  const weights = a.lines.map((l, i) => ({ line: i + 1, grossKg: l.grossKg }));
  // Проверяем в т.ч. новые позиции до первой записи плана; @item в проекте не отправляются в 1С.
  const sntPreview = a.checkSnt
    ? await prepareImportSnt(conn, { ...payload, Ref_Key: "@receipt" }, weights, on, {
        items: byRef,
        answers: a.answers,
        warehouseSampleRef: a.warehouseSampleRef,
        supplierInn: a.supplierInn,
        supplierName: a.supplierName,
        contractNumber: a.contractNumber,
        lineDecisions: a.lineDecisions,
      })
    : undefined;
  return {
    payload,
    pendingItems,
    sntPreview,
    retired: matches.filter((r) => r.DeletionMark).map((r) => refOf(r.Ref_Key)),
    foundArticles: [...new Set(articles)].filter((v) => !pendingItems.some((x) => x.article === v)),
  };
}

async function articleCandidates(conn: Connection, a: { article: string; name: string }) {
  const found = await fetchAll(
    conn.client,
    ITEM,
    {
      filter: and(
        "IsFolder eq false",
        or(
          cmp("Артикул", "eq", odataString(a.article)),
          cmp("Code", "eq", odataString(a.article)),
          cmp("Description", "eq", odataString(a.name)),
          cmp("НаименованиеПолное", "eq", odataString(a.name)),
        ),
      ),
    },
    conn.behavior.pageSize,
    conn.behavior.maxRows,
  );
  const candidates = found.rows.filter((r) => !r.DeletionMark);
  if (found.truncated || candidates.length > 1)
    throw new InputError("Уточните карточку товара: по коду или наименованию найдено несколько позиций.");
  return found;
}

export function registerImportReceiptTools(server: McpServer, ctx: ServerContext) {
  server.registerTool(
    "write.purchase.create_import_receipt",
    {
      title: "Поступление «Импорт» по ТОРГ-12 из РФ",
      description:
        "Сверяет ТОРГ-12, дубли, артикулы, договор, счёт 1330 и заполнение будущей СНТ. В предпросмотре pendingItems перечисляет товары для создания копией. После создания этих позиций повторите предпросмотр. Созданное поступление проводится отдельным действием.",
      inputSchema: receiptSchema,
      outputSchema: createResultSchema,
    },
    (input) =>
      importTool(ctx, "write.purchase.create_import_receipt", input, async (conn, identity, confirm) => {
        const a = { ...input, confirm };
        const proposal = await prepareReceipt(conn, a);
        if ("existingReceipt" in proposal || "possibleDuplicates" in proposal)
          return ok({ dryRun: !a.confirm, ready: false, ...proposal });
        const { payload, pendingItems, foundArticles, sntPreview } = proposal;
        if (pendingItems.length) {
          if (a.confirm)
            throw new InputError(
              "Сначала создайте перечисленные в предпросмотре позиции и повторите подготовку поступления.",
            );
          return ok({
            dryRun: true,
            ready: false,
            pendingItems,
            ...(sntPreview ? { sntPreview } : {}),
            foundArticles,
            payload,
            note: "Для продолжения создайте позиции по образцам из pendingItems.",
          });
        }
        const result = await conn.client.withImportClaim(
          identity,
          a.confirm,
          () =>
            createOrPreview(conn, RECEIPT, payload, a.confirm, [], {
              verifiedContract: true,
              findExisting: async () => {
                const [candidates, currentItems, supplier, contract] = await Promise.all([
                  receiptCandidates(conn, a),
                  itemsByArticle(conn, a.lines.map(articleOf)),
                  getDoc(conn, PARTY, a.supplierRef, "Поставщик"),
                  getDoc(conn, CONTRACT, String(payload.ДоговорКонтрагента_Key), "Договор поставщика"),
                ]);
                invoiceSupplier(supplier, a);
                if (!contractMatches(contract, a))
                  throw new InputError(
                    "Номер договора поставщика изменился после согласования. Сверьте договор и ТОРГ-12.",
                  );
                const similar = similarReceipts(a, candidates, rowsOf(payload, "Товары"));
                if (similar.length)
                  throw new InputError(
                    "После согласования найдено поступление с этими товарами и суммой № " +
                      similar.map((r) => r.Number).join(", ") +
                      ". Сверьте его с ТОРГ-12 и повторите предпросмотр.",
                  );
                if (
                  a.lines.some(
                    (line, i) =>
                      refOf(currentItems.get(articleOf(line))?.Ref_Key) !==
                      refOf(rowsOf(payload, "Товары")[i]?.Номенклатура_Key),
                  )
                )
                  throw new InputError(
                    "Номенклатура поступления изменилась после согласования. Сверьте товары.",
                  );
                const matches = candidates.filter((r) => matchesInvoice(a, r));
                if (matches.length > 1 || matches.some((r) => invoiceSources(r).conflict))
                  throw new InputError(
                    "Найдены поступления с реквизитами этой ТОРГ-12. Сверьте номера " +
                      matches.map((r) => r.Number).join(", ") +
                      ".",
                  );
                return matches[0]
                  ? getDoc(conn, RECEIPT, String(matches[0].Ref_Key), "Поступление")
                  : undefined;
              },
            }),
          identity,
          proposal.retired,
          payload,
          receiptContractKey(payload.ДоговорКонтрагента_Key, a.contractNumber),
        );
        return result.isError
          ? result
          : ok({
              ...result.structuredContent,
              foundArticles,
              ...(!a.confirm && sntPreview ? { sntPreview } : {}),
              ...(a.inspectExisting ? { basisFingerprint: receiptFingerprint(payload) } : {}),
              ...(result.structuredContent?.problem ? {} : { currency: "RUB" }),
            });
      }),
  );
  server.registerTool(
    "write.catalog.copy_import_item",
    {
      title: "Номенклатура для импорта по образцу",
      description:
        "Создаёт отсутствующий артикул с единицей, группой, ТН ВЭД и ставкой импорта выбранного товара. Код национального каталога уникален для товара и из образца не переносится.",
      inputSchema: {
        database: databaseField,
        name: z.string().min(1),
        article: z.string().min(1),
        sampleRef: guid.describe("Ref_Key номенклатуры-образца"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    (input) =>
      importTool(ctx, "write.catalog.copy_import_item", input, async (conn, identity, confirm) => {
        const a = { ...input, confirm };
        articleOf(a);
        const sample = await getDoc(conn, ITEM, a.sampleRef, "Номенклатура-образец");
        const payload = copyFields(sample, a.name, a.article);
        const lookup = () => articleCandidates(conn, a);
        const found = await lookup();
        const candidates = found.rows.filter((r) => !r.DeletionMark);
        const actual = candidates[0];
        if (actual) {
          const agreed = a.confirm ? await conn.client.agreedImportDifference(actual) : undefined;
          const changes = Object.keys(payload).filter((k) => stringOf(actual[k]) !== stringOf(payload[k]));
          return ok({
            dryRun: !a.confirm,
            created: false,
            existing: true,
            ref: actual.Ref_Key,
            code: actual.Code,
            description: actual.Description,
            payload: actual,
            note: "В 1С уже есть карточка артикула " + stringOf(actual.Артикул) + ".",
            ...(agreed || actual.Услуга || actual.IsFolder || changes.length
              ? {
                  problem:
                    agreed ||
                    (actual.Услуга || actual.IsFolder ? "Найденная карточка не является товаром." : "") ||
                    "Согласованные поля карточки отличаются: " +
                      changes.join(", ") +
                      ". Сверьте товар и ТН ВЭД.",
                }
              : {}),
          });
        }
        return conn.client.withImportClaim(
          identity,
          a.confirm,
          () =>
            createOrPreview(conn, ITEM, payload, a.confirm, [], {
              findExisting: async () => (await lookup()).rows.find((r) => !r.DeletionMark),
            }),
          identity,
          found.rows.filter((r) => r.DeletionMark).map((r) => refOf(r.Ref_Key)),
          payload,
        );
      }),
  );
}
