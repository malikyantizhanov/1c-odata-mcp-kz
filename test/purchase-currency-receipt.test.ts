import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { ensurePurchaseCurrency } from "../src/tools/purchase-currency.js";
import {
  baseStore,
  BUYER,
  CONTRACT,
  fake1C,
  id,
  KZT,
  ORG,
  SERVICE,
  type Row,
  type Store,
} from "./support/fake-1c.js";

/**
 * Валюта «Поступления товаров и услуг» из договора (Казахстан, синтетика only).
 *
 * Оба пути записи на подставной 1С идут через реализацию подготовительных функций:
 * профильный write.purchase.create_services_receipt и общий POST /v1/documents/purchases
 * (prepareCreate в src/core/engine.ts). Проверяются русские имена метаданных, Code «398»,
 * валюта из проверенного договора, курс/кратность из регистра, ошибочная ссылка,
 * чужая организация, удалённый договор и отсутствие подтверждения — без реальной записи
 * в dry-run и без превращения некорректного ответа в ready.
 */

const RECEIPT = "Document_ПоступлениеТоваровУслуг";
const ROW_SET = `${RECEIPT}_Услуги`;
const USD = id(80);
const ORG2 = id(81);
const FOREIGN_CP = id(82);
const BROKEN_REF = id(999);

const docProps = (multiplicityType: string) => [
  { name: "Ref_Key" },
  { name: "Number" },
  { name: "Date", type: "Edm.DateTime" },
  { name: "Posted" },
  { name: "DeletionMark" },
  { name: "Организация_Key", type: "Edm.Guid" },
  { name: "Контрагент_Key", type: "Edm.Guid" },
  { name: "ДоговорКонтрагента_Key", type: "Edm.Guid" },
  { name: "ВидОперации" },
  { name: "ВалютаДокумента_Key", type: "Edm.Guid" },
  { name: "КурсВзаиморасчетов", type: "Edm.Double" },
  { name: "КратностьВзаиморасчетов", type: multiplicityType },
  { name: "Комментарий" },
  { name: "СуммаДокумента", type: "Edm.Double" },
  { name: "Услуги", type: `Collection(StandardODATA.${ROW_SET}_RowType)` },
];

const rowProps = [
  "Ref_Key",
  "LineNumber",
  "Номенклатура_Key",
  "Содержание",
  "Количество",
  "Цена",
  "Сумма",
].map((name) => ({ name }));

function purchaseStore(): Store {
  const store = baseStore();
  store["Catalog_Валюты"] = [
    { Ref_Key: KZT, Code: "398", Description: "Тенге", DeletionMark: false },
    {
      Ref_Key: USD,
      Code: "840",
      Description: "Доллар США",
      DeletionMark: false,
    },
  ];
  store["Catalog_ДоговорыКонтрагентов"] = [
    {
      Ref_Key: CONTRACT,
      Description: "Договор поставки № 7",
      НомерДоговора: "7",
      Owner_Key: BUYER,
      Организация_Key: ORG,
      ВидДоговора: "СПоставщиком",
      ВалютаВзаиморасчетов_Key: USD,
      IsFolder: false,
      DeletionMark: false,
    },
  ];
  store["Catalog_Организации"]!.push({
    Ref_Key: ORG2,
    Description: "Синтетика Вторая",
    ИдентификационныйНомер: "999999999999",
    DeletionMark: false,
  });
  store["InformationRegister_КурсыВалют"] = [
    { Period: "1980-01-01T00:00:00", Валюта_Key: KZT, Курс: 1, Кратность: "1" },
    { Period: "1980-01-01T00:00:00", Валюта_Key: USD, Курс: 1, Кратность: "1" },
    {
      Period: "2026-10-07T00:00:00",
      Валюта_Key: USD,
      Курс: 453.65,
      Кратность: "1",
    },
  ];
  store[RECEIPT] = [];
  return store;
}

const entities = (multiplicityType = "Edm.Int64") => ({
  [RECEIPT]: { properties: docProps(multiplicityType) },
  [ROW_SET]: { properties: rowProps },
});

const fake = (multiplicityType = "Edm.Int64", store?: Store) =>
  fake1C({
    store: store ?? purchaseStore(),
    entities: entities(multiplicityType),
  });

