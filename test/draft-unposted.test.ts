/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { describe, expect, it, vi } from "vitest";
import { withUnpostedDraft } from "../src/tools/esf-create.js";
import {
  BANK_ACC,
  BUYER,
  CONTRACT,
  KZT,
  ORG,
  SERVICE,
  VAT16,
  baseStore,
  fake1C,
  id,
  type Row,
  type Store,
} from "./support/fake-1c.js";
import { USD, USD_ACC, usdStore } from "./support/usd-store.js";

/**
 * Непроведённые черновики трёх штатных путей: write.sales.tax_invoice_from_sale
 * (Документ СчетФактураВыданный), write.esf.create_draft (Документ ЭСФ) и
 * write.avr.create_draft (Документ ЭлектронныйАктВыполненныхРабот).
 *
 * Строгая проверка изолированным OData на реальных $metadata: только эти пути дали POST и created,
 * но системный флаг Posted при записи отсутствовал. Теперь сервер сам ставит Posted=false в тело
 * запроса — с предпросмотра до единственного POST — если поле описано в $metadata как Edm.Boolean.
 * Без поля в метадате тело не трогаем; клиентский Posted пронести нельзя. 1С — fake1C, без сети.
 */

const sc = (r: any) => r.structuredContent as Record<string, any>;
const postsOf = (f: ReturnType<typeof fake1C>, set: string) =>
  f.posts.filter((p) => p.set === set).map((p) => p.body as Record<string, any>);

/** Добавляет в мок $metadata тип Posted=Edm.Boolean и все ключи тела для набора set. */
async function withPostedInMetadata(f: ReturnType<typeof fake1C>, set: string, keys: string[]) {
  const meta = (await f.conn.getMetadata()) as unknown as {
    entities: Map<string, any>;
  };
  const entities = new Map(meta.entities);
  entities.set(set, {
    entitySet: set,
    properties: keys.map((name) => (name === "Posted" ? { name, type: "Edm.Boolean" } : { name })),
  });
  vi.mocked(f.conn.getMetadata).mockResolvedValue({ entities } as never);
}

// ---------------------------------------------------------------------------
// Общая часть: helper создателя черновика
// ---------------------------------------------------------------------------

describe("withUnpostedDraft: точечный охват типов", () => {
  const connWith = (props: Array<{ name: string; type?: string }> | undefined, fail = false) =>
    ({
      getMetadata: async () => {
        if (fail) throw new Error("no metadata");
        return {
          entities: new Map([["Document_X", { entitySet: "Document_X", properties: props }]]),
        };
      },
    }) as never;

  it("Posted Edm.Boolean — ставит false поверх любого значения клиента", async () => {
    const out = await withUnpostedDraft(connWith([{ name: "Posted", type: "Edm.Boolean" }]), "Document_X", {
      Date: "2026-10-08T00:00:00",
      Posted: true,
    });
    expect(out).toMatchObject({ Date: "2026-10-08T00:00:00", Posted: false });
  });

  it("Posted другого типа или без типа — тело не трогает", async () => {
    for (const props of [
      [{ name: "Posted", type: "Edm.String" }],
      [{ name: "Posted" }],
      [{ name: "Date", type: "Edm.DateTime" }],
    ]) {
      const body = { Date: "2026-10-08T00:00:00" };
      expect(await withUnpostedDraft(connWith(props), "Document_X", body)).toBe(body);
    }
  });

  it("нет набора в $metadata или метадата недоступна — тело не трогает", async () => {
    const body = { Date: "2026-10-08T00:00:00" };
    expect(await withUnpostedDraft(connWith(undefined), "Document_Missing", body)).toBe(body);
    expect(await withUnpostedDraft(connWith([], true), "Document_X", body)).toBe(body);
  });
});

// ---------------------------------------------------------------------------
// write.sales.tax_invoice_from_sale
// ---------------------------------------------------------------------------

const TAX_TOOL = "write.sales.tax_invoice_from_sale";
const TAX_SALE = id(60);
const TAX_SALE_SET = "Document_РеализацияТоваровУслуг";
const TAX_SF_SET = "Document_СчетФактураВыданный";
const TAX_RESP = id(61);

