import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { ensurePurchaseCurrency } from "../src/tools/purchase-currency.js";
import { baseStore, fake1C, BUYER, CONTRACT, KZT, ORG, SERVICE, id } from "./support/fake-1c.js";

/**
 * Шапка KZT/KZT: курс 1, кратность 1 (синтетика only).
 *
 * Курс взаиморасчётов для тенге — 1, кратность — 1 (подтверждено пользователем).
 * Проверяем на подставной 1С: нулевая заглушка из образца перезаполняется 1/1,
 * явный курс против подтверждённых KZT/KZT даёт причину до записи, иностранная
 * валюта не переопределяется, без договора и с удалённым договором ничего
 * не заимствуется.
 */

const RECEIPT = "Document_ПоступлениеТоваровУслуг";
const USD = id(80);
const BROKEN_REF = id(999);

const docProps = (t: string) => [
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
  { name: "КратностьВзаиморасчетов", type: t },
  { name: "Комментарий" },
  { name: "СуммаДокумента", type: "Edm.Double" },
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
    { Period: "1980-01-01T00:00:00", Валюта_Key: KZT, Курс: 1, Кратность: "1" },
    { Period: "1980-01-01T00:00:00", Валюта_Key: USD, Курс: 1, Кратность: "1" },
    { Period: "2026-10-07T00:00:00", Валюта_Key: USD, Курс: 453.65, Кратность: "1" },
  ];
  s[RECEIPT] = [];
  return s;
}

const fake = (s = store()) =>
  fake1C({
    store: s,
    entities: {
      [RECEIPT]: {
        properties: [
          ...docProps("Edm.Int64"),
          { name: "Услуги", type: `Collection(StandardODATA.${RECEIPT}_Услуги_RowType)` },
        ],
      },
      [`${RECEIPT}_Услуги`]: { properties: rowProps },
    },
  });

const header = (extra: Record<string, unknown> = {}) => ({
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CONTRACT,
  Организация_Key: ORG,
  Date: "2026-10-15",
  ...extra,
});

describe("шапка KZT/KZT: нулевая заглушка перезаполняется 1/1", () => {
  it("Курс=0 и Кратность=0 из образца становятся 1/1 при подтверждённых KZT/KZT", async () => {
    const f = fake();
    const res = await ensurePurchaseCurrency(
      f.conn,
      RECEIPT,
      header({ КурсВзаиморасчетов: 0, КратностьВзаиморасчетов: 0 }),
    );
    expect(res.rateMismatch).toBeUndefined();
    expect(res.payload).toMatchObject({
      ВалютаДокумента_Key: KZT,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: 1,
    });
  });

  it("пустые курс/кратность заполняются 1/1, поле из $metadata не ломается", async () => {
    const f = fake();
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header());
    expect(res.payload).toMatchObject({ КурсВзаиморасчетов: 1, КратностьВзаиморасчетов: 1 });
  });
});

