import { describe, expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { connectionToolCaller, toolWriteCaller } from "../src/rest/tool-caller.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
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
} from "./support/fake-1c.js";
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
  const res = await dispatch(ctxFor(f), { method: "POST", path: "/v1/prepare", body });
  return res;
};

describe("prepare сквозной: явная пара rate/multiplier не теряется", () => {
  it("quick-sale на основании: basis + rate/multiplier доходят до writeWith", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: { basis: INVOICE, rate: 470.5, multiplier: 5 },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    const writeWith = body.writeWith as { args: Record<string, unknown> } | undefined;
    expect(writeWith).toBeDefined();
    expect(writeWith!.args).toMatchObject({ basis: INVOICE, rate: 470.5, multiplier: 5 });
    expect(f.posts).toEqual([]);
  });

  it("quick-sale на основании: имена 1С КурсВзаиморасчетов/КратностьВзаиморасчетов маппятся", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const res = await prepare(f, {
      target: "quick-sale",
      date: "2026-10-12",
      draft: { basis: INVOICE, КурсВзаиморасчетов: 471.25, КратностьВзаиморасчетов: 10 },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    const writeWith = body.writeWith as { args: Record<string, unknown> } | undefined;
    expect(writeWith).toBeDefined();
    expect(writeWith!.args).toMatchObject({ rate: 471.25, multiplier: 10 });
  });

  it("quick-invoice: договор с валютой + явная пара, без тихого пропуска", async () => {
    const f = fake1C({ store: usdStore() });
    const res = await prepare(f, {
      target: "quick-invoice",
      date: "2026-10-08",
      draft: {
        buyer: BIN,
        lines: [{ name: SERVICE_NAME, quantity: 2, price: 500, kind: "service" }],
        rate: 460.25,
        multiplier: 10,
      },
    });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    const writeWith = body.writeWith as { args: Record<string, unknown> } | undefined;
    expect(writeWith).toBeDefined();
    expect(writeWith!.args).toMatchObject({ rate: 460.25, multiplier: 10 });
  });

  it("full dispatch: confirm quick_sale сохраняет явную пару в документе", async () => {
    const f = fake1C({ store: withInvoice(usdStore(), USD, 453.65) });
    const plan = (await f.call("write.sales.quick_sale", {
      basis: INVOICE,
      date: "2026-10-12",
      rate: 470.5,
      multiplier: 5,
    })) as unknown as { structuredContent: Record<string, unknown> };
    const sc = plan.structuredContent;
    expect(sc["ready"]).toBe(true);
    const done = (await f.call("write.sales.quick_sale", {
      basis: INVOICE,
      date: "2026-10-12",
      rate: 470.5,
      multiplier: 5,
      confirm: true,
      operationId: sc["operationId"] as string,
    })) as unknown as { structuredContent: Record<string, unknown> };
    expect(done.structuredContent).toMatchObject({ created: true });
    const posted = f.posts.find((p) => p.set === SALE_SET)!;
    expect(posted.body).toMatchObject({ КурсВзаиморасчетов: 470.5, КратностьВзаиморасчетов: 5 });
  });

  it("на основании при неизвестной валюте явная пара не игнорируется тихо", async () => {
    const store = withInvoice(usdStore(), USD, 453.65);
    // Ломаем валюту договора и счёта: ни договор, ни основание валюту не подтверждают.
    for (const c of store.Catalog_ДоговорыКонтрагентов ?? [])
      delete (c as Record<string, unknown>)["ВалютаВзаиморасчетов_Key"];
    delete (store[INVOICE_SET]![0] as Record<string, unknown>)["ВалютаДокумента_Key"];
    const f = fake1C({ store });
    const res = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-12", rate: 470.5 });
    const sc = (res as unknown as { structuredContent: Record<string, unknown> }).structuredContent;
    expect(sc["ready"]).toBe(false);
    expect(JSON.stringify(sc["choices"])).toMatch(/rate/);
    expect(f.posts).toEqual([]);
    void KZT;
  });
});
