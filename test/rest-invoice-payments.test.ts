import { describe, expect, it, vi } from "vitest";
import { encode, decode } from "@toon-format/toon";
import { dispatch } from "../src/rest/router.js";
import { findPaymentsForInvoice } from "../src/core/linked-payments.js";
import { baseStore, fake1C, id, KZT, ORG, BUYER } from "./support/fake-1c.js";
import type { Store } from "./support/fake-1c.js";

const customerInvoice = "Document_СчетНаОплатуПокупателю";
const supplierInvoice = "Document_СчетНаОплатуПоставщика";
const incomingOrder = "Document_ПлатежноеПоручениеВходящее";
const incomingReceipt = "Document_ПлатежныйОрдерПоступлениеДенежныхСредств";
const outgoingOrder = "Document_ПлатежноеПоручениеИсходящее";
const outgoingReceipt = "Document_ПлатежныйОрдерСписаниеДенежныхСредств";
const section = "РасшифровкаПлатежа";
const ORG2 = id(501);
const CP2 = id(502);

function invoiceRow(n: number, no: string, extra: Record<string, unknown> = {}) {
  return {
    Ref_Key: id(n),
    DataVersion: "AAAAAAAAdyQ=",
    Number: no,
    Date: "2026-10-01T00:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1500,
    ...extra,
  };
}

function paymentRow(
  n: number,
  no: string,
  invoiceId: string,
  invoiceSet: string,
  opts: {
    via?: "header" | "line" | "none";
    posted?: boolean;
    deleted?: boolean;
    org?: string;
    cp?: string;
    amount?: number;
    operation?: string;
    incomingNumber?: string;
    extraLineInvoice?: string;
  } = {},
) {
  const {
    via = "header",
    posted = true,
    deleted = false,
    org = ORG,
    cp = BUYER,
    amount = 1500,
    operation = "ОплатаПокупателя",
    incomingNumber,
    extraLineInvoice,
  } = opts;
  const header =
    via === "header"
      ? { ДокументОснование: invoiceId, ДокументОснование_Type: "StandardODATA." + invoiceSet }
      : {};
  const lines =
    via === "line"
      ? [
          { СчетНаОплату_Key: invoiceId, СуммаПлатежа: 500 },
          ...(extraLineInvoice
            ? [{ СчетНаОплату_Key: extraLineInvoice, СуммаПлатежа: 1000 }]
            : []),
        ]
      : via === "none"
        ? [{ СчетНаОплату_Key: id(999), СуммаПлатежа: amount }]
        : [];
  return {
    Ref_Key: id(n),
    Number: no,
    Date: "2026-10-14T12:00:00",
    Posted: posted,
    DeletionMark: deleted,
    Организация_Key: org,
    Контрагент_Key: cp,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: amount,
    ВидОперации: operation,
    ...(incomingNumber ? { НомерВходящегоДокумента: incomingNumber } : {}),
    ...header,
    [section]: lines,
  };
}

