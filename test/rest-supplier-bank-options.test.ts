/** A draft for a supplier invoice may discover its counterparty after the first pass. */
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, fake1C, id, BUYER, KZT, ORG, CONTRACT, type Row } from "./support/fake-1c.js";

const OUT = "Document_ПлатежноеПоручениеИсходящее",
  SUP = "Document_СчетНаОплатуПоставщика";
const TABLE = "РасшифровкаПлатежа",
  BANK = "Catalog_БанковскиеСчета";
const KEY = "СчетКонтрагента_Key",
  ROLE = "counterparty_bank_account";
const PAYER = id(431),
  FIRST = id(432),
  SECOND = id(433),
  INVOICE = id(434);
const SUPPLIER = "StandardODATA.Catalog_Контрагенты";
const account = (ref: string, extra: Row = {}) => ({
  Ref_Key: ref,
  Description: "Синтетический счёт " + ref.slice(-3),
  НомерСчета: "KZ99TST0" + ref.slice(-12),
  Банк_Key: id(6),
  Owner: BUYER,
  Owner_Type: SUPPLIER,
  DeletionMark: false,
  IsFolder: false,
  ВалютаДенежныхСредств_Key: KZT,
  ДатаЗакрытия: "0001-01-01T00:00:00",
  ...extra,
});
function fixture(accounts: Row[], opts: { noOwner?: boolean; noField?: boolean } = {}) {
  const store = baseStore();
  store[SUP] = [
    {
      Ref_Key: INVOICE,
      Number: "SC-041",
      Date: "2027-04-06T12:10:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ВалютаДокумента_Key: KZT,
      СуммаДокумента: 567,
      ДоговорКонтрагента_Key: CONTRACT,
      СтруктурнаяЕдиница: PAYER,
      СтруктурнаяЕдиница_Type: "StandardODATA." + BANK,
    },
  ];
  store[BANK] = [
    account(PAYER, { Owner: ORG, Owner_Type: "StandardODATA.Catalog_Организации" }),
    ...accounts,
  ];
  if (opts.noOwner)
    for (const a of store[BANK]!) {
      delete a.Owner;
      delete a.Owner_Type;
    }
  store[OUT] = [];
  const props = (keys: string[]) =>
    keys.map((name) => ({
      name,
      type: name.endsWith("_Key")
        ? "Edm.Guid"
        : name === "СуммаДокумента"
          ? "Edm.Double"
          : name === "Date"
            ? "Edm.DateTime"
            : ["Posted", "DeletionMark"].includes(name)
              ? "Edm.Boolean"
              : "Edm.String",
    }));
  const f = fake1C({
    store,
    honorSelect: true,
    readOnly: true,
    entities: {
      [OUT]: {
        properties: [
          ...props([
            "Ref_Key",
            "Date",
            "Number",
            "Posted",
            "DeletionMark",
            "Организация_Key",
            "Контрагент_Key",
            "ВалютаДокумента_Key",
            "СуммаДокумента",
            "ВидОперации",
            "СчетОрганизации_Key",
            "ДокументОснование",
            "ДокументОснование_Type",
            ...(opts.noField ? [] : [KEY]),
          ]),
          { name: TABLE, type: "Collection(StandardODATA." + OUT + "_" + TABLE + "_RowType)" },
        ],
        navigations: [{ name: "СчетКонтрагента", toType: BANK, collection: false }],
      },
      [OUT + "_" + TABLE]: {
        properties: [
          ...props(["СчетНаОплату_Key", "ДоговорКонтрагента_Key"]),
          { name: "СуммаПлатежа", type: "Edm.Double" },
        ],
        navigations: [{ name: "СчетНаОплату", toType: SUP, collection: false }],
      },
    },
  });
  async function run(extra: Row = {}, limit = 5) {
    const resp = await dispatch(
      { conn: f.conn, channel: "http" },
      {
        method: "POST",
        path: "/v1/prepare",
        body: {
          target: "payment-orders-outgoing",
          organization: ORG,
          date: "2027-04-09",
          limit,
          draft: {
            basis: { id: INVOICE, entitySet: SUP },
            ВидОперации: "ОплатаПоставщику",
            СуммаДокумента: 567,
            ВалютаДокумента_Key: KZT,
            ...extra,
          },
        },
      },
    );
    expect(resp.status, JSON.stringify(resp.body)).toBe(200);
    expect(f.posts).toHaveLength(0);
    expect(f.actions).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
    return resp.body as {
      ready: boolean;
      fields: Array<{ field: string; status: string; guid?: string; candidates: Array<{ guid: string }> }>;
      fieldOptions: Array<{ path: string; value: string }>;
      fieldValues: Array<{ path: string }>;
      writeWith?: { args: { fields: Row; tables: Row }; rest: { body: Row } };
    };
  }
  return run;
}
describe("supplier account on a verified invoice", () => {
  it("resolves a unique eligible payee after discovering the supplier, never the payer account", async () => {
    const p = await fixture([
      account(FIRST),
      account(SECOND, { DeletionMark: true }),
      account(id(436), { IsFolder: true }),
    ])();
    expect(p.ready).toBe(true);
    expect(p.writeWith?.args.fields).toMatchObject({
      Контрагент_Key: BUYER,
      СчетОрганизации_Key: PAYER,
      [KEY]: FIRST,
    });
    expect(p.writeWith?.rest.body).toMatchObject({ [KEY]: FIRST });
    expect(p.fields.find((f) => f.field === ROLE)?.guid).toBe(FIRST);
    expect(p.fieldOptions.filter((f) => f.path.endsWith("/" + KEY)).map((f) => f.value)).toEqual([FIRST]);
    expect(p.writeWith?.args.tables[TABLE]).toMatchObject([{ ДоговорКонтрагента_Key: CONTRACT }]);
  });
  it.each([false, true])(
    "offers both valid options without choosing one, party supplied %s",
    async (provided) => {
      const p = await fixture([account(FIRST), account(SECOND)])(provided ? { Контрагент_Key: BUYER } : {});
      const option = p.fields.find((f) => f.field === ROLE);
      expect(option?.status).toBe("choose");
      expect(option?.candidates.map((h) => h.guid).sort()).toEqual([FIRST, SECOND]);
      expect(
        p.fieldOptions
          .filter((f) => f.path.endsWith("/" + KEY))
          .map((f) => f.value)
          .sort(),
      ).toEqual([FIRST, SECOND]);
      expect(p.writeWith?.args.fields[KEY]).toBeUndefined();
      expect(p.writeWith?.rest.body[KEY]).toBeUndefined();
    },
  );
  it("keeps an explicit account and rejects using the organization account as beneficiary", async () => {
    const run = fixture([account(FIRST), account(SECOND)]);
    const a = await run({ Контрагент_Key: BUYER, [KEY]: SECOND });
    expect(a.writeWith?.args.fields[KEY]).toBe(SECOND);
    const b = await run({ Контрагент_Key: BUYER, [KEY]: PAYER });
    expect(b.ready).toBe(false);
    expect(b.writeWith).toBeUndefined();
  });
  it.each([
    { Owner: id(440) },
    { Owner_Type: "StandardODATA.Catalog_Организации" },
    { Owner_Type: undefined },
    { ВалютаДенежныхСредств_Key: id(441) },
    { ДатаЗакрытия: "2027-04-09T00:00:00" },
    { DeletionMark: true },
    { IsFolder: true },
  ])("does not claim an ineligible entry %o", async (change) => {
    const p = await fixture([account(FIRST, change)])();
    expect(p.writeWith?.args.fields[KEY]).toBeUndefined();
    expect(p.fields.find((f) => f.field === ROLE)?.candidates).toEqual([]);
  });
  it("does not derive a bank account from a catalog without an owner", async () => {
    const p = await fixture([account(FIRST)], { noOwner: true })({ Контрагент_Key: BUYER });
    expect(p.fields.find((f) => f.field === ROLE)?.candidates).toEqual([]);
    expect(p.writeWith?.args.fields[KEY]).toBeUndefined();
  });
  it("keeps absent fields out of both projections", async () => {
    const p = await fixture([account(FIRST)], { noField: true })();
    expect(p.writeWith?.args.fields[KEY]).toBeUndefined();
    expect(p.fields.find((f) => f.field === ROLE)).toBeUndefined();
  });
});

it("checks an explicit choice after resolving the supplier, without forcing the caller to repeat its id", async () => {
  const run = fixture([account(FIRST), account(SECOND)]);
  const chosen = await run({ [KEY]: SECOND });
  expect(chosen.writeWith?.args.fields).toMatchObject({ [KEY]: SECOND, Контрагент_Key: BUYER });
  expect(chosen.writeWith?.rest.body[KEY]).toBe(SECOND);
  const wrong = await run({ [KEY]: PAYER });
  expect(wrong.ready).toBe(false);
  expect(wrong.writeWith).toBeUndefined();
});
it("does not silently default a single surviving hit when the account page is partial", async () => {
  const run = fixture([
    account(FIRST),
    account(SECOND, { ВалютаДенежныхСредств_Key: id(445) }),
    account(id(446)),
  ]);
  const p = await run({}, 2);
  expect(p.writeWith?.args.fields[KEY]).toBeUndefined();
  expect(p.fields.find((f) => f.field === ROLE)?.status).not.toBe("found");
});
