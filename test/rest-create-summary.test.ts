/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext } from "../src/rest/router.js";
import {
  BANK_ACC,
  BANK,
  BUYER,
  CONTRACT,
  KZT,
  ORG,
  SERVICE,
  VAT_NONE,
  baseStore,
  fake1C,
  id,
  type Store,
} from "./support/fake-1c.js";

/**
 * card.summary.known generic REST create (src/core/operations.ts + src/core/preview-summary.ts):
 * предпросмотр создания любого документа кладёт в карточку человекочитаемые имена ссылок из payload —
 * { guid: "имя" }, чтобы интерфейс не показывал «Выбрано в 1С». Имена берутся только адресным чтением
 * своего типа (навигации $metadata + COMMON_TARGETS + *_Type), только активные (DeletionMark/IsFolder),
 * без выдумок и слияния между типами; запись при этом не выполняется.
 */

const SALES = "Document_РеализацияТоваровУслуг";
const PAYMENT_OUT = "Document_ПлатежноеПоручениеИсходящее";
const CF_ITEM = id(900);
const BANK_ACC_CP = id(901);
const FOLDER_CP = id(902);
const DELETED_CP = id(903);
const BOGUS = id(904);
const BACKEND = { configured: true, authorized: true };

const HEADER = ["Ref_Key", "Number", "Date", "Posted", "DeletionMark"];