function taxStore(): Store {
  const store = usdStore();
  store[TAX_SALE_SET] = [
    {
      Ref_Key: TAX_SALE,
      Number: "00000000013",
      Date: "2026-10-12T12:00:00",
      Posted: true,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 453.93,
      КратностьВзаиморасчетов: "1",
      УчитыватьНДС: false,
      СуммаВключаетНДС: false,
      УчитыватьАкциз: false,
      СуммаВключаетАкциз: false,
      БанковскийСчетОрганизации_Key: USD_ACC,
      Ответственный_Key: TAX_RESP,
      АдресДоставки: "г. Алматы",
      СуммаДокумента: 672.64,
      Услуги: [
        {
          LineNumber: 1,
          Номенклатура_Key: SERVICE,
          Содержание: "Разработка ПО, октябрь",
          Количество: 1,
          Цена: 672.64,
          Сумма: 672.64,
          СтавкаНДС_Key: "00000000-0000-0000-0000-000000000000",
          СуммаНДС: 0,
          СчетДоходовБУ_Key: id(62),
        },
      ],
      Товары: [],
    },
  ];
  store[TAX_SF_SET] = [];
  return store;
}

const taxArgs = {
  sale: TAX_SALE,
  date: "2026-10-14",
  currencyMode: "basis",
} as const;

