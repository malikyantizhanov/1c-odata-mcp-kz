/* Контекст в вопросе significantZeroVat: политика организации и прежние документы
 * того же поставщика. Только подставная 1С (test/support), без реальных данных.
 */
import { describe, expect, it } from "vitest";
import { KZT, ORG, fake1C, id } from "./support/fake-1c.js";
import {
  AILAT,
  C_KCELL,
  C_KCELL_ATS,
  KCELL,
  N_RENT,
  SI_ENTITIES,
  SI_TOOL,
  VAT_NONE,
  supplierInvoiceStore,
} from "./support/supplier-invoice.js";

type Choice = { field: string; options: Array<{ id: string; label: string }> };
type Preview = {
  dryRun: boolean;
  ready: boolean;
  choices: Choice[];
  questions: [{ field: string; text: string }];
};
type Res = { structuredContent: Preview; isError?: boolean; content: Array<{ text?: string }> };
const text = (r: Res) => r.content.map((c) => c.text ?? "").join("\n");
const question = (r: Res) => r.structuredContent.questions[0].text;

const POLICY_SET = "InformationRegister_УчетнаяПолитикаНалоговыйУчет";
const RECEIPT = "Document_ПоступлениеТоваровУслуг";
const SF_IN = "Document_СчетФактураПолученный";

/** Магазин: плательщик НДС + год назад поступление и счёт-фактура «без НДС» по другому договору. */
const historyStore = (opts?: { recent?: boolean; unpostedReceipt?: boolean; lineMatch?: boolean }) => {
  const store = supplierInvoiceStore();
  store[POLICY_SET] = [
    {
      Организация_Key: ORG,
      Period: "2026-01-01T00:00:00",
      ОрганизацияЯвляетсяПлательщикомНДС: true,
      РежимНалогообложения: "Общеустановленный Casey",
      НДСМетодОтнесенияВЗачет: "Пропорциональный",
    },
  ];
  const day = opts?.recent ? "2026-11-10" : "2025-05-14";
  const contract = opts?.recent ? C_KCELL : C_KCELL_ATS;
  store[RECEIPT] = [
    {
      Ref_Key: id(701),
      Number: "00000000071",
      Date: `${day}T10:00:00`,
      Posted: opts?.unpostedReceipt ? false : true,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: KCELL,
      ДоговорКонтрагента_Key: contract,
      ВалютаДокумента_Key: KZT,
      УчитыватьНДС: true,
      Услуги: [
        opts?.lineMatch
          ? {
              Содержание: "Аренда помещения",
              Номенклатура_Key: N_RENT,
              СтавкаНДС_Key: VAT_NONE,
              СуммаНДС: 0,
            }
          : {
              Содержание: "Аренда помещения",
              Номенклатура_Key: id(680),
              СтавкаНДС_Key: VAT_NONE,
              СуммаНДС: 0,
            },
      ],
    },
  ];
  if (!opts?.recent)
    store[SF_IN] = [
      {
        Ref_Key: id(702),
        Number: "00000000072",
        Date: `${day}T12:00:00`,
        Posted: true,
        DeletionMark: false,
        Организация_Key: ORG,
        Контрагент_Key: KCELL,
        ДоговорКонтрагента_Key: C_KCELL_ATS,
      },
    ];
  return store;
};

const callZero = (store: ReturnType<typeof supplierInvoiceStore>, lines: unknown) => {
  const f = fake1C({ store, entities: SI_ENTITIES, printOnCreate: false });
  return f.call(SI_TOOL, {
    supplier: "Кселл АО",
    date: "2026-12-15",
    applyVat: true,
    amountIncludesVat: true,
    lines,
  }) as Promise<Res>;
};

const serviceLine = (content: string) => [{ content, amount: 11200, vatAmount: 0 }];

