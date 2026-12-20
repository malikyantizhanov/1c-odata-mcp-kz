import { describe, expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { connectionToolCaller, toolWriteCaller } from "../src/rest/tool-caller.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { BIN, BUYER, CONTRACT, ORG, SERVICE, SERVICE_NAME, VAT_NONE, fake1C, id } from "./support/fake-1c.js";
import { USD, usdStore } from "./support/usd-store.js";

const INVOICE = id(30);
const SALE_SET = "Document_РеализацияТоваровУслуг";
const INVOICE_SET = "Document_СчетНаОплатуПокупателю";

function withInvoice(store: ReturnType<typeof usdStore>, cur: string, rate: number, mult = 1) {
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

const ctxFor = (f: ReturnType<typeof fake1C>) => ({
  channel: "http" as const,
  conn: f.conn,
  callTool: connectionToolCaller(f.conn),
  callWriteTool: toolWriteCaller(f.conn),
  operations: new MemoryOperationStore(),
});

const prepare = async (f: ReturnType<typeof fake1C>, body: unknown) => {
  const res = await dispatch(ctxFor(f), {
    method: "POST",
    path: "/v1/prepare",
    body,
  });
  return res;
};

const noWriteWith = (body: Record<string, unknown>) =>
  (body.writeWith as { args: Record<string, unknown> } | undefined) === undefined;

/**
 * Коллизии синонимов курса/кратности для quick-sale/quick-invoice:
 * дубликаты с разными значениями, чужой тип данных и кратность без курса
 * не должны тихо отбрасываться, перезаписываться или превращаться в готовность.
 * Вся синтетика — из test/support/fake-1c.ts и usd-store.ts.
 */
describe("prepare fx-alias: коллизии не становятся готовностью", () => {
  it("quick-sale: rate и КурсВзаиморасчетов с разными значениями — не готов", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: { basis: INVOICE, rate: 470.5, КурсВзаиморасчетов: 471.25 },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(noWriteWith(body)).toBe(true);
    expect(JSON.stringify(body.questions ?? body.validationIssues ?? body)).toMatch(/rate|Курс/i);
    expect(f.posts).toEqual([]);
  });

  it("quick-sale: multiplier и КратностьВзаиморасчетов с разными значениями — не готов", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: {
        basis: INVOICE,
        rate: 470.5,
        multiplier: 5,
        КратностьВзаиморасчетов: 10,
      },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(noWriteWith(body)).toBe(true);
    expect(JSON.stringify(body.questions ?? body.validationIssues ?? body)).toMatch(/multiplier|Кратность/i);
    expect(f.posts).toEqual([]);
  });

  it("quick-sale: корень и fields с разным курсом — не готов, без тихой перезаписи", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: {
        basis: INVOICE,
        rate: 470.5,
        fields: { КурсВзаиморасчетов: 471.25 },
      },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(noWriteWith(body)).toBe(true);
    expect(f.posts).toEqual([]);
  });

  it("quick-sale: курс строкой — не готов, без тихого сброса к 1/1", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: { basis: INVOICE, КурсВзаиморасчетов: "471.25" },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(noWriteWith(body)).toBe(true);
    expect(f.posts).toEqual([]);
  });

  it("quick-sale: курс кодом валюты — не готов", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: { basis: INVOICE, rate: "USD" },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(noWriteWith(body)).toBe(true);
    expect(f.posts).toEqual([]);
  });

  it("quick-sale: дробная кратность — не готов", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: { basis: INVOICE, rate: 470.5, multiplier: 2.5 },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(noWriteWith(body)).toBe(true);
    expect(f.posts).toEqual([]);
  });

  it("quick-sale: кратность без курса — не готов, вопрос про rate", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: { basis: INVOICE, КратностьВзаиморасчетов: 10 },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(noWriteWith(body)).toBe(true);
    expect(JSON.stringify(body.questions ?? body)).toMatch(/rate/);
    expect(f.posts).toEqual([]);
  });

  it("quick-sale: legacy-синонимы exchangeRate/rateMultiplicity маппятся в rate/multiplier", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: { basis: INVOICE, exchangeRate: 471.25, rateMultiplicity: 10 },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    const writeWith = body.writeWith as { args: Record<string, unknown> } | undefined;
    expect(writeWith).toBeDefined();
    expect(writeWith!.args).toMatchObject({ rate: 471.25, multiplier: 10 });
    expect(f.posts).toEqual([]);
  });

  it("quick-invoice: дубликаты rate с разными значениями — не готов", async () => {
    const f = fake1C({ store: usdStore() });
    const res = await prepare(f, {
      target: "quick-invoice",
      date: "2026-10-08",
      draft: {
        buyer: BIN,
        lines: [{ name: SERVICE_NAME, quantity: 2, price: 500, kind: "service" }],
        rate: 460.25,
        КурсВзаиморасчетов: 461.5,
      },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(noWriteWith(body)).toBe(true);
    expect(f.posts).toEqual([]);
  });
});
