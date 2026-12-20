/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext } from "../src/rest/router.js";
import { baseStore, BUYER, KZT, ORG, fake1C, id, type Store } from "./support/fake-1c.js";

/**
 * Сверка банковских сумм уже на предпросмотре REST (src/core/engine.ts::prepareCreate
 * вызывает assertBankDocumentAmounts до подписания плана, как старый write.ts и OData-клиент).
 * До исправления конфликт «СуммаВзаиморасчетов=0 при платеже в той же валюте» давал зелёную
 * карточку 202, а при confirm — 422 «Сумма взаиморасчётов расходится...» с writeAttempted:false
 * и нулём POST. Теперь та же ошибка — штатный 422 предпросмотра с указанием строки.
 * Перевод между своими счетами без договора (ПереводНаДругойСчет) общей сверкой
 * как оплата поставщику не считается — законный перевод проходит 202 → 201.
 * Синтетика, без привязок к реальным данным.
 */

const PP = "Document_ПлатежноеПоручениеИсходящее";
const SECTION = "РасшифровкаПлатежа";
const KZT_CONTRACT = id(730);
const BACKEND = { configured: true, authorized: true };

function setup() {
  const store: Store = baseStore();
  store[PP] = [];
  store["Catalog_ДоговорыКонтрагентов"]!.push({
    Ref_Key: KZT_CONTRACT,
    Description: "тенговый договор",
    Owner_Key: BUYER,
    Организация_Key: ORG,
    ВалютаВзаиморасчетов_Key: KZT,
    IsFolder: false,
    DeletionMark: false,
  });
  const header = (name: string, type?: string) => (type ? { name, type } : { name });
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [PP]: {
        properties: [
          header("Ref_Key"),
          header("Number"),
          header("Date", "Edm.DateTime"),
          header("Posted", "Edm.Boolean"),
          header("DeletionMark"),
          header("Организация_Key", "Edm.Guid"),
          header("Контрагент_Key", "Edm.Guid"),
          header("ВалютаДокумента_Key", "Edm.Guid"),
          header("СуммаДокумента", "Edm.Double"),
          header("ВидОперации"),
          header(SECTION, `Collection(StandardODATA.${PP}_${SECTION}_RowType)`),
        ],
      },
      [`${PP}_${SECTION}`]: {
        properties: [
          header("LineNumber"),
          header("ДоговорКонтрагента_Key", "Edm.Guid"),
          header("СуммаПлатежа", "Edm.Double"),
          header("КурсВзаиморасчетов", "Edm.Double"),
          header("КратностьВзаиморасчетов"),
          header("СуммаВзаиморасчетов", "Edm.Double"),
          header("ВалютаВзаиморасчетов_Key", "Edm.Guid"),
        ],
      },
    },
  });
  const operations = new MemoryOperationStore();
  const ctx: RestContext = { conn: f.conn, channel: "http", confirm: BACKEND, operations };
  const call = (method: string, path: string, req: Record<string, unknown> = {}) =>
    dispatch(ctx, { method, path, ...req });
  const confirm = (op: string) => call("POST", `/v1/operations/${op}/confirm`, {});
  return { f, call, confirm };
}

const bodyOf = (res: { body?: unknown }) => res.body as Record<string, any>;
const baseBody = (extra: Record<string, unknown> = {}) => ({
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  Date: "2026-10-07T00:00:00",
  СуммаДокумента: 10000,
  ...extra,
});

describe("REST prepareCreate сверяет банковские суммы до карточки 202", () => {
  it("ПрочееСписание без договора, 0 взаиморасчётов при платеже: 422 на предпросмотре, ноль POST", async () => {
    const { f, call } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: baseBody({
        ВидОперации: "ПрочееСписаниеБезналичныхДенежныхСредств",
        [SECTION]: [
          {
            СуммаПлатежа: 10000,
            СуммаВзаиморасчетов: 0,
            КурсВзаиморасчетов: 1,
            КратностьВзаиморасчетов: "1",
          },
        ],
      }),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(bodyOf(res)).toMatchObject({ code: "invalid_input" });
    // Понятное сообщение: какая сумма и какая строка конфликтуют.
    expect(JSON.stringify(res.body)).toContain("Сумма взаиморасчётов расходится");
    expect(JSON.stringify(res.body)).toContain(`${SECTION}[1].СуммаВзаиморасчетов`);
    expect(f.posts).toHaveLength(0);
  });

  it("ПереводНаДругойСчет без договора той же строкой: 202, confirm пишет 201", async () => {
    const { f, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: baseBody({
        ВидОперации: "ПереводНаДругойСчет",
        [SECTION]: [
          {
            СуммаПлатежа: 10000,
            СуммаВзаиморасчетов: 0,
            КурсВзаиморасчетов: 1,
            КратностьВзаиморасчетов: "1",
          },
        ],
      }),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const done = await confirm(bodyOf(res).operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
  });

  it("ОплатаПоставщику с совпадающими суммами по тенговому договору: 202, confirm пишет 201", async () => {
    const { f, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: baseBody({
        ВидОперации: "ОплатаПоставщику",
        [SECTION]: [
          {
            ДоговорКонтрагента_Key: KZT_CONTRACT,
            СуммаПлатежа: 5000,
            КурсВзаиморасчетов: 1,
            КратностьВзаиморасчетов: "1",
            СуммаВзаиморасчетов: 5000,
          },
        ],
        СуммаДокумента: 5000,
      }),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const done = await confirm(bodyOf(res).operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    const sent = (f.posts[0]!.body[SECTION] as Array<Record<string, unknown>>)[0]!;
    expect(sent).toMatchObject({ СуммаПлатежа: 5000, СуммаВзаиморасчетов: 5000 });
  });
});
