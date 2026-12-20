import { describe, expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { connectionToolCaller, toolWriteCaller } from "../src/rest/tool-caller.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { baseStore, BIN, BUYER, BANK, BANK_ACC, KZT, ORG, id, type Store } from "./support/fake-1c.js";

/**
 * Прямой путь чтения банковских реквизитов: GET /v1/catalogs/bank-accounts/lookup.
 * Все данные синтетические (GUID вида id(n), выдуманные БИН/IBAN/БИК); сети и реальных баз нет.
 */

const IBAN = "KZ86125KZT1004100100";
const BANK2 = id(23);
const NO_BIK_BANK = id(24);
const DELETED_BANK = id(25);
const USD = id(26);
const SECOND = id(20);
const SECOND_BIN = "990440007999";
const THIRD = id(57);
const THIRD_BIN = "333333333333";
const INDIVIDUAL = id(30);
const ORG2 = id(40);
const ACC2 = id(31);
const DELETED_ACC = id(32);
const CLOSED_ACC = id(33);
const ORG_ACC = id(34);
const IND_ACC = id(35);
const NOBANK_ACC = id(36);
const NOCUR_ACC = id(37);
const STRANGE_ACC = id(38);
const EMPTY_OWNER_ACC = id(39);
const SECOND_ORG_ACC = id(41);

const account = (over: Record<string, unknown>) => ({
  Description: "Счёт",
  DeletionMark: false,
  ...over,
});

function bankStore(opts: { ambiguous?: boolean; noPrimaryField?: boolean } = {}): Store {
  const store = baseStore();
  store.Catalog_Контрагенты = [
    {
      Ref_Key: BUYER,
      Description: 'ТОО "TRADESPACE"',
      НаименованиеПолное: 'ТОО "TRADESPACE"',
      ИдентификационныйКодЛичности: BIN,
      DeletionMark: false,
      IsFolder: false,
      ...(opts.noPrimaryField ? {} : { ОсновнойБанковскийСчет_Key: BANK_ACC }),
    },
    {
      Ref_Key: SECOND,
      Description: "ТОО Пример",
      НаименованиеПолное: "ТОО Пример",
      ИдентификационныйКодЛичности: SECOND_BIN,
      DeletionMark: false,
      IsFolder: false,
      ...(opts.noPrimaryField ? {} : { ОсновнойБанковскийСчет_Key: ACC2 }),
    },
    {
      Ref_Key: THIRD,
      Description: "ТОО Третий",
      НаименованиеПолное: "ТОО Третий",
      ИдентификационныйКодЛичности: THIRD_BIN,
      DeletionMark: false,
      IsFolder: false,
    },
  ];
  store.Catalog_Организации = [
    {
      Ref_Key: ORG,
      Description: "Aru Market ИП",
      НаименованиеПолное: "ИП Aru Market",
      ИдентификационныйНомер: "123123123123",
      DeletionMark: false,
      ОсновнойБанковскийСчет_Key: ORG_ACC,
    },
    {
      Ref_Key: ORG2,
      Description: "Вторая организация",
      ИдентификационныйНомер: "999999999999",
      ОсновнойБанковскийСчет_Key: SECOND_ORG_ACC,
    },
  ];
  store.Catalog_ФизическиеЛица = [
    {
      Ref_Key: INDIVIDUAL,
      Description: "Иванов Иван",
      ИдентификационныйКодЛичности: "880101300123",
      DeletionMark: false,
    },
  ];
  store.Catalog_Банки = [
    {
      Ref_Key: BANK,
      Description: 'АО "Банк ЦентрКредит"',
      БИК: "KCJBKZKX",
      Город: "Алматы",
      DeletionMark: false,
    },
    { Ref_Key: BANK2, Description: "Второй банк", БИК: "SECONDXX", DeletionMark: false },
    // БИК не заполнен, порядковый код есть — подменять Code запрещено.
    { Ref_Key: NO_BIK_BANK, Description: "Банк без БИК", Code: "000001", DeletionMark: false },
    { Ref_Key: DELETED_BANK, Description: "Удалённый банк", БИК: "DELETEDXX", DeletionMark: true },
  ];
  store.Catalog_Валюты = [
    { Ref_Key: KZT, Code: "398", Description: "KZT" },
    { Ref_Key: USD, Code: "840", Description: "USD" },
  ];
  store.Catalog_БанковскиеСчета = [
    account({
      Ref_Key: BANK_ACC,
      Description: "Основной",
      НомерСчета: IBAN,
      Банк_Key: BANK,
      Owner: BUYER,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      ВалютаДенежныхСредств_Key: KZT,
    }),
    account({
      Ref_Key: ACC2,
      Description: "Второй",
      НомерСчета: "KZ000000000000000001",
      Банк_Key: BANK2,
      Owner: BUYER,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      ВалютаДенежныхСредств_Key: USD,
    }),
    account({
      Ref_Key: DELETED_ACC,
      Description: "Удалённый",
      НомерСчета: "KZ000000000000000002",
      Банк_Key: BANK,
      Owner: BUYER,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      ВалютаДенежныхСредств_Key: KZT,
      DeletionMark: true,
    }),
    account({
      Ref_Key: CLOSED_ACC,
      Description: "Закрытый",
      НомерСчета: "KZ000000000000000003",
      Банк_Key: BANK,
      Owner: THIRD,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      ВалютаДенежныхСредств_Key: KZT,
      ДатаЗакрытия: "2026-01-01T00:00:00",
    }),
    account({
      Ref_Key: ORG_ACC,
      Description: "Счёт организации",
      НомерСчета: "KZ000000000000000004",
      Банк_Key: BANK,
      Owner: ORG,
      Owner_Type: "StandardODATA.Catalog_Организации",
      ВалютаДенежныхСредств_Key: KZT,
    }),
    account({
      Ref_Key: IND_ACC,
      Description: "Личный счёт",
      НомерСчета: "KZ000000000000000005",
      Банк_Key: BANK2,
      Owner: INDIVIDUAL,
      Owner_Type: "StandardODATA.Catalog_ФизическиеЛица",
      ВалютаДенежныхСредств_Key: KZT,
    }),
    account({
      Ref_Key: NOBANK_ACC,
      Description: "Без БИК",
      НомерСчета: "KZ000000000000000006",
      Банк_Key: NO_BIK_BANK,
      Owner: THIRD,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      ВалютаДенежныхСредств_Key: KZT,
    }),
    account({
      Ref_Key: NOCUR_ACC,
      Description: "Без валюты",
      НомерСчета: "KZ000000000000000007",
      Банк_Key: BANK,
      Owner: THIRD,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
    }),
    account({
      Ref_Key: STRANGE_ACC,
      Description: "Чужой тип",
      НомерСчета: "KZ000000000000000008",
      Банк_Key: BANK,
      Owner: id(900),
      Owner_Type: "StandardODATA.Catalog_Некий",
      ВалютаДенежныхСредств_Key: KZT,
    }),
    account({
      Ref_Key: EMPTY_OWNER_ACC,
      Description: "Без владельца",
      НомерСчета: "KZ000000000000000009",
      Банк_Key: BANK,
      Owner: "00000000-0000-0000-0000-000000000000",
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      ВалютаДенежныхСредств_Key: KZT,
    }),
    account({
      Ref_Key: SECOND_ORG_ACC,
      Description: "Счёт второй",
      НомерСчета: "KZ000000000000000010",
      Банк_Key: BANK,
      Owner: ORG2,
      Owner_Type: "StandardODATA.Catalog_Организации",
      ВалютаДенежныхСредств_Key: KZT,
    }),
  ];
  if (opts.ambiguous)
    store.Catalog_БанковскиеСчета!.push(
      account({
        Ref_Key: id(99),
        Description: "Дубль",
        НомерСчета: IBAN,
        Банк_Key: BANK2,
        Owner: SECOND,
        Owner_Type: "StandardODATA.Catalog_Контрагенты",
        ВалютаДенежныхСредств_Key: USD,
      }),
    );
  return store;
}

import { fake1C } from "./support/fake-1c.js";

const ctxOf = (store: Store, organizationHeader?: string) => {
  const f = fake1C({ store });
  const ctx = {
    channel: "http" as const,
    conn: f.conn,
    callTool: connectionToolCaller(f.conn),
    callWriteTool: toolWriteCaller(f.conn),
    operations: new MemoryOperationStore(),
    ...(organizationHeader ? { organizationHeader } : {}),
  };
  return { f, ctx };
};

const lookup = async (ctx: ReturnType<typeof ctxOf>["ctx"], query: Record<string, unknown>, method = "GET") =>
  dispatch(ctx, { method, path: "/v1/catalogs/bank-accounts/lookup", query });

describe("lookup по IBAN", () => {
  it("точное совпадение: владелец, валюта, БИК и банк одной пачкой чтений", async () => {
    const { f, ctx } = ctxOf(bankStore());
    const res = await lookup(ctx, { iban: IBAN });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body).toMatchObject({
      resource: "bank-accounts",
      mode: "iban",
      status: "found",
      iban: IBAN,
      complete: true,
      limitations: [],
      owner: { id: BUYER, type: "catalogs/counterparties", name: 'ТОО "TRADESPACE"', bin: BIN },
      account: {
        id: BANK_ACC,
        name: "Основной",
        iban: IBAN,
        primary: true,
        closed: null,
        currency: { id: KZT, code: "398", name: "KZT" },
        bank: { id: BANK, name: 'АО "Банк ЦентрКредит"', bik: "KCJBKZKX" },
      },
    });
    // TOON: только JSON-примитивы.
    expect(JSON.parse(JSON.stringify(body))).toEqual(body);
    // Без N+1: банки и валюты — не более чем по одному чтению, всего чтений мало, записи нет.
    expect(f.gets.filter((q) => q.startsWith("Catalog_Банки")).length).toBeLessThanOrEqual(1);
    expect(f.gets.filter((q) => q.startsWith("Catalog_Валюты")).length).toBeLessThanOrEqual(1);
    expect(f.gets.length).toBeLessThanOrEqual(8);
    expect(f.posts).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
  });

  it("пробелы и регистр не важны", async () => {
    const { ctx } = ctxOf(bankStore());
    const res = await lookup(ctx, { iban: "  kz86125kzt 1004100100 " });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "found", account: { id: BANK_ACC } });
  });

  it("нет совпадения — not_found", async () => {
    const { f, ctx } = ctxOf(bankStore());
    const res = await lookup(ctx, { iban: "KZ000000000000009999" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "not_found", complete: true, limitations: [] });
    expect(f.posts).toHaveLength(0);
  });

  it("только помеченный счёт — not_found с явной пометкой", async () => {
    const { ctx } = ctxOf(bankStore());
    const res = await lookup(ctx, { iban: "KZ000000000000000002" });
    expect(res.body).toMatchObject({ status: "not_found" });
    expect(JSON.stringify(res.body)).toContain("удаление");
  });

  it("закрытый счёт — not_found с пометкой о закрытии", async () => {
    const { ctx } = ctxOf(bankStore());
    const res = await lookup(ctx, { iban: "KZ000000000000000003" });
    expect(res.body).toMatchObject({ status: "not_found" });
    expect(JSON.stringify(res.body)).toContain("закрыт");
  });

  it("несколько активных счетов — ambiguous без выдуманного единственного", async () => {
    const { ctx } = ctxOf(bankStore({ ambiguous: true }));
    const res = await lookup(ctx, { iban: IBAN });
    expect(res.body).toMatchObject({ status: "ambiguous", complete: false });
    const candidates = (res.body as Record<string, unknown>).candidates as unknown[];
    expect(candidates).toHaveLength(2);
    expect(res.body).not.toHaveProperty("account");
  });

  it("организация-владелец: свой scope — полные реквизиты, чужой — скрыты", async () => {
    const mine = await lookup(ctxOf(bankStore(), ORG).ctx, { iban: "KZ000000000000000004" });
    expect(mine.body).toMatchObject({
      status: "found",
      owner: { id: ORG, type: "catalogs/organizations", name: "Aru Market ИП" },
    });
    const alien = await lookup(ctxOf(bankStore(), ORG2).ctx, { iban: "KZ000000000000000004" });
    expect(alien.body).toMatchObject({ status: "found", owner: { id: ORG, type: "catalogs/organizations" } });
    expect(alien.body as Record<string, unknown>).not.toMatchObject({ owner: { name: expect.anything() } });
    expect(JSON.stringify(alien.body)).toContain("X-Organization");
  });

  it("личный счёт: имя без ИИН; третий тип — только id и type", async () => {
    const { ctx } = ctxOf(bankStore());
    const ind = await lookup(ctx, { iban: "KZ000000000000000005" });
    expect(ind.body).toMatchObject({
      status: "found",
      owner: { id: INDIVIDUAL, type: "catalogs/individuals", name: "Иванов Иван" },
    });
    expect(JSON.stringify(ind.body)).not.toContain("880101300123");
    const strange = await lookup(ctx, { iban: "KZ000000000000000008" });
    expect(strange.body).toMatchObject({
      status: "found",
      owner: { id: id(900) },
      complete: false,
    });
    expect(JSON.stringify(strange.body)).toContain("не проверялись");
  });

  it("пустой владелец и пустой БИК: null без подмены Code", async () => {
    const { ctx } = ctxOf(bankStore());
    const noOwner = await lookup(ctx, { iban: "KZ000000000000000009" });
    expect(noOwner.body).toMatchObject({ status: "found", owner: null, complete: false });
    const noBik = await lookup(ctx, { iban: "KZ000000000000000006" });
    expect(noBik.body).toMatchObject({
      status: "found",
      account: { bank: { id: NO_BIK_BANK, bik: null } },
      complete: false,
    });
    expect(JSON.stringify(noBik.body)).not.toContain("000001");
    expect(JSON.stringify(noBik.body)).toContain("Code не подставляется");
  });

  it("валюта не указана — null с ограничением", async () => {
    const { ctx } = ctxOf(bankStore());
    const res = await lookup(ctx, { iban: "KZ000000000000000007" });
    expect(res.body).toMatchObject({ status: "found", account: { currency: null }, complete: false });
  });
});

