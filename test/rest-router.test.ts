/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, SERVICE } from "./support/fake-1c.js";

/**
 * REST /v1 этапа 3 (только чтение) на подставной 1С: индекс, группы (published/planned), схема, resolve, конверт
 * списка (totals первыми, page, appliedFilters, warnings, имена ссылок), 422 на неизвестный фильтр, 404/405/424/501,
 * X-Organization, подресурсы, отчёты (параметры → аргументы инструмента), дебиторка 1210/3510 без автозачёта,
 * подтверждение записи — только токеном бэкенда, никогда через шлюз.
 */

const SALES = "Document_РеализацияТоваровУслуг";
const DOC = { posted: id(700), draft: id(701), deleted: id(702) };
const ORG2 = id(20);
const OTHER = id(30);
const ACC = { a1210: id(900), a3510: id(901), a3310: id(902), a1610: id(903) };

function sale(ref: string, number: string, posted: boolean, deleted: boolean, amount: number) {
  return {
    Ref_Key: ref,
    Number: number,
    Date: `2026-11-${number.padStart(2, "0")}T10:00:00`,
    Posted: posted,
    DeletionMark: deleted,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    СуммаДокумента: amount,
    ВалютаДокумента_Key: KZT,
    Комментарий: "",
    Товары: [
      { LineNumber: "1", Номенклатура_Key: SERVICE, Количество: 1, Цена: amount, Сумма: amount },
      { LineNumber: "2", Номенклатура_Key: SERVICE, Количество: 2, Цена: 1, Сумма: 2 },
      { LineNumber: "3", Номенклатура_Key: SERVICE, Количество: 3, Цена: 1, Сумма: 3 },
    ],
  };
}

type Calls = Array<{ name: string; args: Record<string, unknown> }>;

function setup(
  opts: {
    extra?: Record<string, Record<string, unknown>[]>;
    twoOrgs?: boolean;
    omitDeletionMark?: boolean;
    toolResult?: (name: string, args: Record<string, unknown>) => CallToolResult;
  } = {},
) {
  const store = baseStore();
  if (opts.twoOrgs)
    store.Catalog_Организации!.push({
      Ref_Key: ORG2,
      Description: "ТОО Второе",
      ИдентификационныйНомер: "999999999999",
      DeletionMark: false,
    });
  store.Catalog_Контрагенты!.push({
    Ref_Key: OTHER,
    Description: "ТОО Покупатель-2",
    НаименованиеПолное: "ТОО Покупатель-2",
    ИдентификационныйКодЛичности: "111111111111",
    DeletionMark: false,
  });
  store[SALES] = [
    sale(DOC.posted, "1", true, false, 1000),
    sale(DOC.draft, "2", false, false, 2000),
    sale(DOC.deleted, "3", false, true, 3000),
  ];
  store.ChartOfAccounts_Типовой = [
    {
      Ref_Key: ACC.a1210,
      Code: "1210",
      Description: "Дебиторская задолженность покупателей",
      DeletionMark: false,
    },
    { Ref_Key: ACC.a3510, Code: "3510", Description: "Авансы полученные", DeletionMark: false },
    {
      Ref_Key: ACC.a3310,
      Code: "3310",
      Description: "Кредиторская задолженность поставщикам",
      DeletionMark: false,
    },
    { Ref_Key: ACC.a1610, Code: "1610", Description: "Авансы выданные", DeletionMark: false },
  ];
  Object.assign(store, opts.extra);
  store.AccountingRegister_Типовой = [];
  // Сальдо: BUYER — долг 1210 = 1000 и аванс 3510 = 300 (не зачитываются!), OTHER — долг 500 и переплата на 1210.
  store["AccountingRegister_Типовой/Balance"] = [
    {
      Account_Key: ACC.a1210,
      ExtDimension1: BUYER,
      СуммаBalanceDr: 1000,
      СуммаBalanceCr: 0,
      Организация_Key: ORG,
    },
    {
      Account_Key: ACC.a3510,
      ExtDimension1: BUYER,
      СуммаBalanceDr: 0,
      СуммаBalanceCr: 300,
      Организация_Key: ORG,
    },
    {
      Account_Key: ACC.a1210,
      ExtDimension1: OTHER,
      СуммаBalanceDr: 500,
      СуммаBalanceCr: 0,
      Организация_Key: ORG,
    },
    {
      Account_Key: ACC.a1210,
      ExtDimension1: id(31),
      СуммаBalanceDr: 0,
      СуммаBalanceCr: 70,
      Организация_Key: ORG,
    },
    {
      Account_Key: ACC.a3310,
      ExtDimension1: OTHER,
      СуммаBalanceDr: 0,
      СуммаBalanceCr: 800,
      Организация_Key: ORG,
    },
    {
      Account_Key: ACC.a1610,
      ExtDimension1: OTHER,
      СуммаBalanceDr: 200,
      СуммаBalanceCr: 0,
      Организация_Key: ORG,
    },
  ];
  const collection = (set: string, table: string) => ({
    name: table,
    type: `Collection(StandardODATA.${set}_${table}_RowType)`,
  });
  const headerOf = (row: Record<string, unknown>) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]) && !(opts.omitDeletionMark && k === "DeletionMark"))
      .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
  const f = fake1C({
    store,
    honorSelect: true,
    entities: { [SALES]: { properties: [...headerOf(store[SALES][0]!), collection(SALES, "Товары")] } },
  });
  const calls: Calls = [];
  const ctx = (extra: Partial<RestContext> = {}): RestContext => ({
    conn: f.conn,
    channel: "http",
    callWriteTool: toolWriteCaller(f.conn),
    callTool: async (name, args) => {
      calls.push({ name, args });
      return (
        opts.toolResult?.(name, args) ?? {
          content: [{ type: "text", text: "{}" }],
          structuredContent: { tool: name },
        }
      );
    },
    ...extra,
  });
  const get = (path: string, query: Record<string, unknown> = {}, extra: Partial<RestContext> = {}) =>
    dispatch(ctx(extra), { method: "GET", path, query });
  return { f, store, calls, ctx, get };
}

