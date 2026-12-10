import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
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
  checkSnt: z.boolean().optional().describe("До первой записи цепочки проверить заполнение СНТ на ввоз"),
  lineDecisions: z.array(decisionSchema).optional(),
  total: z.number().positive(),
  lines: z.array(lineSchema).min(1),
  confirm: confirmField,
};
function articleOf(l: Pick<Line, "name" | "article">) {
  const fromName = /\(([\p{L}\d][\p{L}\d._/-]*)\)\s*$/u.exec(l.name)?.[1];
  if (!fromName || (l.article && fromName !== l.article))
    throw new InputError(`Сверьте артикул в скобках в конце наименования «${l.name}» с ТОРГ-12.`);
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
      .replace(/\([^()]+\)\s*$/, "")
      .toLowerCase()
      .match(/[\p{L}\d-]{3,}/gu) ?? []
  );
}
async function similarItem(conn: Connection, line: Line, article: string) {
  if (line.sampleRef) return getDoc(conn, ITEM, line.sampleRef, "Номенклатура-образец");
  const terms = [...new Set(termsOf(line.name))];
  const noun = terms.find((w) => /^[а-яё]{4,}$/.test(w));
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
  if (
    truncated ||
    !best.length ||
    signatures.size !== 1 ||
    (best[0]!.score < 2 && terms.length > 1 && ranked.some((x) => x.r.Parent_Key !== best[0]!.r.Parent_Key))
  )
    throw new InputError(
      `Уточните товар-образец из той же группы для артикула ${article} «${line.name}». ${best
        .slice(0, 4)
        .map(({ r }) => r.Description)
        .join(", ")}`,
    );
  return best[0]!.r;
}

