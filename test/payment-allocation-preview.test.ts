import { describe, expect, it } from "vitest";
import { paymentAllocationPreview } from "../src/core/payment-allocation-preview.js";
import { paymentCopyDraft } from "../src/core/source-payment.js";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BANK_ACC, BUYER, CONTRACT, fake1C, id, KZT, ORG, type Row } from "./support/fake-1c.js";

const section = "РасшифровкаПлатежа";
const usd = id(42);
const sourceRef = id(80);

const oneToOneRow: Row = {
  LineNumber: 1,
  СуммаПлатежа: 150,
  СуммаВзаиморасчетов: 150,
  КурсВзаиморасчетов: 1,
  КратностьВзаиморасчетов: 1,
  СуммаНДС: 0,
  ДоговорКонтрагента_Key: CONTRACT,
};

function sourceDoc(header: Row = {}, rows: Row[] = [oneToOneRow]): Row {
  return {
    Ref_Key: sourceRef,
    Number: "16",
    Date: "2026-10-10T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    СуммаДокумента: 150,
    ВидОперации: "ОплатаПоставщику",
    СчетОрганизации_Key: BANK_ACC,
    ВалютаДокумента_Key: KZT,
    НазначениеПлатежа: "Учебный платёж",
    Posted: true,
    DeletionMark: false,
    [section]: rows,
    ...header,
  };
}

function fixture(entitySet: string, older: Row) {
  const store = baseStore();
  store[entitySet] = [older];
  const f = fake1C({
    store,
    entities: {
      [entitySet]: {
        navigations: [],
        properties: Object.entries(older).map(([name, value]) => ({
          name,
          type:
            name === "Date"
              ? "Edm.DateTime"
              : name.endsWith("_Key")
                ? "Edm.Guid"
                : typeof value === "boolean"
                  ? "Edm.Boolean"
                  : typeof value === "number"
                    ? "Edm.Double"
                    : "Edm.String",
        })),
      },
    },
  });
  return {
    ...f,
    prepare: (body: unknown) =>
      dispatch({ conn: f.conn, channel: "http" }, { method: "POST", path: "/v1/prepare", body }),
  };
}

describe("paymentCopyDraft table normalization", () => {
  it("accepts the explicit allocation table and strips it", () => {
    const source = sourceDoc();
    const result = paymentCopyDraft(source, {
      amount: 260.35,
      lines: [{ table: "РасшифровкаПлатежа", lineNumber: 1, fields: { СуммаПлатежа: 260.35 } }],
    });
    expect(result).toEqual({
      draft: {
        fields: { СуммаДокумента: 260.35 },
        lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 260.35 } }],
      },
    });
  });

  it("accepts the explicit table on amount-form lines", () => {
    const source = sourceDoc();
    const result = paymentCopyDraft(source, {
      amount: 260.35,
      lines: [{ table: "РасшифровкаПлатежа", amount: 260.35 }],
    });
    expect(result).toEqual({
      draft: {
        fields: { СуммаДокумента: 260.35 },
        lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 260.35 } }],
      },
    });
  });

  it("rejects foreign tables with the established message", () => {
    const source = sourceDoc();
    const result = paymentCopyDraft(source, {
      lines: [{ table: "Товары", lineNumber: 1, fields: { Сумма: 10 } }],
    });
    expect(result).toEqual({
      field: "lines",
      issue: expect.stringContaining("Правки строки передавайте в fields"),
    });
  });

  it("rejects the allocation table when the row is ambiguous", () => {
    const source = sourceDoc({}, [
      { LineNumber: 2, СуммаПлатежа: 70 },
      { LineNumber: 5, СуммаПлатежа: 80 },
    ]);
    const result = paymentCopyDraft(source, {
      amount: 300,
      lines: [{ table: "РасшифровкаПлатежа", fields: { СуммаПлатежа: 300 } }],
    });
    expect(result).toEqual({
      field: "lines",
      issue: expect.stringContaining("Правки строки передавайте в fields"),
    });
  });

  it("keeps rejecting other unknown keys alongside a proven table", () => {
    const source = sourceDoc();
    const result = paymentCopyDraft(source, {
      lines: [{ table: "РасшифровкаПлатежа", lineNumber: 1, junk: 1, fields: {} }],
    });
    expect(result).toEqual({
      field: "lines",
      issue: expect.stringContaining("Правки строки передавайте в fields"),
    });
  });
});

