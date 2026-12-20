import { describe, expect, it } from "vitest";
import { getResourceItem, listResource, resolveHeaderField, type CoreContext } from "../src/core/engine.js";
import { getResource } from "../src/core/registry/index.js";
import { baseStore, fake1C, id, BUYER, CONTRACT, KZT, ORG, SERVICE } from "./support/fake-1c.js";

/**
 * Проекция fields в REST-чтении документов: единые имена и однозначные синонимы реестра
 * (src/core/registry/common.ts через nameKey/fieldSpecOf) — по реальным метаданным объекта.
 * Синтетика на fake1C: без сети, клиентов и сумм из продуктива.
 */

const SALES = "Document_РеализацияТоваровУслуг";
const CASH = "Document_ПриходныйКассовыйОрдер";
const PAY = "Document_ПлатежноеПоручениеИсходящее";
const DOC = id(701);
const CASH_DOC = id(702);
const PAY_DOC = id(703);

function setup() {
  const store = baseStore();
  store[SALES] = [
    {
      Ref_Key: DOC,
      Number: "2",
      Date: "2026-11-02T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      СуммаДокумента: 2000,
      ВалютаДокумента_Key: KZT,
      Комментарий: "",
      ВидОперации: "Продажа",
      Товары: [{ LineNumber: "1", Номенклатура_Key: SERVICE, Количество: 1, Цена: 2000, Сумма: 2000 }],
    },
  ];
  store[CASH] = [
    {
      Ref_Key: CASH_DOC,
      Number: "7",
      Date: "2026-11-07T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      СуммаДокумента: 500,
      СуммаНДС: 60,
      ВалютаДокумента_Key: KZT,
      Комментарий: "",
      Товары: [],
    },
  ];
  store[PAY] = [
    {
      Ref_Key: PAY_DOC,
      Number: "9",
      Date: "2026-11-09T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      СуммаДокумента: 900,
      ВалютаДокумента_Key: KZT,
      НазначениеПлатежа: "Оплата по договору",
      КодНазначенияПлатежа: "710",
      Комментарий: "",
    },
  ];
  const headerOf = (row: Record<string, unknown>) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]))
      .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [SALES]: {
        properties: [
          ...headerOf(store[SALES]![0]!),
          { name: "Товары", type: `Collection(StandardODATA.${SALES}_Товары_RowType)` },
        ],
      },
      [CASH]: {
        properties: [...headerOf(store[CASH]![0]!)],
      },
      [PAY]: {
        properties: [...headerOf(store[PAY]![0]!)],
      },
    },
  });
  const ctx: CoreContext = { conn: f.conn };
  return { f, ctx };
}

const lastSelect = (gets: string[], entitySet = SALES): string | undefined =>
  [...gets].reverse().find((p) => p.startsWith(entitySet) && p.includes("$select"));