describe("шапка KZT/KZT: явное противоречие даёт причину до записи", () => {
  it("явный курс 5 при KZT/KZT — rateMismatch, запись не меняется", async () => {
    const f = fake();
    const input = header({ КурсВзаиморасчетов: 5, КратностьВзаиморасчетов: 1 });
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, input);
    expect(res.rateMismatch).toMatch(/всегда 1/);
    expect(res.rateMismatch).toMatch(/КурсВзаиморасчетов=5/);
    expect(res.payload).toEqual(input);
    expect(f.posts).toEqual([]);
  });

  it("явная кратность 100 при курсе 1 — тоже противоречие", async () => {
    const f = fake();
    const res = await ensurePurchaseCurrency(
      f.conn,
      RECEIPT,
      header({ КурсВзаиморасчетов: 1, КратностьВзаиморасчетов: 100 }),
    );
    expect(res.rateMismatch).toMatch(/кратность 1/);
    expect(res.payload["КратностьВзаиморасчетов"]).toBe(100);
  });

  it("явные 1/1 — не противоречие, тихо принимаются", async () => {
    const f = fake();
    const res = await ensurePurchaseCurrency(
      f.conn,
      RECEIPT,
      header({ КурсВзаиморасчетов: 1, КратностьВзаиморасчетов: 1 }),
    );
    expect(res.rateMismatch).toBeUndefined();
    expect(res.payload).toMatchObject({ КурсВзаиморасчетов: 1, КратностьВзаиморасчетов: 1 });
  });

  it("сервис поступления: явный курс 5 при тенговом договоре — вопрос до записи, записи нет", async () => {
    const f = fake();
    const res = await f.call("write.purchase.create_services_receipt", {
      organization: ORG,
      counterpartyRef: BUYER,
      contractRef: CONTRACT,
      date: "2026-10-15",
      exchangeRate: 5,
      lines: [{ nomenclatureRef: SERVICE, content: "Услуга", price: 100 }],
      confirm: false,
    });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    const body = res.structuredContent as { ready: boolean; questions?: string[] };
    expect(body.ready).toBe(false);
    expect((body.questions ?? []).join(" ")).toMatch(/всегда 1/);
    expect(f.posts).toEqual([]);
  });

  it("REST create: явный курс 5 при тенговом договоре — warning rate_differs, записи нет", async () => {
    const s = store();
    const f = fake1C({
      store: s,
      entities: {
        [RECEIPT]: {
          properties: [
            ...docProps("Edm.Int64"),
            { name: "Услуги", type: `Collection(StandardODATA.${RECEIPT}_Услуги_RowType)` },
          ],
        },
        [`${RECEIPT}_Услуги`]: { properties: rowProps },
      },
    });
    const operations = new MemoryOperationStore({ now: () => Date.parse("2026-12-16T10:00:00Z") });
    const ctx: RestContext = {
      conn: f.conn,
      channel: "http",
      callWriteCaller: toolWriteCaller(f.conn),
      confirm: { configured: true, authorized: true },
      operations,
    };
    const res: RestResponse = await dispatch(ctx, {
      method: "POST",
      path: "/v1/documents/purchases",
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        date: "2026-10-15",
        КурсВзаиморасчетов: 5,
        tables: { Услуги: [{ Номенклатура_Key: SERVICE, Количество: 1, Цена: 100, Сумма: 100 }] },
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(JSON.stringify(res.body)).toMatch(/rate_differs/);
    expect(f.posts).toEqual([]);
  });
});

describe("шапка: чужие валюты и неподтверждённые данные не трогаем", () => {
  it("иностранный договор: явный курс не переопределяется, rateMismatch нет", async () => {
    const s = store();
    s["Catalog_ДоговорыКонтрагентов"]![0]!["ВалютаВзаиморасчетов_Key"] = USD;
    const f = fake(s);
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header({ КурсВзаиморасчетов: 500 }));
    expect(res.rateMismatch).toBeUndefined();
    expect(res.payload).toMatchObject({ ВалютаДокумента_Key: USD, КурсВзаиморасчетов: 500 });
  });

  it("без договора: явный курс не трогаем, KZT по умолчанию не ставим", async () => {
    const f = fake();
    const { ДоговорКонтрагента_Key: _omit, ...noContract } = header({ КурсВзаиморасчетов: 5 });
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, noContract);
    expect(res.rateMismatch).toBeUndefined();
    expect(res.payload["КурсВзаиморасчетов"]).toBe(5);
    expect(res.payload["ВалютаДокумента_Key"]).toBeUndefined();
  });

  it("удалённый договор: ничего не заимствуем, противоречия нет", async () => {
    const s = store();
    s["Catalog_ДоговорыКонтрагентов"]![0]!["DeletionMark"] = true;
    const f = fake(s);
    const res = await ensurePurchaseCurrency(f.conn, RECEIPT, header({ КурсВзаиморасчетов: 5 }));
    expect(res.rateMismatch).toBeUndefined();
    expect(res.currency).toBeUndefined();
    expect(res.payload["КурсВзаиморасчетов"]).toBe(5);
  });

  it("ошибочная ссылка договора: сквозной проход без rateMismatch", async () => {
    const f = fake();
    const res = await ensurePurchaseCurrency(
      f.conn,
      RECEIPT,
      header({ ДоговорКонтрагента_Key: BROKEN_REF, КурсВзаиморасчетов: 5 }),
    );
    expect(res.rateMismatch).toBeUndefined();
    expect(res.payload["КурсВзаиморасчетов"]).toBe(5);
  });
});
