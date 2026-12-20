import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

const OUT = "Document_ПлатежноеПоручениеИсходящее";
const IN = "Document_ПлатежноеПоручениеВходящее";
const SUP = "Document_СчетНаОплатуПоставщика";
const CUS = "Document_СчетНаОплатуПокупателю";
const SECTION = "РасшифровкаПлатежа";
const OTHER_ORG = id(71);
const OTHER_CP = id(72);
const OTHER_INVOICE = id(902);

function invoiceRow(set: string, ref: string, amount: number, overrides: Row = {}): Row {
  return {
    Ref_Key: ref,
    Number: "Сч-" + ref.slice(-4),
    Date: "2026-10-01T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: amount,
    Posted: false,
    DeletionMark: false,
    ...overrides,
  };
}

function paymentProps(set: string): Array<{ name: string; type?: string }> {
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
  ];
  return [
    ...names.map((name) => ({
      name,
      ...(name === "Date"
        ? { type: "Edm.DateTime" }
        : name === "СуммаДокумента"
          ? { type: "Edm.Double" }
          : {}),
    })),
    {
      name: SECTION,
      type: `Collection(StandardODATA.${set}_${SECTION}_RowType)`,
    },
  ];
}

function fixture(opts: {
  direction?: "out" | "in";
  invoices?: Row[];
  payments?: Row[];
  extraCounterparties?: Row[];
  extraContracts?: Row[];
  extraOrgs?: Row[];
}) {
  const direction = opts.direction ?? "in";
  const paymentSet = direction === "out" ? OUT : IN;
  const invoiceSet = direction === "out" ? SUP : CUS;
  const store = baseStore();
  store[invoiceSet] = opts.invoices ?? [invoiceRow(invoiceSet, id(210), 1500)];
  store[paymentSet] = opts.payments ?? [];
  store.Catalog_Контрагенты = [...(store.Catalog_Контрагенты ?? []), ...(opts.extraCounterparties ?? [])];
  store.Catalog_ДоговорыКонтрагентов = [
    ...(store.Catalog_ДоговорыКонтрагентов ?? []),
    ...(opts.extraContracts ?? []),
  ];
  if (opts.extraOrgs?.length) store.Catalog_Организации = [...store.Catalog_Организации, ...opts.extraOrgs];
  const entities: Record<
    string,
    {
      properties: Array<{ name: string; type?: string }>;
      navigations?: Array<{
        name: string;
        toType: string;
        collection: boolean;
      }>;
    }
  > = {
    [paymentSet]: { properties: paymentProps(paymentSet) },
    [invoiceSet]: {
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
    [paymentSet + "_" + SECTION]: {
      properties: [
        { name: "СчетНаОплату_Key" },
        { name: "ДоговорКонтрагента_Key" },
        { name: "СуммаПлатежа", type: "Edm.Double" },
      ],
      navigations: [
        {
          name: "СчетНаОплату",
          toType: "StandardODATA." + invoiceSet,
          collection: false,
        },
        {
          name: "ДоговорКонтрагента",
          toType: "StandardODATA.Catalog_ДоговорыКонтрагентов",
          collection: false,
        },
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
          target: direction === "out" ? "payment-orders-outgoing" : "payment-orders-incoming",
          organization: ORG,
          date: "2026-11-14",
          draft,
        },
      },
    );
  return { f, prepare, paymentSet, invoiceSet };
}

/** Боевой сценарий: основание точным Ref, сумма, ОплатаПокупателя, БЕЗ контрагента. */
const bareDraft = (invoiceId: string, invoiceSet: string, amount = 1500) => ({
  basisDocument: { id: invoiceId, entitySet: invoiceSet },
  ВалютаДокумента_Key: KZT,
  ВидОперации: invoiceSet === SUP ? "ОплатаПоставщику" : "ОплатаПокупателя",
  СуммаДокумента: amount,
});

it("fills the counterparty from the verified incoming basis without guessing", async () => {
  const { f, prepare, invoiceSet } = fixture({});
  const res = await prepare(bareDraft(id(210), invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const writeWith = (res.body as { writeWith: { args: Row; rest: { body: Row } } }).writeWith;
  expect(writeWith.args.fields).toMatchObject({
    Контрагент_Key: BUYER,
    ДокументОснование: id(210),
    ДокументОснование_Type: "StandardODATA." + invoiceSet,
  });
  expect(writeWith.rest.body).toMatchObject({ Контрагент_Key: BUYER });
  const options = (
    res.body as {
      fieldOptions: Array<{ source: string; path: string; value: string }>;
    }
  ).fieldOptions;
  expect(
    options.filter((o) => o.source === "verified_basis" && o.value === BUYER).map((o) => o.path),
  ).not.toHaveLength(0);
  const notes = (res.body as { notes: string[] }).notes;
  expect(notes.some((n) => n.includes("счёта-основания"))).toBe(true);
  expect(f.posts).toHaveLength(0);
});

it("fills the counterparty from the verified outgoing basis without guessing", async () => {
  const { prepare, invoiceSet } = fixture({ direction: "out" });
  const res = await prepare(bareDraft(id(210), invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const writeWith = (res.body as { writeWith: { args: Row } }).writeWith;
  expect(writeWith.args.fields).toMatchObject({ Контрагент_Key: BUYER });
});

it("keeps ready for a repeat payment and fills the counterparty", async () => {
  const linked: Row = {
    Ref_Key: id(211),
    Number: "ПП-1",
    Date: "2026-10-14T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1000,
    ВидОперации: "ОплатаПокупателя",
    Posted: true,
    DeletionMark: false,
    ДокументОснование: id(210),
    ДокументОснование_Type: "StandardODATA." + CUS,
    [SECTION]: [],
  };
  const { prepare, invoiceSet } = fixture({ payments: [linked] });
  const res = await prepare({
    ...bareDraft(id(210), invoiceSet, 500),
    prepareAnotherPayment: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const writeWith = (res.body as { writeWith: { args: Row } }).writeWith;
  expect(writeWith.args.fields).toMatchObject({ Контрагент_Key: BUYER });
});

it("asks instead of guessing when the draft names another counterparty", async () => {
  const { prepare, invoiceSet } = fixture({});
  const res = await prepare({
    ...bareDraft(id(210), invoiceSet),
    Контрагент_Key: OTHER_CP,
  });
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
});

it("asks instead of guessing when the basis belongs to another organization", async () => {
  const { prepare, invoiceSet } = fixture({
    extraOrgs: [{ Ref_Key: OTHER_ORG, Description: "Чужая", DeletionMark: false }],
    invoices: [invoiceRow(CUS, OTHER_INVOICE, 1500, { Организация_Key: OTHER_ORG })],
  });
  const res = await prepare(bareDraft(OTHER_INVOICE, invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
});

it("asks instead of guessing when the invoice counterparty is deleted", async () => {
  const deletedCp = id(73);
  const { prepare, invoiceSet } = fixture({
    extraCounterparties: [{ Ref_Key: deletedCp, Description: "Удалённый", DeletionMark: true }],
    invoices: [invoiceRow(CUS, id(210), 1500, { Контрагент_Key: deletedCp })],
  });
  const res = await prepare(bareDraft(id(210), invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as { questions: Array<{ field: string }> }).questions;
  expect(questions.some((q) => q.field === "counterparty")).toBe(true);
});

it("leaves operations without a counterparty alone", async () => {
  const { prepare, invoiceSet } = fixture({});
  const res = await prepare({
    ВалютаДокумента_Key: KZT,
    ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств",
    СуммаДокумента: 1500,
    СчетОрганизации_Key: "00000000-0000-4000-8000-000000000005",
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(JSON.stringify(res.body)).not.toContain(BUYER);
  expect((res.body as { writeWith?: unknown }).writeWith).toBeDefined();
  void invoiceSet;
});

it.each([
  { Description: "Folder", IsFolder: true, DeletionMark: false },
  { Description: "Absent deletion status" },
])("asks instead of using an inactive or unverified catalog item: $Description", async (fields) => {
  const cp = id(884);
  const { prepare, f, invoiceSet } = fixture({
    invoices: [invoiceRow(CUS, id(210), 1500, { Контрагент_Key: cp })],
    extraCounterparties: [{ ...fields, Ref_Key: cp }],
  });
  const result = await prepare(bareDraft(id(210), invoiceSet));
  expect(result.body).toMatchObject({ ready: false });
  expect(result.body).not.toHaveProperty("writeWith");
  expect(f.posts).toHaveLength(0);
});
