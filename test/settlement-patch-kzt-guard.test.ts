/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext } from "../src/rest/router.js";
import { fake1C, id, BUYER, CONTRACT, KZT, ORG, type Store } from "./support/fake-1c.js";
import { USD, usdStore } from "./support/usd-store.js";

/**
 * PATCH-сторож авто-сумм расшифровки: автоподстановка суммы расчётов за суммой
 * платежа живёт только внутри общего метода при ДОКАЗАННОЙ текущей паре KZT/KZT.
 * Для чужих валют, неизвестных, сменённых договора/валюты молча ничего не правим:
 * ложное совпадение сумм не трогаем, явное противоречие отклоняем до записи.
 * Номера строк в заметках — фактические (строки 10/11 не портятся).
 * Синтетика, без привязок к реальным данным.
 */

const PP = "Document_ПлатежноеПоручениеИсходящее";
const KZT_CONTRACT = id(90);
const KZT_CONTRACT2 = id(94);
const NO_CUR_CONTRACT = id(95);
const DOC_KZT = id(720);
const DOC_USD = id(721);
const DOC_NOCUR = id(722);
const DOC_MANY = id(723);
const DOC_SWITCH = id(724);
const BACKEND = { configured: true, authorized: true };

const kztLine = (sum: number, extra: Record<string, unknown> = {}) => ({
  LineNumber: "1",
  ДоговорКонтрагента_Key: KZT_CONTRACT,
  СуммаПлатежа: sum,
  КурсВзаиморасчетов: 1,
  КратностьВзаиморасчетов: "1",
  СуммаВзаиморасчетов: sum,
  ...extra,
});