describe("supplier-invoice: контекст в вопросе significantZeroVat", () => {
  it("плательщик + старые поступление и счёт-фактура «без НДС» по другому договору — одно предложение в вопросе", async () => {
    const r = (await callZero(historyStore(), serviceLine("Услуги связи за ноябрь"))) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    const sc = r.structuredContent;
    expect(sc.ready).toBe(false);
    expect(sc.choices).toHaveLength(1);
    // Совместимые варианты не тронуты.
    expect(sc.choices[0].options.map((o) => o.label)).toEqual(["0%", "без НДС", "без НДС - не РК"]);
    const q = question(r);
    // Контекст: политика (без влияния на ставку), давность, дата, другой договор.
    expect(q).toContain("плательщик НДС");
    expect(q).toContain("полгода");
    expect(q).toContain("14.05.2025");
    expect(q).toContain("по другому договору");
    expect(q).toContain("без НДС");
    expect(q).toContain("сверьте");
    // Основание и счёт-фактура — одно подтверждение, не два и не рекомендация.
    expect(q.toLowerCase()).not.toContain("рекоменд");
    expect(q).not.toContain("guid");
    expect(q).not.toContain("Ref_Key");
    expect(q).not.toContain("СтавкаНДС");
  });

  it("та же услуга в прежнем поступлении — строка связана, договор тот же при совпадении", async () => {
    const store = historyStore({ recent: true, lineMatch: true });
    const r = (await callZero(store, serviceLine("Аренда помещения"))) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("с той же услугой");
    expect(q).toContain("по тому же договору");
    expect(q).not.toContain("полгода");
    expect(q).not.toContain("рекоменд");
  });

  it("без прежних документов — прежний безопасный вопрос без контекста", async () => {
    const store = supplierInvoiceStore();
    const r = (await callZero(store, serviceLine("Услуги связи за ноябрь"))) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("По нулю на такой сумме ставку не определить");
    expect(q).not.toContain("плательщик");
    expect(q).not.toContain("полгода");
    // Варианты на месте.
    expect(r.structuredContent.choices[0].options.map((o) => o.label)).toEqual([
      "0%",
      "без НДС",
      "без НДС - не РК",
    ]);
  });

  it("непроведённое поступление — не доказательство, вопрос прежний", async () => {
    const store = historyStore({ unpostedReceipt: true });
    // Счёт-фактуру из набора убираем: осталось только непроведённое поступление.
    delete store[SF_IN];
    const r = (await callZero(store, serviceLine("Услуги связи за ноябрь"))) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).not.toContain("14.05.2025");
    expect(q).not.toContain("по другому договору");
  });

  it("чужой контрагент в истории — не подмешивается", async () => {
    const store = historyStore();
    for (const row of store[RECEIPT]!) row["Контрагент_Key"] = AILAT;
    for (const row of store[SF_IN]!) row["Контрагент_Key"] = AILAT;
    const r = (await callZero(store, serviceLine("Услуги связи за ноябрь"))) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    const q = question(r);
    expect(q).not.toContain("14.05.2025");
    expect(q).not.toContain("по другому договору");
  });

  it("явный договор «Без договора» — history по другому договору помечена явно", async () => {
    const store = historyStore();
    const f = fake1C({ store, entities: SI_ENTITIES, printOnCreate: false });
    const r = (await f.call(SI_TOOL, {
      supplier: "Кселл АО",
      contract: "Без договора",
      date: "2026-12-15",
      applyVat: true,
      amountIncludesVat: true,
      lines: serviceLine("Услуги связи за ноябрь"),
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const joined = r.structuredContent.questions.map((x) => x.text).join("\n");
    expect(joined).toContain("по другому договору");
    expect(joined).not.toContain("guid");
  });

  it("сбой чтения истории — прежний безопасный вопрос, записи нет", async () => {
    const store = historyStore();
    const f = fake1C({ store, entities: SI_ENTITIES, printOnCreate: false });
    f.failGetOn((p) =>
      p.startsWith(RECEIPT) || p.startsWith(SF_IN) || p.startsWith(POLICY_SET)
        ? new Error("сеть недоступна")
        : undefined,
    );
    const r = (await f.call(SI_TOOL, {
      supplier: "Кселл АО",
      date: "2026-12-15",
      applyVat: true,
      amountIncludesVat: true,
      lines: serviceLine("Услуги связи за ноябрь"),
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(f.posts).toHaveLength(0);
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("По нулю на такой сумме ставку не определить");
    expect(q).not.toContain("плательщик");
  });
});
