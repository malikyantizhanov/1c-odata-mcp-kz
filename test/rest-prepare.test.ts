import { expect, it, describe, vi } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { connectionToolCaller, toolWriteCaller } from "../src/rest/tool-caller.js";
import { fake1C, baseStore, BUYER, BIN, ORG, KZT, SERVICE_NAME, id } from "./support/fake-1c.js";
import { problemDetails } from "../src/core/problem-details.js";
import { ProblemError } from "../src/errors.js";
import { inReadOnlyCall } from "../src/odata/read-only-scope.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";

const payment = "Document_ПлатежноеПоручениеИсходящее";
function fixture({ warehouses = false, invoice = false } = {}) {
  const store = baseStore();
  if (invoice) {
    store.Document_СчетНаОплатуПокупателю = [
      {
        Ref_Key: id(901),
        СуммаДокумента: 140,
        Комментарий: "Заявка 39",
        Number: "125",
        Date: "2026-10-10T00:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        Услуги: [1, 2].map((n) => ({ LineNumber: n, Содержание: "Аренда", Сумма: 70, СкрытоеПоле: "omit" })),
      },
    ];
  }
  if (warehouses)
    store.Catalog_Склады = [
      { Ref_Key: id(70), Description: "Основной", IsFolder: false, DeletionMark: false },
    ];
  store[payment] = [
    {
      Ref_Key: id(80),
      Number: "16",
      Date: "2026-10-10T00:00:00",
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      СуммаДокумента: 150,
      ВидОперации: "ПеречислениеНалога",
      Posted: true,
      DeletionMark: false,
    },
  ];
  store[payment]!.push({ ...store[payment]![0]!, Ref_Key: id(81), DeletionMark: true });
  const set = "Document_СчетНаОплатуПокупателю";
  const f = fake1C({
    store,
    printOnCreate: false,
    ...(invoice
      ? {
          entities: {
            [set]: {
              properties: Object.keys(store[set]![0]!).map((name) =>
                name === "Услуги"
                  ? { name, type: "Collection(StandardODATA." + set + "_Услуги_RowType)" }
                  : { name },
              ),
            },
          },
        }
      : {}),
  });
  const ctx = {
    channel: "http" as const,
    conn: f.conn,
    callTool: connectionToolCaller(f.conn),
    callWriteTool: toolWriteCaller(f.conn),
    operations: new MemoryOperationStore(),
  };
  const prepare = async (body: unknown) => {
    const res = await dispatch(ctx, { method: "POST", path: "/v1/prepare", body });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(f.posts).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
    return res.body as {
      ready: boolean;
      known: Record<string, string>;
      candidates: Record<string, unknown[]>;
      questions: unknown[];
      fields: unknown[];
      writeWith: {
        args: Record<string, unknown>;
        rest: { method: string; path: string; body: Record<string, unknown> };
      };
    };
  };
  return { f, ctx, prepare };
}
describe("Подготовка REST", () => {
  it.each(["Казахстанский тенге", "тенге", "KZT", "398"])("валюта счёта поставщика: %s", async (currency) => {
    const { prepare } = fixture();
    const p = await prepare({ target: "supplier-invoice", draft: { currency } });
    expect(p.candidates.currency).toEqual([expect.objectContaining({ guid: KZT })]);
    expect(Object.values(p.candidates).every((hits) => hits.length > 0)).toBe(true);
    expect(p.questions).not.toContainEqual(expect.objectContaining({ field: "currency" }));
  });
  it("проверяет похожие счета того же покупателя до уточнения договора", async () => {
    const { prepare } = fixture({ invoice: true });
    const draft = { buyer: BIN, lines: [{ name: SERVICE_NAME, quantity: 2, price: 70 }] };
    const input = { target: "quick-invoice", date: "2026-10-10", draft };
    const p = await prepare(input);
    expect(p, JSON.stringify(p)).toMatchObject({
      possibleDuplicates: [{ number: "125", amount: 140, posted: false, comment: "Заявка 39" }],
    });
    expect(await prepare({ ...input, date: "2026-10-11" })).not.toHaveProperty("possibleDuplicates");
    expect(
      await prepare({ ...input, draft: { ...draft, lines: [{ name: SERVICE_NAME, price: 1 }] } }),
    ).not.toHaveProperty("possibleDuplicates");
  });
  it("не предлагает похожий счёт при противоречивой или неизвестной пометке удаления", async () => {
    const { f, prepare } = fixture({ invoice: true });
    const set = "Document_СчетНаОплатуПокупателю";
    const source = f.store[set]![0]!;
    const real = f.conn.client.getCollection.bind(f.conn.client);
    const reads = vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path, ...args) => {
      if (!path.startsWith(set)) return real(path, ...args);
      return {
        value: [
          source,
          { ...source, DeletionMark: true },
          { ...source, Ref_Key: id(902), DeletionMark: undefined },
        ],
      };
    });
    const result = await prepare({
      target: "quick-invoice",
      date: "2026-10-10",
      draft: { buyer: BIN, lines: [{ name: SERVICE_NAME, quantity: 2, price: 70 }] },
    });
    expect(result).not.toHaveProperty("possibleDuplicates");
    const query = reads.mock.calls.find(([path]) => path.startsWith(set))?.[0] ?? "";
    const params = new URLSearchParams(query.split("?")[1]);
    expect(params.get("$filter")).toContain("DeletionMark eq false");
    expect(params.get("$top")).toBeTruthy();
  });
  it("частичные изменения не заменяют таблицу, текущие строки ограничены", async () => {
    const { prepare } = fixture({ invoice: true });
    const result = await prepare({
      target: "customer-invoices",
      action: "patch",
      id: id(901),
      limit: 1,
      draft: { line_updates: [{ line: 1, text: "Аренда" }] },
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      ready: false,
      currentLines: { Услуги: { partial: true, count: 2, rows: [{ Содержание: "Аренда" }] } },
    });
    expect(result.writeWith).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("omit");
  });
  it("подготовка сразу отдаёт путь поиска и фильтры до объёмного описания полей", async () => {
    const { prepare } = fixture();
    const p = await prepare({ target: "  Счёт   покупателю ", draft: { buyer: BIN } });
    expect(p).toMatchObject({
      lookup: { path: "/v1/documents/customer-invoices", filters: expect.arrayContaining(["number"]) },
    });
    expect(Object.keys(p).indexOf("questions")).toBeLessThan(Object.keys(p).indexOf("fields"));
  });
  it("счёт по БИН, подбор позиций и предпросмотр", async () => {
    const { prepare, ctx, f } = fixture();
    const original = f.conn.available.bind(f.conn);
    f.conn.available = async () => {
      expect(inReadOnlyCall()).toBeTruthy();
      return original();
    };
    const p = await prepare({
      documentType: "invoice",
      draft: { buyer: BIN, lines: [{ name: SERVICE_NAME, price: 50 }] },
    });
    f.conn.available = original;
    expect(p.ready, JSON.stringify(p)).toBe(true);
    expect(p.known[BUYER]).toContain(BIN);
    expect(p.writeWith.rest.path).toBe("/v1/workflows/quick-invoice");
    expect((await dispatch(ctx, p.writeWith.rest)).status).toBe(202);
  });
  it("реквизиты по метаданным, явно выбранный образец без пометки удаления", async () => {
    const { prepare, ctx } = fixture();
    const p = await prepare({
      target: payment,
      draft: { buyer: BIN, amount: 150, ВидОперации: "ПеречислениеНалога", sampleRef: id(80) },
    });
    expect(p.ready, JSON.stringify(p)).toBe(true);
    expect(p.writeWith.args.sampleRef).toBe(id(80));
    expect(p.known[BUYER]).toContain(BIN);
    expect(p.candidates.sample).toHaveLength(1);
    expect((await dispatch(ctx, p.writeWith.rest)).status).toBe(202);
  });
  it("вид документа — в единственном числе и привычным словом, а при опечатке с похожими названиями", async () => {
    const { prepare } = fixture();
    for (const target of ["purchase", "goods-receipt", "supplier_receipt", "Поступление товаров и услуг"])
      expect((await prepare({ target, draft: { counterparty: BIN } })).target.resource).toBe("purchases");
    await expect(prepare({ target: "purchasez", draft: {} })).rejects.toThrow(
      /«purchasez» не найден.*purchases/,
    );
  });
  it("справочник, алиасы и шлюз", async () => {
    const { prepare, ctx, f } = fixture();
    const p = await prepare({
      target: "counterparties",
      draft: { Наименование: "ТОО Пример", БИН: "230340123456" },
    });
    expect(p.writeWith.rest.body).toMatchObject({ name: "ТОО Пример", inn: "230340123456" });
    const response = await dispatch(ctx, p.writeWith.rest);
    expect(response.status, JSON.stringify(response.body)).toBe(202);
    const result = await f.call("onec.prepare", { target: "payroll" });
    expect(result.structuredContent).toMatchObject({
      status: 200,
      body: { ready: false, nextStep: "ask_user" },
    });
  });
  it("возвращает каноническое имя сценария комплектации", async () => {
    const { prepare } = fixture();
    expect(await prepare({ target: "kitting" })).toMatchObject({
      target: { resource: "kitting", workflow: "create-kitting", path: "/v1/documents/kitting" },
    });
  });
  it("не предлагает создание элемента общего справочника через шлюз чтения", async () => {
    const { prepare } = fixture({ warehouses: true });
    const result = await prepare({ target: "warehouses", draft: { name: "Запасной" } });
    expect(result).toMatchObject({
      ready: false,
      nextStep: "ask_user",
      notes: expect.arrayContaining([
        "Создание элементов этого справочника через чат не поддерживается — выберите существующий вариант из списка или создайте его в 1С.",
      ]),
    });
    expect(result.writeWith).toBeUndefined();
  });
  it.each([
    { isFolder: true, name: "Север" },
    { ЭтоГруппа: true, Наименование: "Север" },
  ])("подготавливает папку общего справочника %j", async (draft) => {
    const { prepare, ctx, f } = fixture({ warehouses: true });
    const result = await prepare({ target: "warehouses", draft });
    expect(result).toMatchObject({ ready: true, nextStep: "write_preview" });
    expect(result.writeWith).toEqual({
      tool: "write.entity.create_folder",
      args: { entitySet: "Catalog_Склады", name: "Север" },
      rest: {
        method: "POST",
        path: "/v1/catalogs/warehouses/actions/create-folder",
        body: { name: "Север" },
      },
    });
    const preview = await dispatch(ctx, result.writeWith.rest);
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(f.posts).toHaveLength(0);
  });
  it("для папки номенклатуры запрашивает название без создания товара", async () => {
    const { prepare } = fixture();
    const result = await prepare({ target: "items", draft: { isFolder: true } });
    expect(result).toMatchObject({ ready: false, questions: [{ field: "name", label: "Название папки" }] });
    expect(result.writeWith).toBeUndefined();
  });
  it("налоги за период", async () => {
    const { ctx } = fixture();
    const res = await dispatch(ctx, {
      method: "GET",
      path: "/v1/reports/taxes-paid",
      query: { from: "2026-10-01", to: "2026-10-31", organization: ORG },
    });
    expect(res.body).toMatchObject({
      source: { tool: "read.analytics.get_taxes_paid" },
      data: { total: 150 },
    });
  });
  it.each([
    ["catalogs/items/actions/create-folder", "write.entity.create_folder", { name: "Материалы" }],
    ["catalogs/items/" + id(88) + "/actions/move", "write.entity.move_to_folder", { folder: id(90) }],
    [
      "e-docs/e-invoices/" + id(88) + "/actions/link-invoice",
      "write.esf.link_invoice",
      { invoiceRef: id(90) },
    ],
    ["e-docs/service-acts/" + id(88) + "/actions/set-basis", "write.avr.set_basis", { basisRef: id(90) }],
    [
      "e-docs/snt/" + id(88) + "/actions/link-import-receipt",
      "write.snt.link_import_receipt",
      { basisRef: id(90) },
    ],
    ["e-docs/snt/actions/create-import", "write.snt.create_import_draft", { basisRef: id(90) }],
    ...["kitting", "create-kitting"].map(
      (name) =>
        [
          `workflows/${name}`,
          "write.warehouse.create_kitting",
          {
            warehouseRef: id(70),
            nomenclatureRef: id(74),
            quantity: 1,
            components: [{ nomenclatureRef: id(75), quantity: 2 }],
          },
        ] as const,
    ),
    ["workflows/esf-draft", "write.esf.create_draft", { основание: id(90), лишнее: 1 }],
    ["workflows/payroll-statement", "write.payroll.create_payroll_statement", { месяц: "2026-10" }],
  ] as const)("%s → %s", async (path, tool, body) => {
    const { ctx } = fixture();
    const calls: string[] = [];
    const res = await dispatch(
      {
        ...ctx,
        callWriteTool: async (name, args) => {
          calls.push(name);
          expect(args.confirm).toBeUndefined();
          return { content: [], structuredContent: { operationId: id(100), dryRun: true } };
        },
      },
      { method: "POST", path: "/v1/" + path, body },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(calls).toEqual([tool]);
  });
  it.each([
    "[bad_request] Поле объекта не обнаружено (ДоговорКонтрагента_Key)",
    "Cannot convert value to Edm.Guid",
    "[server] Период закрыт",
    "StandardODATA.Document_Заказ Ref_Key DataVersion Catalog_Организации",
  ])("читаемая ошибка %s", (what) => {
    const p = problemDetails(new ProblemError({ code: "onec_rejected", what, status: 422 }));
    expect(p.userMessage).toMatch(/[а-я]/i);
    expect(p.userMessage).not.toMatch(/[a-z_]/i);
  });
});

