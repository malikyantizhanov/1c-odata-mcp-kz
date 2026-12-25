/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it, vi } from "vitest";
import { ROW_FILTER_SCAN_ROWS } from "../src/core/row-filter.js";
import { forgetReads } from "../src/odata/read-scope.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { baseStore, BUYER, fake1C, id, KZT, ORG, SERVICE, type Row, type Store } from "./support/fake-1c.js";

/**
 * GET /v1/documents с отбором — поиск сразу по всем видам документов, и отбор text. Повтор 25.12.2026: на вопросы «есть
 * ли документы с этой скамьёй» и «что это за сумма» агент перебирал разделы скриптом, 100–150 чтений и 70–120 с.
 */

const SALES = "Document_РеализацияТоваровУслуг";
const PURCHASES = "Document_ПоступлениеТоваровУслуг";
const RECEIPTS = "Document_ПлатежныйОрдерПоступлениеДенежныхСредств";
const TRANSFERS = "Document_ПеремещениеТоваров";
const BENCH = id(810);
const DOC = { sale: id(701), purchase: id(702), receipt: id(703), transfer: id(704), old: id(705) };

const collection = (set: string, table: string) => ({
  name: table,
  type: `Collection(StandardODATA.${set}_${table}_RowType)`,
});
const typed = (row: Row) =>
  Object.keys(row)
    .filter((k) => !Array.isArray(row[k]))
    .map((name) => ({
      name,
      type:
        name === "Date"
          ? "Edm.DateTime"
          : /^(?:Комментарий|НазначениеПлатежа|Содержание|Number)$/.test(name)
            ? "Edm.String"
            : "Edm.Guid",
    }));

function header(ref: string, number: string, date: string, extra: Row = {}): Row {
  return {
    Ref_Key: ref,
    Number: number,
    Date: `${date}T10:00:00`,
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Комментарий: "",
    ...extra,
  };
}

function setup(change: (store: Store) => void = () => {}) {
  const store = baseStore();
  store.Catalog_Номенклатура!.push({
    Ref_Key: BENCH,
    Description: "Скамья парковая",
    НаименованиеПолное: "Скамья парковая чугунная",
    IsFolder: false,
    DeletionMark: false,
  });
  const trade = { Контрагент_Key: BUYER, СуммаДокумента: 150000, ВалютаДокумента_Key: KZT };
  store[SALES] = [
    header(DOC.sale, "РТ-0001", "2026-12-20", trade),
    header(DOC.old, "РТ-0002", "2026-01-15", { ...trade, СуммаДокумента: 500 }),
  ];
  store[PURCHASES] = [header(DOC.purchase, "ПТ-0764", "2026-12-21", trade)];
  store[RECEIPTS] = [
    header(DOC.receipt, "ПП-0009", "2026-12-22", {
      ...trade,
      СуммаДокумента: 1000,
      НазначениеПлатежа: "Оплата за скамья по счёту 5",
    }),
  ];
  // У перемещения нет ни суммы, ни контрагента: отбор по ним к нему неприменим.
  store[TRANSFERS] = [header(DOC.transfer, "ПР-0001", "2026-12-23")];
  store[`${SALES}_Услуги`] = [
    { Ref_Key: DOC.old, LineNumber: "1", Номенклатура_Key: SERVICE, Содержание: "Аренда зала" },
  ];
  store[`${PURCHASES}_Товары`] = [{ Ref_Key: DOC.purchase, LineNumber: "1", Номенклатура_Key: BENCH }];
  store[`${TRANSFERS}_Товары`] = [{ Ref_Key: DOC.transfer, LineNumber: "1", Номенклатура_Key: BENCH }];
  change(store);
  const rows = (set: string, ...tables: string[]) => ({
    [set]: { properties: [...typed(store[set]![0]!), ...tables.map((t) => collection(set, t))] },
    ...Object.fromEntries(
      tables.map((t) => [`${set}_${t}`, { properties: typed(store[`${set}_${t}`]![0]!) }]),
    ),
  });
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      ...rows(SALES, "Услуги"),
      ...rows(PURCHASES, "Товары"),
      ...rows(RECEIPTS),
      ...rows(TRANSFERS, "Товары"),
    },
  });
  const ctx = {
    conn: f.conn,
    channel: "rest",
    connectionName: "Тестовая база",
    traceId: "trace-1",
  } as unknown as RestContext;
  const get = (query: Record<string, string>, path = "/v1/documents") =>
    dispatch(ctx, { method: "GET", path, query });
  return { f, get };
}
/** База, где перемещений не бывает: набор опубликован, документов в нём нет. */
function noTransfers() {
  let transfers: Row[] = [];
  const made = setup((store) => {
    transfers = store[TRANSFERS]!;
  });
  transfers.length = 0;
  return { ...made, transfers };
}
const body = (res: RestResponse) => res.body as Record<string, any>;
const found = (res: RestResponse) =>
  body(res).data.map((row: Row) => `${String(row.resource)}:${String(row.number)}`);

