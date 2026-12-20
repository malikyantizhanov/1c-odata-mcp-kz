/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext } from "../src/rest/router.js";
import { fake1C, id, BUYER, KZT, ORG, type Store } from "./support/fake-1c.js";
import { usdStore } from "./support/usd-store.js";

/**
 * Сквозной REST для активных строк расшифровки (KZT/KZT 1/1):
 * POST/preview + confirm реально пишут 1/1 и сумму в 1С по подтверждённым реквизитам,
 * явное противоречие (курс 500 при KZT/KZT) блокируется до записи.
 * Покрывает prepareCreate (уже был), prepareUpdate и prepareLines через общий
 * fillSettlementActiveLines: только изменяемые строки, без других таблиц,
 * пустые техстроки и обмен не трогаем. Синтетика, без привязок к реальным данным.
 */

const PP = "Document_ПлатежноеПоручениеИсходящее";
const KZT_CONTRACT = id(90);
const DOC_LINES = id(711);
const DOC_UPDATE = id(712);
const BACKEND = { configured: true, authorized: true };

function setup() {
  const store: Store = usdStore();
  store["Catalog_ДоговорыКонтрагентов"]!.push({
    Ref_Key: KZT_CONTRACT,
    Description: "тенговый",
    Owner_Key: BUYER,
    Организация_Key: ORG,
    ВалютаВзаиморасчетов_Key: KZT,
    IsFolder: false,
    DeletionMark: false,
  });
  // Долларовый договор из usdStore уже привязан к BUYER/ORG (CONTRACT), валюта USD.
  const pay = (ref: string, no: string, extra: Record<string, unknown> = {}) => ({
    Ref_Key: ref,
    Number: no,
    Date: "2026-10-07T10:00:00",
    Posted: false,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: KZT_CONTRACT,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1000,
    ...extra,
  });
  const kztLine = (sum: number, extra: Record<string, unknown> = {}) => ({
    LineNumber: "1",
    ДоговорКонтрагента_Key: KZT_CONTRACT,
    СуммаПлатежа: sum,
    КурсВзаиморасчетов: 1,
    КратностьВзаиморасчетов: "1",
    СуммаВзаиморасчетов: sum,
    ...extra,
  });
  store[PP] = [
    pay(DOC_LINES, "11", { РасшифровкаПлатежа: [kztLine(1000)] }),
    pay(DOC_UPDATE, "12", { РасшифровкаПлатежа: [kztLine(1000)] }),
  ];
  const headerOf = (row: Record<string, unknown>) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]))
      .map((name) => ({ name }));
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [PP]: {
        properties: [
          ...headerOf(store[PP]![0]!),
          { name: "ВидОперации" },
          { name: "РасшифровкаПлатежа", type: `Collection(StandardODATA.${PP}_РасшифровкаПлатежа_RowType)` },
        ],
      },
      [`${PP}_РасшифровкаПлатежа`]: {
        properties: [
          { name: "ДоговорКонтрагента_Key", type: "Edm.String" },
          { name: "СуммаПлатежа", type: "Edm.Double" },
          { name: "КурсВзаиморасчетов", type: "Edm.Double" },
          { name: "КратностьВзаиморасчетов", type: "Edm.String" },
          { name: "СуммаВзаиморасчетов", type: "Edm.Double" },
        ],
        navigations: [
          {
            name: "ДоговорКонтрагента",
            toType: "StandardODATA.Catalog_ДоговорыКонтрагентов",
            collection: false,
          },
        ],
      },
    },
  });
  const operations = new MemoryOperationStore();
  const ctx: RestContext = { conn: f.conn, channel: "http", confirm: BACKEND, operations };
  const call = (method: string, path: string, req: Record<string, unknown> = {}) =>
    dispatch(ctx, { method, path, ...req });
  const confirm = (op: string) => call("POST", `/v1/operations/${op}/confirm`, {});
  return { f, store, call, confirm };
}

const bodyOf = (res: { body?: unknown }) => res.body as Record<string, any>;
const rowsOf = (payload: Record<string, any>) =>
  (payload.РасшифровкаПлатежа ?? payload.tables?.РасшифровкаПлатежа) as Array<Record<string, any>>;

describe("REST расшифровки: 1/1 и сумма реально уходят в 1С, противоречие блокируется", () => {
  it("POST create: preview доводит до 1/1 и суммы, confirm пишет их в 1С", async () => {
    const { f, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        РасшифровкаПлатежа: [{ ДоговорКонтрагента_Key: KZT_CONTRACT, СуммаПлатежа: 5000 }],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(rowsOf(p.payload)[0]).toMatchObject({
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 5000,
    });
    expect(f.posts).toEqual([]);
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    const sent = (f.posts[0]!.body.РасшифровкаПлатежа as Array<Record<string, unknown>>)[0]!;
    expect(sent).toMatchObject({
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 5000,
    });
  });

  it("PATCH lines: авто-сумма KZT/KZT обновляется за новым платежом и уходит в 1С", async () => {
    const { f, store, call, confirm } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${DOC_LINES}/lines/РасшифровкаПлатежа/1`,
      {
        body: { СуммаПлатежа: 2000 },
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    // Ранее автоматически рассчитанная сумма (1000 = старый платёж) обновилась до 2000, а не заблокировалась.
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 2000,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 2000,
    });
    expect(f.patches).toEqual([]);
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(f.patches).toHaveLength(1);
    const sent = f.patches[0]!.body.РасшифровкаПлатежа as Array<Record<string, unknown>>;
    expect(sent[0]).toMatchObject({ СуммаВзаиморасчетов: 2000, КурсВзаиморасчетов: 1 });
    expect(sent.map((r) => r.LineNumber)).toEqual(["1"]);
    expect(store[PP]!.find((r) => r.Ref_Key === DOC_LINES)).toMatchObject({
      РасшифровкаПлатежа: [expect.objectContaining({ СуммаПлатежа: 2000, СуммаВзаиморасчетов: 2000 })],
    });
  });

  it("PATCH lines: явный курс 500 при KZT/KZT блокируется до записи", async () => {
    const { f, call } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${DOC_LINES}/lines/РасшифровкаПлатежа/1`,
      {
        body: { КурсВзаиморасчетов: 500 },
      },
    );
    expect(res.status).toBe(422);
    expect(bodyOf(res)).toMatchObject({ code: "invalid_input" });
    expect(JSON.stringify(bodyOf(res))).toMatch(/KZT→KZT/);
    expect(f.patches).toEqual([]);
    expect(f.posts).toEqual([]);
  });

  it("PATCH документа: изменённая строка расшифровки доводится до 1/1, пустая техстрока и обмен не трогаем", async () => {
    const { f, call, confirm } = setup();
    // Документная правка: прислана часть целиком с новым платежом, старая авто-сумма 1000 carried over.
    const res = await call("PATCH", `/v1/documents/payment-orders-outgoing/${DOC_UPDATE}`, {
      body: {
        РасшифровкаПлатежа: [
          {
            ДоговорКонтрагента_Key: KZT_CONTRACT,
            СуммаПлатежа: 3000,
            КурсВзаиморасчетов: 1,
            КратностьВзаиморасчетов: "1",
            СуммаВзаиморасчетов: 1000,
          },
        ],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 3000,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 3000,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(f.patches).toHaveLength(1);
    expect(f.patches[0]!.body.РасшифровкаПлатежа as Array<unknown>).toHaveLength(1);
  });
});