const headerFields = [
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
const lineFields = ["СчетУчетаБУ_Key", "СчетУчетаНУ_Key", "НДСВидОборота", "НДСВидПоступления_Key"];
function fieldsOf(r: Row, keys: string[]): Row {
  return Object.fromEntries(keys.filter((k) => k in r).map((k) => [k, r[k]]));
}

type ReceiptInput = z.infer<z.ZodObject<typeof receiptSchema>>;
async function prepareReceipt(conn: Connection, a: ReceiptInput) {
  const on = a.date ?? kzNow().date,
    total = a.total;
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
  const own = and(
    "DeletionMark eq false",
    cmp("Организация_Key", "eq", odataGuid(a.organizationRef)),
    cmp("Контрагент_Key", "eq", odataGuid(a.supplierRef)),
  );
  const marker = `ТОРГ-12 № ${a.invoiceNumber} от ${a.invoiceDate}`;
  const { rows: candidates, truncated } = await fetchAll(
    conn.client,
    RECEIPT,
    {
      filter: and(
        own,
        or(
          cmp("НомерВходящегоДокумента", "eq", odataString(a.invoiceNumber)),
          cmp("СуммаДокумента", "eq", String(total)),
          contains("Комментарий", marker),
        ),
      ),
      select: [
        "Ref_Key",
        "Number",
        "Date",
        "Комментарий",
        "НомерВходящегоДокумента",
        "ДатаВходящегоДокумента",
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
  const exact = candidates.find(
    (r) =>
      stringOf(r.Комментарий).includes(marker) ||
      (r.ВидВходящегоДокумента !== "СНТ" &&
        stringOf(r.НомерВходящегоДокумента) === a.invoiceNumber &&
        stringOf(r.ДатаВходящегоДокумента).slice(0, 10) === a.invoiceDate),
  );
  if (exact)
    throw new InputError(
      `По ТОРГ-12 уже есть поступление № ${exact.Number} от ${stringOf(exact.Date).slice(0, 10)} (Ref_Key ${exact.Ref_Key}). Дубль не создаём.`,
    );
  const posted = and(own, "Posted eq true", cmp("Date", "le", `datetime'${on}T23:59:59'`));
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
  if (!sample)
    throw new InputError(
      "У поставщика нет проведённого поступления «Импорт» в выбранной организации. Уточните поставщика или образец.",
    );
  requiredRef(sample.Склад_Key, "склад образца поступления");
  const contract = await getDoc(
    conn,
    CONTRACT,
    requiredRef(sample.ДоговорКонтрагента_Key, "договор образца"),
    "Договор",
  );
  const norm = (s: unknown) => stringOf(s).replace(/^№\s*/, "").toLowerCase();
  if (
    contract.DeletionMark ||
    refOf(contract.Owner_Key) !== refOf(a.supplierRef) ||
    (refOf(contract.Организация_Key) && refOf(contract.Организация_Key) !== refOf(a.organizationRef)) ||
    (contract.ВидДоговора && contract.ВидДоговора !== "СПоставщиком") ||
    norm(contract.НомерДоговора) !== norm(a.contractNumber)
  )
    throw new InputError(
      `Сверьте договор по ТОРГ-12: номер «${a.contractNumber}» не подтверждён договором последнего импорта поставщика.`,
    );
  if (!a.checkSnt) {
    const party = await getDoc(conn, PARTY, a.supplierRef, "Поставщик");
    const inn = stringOf(party.ИдентификационныйКодЛичности) || stringOf(party.ИНН);
    if (party.DeletionMark || party.IsFolder || (a.supplierInn && inn && inn !== a.supplierInn))
      throw new InputError("Сверьте поставщика и ИНН в ТОРГ-12 с карточкой контрагента.");
  }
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
      const similar = await similarItem(conn, l, article);
      item = { ...copyFields(similar, l.name, article), Ref_Key: `@item_${i + 1}` };
      items.set(article, item);
      pendingItems.push({
        article,
        name: l.name,
        sampleRef: requiredRef(similar.Ref_Key, "ссылку образца товара"),
      });
    }
    if (!/^\d{10}$/.test(stringOf(item.КодТНВЭД)))
      throw new InputError(`Уточните код ТН ВЭД для артикула ${article} в номенклатуре.`);
    const ref = String(item.Ref_Key);
    byRef.set(ref, item);
    let copy = sampleLines.find((r) => refOf(r.Номенклатура_Key) === ref);
    if (!copy) {
      if (
        !sampleLines.length ||
        new Set(sampleLines.map((r) => JSON.stringify(fieldsOf(r, lineFields)))).size !== 1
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
      ...fieldsOf(copy, lineFields),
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
  const signature = (rs: Row[]) =>
    rs
      .map((r) =>
        [refOf(r.Номенклатура_Key), Number(r.Количество), Number(r.Цена), cents(Number(r.Сумма))].join("|"),
      )
      .sort()
      .join(";");
  const same = candidates.find(
    (r) =>
      r.ВидОперации === "Импорт" &&
      r.ВидВходящегоДокумента === "СНТ" &&
      cents(Number(r.СуммаДокумента)) === cents(total) &&
      signature(rowsOf(r, "Товары")) === signature(goods),
  );
  if (same)
    throw new InputError(
      `У поставщика уже есть поступление № ${same.Number} от ${stringOf(same.Date).slice(0, 10)} с этими товарами и суммой, входящий документ СНТ. Сверьте его с ТОРГ-12.`,
    );
  const payload = {
    ...fieldsOf(sample, headerFields),
    Date: docDate(on),
    КурсВзаиморасчетов: rate.rate,
    КратностьВзаиморасчетов: 1,
    Комментарий: marker,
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
    foundArticles: [...new Set(articles)].filter((v) => !pendingItems.some((x) => x.article === v)),
  };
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
    (a) =>
      importTool(ctx, "write.purchase.create_import_receipt", a, async (conn) => {
        const { payload, pendingItems, foundArticles, sntPreview } = await prepareReceipt(conn, a);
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
        const result = await createOrPreview(conn, RECEIPT, payload, a.confirm, [], {
          verifiedContract: true,
        });
        return result.isError
          ? result
          : ok({
              ...result.structuredContent,
              foundArticles,
              ...(!a.confirm && sntPreview ? { sntPreview } : {}),
              currency: "RUB",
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
    (a) =>
      importTool(ctx, "write.catalog.copy_import_item", a, async (conn) => {
        articleOf(a);
        if ((await itemsByArticle(conn, [a.article])).size)
          throw new InputError(
            `Артикул ${a.article} уже есть в справочнике. Используйте существующую позицию.`,
          );
        const sample = await getDoc(conn, ITEM, a.sampleRef, "Номенклатура-образец");
        return createOrPreview(conn, ITEM, copyFields(sample, a.name, a.article), a.confirm);
      }),
  );
}
