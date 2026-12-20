import { expect, it, vi } from "vitest";
import { comparableDocuments } from "../src/core/prepare/field-options.js";
import { Lookups } from "../src/core/prepare/lookups.js";
import { baseStore, BUYER, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

// Synthetic fixtures only: all ids are GUID-shaped constants, no client data.
// Сводка выбора валюты: та же организация и тот же контрагент, только прошлое,
// только проведённые и неудалённые. Подстановки нет — статус insufficient_context.
const SALES = "Document_РеализацияТоваровУслуг";
const USD = id(65);
const EUR = id(75);
const INACTIVE_CUR = id(77);
const OTHER_ORG = id(64);
const OTHER_PARTY = id(78);
const CTR = id(66);

const salesEntities = {
  [SALES]: {
    properties: [
      ["Ref_Key", "Edm.Guid"],
      ["Number", "Edm.String"],
      ["Date", "Edm.DateTime"],
      ["Posted", "Edm.Boolean"],
      ["DeletionMark", "Edm.Boolean"],
      ["Организация_Key", "Edm.Guid"],
      ["ВалютаДокумента_Key", "Edm.Guid"],
      ["Контрагент_Key", "Edm.Guid"],
      ["Поставщик_Key", "Edm.Guid"],
      ["ДоговорКонтрагента_Key", "Edm.Guid"],
      ["ВидОперации", "Edm.String"],
      ["СуммаДокумента", "Edm.Double"],
    ].map(([name, type]) => ({ name, type })),
  },
};

let seq = 100;
const doc = (over: Row): Row => ({
  Ref_Key: id(seq++),
  Number: "1",
  Date: "2026-10-10T00:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  ДоговорКонтрагента_Key: CTR,
  ВидОперации: "Товары",
  СуммаДокумента: 500,
  ...over,
});

const contractRow = (over: Row): Row => ({
  Ref_Key: CTR,
  Description: "Договор поставки",
  НомерДоговора: "5",
  ДатаДоговора: "2026-10-08T00:00:00",
  Owner_Key: BUYER,
  Организация_Key: ORG,
  ВидДоговора: "СПокупателем",
  ДатаНачалаДействияДоговора: "0001-01-01T00:00:00",
  ДатаОкончанияДействияДоговора: "0001-01-01T00:00:00",
  ВалютаВзаиморасчетов_Key: KZT,
  IsFolder: false,
  DeletionMark: false,
  ...over,
});

function historyFixture(docs: Row[], contracts: Row[] = []) {
  const store = baseStore();
  store.Catalog_Валюты = [
    ...(store.Catalog_Валюты ?? []),
    { Ref_Key: USD, Code: "840", Description: "USD" },
    { Ref_Key: EUR, Code: "978", Description: "EUR" },
  ];
  store.Catalog_ДоговорыКонтрагентов = [...(store.Catalog_ДоговорыКонтрагентов ?? []), ...contracts];
  store[SALES] = docs;
  return fake1C({ store: store as Store, entities: salesEntities });
}

const salesSchema = () => ({
  entitySet: SALES,
  unknown: false,
  action: "create",
  header: [],
  tables: new Map(),
  workflow: undefined,
});

const orgPartyCurrencyChoice: Row[] = [
  { field: "organization", status: "found", guid: ORG },
  { field: "counterparty", status: "found", guid: BUYER },
  { field: "currency", status: "choose" },
];

async function run(docs: Row[], fields: Row[], contracts: Row[] = [], source?: Row) {
  seq = 100;
  const f = historyFixture(docs, contracts);
  const available = await f.conn.available();
  const lookup = new Lookups(f.conn, available, 7, "2026-11-14", true);
  lookup.org = ORG;
  lookup.party = BUYER;
  const seen: string[] = [];
  const real = f.conn.client.getCollection.bind(f.conn.client);
  const spy = vi
    .spyOn(f.conn.client, "getCollection")
    .mockImplementation(async (path: string, ...rest: unknown[]) => {
      seen.push(path);
      return (real as (...a: unknown[]) => Promise<{ value: Row[] }>)(path, ...rest);
    });
  const result = await comparableDocuments(
    f.conn,
    salesSchema() as never,
    lookup,
    fields,
    [],
    "2026-11-14",
    source,
    {},
    undefined,
  );
  return { result, seen, spy };
}

it("mixed currencies are listed for choice, never substituted", async () => {
  const { result, seen } = await run([doc({}), doc({ ВалютаДокумента_Key: USD })], orgPartyCurrencyChoice);
  const history = result!.documentHistory;
  expect(history.status).toBe("insufficient_context");
  expect(history.reason ?? "").toContain("валют");
  expect(history.reason ?? "").toContain("KZT (398)");
  expect(history.reason ?? "").toContain("USD (840)");
  expect(history.reason ?? "").toContain("расходятся");
  expect(history.reason ?? "").toContain("не подставлено");
  expect(history.scope?.currencyRef).toBeNull();
  expect(seen.join("\n")).toContain("Контрагент_Key");
});

it("future, deleted, unposted, foreign and currency-less rows are excluded", async () => {
  const { result } = await run(
    [
      doc({}),
      doc({ ВалютаДокумента_Key: USD, Date: "2026-11-20T12:00:00" }),
      doc({ ВалютаДокумента_Key: USD, DeletionMark: true }),
      doc({ ВалютаДокумента_Key: USD, Posted: false }),
      doc({ ВалютаДокумента_Key: USD, Организация_Key: OTHER_ORG }),
      doc({ ВалютаДокумента_Key: "00000000-0000-0000-0000-000000000000" }),
    ],
    orgPartyCurrencyChoice,
  );
  const history = result!.documentHistory;
  expect(history.status).toBe("insufficient_context");
  expect(history.reason ?? "").toContain("KZT (398): 1");
  expect(history.reason ?? "").not.toContain("USD");
  expect(history.scope?.currencyRef).toBeNull();
});

it("a currency missing from the catalog is skipped without a label", async () => {
  const { result } = await run([doc({ ВалютаДокумента_Key: INACTIVE_CUR })], orgPartyCurrencyChoice);
  const history = result!.documentHistory;
  expect(history.status).toBe("insufficient_context");
  expect(history.reason ?? "").toContain("без активной валюты");
  expect(history.scope?.currencyRef).toBeNull();
});

it("an ambiguous party makes no overview trip", async () => {
  const { result, spy } = await run(
    [],
    [
      { field: "organization", status: "found", guid: ORG },
      { field: "counterparty", status: "choose" },
      { field: "currency", status: "choose" },
    ],
  );
  expect(result!.documentHistory.status).toBe("insufficient_context");
  expect(spy).not.toHaveBeenCalled();
});

it("no explicit currency request makes no trip", async () => {
  const { result, spy } = await run(
    [doc({})],
    [
      { field: "organization", status: "found", guid: ORG },
      { field: "counterparty", status: "found", guid: BUYER },
    ],
  );
  expect(result!.documentHistory.status).toBe("insufficient_context");
  expect(result!.documentHistory.reason ?? "").toContain("валют");
  expect(spy).not.toHaveBeenCalled();
});

it("conflicting party roles make no trip", async () => {
  const { result, spy } = await run([doc({})], orgPartyCurrencyChoice, [], {
    Ref_Key: id(90),
    DeletionMark: false,
    Организация_Key: ORG,
    Поставщик_Key: OTHER_PARTY,
  } as Row);
  expect(result!.documentHistory.status).toBe("insufficient_context");
  expect(result!.documentHistory.reason ?? "").not.toContain("Прошлые проведённые");
  expect(spy).not.toHaveBeenCalled();
});

it("a deleted contract is not used, the overview still explains the choice", async () => {
  const { result } = await run(
    [doc({})],
    [
      { field: "organization", status: "found", guid: ORG },
      { field: "counterparty", status: "found", guid: BUYER },
      { field: "contract", status: "found", guid: CTR },
      { field: "currency", status: "choose" },
    ],
    [contractRow({ DeletionMark: true })],
  );
  const history = result!.documentHistory;
  expect(history.status).toBe("insufficient_context");
  expect(history.scope?.currencyRef).toBeNull();
  expect(history.reason ?? "").toContain("Прошлые проведённые");
});

it("an expired contract is not used, the overview still explains the choice", async () => {
  const { result } = await run(
    [doc({})],
    [
      { field: "organization", status: "found", guid: ORG },
      { field: "counterparty", status: "found", guid: BUYER },
      { field: "contract", status: "found", guid: CTR },
      { field: "currency", status: "choose" },
    ],
    [contractRow({ ДатаОкончанияДействияДоговора: "2026-10-01T00:00:00" })],
  );
  const history = result!.documentHistory;
  expect(history.status).toBe("insufficient_context");
  expect(history.scope?.currencyRef).toBeNull();
  expect(history.reason ?? "").toContain("Прошлые проведённые");
});

it("a proven contract scopes history and needs no overview", async () => {
  const { result } = await run(
    [doc({})],
    [
      { field: "organization", status: "found", guid: ORG },
      { field: "counterparty", status: "found", guid: BUYER },
      { field: "contract", status: "found", guid: CTR },
      { field: "currency", status: "choose" },
    ],
    [contractRow({})],
  );
  const history = result!.documentHistory;
  expect(history.scope?.currencyRef).toBe(KZT);
  expect(history.reason ?? "").not.toContain("Нужны организация и дата");
  expect(history.reason ?? "").not.toContain("Прошлые проведённые");
});
