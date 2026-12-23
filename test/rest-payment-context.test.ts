import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { labelPaymentExamples } from "../src/core/payment-context.js";
import * as history from "../src/core/payment-history.js";
import { BANK_ACC, BUYER, fake1C, baseStore, KZT, ORG, id } from "./support/fake-1c.js";

const resource = "payment-orders-outgoing";
const set = "Document_ПлатежноеПоручениеИсходящее";
const path = "/v1/documents/" + resource;
const table = "РасшифровкаПлатежа";
const doc = {
  Ref_Key: id(631),
  DataVersion: "AAAAAAAEdyQ=",
  Date: "2026-10-08T12:00:00",
  Number: "381",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  СчетОрганизации_Key: BANK_ACC,
  ВалютаДокумента_Key: KZT,
  СуммаДокумента: 75000,
  ВидОперации: "ОплатаПоставщику",
  КодНазначенияПлатежа: "710",
  НазначениеПлатежа: "Оплата за сопровождение бухгалтерии",
  [table]: [
    {
      LineNumber: 1,
      СуммаПлатежа: 75000,
      СуммаВзаиморасчетов: 75000,
      СчетУчетаРасчетовСКонтрагентомБУ_Key: id(99),
      СчетУчетаРасчетовСКонтрагентомНУ_Key: id(99),
    },
  ],
};
const selected = path + "/" + doc.Ref_Key;
const prior = { ...doc, Ref_Key: id(632), Number: "345", Date: "2026-09-02T15:10:20" };
const historyHeader = "ChartOfAccounts_Типовой";
const historyTax = "ChartOfAccounts_Налоговый";
function setup() {
  const store = baseStore();
  store[set] = [
    doc,
    prior,
    { ...prior, Number: "344", Ref_Key: id(633), Организация_Key: id(788) },
    { ...prior, Number: "343", Ref_Key: id(634), DeletionMark: true },
    { ...prior, Number: "342", Ref_Key: id(635), Posted: false },
  ];
  for (const [entity, code] of [
    [historyHeader, "3310"],
    [historyTax, "3310Н"],
  ] as const) {
    store[entity] = [
      {
        Ref_Key: id(99),
        Code: code,
        Description: "Контроль",
        DeletionMark: false,
        ЗапретитьИспользоватьВПроводках: false,
      },
    ];
  }
  const f = fake1C({
    store,
    entities: Object.fromEntries(
      [set, historyHeader, historyTax, "Catalog_Контрагенты", "Catalog_Валюты"].map((es) => [
        es,
        {
          properties: Object.entries(store[es]![0]!).map(([name, value]) => ({
            name,
            type:
              name === "Date"
                ? "Edm.DateTime"
                : name.endsWith("_Key")
                  ? "Edm.Guid"
                  : typeof value === "boolean"
                    ? "Edm.Boolean"
                    : Array.isArray(value)
                      ? "Collection(StandardODATA.Row)"
                      : "Edm.String",
          })),
          navigations: [],
        },
      ]),
    ),
  });
  const get = (
    url: string,
    query: Record<string, string> = {},
    channel: "gateway" | "http" = "gateway",
    method = "GET",
  ) => dispatch({ conn: f.conn, channel }, { method, path: url, query });
  return { ...f, get };
}
afterEach(() => vi.restoreAllMocks());

