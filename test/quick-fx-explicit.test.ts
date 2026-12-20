import { describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parseFxExplicit, tengeFxConflict } from "../src/tools/fx-explicit-rate.js";
import {
  BIN,
  BUYER,
  CONTRACT,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  VAT_NONE,
  fake1C,
  id,
  type Row,
  type Store,
} from "./support/fake-1c.js";
import { USD, usdStore } from "./support/usd-store.js";

/**
 * Явные «Курс взаиморасчётов» / «Кратность взаиморасчётов» в быстрых продажах:
 * строгая проверка, тенге 1/1 без молчаливой подмены, явная пара доходит до документа.
 * Только синтетика (fake-1c + usd-store), без сети и клиентских данных.
 */

const INVOICE = id(30);
const SALE_SET = "Document_РеализацияТоваровУслуг";
const INVOICE_SET = "Document_СчетНаОплатуПокупателю";
const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const USD_INVOICE = {
  buyer: BIN,
  date: "2026-10-08",
  lines: [{ name: SERVICE_NAME, quantity: 2, price: 500, kind: "service" }],
  paymentCode: "851",
};

function withInvoice(store: Store, cur: string, rate: number, mult = 1): Store {
  store[INVOICE_SET] = [
    {
      Ref_Key: INVOICE,
      Number: "00000000004",
      Date: "2026-10-07T12:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ВалютаДокумента_Key: cur,
      КурсВзаиморасчетов: rate,
      КратностьВзаиморасчетов: mult,
      УчитыватьНДС: false,
      СуммаВключаетНДС: false,
      СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета",
      СуммаДокумента: 1000,
      Услуги: [
        {
          LineNumber: 1,
          Номенклатура_Key: SERVICE,
          Содержание: SERVICE_NAME,
          Количество: 2,
          Цена: 500,
          Сумма: 1000,
          СтавкаНДС_Key: VAT_NONE,
          СуммаНДС: 0,
        },
      ],
      Товары: [],
    },
  ];
  store[SALE_SET] = [];
  return store;
}

const sale = (f: ReturnType<typeof fake1C>, args: Row) => f.call("write.sales.quick_sale", args);

describe("parseFxExplicit: строгая проверка явной пары", () => {
  it("rate без multiplier — за 1 единицу; пара — как есть, без домысла", () => {
    expect(parseFxExplicit(455.5, undefined)).toEqual({
      pair: { rate: 455.5, multiplier: 1, explicitRate: true, explicitMultiplier: false },
    });
    expect(parseFxExplicit(298.5, 100)).toEqual({
      pair: { rate: 298.5, multiplier: 100, explicitRate: true, explicitMultiplier: true },
    });
  });
  it("недопустимое: 0, отрицательное, NaN, Infinity, текст — ошибка с подсказкой", () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "500"]) {
      const r = parseFxExplicit(bad, undefined);
      expect("error" in r, String(bad)).toBe(true);
    }
    const r = parseFxExplicit(Number.NaN, undefined);
    expect(r).toMatchObject({ error: expect.objectContaining({ howTo: expect.stringMatching(/rate/) }) });
  });
  it("кратность: дробная, нулевая, нечисловая — ошибка; без rate — противоречие", () => {
    for (const bad of [1.5, 0, -1, Number.NaN, "100"]) {
      expect("error" in parseFxExplicit(455, bad), String(bad)).toBe(true);
    }
    const alone = parseFxExplicit(undefined, 100);
    expect(alone).toMatchObject({ error: expect.objectContaining({ howTo: expect.stringMatching(/rate/) }) });
  });
  it("тенге: явный иной курс — конфликт с понятной причиной, 1/1 — тихо", () => {
    expect(
      tengeFxConflict({ rate: 1, multiplier: 1, explicitRate: false, explicitMultiplier: false }),
    ).toBeUndefined();
    expect(
      tengeFxConflict({ rate: 1, multiplier: 1, explicitRate: true, explicitMultiplier: false }),
    ).toBeUndefined();
    const c = tengeFxConflict({ rate: 500, multiplier: 1, explicitRate: true, explicitMultiplier: false });
    expect(c).toMatchObject({
      reason: expect.stringMatching(/тенге/),
      howTo: expect.stringMatching(/Уберите rate/),
    });
    expect(
      tengeFxConflict({ rate: 1, multiplier: 100, explicitRate: false, explicitMultiplier: true }),
    ).toMatchObject({ howTo: expect.stringMatching(/Уберите rate/) });
  });
});