function setup(direction: "in" | "out", storeExtra?: (store: Store) => void) {
  const invoiceSet = direction === "in" ? customerInvoice : supplierInvoice;
  const store = baseStore();
  store[invoiceSet] = [invoiceRow(210, "СЧ-001")];
  store.Catalog_Организации = [
    ...(store.Catalog_Организации ?? []),
    { Ref_Key: ORG2, Description: "Чужая", DeletionMark: false },
  ];
  if (direction === "in") {
    store[incomingOrder] = [
      paymentRow(211, "ПЛ-1", id(210), invoiceSet, { via: "header", incomingNumber: "ВХ-7" }),
      paymentRow(212, "ПЛ-2", id(210), invoiceSet, {
        via: "line",
        posted: false,
        extraLineInvoice: id(908),
      }),
    ];
    store[incomingReceipt] = [
      paymentRow(213, "ОР-1", id(210), invoiceSet, { via: "header", operation: "ОплатаПокупателя" }),
    ];
    store[outgoingOrder] = [paymentRow(214, "ЧУЖ-НАПР", id(210), invoiceSet, { via: "header" })];
  } else {
    store[outgoingOrder] = [
      paymentRow(211, "ПЛ-1", id(210), invoiceSet, { via: "header" }),
      paymentRow(212, "ПЛ-2", id(210), invoiceSet, { via: "line", extraLineInvoice: id(908) }),
    ];
    store[outgoingReceipt] = [
      paymentRow(213, "ОР-1", id(210), invoiceSet, { via: "header", operation: "ОплатаПоставщику" }),
    ];
    store[incomingOrder] = [paymentRow(214, "ЧУЖ-НАПР", id(210), invoiceSet, { via: "header" })];
  }
  // Шум: та же сумма без ссылки, удалённый, чужие организация/контрагент.
  const noiseSet = direction === "in" ? incomingOrder : outgoingOrder;
  store[noiseSet] = [
    ...(store[noiseSet] ?? []),
    { ...paymentRow(215, "ТА-ЖЕ-СУММА", id(888), invoiceSet, { via: "header" }), Number: "ТА-ЖЕ-СУММА" },
    paymentRow(216, "УДАЛЁН", id(210), invoiceSet, { via: "header", deleted: true }),
    paymentRow(217, "ЧУЖ-ОРГ", id(210), invoiceSet, { via: "header", org: ORG2 }),
    paymentRow(218, "ЧУЖ-КП", id(210), invoiceSet, { via: "header", cp: CP2 }),
  ];
  storeExtra?.(store);
  const f = fake1C({ store });
  return { f, store, invoiceSet };
}

