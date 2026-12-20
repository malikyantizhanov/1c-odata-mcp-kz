/* Отдельный синтетический тест: явный vatAmount=0 без ставки на значимой сумме.
 * Только подставная 1С из test/support/supplier-invoice.ts, без реальных данных.
 */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { fake1C, id } from "./support/fake-1c.js";
import {
  SI_ENTITIES,
  SI_TOOL,
  VAT0,
  VAT_NONE,
  supplierInvoiceFake,
  supplierInvoiceStore,
} from "./support/supplier-invoice.js";

type Choice = { field: string; options: Array<{ id: string; label: string }>; allowedValues: string[] };
type Preview = {
  dryRun: boolean;
  ready: boolean;
  payload: { Услуги: Array<Record<string, unknown>> };
  choices: [Choice, ...Choice[]];
  questions: [{ field: string; text: string }];
};
type Res = { structuredContent: Preview; isError?: boolean; content: Array<{ text?: string }> };
const text = (r: Res) => r.content.map((c) => c.text ?? "").join("\n");

const mcpPreview = async (args: Record<string, unknown>) => {
  const f = supplierInvoiceFake({ printOnCreate: false });
  const r = (await f.call(SI_TOOL, { supplier: "Кселл АО", ...args })) as Res;
  return { f, r };
};

/** Предпросмотр на подставной 1С с изменённым складом ставок/номенклатуры. */
const customPreview = async (
  mutate: (store: ReturnType<typeof supplierInvoiceStore>) => void,
  args: Record<string, unknown>,
) => {
  const store = supplierInvoiceStore();
  mutate(store);
  const f = fake1C({ store, entities: SI_ENTITIES, printOnCreate: false });
  const r = (await f.call(SI_TOOL, { supplier: "Кселл АО", ...args })) as Res;
  return { f, r };
};

