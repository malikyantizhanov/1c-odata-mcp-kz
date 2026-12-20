/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext } from "../src/rest/router.js";
import {
  isTechnicalNoSettlementRow,
  isUnprovenDocCurrencyFallback,
} from "../src/tools/settlement-rate.js";
import { fake1C, id, BUYER, KZT, ORG, type Store } from "./support/fake-1c.js";
import { usdStore } from "./support/usd-store.js";

/**
 * Недоказанный fallback settleRef=docCur: договор нулевой, явной валюты
 * взаиморасчётов нет — одна валюта документа сама по себе не доказывает KZT→KZT
 * для пересчёта или блокировки суммы в операциях без обязательного взаиморасчёта
 * (ПереводНаДругойСчет, Прочее* безналичных, перечисления, выплаты, налоги).
 * Счета учёта БУ/НУ — реквизиты учёта, а не подтверждение расчёта по договору;
 * ссылка-ведомость фондов/зарплаты в ДокументОснование_Type — не счёт на оплату.
 * Строгий путь сохраняется для обязательных расчётов, пустого вида операции,
 * явной валюты, договора, явного счёта на оплату и настоящего основания.
 * Синтетика, без привязок к реальным данным. Проверки — на настоящем REST
 * dispatch 202 + confirm.
 */

const OUT = "Document_ПлатежноеПоручениеИсходящее";
const IN = "Document_ПлатежноеПоручениеВходящее";
const BU = "СчетУчетаРасчетовСКонтрагентомБУ_Key";
const NU = "СчетУчетаРасчетовСКонтрагентомНУ_Key";
const FUND_STATEMENT = "StandardODATA.Document_ОПВПеречислениеВФонды";
const BACKEND = { configured: true, authorized: true };

const buAccount = id(61);
const nuAccount = id(62);
const basisRef = id(63);
const invoiceRef = id(64);
const contractRef = id(65);
const PATCH_DOC = id(732);

const rowProps = [
  { name: "ДоговорКонтрагента_Key", type: "Edm.String" },
  { name: "ВалютаВзаиморасчетов_Key", type: "Edm.String" },
  { name: "СчетНаОплату_Key", type: "Edm.String" },
  { name: BU, type: "Edm.String" },
  { name: "СуммаПлатежа", type: "Edm.Double" },
  { name: "КурсВзаиморасчетов", type: "Edm.Double" },
  { name: "КратностьВзаиморасчетов", type: "Edm.String" },
  { name: "СуммаВзаиморасчетов", type: "Edm.Double" },
];

const headerProps = (entitySet: string) => [
  ...[
    "Ref_Key",
    "Number",
    "Date",
    "Posted",
    "DeletionMark",
    "Организация_Key",
    "Контрагент_Key",
    "ВалютаДокумента_Key",
    "СуммаДокумента",
    "ВидОперации",
    BU,
    NU,
    "ДоговорКонтрагента_Key",
    "ВалютаВзаиморасчетов_Key",
    "СчетНаОплату_Key",
    "ДокументОснование",
    "ДокументОснование_Type",
  ].map((name) => ({ name })),
  {
    name: "РасшифровкаПлатежа",
    type: `Collection(StandardODATA.${entitySet}_РасшифровкаПлатежа_RowType)`,
  },
];

function setup() {
  const store: Store = usdStore();
  const doc = (ref: string, operation: string, extra: Record<string, unknown>) => ({
    Ref_Key: ref,
    Number: "7",
    Date: "2026-10-07T10:00:00",
    Posted: false,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 5000,
    ВидОперации: operation,
    ...extra,
  });
  store[OUT] = [
    doc(PATCH_DOC, "ПереводНаДругойСчет", {
      [BU]: buAccount,
      РасшифровкаПлатежа: [
        {
          LineNumber: "1",
          [BU]: buAccount,
          СуммаПлатежа: 5000,
          КурсВзаиморасчетов: 0,
          КратностьВзаиморасчетов: "0",
          СуммаВзаиморасчетов: 0,
        },
      ],
    }),
  ];
  store[IN] = [];
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [OUT]: { properties: headerProps(OUT) },
      [`${OUT}_РасшифровкаПлатежа`]: {
        properties: rowProps,
        navigations: [
          {
            name: "ДоговорКонтрагента",
            toType: "StandardODATA.Catalog_ДоговорыКонтрагентов",
            collection: false,
          },
        ],
      },
      [IN]: { properties: headerProps(IN) },
      [`${IN}_РасшифровкаПлатежа`]: { properties: rowProps },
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
  const confirm = (op: string) => call("POST", `/v1/operations/${op}/confirm`, {});
  return { f, store, call, confirm };
}

const bodyOf = (res: { body?: unknown }) => res.body as Record<string, any>;