const header = (extra: Row = {}): Row => ({
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CONTRACT,
  Организация_Key: ORG,
  Date: "2026-10-15",
  ...extra,
});

const sliceReads = (f: ReturnType<typeof fake>): string[] => f.gets.filter((g) => g.includes("SliceLast"));

describe("ensurePurchaseCurrency на подставной 1С", () => {
  it("чужой вид документа — сквозной проход без чтения договора", async () => {
    const f = fake();
    const before = f.gets.length;
    const input = header();
    const res = await ensurePurchaseCurrency(f.conn, "Document_РеализацияТоваровУслуг", input);
    expect(res.payload).toBe(input);
    expect(res.notes).toEqual([]);
    expect(res.mismatch).toBeUndefined();
    expect(f.gets.length).toBe(before);
  });

  it("без договора — payload не меняется, курс из регистра не читается", async () => {
    const f = fake();
    const { Контрагент_Key, Организация_Key, Date: Date_ } = header();
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, {
      Контрагент_Key,
      Организация_Key,
      Date: Date_,
    });
    expect(res.payload).toEqual({
      Контрагент_Key,
      Организация_Key,
      Date: Date_,
    });
    expect(res.currency).toBeUndefined();
    expect(sliceReads(f)).toEqual([]);
  });

  it("тенговый договор — Code 398, курс 1/1, регистр не читается", async () => {
    const store = purchaseStore();
    store["Catalog_ДоговорыКонтрагентов"]![0]!["ВалютаВзаиморасчетов_Key"] = KZT;
    const f = fake("Edm.Int64", store);
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header());
    expect(res.payload).toMatchObject({
      ВалютаДокумента_Key: KZT,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: 1,
    });
    expect(res.currency).toMatchObject({ ref: KZT, code: "398" });
    expect(res.notes.join(" ")).toMatch(/Договор поставки № 7/);
    expect(res.notes.join(" ")).toMatch(/СПоставщиком/);
    expect(sliceReads(f)).toEqual([]);
  });

  it("валютный договор — валюта, курс и кратность из 1С на дату документа", async () => {
    const f = fake();
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header());
    expect(res.payload).toMatchObject({
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 453.65,
      КратностьВзаиморасчетов: 1,
    });
    expect(res.currency).toMatchObject({
      ref: USD,
      code: "840",
      name: "Доллар США",
    });
    expect(res.notes.join(" ")).toMatch(/453\.65/);
    expect(res.notes.join(" ")).toMatch(/Договор поставки № 7/);
    expect(sliceReads(f).length).toBeGreaterThan(0);
  });

  it("валютный договор без даты — валюта подставлена, курс не тронут, в notes причина", async () => {
    const f = fake();
    const { Date: _omit, ...noDate } = header();
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, noDate);
    expect(res.payload).toMatchObject({ ВалютаДокумента_Key: USD });
    expect(res.payload).not.toHaveProperty("КурсВзаиморасчетов");
    expect(res.notes.join(" ")).toMatch(/нет даты документа/);
  });

  it("явная валюта совпала с договором — порядок ключей и итог неизменны, вопросов нет", async () => {
    const f = fake();
    const input = header({
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 453.65,
      КратностьВзаиморасчетов: 1,
    });
    const keysBefore = Object.keys(input);
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, input);
    expect(res.mismatch).toBeUndefined();
    expect(Object.keys(res.payload)).toEqual(keysBefore);
    expect(res.payload).toEqual(input);
    expect(res.currency).toMatchObject({ ref: USD, code: "840" });
  });

  it("конфликт явной валюты с договором — вопрос до операции, тихой подмены нет", async () => {
    const f = fake();
    const input = header({ ВалютаДокумента_Key: KZT });
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, input);
    expect(res.mismatch).toMatch(/отличается от валюты взаиморасчётов договора/);
    expect(res.mismatch).toMatch(/Договор поставки № 7/);
    expect(res.payload).toEqual(input);
    expect(res.payload["ВалютаДокумента_Key"]).toBe(KZT);
  });

  it("ошибочная ссылка договора — сквозной проход без исключений", async () => {
    const f = fake();
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header({ ДоговорКонтрагента_Key: BROKEN_REF }));
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
    expect(res.mismatch).toBeUndefined();
    expect(res.notes).toEqual([]);
  });

  it("организация договора не совпадает — валюта не подставляется", async () => {
    const store = purchaseStore();
    store["Catalog_ДоговорыКонтрагентов"]![0]!["Организация_Key"] = ORG2;
    const f = fake("Edm.Int64", store);
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header());
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
    expect(res.mismatch).toBeUndefined();
  });

  it("удаленный договор — валюта не подставляется", async () => {
    const store = purchaseStore();
    store["Catalog_ДоговорыКонтрагентов"]![0]!["DeletionMark"] = true;
    const f = fake("Edm.Int64", store);
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header());
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
    expect(res.mismatch).toBeUndefined();
  });

  it("договор-папка — валюта не подставляется", async () => {
    const store = purchaseStore();
    store["Catalog_ДоговорыКонтрагентов"]![0]!["IsFolder"] = true;
    const f = fake("Edm.Int64", store);
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header());
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
  });

  it("владелец договора не контрагент документа — подтверждения нет, валюта не подставляется", async () => {
    const store = purchaseStore();
    store["Catalog_ДоговорыКонтрагентов"]![0]!["Owner_Key"] = FOREIGN_CP;
    const f = fake("Edm.Int64", store);
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header());
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
    expect(res.mismatch).toBeUndefined();
  });

  it("валюта договора не подтверждена справочником — предупреждение, без подстановки", async () => {
    const store = purchaseStore();
    store["Catalog_ДоговорыКонтрагентов"]![0]!["ВалютаВзаиморасчетов_Key"] = BROKEN_REF;
    const f = fake("Edm.Int64", store);
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header());
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
    expect(res.notes.join(" ")).toMatch(/не подтверждена справочником/);
  });

  it("кратность строкой для Edm.String — «1», для Edm.Int64 — число 1", async () => {
    const fStr = fake("Edm.String");
    const strRes = await ensurePurchaseCurrency(fStr.conn, RECEIPT, header());
    expect(strRes.payload["КратностьВзаиморасчетов"]).toBe("1");
    const fInt = fake("Edm.Int64");
    const intRes = await ensurePurchaseCurrency(fInt.conn, RECEIPT, header());
    expect(intRes.payload["КратностьВзаиморасчетов"]).toBe(1);
  });
});

