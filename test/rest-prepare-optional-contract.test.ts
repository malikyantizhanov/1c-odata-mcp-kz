import { expect, it, vi } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { comparableDocuments } from "../src/core/prepare/field-options.js";
import { Lookups } from "../src/core/prepare/lookups.js";
import { baseStore, BUYER, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

// Synthetic fixtures only: all ids are GUID-shaped constants, no client data.
// Договор опционален для операций без расчётной аналитики: нет выбора — не вопрос,
// нулевая ссылка — намеренное отсутствие, живой «Без договора» и «б/н» — обычные ссылки.
const PAY = "Document_ПлатежноеПоручениеИсходящее";
const SALARY = "ПеречислениеЗаработнойПлаты";
const SETTLE = "ОплатаПоставщику";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const SUPPLIER_CONTRACT = id(61);
const NO_CONTRACT_NAMED = id(62);
const FOREIGN = id(63);
const OTHER_ORG = id(64);
const USD = id(65);
const CTR_SALES = id(66);

const contractRow = (over: Row): Row => ({
  Ref_Key: id(60),
  Description: "Договор поставки",
  НомерДоговора: "7",
  ДатаДоговора: "2026-10-08T00:00:00",
  Owner_Key: BUYER,
  Организация_Key: ORG,
  ВидДоговора: "СПоставщиком",
  ДатаНачалаДействияДоговора: "0001-01-01T00:00:00",
  ДатаОкончанияДействияДоговора: "0001-01-01T00:00:00",
  IsFolder: false,
  DeletionMark: false,
  ...over,
});

const payEntities = (extraProps: string[] = []) => ({
  [PAY]: {
    properties: [
      "Ref_Key",
      "Number",
      "Date",
      "Posted",
      "DeletionMark",
      "Организация_Key",
      "Контрагент_Key",
      "ДоговорКонтрагента_Key",
      "ВалютаДокумента_Key",
      "СуммаДокумента",
      "ВидОперации",
      "СчетОрганизации_Key",
      "НазначениеПлатежа",
      ...extraProps,
    ].map((name) => ({
      name,
      ...(name === "Date"
        ? { type: "Edm.DateTime" }
        : name === "СуммаДокумента"
          ? { type: "Edm.Double" }
          : name === "ВидОперации" || name === "НазначениеПлатежа" || name === "Number"
            ? { type: "Edm.String" }
            : name === "Posted" || name === "DeletionMark"
              ? { type: "Edm.Boolean" }
              : {}),
    })),
  },
});

function payFixture(contracts: Row[] = []) {
  const store = baseStore();
  store[PAY] = [];
  store.Catalog_ДоговорыКонтрагентов = [...(store.Catalog_ДоговорыКонтрагентов ?? []), ...contracts];
  const f = fake1C({ store: store as Store, entities: payEntities() });
  const prepare = (draft: Record<string, unknown>) =>
    dispatch(
      { conn: f.conn, channel: "http" },
      {
        method: "POST",
        path: "/v1/prepare",
        body: {
          target: "payment-orders-outgoing",
          organization: ORG,
          date: "2026-11-14",
          draft,
        },
      },
    );
  return { f, prepare };
}

const salaryDraft = (extra: Row = {}) => ({
  ВидОперации: SALARY,
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  СуммаДокумента: 100,
  ...extra,
});

type PrepareBody = {
  ready: boolean;
  questions: Array<{ field: string; text: string }>;
  fields: Array<{ field: string; status: string; guid?: string; note?: string; candidates: unknown[] }>;
  fieldOptions: Array<{ path: string; value: string }>;
  actions: Array<{ tool: string }>;
  writeWith?: { args: { fields: Row } };
};

it("optional operation without a contract is ready, asks nothing, invents nothing", async () => {
  const { f, prepare } = payFixture();
  const res = await prepare(salaryDraft());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const body = res.body as PrepareBody;
  expect(body.ready).toBe(true);
  expect(body.questions).toEqual([]);
  expect(body.writeWith).toBeDefined();
  expect(JSON.stringify(body.writeWith)).not.toContain("ДоговорКонтрагента_Key");
  expect(body.actions.some((a) => a.tool.includes("create_contract"))).toBe(false);
  const contract = body.fields.find((fld) => fld.field === "contract");
  expect(contract?.status).toBe("choose");
  expect(contract?.note ?? "").toContain("необязателен");
  expect(f.posts).toHaveLength(0);
});

it("a single suitable contract is not auto-filled for an optional operation", async () => {
  const { prepare } = payFixture([
    contractRow({ Ref_Key: SUPPLIER_CONTRACT, ВалютаВзаиморасчетов_Key: KZT }),
  ]);
  const res = await prepare(salaryDraft());
  const body = res.body as PrepareBody;
  expect(body.ready, JSON.stringify(body)).toBe(true);
  expect(body.questions).toEqual([]);
  expect(JSON.stringify(body.writeWith)).not.toContain(SUPPLIER_CONTRACT);
  const contract = body.fields.find((fld) => fld.field === "contract");
  expect(contract?.guid).toBeUndefined();
  expect(contract?.candidates).toEqual(
    expect.arrayContaining([expect.objectContaining({ guid: SUPPLIER_CONTRACT })]),
  );
});

it("an explicit zero GUID is accepted as intentional absence for an optional operation", async () => {
  const { prepare } = payFixture([
    contractRow({ Ref_Key: SUPPLIER_CONTRACT, ВалютаВзаиморасчетов_Key: KZT }),
  ]);
  const res = await prepare(salaryDraft({ ДоговорКонтрагента_Key: EMPTY }));
  const body = res.body as PrepareBody;
  expect(body.ready, JSON.stringify(body)).toBe(true);
  expect(body.questions).toEqual([]);
  expect(JSON.stringify(body.writeWith)).not.toContain("ДоговорКонтрагента_Key");
  const contract = body.fields.find((fld) => fld.field === "contract");
  expect(contract?.note ?? "").toContain("намеренно");
});

it("an explicit foreign contract is still blocked for an optional operation", async () => {
  const { prepare } = payFixture([
    contractRow({ Ref_Key: FOREIGN, Организация_Key: OTHER_ORG }),
    contractRow({ Ref_Key: SUPPLIER_CONTRACT }),
  ]);
  const res = await prepare(salaryDraft({ ДоговорКонтрагента_Key: FOREIGN }));
  const body = res.body as PrepareBody;
  expect(body.ready).toBe(false);
  expect(body.writeWith).toBeUndefined();
  expect(body.questions.some((q) => q.field === "contract")).toBe(true);
});

it("a live element named «Без договора» stays a real link, not an absence", async () => {
  const { prepare } = payFixture([
    contractRow({ Ref_Key: NO_CONTRACT_NAMED, Description: "Без договора", НомерДоговора: "" }),
  ]);
  const res = await prepare(salaryDraft({ ДоговорКонтрагента_Key: NO_CONTRACT_NAMED }));
  const body = res.body as PrepareBody;
  expect(body.ready, JSON.stringify(body)).toBe(true);
  expect(body.questions).toEqual([]);
  const contract = body.fields.find((fld) => fld.field === "contract");
  expect(contract?.status).toBe("found");
  expect(contract?.guid).toBe(NO_CONTRACT_NAMED);
  expect((body.writeWith?.args.fields as Row).ДоговорКонтрагента_Key).toBe(NO_CONTRACT_NAMED);
});

it("«б/н» resolves to a no-number contract and is saved as a link", async () => {
  const { prepare } = payFixture([
    contractRow({ Ref_Key: SUPPLIER_CONTRACT, Description: "Договор б/н", НомерДоговора: "б/н" }),
  ]);
  const res = await prepare(salaryDraft({ ДоговорКонтрагента_Key: "б/н" }));
  const body = res.body as PrepareBody;
  expect(body.ready, JSON.stringify(body)).toBe(true);
  const contract = body.fields.find((fld) => fld.field === "contract");
  expect(contract?.guid).toBe(SUPPLIER_CONTRACT);
  expect((body.writeWith?.args.fields as Row).ДоговорКонтрагента_Key).toBe(SUPPLIER_CONTRACT);
});

it("a settlement operation keeps contract protection: explicit conflict blocks", async () => {
  const { prepare } = payFixture([
    contractRow({ Ref_Key: SUPPLIER_CONTRACT }),
    contractRow({ Ref_Key: FOREIGN, Организация_Key: OTHER_ORG }),
  ]);
  const res = await prepare(salaryDraft({ ВидОперации: SETTLE, ДоговорКонтрагента_Key: FOREIGN }));
  const body = res.body as PrepareBody;
  expect(body.ready).toBe(false);
  expect(body.questions.some((q) => q.field === "contract")).toBe(true);
});

// История при незаданной валюте: готовится через comparableDocuments напрямую.
const SALES = "Document_РеализацияТоваровУслуг";
const salesPropTypes: Record<string, string> = {
  Ref_Key: "Edm.Guid",
  Date: "Edm.DateTime",
  Posted: "Edm.Boolean",
  DeletionMark: "Edm.Boolean",
  Организация_Key: "Edm.Guid",
  ВалютаДокумента_Key: "Edm.Guid",
  Контрагент_Key: "Edm.Guid",
  ДоговорКонтрагента_Key: "Edm.Guid",
};
const salesEntities = {
  [SALES]: {
    properties: [
      "Ref_Key",
      "Number",
      "Date",
      "Posted",
      "DeletionMark",
      "Организация_Key",
      "ВалютаДокумента_Key",
      "ВидОперации",
      "СуммаДокумента",
      "Контрагент_Key",
      "ДоговорКонтрагента_Key",
    ].map((name) => ({ name, ...(salesPropTypes[name] ? { type: salesPropTypes[name] } : {}) })),
  },
};

function historyFixture() {
  const store = baseStore();
  store.Catalog_Валюты = [...(store.Catalog_Валюты ?? []), { Ref_Key: USD, Code: "840", Description: "USD" }];
  store.Catalog_ДоговорыКонтрагентов = [
    contractRow({
      Ref_Key: CTR_SALES,
      ВидДоговора: "СПоставщиком",
      НомерДоговора: "5",
      ВалютаВзаиморасчетов_Key: KZT,
    }),
  ];
  store[SALES] = [
    {
      Ref_Key: id(70),
      Number: "1",
      Date: "2026-10-10T00:00:00",
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CTR_SALES,
      ВалютаДокумента_Key: KZT,
      ВидОперации: "Товары",
      СуммаДокумента: 500,
      Posted: true,
      DeletionMark: false,
    },
  ];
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

it("unresolved currency uses the active contract currency for history only", async () => {
  const f = historyFixture();
  const available = await f.conn.available();
  const lookup = new Lookups(f.conn, available, 7, "2026-11-14", true);
  lookup.org = ORG;
  lookup.party = BUYER;
  const seen: string[] = [];
  const real = f.conn.client.getCollection.bind(f.conn.client);
  vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path: string, ...rest: unknown[]) => {
    seen.push(path);
    return (real as (...a: unknown[]) => Promise<{ value: Row[] }>)(path, ...rest);
  });
  const result = await comparableDocuments(
    f.conn,
    salesSchema() as never,
    lookup,
    [
      { field: "organization", status: "found", guid: ORG },
      { field: "counterparty", status: "found", guid: BUYER },
      { field: "contract", status: "found", guid: CTR_SALES },
      { field: "currency", status: "choose" },
    ],
    [],
    "2026-11-14",
    undefined,
    {},
    undefined,
  );
  const scope = (result as { documentHistory: { reason?: string; scope?: { currencyRef: string | null } } })
    .documentHistory;
  expect(scope.scope?.currencyRef).toBe(KZT);
  expect(scope.reason ?? "").not.toContain("Нужны организация и дата");
  expect(seen.map(decodeURIComponent).join("\n")).toContain("Контрагент_Key");
});