function setup() {
  const store: Store = baseStore();
  // Явные флаги активности у строк, по которым строгая проверка требует DeletionMark/IsFolder === false.
  Object.assign(store.Catalog_Организации![0]!, { IsFolder: false, DeletionMark: false });
  Object.assign(store.Catalog_Контрагенты![0]!, { IsFolder: false, DeletionMark: false });
  store.Catalog_Контрагенты!.push(
    { Ref_Key: FOLDER_CP, Description: "Папка", IsFolder: true, DeletionMark: false },
    { Ref_Key: DELETED_CP, Description: "Удалённый", IsFolder: false, DeletionMark: true },
  );
  store.Catalog_БанковскиеСчета!.push({
    Ref_Key: BANK_ACC_CP,
    Description: "Счёт покупателя",
    НомерСчета: "KZ000000000000000001",
    Банк_Key: BANK,
    Owner: BUYER,
    Owner_Type: "StandardODATA.Catalog_Контрагенты",
    IsFolder: false,
    DeletionMark: false,
  });
  Object.assign(store.Catalog_БанковскиеСчета![0]!, { IsFolder: false, DeletionMark: false });
  Object.assign(store.Catalog_Банки![0]!, { IsFolder: false, DeletionMark: false });
  Object.assign(store.Catalog_Валюты![0]!, { IsFolder: false, DeletionMark: false });
  Object.assign(store.Catalog_Номенклатура![0]!, { IsFolder: false, DeletionMark: false });
  Object.assign(
    store.Catalog_СтавкиНДС!.find((r) => r.Ref_Key === VAT_NONE)!,
    {
      IsFolder: false,
      DeletionMark: false,
    },
  );
  store.Catalog_СтатьиДвиженияДенежныхСредств = [
    { Ref_Key: CF_ITEM, Description: "Оплата от покупателей", IsFolder: false, DeletionMark: false },
  ];
  store[SALES] = [];
  store[PAYMENT_OUT] = [];

  const guids = (...names: string[]) => names.map((name) => ({ name, type: "Edm.Guid" }));
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [SALES]: {
        properties: [
          ...HEADER.map((name) => ({ name })),
          ...guids("Организация_Key", "Контрагент_Key", "ДоговорКонтрагента_Key", "ВалютаДокумента_Key"),
          { name: "СуммаДокумента" },
          { name: "Комментарий" },
          { name: "Товары", type: `Collection(StandardODATA.${SALES}_Товары_RowType)` },
        ],
        navigations: [
          { name: "Организация", toType: "Catalog_Организации", collection: false },
          { name: "Контрагент", toType: "Catalog_Контрагенты", collection: false },
          { name: "ДоговорКонтрагента", toType: "Catalog_ДоговорыКонтрагентов", collection: false },
          { name: "ВалютаДокумента", toType: "Catalog_Валюты", collection: false },
        ],
      },
      [`${SALES}_Товары`]: {
        properties: [
          ...guids("Номенклатура_Key", "СтавкаНДС_Key"),
          { name: "Количество" },
          { name: "Сумма" },
        ],
        navigations: [
          { name: "Номенклатура", toType: "Catalog_Номенклатура", collection: false },
          { name: "СтавкаНДС", toType: "Catalog_СтавкиНДС", collection: false },
        ],
      },
      [PAYMENT_OUT]: {
        properties: [
          ...HEADER.map((name) => ({ name })),
          ...guids(
            "Организация_Key",
            "СчетОрганизации_Key",
            "Контрагент_Key",
            "СчетКонтрагента_Key",
            "ВалютаДокумента_Key",
          ),
          { name: "СуммаДокумента" },
          { name: "НазначениеПлатежа" },
          {
            name: "РасшифровкаПлатежа",
            type: `Collection(StandardODATA.${PAYMENT_OUT}_РасшифровкаПлатежа_RowType)`,
          },
        ],
        navigations: [
          { name: "Организация", toType: "Catalog_Организации", collection: false },
          { name: "СчетОрганизации", toType: "Catalog_БанковскиеСчета", collection: false },
          { name: "Контрагент", toType: "Catalog_Контрагенты", collection: false },
          { name: "СчетКонтрагента", toType: "Catalog_БанковскиеСчета", collection: false },
          { name: "ВалютаДокумента", toType: "Catalog_Валюты", collection: false },
        ],
      },
      [`${PAYMENT_OUT}_РасшифровкаПлатежа`]: {
        properties: [
          ...guids("ДоговорКонтрагента_Key", "СтатьяДвиженияДенежныхСредств_Key"),
          { name: "СуммаПлатежа" },
        ],
        navigations: [
          { name: "ДоговорКонтрагента", toType: "Catalog_ДоговорыКонтрагентов", collection: false },
          {
            name: "СтатьяДвиженияДенежныхСредств",
            toType: "Catalog_СтатьиДвиженияДенежныхСредств",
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
  const call = (method: string, path: string, req: Record<string, unknown> = {}) =>
    dispatch(ctx, { method, path, ...req });
  return { f, store, call };
}

const bodyOf = (res: { body?: unknown }) => res.body as Record<string, any>;
const knownOf = (res: { body?: unknown }) =>
  (bodyOf(res).card?.summary?.known ?? {}) as Record<string, string>;

describe("generic create: card.summary.known", () => {
  it("реализация: шапка + строки двух типов аналитики с именами, без записи", async () => {
    const { f, call } = setup();
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        currency: KZT,
        amount: 100,
        comment: "ZZ-TEST",
        tables: {
          Товары: [
            {
              Номенклатура_Key: SERVICE,
              Количество: 1,
              Цена: 100,
              Сумма: 100,
              СтавкаНДС_Key: VAT_NONE,
            },
          ],
        },
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const known = knownOf(res);
    expect(known[ORG]).toBe("ИП Aru Market");
    expect(known[BUYER]).toBe('ТОО "TRADESPACE"');
    expect(known[CONTRACT]).toBe("Договор б/н");
    expect(known[KZT]).toBe("KZT");
    expect(known[SERVICE]).toBe("Разработка программного обеспечения");
    expect(known[VAT_NONE]).toBe("без НДС");
    // Служебный Ref_Key нового документа в known не попадает.
    expect(known[bodyOf(res).plannedId as string]).toBeUndefined();
    // Сам ответ не тронут: payload и changes как раньше, confirm-инструкция на месте.
    expect(bodyOf(res).payload).toMatchObject({ Комментарий: "ZZ-TEST" });
    expect(bodyOf(res).payload.summary).toBeUndefined();
    expect(bodyOf(res).confirm?.path).toBe(`/v1/operations/${bodyOf(res).operationId}/confirm`);
    // Ничего не записано: только чтение имён.
    expect(f.posts).toEqual([]);
    expect(f.patches).toEqual([]);
    expect(f.actions).toEqual([]);
  });

  it("платёжка исходящая: банковские поля шапки и строки расшифровки с именами", async () => {
    const { f, call } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-outgoing", {
      body: {
        Организация_Key: ORG,
        СчетОрганизации_Key: BANK_ACC,
        Контрагент_Key: BUYER,
        СчетКонтрагента_Key: BANK_ACC_CP,
        ВалютаДокумента_Key: KZT,
        СуммаДокумента: 5000,
        НазначениеПлатежа: "Оплата",
        РасшифровкаПлатежа: [
          {
            ДоговорКонтрагента_Key: CONTRACT,
            СтатьяДвиженияДенежныхСредств_Key: CF_ITEM,
            СуммаПлатежа: 5000,
          },
        ],
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const known = knownOf(res);
    expect(known[ORG]).toBe("ИП Aru Market");
    expect(known[BANK_ACC]).toBe("Основной");
    expect(known[BUYER]).toBe('ТОО "TRADESPACE"');
    expect(known[BANK_ACC_CP]).toBe("Счёт покупателя");
    expect(known[KZT]).toBe("KZT");
    expect(known[CONTRACT]).toBe("Договор б/н");
    expect(known[CF_ITEM]).toBe("Оплата от покупателей");
    expect(f.posts).toEqual([]);
    expect(f.patches).toEqual([]);
  });

  it("защита: чужая ссылка, папка и пометка на удаление имён не получают", async () => {
    const { call } = setup();
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: BOGUS,
        contract: CONTRACT,
        amount: 10,
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const known = knownOf(res);
    expect(known[BOGUS]).toBeUndefined();
    expect(known[ORG]).toBe("ИП Aru Market");
    expect(known[CONTRACT]).toBe("Договор б/н");

    const folder = await call("POST", "/v1/documents/sales", {
      body: { organization: ORG, counterparty: FOLDER_CP, contract: CONTRACT, amount: 10 },
    });
    expect(folder.status, JSON.stringify(folder.body)).toBe(202);
    expect(knownOf(folder)[FOLDER_CP]).toBeUndefined();

    const deleted = await call("POST", "/v1/documents/sales", {
      body: { organization: ORG, counterparty: DELETED_CP, contract: CONTRACT, amount: 10 },
    });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(202);
    expect(knownOf(deleted)[DELETED_CP]).toBeUndefined();
  });

  it("обратная совместимость: PATCH без summary, confirm пишет ровно план", async () => {
    const { f, store, call } = setup();
    const created = await call("POST", "/v1/documents/sales", {
      body: { organization: ORG, counterparty: BUYER, contract: CONTRACT, amount: 100 },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(202);
    const opId = bodyOf(created).operationId as string;
    const done = await call("POST", `/v1/operations/${opId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]).toMatchObject({ set: SALES, body: bodyOf(created).payload });

    const docId = bodyOf(done).id as string;
    expect(store[SALES]!.some((r) => r.Ref_Key === docId)).toBe(true);
    const patched = await call("PATCH", `/v1/documents/sales/${docId}`, { body: { comment: "правка" } });
    expect(patched.status, JSON.stringify(patched.body)).toBe(202);
    expect((patched.body as Record<string, any>).card?.summary).toBeUndefined();
  });
});