describe("REST current payment and earlier examples are separate", () => {
  it.each(["gateway", "http"] as const)(
    "similar-docs returns earlier examples via %s without touching the document",
    async (channel) => {
      const f = setup();
      const prev = JSON.stringify(doc);
      const res = await f.get(selected + "/similar-docs", {}, channel);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({
        resource,
        id: doc.Ref_Key,
        path: selected + "/similar-docs",
        paymentHistory: { status: "found" },
        similarPayments: [
          {
            id: prior.Ref_Key,
            number: prior.Number,
            posted: true,
            ledgerCode: "3310",
            taxLedgerCode: "3310Н",
          },
        ],
      });
      expect(res.body).not.toHaveProperty("data");
      expect(JSON.stringify(doc)).toBe(prev);
      expect(f.posts).toHaveLength(0);
    },
  );

  it("an ordinary read never searches for similar documents", async () => {
    const f = setup();
    const lookup = vi.spyOn(history, "paymentHistories");
    for (const read of [
      await f.get(selected),
      await f.get(selected, { expand: "tables" }),
      await f.get(selected, { fields: "Date" }),
      await f.get(path, { number: "381" }),
      await f.get(path, { limit: "1" }),
      await f.get(path),
      await f.get(path + "/" + id(634)),
    ]) {
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      expect(read.body).not.toHaveProperty("similarPayments");
      expect(read.body).not.toHaveProperty("paymentHistory");
      expect(read.body).not.toHaveProperty("data.tables.similarPayments");
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("never leaks history through an organization mismatch", async () => {
    const f = setup();
    const lookup = vi.spyOn(history, "paymentHistories");
    for (const url of [selected, selected + "/similar-docs"]) {
      const res = await dispatch(
        { conn: f.conn, channel: "gateway", organizationHeader: id(911) },
        { path: url, method: "GET" },
      );
      expect(res.body).not.toHaveProperty("similarPayments");
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("reports an explicit failure status if history is unavailable", async () => {
    const f = setup();
    vi.spyOn(history, "paymentHistories").mockRejectedValue(new Error("must stay on the server"));
    const read = await f.get(selected + "/similar-docs");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      similarPayments: [],
      paymentHistory: { status: "unavailable", needsChoice: true },
    });
    expect(JSON.stringify(read.body)).not.toContain("must stay on the server");
  });

  it("rejects writes, extra parameters and kinds without comparison rules", async () => {
    const f = setup();
    expect((await f.get(selected + "/similar-docs", {}, "http", "POST")).status).toBe(405);
    expect((await f.get(selected + "/similar-docs", { limit: "3" })).status).toBe(422);
    expect((await f.get("/v1/catalogs/counterparties/" + BUYER + "/similar-docs")).status).toBe(404);
  });

  it("looks up each chart once, separates equal GUIDs and rejects inaccessible links", async () => {
    const f = setup();
    const reads = vi.spyOn(f.conn.client, "getCollection");
    const rows = Array.from({ length: 5 }, (_, i) => ({
      id: id(i + 1),
      ledgerRef: id(99),
      taxLedgerRef: id(99),
      advanceLedgerRef: id(991),
    }));
    const result = await labelPaymentExamples(f.conn, {
      similarPayments: rows,
      paymentHistory: { status: "found", needsChoice: false },
    });
    expect(result.similarPayments[0]).toMatchObject({
      ledgerCode: "3310",
      taxLedgerCode: "3310Н",
      advanceLedgerCode: null,
      unverifiedFields: "advanceLedgerRef",
    });
    expect(result.paymentHistory.needsChoice).toBe(true);
    expect(reads.mock.calls.filter(([p]) => p.startsWith("ChartOfAccounts_"))).toHaveLength(2);
    expect(rows[0]).not.toHaveProperty("ledgerCode");
  });
});

it("reports both active ledger codes with their source locations", async () => {
  const f = setup();
  vi.spyOn(f.conn.client, "getCollection").mockResolvedValue({
    value: [
      { Ref_Key: id(502), Code: "3131", DeletionMark: false, ЗапретитьИспользоватьВПроводках: false },
      { Ref_Key: id(501), Code: "3120", DeletionMark: false, ЗапретитьИспользоватьВПроводках: false },
    ],
  });
  const result = await labelPaymentExamples(f.conn, {
    similarPayments: [
      {
        ledgerRefs: [id(501), id(502)],
        ledgerSources: [
          { location: "Шапка", ledgerRef: id(501) },
          { location: "Строка 1", ledgerRef: id(502) },
        ],
      },
    ],
    paymentHistory: { status: "found", needsChoice: true },
  });
  expect(result.similarPayments[0]?.ledgerCode).toBeNull();
  expect(result.similarPayments[0]?.ledgerSources).toMatchObject([
    { location: "Шапка", ledgerCode: "3120" },
    { location: "Строка 1", ledgerCode: "3131" },
  ]);
  expect(result.similarPayments[0]?.ledgerExplanation).toMatch(/Шапка.*3120.*Строка 1.*3131/);
});

it("excludes a marked document from a REST list even when the upstream page ignored the filter", async () => {
  const f = setup();
  const original = f.conn.client.getCollection.bind(f.conn.client);
  const reads = vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (url: string, ...args) => {
    if (url.startsWith(set)) return { value: [{ ...prior, DeletionMark: true }, doc] };
    return original(url, ...args);
  });
  const response = await f.get(path);
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ data: [{ id: doc.Ref_Key }], totals: { count: 1 } });
  expect(decodeURIComponent(String(reads.mock.calls.find(([u]) => u.startsWith(set))?.[0]))).toContain(
    "DeletionMark eq false",
  );
});

it("keeps the current breakdown beside the document for exact number and ID", async () => {
  const f = setup();
  for (const res of [await f.get(selected), await f.get(path, { number: "381" })]) {
    expect(res.body).toMatchObject({
      sourcePayment: {
        id: doc.Ref_Key,
        deleted: false,
        posted: true,
        organizationRef: ORG,
        counterpartyRef: BUYER,
        number: doc.Number,
        entitySet: set,
        purpose: doc.НазначениеПлатежа,
        operation: doc.ВидОперации,
        paymentCode: doc.КодНазначенияПлатежа,
        lineCount: 1,
        partial: false,
        lines: [{ LineNumber: 1, СуммаПлатежа: 75000, СчетУчетаРасчетовСКонтрагентомБУ_Key: id(99) }],
      },
    });
    expect(res.body).not.toHaveProperty("similarPayments");
    expect(res.body).not.toHaveProperty("data.sourcePayment");
  }
  for (const res of [
    await f.get(path, { limit: "1" }),
    await f.get(selected, { fields: "Number" }),
    await f.get(path + "/" + id(634)),
  ]) {
    expect(res.body).not.toHaveProperty("sourcePayment");
  }
  expect(f.posts).toHaveLength(0);
});
