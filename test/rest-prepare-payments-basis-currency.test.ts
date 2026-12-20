import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

// Synthetic fixtures only: no client data, no amounts from real bases.
// The defect: prepare of a bank payment by an exact invoice basis, with an
// explicit amount/operation/counterparty/bank account but WITHOUT currency,
// returned ready:true with no ВалютаДокумента_Key in either writeWith channel
// even when the single invoice was verified and the metadata exact.

const OUT = "Document_ПлатежноеПоручениеИсходящее";
const SUP = "Document_СчетНаОплатуПоставщика";
const SECTION = "РасшифровкаПлатежа";
const USD = id(506);
const USD_ACC = id(503);
const USD_CONTRACT = id(604);
const INV = id(710);

function invoiceRow(ref: string, extra: Row = {}): Row {
  return {
    Ref_Key: ref,
    Number: "Сч-" + ref.slice(-4),
    Date: "2026-10-01T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1500,
    // Unposted on purpose: the basis may be a non-posted invoice.
    Posted: false,
    DeletionMark: false,
    ...extra,
  };
}

function paymentProps(extra: string[] = []): Array<{ name: string; type?: string }> {
  const names = [
    "Ref_Key",
    "Number",
    "Date",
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
    ...extra,
  ];
  const props = names.map((name) => ({
    name,
    ...(name === "Date" ? { type: "Edm.DateTime" } : name === "СуммаДокумента" ? { type: "Edm.Double" } : {}),
  }));
  props.push({ name: SECTION, type: `Collection(StandardODATA.${OUT}_${SECTION}_RowType)` });
  return props;
}

function fixture(opts: {
  invoices?: Row[];
  payments?: Row[];
  bankAccounts?: Row[];
  contracts?: Row[];
  currencies?: Row[];
  paymentExtraProps?: string[];
  withoutCurrencyProp?: boolean;
}) {
  const store = baseStore();
  store[SUP] = opts.invoices ?? [invoiceRow(INV)];
  store[OUT] = opts.payments ?? [];
  store.Catalog_БанковскиеСчета = [...(store.Catalog_БанковскиеСчета ?? []), ...(opts.bankAccounts ?? [])];
  store.Catalog_ДоговорыКонтрагентов = [
    ...(store.Catalog_ДоговорыКонтрагентов ?? []),
    ...(opts.contracts ?? []),
  ];
  store.Catalog_Валюты = [...(store.Catalog_Валюты ?? []), ...(opts.currencies ?? [])];
  const entities: Record<string, { properties: Array<{ name: string; type?: string }> }> = {
    [OUT]: {
      properties: paymentProps(
        (opts.paymentExtraProps ?? []).filter((n) =>
          opts.withoutCurrencyProp ? n !== "ВалютаДокумента_Key" : true,
        ),
      ).filter((p) => !opts.withoutCurrencyProp || p.name !== "ВалютаДокумента_Key"),
    },
    [SUP]: {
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
      ].map((name) => ({
        name,
        ...(name === "Date"
          ? { type: "Edm.DateTime" }
          : name === "СуммаДокумента"
            ? { type: "Edm.Double" }
            : {}),
      })),
    },
    [OUT + "_" + SECTION]: {
      properties: [
        { name: "СчетНаОплату_Key" },
        { name: "ДоговорКонтрагента_Key" },
        { name: "СуммаПлатежа", type: "Edm.Double" },
      ],
    },
  };
  const f = fake1C({ store: store as Store, entities });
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

// Explicit amount, operation, counterparty and org account; currency missing.
const bareDraft = (extra: Row = {}) => ({
  Контрагент_Key: BUYER,
  ВидОперации: "ОплатаПоставщику",
  СуммаДокумента: 1500,
  ...extra,
});

type WriteBody = {
  writeWith: { args: Row; rest: { body: Row } };
  fieldOptions: Array<{ path: string; value: string; label: string; source: string }>;
  fields: Array<{ field: string; status: string; guid?: string; name?: string; candidates: unknown[] }>;
  questions: Array<{ field: string; label: string; text: string }>;
  notes: string[];
  ready: boolean;
};

it("fills the missing currency from the verified invoice into both channels", async () => {
  const { prepare } = fixture({});
  const res = await prepare({
    ...bareDraft(),
    basisDocument: { id: INV, entitySet: SUP },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as WriteBody;
  expect(body.writeWith.args.fields).toMatchObject({ ВалютаДокумента_Key: KZT });
  expect(body.writeWith.rest.body).toMatchObject({ ВалютаДокумента_Key: KZT });
  // The allocation row from the same invoice is still there.
  const rows = body.writeWith.args.tables?.[SECTION] as Row[];
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ СчетНаОплату_Key: INV, СуммаПлатежа: 1500 });
  // Verifiable and editable: marked with its source, alternatives kept.
  const hint = body.fieldOptions.find((o) => o.source === "verified_basis" && o.value === KZT);
  expect(hint?.path).toContain("currency");
  expect(hint?.label).toContain("основан");
  const entry = body.fields.find((f) => f.field === "currency");
  expect(entry?.status).toBe("default");
  expect(entry?.guid).toBe(KZT);
  expect(entry?.candidates.length).toBeGreaterThan(0);
  expect(body.notes.some((n) => n.includes("Уточните другую валюту"))).toBe(true);
});

it("fills the currency for a basis given as a plain object", async () => {
  const { prepare } = fixture({});
  const res = await prepare({
    ...bareDraft(),
    basis: { id: INV, entitySet: SUP },
  });
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as WriteBody;
  expect(body.writeWith.args.fields).toMatchObject({ ВалютаДокумента_Key: KZT });
  expect(body.writeWith.rest.body).toMatchObject({ ВалютаДокумента_Key: KZT });
});