describe("paymentAllocationPreview", () => {
  it("projects a one-to-one recalculation for a safe single-row payment", () => {
    const source = sourceDoc();
    const before = JSON.stringify(source);
    const preview = paymentAllocationPreview(source, { fields: { СуммаДокумента: 200 } });
    expect(preview).toMatchObject({
      status: "synced",
      variant: "one-to-one",
      headerTotal: 200,
      previousTotal: 150,
      currencyRef: KZT,
      lines: [
        {
          lineNumber: 1,
          paymentAmount: 200,
          settlementAmount: 200,
          settlementKeptZero: false,
          fromUser: false,
        },
      ],
      headerMatchesLines: true,
      blockers: [],
    });
    expect(preview?.explanation).toContain("200");
    expect(JSON.stringify(source)).toBe(before);
  });

  it("projects a no-settlement recalculation with explicit zeros kept", () => {
    const source = sourceDoc({ ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств" }, [
      {
        LineNumber: 1,
        СуммаПлатежа: 150,
        СуммаВзаиморасчетов: 0,
        СуммаНДС: 0,
        КурсВзаиморасчетов: 0,
        КратностьВзаиморасчетов: "0",
      },
    ]);
    const preview = paymentAllocationPreview(source, { fields: { СуммаДокумента: 200 } });
    expect(preview).toMatchObject({
      status: "synced",
      variant: "no-settlement",
      lines: [
        { lineNumber: 1, paymentAmount: 200, settlementAmount: 0, settlementKeptZero: true, fromUser: false },
      ],
      headerMatchesLines: true,
      blockers: [],
    });
  });

  it("covers incoming and outgoing bank documents", () => {
    for (const operation of [
      "ОплатаПокупателю",
      "ОплатаПоставщику",
      "ВозвратДенежныхСредствПоставщиком",
      "ВозвратДенежныхСредствПокупателю",
    ]) {
      const preview = paymentAllocationPreview(sourceDoc({ ВидОперации: operation }), { amount: 151 });
      expect(preview, operation).toMatchObject({ status: "synced", variant: "one-to-one" });
    }
  });

  it("returns undefined without a new total and without explicit lines", () => {
    expect(paymentAllocationPreview(sourceDoc(), {})).toBeUndefined();
    expect(paymentAllocationPreview(sourceDoc(), { fields: { СуммаДокумента: 150 } })).toBeUndefined();
    expect(paymentAllocationPreview(sourceDoc(), { fields: { НазначениеПлатежа: "Новое" } })).toBeUndefined();
  });

  it("flags an ambiguous recalculation without blocking the copy", () => {
    const source = sourceDoc({}, [
      { LineNumber: 2, СуммаПлатежа: 70, СуммаВзаиморасчетов: 70 },
      { LineNumber: 5, СуммаПлатежа: 80, СуммаВзаиморасчетов: 80 },
    ]);
    const preview = paymentAllocationPreview(source, { fields: { СуммаДокумента: 200 } });
    expect(preview).toMatchObject({
      status: "ambiguous",
      variant: null,
      headerTotal: 200,
      previousTotal: 150,
      blockers: ["multi-row"],
      headerMatchesLines: false,
    });
    expect(preview?.explanation).toContain("lines");
  });

  it.each([
    ["vat-amount", { СуммаНДС: 10 }],
    ["vat-rate", { СтавкаНДС_Key: id(10) }],
    ["basis-link", { СчетНаОплату_Key: id(34) }],
    ["currency", { ВалютаВзаиморасчетов_Key: usd }],
    ["rate", { КурсВзаиморасчетов: 500 }],
    ["settlement", { СуммаВзаиморасчетов: 100 }],
  ])("reports %s instead of guessing", (blocker, patch) => {
    const source = sourceDoc({}, [{ ...oneToOneRow, ...patch }]);
    const preview = paymentAllocationPreview(source, { fields: { СуммаДокумента: 200 } });
    expect(preview?.status).toBe("ambiguous");
    expect(preview?.blockers).toContain(blocker);
  });

  it("requires a no-settlement operation and clean settlement links", () => {
    const zeroRow: Row = {
      LineNumber: 1,
      СуммаПлатежа: 150,
      СуммаВзаиморасчетов: 0,
      СуммаНДС: 0,
      КурсВзаиморасчетов: 0,
      КратностьВзаиморасчетов: "0",
    };
    const withContract = paymentAllocationPreview(
      sourceDoc({ ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств" }, [
        { ...zeroRow, ДоговорКонтрагента_Key: CONTRACT },
      ]),
      { fields: { СуммаДокумента: 200 } },
    );
    expect(withContract).toMatchObject({ status: "ambiguous", blockers: ["basis-link"] });
    const wrongOperation = paymentAllocationPreview(
      sourceDoc({ ВидОперации: "ОплатаПоставщику" }, [zeroRow]),
      {
        fields: { СуммаДокумента: 200 },
      },
    );
    expect(wrongOperation).toMatchObject({ status: "ambiguous", blockers: ["operation"] });
  });

  it("reports a header context change instead of carrying analytics over", () => {
    const source = sourceDoc();
    const preview = paymentAllocationPreview(source, {
      fields: { СуммаДокумента: 200, ВидОперации: "ОплатаПокупателю" },
    });
    expect(preview).toMatchObject({ status: "ambiguous", blockers: ["header-context"] });
  });

  it("ignores benign header rewrites with the same values", () => {
    const source = sourceDoc();
    const preview = paymentAllocationPreview(source, {
      fields: { СуммаДокумента: 200, НазначениеПлатежа: "Учебный платёж", Комментарий: "Сверено" },
    });
    expect(preview).toMatchObject({ status: "synced", variant: "one-to-one" });
  });

  it("shows explicit user lines as given without recalculation", () => {
    const source = sourceDoc({}, [
      { LineNumber: 2, СуммаПлатежа: 70, СуммаВзаиморасчетов: 70 },
      { LineNumber: 5, СуммаПлатежа: 80, СуммаВзаиморасчетов: 80 },
    ]);
    const preview = paymentAllocationPreview(source, {
      fields: { СуммаДокумента: 200 },
      lines: [
        {
          table: "РасшифровкаПлатежа",
          lineNumber: 5,
          fields: { СуммаПлатежа: 130, СуммаВзаиморасчетов: 130 },
        },
      ],
    });
    expect(preview).toMatchObject({
      status: "explicit-lines",
      variant: null,
      headerTotal: 200,
      headerMatchesLines: true,
    });
    expect(preview?.lines).toEqual([
      { lineNumber: 2, paymentAmount: 70, settlementAmount: 70, settlementKeptZero: false, fromUser: false },
      { lineNumber: 5, paymentAmount: 130, settlementAmount: 130, settlementKeptZero: false, fromUser: true },
    ]);
  });

  it("echoes non-monetary user edits without rewriting them", () => {
    const source = sourceDoc();
    const preview = paymentAllocationPreview(source, {
      lines: [{ lineNumber: 1, fields: { ДоговорКонтрагента_Key: id(44) } }],
    });
    expect(preview?.status).toBe("explicit-lines");
    expect(preview?.lines).toEqual([
      {
        lineNumber: 1,
        paymentAmount: null,
        settlementAmount: null,
        settlementKeptZero: false,
        fromUser: true,
      },
    ]);
    expect(preview?.headerMatchesLines).toBeNull();
  });
});

