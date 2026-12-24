/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { ROW_FILTER_SCAN_ROWS } from "../src/core/row-filter.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { baseStore, fake1C, id, ORG, type Row, type Store } from "./support/fake-1c.js";

/**
 * Вторая волна, чтение уровня A (PLAN2 PR 6, DECISIONS2 #7): склад, ОС/НМА, возврат поставщику, доп. расходы, цены и
 * справочники к ним читаются как первая волна — 200 или 424 not_published (публикацию коннектор не делает,
 * DECISIONS2 #8б), но не 501. Фильтры по строкам табличных частей (item, fixedAsset, intangibleAsset), подресурсы,
 * подсказки проводок из KZ_FLOW в /v1/schema. Запись уровня A — PLAN2 PR 7 (test/rest-wave2-write.test.ts).
 */

const LEVEL_A = {
  documents: [
    "goods-transfers",
    "goods-surplus",
    "inventory-counts",
    "supplier-returns",
    "additional-costs",
    "fixed-asset-acceptance",
    "fixed-asset-disposal",
    "intangible-receipts",
    "intangible-acceptance",
    "price-settings",
  ],
  catalogs: ["intangible-assets", "countries", "customs-numbers", "packages", "item-gsvs", "securities"],
};

const TRANSFERS = "Document_ПеремещениеТоваров";
const ROWS = `${TRANSFERS}_Товары`;
const NMA_ACCEPT = "Document_ПринятиеКУчетуНМА";
const OS_DISPOSAL = "Document_СписаниеОС";
const COUNTRIES = "Catalog_КлассификаторСтранМира";
const WH = { main: id(500), shop: id(501) };
const ITEM = { a: id(510), b: id(511), none: id(519) };
const NMA = id(520);

function transfer(n: number, from: string, to: string, items: string[]): Row {
  return {
    Ref_Key: id(600 + n),
    Number: `ПТ-${String(n).padStart(6, "0")}`,
    Date: `2026-11-${String((n % 28) + 1).padStart(2, "0")}T10:00:00`,
    Posted: n % 2 === 0,
    DeletionMark: false,
    Организация_Key: ORG,
    СкладОтправитель_Key: from,
    СкладПолучатель_Key: to,
    Комментарий: "",
    Товары: items.map((item, i) => ({
      LineNumber: String(i + 1),
      Номенклатура_Key: item,
      Количество: i + 1,
    })),
  };
}

const collection = (set: string, table: string) => ({
  name: table,
  type: `Collection(StandardODATA.${set}_${table}_RowType)`,
});
const headerOf = (row: Row) =>
  Object.keys(row)
    .filter((k) => !Array.isArray(row[k]))
    .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));

function setup(opts: { transfers?: Row[]; rowSet?: boolean } = {}) {
  const store: Store = baseStore();
  const transfers = opts.transfers ?? [
    transfer(1, WH.main, WH.shop, [ITEM.a, ITEM.b]),
    transfer(2, WH.main, WH.shop, [ITEM.b]),
    transfer(3, WH.shop, WH.main, [ITEM.a]),
  ];
  store[TRANSFERS] = transfers;
  // Строки части — отдельный набор 1С «<Объект>_<Часть>» (ключ — Ref_Key + LineNumber).
  if (opts.rowSet !== false)
    store[ROWS] = transfers.flatMap((d) => (d.Товары as Row[]).map((r) => ({ Ref_Key: d.Ref_Key, ...r })));
  store[NMA_ACCEPT] = [
    {
      Ref_Key: id(700),
      Number: "НМ-000001",
      Date: "2026-11-05T10:00:00",
      Posted: true,
      DeletionMark: false,
      Организация_Key: ORG,
      НематериальныйАктив_Key: NMA,
      Комментарий: "",
    },
    {
      Ref_Key: id(701),
      Number: "НМ-000002",
      Date: "2026-11-06T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      НематериальныйАктив_Key: id(521),
      Комментарий: "",
    },
  ];
  store[OS_DISPOSAL] = [
    { Ref_Key: id(710), Number: "СО-1", Date: "2026-11-07T10:00:00", Posted: false, DeletionMark: false },
  ];
  store[COUNTRIES] = [
    { Ref_Key: id(720), Code: "398", Description: "КАЗАХСТАН", КодАльфа2: "KZ", DeletionMark: false },
    { Ref_Key: id(721), Code: "643", Description: "РОССИЯ", КодАльфа2: "RU", DeletionMark: false },
  ];
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [TRANSFERS]: {
        properties: [
          ...headerOf(transfers[0] ?? transfer(0, WH.main, WH.shop, [])),
          collection(TRANSFERS, "Товары"),
        ],
      },
      // Списание ОС без табличной части «ОС» в этой базе: фильтр fixedAsset неприменим.
      [OS_DISPOSAL]: { properties: headerOf(store[OS_DISPOSAL][0]!) },
    },
  });
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const ctx: RestContext = {
    conn: f.conn,
    channel: "http",
    callTool: async (name, args) => {
      calls.push({ name, args });
      return { content: [{ type: "text", text: "{}" }], structuredContent: { tool: name, rows: [] } };
    },
  };
  const call = (method: string, path: string, query: Record<string, unknown> = {}, body?: unknown) =>
    dispatch(ctx, { method, path, query, ...(body === undefined ? {} : { body }) });
  return {
    f,
    store,
    calls,
    call,
    get: (path: string, query: Record<string, unknown> = {}) => call("GET", path, query),
  };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const ids = (res: RestResponse) => (body(res).data as Array<{ id: string }>).map((d) => d.id).sort();

