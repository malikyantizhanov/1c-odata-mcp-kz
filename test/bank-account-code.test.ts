/* eslint-disable @typescript-eslint/no-explicit-any -- inspect HTTP and MCP response envelopes */
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, fake1C, id, BUYER, BANK, ORG, KZT, type Row } from "./support/fake-1c.js";

const ACCOUNTS = "Catalog_БанковскиеСчета";
const ORGANIZATIONS = "Catalog_Организации";
const PARTIES = "Catalog_Контрагенты";
const PATH = "/v1/catalogs/bank-accounts/lookup";
const DAY = "2027-06-12";
const CODE = "000003571";
const USD = id(114);
const OTHER = id(115);
const FIRST = id(300);
const SECOND = id(301);
const IBAN = "KZ979990000000003571";
const account = (guid = FIRST, fields: Row = {}): Row => ({
  Ref_Key: guid,
  Code: CODE,
  Description: "Синтетический счёт",
  НомерСчета: IBAN,
  Банк_Key: BANK,
  Owner: ORG,
  Owner_Type: "StandardODATA." + ORGANIZATIONS,
  ВалютаДенежныхСредств_Key: KZT,
  DeletionMark: false,
  IsFolder: false,
  ЗапретитьИспользоватьВПроводках: false,
  ДатаЗакрытия: "0001-01-01T00:00:00",
  ДатаОткрытия: "2025-05-10T00:00:00",
  ...fields,
});
const args = { code: CODE, organization: ORG, currency: KZT, date: DAY };
function setup(entries: Row[] = [account()], header?: string) {
  const store = baseStore();
  store[ACCOUNTS] = entries;
  store[ORGANIZATIONS] = [
    {
      Ref_Key: ORG,
      Description: "Тестовый плательщик",
      DeletionMark: false,
      ОсновнойБанковскийСчет_Key: FIRST,
    },
    { Ref_Key: OTHER, Description: "Другая компания", DeletionMark: false },
  ];
  store[PARTIES] = [
    { Ref_Key: BUYER, Description: "Тестовый поставщик", DeletionMark: false, IsFolder: false },
  ];
  store.Catalog_Валюты = [
    { Ref_Key: KZT, Code: "398", Description: "KZT", DeletionMark: false },
    { Ref_Key: USD, Code: "840", Description: "USD", DeletionMark: false },
  ];
  store.Catalog_Банки = [
    { Ref_Key: BANK, Description: "Тестовый банк", БИК: "TESTKZ00", DeletionMark: false },
  ];
  const SET = "Document_ПлатежноеПоручениеИсходящее";
  store[SET] = [];
  const f = fake1C({
    store,
    readOnly: true,
    honorSelect: true,
    entities: {
      [SET]: {
        entitySet: SET,
        class: "document",
        properties: [
          { name: "Ref_Key", type: "Edm.Guid" },
          { name: "Number", type: "Edm.String" },
          { name: "Date", type: "Edm.DateTime" },
          { name: "DeletionMark", type: "Edm.Boolean" },
          { name: "Posted", type: "Edm.Boolean" },
          { name: "Организация_Key", type: "Edm.Guid" },
          { name: "СчетОрганизации_Key", type: "Edm.Guid" },
          { name: "ВалютаДокумента_Key", type: "Edm.Guid" },
          { name: "СуммаДокумента", type: "Edm.Double" },
          { name: "ВидОперации", type: "Edm.String" },
        ],
        navigations: [{ name: "СчетОрганизации", toType: ACCOUNTS, collection: false }],
      },
    },
  });
  const call = async (method: string, path: string, query: Row = {}, body?: Row) => {
    const r = await dispatch(
      { conn: f.conn, channel: "http", organizationHeader: header },
      { method, path, query, ...(body ? { body } : {}) },
    );
    expect(f.posts).toEqual([]);
    expect(f.actions).toEqual([]);
    expect(f.patches).toEqual([]);
    return { status: r.status, body: r.body as Record<string, any> };
  };
  const prepare = async (value?: string) =>
    call(
      "POST",
      "/v1/prepare",
      {},
      {
        target: "payment-orders-outgoing",
        date: DAY,
        organization: ORG,
        limit: 5,
        draft: {
          ВалютаДокумента_Key: KZT,
          СуммаДокумента: 92.25,
          ВидОперации: "ПрочееСписаниеБезналичныхДенежныхСредств",
          ...(value ? { СчетОрганизации_Key: value } : {}),
        },
      },
    );
  return { f, store, call, lookup: (query: Row = args) => call("GET", PATH, query), prepare };
}
describe("strict bank account selector", () => {
  it("preserves exact code, dates and bank identity through a bounded query", async () => {
    const { f, lookup } = setup([
      account(),
      account(SECOND, { Code: "3571", НомерСчета: "KZ00TEST000000001234" }),
    ]);
    const r = await lookup();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      mode: "code",
      code: CODE,
      status: "found",
      complete: true,
      owner: { id: ORG, type: "catalogs/organizations" },
      account: {
        id: FIRST,
        code: CODE,
        iban: IBAN,
        primary: true,
        deleted: false,
        active: true,
        closed: null,
        currency: { id: KZT, code: "398" },
        bank: { id: BANK, bik: "TESTKZ00" },
      },
    });
    const reads = f.gets.filter((q) => q.startsWith(ACCOUNTS + "?"));
    expect(reads).toHaveLength(1);
    const filter = new URLSearchParams(reads[0]!.split("?")[1]).get("$filter")!;
    expect(filter).toContain("Code eq '" + CODE + "'");
    expect(filter).toContain(ORG);
    expect(filter).toContain(KZT);
    expect((await lookup({ ...args, code: "3571" })).body.account.id).toBe(SECOND);
  });
  it("does not consider a different owner, currency, deleted or closed duplicate a match", async () => {
    const { lookup } = setup([
      account(),
      account(id(311), { Owner: OTHER }),
      account(id(312), { ВалютаДенежныхСредств_Key: USD }),
      account(id(313), { DeletionMark: true }),
      account(id(314), { ДатаЗакрытия: DAY + "T00:00:00" }),
    ]);
    expect((await lookup()).body.account.id).toBe(FIRST);
    expect((await lookup({ ...args, currency: USD })).body.account.id).toBe(id(312));
  });
  it("supports a separately scoped supplier and never treats it as an organization", async () => {
    const { lookup } = setup(
      [account(SECOND, { Owner: BUYER, Owner_Type: "StandardODATA." + PARTIES })],
      ORG,
    );
    expect((await lookup({ code: CODE, counterparty: BUYER, currency: KZT, date: DAY })).body).toMatchObject({
      status: "found",
      complete: true,
      owner: { id: BUYER, type: "catalogs/counterparties" },
      account: { id: SECOND, primary: null },
    });
    expect((await lookup()).body.account).toBeUndefined();
  });
  it("accepts an exact IBAN with owner constraints or as an account alias", async () => {
    const { lookup } = setup();
    for (const key of ["iban", "account"]) {
      const r = await lookup({
        [key]: " kz979990 000000003571 ",
        organization: ORG,
        currency: KZT,
        date: DAY,
      });
      expect(r.body).toMatchObject({
        mode: "iban",
        status: "found",
        complete: true,
        iban: IBAN,
        account: { id: FIRST, code: CODE },
      });
    }
  });
  it("refuses an owner outside X-Organization before any banking read", async () => {
    const { f, lookup } = setup([account()], OTHER);
    const r = await lookup();
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).not.toContain(IBAN);
    expect(f.gets.some((q) => q.startsWith(ACCOUNTS))).toBe(false);
  });
  it("can scope the payer by header only", async () => {
    const { lookup } = setup([account()], ORG);
    expect((await lookup({ code: CODE, currency: KZT, date: DAY })).body.account.id).toBe(FIRST);
  });
  it.each([
    { DeletionMark: true },
    { ДатаЗакрытия: DAY },
    { ДатаОткрытия: "2028-01-01" },
    { IsFolder: true },
    { ЗапретитьИспользоватьВПроводках: true },
    { Owner: OTHER },
    { Owner_Type: "StandardODATA." + PARTIES },
    { ВалютаДенежныхСредств_Key: USD },
  ])("omits inactive or unrelated rows %o", async (change) => {
    const r = await setup([account(FIRST, change)]).lookup();
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("not_found");
    expect(r.body.account).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain(IBAN);
  });
  it("checks the requested date and does not confuse a future closure with an inactive account", async () => {
    const { lookup } = setup([account(FIRST, { ДатаЗакрытия: "2027-06-13T00:00:00" })]);
    expect((await lookup()).body.account.closed).toBe("2027-06-13");
    expect((await lookup({ ...args, date: "2027-06-13" })).body.status).toBe("not_found");
  });
  it.each(["Owner_Type", "ДатаЗакрытия", "Code", "DeletionMark", "ВалютаДенежныхСредств_Key"])(
    "missing metadata %s is not proof",
    async (drop) => {
      const row = account();
      delete row[drop];
      const r = await setup([row]).lookup();
      expect(r.body).toMatchObject({ status: "incomplete", complete: false });
      expect(JSON.stringify(r.body)).not.toContain(IBAN);
    },
  );
  it("two in-scope exact codes never default to a primary account", async () => {
    const r = await setup([account(), account(SECOND, { НомерСчета: "KZ00TEST111111003571" })]).lookup();
    expect(r.body).toMatchObject({ status: "ambiguous", complete: false });
    expect(r.body.account).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain(IBAN);
  });
  it("does not disclose any accounts when the owner itself is inactive", async () => {
    const { store, lookup } = setup();
    store[ORGANIZATIONS]![0]!.DeletionMark = true;
    const r = await lookup();
    expect(r.body.account).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain(IBAN);
  });
  it.each([
    { ...args, code: 3571 },
    { ...args, code: [CODE, CODE] },
    { ...args, iban: IBAN },
    { ...args, counterparty: BUYER },
    { ...args, code: "" },
    { ...args, date: "2027-02-31" },
    { code: CODE, currency: KZT },
    { code: CODE, organization: ORG },
    { code: IBAN, currency: KZT, organization: ORG },
    { iban: "3571" },
    { account: CODE },
  ])("rejects invalid or ambiguous selectors %o", async (q) => {
    const { f, lookup } = setup();
    const r = await lookup(q);
    expect(r.status).toBe(422);
    expect(r.body.code).not.toBe("unknown_filter");
    expect(f.gets.some((q) => q.startsWith(ACCOUNTS))).toBe(false);
  });
  it("supports read-only MCP and documents the parameters", async () => {
    const { f, call } = setup();
    const result = await f.call("onec.request", { method: "GET", path: PATH, query: args });
    expect(result.structuredContent).toMatchObject({
      status: 200,
      body: { mode: "code", account: { id: FIRST, code: CODE } },
    });
    const bad = await f.call("onec.request", { method: "GET", path: PATH, query: { ...args, code: 3571 } });
    expect(bad.structuredContent?.status).toBe(422);
    expect((await call("POST", PATH, args)).status).toBe(405);
    const doc = (await call("GET", "/v1/openapi.json")).body.paths[PATH].get;
    expect(doc.parameters.map((p: any) => p.name)).toEqual(
      expect.arrayContaining(["iban", "code", "currency", "organization", "date", "counterparty"]),
    );
    const schema = (await call("GET", "/v1/schema/bank-accounts")).body.bankLookup;
    expect(schema.path).toBe(PATH);
    expect(schema.filters).toContain("code");
  });
});
it("marks a five-option bank projection incomplete and can resolve the eleventh by its exact code", async () => {
  const accounts = Array.from({ length: 11 }, (_, i) =>
    account(id(675 + i), {
      Code: "00A-" + String(i).padStart(5, "0"),
      НомерСчета: "KZ01TEST" + String(i).padStart(12, "0"),
    }),
  );
  const { prepare } = setup(accounts);
  const group = (data: any) => data.fields.find((f: any) => f.field === "bank_account");
  const first = await prepare();
  const field = group(first.body);
  expect(field.candidates).toHaveLength(5);
  expect(field).toMatchObject({ status: "choose", candidatesComplete: false, candidateCount: 11 });
  expect(field.note).toContain("/v1/catalogs/bank-accounts/lookup");
  expect(first.body.writeWith?.args.fields.СчетОрганизации_Key).toBeUndefined();
  const exact = await prepare("00A-00010");
  expect(group(exact.body)).toMatchObject({ status: "found", guid: id(685) });
});

it("does not disclose accounts scoped to a different or unknown company", async () => {
  const party = account(SECOND, {
    Owner: BUYER,
    Owner_Type: "StandardODATA." + PARTIES,
    Организация_Key: ORG,
  });
  for (const scope of [undefined, OTHER, id(250)]) {
    const { lookup } = setup([party], scope);
    const r = await lookup({ code: CODE, counterparty: BUYER, currency: KZT, date: DAY });
    expect(r.body.account).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain(IBAN);
  }
  const { lookup } = setup([party], ORG);
  const r = await lookup({ code: CODE, counterparty: BUYER, currency: KZT, date: DAY });
  expect(r.body.account.id).toBe(SECOND);
});
it("refuses a deleted currency card", async () => {
  const { store, lookup } = setup();
  store.Catalog_Валюты![0]!.DeletionMark = true;
  const r = await lookup();
  expect(r.body).toMatchObject({ status: "incomplete", complete: false });
  expect(r.body.account).toBeUndefined();
});