describe("quick_invoice: явный курс и кратность", () => {
  it("пара rate+multiplier — в предпросмотре и в фактически созданном документе, суммы без пересчёта", async () => {
    const f = fake1C({ store: usdStore() });
    const plan = sc(await f.quick({ ...USD_INVOICE, currency: "USD", rate: 460.25, multiplier: 10 }));
    expect(plan["ready"]).toBe(true);
    expect(plan["currency"]).toMatchObject({ code: "840", rate: 460.25, multiplier: 10 });
    expect(plan["notes"].join(" ")).toMatch(/курс и кратность переданы явно/);
    expect(plan["notes"].join(" ")).toMatch(/не пересчитываются/);
    const out = sc(
      await f.quick({
        ...USD_INVOICE,
        currency: "USD",
        rate: 460.25,
        multiplier: 10,
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(out).toMatchObject({ created: true });
    const body = f.posts.find((p) => p.set === INVOICE_SET)!.body;
    expect(body).toMatchObject({
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 460.25,
      КратностьВзаиморасчетов: 10,
      СуммаДокумента: 1000,
    });
    const svc = (body["Услуги"] as Row[])[0]!;
    expect(svc).toMatchObject({ Цена: 500, Сумма: 1000 });
  });

  it("rate без multiplier — за 1 единицу; ставка НДС при этом не трогается", async () => {
    const f = fake1C({ store: usdStore() });
    const plan = sc(await f.quick({ ...USD_INVOICE, rate: 455 }));
    expect(plan["ready"]).toBe(true);
    expect(plan["currency"]).toMatchObject({ code: "840", rate: 455, multiplier: 1 });
    const body = f.posts.find((p) => p.set === INVOICE_SET);
    expect(body).toBeUndefined();
    const out = sc(
      await f.quick({ ...USD_INVOICE, rate: 455, confirm: true, operationId: plan["operationId"] }),
    );
    expect(out).toMatchObject({ created: true });
    expect(f.posts.find((p) => p.set === INVOICE_SET)!.body).toMatchObject({
      КурсВзаиморасчетов: 455,
      КратностьВзаиморасчетов: 1,
    });
  });

  it("multiplier без rate — план не готов, поле rate, ничего не записано", async () => {
    const f = fake1C({ store: usdStore() });
    const plan = sc(await f.quick({ ...USD_INVOICE, multiplier: 100 }));
    expect(plan["ready"]).toBe(false);
    expect(plan["choices"]).toEqual([expect.objectContaining({ field: "rate" })]);
    expect(f.posts).toEqual([]);
  });

  it("тенге + явный курс 500: план не готов, понятная причина, записи нет (не молча 1 с успехом)", async () => {
    const store = usdStore();
    Object.assign(store["Catalog_ДоговорыКонтрагентов"]![0]!, { ВалютаВзаиморасчетов_Key: KZT });
    const f = fake1C({ store });
    const plan = sc(await f.quick({ ...USD_INVOICE, rate: 500 }));
    expect(plan["ready"]).toBe(false);
    expect(plan["choices"]).toEqual([
      expect.objectContaining({ field: "rate", howTo: expect.stringMatching(/Уберите rate/) }),
    ]);
    expect(plan["currency"]).toMatchObject({ code: "398", rate: 1, multiplier: 1 });
    expect(f.posts).toEqual([]);
    // confirm без готового плана невозможен: неготовый план не выдаёт operationId, запись не создаётся.
    const retry = await f.quick({
      ...USD_INVOICE,
      rate: 500,
      confirm: true,
      operationId: plan["operationId"],
    });
    expect(retry.isError).toBe(true);
    expect(f.posts).toEqual([]);
  });

  it("NaN/Infinity: zod-валидация отклоняет, тихой записи нет; план напрямую тоже блокирует", async () => {
    const f = fake1C({ store: usdStore() });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await f.quick({ ...USD_INVOICE, rate: bad });
      expect(res.isError, String(bad)).toBe(true);
    }
    expect(f.posts).toEqual([]);
    // Тот же guard на уровне плана (мимо zod, программный вызов): блокирующее поле rate.
    const { planQuickInvoice } = await import("../src/tools/quick-invoice.js");
    const direct = await planQuickInvoice(f.conn, {
      buyer: BIN,
      date: "2026-10-08",
      lines: [{ name: SERVICE_NAME, quantity: 1, price: 100, kind: "service" }],
      rate: Number.NaN,
      sumIncludesVat: true,
      confirm: false,
    });
    expect(direct.ready).toBe(false);
    expect(direct.choices).toEqual(expect.arrayContaining([expect.objectContaining({ field: "rate" })]));
  });
});

describe("quick_sale: явный курс и кратность", () => {
  it("на основании счёта: явная пара перебивает регистр — в предпросмотре и в созданной реализации", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const plan = sc(await sale(f, { basis: INVOICE, date: "2026-10-12", rate: 470.5, multiplier: 5 }));
    expect(plan["ready"]).toBe(true);
    expect(plan["currency"]).toMatchObject({ rate: 470.5, multiplier: 5 });
    expect(plan["notes"].join(" ")).toMatch(/переданы явно/);
    expect(plan["notes"].join(" ")).toMatch(/без пересчёта/);
    const done = sc(
      await sale(f, {
        basis: INVOICE,
        date: "2026-10-12",
        rate: 470.5,
        multiplier: 5,
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(done).toMatchObject({ created: true });
    const body = f.posts.find((p) => p.set === SALE_SET)!.body;
    expect(body).toMatchObject({
      КурсВзаиморасчетов: 470.5,
      КратностьВзаиморасчетов: 5,
      СуммаДокумента: 1000,
    });
  });

  it("на основании счёта без явного курса: курс регистра на дату реализации, суммы строк как в счёте", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const plan = sc(await sale(f, { basis: INVOICE, date: "2026-10-12" }));
    expect(plan["ready"]).toBe(true);
    expect(plan["currency"]).toMatchObject({ rate: 453.93, multiplier: 1 });
    expect(plan["notes"].join(" ")).toMatch(/на дату реализации/);
  });

  it("тенге-реализация + явный курс: план не готов, записи нет", async () => {
    const store = withInvoice(usdStore(), KZT, 1);
    Object.assign(store["Catalog_ДоговорыКонтрагентов"]![0]!, { ВалютаВзаиморасчетов_Key: KZT });
    const f = fake1C({ store });
    const plan = sc(await sale(f, { basis: INVOICE, date: "2026-10-12", rate: 500 }));
    expect(plan["ready"]).toBe(false);
    expect(plan["choices"]).toEqual([expect.objectContaining({ field: "rate" })]);
    expect(f.posts).toEqual([]);
  });

  it("без основания: явный курс пробрасывается в план внутренней quick_invoice", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const plan = sc(
      await sale(f, {
        buyer: BIN,
        date: "2026-10-12",
        lines: [{ name: SERVICE_NAME, quantity: 1, price: 100, kind: "service" }],
        rate: 477.75,
      }),
    );
    expect(plan["ready"]).toBe(true);
    expect(plan["currency"]).toMatchObject({ rate: 477.75, multiplier: 1 });
  });
});