describe("tax_invoice_from_sale: непроведённый черновик с Posted=false", () => {
  it("preview готовит, POST отправляет Posted=false; квитанция — без проведения, лишних методов нет", async () => {
    const f = fake1C({ store: taxStore() });
    const spy = vi.spyOn(f.conn.client, "prepareCreate");
    const learn = sc(await f.call(TAX_TOOL, { ...taxArgs }));
    expect(learn).toMatchObject({ dryRun: true, ready: true });
    const learnCall = spy.mock.calls.find((c) => c[0] === TAX_SF_SET);
    expect(learnCall).toBeTruthy();
    const keys = [...Object.keys(learnCall![1] as Record<string, unknown>), "Posted"];
    await withPostedInMetadata(f, TAX_SF_SET, keys);

    const plan = sc(await f.call(TAX_TOOL, { ...taxArgs }));
    expect(plan).toMatchObject({ dryRun: true, ready: true });
    const prepared = spy.mock.calls.filter((c) => c[0] === TAX_SF_SET).at(-1)![1] as Record<string, unknown>;
    // С самого предпросмотра тело уже несёт непроведённый черновик.
    expect(prepared["Posted"]).toBe(false);

    const done = sc(
      await f.call(TAX_TOOL, {
        ...taxArgs,
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(done).toMatchObject({
      created: true,
      taxInvoice: { total: 672.64, posted: false },
    });
    // Настоящее тело единственного POST — с Posted=false, без Post/Unpost.
    expect(postsOf(f, TAX_SF_SET)).toHaveLength(1);
    expect(postsOf(f, TAX_SF_SET)[0]!["Posted"]).toBe(false);
    expect(f.actions).toEqual([]);
    // Квитанция подтверждает по перечитанному документу, а не подстановкой статуса.
    expect(f.store[TAX_SF_SET]![0]!["Posted"]).toBe(false);
  });

  it("клиентский Posted=true пронести нельзя — сервер всё равно пишет false", async () => {
    const f = fake1C({ store: taxStore() });
    const spy = vi.spyOn(f.conn.client, "prepareCreate");
    const learn = sc(await f.call(TAX_TOOL, { ...taxArgs }));
    const keys = [
      ...Object.keys(spy.mock.calls.find((c) => c[0] === TAX_SF_SET)![1] as Record<string, unknown>),
      "Posted",
    ];
    await withPostedInMetadata(f, TAX_SF_SET, keys);
    expect(learn).toMatchObject({ ready: true });

    const plan = sc(await f.call(TAX_TOOL, { ...taxArgs, Posted: true } as any));
    expect(plan).toMatchObject({ ready: true });
    await f.call(TAX_TOOL, {
      ...taxArgs,
      Posted: true,
      confirm: true,
      operationId: plan["operationId"],
    } as any);
    expect(postsOf(f, TAX_SF_SET)).toHaveLength(1);
    expect(postsOf(f, TAX_SF_SET)[0]!["Posted"]).toBe(false);
    expect(f.actions).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// write.esf.create_draft / write.avr.create_draft
// ---------------------------------------------------------------------------

const ESF = "Document_ЭСФ";
const AVR = "Document_ЭлектронныйАктВыполненныхРабот";
const ESF_INV = id(80);
const ESF_SALE = id(81);
const ESF_SALE_TYPE = "StandardODATA.Document_РеализацияТоваровУслуг";

const saleRow = (o: Row = {}): Row => ({
  Ref_Key: ESF_SALE,
  Number: "00000000016",
  Date: "2026-10-08T10:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: id(3),
  БанковскийСчетОрганизации_Key: BANK_ACC,
  СуммаВключаетНДС: false,
  СуммаДокумента: 116000,
  Товары: [],
  Услуги: [
    {
      LineNumber: "1",
      Номенклатура_Key: SERVICE,
      Содержание: "",
      Количество: 1,
      Цена: 100000,
      Сумма: 100000,
      СтавкаНДС_Key: VAT16,
      СуммаНДС: 16000,
    },
  ],
  ...o,
});

const invRow = (o: Row = {}): Row => ({
  Ref_Key: ESF_INV,
  Number: "00000000002",
  Date: "2026-10-08T10:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: id(3),
  ДокументОснование: ESF_SALE,
  ДокументОснование_Type: ESF_SALE_TYPE,
  СчетОрганизации_Key: BANK_ACC,
  ВалютаДокумента_Key: KZT,
  КурсВзаиморасчетов: 1,
  ВидСчетаФактуры: "Обычный",
  СпособВыставления: "Электронно",
  СуммаВключаетНДС: false,
  СуммаДокумента: 116000,
  ДатаСовершенияОборотаПоРеализации: "2026-10-08T00:00:00",
  Товары: [],
  Услуги: [...(saleRow()["Услуги"] as Row[]).map((r) => ({ ...r }))],
  ...o,
});

function esfFixture(): ReturnType<typeof fake1C> {
  return fake1C({
    store: {
      ...baseStore(),
      [ESF]: [],
      Document_СчетФактураВыданный: [invRow()],
      Document_РеализацияТоваровУслуг: [saleRow()],
      [AVR]: [],
    },
  });
}

describe("esf.create_draft: непроведённый черновик с Posted=false", () => {
  it("без Posted в $metadata — тела без флага; с полем — preview и POST с Posted=false", async () => {
    const f = esfFixture();
    const learn = sc(await f.call("write.esf.create_draft", { basisRef: ESF_INV }));
    expect(learn["payload"]).not.toHaveProperty("Posted");
    await withPostedInMetadata(f, ESF, [
      ...Object.keys(learn["payload"] as Record<string, unknown>),
      "Posted",
    ]);

    const pre = sc(await f.call("write.esf.create_draft", { basisRef: ESF_INV }));
    expect(pre["payload"]).toMatchObject({ Статус: "Черновик", Posted: false });
    const done = sc(
      await f.call("write.esf.create_draft", {
        basisRef: ESF_INV,
        confirm: true,
        operationId: pre["operationId"],
      }),
    );
    expect(done.isError).toBeFalsy();
    expect(postsOf(f, ESF)).toHaveLength(1);
    expect(postsOf(f, ESF)[0]).toMatchObject({
      Статус: "Черновик",
      Posted: false,
    });
    expect(f.actions).toEqual([]);
    expect(f.store[ESF]![0]).toMatchObject({ Posted: false });
    expect(done).toMatchObject({ posted: false });
  });
});

describe("avr.create_draft: непроведённый черновик с Posted=false", () => {
  it("без Posted в $metadata — тела без флага; с полем — preview и POST с Posted=false", async () => {
    const f = esfFixture();
    const learn = sc(await f.call("write.avr.create_draft", { basisRef: ESF_SALE }));
    expect(learn["payload"]).not.toHaveProperty("Posted");
    await withPostedInMetadata(f, AVR, [
      ...Object.keys(learn["payload"] as Record<string, unknown>),
      "Posted",
    ]);

    const pre = sc(await f.call("write.avr.create_draft", { basisRef: ESF_SALE }));
    expect(pre["payload"]).toMatchObject({
      ТипАВР: "Первичный",
      Posted: false,
    });
    const done = sc(
      await f.call("write.avr.create_draft", {
        basisRef: ESF_SALE,
        confirm: true,
        operationId: pre["operationId"],
      }),
    );
    expect(done.isError).toBeFalsy();
    expect(postsOf(f, AVR)).toHaveLength(1);
    expect(postsOf(f, AVR)[0]!["Posted"]).toBe(false);
    expect(f.actions).toEqual([]);
    expect(f.store[AVR]![0]).toMatchObject({ Posted: false });
    expect(done).toMatchObject({ posted: false });
  });
});