describe("isUnprovenDocCurrencyFallback", () => {
  const row = (extra: Record<string, unknown> = {}) => ({
    СуммаПлатежа: 5000,
    ...extra,
  });
  const header = (extra: Record<string, unknown> = {}) => ({
    ВалютаДокумента_Key: KZT,
    ...extra,
  });

  it("перевод со счетами БУ в шапке и строке — недоказанный fallback", () => {
    expect(
      isUnprovenDocCurrencyFallback(
        OUT,
        "ПереводНаДругойСчет",
        row({ [BU]: buAccount }),
        header({ [BU]: buAccount }),
      ),
    ).toBe(true);
  });

  it("прочее поступление со счетами БУ/НУ в шапке — недоказанный fallback", () => {
    expect(
      isUnprovenDocCurrencyFallback(
        IN,
        "ПрочееПоступлениеБезналичныхДенежныхСредств",
        row(),
        header({ [BU]: buAccount, [NU]: nuAccount }),
      ),
    ).toBe(true);
  });

  it("нулевой договор не делает fallback доказанным", () => {
    expect(
      isUnprovenDocCurrencyFallback(
        OUT,
        "ПереводНаДругойСчет",
        row({ ДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000" }),
        header(),
      ),
    ).toBe(true);
  });

  it("ведомость фондов в основании — не доказательство, fallback недоказан", () => {
    for (const t of [
      "StandardODATA.Document_ОПВПеречислениеВФонды",
      "Document_ОПВВозвратВзносов",
      "StandardODATA.Document_ЗарплатаКВыплатеОрганизаций",
    ])
      expect(
        isUnprovenDocCurrencyFallback(
          OUT,
          "ПеречислениеПенсионныхВзносов",
          row(),
          header({ ДокументОснование: basisRef, ДокументОснование_Type: t }),
        ),
      ).toBe(true);
  });

  it("настоящее основание keeps строгий путь", () => {
    expect(
      isUnprovenDocCurrencyFallback(
        OUT,
        "ПереводНаДругойСчет",
        row(),
        header({
          ДокументОснование: basisRef,
          ДокументОснование_Type: "StandardODATA.Document_ПоступлениеТоваровУслуг",
        }),
      ),
    ).toBe(false);
  });

  it("явный счёт на оплату keeps строгий путь", () => {
    expect(
      isUnprovenDocCurrencyFallback(
        OUT,
        "ПереводНаДругойСчет",
        row({ СчетНаОплату_Key: invoiceRef }),
        header({ [BU]: buAccount }),
      ),
    ).toBe(false);
  });

  it("явная валюта и договор keeps строгий путь", () => {
    expect(
      isUnprovenDocCurrencyFallback(
        OUT,
        "ПереводНаДругойСчет",
        row({ ВалютаВзаиморасчетов_Key: KZT }),
        header(),
      ),
    ).toBe(false);
    expect(
      isUnprovenDocCurrencyFallback(
        OUT,
        "ПрочееСписаниеБезналичныхДенежныхСредств",
        row({ ДоговорКонтрагента_Key: contractRef }),
        header(),
      ),
    ).toBe(false);
  });

  it("обязательные расчёты, пустая операция и обмен — строгий путь", () => {
    expect(isUnprovenDocCurrencyFallback(OUT, "ОплатаПоставщику", row(), header())).toBe(false);
    expect(
      isUnprovenDocCurrencyFallback(IN, "ОплатаПокупателя", row(), header()),
    ).toBe(false);
    expect(isUnprovenDocCurrencyFallback(OUT, "", row(), header())).toBe(false);
    expect(isUnprovenDocCurrencyFallback(OUT, undefined, row(), header())).toBe(false);
    expect(
      isUnprovenDocCurrencyFallback(OUT, "ПриобретениеИностраннойВалюты", row(), header()),
    ).toBe(false);
  });
});

describe("isTechnicalNoSettlementRow: ведомости фондов и зарплаты", () => {
  const row = (extra: Record<string, unknown> = {}) => ({
    СуммаПлатежа: 5000,
    ...extra,
  });
  const header = (extra: Record<string, unknown> = {}) => ({
    ВалютаДокумента_Key: KZT,
    ...extra,
  });

  it("ссылка-ведомость в шапке — техническая строка", () => {
    for (const t of [
      "StandardODATA.Document_ОПВПеречислениеВФонды",
      "Document_ОПВВозвратВзносов",
      "StandardODATA.Document_ЗарплатаКВыплатеОрганизаций",
    ])
      expect(
        isTechnicalNoSettlementRow(
          OUT,
          "ПеречислениеПенсионныхВзносов",
          row(),
          header({ ДокументОснование: basisRef, ДокументОснование_Type: t }),
        ),
      ).toBe(true);
  });

  it("настоящее основание — по-прежнему не техническая", () => {
    expect(
      isTechnicalNoSettlementRow(
        OUT,
        "ПеречислениеПенсионныхВзносов",
        row(),
        header({
          ДокументОснование: basisRef,
          ДокументОснование_Type: "StandardODATA.Document_ПоступлениеТоваровУслуг",
        }),
      ),
    ).toBe(false);
  });

  it("счета БУ сами по себе классификацию не меняют", () => {
    expect(
      isTechnicalNoSettlementRow(
        OUT,
        "ПереводНаДругойСчет",
        row({ [BU]: buAccount }),
        header({ [BU]: buAccount }),
      ),
    ).toBe(false);
  });
});

describe("REST: недоказанный fallback не пересчитывает и не блокирует", () => {
  it("POST ПереводНаДругойСчет со счетами БУ: 0/0 с нулевой суммой не пересчитываем", async () => {
    const { f, store, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ПереводНаДругойСчет",
        [BU]: buAccount,
        РасшифровкаПлатежа: [
          {
            [BU]: buAccount,
            СуммаПлатежа: 5000,
            КурсВзаиморасчетов: 0,
            КратностьВзаиморасчетов: "0",
            СуммаВзаиморасчетов: 0,
          },
        ],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 5000,
      КурсВзаиморасчетов: 0,
      СуммаВзаиморасчетов: 0,
    });
    expect(f.posts).toEqual([]);
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    const written = (f.posts[0]!.body.РасшифровкаПлатежа as Array<Record<string, unknown>>)[0]!;
    expect(written.СуммаВзаиморасчетов).toBe(0);
    expect(store[OUT]).toHaveLength(2);
  });

  it("POST ПереводНаДругойСчет со счетами БУ: явную 1/1 с другой суммой не блокируем", async () => {
    const { f, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ПереводНаДругойСчет",
        [BU]: buAccount,
        РасшифровкаПлатежа: [
          {
            [BU]: buAccount,
            СуммаПлатежа: 5000,
            КурсВзаиморасчетов: 1,
            КратностьВзаиморасчетов: "1",
            СуммаВзаиморасчетов: 999,
          },
        ],
      },
    });
    // Раньше здесь был 422 «сумма расчётов не равна сумме платежа, а для тенге они всегда равны».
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

  it("POST ПрочееПоступление со счетами БУ/НУ в шапке: 0/0 не пересчитываем", async () => {
    const { f, store, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-incoming", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств",
        [BU]: buAccount,
        [NU]: nuAccount,
        РасшифровкаПлатежа: [
          {
            СуммаПлатежа: 5000,
            КурсВзаиморасчетов: 0,
            КратностьВзаиморасчетов: "0",
            СуммаВзаиморасчетов: 0,
          },
        ],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 5000,
      КурсВзаиморасчетов: 0,
      СуммаВзаиморасчетов: 0,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    expect(store[IN]).toHaveLength(1);
  });

  it("POST перечисление в фонды по ведомости: нулевую разбивку полным расчётом не подменяем", async () => {
    const { f, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ПеречислениеПенсионныхВзносов",
        ДокументОснование: basisRef,
        ДокументОснование_Type: FUND_STATEMENT,
        РасшифровкаПлатежа: [
          {
            СуммаПлатежа: 5000,
            КурсВзаиморасчетов: 0,
            КратностьВзаиморасчетов: "0",
            СуммаВзаиморасчетов: 0,
          },
        ],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = bodyOf(res);
    expect(p.payload.РасшифровкаПлатежа[0]).toMatchObject({
      СуммаПлатежа: 5000,
      КурсВзаиморасчетов: 0,
      СуммаВзаиморасчетов: 0,
    });
    const done = await confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
  });

  it("PATCH lines: смену платежа в строке со счетами БУ не пересчитываем", async () => {
    const { f, store, call, confirm } = setup();
    const res = await call(
      "PATCH",
      `/v1/documents/payment-orders-outgoing/${PATCH_DOC}/lines/РасшифровкаПлатежа/1`,
      { body: { СуммаПлатежа: 6000 } },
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
    expect(store[OUT]!.find((r) => r.Ref_Key === PATCH_DOC)).toMatchObject({
      РасшифровкаПлатежа: [
        expect.objectContaining({ СуммаПлатежа: 6000, СуммаВзаиморасчетов: 0 }),
      ],
    });
  });

  it("контроль: ПереводНаДругойСчет с явным счётом на оплату — строгий путь 1/1", async () => {
    const { f, call, confirm } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ПереводНаДругойСчет",
        РасшифровкаПлатежа: [{ СчетНаОплату_Key: invoiceRef, СуммаПлатежа: 5000 }],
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
    expect(f.posts).toHaveLength(1);
  });
});
