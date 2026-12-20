import { expect, it } from "vitest";
import { assessInvoiceVat, type InvoiceVatRequest } from "../src/core/prepare/invoice-vat-evidence.js";
import type { BasisDocument } from "../src/core/prepare/linked-documents.js";

const RATE = "11111111-1111-1111-1111-111111111111";
const OTHER_RATE = "22222222-2222-2222-2222-222222222222";
const INVOICE = "33333333-3333-3333-3333-333333333333";

function basis(over: Partial<BasisDocument> = {}): BasisDocument {
  return {
    id: INVOICE,
    entitySet: "Document_СчетНаОплатуПоставщика",
    resource: "supplier-invoices",
    path: "/v1/documents/supplier-invoices/" + INVOICE,
    title: "Счёт поставщика",
    number: "7",
    date: "2026-10-01T00:00:00",
    amount: 1500,
    vat: 180,
    vatComplete: true,
    organizationRef: "44444444-4444-4444-4444-444444444444",
    currencyRef: "55555555-5555-5555-5555-555555555555",
    posted: true,
    deleted: false,
    sourceFields: ["ДокументОснование"],
    sourceTyped: true,
    asReference: false,
    lineCount: 2,
    tablesRead: ["Товары"],
    ...over,
  };
}

function req(over: Partial<InvoiceVatRequest> = {}): InvoiceVatRequest {
  return {
    document: basis(),
    basisCount: 1,
    check: { status: "found", complete: true },
    expectedOperation: "ОплатаПоставщику",
    operation: "ОплатаПоставщику",
    paymentAmount: 1500,
    rowAmount: undefined,
    currencyMatch: true,
    explicitRateRef: undefined,
    explicitAmount: undefined,
    invoiceLines: [{ СтавкаНДС_Key: RATE }, { СтавкаНДС_Key: RATE }],
    publishedRateRefs: new Set([RATE]),
    rateColumn: { path: "/draft/tables/РасшифровкаПлатежа/0/СтавкаНДС_Key", kind: "reference" },
    amountColumn: { path: "/draft/tables/РасшифровкаПлатежа/0/СуммаНДС", kind: "decimal" },
    invoiceLabel: "№ 7 от 2026-10-01",
    ...over,
  };
}

it("предлагает ставку и сумму только при полном совпадении", () => {
  const res = assessInvoiceVat(req());
  expect(res.withheld).toEqual([]);
  expect(res.hints).toHaveLength(2);
  const byPath = new Map(res.hints.map((h) => [h.path, h]));
  expect(byPath.get("/draft/tables/РасшифровкаПлатежа/0/СтавкаНДС_Key")).toMatchObject({
    value: RATE,
    source: "verified_basis",
  });
  expect(byPath.get("/draft/tables/РасшифровкаПлатежа/0/СуммаНДС")).toMatchObject({
    value: "180.00",
    source: "verified_basis",
  });
  // Подписи честно отличают НДС счёта от НДС платежа.
  for (const hint of res.hints) expect(hint.label).toMatch(/сч[её]т/i);
  expect(res.notes).toHaveLength(1);
  expect(res.notes[0]).toMatch(/не значение строки платежа/);
});

it("не выдумывает значение суммы: точное равенство до копеек", () => {
  const res = assessInvoiceVat(req({ paymentAmount: 180, document: basis({ vat: 21.6 }) }));
  expect(res.hints).toEqual([]);
  expect(res.withheld.map((w) => w.code)).toContain("partial-payment");
  // Причина частичной оплаты объясняется, блокировки нет.
  expect(res.notes).toHaveLength(1);
  expect(res.notes[0]).toMatch(/частичн/);
});

it("совпадение 1500 и 1500.00 считается полным", () => {
  const res = assessInvoiceVat(req({ paymentAmount: 1500.0, document: basis({ amount: 1500, vat: 180 }) }));
  expect(res.hints).toHaveLength(2);
});

it("трёхзначные копейки — недоказанная сумма, без предположений", () => {
  const res = assessInvoiceVat(req({ paymentAmount: 1500.005 }));
  expect(res.hints).toEqual([]);
  expect(res.withheld.map((w) => w.code)).toContain("amount-unknown");
  expect(res.notes).toEqual([]);
});

it("несколько ставок: сумма возможна, ставка — нет", () => {
  const res = assessInvoiceVat(
    req({ invoiceLines: [{ СтавкаНДС_Key: RATE }, { СтавкаНДС_Key: OTHER_RATE }] }),
  );
  expect(res.hints).toHaveLength(1);
  expect(res.hints[0]!.path).toMatch(/СуммаНДС/);
  expect(res.withheld.map((w) => w.code)).toContain("multi-rate");
});

it("без доказательства из справочника ставка не предлагается", () => {
  const res = assessInvoiceVat(req({ publishedRateRefs: undefined }));
  expect(res.hints).toHaveLength(1);
  expect(res.hints[0]!.path).toMatch(/СуммаНДС/);
  expect(res.withheld.map((w) => w.code)).toContain("rate-unverified");
});

it("ставка вне справочника не предлагается", () => {
  const res = assessInvoiceVat(req({ publishedRateRefs: new Set([OTHER_RATE]) }));
  expect(res.withheld.map((w) => w.code)).toContain("rate-unpublished");
  expect(res.hints).toHaveLength(1);
});