describe("supplier-invoice: явный НДС 0 без ставки на значимой сумме — вопрос, а не 16%", () => {
  it("applyVat=true, в т.ч., Услуги 11200, vatAmount=0 без ставки — ready:false, только нулевые ставки, записи нет", async () => {
    const { f, r } = await mcpPreview({
      applyVat: true,
      amountIncludesVat: true,
      lines: [{ content: "Услуги связи за ноябрь", amount: 11200, vatAmount: 0 }],
    });
    expect(r.isError, text(r)).toBeFalsy();
    expect(f.posts).toHaveLength(0);
    const sc = r.structuredContent;
    expect(sc.dryRun).toBe(true);
    expect(sc.ready).toBe(false);
    expect(sc.choices).toHaveLength(1);
    expect(sc.choices[0].field).toBe("lines[0].vatRate");
    // Только совместимые с явным нулём варианты — в точности нулевые ставки справочника.
    const labels = sc.choices[0].options.map((o: { label: string }) => o.label);
    expect(labels).toEqual(["0%", "без НДС", "без НДС - не РК"]);
    expect(sc.choices[0].allowedValues).toEqual(["0%", "без НДС", "без НДС - не РК"]);
    // Противоречащие нулю ненулевые ставки исключены.
    expect(labels).not.toContain("16%");
    expect(labels).not.toContain("12%");
    expect(sc.questions[0].field).toBe("lines[0].vatRate");
    // Вопрос — простым языком: без технических полей и обещаний, что что-то записано.
    const qtext: string = sc.questions[0].text ?? "";
    expect(qtext.toLowerCase()).not.toContain("guid");
    expect(qtext).not.toContain("СтавкаНДС");
    expect(qtext).not.toContain("Ref_Key");
    expect(qtext).not.toMatch(/созда|записано|проведено/i);
    // Раньше здесь молча подставлялась 16% с предупреждением — теперь её быть не должно.
    const payloadRates = JSON.stringify(sc.payload ?? {});
    expect(payloadRates).not.toContain("СтавкаНДС");
  });

  it("после явного выбора «без НДС» и «0%» — создаётся как выбрали, НДС 0", async () => {
    const none = await mcpPreview({
      applyVat: true,
      amountIncludesVat: true,
      lines: [{ content: "Услуги связи за ноябрь", amount: 11200, vatAmount: 0, vatRate: "без НДС" }],
    });
    expect(none.r.isError, text(none.r)).toBeFalsy();
    expect(none.r.structuredContent.payload.Услуги[0]).toMatchObject({
      СтавкаНДС_Key: VAT_NONE,
      СуммаНДС: 0,
    });

    const zero = await mcpPreview({
      applyVat: true,
      amountIncludesVat: true,
      lines: [{ content: "Услуги связи за ноябрь", amount: 11200, vatAmount: 0, vatRate: "0%" }],
    });
    expect(zero.r.isError, text(zero.r)).toBeFalsy();
    expect(zero.r.structuredContent.payload.Услуги[0]).toMatchObject({
      СтавкаНДС_Key: VAT0,
      СуммаНДС: 0,
    });
  });

  it("крохотная сумма, расчётный НДС округляется в ноль — лишних вопросов нет", async () => {
    const { f, r } = await mcpPreview({
      applyVat: true,
      amountIncludesVat: true,
      lines: [{ content: "Услуги связи за ноябрь", amount: 0.02, vatAmount: 0 }],
    });
    expect(r.isError, text(r)).toBeFalsy();
    expect(f.posts).toHaveLength(0);
    expect(r.structuredContent.choices ?? []).toHaveLength(0);
    expect(r.structuredContent.payload.Услуги[0]).toMatchObject({ СуммаНДС: 0 });
  });

  it("0,01 с явным нулём НДС — тоже округление, вопросов нет", async () => {
    const { f, r } = await mcpPreview({
      applyVat: true,
      amountIncludesVat: true,
      lines: [{ content: "Услуги связи за ноябрь", amount: 0.01, vatAmount: 0 }],
    });
    expect(r.isError, text(r)).toBeFalsy();
    expect(f.posts).toHaveLength(0);
    expect(r.structuredContent.choices ?? []).toHaveLength(0);
    expect(r.structuredContent.payload.Услуги[0]).toMatchObject({ СуммаНДС: 0 });
  });

  it("ставка 16% из карточки номенклатуры не перебивает заданный ноль — вопрос с нулевыми вариантами", async () => {
    // «СЛИВКИ KUNDE» в справочнике — со ставкой 16%, но в счёте НДС явно 0.
    const { f, r } = await customPreview(() => {}, {
      applyVat: true,
      amountIncludesVat: true,
      lines: [
        {
          nomenclature: "СЛИВКИ KUNDE СУХИЕ 500ГР ПАК",
          quantity: 1,
          price: 11200,
          amount: 11200,
          vatAmount: 0,
        },
      ],
    });
    expect(r.isError, text(r)).toBeFalsy();
    expect(f.posts).toHaveLength(0);
    const sc = r.structuredContent;
    expect(sc.ready).toBe(false);
    expect(sc.choices).toHaveLength(1);
    const labels = sc.choices[0].options.map((o: { label: string }) => o.label);
    expect(labels).toEqual(["0%", "без НДС", "без НДС - не РК"]);
    expect(labels).not.toContain("16%");
    expect(JSON.stringify(sc.payload ?? {})).not.toContain("СтавкаНДС");
  });

  it("помеченная на удаление нулевая ставка не предлагается", async () => {
    const { r } = await customPreview(
      (store) => {
        store["Catalog_СтавкиНДС"] = (store["Catalog_СтавкиНДС"] ?? []).map((row) =>
          String(row["Description"]) === "0%" ? { ...row, DeletionMark: true } : row,
        );
      },
      {
        applyVat: true,
        amountIncludesVat: true,
        lines: [{ content: "Услуги связи за ноябрь", amount: 11200, vatAmount: 0 }],
      },
    );
    expect(r.isError, text(r)).toBeFalsy();
    const labels = r.structuredContent.choices[0].options.map((o: { label: string }) => o.label);
    expect(labels).toEqual(["без НДС", "без НДС - не РК"]);
  });

  it("две одинаковые нулевые ставки — обе в вариантах, молчаливой подстановки нет", async () => {
    const dupRef = id(700);
    const { r } = await customPreview(
      (store) => {
        store["Catalog_СтавкиНДС"] = [
          ...(store["Catalog_СтавкиНДС"] ?? []),
          { Ref_Key: dupRef, Description: "без НДС", DeletionMark: false },
        ];
      },
      {
        applyVat: true,
        amountIncludesVat: true,
        lines: [{ content: "Услуги связи за ноябрь", amount: 11200, vatAmount: 0 }],
      },
    );
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const options = r.structuredContent.choices[0].options as Array<{ label: string; id: string }>;
    // Неоднозначное не подставляется само — бухгалтер выбирает.
    expect(options.filter((o) => o.label === "без НДС")).toHaveLength(2);
    expect(options.map((o) => o.id)).toContain(dupRef);
  });

  it("существующие случаи не меняются: явная ставка+сумма, applyVat=false, ненулевой НДС", async () => {
    // Явно названная ставка и сумма — действующие правила (предупреждение vat_differs, запись как в счёте).
    const explicit = await mcpPreview({
      lines: [{ content: "a", amount: 11200, vatRate: "16%", vatAmount: 0 }],
    });
    expect(explicit.r.isError, text(explicit.r)).toBeFalsy();
    expect(explicit.r.structuredContent.payload.Услуги[0]).toMatchObject({
      СтавкаНДС_Key: (await import("./support/supplier-invoice.js")).VAT16,
      СуммаНДС: 0,
    });

    // Отключённый НДС — без вопросов.
    const off = await mcpPreview({
      applyVat: false,
      lines: [{ content: "a", amount: 11200 }],
    });
    expect(off.r.isError, text(off.r)).toBeFalsy();
    expect(off.r.structuredContent.payload).toMatchObject({ УчитыватьНДС: false });

    // Подбор по ненулевой сумме — как раньше (12% из 336 от 3136).
    const inferred = await mcpPreview({
      lines: [{ content: "a", amount: 3136, vatAmount: 336 }],
    });
    expect(inferred.r.isError, text(inferred.r)).toBeFalsy();
    expect(inferred.r.structuredContent.payload.Услуги[0]).toMatchObject({ СуммаНДС: 336 });
  });

  it("REST POST /v1/workflows/supplier-invoice: тот же случай — 200 needs_input, в 1С ничего не ушло", async () => {
    const f = supplierInvoiceFake({ printOnCreate: false });
    const operations = new MemoryOperationStore();
    const caller = toolWriteCaller(f.conn);
    const res = await dispatch(
      { conn: f.conn, channel: "http", confirm: "backend", operations, callWriteTool: caller },
      {
        method: "POST",
        path: "/v1/workflows/supplier-invoice",
        body: {
          supplier: "Кселл АО",
          applyVat: true,
          amountIncludesVat: true,
          lines: [{ content: "Услуги связи за ноябрь", amount: 11200, vatAmount: 0 }],
        },
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as { choices?: Choice[] };
    expect(body).toMatchObject({ status: "needs_input", resource: "supplier-invoice" });
    expect(body.choices?.[0]?.field).toBe("lines[0].vatRate");
    expect(f.posts).toHaveLength(0);
  });
});