it("without a contract an ambiguous currency gives a precise reason, party stays scoped", async () => {
  const f = historyFixture();
  const available = await f.conn.available();
  const lookup = new Lookups(f.conn, available, 7, "2026-11-14", true);
  lookup.org = ORG;
  lookup.party = BUYER;
  const seen: string[] = [];
  const real = f.conn.client.getCollection.bind(f.conn.client);
  vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path: string, ...rest: unknown[]) => {
    seen.push(path);
    return (real as (...a: unknown[]) => Promise<{ value: Row[] }>)(path, ...rest);
  });
  const result = await comparableDocuments(
    f.conn,
    salesSchema() as never,
    lookup,
    [
      { field: "organization", status: "found", guid: ORG },
      { field: "counterparty", status: "found", guid: BUYER },
      { field: "currency", status: "choose" },
    ],
    [],
    "2026-11-14",
    undefined,
    {},
    undefined,
  );
  const history = (result as { documentHistory: { status: string; reason?: string } }).documentHistory;
  expect(history.status).toBe("insufficient_context");
  expect(history.reason ?? "").toContain("валют");
  expect(history.reason ?? "").not.toContain("Нужны организация и дата");
  expect(seen.map(decodeURIComponent).join("\n")).toContain("Контрагент_Key");
});