function setup() {
  const store: Store = usdStore();
  store["Catalog_ДоговорыКонтрагентов"]!.push(
    {
      Ref_Key: KZT_CONTRACT,
      Description: "тенговый",
      Owner_Key: BUYER,
      Организация_Key: ORG,
      ВалютаВзаиморасчетов_Key: KZT,
      IsFolder: false,
      DeletionMark: false,
    },
    {
      Ref_Key: KZT_CONTRACT2,
      Description: "тенговый второй",
      Owner_Key: BUYER,
      Организация_Key: ORG,
      ВалютаВзаиморасчетов_Key: KZT,
      IsFolder: false,
      DeletionMark: false,
    },
    {
      Ref_Key: NO_CUR_CONTRACT,
      Description: "без валюты",
      Owner_Key: BUYER,
      Организация_Key: ORG,
      IsFolder: false,
      DeletionMark: false,
    },
  );
  // Долларовый договор из usdStore (CONTRACT) уже привязан к BUYER/ORG, валюта USD.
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
  const manyRows = Array.from({ length: 11 }, (_, i) => ({
    LineNumber: String(i + 1),
    ДоговорКонтрагента_Key: KZT_CONTRACT,
    СуммаПлатежа: (i + 1) * 100,
    КурсВзаиморасчетов: 1,
    КратностьВзаиморасчетов: "1",
    СуммаВзаиморасчетов: (i + 1) * 100,
  }));
  store[PP] = [
    pay(DOC_KZT, "21", { РасшифровкаПлатежа: [kztLine(1000)] }),
    pay(DOC_SWITCH, "22", { РасшифровкаПлатежа: [kztLine(1000)] }),
    // Ложное совпадение: валюта иностранная, а суммы численно равны.
    pay(DOC_USD, "23", {
      ВалютаДокумента_Key: USD,
      ДоговорКонтрагента_Key: CONTRACT,
      РасшифровкаПлатежа: [
        {
          LineNumber: "1",
          ДоговорКонтрагента_Key: CONTRACT,
          СуммаПлатежа: 500,
          КурсВзаиморасчетов: 453.65,
          КратностьВзаиморасчетов: "1",
          СуммаВзаиморасчетов: 500,
        },
      ],
    }),
    // Неизвестная валюта: у договора нет валюты, курс и сумма не заполнены.
    pay(DOC_NOCUR, "24", {
      РасшифровкаПлатежа: [{ LineNumber: "1", ДоговорКонтрагента_Key: NO_CUR_CONTRACT, СуммаПлатежа: 500 }],
    }),
    pay(DOC_MANY, "25", { РасшифровкаПлатежа: manyRows }),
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
          { name: "ВалютаВзаиморасчетов_Key", type: "Edm.String" },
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
const notesOf = (p: Record<string, any>) =>
  [
    ...(((p.card as Record<string, any> | undefined)?.notes as string[] | undefined) ?? []),
    ...((p.notes as string[] | undefined) ?? []),
  ].map(String);

describe("PATCH-сторож авто-сумм расшифровки", () => {
  it("KZT/KZT: простой PATCH платежа доводит сохранённую авто-сумму", async () => {
    const { call, confirm } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${DOC_KZT}/lines/РасшифровкаПлатежа/1`,
      {
        body: { СуммаПлатежа: 2000 },
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 2000,
      СуммаВзаиморасчетов: 2000,
      КурсВзаиморасчетов: 1,
    });
    expect(notesOf(p).join(" ")).toMatch(/строка 1/);
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
  });

  it("USD: ложное совпадение сумм молча не переписываем", async () => {
    const { f, store, call, confirm } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${DOC_USD}/lines/РасшифровкаПлатежа/1`,
      {
        body: { СуммаПлатежа: 600 },
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    // Чужая валюта: сумма осталась 500, курс не тронут, тенге не приписано.
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 600,
      СуммаВзаиморасчетов: 500,
      КурсВзаиморасчетов: 453.65,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(f.patches).toHaveLength(1);
    expect(store[PP]!.find((r) => r.Ref_Key === DOC_USD)).toMatchObject({
      РасшифровкаПлатежа: [expect.objectContaining({ СуммаПлатежа: 600, СуммаВзаиморасчетов: 500 })],
    });
  });

  it("договор без валюты: сумму за платежом не тянем", async () => {
    const { call } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${DOC_NOCUR}/lines/РасшифровкаПлатежа/1`,
      {
        body: { СуммаПлатежа: 700 },
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({ СуммаПлатежа: 700 });
    expect(p.payload.РасшифровкаПлатежа[0].СуммаВзаиморасчетов).not.toBe(700);
    expect(notesOf(p).join(" ")).toMatch(/у договора нет валюты/);
  });

  it("смена договора: сохранённую сумму не тянем, противоречие отклоняем", async () => {
    const { f, call } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${DOC_SWITCH}/lines/РасшифровкаПлатежа/1`,
      { body: { ДоговорКонтрагента_Key: KZT_CONTRACT2, СуммаПлатежа: 3000 } },
    );
    expect(res.status).toBe(422);
    expect(bodyOf(res)).toMatchObject({ code: "invalid_input" });
    expect(JSON.stringify(bodyOf(res))).toMatch(/3000/);
    expect(f.patches).toEqual([]);
  });

  it("явно заданная отличающаяся сумма KZT/KZT отклоняется с числами", async () => {
    const { f, call } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${DOC_KZT}/lines/РасшифровкаПлатежа/1`,
      {
        body: { СуммаПлатежа: 3000, СуммаВзаиморасчетов: 2500 },
      },
    );
    expect(res.status).toBe(422);
    expect(bodyOf(res)).toMatchObject({ code: "invalid_input" });
    const text = JSON.stringify(bodyOf(res));
    expect(text).toMatch(/2500/);
    expect(text).toMatch(/3000/);
    expect(f.patches).toEqual([]);
  });

  it("смена валюты документа: чужую сумму не трогаем", async () => {
    const { call, confirm } = setup();
    const res = await call("PATCH", `/v1/documents/payment-orders-outgoing/${DOC_KZT}`, {
      body: {
        ВалютаДокумента_Key: USD,
        РасшифровкаПлатежа: [kztLine(1000, { СуммаПлатежа: 2000 })],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    // Пара уже не KZT/KZT: сохранённые 1000 остались, молча за 2000 не потянули.
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 2000,
      СуммаВзаиморасчетов: 1000,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
  });

  it("строки 10 и 11: номера в заметках фактические", async () => {
    const { call, confirm } = setup();
    const rows = Array.from({ length: 11 }, (_, i) => {
      const sum = (i + 1) * 100;
      return i >= 9 ? kztLine(sum, { СуммаПлатежа: sum + 1 }) : kztLine(sum);
    });
    const res = await call("PATCH", `/v1/documents/payment-orders-outgoing/${DOC_MANY}`, {
      body: { РасшифровкаПлатежа: rows },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[9]).toMatchObject({
      СуммаПлатежа: 1001,
      СуммаВзаиморасчетов: 1001,
    });
    expect(p.payload.РасшифровкаПлатежа[10]).toMatchObject({
      СуммаПлатежа: 1101,
      СуммаВзаиморасчетов: 1101,
    });
    const text = notesOf(p).join("\n");
    expect(text).toMatch(/строка 10/);
    expect(text).toMatch(/строка 11/);
    expect(text).not.toMatch(/строка 100/);
    expect(text).not.toMatch(/строка 101/);
    expect(text).not.toMatch(/строка 110/);
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
  });
});
