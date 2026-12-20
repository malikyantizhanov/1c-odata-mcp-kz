/* Строка вопроса и её ставка, кэш операции, строгие фильтры.
 * Только синтетика: подставная 1С (test/support), выдуманные поставщики и даты.
 * Не трогает существующие тесты, проверяет новые правила supplier-vat-evidence:
 * чужую ставку большинства на строку вопроса не переносим, смешанные совпадения
 * и противоречия — неуспех, валюты не смешиваем, неизвестный DeletionMark и
 * неполный доступ доказательств не дают, чтение — один раз на подготовку.
 */
import { describe, expect, it } from "vitest";
import { KZT, ORG, fake1C, id } from "./support/fake-1c.js";
import {
  C_KCELL,
  C_KCELL_ATS,
  KCELL,
  N_CUP,
  SI_ENTITIES,
  SI_TOOL,
  USD,
  VAT16,
  VAT_NONE,
  supplierInvoiceStore,
  type Store,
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

const zeroService = (content: string) => [{ content, amount: 11200, vatAmount: 0 }];

/** Магазин-плательщик НДС + одно недавнее поступление по договору «Без договора». */
const payerStore = (receiptLines: Array<Record<string, unknown>>) => {
  const store = supplierInvoiceStore();
  store[POLICY_SET] = [
    {
      Организация_Key: ORG,
      Period: "2026-01-01T00:00:00",
      ОрганизацияЯвляетсяПлательщикомНДС: true,
      РежимНалогообложения: "Общеустановленный",
      НДСМетодОтнесенияВЗачет: "Пропорциональный",
    },
  ];
  store[RECEIPT] = [
    {
      Ref_Key: id(701),
      Number: "00000000071",
      Date: "2026-11-10T10:00:00",
      Posted: true,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: KCELL,
      ДоговорКонтрагента_Key: C_KCELL,
      ВалютаДокумента_Key: KZT,
      УчитыватьНДС: true,
      Услуги: receiptLines,
    },
  ];
  return store;
};

const otherService = (rate: string, vat: number) => ({
  Содержание: "Прочее обслуживание",
  Номенклатура_Key: id(681),
  СтавкаНДС_Key: rate,
  СуммаНДС: vat,
});

const questionService = (rate: string, vat: number, extra: Record<string, unknown> = {}) => ({
  Содержание: "Услуги связи за ноябрь",
  Номенклатура_Key: id(680),
  СтавкаНДС_Key: rate,
  СуммаНДС: vat,
  ...extra,
});

const callZero = (store: Store, lines: unknown) => {
  const f = fake1C({ store, entities: SI_ENTITIES, printOnCreate: false });
  const call = f.call(SI_TOOL, {
    supplier: "Кселл АО",
    date: "2026-12-15",
    applyVat: true,
    amountIncludesVat: true,
    lines,
  }) as Promise<Res>;
  return { f, call };
};

const policyGets = (f: { gets: string[] }) => f.gets.filter((p) => p.includes("УчетнаяПолитика")).length;
const priorGets = (f: { gets: string[] }) =>
  f.gets.filter((p) => p.startsWith(RECEIPT) || p.startsWith(SF_IN)).length;

describe("supplier-vat-evidence: ставка строки, кэш и строгие фильтры", () => {
  it("три неоднозначные строки — политика и история читаются один раз", async () => {
    const line = { Содержание: "Услуги связи за ноябрь", СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0 };
    const one = callZero(payerStore([line]), zeroService("Услуги связи за ноябрь"));
    const r1 = (await one.call) as Res;
    expect(r1.isError, text(r1)).toBeFalsy();
    expect(r1.structuredContent.ready).toBe(false);
    expect(r1.structuredContent.choices).toHaveLength(1);
    expect(policyGets(one.f)).toBeGreaterThan(0);

    const three = callZero(payerStore([line]), [
      zeroService("Услуги связи за ноябрь")[0],
      zeroService("Услуги связи за ноябрь")[0],
      zeroService("Услуги связи за ноябрь")[0],
    ]);
    const r3 = (await three.call) as Res;
    expect(r3.isError, text(r3)).toBeFalsy();
    expect(r3.structuredContent.ready).toBe(false);
    expect(r3.structuredContent.choices).toHaveLength(3);
    // Тот же объём чтения при трёх строках: один раз на подготовку счёта.
    expect(policyGets(three.f)).toBe(policyGets(one.f));
    expect(priorGets(three.f)).toBe(priorGets(one.f));
  });

  it("кэш не перетекает между операциями: второй поставщик читает политику заново", async () => {
    const line = { Содержание: "Услуги связи за ноябрь", СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0 };
    const first = callZero(payerStore([line]), zeroService("Услуги связи за ноябрь"));
    await first.call;
    expect(policyGets(first.f)).toBeGreaterThan(0);

    const store = payerStore([line]);
    const f = fake1C({ store, entities: SI_ENTITIES, printOnCreate: false });
    const r = (await f.call(SI_TOOL, {
      supplier: "СМС-центр ТОО",
      date: "2026-12-15",
      applyVat: true,
      amountIncludesVat: true,
      lines: zeroService("Услуги связи за ноябрь"),
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    expect(policyGets(f)).toBeGreaterThan(0);
  });

  it("большинство чужих ставок не перебивает ставку совпавшей строки", async () => {
    const store = payerStore([otherService(VAT16, 0), otherService(VAT16, 0), questionService(VAT_NONE, 0)]);
    const { call } = callZero(store, zeroService("Услуги связи за ноябрь"));
    const r = (await call) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("с той же услугой");
    expect(q).toContain("«без НДС»");
    expect(q).toContain("по тому же договору");
    expect(q).not.toContain("16%");
  });

  it("смешанные совпадения строки — неуспех, вопрос прежний", async () => {
    const store = payerStore([
      questionService(VAT_NONE, 0),
      { ...questionService(VAT16, 1792), Номенклатура_Key: id(682) },
    ]);
    const { call } = callZero(store, zeroService("Услуги связи за ноябрь"));
    const r = (await call) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("По нулю на такой сумме ставку не определить");
    expect(q).not.toContain("с той же услугой");
    expect(q).not.toContain("10.11.2026");
  });

  it("строка против шапки «без НДС» — ставку не выдумываем", async () => {
    const store = payerStore([questionService(VAT16, 1792)]);
    store[RECEIPT]![0]!["УчитыватьНДС"] = false;
    const { call } = callZero(store, zeroService("Услуги связи за ноябрь"));
    const r = (await call) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("По нулю на такой сумме ставку не определить");
    expect(q).not.toContain("с той же услугой");
    expect(q).not.toContain("10.11.2026");
  });

  it("документ в чужой валюте — не подтверждение", async () => {
    const store = payerStore([
      { Содержание: "Услуги связи за ноябрь", СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0 },
    ]);
    store[RECEIPT]![0]!["ВалютаДокумента_Key"] = USD;
    const { call } = callZero(store, zeroService("Услуги связи за ноябрь"));
    const r = (await call) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("По нулю на такой сумме ставку не определить");
    expect(q).not.toContain("10.11.2026");
  });

  it("неизвестный DeletionMark — не доказательство", async () => {
    const store = payerStore([
      { Содержание: "Услуги связи за ноябрь", СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0 },
    ]);
    delete store[RECEIPT]![0]!["DeletionMark"];
    const { call } = callZero(store, zeroService("Услуги связи за ноябрь"));
    const r = (await call) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("По нулю на такой сумме ставку не определить");
    expect(q).not.toContain("10.11.2026");
  });

  it("неполный доступ: давность «не было» не утверждаем, дату показываем", async () => {
    const store = supplierInvoiceStore();
    store[POLICY_SET] = [
      {
        Организация_Key: ORG,
        Period: "2026-01-01T00:00:00",
        ОрганизацияЯвляетсяПлательщикомНДС: true,
        РежимНалогообложения: "Общеустановленный",
        НДСМетодОтнесенияВЗачет: "Пропорциональный",
      },
    ];
    store[RECEIPT] = [
      {
        Ref_Key: id(701),
        Number: "00000000071",
        Date: "2025-05-14T10:00:00",
        Posted: true,
        DeletionMark: false,
        Организация_Key: ORG,
        Контрагент_Key: KCELL,
        ДоговорКонтрагента_Key: C_KCELL_ATS,
        ВалютаДокумента_Key: KZT,
        УчитыватьНДС: true,
        Услуги: [{ Содержание: "Услуги связи за ноябрь", СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0 }],
      },
    ];
    store[SF_IN] = [
      {
        Ref_Key: id(702),
        Number: "00000000072",
        Date: "2025-05-14T12:00:00",
        Posted: true,
        DeletionMark: false,
        Организация_Key: ORG,
        Контрагент_Key: KCELL,
        ДоговорКонтрагента_Key: C_KCELL_ATS,
        ВалютаДокумента_Key: KZT,
        УчитыватьНДС: true,
        Услуги: [{ Содержание: "Аренда стойки", СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0 }],
      },
    ];
    const f = fake1C({ store, entities: SI_ENTITIES, printOnCreate: false });
    f.failGetOn((p) => (p.startsWith(RECEIPT) ? new Error("сеть недоступна") : undefined));
    const r = (await f.call(SI_TOOL, {
      supplier: "Кселл АО",
      date: "2026-12-15",
      applyVat: true,
      amountIncludesVat: true,
      lines: zeroService("Услуги связи за ноябрь"),
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("14.05.2025");
    expect(q).toContain("по другому договору");
    expect(q).not.toContain("полгода");
  });

  it("товар склоняется правильно: «с тем же товаром»", async () => {
    const store = payerStore([]);
    store[RECEIPT]![0]!["Товары"] = [
      { Номенклатура_Key: N_CUP, СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0, Количество: 1, Сумма: 500 },
    ];
    const { call } = callZero(store, [{ nomenclature: "Стакан 10 шт 250мл", amount: 500, vatAmount: 0 }]);
    const r = (await call) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBe(false);
    const q = question(r);
    expect(q).toContain("с тем же товаром");
    expect(q).toContain("«без НДС»");
    expect(q).toContain("по тому же договору");
  });

  it("чужой поставщик в истории — не подмешивается", async () => {
    const store = payerStore([
      { Содержание: "Услуги связи за ноябрь", СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0 },
    ]);
    for (const row of store[RECEIPT]!) row["Контрагент_Key"] = id(999);
    const { call } = callZero(store, zeroService("Услуги связи за ноябрь"));
    const r = (await call) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    const q = question(r);
    expect(q).toContain("По нулю на такой сумме ставку не определить");
    expect(q).not.toContain("10.11.2026");
  });
});