it.each([
  "invoice",
  "quick-invoice",
  "customer-invoices",
  "sales",
  "services_sale",
  "goods_sale",
  "quick-sale",
  "services_receipt",
  "purchases",
  "supplier-invoice",
  "payment-orders-outgoing",
  "bank-payments",
  "bank-receipts",
  "cash-payments",
  "cash-receipts",
  "payroll",
  "payout-statements",
  "pension-transfers",
  "social-transfers",
  "single-payment-transfers",
  "vacation-accrual",
  "reconciliation",
  "manual-entries",
  "powers-of-attorney",
  "kitting",
  "kitting-edvs",
  "e-invoices",
  "service-acts",
  "snt",
  "vat-offset-notices",
  "counterparties",
  "contracts",
  "items",
  "bank-accounts",
  "счёт на оплату",
  "платёжное поручение",
  "ПКО",
  "РКО",
  "акт выполненных работ",
  "поступление товаров",
])("пустой черновик %s запрашивает реквизиты", async (target) => {
  const { prepare } = fixture();
  const p = await prepare({ target });
  expect(p.ready, JSON.stringify(p)).toBe(false);
  expect(p.questions.length).toBeGreaterThan(0);
});
it("находит документ по номеру, передаёт ссылку в действие", async () => {
  const p = await fixture().prepare({ target: "payment-orders-outgoing", action: "copy", id: "16" });
  expect(p.writeWith?.rest.path, JSON.stringify(p)).toBe(
    "/v1/documents/payment-orders-outgoing/" + id(80) + "/actions/copy",
  );
});
it("готовит товарную реализацию без подмены услуги", async () => {
  const { prepare, f } = fixture();
  f.store.Catalog_Номенклатура!.push({
    Ref_Key: id(321),
    Description: "Стол",
    Услуга: false,
    DeletionMark: false,
    IsFolder: false,
  });
  const p = await prepare({
    target: "goods_sale",
    draft: { buyer: BIN, goods: [{ name: "Стол", quantity: 2, price: 10 }] },
  });
  expect(p.writeWith?.args.lines, JSON.stringify(p)).toMatchObject([
    { ref: id(321), kind: "goods", quantity: 2, price: 10 },
  ]);
});

