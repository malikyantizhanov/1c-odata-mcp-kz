import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { ensureHeaderCurrency } from "../src/tools/header-currency.js";
import {
  baseStore,
  BUYER,
  CONTRACT,
  fake1C,
  id,
  KZT,
  ORG,
  SERVICE,
  type Store,
} from "./support/fake-1c.js";

/**
 * Граничные проверки общего KZT-механизма шапки (синтетика only).
 *
 * Фиксируют ранее защищённое поведение и два узких риска:
 * 1) явный ненулевой ВалютаДокумента_Key по невалидной/удалённой валюте — не отсутствие,
 *    тенге из договора не подставляется, шапка не трогается;
 * 2) REST confirm после смены валюты договора / удаления договора — отказ без записи
 *    и без изменения подписанной команды; легитимные FX и прежние тесты не ломаются.
 */

const RECEIPT = "Document_ПоступлениеТоваровУслуг";
const USD = id(80);
const BROKEN_CURRENCY = id(997);
const DELETED_CURRENCY = id(996);
const OTHER_CP = id(81);
const EMPTY = "00000000-0000-0000-0000-000000000000";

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

function store(): Store {
  const s = baseStore();
  s["Catalog_Валюты"] = [
    { Ref_Key: KZT, Code: "398", Description: "Тенге", DeletionMark: false },
    { Ref_Key: USD, Code: "840", Description: "Доллар США", DeletionMark: false },
    { Ref_Key: DELETED_CURRENCY, Code: "643", Description: "Удалённая", DeletionMark: true },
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

const header = (extra: Record<string, unknown> = {}) => ({
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CONTRACT,
  Организация_Key: ORG,
  Date: "2026-10-15",
  ...extra,
});

/** Все чтения — только договор и справочник валют (чужих сущностей нет). */
const onlyContractAndCurrencies = (gets: string[]): boolean =>
  gets.every((g) => g.startsWith("Catalog_ДоговорыКонтрагентов") || g.startsWith("Catalog_Валюты"));

describe("явная непроверенная валюта — не отсутствие, договор не подставляется", () => {
  it("неизвестный GUID валюты + тенговый договор: шапка без изменений, без 1/1", async () => {
    const f = fake1C({ store: store(), entities: entities() });
    const input = header({ ВалютаДокумента_Key: BROKEN_CURRENCY });
    const res = await ensureHeaderCurrency(f.conn, RECEIPT, input);
    expect(res.rateMismatch).toBeUndefined();
    expect(res.mismatch).toBeUndefined();
    expect(res.currency).toBeUndefined();
    expect(res.payload).toBe(input);
    expect(res.payload["ВалютаДокумента_Key"]).toBe(BROKEN_CURRENCY);
    expect(res.payload["КурсВзаиморасчетов"]).toBeUndefined();
    expect(res.notes.join(" ")).toMatch(/не подтверждена/);
    expect(f.posts).toEqual([]);
    expect(onlyContractAndCurrencies(f.gets)).toBe(true);
  });

  it("валюта с DeletionMark + тенговый договор: без подмены на тенге", async () => {
    const f = fake1C({ store: store(), entities: entities() });
    const input = header({ ВалютаДокумента_Key: DELETED_CURRENCY, КурсВзаиморасчетов: 5 });
    const res = await ensureHeaderCurrency(f.conn, RECEIPT, input);
    expect(res.payload).toBe(input);
    expect(res.payload["ВалютаДокумента_Key"]).toBe(DELETED_CURRENCY);
    expect(res.payload["КурсВзаиморасчетов"]).toBe(5);
    expect(res.currency).toBeUndefined();
    expect(f.posts).toEqual([]);
  });

  it("не-GUID текст в валюте + тенговый договор: оставляем как есть", async () => {
    const f = fake1C({ store: store(), entities: entities() });
    const input = header({ ВалютаДокумента_Key: "б/н" });
    const res = await ensureHeaderCurrency(f.conn, RECEIPT, input);
    expect(res.payload).toBe(input);
    expect(res.payload["ВалютаДокумента_Key"]).toBe("б/н");
    expect(res.currency).toBeUndefined();
    expect(f.posts).toEqual([]);
  });

  it("пустой GUID — это отсутствие: тенге из договора подставляется 1/1", async () => {
    const f = fake1C({ store: store(), entities: entities() });
    const res = await ensureHeaderCurrency(f.conn, RECEIPT, header({ ВалютаДокумента_Key: EMPTY }));
    expect(res.payload).toMatchObject({
      ВалютаДокумента_Key: KZT,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: 1,
    });
  });

  it("нет ключа валюты — отсутствие: тенге из договора подставляется 1/1", async () => {
    const f = fake1C({ store: store(), entities: entities() });
    const res = await ensureHeaderCurrency(f.conn, RECEIPT, header());
    expect(res.payload).toMatchObject({
      ВалютаДокумента_Key: KZT,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: 1,
    });
    expect(f.posts).toEqual([]);
  });
});

describe("источник — только проверенный договор своего контрагента и организации", () => {
  it("чужой владелец договора: ничего не заимствуем", async () => {
    const s = store();
    s["Catalog_ДоговорыКонтрагентов"]![0]!["Owner_Key"] = OTHER_CP;
    const f = fake1C({ store: s, entities: entities() });
    const res = await ensureHeaderCurrency(f.conn, RECEIPT, header({ КурсВзаиморасчетов: 5 }));
    expect(res.currency).toBeUndefined();
    expect(res.rateMismatch).toBeUndefined();
    expect(res.payload["КурсВзаиморасчетов"]).toBe(5);
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
    expect(f.posts).toEqual([]);
  });

  it("договор другой организации: ничего не заимствуем", async () => {
    const s = store();
    s["Catalog_ДоговорыКонтрагентов"]![0]!["Организация_Key"] = id(82);
    const f = fake1C({ store: s, entities: entities() });
    const res = await ensureHeaderCurrency(f.conn, RECEIPT, header());
    expect(res.currency).toBeUndefined();
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
    expect(f.posts).toEqual([]);
  });

  it("папка вместо договора: ничего не заимствуем", async () => {
    const s = store();
    s["Catalog_ДоговорыКонтрагентов"]![0]!["IsFolder"] = true;
    const f = fake1C({ store: s, entities: entities() });
    const res = await ensureHeaderCurrency(f.conn, RECEIPT, header());
    expect(res.currency).toBeUndefined();
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
    expect(f.posts).toEqual([]);
  });
});

describe("наборы без курса в шапке — сквозной проход без чтений", () => {
  it("платёж с валютой, но без курса: payload тот же, чтений нет", async () => {
    const PAY = "Document_ПлатежноеПоручениеИсходящее";
    const f = fake1C({
      store: store(),
      entities: {
        ...entities(),
        [PAY]: {
          properties: [
            { name: "Ref_Key" },
            { name: "Date", type: "Edm.DateTime" },
            { name: "Контрагент_Key", type: "Edm.Guid" },
            { name: "ДоговорКонтрагента_Key", type: "Edm.Guid" },
            { name: "ВалютаДокумента_Key", type: "Edm.Guid" },
          ],
        },
      },
    });
    const before = f.gets.length;
    const input = header({ ВалютаДокумента_Key: KZT });
    const res = await ensureHeaderCurrency(f.conn, PAY, input);
    expect(res.payload).toBe(input);
    expect(res.mismatch).toBeUndefined();
    expect(res.rateMismatch).toBeUndefined();
    expect(f.gets.length).toBe(before);
    expect(f.posts).toEqual([]);
  });
});

describe("REST confirm после изменения договора — отказ без записи", () => {
  const BACKEND = { configured: true, authorized: true };

  function rest(s: Store) {
    const f = fake1C({ store: s, entities: entities() });
    const operations = new MemoryOperationStore({ now: () => Date.parse("2026-12-16T10:00:00Z") });
    const ctx: RestContext = {
      conn: f.conn,
      channel: "http",
      callWriteCaller: toolWriteCaller(f.conn),
      confirm: BACKEND,
      operations,
    };
    const call = (method: string, path: string, req: Record<string, unknown> = {}) =>
      dispatch(ctx, { method, path, ...req });
    return { f, call };
  }

  const draft = (extra: Record<string, unknown> = {}) => ({
    organization: ORG,
    counterparty: BUYER,
    contract: CONTRACT,
    date: "2026-10-15",
    tables: { Услуги: [{ Номенклатура_Key: SERVICE, Количество: 1, Цена: 100, Сумма: 100 }] },
    ...extra,
  });

  it("валюта договора KZT→USD после чистого предпросмотра: confirm 403, записи нет", async () => {
    const s = store();
    const { f, call } = rest(s);
    const preview: RestResponse = await call("POST", "/v1/documents/purchases", { body: draft() });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(JSON.stringify(preview.body)).not.toMatch(/currency_differs/);
    expect(JSON.stringify(preview.body)).not.toMatch(/rate_differs/);
    const operationId = (preview.body as { operationId: string }).operationId;
    const signed = JSON.stringify((preview.body as { payload: unknown }).payload);

    s["Catalog_ДоговорыКонтрагентов"]![0]!["ВалютаВзаиморасчетов_Key"] = USD;

    const done: RestResponse = await call("POST", `/v1/operations/${operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(403);
    expect(JSON.stringify(done.body)).toMatch(/ВалютаДокумента_Key/);
    expect(f.posts).toEqual([]);
    expect(s[RECEIPT]).toEqual([]);

    const fresh: RestResponse = await call("POST", "/v1/documents/purchases", {
      body: draft({ date: "2026-10-16" }),
    });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(202);
    expect(JSON.stringify(fresh.body)).not.toMatch(/currency_differs/);
    const freshPayload = (fresh.body as { payload: Record<string, unknown> }).payload;
    expect(freshPayload["ВалютаДокумента_Key"]).toBe(USD);
    expect(JSON.stringify(freshPayload)).not.toBe(signed);
  });

  it("договор удалён после чистого предпросмотра: confirm 403, записи нет", async () => {
    const s = store();
    const { f, call } = rest(s);
    const preview: RestResponse = await call("POST", "/v1/documents/purchases", { body: draft() });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    const operationId = (preview.body as { operationId: string }).operationId;

    s["Catalog_ДоговорыКонтрагентов"]![0]!["DeletionMark"] = true;

    const done: RestResponse = await call("POST", `/v1/operations/${operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(403);
    expect(f.posts).toEqual([]);
    expect(s[RECEIPT]).toEqual([]);
  });

  it("легитимный FX не ломается: договор USD, явный USD — confirm пишет", async () => {
    const s = store();
    s["Catalog_ДоговорыКонтрагентов"]![0]!["ВалютаВзаиморасчетов_Key"] = USD;
    const { f, call } = rest(s);
    const preview: RestResponse = await call("POST", "/v1/documents/purchases", {
      body: draft({ ВалютаДокумента_Key: USD, КурсВзаиморасчетов: 453.65, КратностьВзаиморасчетов: 1 }),
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(JSON.stringify(preview.body)).not.toMatch(/currency_differs/);
    const operationId = (preview.body as { operationId: string }).operationId;
    const done: RestResponse = await call("POST", `/v1/operations/${operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(s[RECEIPT]!.length).toBe(1);
    expect(f.posts.length).toBe(1);
  });
});
