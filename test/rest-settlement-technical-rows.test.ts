/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext } from "../src/rest/router.js";
import { fake1C, id, BUYER, KZT, ORG, type Store } from "./support/fake-1c.js";
import { usdStore } from "./support/usd-store.js";
import { isTechnicalNoSettlementRow } from "../src/tools/settlement-rate.js";

/**
 * Технические строки расшифровки без активного взаиморасчёта: операции без договора
 * (ПереводНаДругойСчет, Прочее* безналичных, выплаты/налоги) с одной служебной строкой
 * без договора, валюты взаиморасчётов, счёта на оплату и основания. Конвертации нет:
 * 0/0 с нулевой суммой остаётся 0/0, явная 1/1 с нулевой или справочной суммой
 * пропускается без перекройки и без блока. Обязательные расчёты (Оплата, Возвраты),
 * обмен валюты, явные строки с доказательствами и вид без информации идут прежним
 * путём — в остальных случаях KZT→KZT всегда 1/1. Синтетика, без привязок к реальным данным.
 */

const PP = "Document_ПлатежноеПоручениеИсходящее";
const KZT_CONTRACT = id(90);
const DOC_ZERO = id(730);
const DOC_REF = id(731);
const BACKEND = { configured: true, authorized: true };

const zeroRow = (sum: number, extra: Record<string, unknown> = {}) => ({
  LineNumber: "1",
  СуммаПлатежа: sum,
  КурсВзаиморасчетов: 0,
  КратностьВзаиморасчетов: "0",
  СуммаВзаиморасчетов: 0,
  ...extra,
});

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
  const pay = (
    ref: string,
    no: string,
    extra: Record<string, unknown> = {},
  ) => ({
    Ref_Key: ref,
    Number: no,
    Date: "2026-10-07T10:00:00",
    Posted: false,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 5000,
    ...extra,
  });
  store[PP] = [
    pay(DOC_ZERO, "31", {
      ВидОперации: "ПрочееСписаниеБезналичныхДенежныхСредств",
      РасшифровкаПлатежа: [zeroRow(5000)],
    }),
    pay(DOC_REF, "32", {
      ВидОперации: "ПереводНаДругойСчет",
      РасшифровкаПлатежа: [
        zeroRow(5000, {
          КурсВзаиморасчетов: 1,
          КратностьВзаиморасчетов: "1",
          СуммаВзаиморасчетов: 999,
        }),
      ],
    }),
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
          {
            name: "РасшифровкаПлатежа",
            type: `Collection(StandardODATA.${PP}_РасшифровкаПлатежа_RowType)`,
          },
        ],
      },
      [`${PP}_РасшифровкаПлатежа`]: {
        properties: [
          { name: "ДоговорКонтрагента_Key", type: "Edm.String" },
          { name: "ВалютаВзаиморасчетов_Key", type: "Edm.String" },
          { name: "СчетНаОплату_Key", type: "Edm.String" },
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
  const ctx: RestContext = {
    conn: f.conn,
    channel: "http",
    confirm: BACKEND,
    operations,
  };
  const call = (
    method: string,
    path: string,
    req: Record<string, unknown> = {},
  ) => dispatch(ctx, { method, path, ...req });
  const confirm = (op: string) =>
    call("POST", `/v1/operations/${op}/confirm`, {});
  return { f, store, call, confirm };
}

const bodyOf = (res: { body?: unknown }) => res.body as Record<string, any>;
const notesOf = (p: Record<string, any>) =>
  [
    ...(((p.card as Record<string, any> | undefined)?.notes as
      string[] | undefined) ?? []),
    ...((p.notes as string[] | undefined) ?? []),
  ].map(String);

describe("общий метод isTechnicalNoSettlementRow", () => {
  const row = (extra: Record<string, unknown> = {}) => ({
    СуммаПлатежа: 5000,
    ...extra,
  });
  const header = (extra: Record<string, unknown> = {}) => ({
    ВалютаДокумента_Key: KZT,
    ...extra,
  });

  it("техническая: ПрочееСписание без доказательств", () => {
    expect(
      isTechnicalNoSettlementRow(
        PP,
        "ПрочееСписаниеБезналичныхДенежныхСредств",
        row(),
        header(),
      ),
    ).toBe(true);
  });

  it("техническая: ПереводНаДругойСчет без доказательств", () => {
    expect(
      isTechnicalNoSettlementRow(PP, "ПереводНаДругойСчет", row(), header()),
    ).toBe(true);
  });

  it("техническая: выплата (ПеречислениеНалога) без доказательств", () => {
    expect(
      isTechnicalNoSettlementRow(PP, "ПеречислениеНалога", row(), header()),
    ).toBe(true);
  });

  it("не техническая: обязательный расчёт ОплатаПоставщику", () => {
    expect(
      isTechnicalNoSettlementRow(PP, "ОплатаПоставщику", row(), header()),
    ).toBe(false);
  });

  it("не техническая: обязательный расчёт ОплатаПокупателя", () => {
    expect(
      isTechnicalNoSettlementRow(
        "Document_ПлатежноеПоручениеВходящее",
        "ОплатаПокупателя",
        row(),
        header(),
      ),
    ).toBe(false);
  });

  it("не техническая: обмен валюты", () => {
    expect(
      isTechnicalNoSettlementRow(
        PP,
        "ПриобретениеИностраннойВалюты",
        row(),
        header(),
      ),
    ).toBe(false);
  });

  it("не техническая: нет информации о виде операции", () => {
    expect(isTechnicalNoSettlementRow(PP, undefined, row(), header())).toBe(
      false,
    );
    expect(isTechnicalNoSettlementRow(PP, "", row(), header())).toBe(false);
  });

  it("не техническая: договор в строке", () => {
    expect(
      isTechnicalNoSettlementRow(
        PP,
        "ПрочееСписаниеБезналичныхДенежныхСредств",
        row({ ДоговорКонтрагента_Key: KZT_CONTRACT }),
        header(),
      ),
    ).toBe(false);
  });

  it("не техническая: договор в шапке", () => {
    expect(
      isTechnicalNoSettlementRow(
        PP,
        "ПрочееСписаниеБезналичныхДенежныхСредств",
        row(),
        header({ ДоговорКонтрагента_Key: KZT_CONTRACT }),
      ),
    ).toBe(false);
  });

  it("не техническая: валюта взаиморасчётов в строке", () => {
    expect(
      isTechnicalNoSettlementRow(
        PP,
        "ПереводНаДругойСчет",
        row({ ВалютаВзаиморасчетов_Key: KZT }),
        header(),
      ),
    ).toBe(false);
  });

  it("не техническая: счёт на оплату в строке", () => {
    expect(
      isTechnicalNoSettlementRow(
        PP,
        "ПереводНаДругойСчет",
        row({ СчетНаОплату_Key: id(41) }),
        header(),
      ),
    ).toBe(false);
  });

  it("не техническая: основание в шапке", () => {
    expect(
      isTechnicalNoSettlementRow(
        PP,
        "ПрочееСписаниеБезналичныхДенежныхСредств",
        row(),
        header({ ДокументОснование: id(42) }),
      ),
    ).toBe(false);
  });

  it("не техническая: счёт учёта расчётов в строке", () => {
    expect(
      isTechnicalNoSettlementRow(
        PP,
        "ПрочееСписаниеБезналичныхДенежныхСредств",
        row({ СчетУчетаРасчетовСКонтрагентомБУ_Key: id(43) }),
        header(),
      ),
    ).toBe(false);
  });

  it("пустые ссылки доказательством не считаются", () => {
    expect(
      isTechnicalNoSettlementRow(
        PP,
        "ПрочееСписаниеБезналичныхДенежныхСредств",
        row({
          ДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
          СчетНаОплату_Key: "",
        }),
        header(),
      ),
    ).toBe(true);
  });
});

describe("REST технических строк расшифровки", () => {
  it("POST ПрочееСписание: 0/0 с нулевой суммой не доводим до 1/1, договор не требуем", async () => {
    const { f, store, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ПрочееСписаниеБезналичныхДенежныхСредств",
        РасшифровкаПлатежа: [{ СуммаПлатежа: 5000 }],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    const sent = p.payload.РасшифровкаПлатежа[0];
    expect(sent.СуммаПлатежа).toBe(5000);
    expect(sent.КурсВзаиморасчетов).toBeUndefined();
    expect(sent.КратностьВзаиморасчетов).toBeUndefined();
    expect(sent.СуммаВзаиморасчетов).toBeUndefined();
    expect(notesOf(p).join(" ")).not.toMatch(/договор/i);
    expect(f.posts).toEqual([]);
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    const written = (
      f.posts[0]!.body.РасшифровкаПлатежа as Array<Record<string, unknown>>
    )[0]!;
    expect(written.КурсВзаиморасчетов).toBeUndefined();
    expect(written.СуммаВзаиморасчетов).toBeUndefined();
    expect(store[PP]).toHaveLength(3);
  });

  it("POST ПереводНаДругойСчет: явную 1/1 с чужой справочной суммой пропускаем без блока", async () => {
    const { f, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ПереводНаДругойСчет",
        РасшифровкаПлатежа: [
          {
            СуммаПлатежа: 5000,
            КурсВзаиморасчетов: 1,
            КратностьВзаиморасчетов: "1",
            СуммаВзаиморасчетов: 999,
          },
        ],
      },
    });
    // Раньше здесь был 422 «сумма расчётов не равна сумме платежа» — для техстроки это законная справочная сумма.
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 5000,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 999,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
  });

  it("PATCH lines: смену платежа в технической 0/0 строке не пересчитываем", async () => {
    const { f, store, call, confirm } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${DOC_ZERO}/lines/РасшифровкаПлатежа/1`,
      {
        body: { СуммаПлатежа: 6000 },
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 6000,
      КурсВзаиморасчетов: 0,
      СуммаВзаиморасчетов: 0,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(f.patches).toHaveLength(1);
    expect(store[PP]!.find((r) => r.Ref_Key === DOC_ZERO)).toMatchObject({
      РасшифровкаПлатежа: [
        expect.objectContaining({ СуммаПлатежа: 6000, СуммаВзаиморасчетов: 0 }),
      ],
    });
  });

  it("PATCH документа: техническую 1/1 строку с чужой суммой не блокируем", async () => {
    const { f, call, confirm } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${DOC_REF}`,
      {
        body: {
          РасшифровкаПлатежа: [
            {
              LineNumber: "1",
              СуммаПлатежа: 5000,
              КурсВзаиморасчетов: 1,
              КратностьВзаиморасчетов: "1",
              СуммаВзаиморасчетов: 999,
            },
          ],
        },
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 5000,
      КурсВзаиморасчетов: 1,
      СуммаВзаиморасчетов: 999,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(f.patches).toHaveLength(1);
  });

  it("контроль: ОплатаПоставщику с договором по-прежнему доводится до 1/1", async () => {
    const { call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ОплатаПоставщику",
        РасшифровкаПлатежа: [
          { ДоговорКонтрагента_Key: KZT_CONTRACT, СуммаПлатежа: 5000 },
        ],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 5000,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
  });

  it("контроль: обязательная операция без договора — прямой fallback 1/1 без изменений", async () => {
    const { f } = setup();
    const { fillSettlementRates } =
      await import("../src/tools/settlement-rate.js");
    const meta = await f.conn.getMetadata();
    const em = {
      entitySet: PP,
      properties: [
        { name: "Date" },
        { name: "ВалютаДокумента_Key" },
        { name: "ВидОперации" },
        {
          name: "РасшифровкаПлатежа",
          type: `Collection(StandardODATA.${PP}_РасшифровкаПлатежа_RowType)`,
        },
      ],
    };
    void meta;
    const r = await fillSettlementRates(f.conn, em as any, {
      Date: "2026-10-07T10:00:00",
      ВалютаДокумента_Key: KZT,
      ВидОперации: "ОплатаПоставщику",
      РасшифровкаПлатежа: [{ СуммаПлатежа: 5000 }],
    });
    expect((r.payload as any).РасшифровкаПлатежа[0]).toMatchObject({
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 5000,
    });
  });

  it("контроль: ПрочееСписание с договором по-прежнему доводится до 1/1", async () => {
    const { call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ПрочееСписаниеБезналичныхДенежныхСредств",
        РасшифровкаПлатежа: [
          { ДоговорКонтрагента_Key: KZT_CONTRACT, СуммаПлатежа: 5000 },
        ],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 5000,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
  });

  it("контроль: без вида операции прежний fallback 1/1 сохраняется", async () => {
    const { call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        РасшифровкаПлатежа: [{ СуммаПлатежа: 5000 }],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 5000,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
  });
});