const body = (res: RestResponse) => res.body as Record<string, any>;

describe("REST /v1: самоописание", () => {
  it("GET /v1 — группы; /v1/{group} — ресурсы с published/not_published для этой базы", async () => {
    const { get } = setup();
    const index = body(await get("/v1"));
    expect(index.groups.map((g: { name: string }) => g.name)).toContain("documents");
    const docs = await get("/v1/documents");
    expect(docs.status).toBe(200);
    const byName = Object.fromEntries(body(docs).resources.map((r: any) => [r.name, r]));
    expect(byName.sales).toMatchObject({
      published: true,
      status: "published",
      wave: 1,
      path: "/v1/documents/sales",
    });
    // Вторая волна уровня B (PLAN2 PR 8) — как первая волна: не опубликована — not_published.
    expect(byName["processing-services-sales"]).toMatchObject({
      published: false,
      status: "not_published",
      wave: 1,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    });
    expect(index.groups.every((g: any) => g.planned === 0)).toBe(true);
    expect(byName["goods-transfers"]).toMatchObject({ published: false, status: "not_published", wave: 1 });
    expect(byName["commission-sales-reports"]).toMatchObject({ published: false, status: "not_published" });
    const regs = body(await get("/v1/registers"));
    expect(regs.groups.map((g: any) => g.path)).toEqual([
      "/v1/registers/accumulation",
      "/v1/registers/information",
    ]);
  });

  it("schema и resolve: алиасы с прода → канонический ресурс", async () => {
    const { get } = setup();
    const schema = body(await get("/v1/schema/sales"));
    expect(schema).toMatchObject({ name: "sales", entitySet: SALES });
    expect(schema.tables.map((t: any) => t.name)).toEqual(["Товары"]);
    const resolved = body(await get("/v1/resolve", { name: "СчетНаОплатуПокупателя" }));
    expect(resolved).toMatchObject({
      resource: "customer-invoices",
      path: "/v1/documents/customer-invoices",
      match: "alias",
    });
    const none = await get("/v1/resolve", { name: "Совсем не ресурс 1С" });
    expect(none.status).toBe(404);
    expect(none.headers["Content-Type"]).toContain("application/problem+json");
    expect((await get("/v1/resolve", { name: "sales", q: "x" })).status).toBe(422);
  });

  it("openapi.json отдаётся из реестра", async () => {
    const { get } = setup();
    const doc = body(await get("/v1/openapi.json"));
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.paths["/v1/documents/sales"]).toBeDefined();
  });
});

describe("REST /v1: объекты 1С вне справочника API", () => {
  const CARD = "Document_ОплатаОтПокупателяПлатежнойКартой";
  const shop = () =>
    setup({
      extra: {
        [CARD]: [
          { ...sale(id(901), "1", true, false, 700), Товары: undefined },
          { ...sale(id(902), "2", true, false, 900), Товары: undefined },
        ],
        Catalog_СтраныМира: [
          { Ref_Key: id(911), Code: "398", Description: "КАЗАХСТАН", DeletionMark: false },
        ],
      },
    });

  it("читаются по имени 1С с теми же отборами и сортировкой; записи нет", async () => {
    const { get, ctx } = shop();
    const list = await get(`/v1/documents/${CARD}`, { counterparty: BUYER, sort: "-amount", limit: "1" });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(body(list)).toMatchObject({
      data: [expect.objectContaining({ number: expect.any(String), counterparty: expect.anything() })],
      sort: "-amount,id",
      totals: { count: 2 },
      page: { hasMore: true },
    });
    const card = await get(`/v1/documents/${CARD}/${id(901)}`);
    expect(body(card)).toMatchObject({ data: { number: "1", amount: 700 } });
    // Имя без префикса — в своей группе.
    expect(body(await get("/v1/catalogs/СтраныМира", { q: "казах" })).data).toEqual([
      expect.objectContaining({ code: "398", name: "КАЗАХСТАН" }),
    ]);
    const write = await dispatch(ctx(), { method: "POST", path: `/v1/documents/${CARD}`, body: {} });
    expect(write.status).toBeGreaterThanOrEqual(404);
    expect(write.status).toBeLessThan(500);
  });

  it("схема и поиск по имени знают такой объект; неопубликованный — 404 с похожими", async () => {
    const { get } = shop();
    const schema = body(await get(`/v1/schema/${CARD}`));
    expect(schema).toMatchObject({ entitySet: CARD, path: `/v1/documents/${CARD}` });
    // Создать такой документ можно — общим инструментом: «только читается» агент понимал как отказ.
    expect(schema.readOnlyNote).toMatch(/create_document/);
    expect(body(await get("/v1/resolve", { name: "Страны мира" }))).toMatchObject({
      path: "/v1/catalogs/Catalog_СтраныМира",
    });
    const none = await get("/v1/documents/Document_ОплатаПокупателяПлатежнойКартой");
    expect(none.status).toBe(404);
    expect(body(none)).toMatchObject({ code: "resource_unknown" });
    expect(JSON.stringify(none.body)).toContain(CARD);
  });
});