it("опубликованный дополнительный справочник и обязательная ссылка из метаданных", async () => {
  const custom = "Catalog_МоиОбъекты";
  const store = baseStore();
  store[custom] = [];
  store.Catalog_Склады = [
    { Ref_Key: id(55), Description: "Склад № 1", DeletionMark: false },
    { Ref_Key: id(56), Description: "Склад № 2", DeletionMark: true },
  ];
  const f = fake1C({
    store,
    entities: {
      [custom]: {
        properties: [
          { name: "Описание", type: "Edm.String" },
          { name: "МестоХранения_Key", type: "Edm.Guid", nullable: false },
        ],
        navigations: [{ name: "МестоХранения", collection: false, toType: "Catalog_Склады" }],
      },
    },
  });
  const res = await dispatch(
    { conn: f.conn, channel: "http" },
    { method: "POST", path: "/v1/prepare", body: { target: custom } },
  );
  expect(res.body).toMatchObject({
    ready: false,
    known: { [id(55)]: "Склад № 1" },
    questions: expect.arrayContaining([
      expect.objectContaining({ field: "МестоХранения", options: [{ id: id(55), label: "Склад № 1" }] }),
    ]),
  });
});
it("отдельно подтверждает правку контрагента, сохраняет ссылку из пути", async () => {
  const { ctx, f } = fixture();
  const preview = await dispatch(ctx, {
    method: "PATCH",
    path: "/v1/catalogs/counterparties/" + BUYER,
    body: { ref: id(999), name: "ТОО Контур" },
  });
  expect(preview.status, JSON.stringify(preview.body)).toBe(202);
  expect(f.patches).toHaveLength(0);
  const done = await dispatch(
    { ...ctx, confirm: { configured: true, authorized: true } },
    {
      method: "POST",
      path: "/v1/operations/" + (preview.body as { operationId: string }).operationId + "/confirm",
    },
  );
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  expect(f.store.Catalog_Контрагенты![0]!.Description).toBe("ТОО Контур");
});