describe("GET /v1/documents: поиск по всем видам документов", () => {
  it("без отборов — прежний перечень разделов", async () => {
    const { get } = setup();
    expect(body(await get({})).resources.length).toBeGreaterThan(20);
    expect(body(await get({ limit: "5" })).resources.length).toBeGreaterThan(20);
  });

  it("сумма — документы всех видов, новые первыми; виды без суммы названы, а не выданы за проверенные", async () => {
    const { get } = setup();
    const res = await get({ amount: "150000" });
    expect(res.status).toBe(200);
    expect(found(res)).toEqual(["purchases:ПТ-0764", "sales:РТ-0001"]);
    expect(body(res)).toMatchObject({
      path: "/v1/documents",
      appliedFilters: { amount: "150000" },
      totals: { count: 2, posted: 2, drafts: 0, complete: true },
      page: { limit: 50, hasMore: false, complete: true },
      failed: [],
    });
    expect(body(res).kinds.map((k: any) => [k.resource, k.totals.count, k.shown])).toEqual(
      expect.arrayContaining([
        ["purchases", 1, 1],
        ["sales", 1, 1],
      ]),
    );
    expect(body(res).skipped).toEqual([
      { filter: "amount", resources: expect.arrayContaining(["goods-transfers"]) },
    ]);
    expect(body(res).data[1]).toMatchObject({ id: DOC.sale, counterparty: { id: BUYER }, amount: 150000 });
  });

  it("слово находится в названии номенклатуры строк и в назначении платежа", async () => {
    const { get } = setup();
    const res = await get({ text: "скамья" });
    expect(found(res)).toEqual(["goods-transfers:ПР-0001", "bank-receipts:ПП-0009", "purchases:ПТ-0764"]);
    expect(body(res).data[1].purpose).toContain("скамья");
    expect(found(await get({ text: "аренда" }))).toEqual(["sales:РТ-0002"]);
    expect(found(await get({ text: "аренда", from: "2026-12-01" }))).toEqual([]);
    expect(found(await get({ q: "скамья", kinds: "purchases,sales" }))).toEqual(["purchases:ПТ-0764"]);
  });

  it("несколько слов через «|» ищутся за один проход: запросов столько же, сколько у одного слова", async () => {
    const { f, get } = setup();
    const one = found(await get({ text: "скамья" }));
    const cost = f.gets.length;
    const two = setup();
    const both = found(await two.get({ text: "скамья | аренда|скамья" }));
    expect(new Set(both)).toEqual(new Set([...one, "sales:РТ-0002"]));
    expect(two.f.gets.length).toBeLessThanOrEqual(cost + 2);
  });

  it("номера, суммы и контрагенты — любое из нескольких значений одним поиском", async () => {
    const { get } = setup();
    expect(found(await get({ number: "0764|9" }))).toEqual(["bank-receipts:ПП-0009", "purchases:ПТ-0764"]);
    expect(found(await get({ number: "0764, 9" }))).toEqual(["bank-receipts:ПП-0009", "purchases:ПТ-0764"]);
    const sums = await get({ amount: "500|1000,00" });
    expect(found(sums)).toEqual(["bank-receipts:ПП-0009", "sales:РТ-0002"]);
    expect(body(sums).appliedFilters.amount).toEqual(["500", "1000"]);
    const parties = await get({ counterparty: `${BUYER}|990000000009`, from: "2026-12-01" });
    expect(found(parties)).toEqual(["bank-receipts:ПП-0009", "purchases:ПТ-0764", "sales:РТ-0001"]);
    expect(body(parties).appliedFilters.counterparty).toEqual({
      any: [{ id: BUYER }, { bin: "990000000009", found: false }],
    });
    const many = Array.from({ length: 21 }, (_, n) => String(n + 1)).join("|");
    expect(body(await get({ number: many }))).toMatchObject({ code: "invalid_value", field: "number" });
  });

  it("вид без находок читается один раз, пустой вид в повторном поиске не читается вовсе", async () => {
    const { f, get, transfers } = noTransfers();
    expect(transfers).toEqual([]);
    const reads = async (query: Record<string, string>) => {
      const before = f.gets.length;
      const res = await get(query);
      return { res, urls: f.gets.slice(before).map((g) => decodeURIComponent(g)) };
    };
    const of = (urls: string[], set: string) => urls.filter((g) => g.startsWith(`${set}?`)).length;
    const first = await reads({ number: "0764" });
    expect(found(first.res)).toEqual(["purchases:ПТ-0764"]);
    for (const set of [SALES, PURCHASES, RECEIPTS, TRANSFERS]) expect(of(first.urls, set)).toBe(1);
    await reads({ number: "0765" }); // здесь узнаём, что перемещений нет совсем
    const third = await reads({ number: "0001" });
    expect(found(third.res)).toEqual(["sales:РТ-0001"]);
    expect([of(third.urls, SALES), of(third.urls, TRANSFERS)]).toEqual([1, 0]);
    // Пустой вид проверен: он входит в checked, а выборка полная.
    expect(body(third.res)).toMatchObject({ checked: body(first.res).checked, page: { complete: true } });
  });

  it("первый документ пустого вида находится сразу после нашей записи и через 10 минут после чужой", async () => {
    const { f, get, transfers } = noTransfers();
    for (const number of ["1", "2", "3"]) await get({ number });
    transfers.push(header(DOC.transfer, "ПР-0777", "2026-12-23"));
    expect(found(await get({ number: "0777" }))).toEqual([]);
    forgetReads(f.conn.client, TRANSFERS);
    expect(found(await get({ number: "0777" }))).toEqual(["goods-transfers:ПР-0777"]);

    const other = noTransfers();
    for (const number of ["1", "2", "3"]) await other.get({ number });
    other.transfers.push(header(DOC.transfer, "ПР-0777", "2026-12-23"));
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    expect(found(await other.get({ number: "0777" }))).toEqual(["goods-transfers:ПР-0777"]);
    now.mockRestore();
  });

  it("строки документов приходят в самом поиске — одним запросом на вид, у отобранных документов", async () => {
    const { f, get } = setup();
    const res = await get({ from: "2026-12-01", expand: "tables", limit: "3" });
    expect(found(res)).toEqual(["goods-transfers:ПР-0001", "bank-receipts:ПП-0009", "purchases:ПТ-0764"]);
    const [transfer, receipt, purchase] = body(res).data;
    expect(transfer.tables.Товары).toMatchObject([{ Номенклатура_Key: BENCH }]);
    expect(purchase.tables.Товары).toHaveLength(1);
    expect(receipt.tables).toEqual({});
    const read = f.gets.map((g) => decodeURIComponent(g));
    // Реализация в ответ не поместилась — её строки не читаются.
    expect(read.filter((g) => g.startsWith(SALES) && g.includes("Услуги"))).toEqual([]);
    const named = body(await get({ from: "2026-12-01", expand: "Товары" }));
    expect(named).toMatchObject({ page: { complete: true }, failed: [] });
    expect(named.data[0].tables.Товары).toHaveLength(1);
  });

  it("не поместились в размер ответа — отрезаны документы с конца, а не строки", async () => {
    const { f, get } = setup();
    f.conn.behavior.maxResponseChars = 1_200;
    const res = await get({ from: "2026-12-01", expand: "tables" });
    expect(body(res).data.length).toBeLessThan(4);
    expect(body(res)).toMatchObject({ page: { hasMore: true, complete: false } });
    expect(body(res).warnings.map((w: any) => w.code)).toContain("response_truncated");
  });

  it("сортировка по сумме и номеру; документ без суммы — последним; свои поля — в attributes", async () => {
    const { get } = setup();
    expect(found(await get({ from: "2026-01-01", sort: "-amount" }))).toEqual([
      "purchases:ПТ-0764",
      "sales:РТ-0001",
      "bank-receipts:ПП-0009",
      "sales:РТ-0002",
      "goods-transfers:ПР-0001",
    ]);
    expect(found(await get({ from: "2026-12-01", sort: "number" }))[0]).toBe("bank-receipts:ПП-0009");
    const res = await get({ amount: "150000", fields: "Организация_Key", totals: "false" });
    expect(body(res).data[0]).toMatchObject({ organization: { id: ORG } });
    expect(body(res).totals).toBeUndefined();
  });

  it("не поместилось в limit — hasMore, полнота не заявлена", async () => {
    const { get } = setup();
    const res = await get({ from: "2026-12-01", limit: "2" });
    expect(found(res)).toEqual(["goods-transfers:ПР-0001", "bank-receipts:ПП-0009"]);
    expect(body(res)).toMatchObject({ page: { hasMore: true, complete: false }, totals: { count: 4 } });
  });

  it("листается до конца в том же порядке: без пропусков и повторов, итоги — всего отбора", async () => {
    const { get } = setup();
    for (const shape of [{}, { sort: "-amount" }, { sort: "number" }, { sort: "amount", expand: "tables" }]) {
      const query = { from: "2026-01-01", ...shape } as Record<string, string>;
      const whole = await get(query);
      expect(body(whole)).toMatchObject({ page: { hasMore: false, complete: true }, totals: { count: 5 } });
      const seen: string[] = [];
      let res = await get({ ...query, limit: "2" });
      for (let n = 0; n < 9; n++) {
        seen.push(...found(res));
        expect(body(res).totals).toEqual(body(whole).totals);
        const { hasMore, complete, nextCursor } = body(res).page;
        expect(complete).toBe(!hasMore);
        if (!hasMore) break;
        // Агент повторяет запрос с cursor, скрипт добавляет totals=false, а кто-то передаёт один cursor.
        res = await get(n % 2 ? { cursor: nextCursor, limit: "2" } : { ...query, cursor: nextCursor });
      }
      expect(seen, JSON.stringify(shape)).toEqual(found(whole));
    }
  });

  it("следующая страница читает только виды, где документы ещё остались", async () => {
    const { f, get } = setup();
    const first = await get({ from: "2026-01-01", limit: "3" });
    expect(found(first)).toEqual(["goods-transfers:ПР-0001", "bank-receipts:ПП-0009", "purchases:ПТ-0764"]);
    const before = f.gets.length;
    const second = await get({ cursor: body(first).page.nextCursor });
    expect(found(second)).toEqual(["sales:РТ-0001", "sales:РТ-0002"]);
    expect(body(second)).toMatchObject({ checked: 1, page: { hasMore: false, complete: true } });
    const read = f.gets.slice(before).map((g) => decodeURIComponent(g));
    expect(read.filter((g) => /^Document_/.test(g)).every((g) => g.startsWith(SALES))).toBe(true);
    const other = await get({ from: "2026-02-01", cursor: body(first).page.nextCursor });
    expect(body(other)).toMatchObject({ code: "cursor_mismatch", status: 422 });
  });

  it("не поместилось в размер ответа со строками — остальное на следующих страницах", async () => {
    const { f, get } = setup();
    f.conn.behavior.maxResponseChars = 1_200;
    const seen: string[] = [];
    for (let query: Record<string, string> | undefined = { from: "2026-01-01", expand: "tables" }; query;) {
      const res = await get(query);
      seen.push(...found(res));
      query = body(res).page.hasMore ? { cursor: body(res).page.nextCursor } : undefined;
    }
    f.conn.behavior.maxResponseChars = 200_000;
    expect(seen).toEqual(found(await get({ from: "2026-01-01" })));
  });

  it("вид без находок, просмотренный не до конца, не выдаётся за проверенный", async () => {
    // Номер «2»: 1С отбирает и РТ-0020, точное сравнение — уже здесь, а просмотр ограничен одной строкой.
    const { f, get } = setup((store) => {
      store[SALES]!.unshift({ ...store[SALES]![0]!, Ref_Key: id(706), Number: "РТ-0020" });
    });
    f.conn.behavior.maxRows = 1;
    const first = await get({ number: "2", kinds: "sales" });
    expect(body(first)).toMatchObject({ data: [], page: { hasMore: true, complete: false } });
    const second = await get({ cursor: body(first).page.nextCursor });
    expect(found(second)).toEqual(["sales:РТ-0002"]);
  });

  it("вид не прочитался — он назван, а список неполный", async () => {
    const { f, get } = setup();
    const read = f.conn.client.getCollection.bind(f.conn.client);
    f.conn.client.getCollection = (async (path: string, ...rest: unknown[]) => {
      if (decodeURIComponent(path).startsWith(`${RECEIPTS}?`)) throw new Error("обрыв связи");
      return (read as any)(path, ...rest);
    }) as never;
    const res = await get({ from: "2026-12-01" });
    expect(body(res).failed.map((x: any) => x.resource)).toEqual(["bank-receipts"]);
    expect(body(res).page.complete).toBe(false);
    expect(found(res)).toHaveLength(3);
    // Полным такой поиск не становится и на последней странице.
    const first = await get({ from: "2026-12-01", limit: "2" });
    const last = body(await get({ cursor: body(first).page.nextCursor }));
    expect(last).toMatchObject({ page: { hasMore: false, complete: false } });
    expect(last.failed.map((x: any) => x.resource)).toEqual(["bank-receipts"]);
  });

  it("ошибка в самом запросе — один отказ, а не список видов", async () => {
    const { get } = setup();
    for (const [query, code, field] of [
      [{ posted: "true" }, "missing_fields", "text"],
      [{ amount: "150000", cursor: "x" }, "invalid_value", "cursor"],
      [{ cursor: "c1.e30" }, "invalid_value", "cursor"],
      [{ amount: "150000", offset: "5" }, "unknown_filter", "offset"],
      [{ amount: "150000", чепуха: "1" }, "unknown_filter", "чепуха"],
      [{ amount: "150000", sort: "цвет" }, "unknown_sort", "sort"],
      [{ expand: "tables", sort: "-date" }, "missing_fields", "text"],
      [{ amount: "150000", limit: "0" }, "invalid_value", "limit"],
      [{ amount: "150000", kinds: "items" }, "invalid_value", "kinds"],
      [{ text: "ск" }, "invalid_value", "text"],
      [{ text: "скамья|ск" }, "invalid_value", "text"],
      [{ text: "|" }, "invalid_value", "text"],
      [{ text: Array.from({ length: 11 }, (_, n) => `слово${n}`).join("|") }, "invalid_value", "text"],
    ] as const)
      expect(body(await get(query as Record<string, string>)), JSON.stringify(query)).toMatchObject({
        code,
        field,
        status: 422,
      });
  });
});

describe("отбор text в списке одного вида", () => {
  it("слово вместо номера в q — поиск по слову, номер с цифрой — по номеру", async () => {
    const { get } = setup();
    const word = await get({ q: "Скамья" }, "/v1/documents/purchases");
    expect(body(word)).toMatchObject({ appliedFilters: { text: "Скамья" }, totals: { count: 1 } });
    const number = await get({ q: "0764" }, "/v1/documents/purchases");
    expect(body(number)).toMatchObject({ appliedFilters: { numberContains: "0764" }, totals: { count: 1 } });
  });

  it("слишком общее слово — отказ, а не часть документов", async () => {
    const { get } = setup((store) => {
      store[`${PURCHASES}_Товары`] = Array.from({ length: ROW_FILTER_SCAN_ROWS + 1 }, (_, n) => ({
        Ref_Key: DOC.purchase,
        LineNumber: String(n + 1),
        Номенклатура_Key: BENCH,
      }));
    });
    expect(body(await get({ text: "скамья" }, "/v1/documents/purchases"))).toMatchObject({
      code: "invalid_value",
      field: "text",
    });
  });
});