it("fills the currency for a basis given via the Основание alias with an explicit compatible account", async () => {
  const { prepare } = fixture({});
  const res = await prepare({
    ...bareDraft({ СчетОрганизации_Key: id(5) }),
    Основание: { id: INV, entitySet: SUP },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as WriteBody;
  expect(body.writeWith.args.fields).toMatchObject({
    ВалютаДокумента_Key: KZT,
    СчетОрганизации_Key: id(5),
  });
  expect(body.writeWith.rest.body).toMatchObject({ ВалютаДокумента_Key: KZT });
});

it("keeps an explicit currency instead of the invoice one", async () => {
  const { prepare } = fixture({
    currencies: [{ Ref_Key: USD, Code: "840", Description: "USD" }],
  });
  const res = await prepare({
    ...bareDraft({ ВалютаДокумента_Key: USD }),
    basisDocument: { id: INV, entitySet: SUP },
  });
  // Explicit USD against a KZT invoice is the existing mismatch question.
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as WriteBody).questions;
  expect(questions.some((q) => q.field === "currency")).toBe(true);
});

it("asks about currency when the explicit org account proves another currency", async () => {
  const { prepare } = fixture({
    currencies: [{ Ref_Key: USD, Code: "840", Description: "USD" }],
    bankAccounts: [
      {
        Ref_Key: USD_ACC,
        Description: "Валютный счёт",
        НомерСчета: "KZ71125USD1004100200",
        Банк_Key: id(6),
        Owner: ORG,
        Owner_Type: "StandardODATA.Catalog_Организации",
        DeletionMark: false,
        ВалютаДенежныхСредств_Key: USD,
      },
    ],
  });
  const res = await prepare({
    ...bareDraft({ СчетОрганизации_Key: USD_ACC }),
    basisDocument: { id: INV, entitySet: SUP },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as WriteBody).questions;
  expect(questions.some((q) => q.field === "currency")).toBe(true);
});

it("asks about currency when the explicit contract proves another currency", async () => {
  const { prepare } = fixture({
    // The invoice names no contract, so the accountant's own contract reaches
    // the row without a conflict and its currency is checked against the invoice.
    invoices: [invoiceRow(INV, { ДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000" })],
    currencies: [{ Ref_Key: USD, Code: "840", Description: "USD" }],
    contracts: [
      {
        Ref_Key: USD_CONTRACT,
        Description: "Валютный договор",
        НомерДоговора: "9",
        ДатаДоговора: "2026-10-08T00:00:00",
        ДатаНачалаДействияДоговора: "2026-01-01T00:00:00",
        ДатаОкончанияДействияДоговора: "2027-01-01T00:00:00",
        Owner_Key: BUYER,
        Организация_Key: ORG,
        ВидДоговора: "СПоставщиком",
        ВалютаВзаиморасчетов_Key: USD,
        IsFolder: false,
        DeletionMark: false,
      },
    ],
  });
  const res = await prepare({
    ...bareDraft({ ДоговорКонтрагента_Key: USD_CONTRACT }),
    basisDocument: { id: INV, entitySet: SUP },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as WriteBody).questions;
  expect(questions.some((q) => q.field === "currency")).toBe(true);
});

it("does not invent the currency when the currency field is not published", async () => {
  const { prepare } = fixture({ withoutCurrencyProp: true });
  const res = await prepare({
    ...bareDraft(),
    basisDocument: { id: INV, entitySet: SUP },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const body = res.body as WriteBody;
  // Without the published link scan the previous behaviour stays: no fill,
  // no currency hint, and nothing invented in either preview channel.
  expect(
    body.fieldOptions.filter((o) => o.source === "verified_basis" && o.path.includes("Валюта")).length,
  ).toBe(0);
  if (body.writeWith) {
    expect(body.writeWith.args.fields).not.toHaveProperty("ВалютаДокумента_Key");
    expect(body.writeWith.rest.body).not.toHaveProperty("ВалютаДокумента_Key");
  }
});

it("does not fill the currency from a deleted currency card", async () => {
  const { f, prepare } = fixture({});
  const store = f.store as unknown as Record<string, Row[]>;
  for (const row of store.Catalog_Валюты ?? []) {
    if (row.Ref_Key === KZT) row.DeletionMark = true;
  }
  const res = await prepare({
    ...bareDraft(),
    basisDocument: { id: INV, entitySet: SUP },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const body = res.body as WriteBody;
  // Deleted references are filtered: no proven currency, no invented fact.
  expect(body.writeWith.args.fields).not.toHaveProperty("ВалютаДокумента_Key");
  expect(body.fieldOptions.filter((o) => o.source === "verified_basis" && o.value === KZT).length).toBe(0);
});

it("does not fill the currency when the invoice names none", async () => {
  const { prepare } = fixture({
    invoices: [invoiceRow(INV, { ВалютаДокумента_Key: "00000000-0000-0000-0000-000000000000" })],
  });
  const res = await prepare({
    ...bareDraft(),
    basisDocument: { id: INV, entitySet: SUP },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const body = res.body as WriteBody;
  expect(body.writeWith.args.fields).not.toHaveProperty("ВалютаДокумента_Key");
});

it("leaves other operations alone", async () => {
  const { prepare } = fixture({});
  const res = await prepare({
    ...bareDraft({ ВидОперации: "ПеречислениеНалога" }),
    basisDocument: { id: INV, entitySet: SUP },
  });
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const body = res.body as WriteBody;
  expect(body.fieldOptions.filter((o) => o.source === "verified_basis" && o.value === KZT).length).toBe(0);
});
