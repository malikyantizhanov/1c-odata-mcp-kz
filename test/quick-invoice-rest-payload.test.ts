/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import type { ToolCaller } from "../src/core/reports.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import {
  BANK_ACC,
  BIN,
  BUYER,
  CONTRACT,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  UNIT,
  baseStore,
  fake1C,
  id,
  type Store,
} from "./support/fake-1c.js";
import { USD, usdStore } from "./support/usd-store.js";

/**
 * REST POST /v1/workflows/quick-invoice: summary несёт ТОЧНУЮ materialized копию payload,
 * подготовленного для записи (invoiceStep.payload, ключ `payload`) — как у quick-sale.
 * Никакой новой генерации: только данные строки подготовленных шагов. Legacy MCP не меняется.
 * Синтетика на подставной 1С: USD с явным курсом/кратностью, goods + service на существующих справочниках.
 */

const QUICK = "write.sales.quick_invoice";
const INVOICES = "Document_СчетНаОплатуПокупателю";
const PATH = "/v1/workflows/quick-invoice";
const BACKEND = { configured: true, authorized: true };
const GOODS = id(70);
const GOODS_NAME = "Кабель UTP cat.6";

function storeWithGoods(): Store {
  const store = usdStore();
  store["Catalog_Номенклатура"]!.push({
    Ref_Key: GOODS,
    Code: "00000000020",
    Description: GOODS_NAME,
    НаименованиеПолное: GOODS_NAME,
    Услуга: false,
    БазоваяЕдиницаИзмерения_Key: UNIT,
    IsFolder: false,
    DeletionMark: false,
  });
  // Плательщик НДС — чтобы payload нёс УчитыватьНДС/СтавкаНДС/СуммуНДС строк.
  store["Catalog_Организации"]![0]!.НомерСвидетельстваПоНДС = "0012345";
  return store;
}

const bodyInput = {
  buyer: BIN,
  date: "2026-10-08",
  currency: "USD",
  rate: 470,
  multiplier: 1,
  lines: [
    { name: SERVICE_NAME, quantity: 1, price: 1000, kind: "service" },
    { name: GOODS_NAME, quantity: 2, price: 2000, kind: "goods" },
  ],
};

function setup(store: Store) {
  const f = fake1C({ store, printOnCreate: false });
  const real = toolWriteCaller(f.conn);
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const caller: ToolCaller = async (name, args) => {
    calls.push({ name, args });
    return real(name, args);
  };
  const now = Date.now();
  const operations = new MemoryOperationStore({ now: () => now });
  const call = (
    method: string,
    path: string,
    req: Partial<RestRequest> = {},
    extra: Partial<RestContext> = {},
  ): Promise<RestResponse> =>
    dispatch(
      { conn: f.conn, channel: "http", confirm: BACKEND, operations, callWriteTool: caller, ...extra },
      { method, path, ...req },
    );
  return { f, calls, call };
}

const body = (res: RestResponse) => res.body as Record<string, any>;

describe("REST quick-invoice: summary.payload — materialized копия payload записи", () => {
  it("preview несёт payload с курсом/кратностью/реквизитами; GET операции и confirm-shipment совпадают", async () => {
    const { f, calls, call } = setup(storeWithGoods());
    const res = await call("POST", PATH, { body: bodyInput });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = body(res);
    const payload = p.card?.summary?.payload as Record<string, any> | undefined;
    expect(payload, "summary.payload отсутствует").toBeDefined();
    // Материализованные реквизиты шага invoice — найденные/назначенные ссылки, без домыслов.
    expect(payload).toMatchObject({
      Posted: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 470,
      КратностьВзаиморасчетов: 1,
      УчитыватьНДС: true,
      СуммаВключаетНДС: true,
    });
    expect(String(payload!["Date"])).toMatch(/^2026-10-08T/);
    expect(payload!["СуммаДокумента"]).toBe(p.card.summary.totals.total);
    // Табличные части — goods и service на существующих типизированных справочниках.
    expect(payload!["Услуги"]).toHaveLength(1);
    expect(payload!["Услуги"][0]).toMatchObject({
      Номенклатура_Key: SERVICE,
      Количество: 1,
      Цена: 1000,
    });
    expect(payload!["Товары"]).toHaveLength(1);
    expect(payload!["Товары"][0]).toMatchObject({
      Номенклатура_Key: GOODS,
      Количество: 2,
      Цена: 2000,
      ЕдиницаИзмерения_Key: UNIT,
      Коэффициент: 1,
    });
    expect(f.posts.filter((x) => x.set === INVOICES)).toEqual([]);

    // Сохранённый preview по GET той же операции — тот же payload.
    const open = await call("GET", `/v1/operations/${p.operationId}`);
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    expect(body(open).card.summary.payload).toEqual(payload);

    // Confirm пишет ровно согласованный payload (+ назначенный Ref_Key), без фантомных ссылок.
    const done = await call("POST", `/v1/operations/${p.operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    const posts = f.posts.filter((x) => x.set === INVOICES);
    expect(posts).toHaveLength(1);
    const sent = posts[0]!.body as Record<string, any>;
    expect(sent).toMatchObject({ Ref_Key: p.plannedId, Posted: false });
    const { Ref_Key: _ref, ...sentRest } = sent;
    expect(sentRest).toEqual(payload);
    // Confirm — тот же инструмент с теми же аргументами, confirm=true и operationId предпросмотра.
    expect(calls.map((c) => [c.name, c.args.confirm ?? false])).toEqual([
      [QUICK, false],
      [QUICK, true],
    ]);
  });

  it("legacy MCP (restWorkflow=false) payload не отдаёт — только REST", async () => {
    const store = baseStore();
    const f = fake1C({ store });
    const plan = (
      await f.quick({
        buyer: BIN,
        date: "2026-10-08",
        lines: [{ name: SERVICE_NAME, quantity: 1, price: 47, kind: "service" }],
      })
    ).structuredContent as Record<string, any>;
    expect(plan.ready).toBe(true);
    expect(plan).not.toHaveProperty("payload");
    expect(plan).not.toHaveProperty("sumIncludesVat");
    expect(f.posts).toEqual([]);
    expect(BANK_ACC).toBeTruthy();
    expect(KZT).toBeTruthy();
  });
});