describe("prepare copy exposes the allocation preview", () => {
  const set = "Document_ПлатежноеПоручениеИсходящее";

  it("shows the planned rows next to the unchanged source and keeps writeWith", async () => {
    const f = fixture(set, sourceDoc());
    const result = await f.prepare({
      target: "payment-orders-outgoing",
      action: "copy",
      id: sourceRef,
      organization: ORG,
      draft: { amount: 200 },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const body = result.body as { sourcePayment: Row; paymentAllocationPreview: Row; writeWith: Row };
    expect(body.sourcePayment).toMatchObject({
      amount: 150,
      lines: [{ LineNumber: 1, СуммаПлатежа: 150 }],
    });
    expect(body.paymentAllocationPreview).toMatchObject({
      status: "synced",
      variant: "one-to-one",
      headerTotal: 200,
      previousTotal: 150,
      lines: [{ lineNumber: 1, paymentAmount: 200, settlementAmount: 200 }],
    });
    expect(body.writeWith).toMatchObject({
      args: { fields: { СуммаДокумента: 200 } },
    });
    expect(f.posts).toHaveLength(0);
  });

  it("accepts the app-standard explicit table in prepare copy", async () => {
    const f = fixture(set, sourceDoc());
    const result = await f.prepare({
      target: "payment-orders-outgoing",
      action: "copy",
      id: sourceRef,
      organization: ORG,
      draft: {
        amount: 200,
        lines: [
          {
            table: "РасшифровкаПлатежа",
            lineNumber: 1,
            fields: { СуммаПлатежа: 200, СуммаВзаиморасчетов: 200 },
          },
        ],
      },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const body = result.body as { paymentAllocationPreview: Row; writeWith: Row };
    expect(body.writeWith).toMatchObject({
      args: { lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 200 } }] },
    });
    expect(JSON.stringify(body.writeWith)).not.toContain("РасшифровкаПлатежа");
    expect(body.paymentAllocationPreview).toMatchObject({ status: "explicit-lines" });
    expect(f.posts).toHaveLength(0);
  });

  it("omits the preview when nothing is replanned", async () => {
    const f = fixture(set, sourceDoc());
    const result = await f.prepare({
      target: "payment-orders-outgoing",
      action: "copy",
      id: sourceRef,
      organization: ORG,
      draft: { fields: { НазначениеПлатежа: "Новое учебное назначение" } },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).not.toHaveProperty("paymentAllocationPreview");
    expect(result.body).toHaveProperty("writeWith");
  });
});