describe("lookup по контрагенту", () => {
  it("по БИН: оба счёта с банками, основной отмечен, банки одной пачкой", async () => {
    const { f, ctx } = ctxOf(bankStore());
    const res = await lookup(ctx, { counterparty: BIN });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Record<string, unknown>;

    expect(body).toMatchObject({
      status: "found",
      mode: "counterparty",
      complete: true,
      counterparty: { id: BUYER, name: 'ТОО "TRADESPACE"', bin: BIN },
    });
    const accounts = body.accounts as Array<Record<string, unknown>>;
    expect(accounts.map((a) => a.id).sort()).toEqual([ACC2, BANK_ACC].sort());
    const main = accounts.find((a) => a.id === BANK_ACC)!;
    expect(main).toMatchObject({
      primary: true,
      currency: { code: "398" },
      bank: { bik: "KCJBKZKX" },
    });
    expect(accounts.find((a) => a.id === ACC2)).toMatchObject({ primary: false, bank: { bik: "SECONDXX" } });
    // Закрытый и помеченный счета скрыты, несколько — списком, а не одним.
    expect(accounts.map((a) => a.id)).not.toContain(CLOSED_ACC);
    expect(accounts.map((a) => a.id)).not.toContain(DELETED_ACC);
    expect(f.gets.filter((q) => q.startsWith("Catalog_Банки")).length).toBe(1);
    expect(f.gets.filter((q) => q.startsWith("Catalog_Валюты")).length).toBe(1);
    expect(f.posts).toHaveLength(0);
  });

  it("несколько счетов: список с явными ограничениями вместо одного", async () => {
    const { ctx } = ctxOf(bankStore());
    const res = await lookup(ctx, { counterparty: THIRD_BIN });
    expect(res.body).toMatchObject({ status: "found", complete: false, counterparty: { id: THIRD } });
    const accounts = (res.body as Record<string, unknown>).accounts as Array<Record<string, unknown>>;
    expect(accounts).toHaveLength(2);
    expect(accounts.find((a) => a.id === NOBANK_ACC)).toMatchObject({ bank: { bik: null }, primary: null });
    expect(accounts.find((a) => a.id === NOCUR_ACC)).toMatchObject({ currency: null });
    expect(JSON.stringify(res.body)).toContain("закрытых счетов: 1");
  });

  it("по ссылке, точному названию и БИН с пробелами — тот же контрагент", async () => {
    const { ctx } = ctxOf(bankStore());
    for (const q of [
      BUYER,
      'ТОО "TRADESPACE"',
      'тоо "tradespace"',
      `${BIN.slice(0, 4)} ${BIN.slice(4, 8)} ${BIN.slice(8)}`,
    ]) {
      const res = await lookup(ctx, { counterparty: q });
      expect(res.body, q).toMatchObject({ status: "found", counterparty: { id: BUYER } });
    }
  });

  it("другой БИН и неизвестное название — not_found", async () => {
    const { ctx } = ctxOf(bankStore());
    const noBin = await lookup(ctx, { counterparty: "000000000000" });
    expect(noBin.body).toMatchObject({ status: "not_found" });
    const noName = await lookup(ctx, { counterparty: "Несуществующий контрагент" });
    expect(noName.body).toMatchObject({ status: "not_found" });
  });

  it("одинаковые названия — ambiguous с кандидатами", async () => {
    const store = bankStore();
    store.Catalog_Контрагенты!.push({
      Ref_Key: id(55),
      Description: "ТОО Пример",
      ИдентификационныйКодЛичности: "111111111111",
      DeletionMark: false,
      IsFolder: false,
    });
    const { ctx } = ctxOf(store);
    const res = await lookup(ctx, { counterparty: "ТОО Пример" });
    expect(res.body).toMatchObject({ status: "ambiguous", complete: false });
    expect((res.body as Record<string, unknown>).candidates as unknown[]).toHaveLength(2);
  });

  it("помеченный контрагент — not_found; без счетов — not_found с пустым списком", async () => {
    const store = bankStore();
    store.Catalog_Контрагенты!.push({
      Ref_Key: id(56),
      Description: "Удалённый",
      ИдентификационныйКодЛичности: "222222222222",
      DeletionMark: true,
    });
    const { ctx } = ctxOf(store);
    const deleted = await lookup(ctx, { counterparty: "222222222222" });
    expect(deleted.body).toMatchObject({ status: "not_found" });
    const empty = await lookup(ctx, { counterparty: SECOND_BIN });
    expect(empty.body).toMatchObject({ status: "not_found", accounts: [] });
    expect(empty.body as Record<string, unknown>).toHaveProperty("counterparty");
  });

  it("поле основного счёта не опубликовано — primary null с ограничением", async () => {
    const { ctx } = ctxOf(bankStore({ noPrimaryField: true }));
    const res = await lookup(ctx, { counterparty: BIN });
    expect(res.body).toMatchObject({ status: "found", complete: false });
    for (const a of (res.body as Record<string, unknown>).accounts as Array<Record<string, unknown>>)
      expect(a.primary).toBeNull();
    expect(JSON.stringify(res.body)).toContain("основной не отмечен");
  });

  it("валюты не опубликованы — currency null с ограничением", async () => {
    const store = bankStore();
    delete store.Catalog_Валюты;
    const { ctx } = ctxOf(store);
    const res = await lookup(ctx, { counterparty: BIN });
    expect(res.body).toMatchObject({ status: "found", complete: false });
    for (const a of (res.body as Record<string, unknown>).accounts as Array<Record<string, unknown>>)
      expect(a.currency).toBeNull();
  });
});

