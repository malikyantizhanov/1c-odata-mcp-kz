import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { ensureHeaderCurrency } from "../src/tools/header-currency.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, SERVICE, type Store } from "./support/fake-1c.js";

/**
 * Общий путь шапки KZT/KZT для всех документов с курсом (синтетика only).
 *
 * Закрывает две дыры общего пути (только шапка, без табличных частей):
 * 1) create_document/copy_document для документов с курсом в шапке при
 *    подтверждённом тенговом договоре — валюта/курс/кратность из договора,
 *    0/0 из образца чинится в 1/1;
 * 2) явное положительное противоречие KZT→KZT — не предупреждение, а блокировка:
 *    dry_run не готов, confirm отказывает до записи (MCP-инструменты и REST confirm).
 */

const RECEIPT = "Document_ПоступлениеТоваровУслуг";
const INVOICE = "Document_СчетФактураПолученный";
const USD = id(80);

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

function store(): Store {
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
  s[INVOICE] = [];
  return s;
}

const entities = () => ({
  [RECEIPT]: {
    properties: [
      ...docProps("Edm.Int64"),
      { name: "Услуги", type: `Collection(StandardODATA.${RECEIPT}_Услуги_RowType)` },
    ],
  },
  [`${RECEIPT}_Услуги`]: { properties: rowProps },
  [INVOICE]: { properties: docProps("Edm.String") },
});

const header = (extra: Record<string, unknown> = {}) => ({
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CONTRACT,
  Организация_Key: ORG,
  Date: "2026-10-15",
  ...extra,
});

describe("общий путь: другой вид документа с курсом в шапке", () => {
  it("счёт-фактура без валюты/курса получает KZT и 1/1 из договора (кратность строкой)", async () => {
    const f = fake1C({ store: store(), entities: entities() });
    const res = await ensureHeaderCurrency(f.conn, INVOICE, header());
    expect(res.rateMismatch).toBeUndefined();
    expect(res.payload).toMatchObject({
      ВалютаДокумента_Key: KZT,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
    });
    expect(typeof res.payload["КурсВзаиморасчетов"]).toBe("number");
    expect(f.posts).toEqual([]);
  });

  it("счёт-фактура с явным курсом 5 при KZT/KZT — rateMismatch, payload не меняется", async () => {
    const f = fake1C({ store: store(), entities: entities() });
    const input = header({ КурсВзаиморасчетов: 5, КратностьВзаиморасчетов: 1 });
    const res = await ensureHeaderCurrency(f.conn, INVOICE, input);
    expect(res.rateMismatch).toMatch(/всегда 1/);
    expect(res.payload).toEqual(input);
  });

  it("набор без курса в шапке — сквозной проход без чтений договора", async () => {
    const f = fake1C({ store: store(), entities: entities() });
    const before = f.gets.length;
    const input = header();
    const res = await ensureHeaderCurrency(f.conn, "Document_РеализацияТоваровУслуг", input);
    expect(res.payload).toBe(input);
    expect(res.rateMismatch).toBeUndefined();
    expect(f.gets.length).toBe(before);
  });
});

describe("copy_document: заглушка 0/0 чинится, противоречие блокируется", () => {
  const SOURCE = id(90);
  const withSource = () => {
    const s = store();
    s[RECEIPT] = [
      {
        Ref_Key: SOURCE,
        Number: "12",
        Date: "2026-10-10T00:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ДоговорКонтрагента_Key: CONTRACT,
        ВалютаДокумента_Key: KZT,
        КурсВзаиморасчетов: 0,
        КратностьВзаиморасчетов: 0,
        СуммаДокумента: 100,
      },
    ];
    return s;
  };

  it("предпросмотр копии чинит 0/0 в 1/1, записи нет", async () => {
    const f = fake1C({ store: withSource(), entities: entities() });
    const res = await f.call("write.document.copy_document", {
      entitySet: RECEIPT,
      ref: SOURCE,
      confirm: false,
    });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    const body = res.structuredContent as { payload: Record<string, unknown> };
    expect(body.payload).toMatchObject({
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: 1,
    });
    expect(f.posts).toEqual([]);
  });

  it("копия с явным курсом 5 при KZT/KZT не пишется ни предпросмотром, ни подтверждением", async () => {
    const f = fake1C({ store: withSource(), entities: entities() });
    const preview = await f.call("write.document.copy_document", {
      entitySet: RECEIPT,
      ref: SOURCE,
      fields: { КурсВзаиморасчетов: 5, КратностьВзаиморасчетов: 1 },
      confirm: false,
    });
    expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
    const body = preview.structuredContent as { ready?: boolean; questions?: string[] };
    expect(body.ready).toBe(false);
    expect((body.questions ?? []).join(" ")).toMatch(/всегда 1/);
    const done = await f.call("write.document.copy_document", {
      entitySet: RECEIPT,
      ref: SOURCE,
      fields: { КурсВзаиморасчетов: 5, КратностьВзаиморасчетов: 1 },
      confirm: true,
    });
    expect(done.isError).toBe(true);
    expect(f.posts).toEqual([]);
  });
});

describe("confirm блокирует KZT→KZT во всех путях записи", () => {
  const receiptArgs = {
    organization: ORG,
    counterpartyRef: BUYER,
    contractRef: CONTRACT,
    date: "2026-10-15",
    exchangeRate: 5,
    lines: [{ nomenclatureRef: SERVICE, content: "Услуга", price: 100 }],
  };

  it("services-receipt confirm=true с курсом 5 — ошибка, записи нет", async () => {
    const f = fake1C({ store: store(), entities: entities() });
    const preview = await f.call("write.purchase.create_services_receipt", {
      ...receiptArgs,
      confirm: false,
    });
    expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
    const planned = preview.structuredContent as { ready?: boolean; questions?: string[] };
    expect(planned.ready).toBe(false);
    expect((planned.questions ?? []).join(" ")).toMatch(/всегда 1/);
    expect(f.posts).toEqual([]);
    const res = await f.call("write.purchase.create_services_receipt", {
      ...receiptArgs,
      confirm: true,
      operationId: randomUUID(),
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/всегда 1/);
    expect(f.posts).toEqual([]);
  });

  it("REST confirm после предпросмотра с курсом 5 — 403, записи нет", async () => {
    const s = store();
    const f = fake1C({ store: s, entities: entities() });
    const operations = new MemoryOperationStore({ now: () => Date.parse("2026-12-16T10:00:00Z") });
    const ctx: RestContext = {
      conn: f.conn,
      channel: "http",
      callWriteCaller: toolWriteCaller(f.conn),
      confirm: { configured: true, authorized: true },
      operations,
    };
    const preview: RestResponse = await dispatch(ctx, {
      method: "POST",
      path: "/v1/documents/purchases",
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        date: "2026-10-15",
        КурсВзаиморасчетов: 5,
        КратностьВзаиморасчетов: 1,
        tables: { Услуги: [{ Номенклатура_Key: SERVICE, Количество: 1, Цена: 100, Сумма: 100 }] },
      },
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(JSON.stringify(preview.body)).toMatch(/rate_differs/);
    const operationId = (preview.body as { operationId: string }).operationId;
    const done: RestResponse = await dispatch(ctx, {
      method: "POST",
      path: `/v1/operations/${operationId}/confirm`,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(403);
    expect(f.posts).toEqual([]);
    expect(s[RECEIPT]).toEqual([]);
  });
});