it("изменившийся предпросмотр без журнала MCP блокирует подтверждение", async () => {
  const { ctx } = fixture();
  let writes = 0,
    version = 0;
  const callWriteTool = async (_name: string, args: Record<string, unknown>) => {
    if (args.confirm) writes++;
    return { content: [], structuredContent: { dryRun: true, fields: { name: "Новое" }, before: ++version } };
  };
  const preview = await dispatch(
    { ...ctx, callWriteTool },
    { method: "PATCH", path: "/v1/catalogs/items/" + id(11), body: { name: "Новое" } },
  );
  const done = await dispatch(
    { ...ctx, callWriteTool, confirm: { configured: true, authorized: true } },
    {
      method: "POST",
      path: "/v1/operations/" + (preview.body as { operationId: string }).operationId + "/confirm",
    },
  );
  expect(done.status).toBe(412);
  expect(writes).toBe(0);
});

it("по метаданным подбирает номенклатуру и единицу в табличной части поступления", async () => {
  const set = "Document_ПоступлениеТоваровУслуг",
    part = set + "_Товары",
    store = baseStore();
  store[set] = [];
  store.Catalog_Номенклатура!.push({
    Ref_Key: id(315),
    Description: "Стол",
    Услуга: false,
    IsFolder: false,
    DeletionMark: false,
  });
  const f = fake1C({
    store,
    entities: {
      [set]: {
        properties: [
          { name: "Date", type: "Edm.DateTime" },
          { name: "Организация_Key", type: "Edm.Guid" },
          { name: "Товары", type: "Collection(StandardODATA." + part + "_RowType)" },
        ],
      },
      [part]: {
        properties: [
          { name: "Номенклатура_Key", type: "Edm.Guid" },
          { name: "ЕдиницаИзмерения_Key", type: "Edm.Guid" },
          { name: "Количество", type: "Edm.Decimal" },
          { name: "Цена", type: "Edm.Decimal" },
          { name: "Сумма", type: "Edm.Decimal" },
        ],
        navigations: [],
      },
    },
  });
  const ctx = { channel: "http" as const, conn: f.conn };
  const p = await dispatch(ctx, {
    method: "POST",
    path: "/v1/prepare",
    body: {
      target: "/v1/documents/purchases",
      draft: { goods: [{ item: "Стол", unit: "шт", quantity: 2, price: 25 }] },
    },
  });
  expect(p.body, JSON.stringify(p.body)).toMatchObject({
    ready: true,
    writeWith: {
      rest: {
        body: {
          tables: {
            Товары: [{ Номенклатура_Key: id(315), ЕдиницаИзмерения_Key: expect.any(String), Сумма: 50 }],
          },
        },
      },
    },
  });
});
