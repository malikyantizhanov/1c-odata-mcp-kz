import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import {
  baseStore,
  BUYER,
  CONTRACT,
  fake1C,
  id,
  KZT,
  ORG,
  SERVICE,
} from "./support/fake-1c.js";

const RECEIPT = "Document_ПоступлениеТоваровУслуг";
const USD = id(80);

const docProps = [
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
  { name: "КратностьВзаиморасчетов", type: "Edm.Int64" },
  { name: "Комментарий" },
  { name: "СуммаДокумента", type: "Edm.Double" },
];

const rowProps = ["Ref_Key", "LineNumber", "Номенклатура_Key", "Содержание", "Количество", "Цена", "Сумма"].map(
  (name) => ({ name }),
);

function store() {
  const s = baseStore();
  s["Catalog_Валюты"] = [
    { Ref_Key: KZT, Code: "398", Description: "Тенге", DeletionMark: false },
    { Ref_Key: USD, Code: "840", Description: "Доллар США", DeletionMark: false },
  ];
  s["Catalog_ДоговорыКонтрагентов"] = [
    {
      Ref_Key: CONTRACT,
      Description: "Договор поставки № 7",
      НомерДоговора: "7",
      Owner_Key: BUYER,
      Организация_Key: ORG,
      ВидДоговора: "СПоставщиком",
      ВалютаВзаиморасчетов_Key: KZT,
      IsFolder: false,
      DeletionMark: false,
    },
  ];
  s["InformationRegister_КурсыВалют"] = [
    { Period: "2026-10-07T00:00:00", Валюта_Key: USD, Курс: 453.65, Кратность: "1" },
  ];
  s[RECEIPT] = [];
  return s;
}

const entities = () => ({
  [RECEIPT]: {
    properties: [
      ...docProps,
      { name: "Услуги", type: `Collection(StandardODATA.${RECEIPT}_Услуги_RowType)` },
    ],
  },
  [`${RECEIPT}_Услуги`]: { properties: rowProps },
});

const bodyOf = (res: RestResponse) => res.body as { writable: boolean; operationId: string; writeBlocked?: { code: string; reason: string } };
const tables = { Услуги: [{ Номенклатура_Key: SERVICE, Количество: 1, Цена: 100, Сумма: 100 }] };

function rest(s: ReturnType<typeof store>) {
  const f = fake1C({ store: s, entities: entities() });
  const operations = new MemoryOperationStore({ now: () => Date.parse("2026-12-16T10:00:00Z") });
  const ctx: RestContext = {
    conn: f.conn,
    channel: "http",
    callWriteCaller: toolWriteCaller(f.conn),
    confirm: { configured: true, authorized: true },
    operations,
  };
  const call = (method: string, path: string, req: Record<string, unknown> = {}) =>
    dispatch(ctx, { method, path, ...req });
  return { f, call };
}

describe("KZT/KZT rate_differs блокирует запись в REST", () => {
  it("явный курс 5: 202 с warning и writeBlocked, confirm 403 без записи", async () => {
    const s = store();
    const { f, call } = rest(s);
    const preview = await call("POST", "/v1/documents/purchases", {
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        date: "2026-10-15",
        КурсВзаиморасчетов: 5,
        tables,
      },
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(JSON.stringify(preview.body)).toMatch(/rate_differs/);
    expect(bodyOf(preview).writable).toBe(false);
    expect(bodyOf(preview).writeBlocked?.code).toBe("rate_differs");
    expect(bodyOf(preview).writeBlocked?.reason ?? "").toContain(
      "Для расчётов в тенге по тенговому договору курс и кратность должны быть равны 1.",
    );
    const operationId = bodyOf(preview).operationId as string;
    const done = await call("POST", `/v1/operations/${operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(403);
    expect(JSON.stringify(done.body)).toMatch(/rate_differs/);
    expect(f.posts).toEqual([]);
    expect(s[RECEIPT]).toEqual([]);
  });

  it("confirm 403 даже когда повторное чтение тех же сведений не даёт", async () => {
    const s = store();
    const { f, call } = rest(s);
    const preview = await call("POST", "/v1/documents/purchases", {
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        date: "2026-10-15",
        КурсВзаиморасчетов: 5,
        tables,
      },
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(bodyOf(preview).writeBlocked?.code).toBe("rate_differs");
    // Справочник валют пропал: повторная проверка шапки противоречия уже не видит,
    // карточка всё равно не пишется — отказ по сохранённому writeBlocked.
    s["Catalog_Валюты"] = [];
    const done = await call("POST", `/v1/operations/${bodyOf(preview).operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(403);
    expect(JSON.stringify(done.body)).toMatch(/rate_differs/);
    expect(f.posts).toEqual([]);
    expect(s[RECEIPT]).toEqual([]);
  });
});

describe("KZT/KZT без противоречия и чужая валюта не блокируются", () => {
  it("явные 1/1: 202 без writeBlocked, confirm 201 пишет", async () => {
    const s = store();
    const { f, call } = rest(s);
    const preview = await call("POST", "/v1/documents/purchases", {
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        date: "2026-10-15",
        КурсВзаиморасчетов: 1,
        КратностьВзаиморасчетов: 1,
        tables,
      },
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(JSON.stringify(preview.body)).not.toMatch(/rate_differs/);
    expect(bodyOf(preview).writable).toBe(true);
    expect(bodyOf(preview).writeBlocked).toBeUndefined();
    const done = await call("POST", `/v1/operations/${bodyOf(preview).operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    expect(s[RECEIPT]).toHaveLength(1);
  });

  it("обычное currency_differs: предупреждение остаётся, writeBlocked нет", async () => {
    const s = store();
    const { call } = rest(s);
    const preview = await call("POST", "/v1/documents/purchases", {
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        date: "2026-10-15",
        ВалютаДокумента_Key: USD,
        tables,
      },
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(JSON.stringify(preview.body)).toMatch(/currency_differs/);
    expect(bodyOf(preview).writable).toBe(true);
    expect(bodyOf(preview).writeBlocked).toBeUndefined();
  });
});
