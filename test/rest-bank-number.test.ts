/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { baseStore, fake1C, id, type Row, type Store } from "./support/fake-1c.js";

/**
 * REST-фильтры входящих номеров/дат четырёх банковских ресурсов:
 * payment-orders-outgoing, payment-orders-incoming, bank-receipts, bank-payments.
 * incomingNumber — точное совпадение (eq) по НомерВходящегоДокумента, incomingDate — день
 * по ДатаВходящегоДокумента. Синтетика, настоящий маршрут REST + fake-1c. Только чтение.
 */

const SETS = {
  "payment-orders-outgoing": "Document_ПлатежноеПоручениеИсходящее",
  "payment-orders-incoming": "Document_ПлатежноеПоручениеВходящее",
  "bank-receipts": "Document_ПлатежныйОрдерПоступлениеДенежныхСредств",
  "bank-payments": "Document_ПлатежныйОрдерСписаниеДенежныхСредств",
} as const;

type BankResource = keyof typeof SETS;

const RESOURCES = Object.keys(SETS) as BankResource[];

const headerOf = (row: Row) =>
  Object.keys(row)
    .filter((k) => !Array.isArray(row[k]))
    .map((name) => ({ name }));

function bankDoc(n: number, incomingNumber: string, incomingDate: string, extra: Row = {}): Row {
  return {
    Ref_Key: id(1000 + n),
    Number: `Б-${String(n).padStart(6, "0")}`,
    Date: "2026-11-10T10:00:00",
    Posted: true,
    DeletionMark: false,
    НомерВходящегоДокумента: incomingNumber,
    ДатаВходящегоДокумента: incomingDate,
    ...extra,
  };
}