describe("неполнота и контракт", () => {
  it("неопубликованные счета — 424, лишние параметры — 422, запись — 405", async () => {
    const store = bankStore();
    delete store.Catalog_БанковскиеСчета;
    const { ctx } = ctxOf(store);
    const unpublished = await lookup(ctx, { iban: IBAN });
    expect(unpublished.status).toBe(424);
    expect(JSON.stringify(unpublished.body)).toContain("not_published");
  });

  it("валидация параметров", async () => {
    const { ctx } = ctxOf(bankStore());
    expect((await lookup(ctx, {})).status).toBe(422);
    expect((await lookup(ctx, { iban: " " })).status).toBe(422);
    expect((await lookup(ctx, { iban: IBAN, counterparty: BIN })).status).toBe(422);
    expect((await lookup(ctx, { iban: IBAN, junk: "1" })).status).toBe(422);
    expect(
      (await dispatch(ctx, { method: "POST", path: "/v1/catalogs/bank-accounts/lookup", body: {} })).status,
    ).toBe(405);
  });

  it("нет DeletionMark у счетов — incomplete", async () => {
    const store = bankStore();
    for (const row of store.Catalog_БанковскиеСчета!) delete row.DeletionMark;
    const { ctx } = ctxOf(store);
    expect(await lookup(ctx, { iban: IBAN })).toMatchObject({ body: { status: "incomplete" } });
    expect(await lookup(ctx, { counterparty: BIN })).toMatchObject({ body: { status: "incomplete" } });
  });

  it("нет поля НомерСчета — incomplete", async () => {
    const store = bankStore();
    for (const row of store.Catalog_БанковскиеСчета!) delete row.НомерСчета;
    const { ctx } = ctxOf(store);
    expect(await lookup(ctx, { iban: IBAN })).toMatchObject({ body: { status: "incomplete" } });
  });

  it("openapi описывает lookup", async () => {
    const { ctx } = ctxOf(bankStore());
    const res = await dispatch(ctx, { method: "GET", path: "/v1/openapi.json" });
    expect(res.status).toBe(200);
    const doc = res.body as Record<string, Record<string, unknown>>;
    expect(Object.keys(doc.paths)).toContain("/v1/catalogs/bank-accounts/lookup");
  });
});

describe("stored IBAN punctuation and exact selection", () => {
  it.each([IBAN + " ", " " + IBAN, IBAN.match(/.{1,4}/g)!.join(" ")])(
    "compares complete normalized values and requests the owner's actual primary key",
    async (stored) => {
      const store = bankStore();
      const records = store.Catalog_БанковскиеСчета!;
      records[0]!["НомерСчета"] = stored;
      records[1]!["НомерСчета"] = IBAN + "9";
      const { ctx, f } = ctxOf(store);
      const reply = await lookup(ctx, { iban: IBAN });
      expect(reply.body).toMatchObject({
        status: "found",
        complete: true,
        account: { id: BANK_ACC, primary: true },
      });
      expect(f.gets.filter((q) => q.startsWith("Catalog_БанковскиеСчета")).length).toBeLessThanOrEqual(2);
    },
  );
});
