/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { RESOURCES, resourcePath } from "../src/core/registry/index.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { baseStore, fake1C, id, ORG, type Row, type Store } from "./support/fake-1c.js";

/**
 * Вторая волна, уровень B (PLAN2 PR 8): всё читается как первая волна — 200 или 424 not_published, но не 501.
 * Классификаторы, расчёты 1С (DECISIONS #1), ЭДВС и 17 регистров — только чтение: запись — 405 с причиной
 * (`readOnlyNote`) и, где есть, `useEndpoint`. Документы бухгалтера пишутся черновиком, его карточки правятся.
 * Регистр, подчинённый регистратору, читается набором записей `<Регистр>_RecordType`.
 */

const STOCK = "AccumulationRegister_ТоварыНаСкладах";
const STOCK_RECORDS = `${STOCK}_RecordType`;
const ITEM_ACCOUNTS = "InformationRegister_СчетаУчетаНоменклатуры";
const EP = "Document_РасчетЕдиногоПлатежа";
const EDVS = "Document_ЭлектронныйДокументВС";
const DEPOSITS = "Document_ДепонированиеЗаработнойПлаты";
const ACTIVITY = "Catalog_ВидыДеятельности";
const WH = { main: id(800), shop: id(801) };
const ITEM = { a: id(810), b: id(811) };
const DOC = { a: id(820), b: id(821) };
const DOC_TYPE = "StandardODATA.Document_ПеремещениеТоваров";

/** Регистры второй волны (PLAN2 §1.4): только список записей. */
const REGISTERS = [
  "item-accounts",
  "item-gsvs-details",
  "stock",
  "stock-by-organization",
  "virtual-stock",
  "vat",
  "vat-refundable",
  "employee-settlements",
  "ipn",
  "opv",
  "opvr",
  "oppv",
  "so",
  "vosms",
  "oosms",
  "ep",
  "ep-income",
];

const record = (n: number, period: string, recorder: string, item: string, wh: string, qty: number): Row => ({
  Recorder: recorder,
  Recorder_Type: DOC_TYPE,
  Period: `${period}T10:00:00`,
  LineNumber: String(n),
  Active: true,
  RecordType: qty > 0 ? "Receipt" : "Expense",
  Номенклатура_Key: item,
  Склад_Key: wh,
  Организация_Key: ORG,
  Количество: Math.abs(qty),
});

const doc = (ref: string, number: string, extra: Row = {}): Row => ({
  Ref_Key: ref,
  Number: number,
  Date: "2026-11-10T10:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Комментарий: "",
  ...extra,
});

function setup() {
  const store: Store = baseStore();
  store[STOCK_RECORDS] = [
    record(1, "2026-11-01", DOC.a, ITEM.a, WH.main, 10),
    record(2, "2026-11-01", DOC.a, ITEM.b, WH.main, 5),
    record(1, "2026-11-15", DOC.b, ITEM.a, WH.shop, -3),
  ];
  // Независимый регистр сведений — сам объект, без _RecordType.
  store[ITEM_ACCOUNTS] = [
    { Номенклатура_Key: ITEM.a, Склад_Key: WH.main, Организация_Key: ORG, СчетУчета_Key: id(830) },
    { Номенклатура_Key: ITEM.b, Склад_Key: WH.main, Организация_Key: ORG, СчетУчета_Key: id(831) },
  ];
  store[EP] = [
    doc(id(840), "ЕП-000001", {
      ИсчисленныйЕП: [{ LineNumber: "1", ФизЛицо_Key: id(850), СуммаПлатежа: 24800 }],
      Удержания: [],
    }),
  ];
  store[`${EP}_ИсчисленныйЕП`] = [
    { Ref_Key: id(840), LineNumber: "1", ФизЛицо_Key: id(850), СуммаПлатежа: 24800 },
  ];
  store[EDVS] = [doc(id(860), "ЭДВС-1", { Posted: false })];
  store[DEPOSITS] = [doc(id(870), "ДЕП-1")];
  store[ACTIVITY] = [{ Ref_Key: id(880), Code: "01", Description: "Торговля", DeletionMark: false }];
  const header = (row: Row) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]))
      .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      // Объект регистра, подчинённого регистратору, — наборы записей (Recorder + RecordSet), записи — в _RecordType.
      [STOCK]: {
        properties: [
          { name: "Recorder" },
          { name: "Recorder_Type" },
          { name: "RecordSet", type: `Collection(StandardODATA.${STOCK}_RowType)` },
        ],
      },
      [STOCK_RECORDS]: {
        properties: Object.keys(store[STOCK_RECORDS][0]!).map((name) => ({
          name,
          ...(name === "Period"
            ? { type: "Edm.DateTime" }
            : name === "Количество"
              ? { type: "Edm.Double" }
              : {}),
        })),
      },
      [EP]: {
        properties: [
          ...header(store[EP][0]!),
          { name: "ИсчисленныйЕП", type: `Collection(StandardODATA.${EP}_ИсчисленныйЕП_RowType)` },
          { name: "Удержания", type: `Collection(StandardODATA.${EP}_Удержания_RowType)` },
        ],
      },
    },
  });
  const ctx: RestContext = {
    conn: f.conn,
    channel: "http",
    callTool: async (name) => ({
      content: [{ type: "text", text: "{}" }],
      structuredContent: { tool: name, rows: [] },
    }),
  };
  const call = (method: string, path: string, query: Record<string, unknown> = {}, body?: unknown) =>
    dispatch(ctx, { method, path, query, ...(body === undefined ? {} : { body }) });
  return {
    f,
    store,
    call,
    get: (path: string, query: Record<string, unknown> = {}) => call("GET", path, query),
  };
}