it("неполные строки счёта: ставка скрыта, сумма цела", () => {
  const res = assessInvoiceVat(req({ invoiceLines: [{ СтавкаНДС_Key: RATE }, {}] }));
  expect(res.withheld.map((w) => w.code)).toContain("rates-incomplete");
  expect(res.hints).toHaveLength(1);
});

it("нет строк — только сумма по шапке", () => {
  const res = assessInvoiceVat(req({ invoiceLines: undefined }));
  expect(res.withheld.map((w) => w.code)).toContain("rates-unknown");
  expect(res.hints).toHaveLength(1);
  expect(res.hints[0]).toMatchObject({ value: "180.00" });
});

it("непроведённый счёт — только справка", () => {
  const res = assessInvoiceVat(req({ document: basis({ posted: false, asReference: true }) }));
  expect(res).toMatchObject({ hints: [], notes: [] });
  expect(res.withheld.map((w) => w.code)).toContain("invoice-unposted");
});

it("неполный НДС — тишина без блокировки", () => {
  const res = assessInvoiceVat(req({ document: basis({ vat: undefined, vatComplete: false }) }));
  expect(res).toMatchObject({ hints: [], notes: [] });
  expect(res.withheld.map((w) => w.code)).toContain("vat-incomplete");
});

it("несколько оснований — без предположений", () => {
  const res = assessInvoiceVat(req({ basisCount: 2 }));
  expect(res).toMatchObject({ hints: [], notes: [] });
  expect(res.withheld.map((w) => w.code)).toContain("ambiguous-basis");
});

it("другая операция или валюта — без подсказок", () => {
  expect(assessInvoiceVat(req({ operation: "Прочее" })).withheld.map((w) => w.code)).toContain(
    "non-invoice-operation",
  );
  expect(assessInvoiceVat(req({ currencyMatch: false })).withheld.map((w) => w.code)).toContain(
    "currency-mismatch",
  );
  expect(assessInvoiceVat(req({ operation: undefined })).hints).toEqual([]);
});

it("явные значения строки важнее счёта", () => {
  const rate = assessInvoiceVat(req({ explicitRateRef: OTHER_RATE }));
  expect(rate.hints).toHaveLength(1);
  expect(rate.hints[0]!.path).toMatch(/СуммаНДС/);
  expect(rate.withheld.map((w) => w.code)).toContain("explicit-rate-wins");
  const amount = assessInvoiceVat(req({ explicitAmount: 100 }));
  expect(amount.hints).toHaveLength(1);
  expect(amount.hints[0]!.path).toMatch(/СтавкаНДС/);
  expect(amount.withheld.map((w) => w.code)).toContain("explicit-amount-wins");
});

it("нет колонок или чужой тип — честная причина вместо значения", () => {
  const noCols = assessInvoiceVat(req({ rateColumn: undefined, amountColumn: undefined }));
  expect(noCols).toMatchObject({ hints: [], notes: [] });
  expect(noCols.withheld.map((w) => w.code)).toEqual(
    expect.arrayContaining(["no-rate-column", "no-amount-column"]),
  );
  const badKinds = assessInvoiceVat(
    req({
      rateColumn: { path: "/draft/tables/РасшифровкаПлатежа/0/СтавкаНДС_Key", kind: "string" },
      amountColumn: { path: "/draft/tables/РасшифровкаПлатежа/0/СуммаНДС", kind: "string" },
    }),
  );
  expect(badKinds.hints).toEqual([]);
  expect(badKinds.withheld.map((w) => w.code)).toEqual(
    expect.arrayContaining(["incompatible-rate-column", "incompatible-amount-column"]),
  );
});

it("неподтверждённый подбор — тишина", () => {
  for (const check of [
    { status: "partial", complete: false },
    { status: "unverified", complete: false },
    { status: "found", complete: false },
  ] as const) {
    const res = assessInvoiceVat(req({ check, document: basis() }));
    expect(res).toMatchObject({ hints: [], notes: [] });
    expect(res.withheld.map((w) => w.code)).toContain("basis-unproven");
  }
});

it("сумма переплаты не выдаётся за НДС счёта", () => {
  const res = assessInvoiceVat(req({ paymentAmount: 2000 }));
  expect(res.hints).toEqual([]);
  expect(res.withheld.map((w) => w.code)).toContain("amount-mismatch");
});

it("результат никогда не содержит инструкций записи", () => {
  const res = assessInvoiceVat(req());
  expect(JSON.stringify(res)).not.toMatch(/writeWith|resolvedFields|blocked/i);
  // Входной запрос не мутируется.
  const input = req();
  const snapshot = JSON.stringify(input);
  assessInvoiceVat(input);
  expect(JSON.stringify(input)).toBe(snapshot);
});

it("does not treat the first allocation as the complete payment or round a malformed amount", () => {
  expect(assessInvoiceVat(req({ paymentAmount: 2500, rowAmount: 1500 })).hints).toEqual([]);
  expect(assessInvoiceVat(req({ rowAmount: 1500.001 })).hints).toEqual([]);
  expect(assessInvoiceVat(req({ document: basis({ vat: 180.005 }) })).hints).toEqual([]);
  expect(assessInvoiceVat(req({ document: basis({ vat: 1501 }) })).hints).toEqual([]);
});