describe("services-receipt на подставной 1С: валюта из договора", () => {
  const TOOL = "write.purchase.create_services_receipt";
  const base = {
    organization: ORG,
    counterpartyRef: BUYER,
    contractRef: CONTRACT,
    date: "2026-10-15",
    lines: [
      {
        nomenclatureRef: SERVICE,
        content: "Вознаграждение по займу",
        price: 125000,
      },
    ],
    confirm: false,
  };

  it("dry-run подставляет валюту, курс и кратность; реальной записи нет", async () => {
    const f = fake();
    const res = await f.call(TOOL, base);
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    const body = res.structuredContent as {
      dryRun: boolean;
      ready: boolean;
      payload: Record<string, unknown>;
      notes?: string[];
      questions?: string[];
    };
    expect(body.dryRun).toBe(true);
    expect(body.payload).toMatchObject({
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 453.65,
      КратностьВзаиморасчетов: 1,
    });
    expect((body.notes as string[]).join(" ")).toMatch(/Договор поставки № 7/);
    expect((body.notes as string[]).join(" ")).toMatch(/453\.65/);
    expect(f.posts).toEqual([]);
  });

  it("конфликт с договором: ready=false, контрольный вопрос, явная валюта сохранена, записи нет", async () => {
    const f = fake();
    const res = await f.call(TOOL, { ...base, currencyRef: KZT });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    const body = res.structuredContent as {
      dryRun: boolean;
      ready: boolean;
      payload: Record<string, unknown>;
      notes?: string[];
      questions?: string[];
    };
    expect(body.dryRun).toBe(true);
    expect(body.ready).toBe(false);
    expect((body.questions as string[]).join(" ")).toMatch(/отличается от валюты взаиморасчётов договора/);
    expect((body.questions as string[]).join(" ")).toMatch(/Доллар США/);
    expect(body.payload["ВалютаДокумента_Key"]).toBe(KZT);
    expect(body.payload["КурсВзаиморасчетов"]).toBeUndefined();
    expect(f.posts).toEqual([]);
  });

  it("confirm=true пишет документ с валютой, курсом и кратностью из договора", async () => {
    const store = purchaseStore();
    const f = fake("Edm.Int64", store);
    const preview = await f.call(TOOL, base);
    expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
    const operationId = (preview.structuredContent as { operationId: string }).operationId;
    expect(typeof operationId).toBe("string");
    const res = await f.call(TOOL, { ...base, confirm: true, operationId });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]).toMatchObject({ set: RECEIPT });
    expect(f.posts[0]!.body).toMatchObject({
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 453.65,
      КратностьВзаиморасчетов: 1,
      ДоговорКонтрагента_Key: CONTRACT,
    });
    const saved = store[RECEIPT]![0]!;
    expect(saved).toMatchObject({
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 453.65,
    });
  });
});

