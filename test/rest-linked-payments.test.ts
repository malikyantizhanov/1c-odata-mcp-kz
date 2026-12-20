import { expect, it, vi } from "vitest";
import { findLinkedPayments } from "../src/core/linked-payments.js";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BUYER, fake1C, id, KZT, ORG } from "./support/fake-1c.js";

const supplierInvoice = "Document_СчетНаОплатуПоставщика";
const customerInvoice = "Document_СчетНаОплатуПокупателю";
const outgoing = "Document_ПлатежноеПоручениеИсходящее";
const incoming = "Document_ПлатежноеПоручениеВходящее";
const section = "РасшифровкаПлатежа";
const invoice = {
  Ref_Key: id(210),
  Number: "Уч-258",
  Date: "2026-10-01T00:00:00",
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  DeletionMark: false,
  СуммаДокумента: 1500,
};

function fixture(inbound = false, source = invoice) {
  const invoiceSet = inbound ? customerInvoice : supplierInvoice;
  const paymentSet = inbound ? incoming : outgoing;
  const store = baseStore();
  store[invoiceSet] = [source];
  const funds = {
    Date: "2026-10-14T12:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1500,
    DeletionMark: false,
    Posted: true,
  };
  const header = {
    ...funds,
    Ref_Key: id(211),
    Number: "Уч-511",
    ДокументОснование: invoice.Ref_Key,
    ДокументОснование_Type: "StandardODATA." + invoiceSet,
    [section]: [],
  };
  const split = {
    ...funds,
    Ref_Key: id(212),
    Number: "Уч-512",
    Posted: false,
    [section]: [
      { СчетНаОплату_Key: invoice.Ref_Key, СуммаПлатежа: 500 },
      { СчетНаОплату_Key: id(908), СуммаПлатежа: 1000 },
    ],
  };
  store[paymentSet] = [header, split];
  const f = fake1C({ store });
  const raw = f.conn.client.getCollection.bind(f.conn.client);
  const calls: URL[] = [];
  let crowded = false;
  let contradictory = false;
  vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path, ...args) => {
    if (!path.startsWith(paymentSet)) return raw(path, ...args);
    const url = new URL(path, "http://synthetic.invalid");
    const filter = url.searchParams.get("$filter") ?? "";
    if (!filter.includes(BUYER)) return raw(path, ...args);
    calls.push(url);
    if (crowded)
      return {
        value: [
          ...Array.from({ length: 118 }, (_, index) => ({
            ...header,
            Ref_Key: id(1000 + index),
            ДокументОснование: id(970),
          })),
          header,
          split,
        ],
        "odata.nextLink": "unread-page",
      };
    // Include wrong rows deliberately, to exercise the mandatory readback check.
    return {
      value: [
        header,
        split,
        { ...header, Ref_Key: id(213), Number: "Другая организация", Организация_Key: id(999) },
        {
          ...header,
          Ref_Key: id(214),
          Number: "Другой тип",
          ДокументОснование_Type: "StandardODATA." + (inbound ? supplierInvoice : customerInvoice),
        },
        { ...header, Ref_Key: id(215), Number: "Та же сумма", ДокументОснование: id(888) },
        { ...header, Ref_Key: id(216), Number: "Удалён", DeletionMark: true },
        ...(contradictory
          ? [
              { ...header, DeletionMark: true },
              { ...split, DeletionMark: undefined },
            ]
          : []),
      ],
    };
  });
  return {
    f,
    calls,
    invoiceSet,
    paymentSet,
    crowded: () => {
      crowded = true;
    },
    contradictory: () => {
      contradictory = true;
    },
  };
}

it.each([false, true])(
  "checks typed header and split payment rows for inbound=%s without a bank account",
  async (inbound) => {
    const { f, calls, paymentSet } = fixture(inbound);
    const result = await findLinkedPayments(f.conn, paymentSet, ORG, {
      basis: invoice.Ref_Key,
      counterparty: BUYER,
    });
    expect(result?.linkedPaymentCheck).toMatchObject({
      status: "found",
      complete: true,
      needsChoice: true,
      settlementVerified: false,
    });
    expect(result?.linkedPayments).toMatchObject([
      {
        id: id(211),
        number: "Уч-511",
        date: "2026-10-14T12:00:00",
        posted: true,
        amount: 1500,
        currencyRef: KZT,
        matchedRowCount: 0,
      },
      { id: id(212), number: "Уч-512", posted: false, amount: 1500, matchedAmount: 500, matchedRowCount: 1 },
    ]);
    expect(calls).toHaveLength(1);
    for (const call of calls) {
      expect(call.searchParams.get("$filter")).toContain(ORG);
      expect(call.searchParams.get("$filter")).toContain(BUYER);
      expect(call.searchParams.get("$filter")).not.toMatch(/cast|any|СуммаДокумента/);
      expect(call.searchParams.get("$orderby")).toBe("Date desc, Ref_Key asc");
      expect(call.searchParams.get("$top")).toBe("120");
    }
    expect(f.posts).toHaveLength(0);
  },
);

it("examines links after the 100th row and marks the bounded scan as incomplete", async () => {
  const { f, calls, paymentSet, crowded } = fixture();
  crowded();
  const result = await findLinkedPayments(f.conn, paymentSet, ORG, { basis: invoice.Ref_Key });
  expect(result?.linkedPayments.map((payment) => payment.id)).toEqual([id(211), id(212)]);
  expect(result?.linkedPaymentCheck).toMatchObject({
    status: "found",
    complete: false,
    scope: { searchedEntitySets: [paymentSet], examined: 120, maxCandidatesPerSet: 120 },
  });
  expect(calls).toHaveLength(1);
});