describe("invoice -> payments enrichment", () => {
  it("customer invoice card returns incoming orders and receipts with exact links", async () => {
    const { f } = setup("in");
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: `/v1/documents/customer-invoices/${id(210)}` },
    );
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    const payments = body.linkedPayments as Array<Record<string, unknown>>;
    expect(body.linkedPaymentCheck).toMatchObject({
      status: "found",
      complete: true,
      needsChoice: false,
      settlementVerified: false,
    });
    expect(payments.map((p) => p.number).sort()).toEqual(["ОР-1", "ПЛ-1", "ПЛ-2"]);
    for (const p of payments) {
      expect(p).toMatchObject({ basisRef: id(210), basisType: customerInvoice, deleted: false });
      expect(typeof p.number).toBe("string");
      expect(typeof p.date).toBe("string");
      expect(typeof p.amount).toBe("number");
      expect(typeof p.posted).toBe("boolean");
      expect(Array.isArray(p.matchReasons)).toBe(true);
      expect((p.matchReasons as unknown[]).length).toBeGreaterThan(0);
    }
    const byNumber = new Map(payments.map((p) => [p.number, p]));
    expect(byNumber.get("ПЛ-1")).toMatchObject({
      entitySet: incomingOrder,
      operation: "ОплатаПокупателя",
      incomingNumber: "ВХ-7",
      matchedRowCount: 0,
    });
    expect(byNumber.get("ПЛ-2")).toMatchObject({ posted: false, matchedRowCount: 1, matchedAmount: 500 });
    expect(byNumber.get("ОР-1")).toMatchObject({ entitySet: incomingReceipt });
    // Направление не перепутано: исходящих платежей и шума нет.
    expect(payments.some((p) => p.entitySet === outgoingOrder)).toBe(false);
    expect(payments.some((p) => ["ТА-ЖЕ-СУММА", "УДАЛЁН", "ЧУЖ-ОРГ", "ЧУЖ-КП"].includes(p.number as string))).toBe(
      false,
    );
    const check = body.linkedPaymentCheck as Record<string, unknown>;
    expect(check.explanation as string).toMatch(/поручение/i);
    expect(check.explanation as string).not.toMatch(/зачисление подтверждено|списание подтверждено/i);
    const scope = check.scope as Record<string, unknown>;
    expect(scope.searchedEntitySets as string[]).toEqual(
      expect.arrayContaining([incomingOrder, incomingReceipt]),
    );
    expect(scope.searchedEntitySets as string[]).not.toContain(outgoingOrder);
    expect(f.posts).toHaveLength(0);
  });

  it("supplier invoice card returns outgoing payments, not incoming", async () => {
    const { f } = setup("out");
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: `/v1/documents/supplier-invoices/${id(210)}` },
    );
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    const payments = body.linkedPayments as Array<Record<string, unknown>>;
    expect(body.linkedPaymentCheck).toMatchObject({ status: "found", complete: true });
    expect(payments.map((p) => p.number).sort()).toEqual(["ОР-1", "ПЛ-1", "ПЛ-2"]);
    expect(payments.every((p) => p.basisType === supplierInvoice)).toBe(true);
    expect(payments.some((p) => p.entitySet === incomingOrder)).toBe(false);
    expect(byOp(payments, "ОплатаПоставщику")).toBe(true);
    expect(f.posts).toHaveLength(0);
    function byOp(rows: Array<Record<string, unknown>>, op: string) {
      return rows.some((r) => r.operation === op);
    }
  });

  it("point lookup by exact number enriches, broad list and fields projection do not", async () => {
    const { f } = setup("in");
    const point = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: "/v1/documents/customer-invoices", query: { number: "СЧ-001" } },
    );
    expect(point.status).toBe(200);
    expect((point.body as Record<string, unknown>).linkedPaymentCheck).toMatchObject({ status: "found" });
    expect(((point.body as Record<string, unknown>).linkedPayments as unknown[]).length).toBe(3);

    // Широкий список: второй счёт, чтение без точечного фильтра — без обогащения.
    const { f: f2 } = setup("in");
    (f2.store[customerInvoice] as unknown[]).push(invoiceRow(220, "СЧ-002"));
    const broad = await dispatch(
      { conn: f2.conn, channel: "http" },
      { method: "GET", path: "/v1/documents/customer-invoices" },
    );
    expect(broad.status).toBe(200);
    expect((broad.body as Record<string, unknown>)).not.toHaveProperty("linkedPayments");
    expect((broad.body as Record<string, unknown>)).not.toHaveProperty("linkedPaymentCheck");

    const projected = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: `/v1/documents/customer-invoices/${id(210)}`, query: { fields: "Number,Date" } },
    );
    expect(projected.status).toBe(200);
    expect((projected.body as Record<string, unknown>)).not.toHaveProperty("linkedPayments");
  });

  it("does not issue payment reads on broad lists", async () => {
    const { f } = setup("in");
    (f.store[customerInvoice] as unknown[]).push(invoiceRow(220, "СЧ-002"));
    const seen: string[] = [];
    const raw = f.conn.client.getCollection.bind(f.conn.client);
    vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path: string, ...args: unknown[]) => {
      if (path.startsWith(incomingOrder) || path.startsWith(incomingReceipt)) seen.push(path);
      return raw(path, ...(args as []));
    });
    const broad = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: "/v1/documents/customer-invoices" },
    );
    expect(broad.status).toBe(200);
    expect(seen).toHaveLength(0);
    expect(f.posts).toHaveLength(0);
  });

  it("broken breakdown row marks the check incomplete but keeps exact links", async () => {
    const { f } = setup("in", (store) => {
      (store[incomingOrder] as Record<string, unknown>[]).push({
        Ref_Key: id(219),
        Number: "БИТАЯ",
        Date: "2026-10-15T12:00:00",
        Posted: true,
        DeletionMark: false,
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        СуммаДокумента: 100,
        ВидОперации: "ОплатаПокупателя",
        // Без шапочного основания и без расшифровки: возможную ссылку ни подтвердить,
        // ни исключить нельзя — неполноту скрывать нельзя.
      });
    });
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: `/v1/documents/customer-invoices/${id(210)}` },
    );
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.linkedPaymentCheck).toMatchObject({ status: "found", complete: false });
    expect(((body.linkedPayments as unknown[]).length)).toBe(3);
  });

  it("partial backend failure is reported as incomplete, card still reads", async () => {
    const { f } = setup("in");
    f.failGetOn((path) =>
      path.startsWith(incomingOrder) || path.startsWith(incomingReceipt)
        ? new Error("1C timeout")
        : undefined,
    );
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: `/v1/documents/customer-invoices/${id(210)}` },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      linkedPayments: [],
      linkedPaymentCheck: { status: "incomplete", complete: false, settlementVerified: false },
    });
  });

  it("single-set failure keeps verified payments but marks scope incomplete", async () => {
    const { f } = setup("in");
    f.failGetOn((path) => (path.startsWith(incomingOrder) ? new Error("1C timeout") : undefined));
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: `/v1/documents/customer-invoices/${id(210)}` },
    );
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.linkedPaymentCheck).toMatchObject({
      status: "found",
      complete: false,
      settlementVerified: false,
    });
    expect((body.linkedPayments as Array<Record<string, unknown>>).map((p) => p.number)).toEqual(["ОР-1"]);
  });

  it("foreign organization header hides linked payments", async () => {
    const { f } = setup("in");
    const res = await dispatch(
      { conn: f.conn, channel: "http", organizationHeader: ORG2 },
      { method: "GET", path: `/v1/documents/customer-invoices/${id(210)}` },
    );
    expect(res.status).toBe(200);
    expect((res.body as Record<string, unknown>)).not.toHaveProperty("linkedPayments");
  });

  it("linked payload is TOON-lossless plain JSON", async () => {
    const { f } = setup("in");
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: `/v1/documents/customer-invoices/${id(210)}` },
    );
    const body = res.body as Record<string, unknown>;
    const payload = { linkedPayments: body.linkedPayments, linkedPaymentCheck: body.linkedPaymentCheck };
    const text = encode(payload);
    expect(decode(Buffer.from(text).toString("utf8"), { strict: true })).toStrictEqual(payload);
  });

  it("unit: split lines with different invoices count only matching rows", async () => {
    const { f } = setup("in");
    const found = await findPaymentsForInvoice(f.conn, customerInvoice, {
      id: id(210),
      organization: ORG,
      counterparty: BUYER,
    });
    const split = found?.linkedPayments.find((p) => p.number === "ПЛ-2");
    expect(split).toMatchObject({ matchedRowCount: 1, matchedAmount: 500, posted: false });
  });

  it("unit: metadata without header pair still finds line links", async () => {
    const { f, store } = setup("in");
    const headerless = Object.fromEntries(
      Object.entries(store[incomingOrder]![0]!).filter(
        ([k]) => k !== "ДокументОснование" && k !== "ДокументОснование_Type",
      ),
    );
    const limited = fake1C({
      store: {
        ...store,
        [incomingOrder]: [
          headerless,
          ...(store[incomingOrder] ?? []).slice(1),
        ],
      },
      entities: {
        [incomingOrder]: {
          properties: [
            "Ref_Key",
            "Number",
            "Date",
            "Posted",
            "DeletionMark",
            "Организация_Key",
            "Контрагент_Key",
            "СуммаДокумента",
            "ВалютаДокумента_Key",
            section,
          ].map((name) => ({ name })),
        },
      },
    });
    void f;
    const found = await findPaymentsForInvoice(limited.conn, customerInvoice, {
      id: id(210),
      organization: ORG,
      counterparty: BUYER,
    });
    // Заголовок неопубликован: шапочная связь недоступна, строчная остаётся точной.
    expect(found?.linkedPayments.some((p) => p.number === "ПЛ-2")).toBe(true);
    expect(found?.linkedPayments.some((p) => p.number === "ПЛ-1")).toBe(false);
    expect(found?.linkedPaymentCheck.complete).toBe(true);
  });

  it("unit: metadata without breakdown still finds header links", async () => {
    const { store } = setup("in");
    const limited = fake1C({
      store,
      entities: {
        [incomingOrder]: {
          properties: [
            "Ref_Key",
            "Number",
            "Date",
            "Posted",
            "DeletionMark",
            "Организация_Key",
            "Контрагент_Key",
            "СуммаДокумента",
            "ВалютаДокумента_Key",
            "ДокументОснование",
            "ДокументОснование_Type",
          ].map((name) => ({ name })),
        },
      },
    });
    const found = await findPaymentsForInvoice(limited.conn, customerInvoice, {
      id: id(210),
      organization: ORG,
      counterparty: BUYER,
    });
    expect(found?.linkedPayments.some((p) => p.number === "ПЛ-1")).toBe(true);
  });
});