describe("REST /v1: списки и объекты", () => {
  it("конверт списка: totals первыми (итоги по валютам по всему отбору), page, appliedFilters, имена ссылок", async () => {
    const { get } = setup();
    const res = await get("/v1/documents/sales");
    expect(res.status).toBe(200);
    expect(res.headers["X-Trace-Id"]).toBeTruthy();
    const b = body(res);
    expect(Object.keys(b)[0]).toBe("totals");
    expect(b.totals).toEqual({
      count: 2,
      posted: 1,
      drafts: 1,
      byCurrency: [{ currency: { id: KZT, name: "KZT" }, amount: 3000, count: 2 }],
      complete: true,
    });
    expect(b.page).toMatchObject({ hasMore: false, complete: true });
    expect(b.appliedFilters).toMatchObject({ posted: "any", deleted: "exclude" });
    expect(b.data[0].counterparty).toEqual({
      id: BUYER,
      name: 'ТОО "TRADESPACE"',
      type: "catalogs/counterparties",
    });
    expect(b.data[0].organization).toMatchObject({ id: ORG, name: "Aru Market ИП" });
  });

  it("итоги — по всему отбору, а не по странице; totals=false — без итогов", async () => {
    const { get } = setup();
    const page = body(await get("/v1/documents/sales", { limit: 1 }));
    expect(page.data).toHaveLength(1);
    expect(page.page).toMatchObject({ hasMore: true, complete: false });
    expect(page.totals).toMatchObject({ count: 2, byCurrency: [{ amount: 3000 }] });
    expect(body(await get("/v1/documents/sales", { totals: "false" })).totals).toBeUndefined();
  });

  it("пусто — 200 и [] с complete=true", async () => {
    const { get } = setup();
    const res = await get("/v1/catalogs/counterparties", { q: "нет такого" });
    expect(res.status).toBe(200);
    expect(body(res)).toMatchObject({ data: [], page: { complete: true, hasMore: false } });
  });

  it("неизвестный фильтр — 422 unknown_filter (problem+json с allowedValues), синоним — с предупреждением", async () => {
    const { get } = setup();
    const bad = await get("/v1/documents/sales", { vatRate: "16" });
    expect(bad.status).toBe(422);
    expect(bad.headers["Content-Type"]).toBe("application/problem+json; charset=utf-8");
    expect(body(bad)).toMatchObject({ code: "unknown_filter", field: "vatRate", status: 422 });
    expect(body(bad).allowedValues).toContain("counterparty");
    expect(body(bad).traceId).toBe(bad.headers["X-Trace-Id"]);
    const ok = body(await get("/v1/documents/sales", { counterpartyRef: BUYER, postedOnly: "true" }));
    expect(ok.data.map((d: any) => d.id)).toEqual([DOC.posted]);
    expect(ok.warnings.map((w: any) => [w.code, w.level])).toEqual([
      ["autocorrected", "info"],
      ["autocorrected", "info"],
    ]);
  });

  it("алиас и узнанный раздел из другой группы читаются с предупреждением; запись по такому пути — 404", async () => {
    const { get, ctx } = setup();
    const res = await get("/v1/documents/Document_РеализацияТоваровИУслуг");
    expect(res.status).toBe(200);
    expect(body(res).warnings[0]).toMatchObject({ code: "autocorrected", level: "info", to: "sales" });
    // Бой 24.12.2026: каждый такой 404 с готовым ответом внутри стоил агенту лишнего круга.
    for (const path of ["/v1/catalogs/sales", "/v1/sales"]) {
      const moved = await get(path);
      expect(moved.status).toBe(200);
      expect(body(moved).data.map((d: any) => d.id)).toContain(DOC.posted);
      expect(body(moved).warnings[0]).toMatchObject({ code: "autocorrected", level: "info", to: "sales" });
      expect(body(moved).warnings[0].detail).toContain("/v1/documents/sales");
    }
    const one = await get(`/v1/sales/${DOC.draft}`);
    expect(body(one).data).toMatchObject({ id: DOC.draft });
    for (const path of ["/v1/catalogs/sales", "/v1/sales"]) {
      const written = await dispatch(ctx(), { method: "POST", path, query: {}, body: {} });
      expect(written.status).toBe(404);
      expect(body(written)).toMatchObject({ code: "resource_unknown", suggestion: "/v1/documents/sales" });
    }
  });

  it("одноимённый отчёт вместо документов не подставляется; отчёт из чужой группы — по-прежнему 404", async () => {
    const { get, calls } = setup({
      extra: { Document_НачислениеЗарплатыРаботникамОрганизаций: [sale(id(810), "8", true, false, 5)] },
    });
    const accruals = await get("/v1/documents/payroll-accruals");
    expect(accruals.status).toBe(200);
    expect(body(accruals).data.map((d: any) => d.id)).toEqual([id(810)]);
    expect(body(accruals).warnings[0]).toMatchObject({ code: "autocorrected", to: "accruals" });
    const report = await get("/v1/documents/trial-balance");
    expect(report.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it("параметры, которые ничего не меняют, чтению не мешают; остальные — 422", async () => {
    const { get } = setup();
    const card = await get(`/v1/documents/sales/${DOC.draft}`, { limit: "1", organization: ORG });
    expect(card.status).toBe(200);
    expect(body(card).data).toMatchObject({ id: DOC.draft });
    const ignored = body(card).warnings.find((w: any) => w.code === "ignored_param");
    expect(ignored.level).toBeUndefined(); // чужая организация в запросе — не справка
    const one = await get(`/v1/documents/sales/${DOC.draft}`, { limit: "1" });
    expect(body(one).warnings).toContainEqual(
      expect.objectContaining({ code: "ignored_param", level: "info", param: "limit" }),
    );
    expect((await get("/v1/e-docs", { limit: "3" })).status).toBe(200);
    expect((await get("/v1/e-docs", { q: "ЭСФ" })).status).toBe(422);
    const linked = await get("/v1/documents/sales", { counterpartyId: BUYER });
    expect(body(linked).appliedFilters.counterparty).toMatchObject({ id: BUYER });
    expect((await get("/v1/documents/sales", { vatRateId: BUYER })).status).toBe(422);
  });

  it("…/{id}/tables — те же строки, что …/lines; у счёта плана счетов lines есть", async () => {
    const { get } = setup();
    const lines = body(await get(`/v1/documents/sales/${DOC.draft}/lines`));
    const tables = body(await get(`/v1/documents/sales/${DOC.draft}/tables`));
    expect(tables.data).toEqual(lines.data);
    expect((await get(`/v1/accounting/accounts/${ACC.a1210}/lines`)).status).toBe(200);
  });

  it("контрагента с таким названием нет — в отказе похожие карточки с id", async () => {
    const { get } = setup();
    const res = await get("/v1/documents/sales", { counterparty: "ТОО Покупательь-2" });
    expect(res.status).toBe(422);
    expect(body(res)).toMatchObject({ code: "ref_not_found" });
    expect(body(res).detail).toContain(OTHER);
    expect(body(res).candidates[0]).toMatchObject({ id: OTHER });
  });

  it("объект: ETag, общие поля, ссылки на табличные части; 404 по чужому GUID — где он найден", async () => {
    const { get } = setup();
    const res = await get(`/v1/documents/sales/${DOC.draft}`);
    expect(res.status).toBe(200);
    expect(res.headers.ETag).toMatch(/^W\/"/);
    expect(body(res).data).toMatchObject({ id: DOC.draft, number: "2", amount: 2000 });
    expect(body(res).data.tableLinks).toEqual({ Товары: `/v1/documents/sales/${DOC.draft}/lines/Товары` });
    const lost = await get(`/v1/documents/sales/${BUYER}`);
    expect(lost.status).toBe(404);
    expect(body(lost)).toMatchObject({
      code: "object_not_found",
      useEndpoint: `/v1/catalogs/counterparties/${BUYER}`,
    });
    expect((await get(`/v1/documents/sales/${DOC.draft}`, { foo: "1" })).status).toBe(422);
  });

  it("строки табличной части постранично с курсором", async () => {
    const { get } = setup();
    const tables = body(await get(`/v1/documents/sales/${DOC.draft}/lines`));
    expect(tables.tables).toEqual([
      { name: "Товары", path: `/v1/documents/sales/${DOC.draft}/lines/Товары` },
    ]);
    const first = body(await get(`/v1/documents/sales/${DOC.draft}/lines/Товары`, { limit: "2" }));
    expect(first.data).toHaveLength(2);
    expect(first.parentDocument).toEqual({ id: DOC.draft, deleted: false });
    expect(first.page).toMatchObject({ total: 3, hasMore: true });
    const rest = body(
      await get(`/v1/documents/sales/${DOC.draft}/lines/Товары`, {
        limit: "2",
        cursor: first.page.nextCursor,
      }),
    );
    expect(rest.data.map((r: any) => r.LineNumber)).toEqual(["3"]);
    expect(rest.page.complete).toBe(true);
    expect(rest.parentDocument).toEqual(first.parentDocument);
    expect((await get(`/v1/documents/sales/${DOC.draft}/lines/Услуги`)).status).toBe(404);
  });

  it("GET строк показывает помеченного родителя, сохраняя исходные строки", async () => {
    const { f, store, get } = setup();
    const read = vi.spyOn(f.conn.client, "getEntity");
    const res = await get(`/v1/documents/sales/${DOC.deleted}/lines/Товары`);
    expect(res.status).toBe(200);
    expect(body(res).parentDocument).toEqual({ id: DOC.deleted, deleted: true });
    expect(body(res).data).toEqual(store[SALES]![2]!.Товары);
    expect(read).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(read.mock.calls[0]![0])).toContain("$select=Ref_Key,DeletionMark,Товары");
  });

  it.each([false, true])("GET строк без поля в метаданных, лишний флаг в ответе %s", async (extra) => {
    const { f, store, get } = setup({ omitDeletionMark: true });
    if (!extra) for (const row of store[SALES]!) delete row.DeletionMark;
    const read = vi.spyOn(f.conn.client, "getEntity");
    const res = await get(`/v1/documents/sales/${DOC.draft}/lines/Товары`);
    expect(res.status).toBe(200);
    expect(body(res).parentDocument).toEqual({ id: DOC.draft, deleted: null });
    expect(body(res).data).toHaveLength(3);
    expect(read).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(read.mock.calls[0]![0])).toContain("$select=Ref_Key,Товары");
  });

  it.each([
    ["статус не вернулся", { DeletionMark: undefined }, { id: DOC.draft, deleted: null }],
    ["флаги конфликтуют", { attributes: { deleted: null } }, { id: DOC.draft, deleted: null }],
    [
      "вложенная пометка относится к шапке",
      { document: { fields: { deletionMark: true } } },
      {
        id: DOC.draft,
        deleted: true,
      },
    ],
    ["ID родителя не совпал", { Ref_Key: DOC.posted }, undefined],
    [
      "пометка строки не является пометкой родителя",
      { Товары: [{ LineNumber: "1", DeletionMark: true }] },
      {
        id: DOC.draft,
        deleted: false,
      },
    ],
  ])("GET строк: %s", async (_label, override, parentDocument) => {
    const { f, get } = setup();
    const read = f.conn.client.getEntity.bind(f.conn.client);
    vi.spyOn(f.conn.client, "getEntity").mockImplementation(async (...args) => ({
      ...(await read(...args)),
      ...override,
    }));
    const res = await get(`/v1/documents/sales/${DOC.draft}/lines/Товары`);
    expect(res.status).toBe(200);
    expect(body(res).id).toBe(DOC.draft);
    expect(body(res).parentDocument).toEqual(parentDocument);
    expect(body(res).data[0]).toHaveProperty("LineNumber", "1");
  });

  it("ответ режется по ODATA_MAX_RESPONSE_CHARS, продолжение курсором без потерь", async () => {
    const { get, f } = setup();
    (f.conn.behavior as { maxResponseChars?: number }).maxResponseChars = 1000;
    const first = body(await get("/v1/documents/sales", { deleted: "include", totals: "false" }));
    expect(first.data).toHaveLength(1);
    expect(first.warnings.map((w: any) => w.code)).toContain("response_truncated");
    const seen = [first.data[0].id];
    let cursor = first.page.nextCursor;
    while (cursor) {
      const next = body(await get("/v1/documents/sales", { deleted: "include", totals: "false", cursor }));
      seen.push(...next.data.map((d: any) => d.id));
      cursor = next.page.nextCursor;
    }
    expect(seen.sort()).toEqual([DOC.posted, DOC.draft, DOC.deleted].sort());
  });

  it("X-Organization — отбор по умолчанию (appliedFilters); неизвестная — 422 со списком", async () => {
    const { get } = setup({ twoOrgs: true });
    const res = body(await get("/v1/documents/sales", {}, { organizationHeader: "999999999999" }));
    expect(res.appliedFilters.organization).toMatchObject({ id: ORG2, source: "header" });
    expect(res.data).toEqual([]);
    const bad = await get("/v1/documents/sales", {}, { organizationHeader: "ТОО Нет Такой" });
    expect(bad.status).toBe(422);
    expect(body(bad).candidates).toHaveLength(2);
  });

  it("неопубликованный объект — 424 not_published, в том числе вторая волна (PLAN2 PR 8 — не 501)", async () => {
    const { get } = setup();
    const unpublished = await get("/v1/catalogs/vat-receipt-kinds");
    expect(unpublished.status).toBe(424);
    expect(body(unpublished).code).toBe("not_published");
    expect(body(await get("/v1/documents/processing-services-sales"))).toMatchObject({
      code: "not_published",
      status: 424,
    });
  });

  it("план счетов по коду; проводки без отбора — 422", async () => {
    const { get } = setup();
    expect(body(await get("/v1/accounting/accounts/1210")).data).toMatchObject({ code: "1210" });
    const entries = await get("/v1/accounting/entries");
    expect(entries.status).toBe(422);
  });
});

describe("REST /v1: методы и границы записи", () => {
  const call = (method: string, path: string, extra: Partial<RestContext> = {}) => {
    const { ctx } = setup();
    return dispatch(ctx(extra), { method, path });
  };

  it("не-GET на отчёты, регистры, проводки — 405 с Allow; запись без тела — 400; копирование по ссылке", async () => {
    const report = await call("POST", "/v1/reports/debtors");
    expect(report.status).toBe(405);
    expect(report.headers.Allow).toBe("GET");
    const register = await call("DELETE", "/v1/registers/information/exchange-rates");
    expect(register.status).toBe(405);
    const entries = await call("PUT", "/v1/accounting/entries");
    expect(entries.status).toBe(405);
    expect(body(entries).useEndpoint).toBe("/v1/documents/manual-entries/{id}/entries");
    const create = await call("POST", "/v1/documents/sales");
    expect(create.status).toBe(400);
    expect(body(create)).toMatchObject({ code: "malformed_request" });
    const workflow = await call("POST", `/v1/documents/sales/${DOC.posted}/actions/copy`);
    expect(workflow.status, JSON.stringify(workflow.body)).toBe(202);
    const readOnly = await call("PATCH", `/v1/catalogs/vat-rates/${id(9)}`);
    expect(readOnly.status).toBe(405);
    const calc = await call("POST", `/v1/payroll/accruals/${id(800)}/actions/calculate`);
    expect(body(calc).code).toBe("external_action");
  });

  it("confirm: только токен бэкенда; без ODATA_REST_CONFIRM_TOKEN — 403; через шлюз агента — 403 всегда", async () => {
    const path = "/v1/operations/op-1/confirm";
    const gateway = await call("POST", path, {
      channel: "gateway",
      confirm: { configured: true, authorized: true },
    });
    expect(gateway.status).toBe(403);
    expect(body(gateway).code).toBe("forbidden_scope");
    const off = await call("POST", path, { confirm: { configured: false, authorized: false } });
    expect(body(off)).toMatchObject({ status: 403, code: "confirm_disabled" });
    const wrong = await call("POST", path, { confirm: { configured: true, authorized: false } });
    expect(body(wrong)).toMatchObject({ status: 403, code: "forbidden_scope" });
    const right = await call("POST", path, { confirm: { configured: true, authorized: true } });
    expect(right.status).toBe(404);
    expect(body(right).code).toBe("operation_not_found");
    expect((await call("GET", path)).status).toBe(405);
  });
});

describe("REST /v1: отчёты и подресурсы через MCP-инструменты", () => {
  it("параметры отчёта → аргументы инструмента (синонимы, enum), X-Organization по умолчанию", async () => {
    const { get, calls } = setup();
    const res = await get(
      "/v1/reports/sales-breakdown",
      { from: "2026-11-01", to: "2026-11-30", counterpartyRef: BUYER, counterpartyType: "sole-proprietor" },
      { organizationHeader: "Aru Market" },
    );
    expect(res.status).toBe(200);
    expect(calls.at(-1)).toEqual({
      name: "read.analytics.get_sales_breakdown",
      args: {
        from: "2026-11-01",
        to: "2026-11-30",
        organization: "Aru Market",
        counterpartyRef: BUYER,
        counterpartyKind: "ИП",
      },
    });
    expect(body(res)).toMatchObject({
      source: { tool: "read.analytics.get_sales_breakdown" },
      appliedFilters: { organization: { value: "Aru Market", source: "X-Organization" } },
    });
    expect(body(res).warnings[0]).toMatchObject({ code: "autocorrected", from: "counterpartyRef" });
  });

  it("неизвестный параметр отчёта — 422 до вызова 1С; обязательный — 422", async () => {
    const { get, calls } = setup();
    const bad = await get("/v1/reports/revenue", { from: "2026-11-01", to: "2026-11-30", vatRate: "16" });
    expect(body(bad)).toMatchObject({ status: 422, code: "unknown_filter" });
    const missing = await get("/v1/reports/trial-balance", { from: "2026-11-01", to: "2026-11-30" });
    expect(body(missing)).toMatchObject({ status: 422, code: "invalid_value", field: "account" });
    expect(calls).toHaveLength(0);
  });

  it("ОСВ без периода — from/to с начала года по сегодня и warning default_period; явный период не трогаем", async () => {
    const { get, calls } = setup({
      toolResult: () => ({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { rows: [], period: { from: "x", to: "y" } },
      }),
    });
    const kz = new Date(Date.now() + 5 * 3_600_000);
    const today = kz.toISOString().slice(0, 10);
    const yearStart = `${today.slice(0, 4)}-01-01`;
    const res = await get("/v1/reports/trial-balance", { account: "1210" });
    expect(res.status).toBe(200);
    expect(calls.at(-1)).toEqual({
      name: "read.accounting.get_account_turnover",
      args: { account: "1210", from: yearStart, to: today },
    });
    expect(body(res)).toMatchObject({
      appliedFilters: { account: "1210", from: yearStart, to: today },
      warnings: [expect.objectContaining({ code: "default_period" })],
    });
    calls.length = 0;
    const explicit = await get("/v1/reports/trial-balance", {
      account: "1210",
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(explicit.status).toBe(200);
    expect(calls.at(-1)?.args).toMatchObject({ from: "2026-02-01", to: "2026-02-28" });
    expect(body(explicit).warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "default_period" })]),
    );
  });

  it("ОСВ по нескольким счетам — блок по каждому одним запросом; limit выше предела — предел с предупреждением", async () => {
    const { get, calls } = setup({
      toolResult: (_name, args) => ({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { closingNet: String((args as Record<string, unknown>).account) },
      }),
    });
    const period = { from: "2026-02-01", to: "2026-02-28" };
    const res = await get("/v1/reports/trial-balance", { account: "1010, 1030,6010", ...period });
    expect(calls.map((c) => c.args.account)).toEqual(["1010", "1030", "6010"]);
    expect(body(res)).toMatchObject({
      appliedFilters: { account: ["1010", "1030", "6010"], ...period },
      data: { accounts: [{ account: "1010", closingNet: "1010" }, { account: "1030" }, { account: "6010" }] },
    });
    calls.length = 0;
    const card = await get("/v1/reports/account-card", { account: "1030", ...period, limit: "500" });
    expect(calls[0]!.args).toMatchObject({ limit: 200 });
    // Целиком ли отдан отчёт, инструмент не сказал: урезанный limit — предупреждение, а не справка.
    expect(body(card).warnings).toEqual([expect.objectContaining({ code: "limit_capped" })]);
    expect(body(card).warnings[0].level).toBeUndefined();
    for (const [truncated, level] of [
      [false, "info"],
      [true, undefined],
    ] as const) {
      const report = setup({
        toolResult: () => ({
          content: [{ type: "text", text: "ok" }],
          structuredContent: { rows: [], truncated },
        }),
      });
      const res = await report.get("/v1/reports/account-card", { account: "1030", ...period, limit: "500" });
      expect(body(res).warnings[0].level, String(truncated)).toBe(level);
    }
    const stock = await get("/v1/reports/inventory", { date: "2026-11-30" });
    expect(stock.status).toBe(200);
    expect(calls.at(-1)!.args).toMatchObject({ asOf: "2026-11-30" });
  });

  it("ОСВ без периода: «сегодня» — дата по Алматы, а не UTC (00:00–05:00 по Алматы и смена года)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const [utc, today] of [
        ["2026-12-16T19:20:00Z", "2026-12-17"],
        ["2026-12-31T20:30:00Z", "2027-01-01"],
        ["2026-12-17T10:00:00Z", "2026-12-17"],
      ] as const) {
        vi.setSystemTime(new Date(utc));
        const { get, calls } = setup({
          toolResult: () => ({
            content: [{ type: "text", text: "ok" }],
            structuredContent: { rows: [], period: { from: "x", to: "y" } },
          }),
        });
        const res = await get("/v1/reports/trial-balance", { account: "1030" });
        expect(res.status).toBe(200);
        expect(calls.at(-1)?.args).toEqual({
          account: "1030",
          from: `${today.slice(0, 4)}-01-01`,
          to: today,
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("ошибка инструмента → problem+json с тем же кодом; сбой 1С — 502, а не сырой статус 1С", async () => {
    const { get } = setup({
      toolResult: () => ({
        isError: true,
        content: [{ type: "text", text: "[server] 1С упала" }],
        structuredContent: {
          error: {
            code: "onec_error",
            what: "[server] 1С упала",
            status: 500,
            kind: "onec",
            retryable: true,
          },
        },
      }),
    });
    const res = await get("/v1/reports/cashflow", { from: "2026-11-01", to: "2026-11-30" });
    expect(res.status).toBe(502);
    expect(body(res)).toMatchObject({ code: "onec_error", retryable: true });
  });

  it("продолжение отчёта — курсором поверх nextOffset инструмента", async () => {
    const { get, calls } = setup({
      toolResult: (_n, args) => ({
        content: [{ type: "text", text: "{}" }],
        structuredContent: args.offset ? { rows: [2] } : { rows: [1], nextOffset: 100 },
      }),
    });
    const first = body(await get("/v1/reports/inventory", { limit: "100" }));
    expect(first.page).toMatchObject({ hasMore: true, complete: false });
    const second = body(await get("/v1/reports/inventory", { limit: "100", cursor: first.page.nextCursor }));
    expect(calls.at(-1)!.args).toMatchObject({ offset: 100, limit: 100 });
    expect(second.page.complete).toBe(true);
    const other = await get("/v1/reports/inventory", { asOf: "2026-01-01", cursor: first.page.nextCursor });
    expect(body(other).code).toBe("cursor_mismatch");
  });

  it("дебиторка: долг 1210 и авансы 3510 раздельно, без автозачёта; переплата на 1210 — отдельно", async () => {
    const { get, calls } = setup();
    const res = body(await get("/v1/reports/debtors"));
    expect(Object.keys(res)[0]).toBe("totals");
    expect(res.totals).toEqual({ debts: 1500, advances: 300, complete: true });
    expect(res.data.debts.rows).toEqual([
      {
        counterparty: { id: BUYER, name: 'ТОО "TRADESPACE"', type: "catalogs/counterparties" },
        amount: 1000,
      },
      { counterparty: { id: OTHER, name: "ТОО Покупатель-2", type: "catalogs/counterparties" }, amount: 500 },
    ]);
    // аванс BUYER не уменьшает его долг: оба числа как есть
    expect(res.data.advances.rows).toEqual([
      { counterparty: { id: BUYER, name: 'ТОО "TRADESPACE"', type: "catalogs/counterparties" }, amount: 300 },
    ]);
    expect(res.data.debts.oppositeBalances).toEqual([
      { counterparty: { id: id(31), type: "catalogs/counterparties" }, amount: 70 },
    ]);
    expect(res.data.note).toMatch(/автозачёта нет/);
    expect(res.source).toEqual({ native: "settlements" });
    expect(calls).toHaveLength(0);
    const noAdv = body(await get("/v1/reports/debtors", { includeAdvances: "false" }));
    expect(noAdv.totals).toEqual({ debts: 1500, complete: true });
    expect(noAdv.data.advances).toBeUndefined();
    const creditors = body(await get("/v1/reports/creditors"));
    expect(creditors.totals).toEqual({ debts: 800, advances: 200, complete: true });
  });

  it("подресурсы документа: проводки и движения — инструментами с EntitySet ресурса; печать — PDF", async () => {
    const pdf = Buffer.from("%PDF-1.4 test");
    const { get, calls } = setup({
      toolResult: (name) =>
        name.startsWith("read.document.print")
          ? {
              content: [
                { type: "text", text: "{}" },
                {
                  type: "resource",
                  resource: {
                    uri: "onec-print:///act.pdf",
                    mimeType: "application/pdf",
                    blob: pdf.toString("base64"),
                  },
                },
              ],
              structuredContent: {},
            }
          : { content: [{ type: "text", text: "{}" }], structuredContent: { postings: [] } },
    });
    const entries = await get(`/v1/documents/sales/${DOC.posted}/entries`);
    expect(entries.status).toBe(200);
    expect(calls.at(-1)).toEqual({
      name: "read.accounting.get_document_postings",
      args: { documentEntity: SALES, documentRef: DOC.posted },
    });
    await get(`/v1/documents/sales/${DOC.posted}/movements`, { registers: "НДС,ТоварыНаСкладах" });
    expect(calls.at(-1)!.args.registers).toEqual(["НДС", "ТоварыНаСкладах"]);
    const printed = await get(`/v1/documents/sales/${DOC.posted}/print/service-act`);
    expect(printed.binary).toMatchObject({ contentType: "application/pdf", fileName: "act.pdf" });
    expect(printed.binary!.data.equals(pdf)).toBe(true);
    expect(calls.at(-1)).toEqual({
      name: "read.document.print_sale",
      args: { ref: DOC.posted, form: "act" },
    });
    expect((await get(`/v1/documents/sales/${DOC.posted}/print/invoice`)).status).toBe(404);
    expect((await get(`/v1/documents/sales/${DOC.posted}/nope`)).status).toBe(404);
  });

  it("проводки по документу: вид документа — по GUID, отбор по счёту — явно", async () => {
    const { get, calls } = setup({
      toolResult: () => ({
        content: [{ type: "text", text: "{}" }],
        structuredContent: {
          postings: [
            { debit: { accountCode: "1210" }, credit: { accountCode: "6010" }, amount: 1000 },
            { debit: { accountCode: "1210" }, credit: { accountCode: "3130" }, amount: 120 },
          ],
        },
      }),
    });
    const res = body(await get("/v1/accounting/entries", { documentRef: DOC.posted, creditAccount: "6010" }));
    expect(calls.at(-1)!.args).toEqual({ documentEntity: SALES, documentRef: DOC.posted });
    expect(res.mode).toBe("document");
    expect(res.data.postings).toHaveLength(1);
    expect(res.data.filtered).toMatchObject({ count: 1, amount: 1000 });
    expect(res.warnings[0]).toMatchObject({ code: "autocorrected", from: "documentRef" });
  });
});