it("does not show linked payments with conflicting or missing deletion marks for the same reference", async () => {
  const { f, calls, paymentSet, contradictory } = fixture();
  contradictory();
  const result = await findLinkedPayments(f.conn, paymentSet, ORG, { basis: invoice.Ref_Key });
  expect(result).toMatchObject({
    linkedPayments: [],
    linkedPaymentCheck: { status: "incomplete", complete: false },
  });
  expect(calls[0]?.searchParams.get("$filter")).toContain("DeletionMark eq false");
});

it.each([
  { basis: invoice.Ref_Key, counterparty: id(987) },
  { basis: invoice.Ref_Key, ДокументОснование: id(987) },
  { basis: invoice.Ref_Key, ДокументОснование_Type: "StandardODATA." + customerInvoice },
])("does not search payments when the invoice context conflicts", async (draft) => {
  const { f, calls, paymentSet } = fixture();
  const result = await findLinkedPayments(f.conn, paymentSet, ORG, draft);
  expect(result?.linkedPaymentCheck.status).toBe("unverified_basis");
  expect(calls).toHaveLength(0);
});

it("keeps exact links separate from prepare and allows a new preview only after an explicit decision", async () => {
  const { f } = fixture();
  const prepare = (draft: Record<string, unknown>, action = "create") =>
    dispatch(
      { conn: f.conn, channel: "http" },
      {
        method: "POST",
        path: "/v1/prepare",
        body: {
          target: "payment-orders-outgoing",
          organization: ORG,
          action,
          ...(action === "copy" ? { id: id(211) } : {}),
          draft,
        },
      },
    );
  const draft = { basis: invoice.Ref_Key, counterparty: BUYER, amount: 1500, currency: "KZT" };
  const first = await prepare(draft);
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(first.body).toMatchObject({
    ready: false,
    paymentHistory: { status: "insufficient_context" },
    linkedPaymentCheck: { status: "found", needsChoice: true },
    linkedPayments: [
      expect.objectContaining({ number: "Уч-511" }),
      expect.objectContaining({ number: "Уч-512" }),
    ],
    questions: expect.arrayContaining([expect.objectContaining({ field: "linkedPayments" })]),
  });
  expect((first.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  for (const basisDocument of [invoice.Ref_Key, { id: invoice.Ref_Key, entitySet: supplierInvoice }]) {
    const viaAlias = await prepare({ counterparty: BUYER, amount: 1500, currency: "KZT", basisDocument });
    expect(viaAlias.body).toMatchObject({
      ready: false,
      linkedPaymentCheck: { status: "found", needsChoice: true },
    });
    expect(viaAlias.body).not.toHaveProperty("writeWith");
  }
  const conflict = await prepare({ ...draft, basisDocument: id(999) });
  expect(conflict.body).toMatchObject({
    ready: false,
    validationIssues: [expect.objectContaining({ code: "conflict" })],
  });
  const chosen = await prepare({ ...draft, prepareAnotherPayment: true });
  expect(chosen.body).toMatchObject({ linkedPaymentCheck: { needsChoice: false } });
  expect(
    (chosen.body as { questions: Array<{ field: string }> }).questions.some(
      (q) => q.field === "linkedPayments",
    ),
  ).toBe(false);
  expect(JSON.stringify((chosen.body as { writeWith?: unknown }).writeWith) ?? "").not.toMatch(
    /prepareAnotherPayment|linkedPayments|Уч-511/,
  );
  expect(await prepare({}, "copy")).not.toHaveProperty("body.linkedPayments");
  expect(f.posts).toHaveLength(0);
});

it.each([
  [outgoing, "Document_ПоступлениеТоваровУслуг"],
  [incoming, "Document_РеализацияТоваровУслуг"],
])(
  "does not ask for an invoice when the explicit payment basis is a delivery document",
  async (target, basis) => {
    const { f } = fixture(target === incoming);
    const calls = vi.spyOn(f.conn.client, "getCollection");
    const result = await findLinkedPayments(f.conn, target, ORG, {
      ДокументОснование: id(511),
      ДокументОснование_Type: "StandardODATA." + basis,
    });
    expect(result).toBeUndefined();
    expect(calls).not.toHaveBeenCalled();
  },
);

it("выбор только основания возвращает точную карточку без повторного чтения и без обещания оплаты", async () => {
  const { f } = fixture(true, { ...invoice, ВалютаДокумента_Key: KZT, Posted: false, СуммаНДС: 120 });
  const res = await dispatch(
    { conn: f.conn, channel: "http" },
    {
      method: "POST",
      path: "/v1/prepare",
      body: {
        target: "payment-orders-incoming",
        organization: ORG,
        date: "2026-11-14",
        draft: { basisDocument: { id: invoice.Ref_Key, entitySet: customerInvoice } },
      },
    },
  );
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({
    ready: false,
    linkedPaymentCheck: { status: "found", settlementVerified: false },
    basisDocuments: [
      {
        id: invoice.Ref_Key,
        posted: false,
        deleted: false,
        organizationRef: ORG,
        asReference: true,
        vatComplete: true,
        vat: 120,
      },
    ],
    basisCheck: { status: "found", complete: true },
  });
  expect(f.gets.filter((u) => u.startsWith(customerInvoice))).toHaveLength(1);
  expect(f.posts).toHaveLength(0);
});