const body = (res: RestResponse) => res.body as Record<string, any>;

describe("PLAN2 PR 8: уровень B второй волны", () => {
  it("каждый ресурс уровня B — 200 или 424 not_published (не 501); planned в индексе и publication нет", async () => {
    const { get } = setup();
    const editable = [
      ...["processing-services-sales", "nonresident-vat", "tax-reporting-entries", "deferred-income"],
      ...["activity-kinds", "biological-assets", "construction-objects", "storage-places"],
      ...["other-payment-kinds", "ipn-deductions"],
    ];
    const levelB = RESOURCES.filter(
      (r) =>
        r.readOnlyNote ||
        REGISTERS.includes(r.name) ||
        editable.includes(r.name) ||
        (r.group === "payroll" && r.writeNotes?.some((n) => /API зарплату/.test(n))),
    );
    expect(levelB).toHaveLength(56); // 55 уровня B и устаревшее «Перечисление в фонды»
    const published = new Set([
      "stock",
      "item-accounts",
      "single-payment-calculations",
      "virtual-warehouse-docs",
      "salary-deposits",
      "activity-kinds",
    ]);
    for (const r of levelB) {
      const path = resourcePath(r);
      const res = await get(path);
      if (published.has(r.name)) {
        expect(res.status, r.name).toBe(200);
        continue;
      }
      expect(res.status, r.name).toBe(424);
      expect(body(res), r.name).toMatchObject({ code: "not_published" });
      expect(body(res).detail, r.name).toMatch(/Состав OData/);
      if (!REGISTERS.includes(r.name)) expect((await get(`${path}/${id(999)}`)).status, r.name).toBe(424);
    }
    const index = body(await get("/v1"));
    expect(index.groups.map((g: any) => g.planned)).toEqual(index.groups.map(() => 0));
    const payroll = Object.fromEntries(body(await get("/v1/payroll")).resources.map((r: any) => [r.name, r]));
    expect(payroll["salary-deposits"]).toMatchObject({
      wave: 1,
      status: "published",
      methods: ["GET", "POST", "PATCH", "DELETE"],
    });
    expect(payroll["writs"]).toMatchObject({ wave: 1, status: "not_published", published: false });
    const publication = body(await get("/v1/system/publication"));
    expect(publication.data.planned).toEqual([]);
    expect(publication.data.notPublished.map((x: any) => x.resource)).toContain("writs");
  });

  it("регистр накопления — записи из <Регистр>_RecordType: период, регистратор, измерения; отборы", async () => {
    const { get, f } = setup();
    const all = await get("/v1/registers/accumulation/stock");
    expect(all.status).toBe(200);
    expect(body(all)).toMatchObject({ resource: "stock", page: { complete: true } });
    expect(body(all).data).toHaveLength(3);
    expect(f.gets.every((g) => !g.startsWith(`${STOCK}?`))).toBe(true);
    expect(f.gets.some((g) => g.startsWith(`${STOCK_RECORDS}?`))).toBe(true);
    const qty = (res: RestResponse) =>
      body(res).data.map((r: any) => r.attributes?.Количество ?? r.Количество);

    const byItem = await get("/v1/registers/accumulation/stock", { item: ITEM.a });
    expect(qty(byItem)).toEqual([10, 3]);
    expect(body(byItem).appliedFilters).toMatchObject({ item: ITEM.a });
    expect(qty(await get("/v1/registers/accumulation/stock", { warehouse: WH.shop }))).toEqual([3]);
    // Измерение именем 1С (как у регистров первой волны).
    expect(qty(await get("/v1/registers/accumulation/stock", { Склад_Key: WH.main }))).toEqual([10, 5]);
    expect(qty(await get("/v1/registers/accumulation/stock", { from: "2026-11-10" }))).toEqual([3]);
    expect(qty(await get("/v1/registers/accumulation/stock", { recorder: DOC.a }))).toEqual([10, 5]);
    // Остатки и обороты не считаются: такого параметра нет — 422, а не тихий пропуск.
    expect(body(await get("/v1/registers/accumulation/stock", { mode: "balance" }))).toMatchObject({
      status: 422,
      code: "unknown_filter",
    });
  });

  it("регистр сведений без регистратора — сам объект; запись и объект по id — 405", async () => {
    const { get, call, f } = setup();
    const accounts = await get("/v1/registers/information/item-accounts", { item: ITEM.b });
    expect(body(accounts).data).toMatchObject([{ attributes: { СчетУчета_Key: id(831) } }]);
    expect(f.gets.some((g) => g.startsWith(`${ITEM_ACCOUNTS}?`))).toBe(true);
    expect(f.gets.some((g) => g.startsWith(`${ITEM_ACCOUNTS}_RecordType`))).toBe(false);
    for (const [method, path] of [
      ["GET", `/v1/registers/accumulation/stock/${id(1)}`],
      ["POST", "/v1/registers/accumulation/stock"],
      ["POST", "/v1/registers/information/item-accounts"],
    ] as const) {
      const res = await call(method, path, {}, method === "POST" ? { comment: "ZZ-TEST" } : undefined);
      expect(res.status, `${method} ${path}`).toBe(405);
      expect(body(res)).toMatchObject({ code: "method_not_allowed", allow: ["GET"] });
    }
    expect(body(await call("POST", "/v1/registers/accumulation/stock", {}, {})).detail).toMatch(
      /проведением документов/,
    );
  });

  it("расчёт 1С (ЕП): чтение объекта и строк; запись, правка строк и действие — нет; схема — расчётные части", async () => {
    const { get, call, f } = setup();
    const path = "/v1/payroll/single-payment-calculations";
    expect(body(await get(path)).data.map((d: any) => d.id)).toEqual([id(840)]);
    expect(body(await get(`${path}/${id(840)}`)).data).toMatchObject({ id: id(840), number: "ЕП-000001" });
    const lines = await get(`${path}/${id(840)}/lines/ИсчисленныйЕП`);
    expect(lines.status).toBe(200);
    expect(body(lines).data).toMatchObject([{ СуммаПлатежа: 24800 }]);

    const before = f.posts.length + f.patches.length;
    for (const [method, sub, payload] of [
      ["POST", "", { comment: "ZZ-TEST" }],
      ["PATCH", `/${id(840)}`, { comment: "ZZ-TEST" }],
      ["DELETE", `/${id(840)}`, undefined],
      ["PATCH", `/${id(840)}/lines/ИсчисленныйЕП/1`, { СуммаПлатежа: 1 }],
    ] as const) {
      const res = await call(method, `${path}${sub}`, {}, payload);
      expect(res.status, `${method} ${sub}`).toBe(405);
      expect(body(res), `${method} ${sub}`).toMatchObject({ code: "method_not_allowed", allow: ["GET"] });
      expect(body(res).detail, `${method} ${sub}`).toMatch(/Только чтение: расчёт 1С/);
    }
    const calc = await call("POST", `${path}/${id(840)}/actions/calculate`);
    expect(body(calc)).toMatchObject({ status: 404, code: "action_unknown" });
    expect(f.posts.length + f.patches.length).toBe(before);

    const schema = body(await get(`/v1/schema/single-payment-calculations`));
    expect(schema).toMatchObject({ wave: 1, status: "published", methods: ["GET"], actions: [] });
    expect(schema.readOnlyNote).toMatch(/^Только чтение: расчёт 1С/);
    expect(schema.tables).toEqual([
      expect.objectContaining({ name: "ИсчисленныйЕП", calculatedBy1c: true }),
      expect.objectContaining({ name: "Удержания", calculatedBy1c: true }),
    ]);
    expect(schema.postingHints?.block).toBe("зарплата");
  });

  it("ЭДВС читаются (Location сценария kitting-edvs), запись — 405 с useEndpoint сценария", async () => {
    const { get, call } = setup();
    const one = await get(`/v1/e-docs/virtual-warehouse-docs/${id(860)}`);
    expect(one.status).toBe(200);
    expect(body(one).data).toMatchObject({ id: id(860), number: "ЭДВС-1", posted: false });
    const create = await call("POST", "/v1/e-docs/virtual-warehouse-docs", {}, { comment: "ZZ-TEST" });
    expect(create.status).toBe(405);
    expect(body(create)).toMatchObject({ useEndpoint: "/v1/workflows/kitting-edvs", allow: ["GET"] });
    expect(body(create).detail).toMatch(/kitting-edvs/);
  });

  it("/v1/schema регистра — поля записей _RecordType; справочник уровня B читается по id", async () => {
    const { get } = setup();
    const schema = body(await get("/v1/schema/stock"));
    expect(schema).toMatchObject({ entitySet: STOCK_RECORDS, methods: ["GET"], status: "published" });
    expect(schema.attributes.map((a: any) => a.name)).toEqual(
      expect.arrayContaining(["Номенклатура_Key", "Склад_Key", "Количество", "RecordType"]),
    );
    expect(schema.tables).toEqual([]);
    expect(schema.filters.find((x: any) => x.name === "item")).toMatchObject({ applicable: true });
    const activity = body(await get(`/v1/catalogs/activity-kinds/${id(880)}`));
    expect(activity.data).toMatchObject({ id: id(880), name: "Торговля", code: "01" });
    expect(body(await get("/v1/schema/activity-kinds")).methods).toEqual(["GET", "PATCH", "DELETE"]);
    expect(body(await get("/v1/schema/excise-rates")).readOnlyNote).toMatch(/классификатор/);
  });
});
