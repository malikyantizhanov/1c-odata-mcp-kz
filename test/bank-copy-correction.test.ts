import { describe, expect, it } from "vitest";
import { problemDetails } from "../src/core/problem-details.js";
import type { Connection } from "../src/context.js";
import { bankCopyAmounts, bankPaymentRows } from "../src/tools/bank-copy-amounts.js";

const kind = "Document_ПлатежноеПоручениеИсходящее";
const operation = "ПеречислениеНалога";
const row = { LineNumber: "1", СуммаПлатежа: 4000, СуммаВзаиморасчетов: 0, СуммаНДС: 0 };
const source = { СуммаДокумента: 4000, ВидОперации: operation, РасшифровкаПлатежа: [row] };

describe("Bank copy correction metadata", () => {
  it("tells the agent which fields a tax reallocation needs without exposing document values", async () => {
    const edit = { СуммаДокумента: 2000 };
    const err = await bankCopyAmounts(
      {} as Connection,
      kind,
      source,
      [row],
      { ...source, ...edit },
      edit,
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    const problem = problemDetails(err);
    expect(problem).toMatchObject({
      status: 422,
      field: "fields",
      suggestion: {
        kind: "payment_allocation",
        tax: true,
        lineFields: ["СуммаПлатежа", "СуммаВзаиморасчетов"],
      },
    });
    expect(JSON.stringify(problem.suggestion)).not.toContain("2000");
  });

  it("points a bad line number at the payment rows", () => {
    try {
      bankPaymentRows(kind, source, {}, [{ lineNumber: 7, fields: { СуммаПлатежа: 2 } }]);
    } catch (e) {
      expect(problemDetails(e)).toMatchObject({
        field: "lines",
        suggestion: { kind: "payment_allocation", lineFields: ["СуммаПлатежа", "СуммаВзаиморасчетов"] },
      });
      return;
    }
    throw new Error("expected an invalid payment row to be rejected");
  });
});

describe("No payment hidden in a placeholder row", () => {
  it.each(["ОплатаПоставщику", "ВозвратДенежныхСредствПокупателю"])(
    "refuses an empty settlement for %s even in a saved command",
    async (operation) => {
      const { assertBankDocumentAmounts } = await import("../src/odata/bank-document-amounts.js");
      await expect(
        assertBankDocumentAmounts(kind, {
          СуммаДокумента: 120,
          ВидОперации: operation,
          РасшифровкаПлатежа: [{ СуммаПлатежа: 0, СуммаВзаиморасчетов: 0 }],
        }),
      ).rejects.toThrow(/расшифровк/);
    },
  );
  it("refuses two placeholder rows even on a direct create", async () => {
    const { assertBankDocumentAmounts } = await import("../src/odata/bank-document-amounts.js");
    const zero = { СуммаПлатежа: 0, СуммаВзаиморасчетов: 0 };
    await expect(
      assertBankDocumentAmounts(kind, {
        СуммаДокумента: 120,
        ВидОперации: "ПрочееСписаниеБезналичныхДенежныхСредств",
        РасшифровкаПлатежа: [zero, { ...zero }],
      }),
    ).rejects.toThrow(/расшифровк/);
  });
});