function setupBank(resource: BankResource, docs: Row[]) {
  const entitySet = SETS[resource];
  const store: Store = baseStore();
  store[entitySet] = docs;
  const sample = docs[0] ?? bankDoc(0, "X", "2026-11-10T00:00:00");
  const f = fake1C({
    store,
    honorSelect: true,
    entities: { [entitySet]: { properties: headerOf(sample) } },
  });
  const ctx: RestContext = {
    conn: f.conn,
    channel: "http",
    callTool: async () => ({
      content: [{ type: "text", text: "{}" }],
      structuredContent: { rows: [] },
    }),
  };
  return {
    f,
    entitySet,
    get: (query: Record<string, unknown> = {}) =>
      dispatch(ctx, { method: "GET", path: `/v1/documents/${resource}`, query }),
  };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const ids = (res: RestResponse) => ((body(res).data ?? []) as Array<{ id: string }>).map((d) => d.id);

const docGets = (f: { gets: string[] }, entitySet: string) =>
  f.gets.filter((g) => g.startsWith(`${entitySet}?`));

describe("REST банковских документов: точный incomingNumber", () => {
  for (const resource of RESOURCES) {
    it(`${resource}: eq, а не подстрока — 012 ≠ 12 ≠ 120`, async () => {
      const docs = [
        bankDoc(1, "012", "2026-11-10T09:00:00"),
        bankDoc(2, "12", "2026-11-10T09:00:00"),
        bankDoc(3, "120", "2026-11-10T09:00:00"),
        bankDoc(4, "1201", "2026-11-10T09:00:00"),
        bankDoc(5, "A012", "2026-11-10T09:00:00"),
      ];
      const { f, entitySet, get } = setupBank(resource, docs);
      const res = await get({ incomingNumber: "012" });
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual([id(1001)]);
      expect(body(res).appliedFilters).toMatchObject({ incomingNumber: "012" });
      // Запрос ушёл в OData точным сравнением, а не substringof.
      const queries = docGets(f, entitySet);
      expect(queries.length).toBeGreaterThan(0);
      const last = queries.at(-1)!;
      expect(last).toContain("НомерВходящегоДокумента eq '012'");
      expect(last).not.toContain("substringof");
      // Помеченные на удаление исключены обязательным условием.
      expect(last).toContain("DeletionMark eq false");
    });

    it(`${resource}: буквенные номера — точное совпадение`, async () => {
      const docs = [
        bankDoc(1, "AB-012", "2026-11-10T09:00:00"),
        bankDoc(2, "AB-0120", "2026-11-10T09:00:00"),
        bankDoc(3, "XAB-012", "2026-11-10T09:00:00"),
      ];
      const { get } = setupBank(resource, docs);
      expect(ids(await get({ incomingNumber: "AB-012" }))).toEqual([id(1001)]);
    });

    it(`${resource}: ноль строк — пустой список, а не все документы`, async () => {
      const docs = [bankDoc(1, "111", "2026-11-10T09:00:00")];
      const { get } = setupBank(resource, docs);
      const res = await get({ incomingNumber: "нет-такого" });
      expect(res.status).toBe(200);
      expect(body(res).data).toEqual([]);
      expect(body(res).totals).toMatchObject({ count: 0 });
    });

    it(`${resource}: incomingDate отбирает за день`, async () => {
      const docs = [
        bankDoc(1, "N-1", "2026-11-10T00:00:01"),
        bankDoc(2, "N-2", "2026-11-10T23:59:59"),
        bankDoc(3, "N-3", "2026-11-11T00:00:00"),
      ];
      const { f, entitySet, get } = setupBank(resource, docs);
      const res = await get({ incomingDate: "2026-11-10" });
      expect(res.status).toBe(200);
      expect(ids(res).sort()).toEqual([id(1001), id(1002)]);
      const last = docGets(f, entitySet).at(-1)!;
      expect(last).toContain("ДатаВходящегоДокумента ge datetime'2026-11-10T00:00:00'");
      expect(last).toContain("ДатаВходящегоДокумента le datetime'2026-11-10T23:59:59'");
    });

    it(`${resource}: number/date и incomingNumber/incomingDate в списке — отдельно`, async () => {
      const docs = [bankDoc(1, "ВХ-77", "2026-11-10T09:00:00")];
      const { get } = setupBank(resource, docs);
      const res = await get({});
      expect(res.status).toBe(200);
      const item = body(res).data[0] as Record<string, unknown>;
      expect(item.number).toBe("Б-000001");
      expect(item.date).toBe("2026-11-10T10:00:00");
      expect(item.incomingNumber).toBe("ВХ-77");
      expect(String(item.incomingDate)).toContain("2026-11-10");
    });

    it(`${resource}: без реквизитов фильтр отклоняется без безусловного GET, чтение без фильтра работает`, async () => {
      const entitySet = SETS[resource];
      const store: Store = baseStore();
      store[entitySet] = [bankDoc(1, "999", "2026-11-10T09:00:00")];
      // Метаданные базы без входящих реквизитов.
      const f = fake1C({
        store,
        honorSelect: true,
        entities: {
          [entitySet]: {
            properties: [
              { name: "Ref_Key" },
              { name: "Number" },
              { name: "Date" },
              { name: "Posted" },
              { name: "DeletionMark" },
            ],
          },
        },
      });
      const ctx: RestContext = {
        conn: f.conn,
        channel: "http",
        callTool: async () => ({
          content: [{ type: "text", text: "{}" }],
          structuredContent: { rows: [] },
        }),
      };
      const get = (query: Record<string, unknown> = {}) =>
        dispatch(ctx, { method: "GET", path: `/v1/documents/${resource}`, query });
      const before = docGets(f, entitySet).length;
      const bad = await get({ incomingNumber: "999" });
      expect(bad.status).toBe(422);
      expect(body(bad).code).toBe("unknown_filter");
      // Небезусловный GET не уходил: новых запросов к набору нет.
      expect(docGets(f, entitySet).length).toBe(before);
      // А чтение без этого фильтра работает.
      const ok = await get({});
      expect(ok.status).toBe(200);
      expect(ids(ok)).toEqual([id(1001)]);
    });
  }
});

describe("другие виды: входящий номер по подстроке (старое поведение)", () => {
  it("supplier-invoices: подстрока действует", async () => {
    const entitySet = "Document_СчетНаОплатуПоставщика";
    const docs = [
      bankDoc(1, "77", "2026-11-10T09:00:00"),
      bankDoc(2, "771", "2026-11-10T09:00:00"),
      bankDoc(3, "1770", "2026-11-10T09:00:00"),
      bankDoc(4, "AB", "2026-11-10T09:00:00"),
    ];
    const store: Store = baseStore();
    store[entitySet] = docs;
    const f = fake1C({
      store,
      honorSelect: true,
      entities: { [entitySet]: { properties: headerOf(docs[0]!) } },
    });
    const ctx: RestContext = {
      conn: f.conn,
      channel: "http",
      callTool: async () => ({
        content: [{ type: "text", text: "{}" }],
        structuredContent: { rows: [] },
      }),
    };
    const get = (query: Record<string, unknown> = {}) =>
      dispatch(ctx, { method: "GET", path: "/v1/documents/supplier-invoices", query });
    const res = await get({ incomingNumber: "77" });
    expect(res.status).toBe(200);
    expect(ids(res).sort()).toEqual([id(1001), id(1002), id(1003)]);
    const queries = f.gets.filter((g) => g.startsWith(`${entitySet}?`));
    expect(queries.at(-1)).toContain("substringof('77', НомерВходящегоДокумента)");
  });
});
