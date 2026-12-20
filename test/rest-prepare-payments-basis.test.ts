import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

const OUT = "Document_ПлатежноеПоручениеИсходящее";
const IN = "Document_ПлатежноеПоручениеВходящее";
const SUP = "Document_СчетНаОплатуПоставщика";
const CUS = "Document_СчетНаОплатуПокупателю";
const SECTION = "РасшифровкаПлатежа";
const OTHER_CONTRACT = id(31);
const OTHER_INVOICE = id(902);

function invoiceRow(set: string, ref: string, amount: number): Row {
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
  };
}

function paymentProps(set: string, withBreakdown: boolean): Array<{ name: string; type?: string }> {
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
  const props = names.map((name) => ({
    name,
    ...(name === "Date" ? { type: "Edm.DateTime" } : name === "СуммаДокумента" ? { type: "Edm.Double" } : {}),
  }));
  if (withBreakdown)
    props.push({ name: SECTION, type: `Collection(StandardODATA.${set}_${SECTION}_RowType)` });
  return props;
}

function fixture(opts: {
  direction?: "out" | "in";
  invoices?: Row[];
  payments?: Row[];
  withBreakdown?: boolean;
  extraContracts?: Row[];
}) {
  const direction = opts.direction ?? "out";
  const paymentSet = direction === "out" ? OUT : IN;
  const invoiceSet = direction === "out" ? SUP : CUS;
  const store = baseStore();
  store[invoiceSet] = opts.invoices ?? [invoiceRow(invoiceSet, id(210), 1500)];
  store[paymentSet] = opts.payments ?? [];
  store.Catalog_ДоговорыКонтрагентов = [
    ...(store.Catalog_ДоговорыКонтрагентов ?? []),
    ...(opts.extraContracts ?? []),
  ];
  const entities: Record<
    string,
    {
      properties: Array<{ name: string; type?: string }>;
      navigations?: Array<{ name: string; toType: string; collection: boolean }>;
    }
  > = {
    [paymentSet]: { properties: paymentProps(paymentSet, opts.withBreakdown ?? true) },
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
  };
  if (opts.withBreakdown ?? true) {
    entities[paymentSet + "_" + SECTION] = {
      properties: [
        { name: "СчетНаОплату_Key" },
        { name: "ДоговорКонтрагента_Key" },
        { name: "СуммаПлатежа", type: "Edm.Double" },
      ],
      navigations: [
        { name: "СчетНаОплату", toType: "StandardODATA." + invoiceSet, collection: false },
        {
          name: "ДоговорКонтрагента",
          toType: "StandardODATA.Catalog_ДоговорыКонтрагентов",
          collection: false,
        },
      ],
    };
  }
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

const fullDraft = (invoiceId: string, invoiceSet: string, amount = 1500) => ({
  basisDocument: { id: invoiceId, entitySet: invoiceSet },
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  ВидОперации: invoiceSet === SUP ? "ОплатаПоставщику" : "ОплатаПокупателя",
  СуммаДокумента: amount,
});

it("fills the allocation row from a verified outgoing invoice", async () => {
  const { f, prepare, invoiceSet } = fixture({});
  const res = await prepare(fullDraft(id(210), invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const writeWith = (res.body as { writeWith: { args: Row; rest: { body: Row } } }).writeWith;
  expect(writeWith.args.fields).toMatchObject({
    ДокументОснование: id(210),
    ДокументОснование_Type: "StandardODATA." + invoiceSet,
  });
  const rows = writeWith.args.tables?.[SECTION] as Row[];
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    СчетНаОплату_Key: id(210),
    ДоговорКонтрагента_Key: CONTRACT,
    СуммаПлатежа: 1500,
  });
  expect((writeWith.rest.body.tables as Row)?.[SECTION]).toMatchObject(rows);
  expect(writeWith.rest.body).toMatchObject({
    ДокументОснование: id(210),
    ДокументОснование_Type: "StandardODATA." + invoiceSet,
  });
  const options = (res.body as { fieldOptions: Array<{ source: string; path: string }> }).fieldOptions;
  expect(options.filter((o) => o.source === "verified_basis").map((o) => o.path)).toEqual(
    expect.arrayContaining([
      "/draft/tables/" + SECTION + "/0/СчетНаОплату_Key",
      "/draft/tables/" + SECTION + "/0/ДоговорКонтрагента_Key",
    ]),
  );
  expect(f.posts).toHaveLength(0);
});

it("fills the allocation row from a verified incoming invoice", async () => {
  const { prepare, invoiceSet } = fixture({ direction: "in" });
  const res = await prepare(fullDraft(id(210), invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const writeWith = (res.body as { writeWith: { args: Row } }).writeWith;
  expect((writeWith.args.tables?.[SECTION] as Row[])[0]).toMatchObject({
    СчетНаОплату_Key: id(210),
    ДоговорКонтрагента_Key: CONTRACT,
    СуммаПлатежа: 1500,
  });
});

it("keeps the accountant partial amount instead of the invoice total", async () => {
  const { prepare, invoiceSet } = fixture({});
  const res = await prepare(fullDraft(id(210), invoiceSet, 500));
  expect(res.body).toMatchObject({ ready: true });
  const writeWith = (res.body as { writeWith: { args: Row } }).writeWith;
  expect(writeWith.args.fields).toMatchObject({ СуммаДокумента: 500 });
  expect((writeWith.args.tables?.[SECTION] as Row[])[0]).toMatchObject({
    СчетНаОплату_Key: id(210),
    СуммаПлатежа: 500,
  });
});

it("uses the explicit amount for a repeat payment without copying previous sums", async () => {
  const linked: Row = {
    Ref_Key: id(211),
    Number: "ПП-1",
    Date: "2026-10-14T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1000,
    ВидОперации: "ОплатаПоставщику",
    Posted: true,
    DeletionMark: false,
    ДокументОснование: id(210),
    ДокументОснование_Type: "StandardODATA." + SUP,
    [SECTION]: [],
  };
  const { prepare, invoiceSet } = fixture({ payments: [linked] });
  const res = await prepare({ ...fullDraft(id(210), invoiceSet, 500), prepareAnotherPayment: true });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const writeWith = (res.body as { writeWith: { args: Row } }).writeWith;
  const rows = writeWith.args.tables?.[SECTION] as Row[];
  expect(rows[0]).toMatchObject({ СчетНаОплату_Key: id(210), СуммаПлатежа: 500 });
  expect(JSON.stringify(writeWith)).not.toContain("1000");
});

it("does not replace an explicit contract with the invoice one", async () => {
  const { prepare, invoiceSet } = fixture({
    extraContracts: [
      {
        Ref_Key: OTHER_CONTRACT,
        Description: "Договор поставки",
        НомерДоговора: "77",
        ДатаДоговора: "2026-10-08T00:00:00",
        Owner_Key: BUYER,
        Организация_Key: ORG,
        ВидДоговора: "СПоставщиком",
        IsFolder: false,
        DeletionMark: false,
      },
    ],
  });
  const res = await prepare({ ...fullDraft(id(210), invoiceSet), ДоговорКонтрагента_Key: OTHER_CONTRACT });
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as { questions: Array<{ field: string }> }).questions;
  expect(questions.some((q) => q.field.includes("contract"))).toBe(true);
});

it("blocks when the operation kind is not an invoice payment", async () => {
  const { prepare, invoiceSet } = fixture({});
  const res = await prepare({ ...fullDraft(id(210), invoiceSet), ВидОперации: "ПеречислениеНалога" });
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as { questions: Array<{ field: string }> }).questions;
  expect(questions.some((q) => q.field === "operation")).toBe(true);
});

it("blocks when one explicit row points at another invoice", async () => {
  const { prepare, invoiceSet } = fixture({
    invoices: [invoiceRow(SUP, id(210), 1500), { ...invoiceRow(SUP, OTHER_INVOICE, 100) }],
  });
  const res = await prepare({
    ...fullDraft(id(210), invoiceSet),
    tables: { [SECTION]: [{ СчетНаОплату_Key: OTHER_INVOICE, СуммаПлатежа: 100 }] },
  });
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as { questions: Array<{ field: string }> }).questions;
  expect(questions.some((q) => q.field === "tables")).toBe(true);
});