describe("PLAN2 PR 6: уровень A второй волны — чтение", () => {
  it("каждый ресурс уровня A — 200 или 424 not_published с подсказкой, но не 501", async () => {
    const { get } = setup();
    const published = new Set([
      "goods-transfers",
      "intangible-acceptance",
      "fixed-asset-disposal",
      "countries",
    ]);
    for (const [group, names] of Object.entries(LEVEL_A))
      for (const name of names) {
        const res = await get(`/v1/${group}/${name}`);
        if (published.has(name)) {
          expect(res.status, name).toBe(200);
          continue;
        }
        expect(res.status, name).toBe(424);
        expect(body(res), name).toMatchObject({ code: "not_published" });
        expect(body(res).detail, name).toMatch(/Состав OData/);
        // Объект по id — тоже 424, а не 501.
        expect((await get(`/v1/${group}/${name}/${id(999)}`)).status, name).toBe(424);
      }
    const index = body(await get("/v1/documents"));
    const byName = Object.fromEntries(index.resources.map((r: any) => [r.name, r]));
    expect(byName["goods-transfers"]).toMatchObject({ wave: 1, status: "published", published: true });
    expect(byName["inventory-counts"]).toMatchObject({ wave: 1, status: "not_published", published: false });
    const publication = body(await get("/v1/system/publication"));
    expect(publication.data.notPublished.map((x: any) => x.resource)).toContain("inventory-counts");
    expect(publication.data.planned).not.toContain("/v1/documents/goods-transfers");
  });

  it("список, объект, строки, проводки и движения перемещения — как у первой волны", async () => {
    const { get, calls } = setup();
    const list = await get("/v1/documents/goods-transfers");
    expect(list.status).toBe(200);
    expect(body(list)).toMatchObject({ resource: "goods-transfers", totals: { count: 3, complete: true } });
    expect(ids(list)).toEqual([id(601), id(602), id(603)]);

    const one = await get(`/v1/documents/goods-transfers/${id(601)}`);
    expect(one.status).toBe(200);
    expect(body(one).data).toMatchObject({ id: id(601), number: "ПТ-000001" });

    const lines = await get(`/v1/documents/goods-transfers/${id(601)}/lines/Товары`);
    expect(body(lines)).toMatchObject({ table: "Товары", page: { total: 2 } });
    expect(body(lines).data.map((r: any) => r.Номенклатура_Key)).toEqual([ITEM.a, ITEM.b]);

    expect((await get(`/v1/documents/goods-transfers/${id(601)}/entries`)).status).toBe(200);
    expect((await get(`/v1/documents/goods-transfers/${id(601)}/movements`)).status).toBe(200);
    expect(calls.map((c) => [c.name, c.args.documentEntity, c.args.documentRef])).toEqual([
      ["read.accounting.get_document_postings", TRANSFERS, id(601)],
      ["read.document.get_document_movements", TRANSFERS, id(601)],
    ]);
  });

  it("склады отправителя и получателя — отбор по шапке", async () => {
    const { get } = setup();
    expect(ids(await get("/v1/documents/goods-transfers", { warehouse: WH.shop }))).toEqual([id(603)]);
    const to = await get("/v1/documents/goods-transfers", { targetWarehouse: WH.shop });
    expect(ids(to)).toEqual([id(601), id(602)]);
    expect(body(to).appliedFilters).toMatchObject({ targetWarehouse: WH.shop });
    // Синоним с прода — с предупреждением autocorrected.
    const alias = await get("/v1/documents/goods-transfers", { складполучатель: WH.main });
    expect(ids(alias)).toEqual([id(603)]);
    expect(body(alias).warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "autocorrected", to: "targetWarehouse" })]),
    );
  });

  it("item — документы, в строках «Товары» которых есть товар (набор строк части), итоги — по отбору", async () => {
    const { get, f } = setup();
    const a = await get("/v1/documents/goods-transfers", { item: ITEM.a });
    expect(ids(a)).toEqual([id(601), id(603)]);
    expect(body(a)).toMatchObject({ appliedFilters: { item: ITEM.a }, totals: { count: 2 } });
    expect(
      f.gets.some((g) => g.startsWith(`${ROWS}?`) && g.includes(`Номенклатура_Key eq guid'${ITEM.a}'`)),
    ).toBe(true);
    expect(ids(await get("/v1/documents/goods-transfers", { item: ITEM.b, warehouse: WH.main }))).toEqual([
      id(601),
      id(602),
    ]);
    // Товара нет ни в одной строке — пустой список, а не все документы.
    const none = await get("/v1/documents/goods-transfers", { item: ITEM.none });
    expect(none.status).toBe(200);
    expect(body(none).data).toEqual([]);
    // Не GUID — ищем карточку по названию; такой нет — 422 до запроса документов.
    expect(body(await get("/v1/documents/goods-transfers", { item: "Нет такого" }))).toMatchObject({
      status: 422,
      code: "ref_not_found",
      field: "item",
    });
  });

  it("item в многих документах — по ссылкам пачками, адрес не длиннее предела, постранично по порядку", async () => {
    const many = Array.from({ length: 240 }, (_, i) =>
      transfer(i + 1, WH.main, WH.shop, [i % 3 ? ITEM.a : ITEM.b]),
    );
    const { get, f } = setup({ transfers: many });
    const expected = many
      .filter((d) => (d.Товары as Row[])[0]!.Номенклатура_Key === ITEM.a)
      .map((d) => d.Ref_Key);
    expect(expected.length).toBeGreaterThan(20);
    const first = await get("/v1/documents/goods-transfers", { item: ITEM.a, limit: 15, sort: "number" });
    expect(body(first).data).toHaveLength(15);
    expect(body(first).totals).toMatchObject({ count: expected.length, complete: true });
    const next = await get("/v1/documents/goods-transfers", {
      item: ITEM.a,
      limit: 15,
      sort: "number",
      cursor: body(first).page.nextCursor,
    });
    expect(new Set([...ids(first), ...ids(next)]).size).toBe(30);
    expect([...ids(first), ...ids(next)].every((ref) => expected.includes(ref))).toBe(true);
    const numbers = [...body(first).data, ...body(next).data].map((d: { number: string }) => d.number);
    expect(numbers).toEqual([...numbers].sort((a, b) => a.localeCompare(b)));
    const reads = f.gets.filter((g) => g.startsWith(`${TRANSFERS}?`));
    // Одна страница — две пачки ссылок, без чтения всех документов подряд и без второго прохода ради итогов.
    expect(reads).toHaveLength(4);
    expect(reads.every((g) => g.includes("Ref_Key eq") && encodeURI(g).length < 8_000)).toBe(true);
  });

  it(`строк с товаром больше ${ROW_FILTER_SCAN_ROWS} — 422, а не неполный список`, async () => {
    const { get, store } = setup();
    store[ROWS] = Array.from({ length: ROW_FILTER_SCAN_ROWS + 1 }, (_, i) => ({
      Ref_Key: id(601),
      LineNumber: String(i + 1),
      Номенклатура_Key: ITEM.a,
    }));
    const res = await get("/v1/documents/goods-transfers", { item: ITEM.a });
    expect(res.status).toBe(422);
    expect(body(res)).toMatchObject({ code: "invalid_value", field: "item" });
  });

  it("реквизит в шапке — отбор по шапке; нет ни в шапке, ни в части — 422 unknown_filter", async () => {
    const { get, f } = setup();
    const nma = await get("/v1/documents/intangible-acceptance", { intangibleAsset: NMA });
    expect(ids(nma)).toEqual([id(700)]);
    expect(f.gets.some((g) => g.startsWith(`${NMA_ACCEPT}_`))).toBe(false);
    const os = await get("/v1/documents/fixed-asset-disposal", { fixedAsset: id(530) });
    expect(os.status).toBe(422);
    expect(body(os)).toMatchObject({ code: "unknown_filter", field: "fixedAsset" });
    expect(body(os).detail).toMatch(/ОС \/ ОсновныеСредства/);
  });

  it("запись расчётов 1С — 405, только чтение (запись документов — rest-wave2-write); справочник читается по id", async () => {
    const { call, get } = setup();
    // Документы бухгалтера пишутся (test/rest-wave2-write.test.ts); то, что считает 1С, — нет.
    for (const [method, path] of [
      ["POST", "/v1/documents/routine-operations"],
      ["POST", "/v1/payroll/single-payment-calculations"],
    ] as const) {
      const res = await call(method, path, {}, { comment: "ZZ-TEST" });
      expect(res.status, `${method} ${path}`).toBe(405);
      expect(body(res)).toMatchObject({ code: "method_not_allowed", allow: ["GET"] });
    }
    const countries = await get("/v1/catalogs/countries", { q: "РОС" });
    expect(body(countries).data).toMatchObject([{ id: id(721), name: "РОССИЯ" }]);
    expect(body(await get(`/v1/catalogs/countries/${id(720)}`)).data).toMatchObject({ code: "398" });
  });

  it("/v1/schema: табличная часть фильтра по строкам и подсказки проводок из KZ_FLOW", async () => {
    const { get } = setup();
    const schema = body(await get("/v1/schema/goods-transfers"));
    expect(schema).toMatchObject({ wave: 1, status: "published" });
    expect(schema.methods).toEqual(expect.arrayContaining(["GET", "POST", "PATCH", "DELETE"]));
    expect(schema.tables.map((t: any) => t.name)).toEqual(["Товары"]);
    expect(schema.filters.find((x: any) => x.name === "item")).toMatchObject({
      table: "Товары",
      onecName: "Номенклатура_Key",
      applicable: true,
    });
    expect(schema.postingHints).toMatchObject({ block: "склад", postings: expect.stringMatching(/1330/) });
    expect(schema.postingHints.note).toMatch(/1С при проведении/);
    // Не опубликован — описание по реестру; у инвентаризации проводок нет, перечисления — из KZ_FLOW.
    const counts = body(await get("/v1/schema/inventory-counts"));
    expect(counts.status).toBe("not_published");
    expect(counts.postingHints).toMatchObject({
      noPostings: true,
      enums: { ВидОперации: ["ПоСкладу", "ПоОрганизации"] },
    });
    const disposal = body(await get("/v1/schema/fixed-asset-disposal"));
    expect(disposal.filters.find((x: any) => x.name === "fixedAsset")).toMatchObject({ applicable: false });
    for (const name of LEVEL_A.documents)
      expect(typeof body(await get(`/v1/schema/${name}`)).postingHints?.postings, name).toBe("string");
    // У справочников подсказок проводок нет; у документов первой волны — тоже из KZ_FLOW.
    expect(body(await get("/v1/schema/countries")).postingHints).toBeUndefined();
    expect(body(await get("/v1/schema/sales")).postingHints?.postings).toMatch(/1210/);
  });
});