describe("POST /v1/documents/purchases на подставной 1С: валюта из договора", () => {
  const BACKEND = { configured: true, authorized: true };
  const bodyOf = (res: RestResponse) =>
    res.body as {
      operationId: string;
      payload: Record<string, unknown>;
      card: { notes?: string[]; warnings?: unknown[] };
    };

  function rest(multiplicityType = "Edm.Int64", store?: Store) {
    const kept = store ?? purchaseStore();
    const f = fake1C({ store: kept, entities: entities(multiplicityType) });
    const operations = new MemoryOperationStore({
      now: () => Date.parse("2026-12-16T10:00:00Z"),
    });
    const ctx: RestContext = {
      conn: f.conn,
      channel: "http",
      callWriteTool: toolWriteCaller(f.conn),
      confirm: BACKEND,
      operations,
    };
    const call = (method: string, path: string, req: Record<string, unknown> = {}) =>
      dispatch(ctx, { method, path, ...req });
    return { f, store: kept, call, operations };
  }

  const draft = (extra: Row = {}): Row => ({
    organization: ORG,
    counterparty: BUYER,
    contract: CONTRACT,
    date: "2026-10-15",
    tables: {
      Услуги: [{ Номенклатура_Key: SERVICE, Количество: 1, Цена: 100, Сумма: 100 }],
    },
    ...extra,
  });

  it("предпросмотр подставляет валюту из договора и ничего не пишет; confirm пишет её в базу", async () => {
    const { f, store, call } = rest();
    const preview = await call("POST", "/v1/documents/purchases", {
      body: draft(),
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    const card = bodyOf(preview);
    expect(card.payload).toMatchObject({
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 453.65,
      КратностьВзаиморасчетов: 1,
    });
    expect(JSON.stringify(card.card.notes)).toMatch(/Договор поставки № 7/);
    expect(f.posts).toEqual([]);
    const done = await call("POST", `/v1/operations/${card.operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(bodyOf(done)).toMatchObject({ outcome: "applied", posted: false });
    const saved = store[RECEIPT]!.find((r) => r["Ref_Key"] === bodyOf(done).id)!;
    expect(saved).toMatchObject({
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 453.65,
      КратностьВзаиморасчетов: 1,
    });
  });

  it("конфликт с договором: предупреждение до операции, тихой записи нет", async () => {
    const { f, call } = rest();
    const preview = await call("POST", "/v1/documents/purchases", {
      body: draft({ ВалютаДокумента_Key: KZT }),
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    const card = bodyOf(preview);
    expect(card.payload["ВалютаДокумента_Key"]).toBe(KZT);
    expect(JSON.stringify(card.card.warnings)).toMatch(/currency_differs/);
    expect(JSON.stringify(card.card.notes)).toMatch(/отличается от валюты взаиморасчётов договора/);
    expect(f.posts).toEqual([]);
  });

  it("ошибочная ссылка договора: 422, без ready и без записи", async () => {
    const { f, call } = rest();
    const res = await call("POST", "/v1/documents/purchases", {
      body: draft({ contract: BROKEN_REF }),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/ДоговорКонтрагента_Key/);
    expect(JSON.stringify(res.body)).not.toMatch(/"ready":true/);
    expect(f.posts).toEqual([]);
  });
});