it("keeps an explicit split over the same invoice without inventing links", async () => {
  const { prepare, invoiceSet } = fixture({});
  const res = await prepare({
    ...fullDraft(id(210), invoiceSet),
    tables: {
      [SECTION]: [
        { СчетНаОплату_Key: id(210), СуммаПлатежа: 1400 },
        { СчетНаОплату_Key: id(210), СуммаПлатежа: 100 },
      ],
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const writeWith = (res.body as { writeWith: { args: Row } }).writeWith;
  expect(writeWith.args.tables?.[SECTION]).toHaveLength(2);
});

it("asks for the amount when it is missing and prior payments exist", async () => {
  const linked: Row = {
    Ref_Key: id(211),
    Number: "ПП-1",
    Date: "2026-10-14T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1000,
    ВидОперации: "ОплатаПоставщику",
    Posted: true,
    DeletionMark: false,
    ДокументОснование: id(210),
    ДокументОснование_Type: "StandardODATA." + SUP,
    [SECTION]: [],
  };
  const { prepare, invoiceSet } = fixture({ payments: [linked] });
  const { СуммаДокумента: _omit, ...noAmount } = fullDraft(id(210), invoiceSet);
  const res = await prepare({ ...noAmount, prepareAnotherPayment: true });
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as { questions: Array<{ field: string }> }).questions;
  expect(questions.some((q) => q.field === "amount")).toBe(true);
});

it("asks for the amount when only the basis is given", async () => {
  const { prepare, invoiceSet } = fixture({});
  const { СуммаДокумента: _omit, ...noAmount } = fullDraft(id(210), invoiceSet);
  const res = await prepare(noAmount);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as { questions: Array<{ field: string }> }).questions;
  expect(questions.some((q) => q.field === "amount")).toBe(true);
});

it("asks instead of completing when the breakdown metadata is missing", async () => {
  const { prepare, invoiceSet } = fixture({ withBreakdown: false });
  const res = await prepare({ ...fullDraft(id(210), invoiceSet), prepareAnotherPayment: true });
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const questions = (res.body as { questions: Array<{ field: string }> }).questions;
  expect(questions.some((q) => q.field === "tables")).toBe(true);
});