describe("fields: единые имена и синонимы по метаданным", () => {
  it("известное поле и его псевдоним дают одни данные (список и карточка)", async () => {
    const { ctx } = setup();
    const byName = await listResource(ctx, "sales", { fields: "number,amount,counterparty" });
    expect(byName.data[0]).toMatchObject({ number: "2", amount: 2000 });
    const byAlias = await listResource(ctx, "sales", { fields: "docNumber,сумма,контрагент" });
    expect(byAlias.data[0]).toMatchObject({ number: "2", amount: 2000 });
    expect(byAlias.data[0]).toEqual(byName.data[0]);

    const cardName = await getResourceItem(ctx, "sales", DOC, { fields: ["amount"] });
    const cardAlias = await getResourceItem(ctx, "sales", DOC, { fields: ["сумма"] });
    expect(cardAlias.data).toMatchObject({ amount: 2000 });
    expect(cardAlias.data).toEqual(cardName.data);
  });

  it("регистр имён нечувствителен: AMOUNT и Номер — те же поля", async () => {
    const { ctx } = setup();
    const res = await listResource(ctx, "sales", { fields: "AMOUNT,Номер" });
    expect(res.data[0]).toMatchObject({ number: "2", amount: 2000 });
    const card = await getResourceItem(ctx, "sales", DOC, { fields: ["AMOUNT"] });
    expect(card.data).toMatchObject({ amount: 2000 });
  });

  it("отсутствующее поле — строгая 422, без тихого пропуска", async () => {
    const { ctx } = setup();
    await expect(listResource(ctx, "sales", { fields: "unknownHeader" })).rejects.toMatchObject({
      problem: { code: "unknown_field", param: "fields" },
    });
    await expect(getResourceItem(ctx, "sales", DOC, { fields: ["unknownHeader"] })).rejects.toMatchObject({
      problem: { code: "unknown_field", param: "fields" },
    });
  });

  it("нестандартный реквизит 1С точным именем читается (шапка, не таблица)", async () => {
    const { ctx } = setup();
    const page = await listResource(ctx, "sales", { fields: "ВидОперации" });
    expect((page.data[0] as Record<string, unknown>).attributes).toMatchObject({ ВидОперации: "Продажа" });
    const card = await getResourceItem(ctx, "sales", DOC, { fields: ["ВидОперации"] });
    expect((card.data as Record<string, unknown>).attributes).toMatchObject({ ВидОперации: "Продажа" });
  });

  it("таблица вместо шапки — 422 и в списке, и в карточке", async () => {
    const { ctx } = setup();
    await expect(listResource(ctx, "sales", { fields: "Товары" })).rejects.toMatchObject({
      problem: { code: "unknown_field", param: "fields" },
    });
    await expect(getResourceItem(ctx, "sales", DOC, { fields: ["Товары"] })).rejects.toMatchObject({
      problem: { code: "unknown_field", param: "fields" },
    });
  });

  it("спорное имя двух полей — unknown_field, а не первое попавшееся", () => {
    const r = getResource("sales")!;
    const dup = {
      ...r,
      fields: [
        ...r.fields,
        { name: "dupA", onec: ["НесуществующееПолеA"], aliases: ["спорноеимя"], type: "string" as const },
        { name: "dupB", onec: ["НесуществующееПолеB"], aliases: ["спорноеимя"], type: "string" as const },
      ],
    };
    const t = { r: dup, props: new Set<string>(["Ref_Key", "Number"]), em: undefined };
    expect(resolveHeaderField(t, "спорноеимя")).toMatchObject({ kind: "ambiguous" });
    expect(resolveHeaderField(t, "СПОРНОЕИМЯ")).toMatchObject({ kind: "ambiguous" });
  });

  it("поле реестра без реквизита у этого документа — 422; у другого документа — ок", async () => {
    const { ctx } = setup();
    // contract есть у sales, но нет у payment-orders-outgoing (реальный разброс конфигурации).
    const ok = await listResource(ctx, "sales", { fields: "contract" });
    expect(ok.data[0]).toMatchObject({ counterparty: { id: BUYER } });
    await expect(listResource(ctx, "payment-orders-outgoing", { fields: "contract" })).rejects.toMatchObject({
      problem: { code: "unknown_field", param: "fields" },
    });
    // vat (СуммаНДС) есть у cash-receipts, но нет у sales.
    const vatOk = await listResource(ctx, "cash-receipts", { fields: "vat,суммандс" });
    expect(vatOk.data[0]).toMatchObject({ amount: 500 });
    await expect(listResource(ctx, "sales", { fields: "vat" })).rejects.toMatchObject({
      problem: { code: "unknown_field", param: "fields" },
    });
  });

  it("обычные варианты на других документах не сломаны, подсказка — по этому документу", async () => {
    const { ctx } = setup();
    const pay = await listResource(ctx, "payment-orders-outgoing", { fields: "number,date,posted" });
    expect(pay.data[0]).toMatchObject({ number: "9", posted: false });
    const cash = await getResourceItem(ctx, "cash-receipts", CASH_DOC, { fields: ["number", "amount"] });
    expect(cash.data).toMatchObject({ number: "7", amount: 500 });
    const err = await listResource(ctx, "payment-orders-outgoing", { fields: "contract" }).catch((e) => e);
    const hint = String(err?.problem?.hint ?? err?.hint ?? "");
    expect(hint).toContain("Доступно:");
    expect(hint).toContain("number");
  });

  it("в 1С уходят только опубликованные имена из $select", async () => {
    const { f, ctx } = setup();
    await listResource(ctx, "sales", { fields: "amount,docNumber,сумма" });
    const sel = lastSelect(f.gets);
    expect(sel).toContain("СуммаДокумента");
    expect(sel).toContain("Number");
    expect(sel).not.toContain("amount");
    expect(sel).not.toContain("docNumber");
    expect(sel).not.toContain("сумма");

    await getResourceItem(ctx, "sales", DOC, { fields: ["сумма"] });
    const cardSel = lastSelect(f.gets);
    expect(cardSel).toContain("СуммаДокумента");
    expect(cardSel).not.toContain("сумма");
  });
});
