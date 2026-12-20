import { describe, expect, it } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { basisReadPath, linkedDocuments } from "../src/core/prepare/linked-documents.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG } from "./support/fake-1c.js";

const OUTGOING = "Document_ПлатежноеПоручениеИсходящее";
const INCOMING = "Document_ПлатежноеПоручениеВходящее";
const SUPPLIER = "Document_СчетНаОплатуПоставщика";
const CUSTOMER = "Document_СчетНаОплатуПокупателю";
const BREAKDOWN = "РасшифровкаПлатежа";
const BREAKDOWN_TABLE = `${OUTGOING}_${BREAKDOWN}`;

/** Навигация `{set}_РасшифровкаПлатежа.СчетНаОплату -> точный тип счёта», как в живых базах. */
const breakdownNav = (toType: string, set: string = OUTGOING) => ({
  [`${set}_${BREAKDOWN}`]: {
    properties: [],
    navigations: [{ name: "СчетНаОплату", toType, collection: false }],
  },
});
/** Навигация заголовка `{set}.ДокументОснование -> точный тип». */
const headerNav = (toType: string, set: string = OUTGOING) => ({
  [set]: {
    properties: [],
    navigations: [{ name: "ДокументОснование", toType, collection: false }],
  },
});

const payment = (extra: Record<string, unknown> = {}) => ({
  Ref_Key: id(100),
  Number: "ПП-1",
  Date: "2026-11-01T00:00:00",
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  СуммаДокумента: 1500,
  DeletionMark: false,
  Posted: true,
  ...extra,
});

const invoice = (n: number, extra: Record<string, unknown> = {}) => ({
  Ref_Key: id(n),
  Number: `СЧ-${n}`,
  Date: "2026-10-01T00:00:00",
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CONTRACT,
  ВалютаДокумента_Key: KZT,
  СуммаДокумента: 1500,
  DeletionMark: false,
  Posted: true,
  Товары: [{ LineNumber: 1, Сумма: 1000, СуммаНДС: 100 }],
  Услуги: [{ LineNumber: 1, Сумма: 500, СуммаНДС: 50 }],
  ...extra,
});

function setup(
  storeExtra: Record<string, Record<string, unknown>[]>,
  entitiesExtra: Record<string, { properties: unknown[]; navigations: unknown[] }> = {},
) {
  const store = baseStore();
  Object.assign(store, storeExtra);
  return fake1C({ store, entities: entitiesExtra as never });
}

/** Ни одного одиночного GET `Set(guid'…')`: только коллекции с фильтром. */
const noSingleGets = (gets: string[]) =>
  expect(gets.every((g) => !/\(guid'/.test(g.split("?")[0]!))).toBe(true);

describe("linkedDocuments: основание только по явной паре и навигации", () => {
  it("без ссылок возвращает undefined и не ходит в 1С", async () => {
    const f = setup({});
    const res = await linkedDocuments(f.conn, OUTGOING, payment({ НазначениеПлатежа: "оплата по счёту" }));
    expect(res).toBeUndefined();
    expect(f.gets).toHaveLength(0);
    expect(f.posts).toHaveLength(0);
  });

  it("удалённый источник без ссылок не даёт пустых блоков", async () => {
    const f = setup({});
    const res = await linkedDocuments(f.conn, OUTGOING, payment({ DeletionMark: true }));
    expect(res).toBeUndefined();
    expect(f.gets).toHaveLength(0);
  });

  it("header с типом читается одним getCollection с фильтром и select из метаданных", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210)] });
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(res?.basisCheck).toMatchObject({ status: "found", complete: true });
    expect(res?.basisDocuments).toHaveLength(1);
    expect(res?.basisDocuments[0]).toMatchObject({
      id: id(210),
      entitySet: SUPPLIER,
      resource: "supplier-invoices",
      path: `/v1/documents/supplier-invoices/${id(210)}`,
      number: "СЧ-210",
      amount: 1500,
      vat: 150,
      vatComplete: true,
      organizationRef: ORG,
      currencyRef: KZT,
      counterpartyRef: BUYER,
      contractRef: CONTRACT,
      posted: true,
      deleted: false,
      sourceFields: ["ДокументОснование"],
      sourceTyped: true,
      asReference: false,
      lineCount: 2,
    });
    expect(f.gets).toHaveLength(1);
    noSingleGets(f.gets);
    const query = new URLSearchParams(f.gets[0]!.split("?")[1]);
    const select = query.get("$select") ?? "";
    const filter = query.get("$filter") ?? "";
    for (const field of ["Ref_Key", "DeletionMark", "Организация_Key", "Товары"]) {
      expect(select.split(",")).toContain(field);
    }
    expect(select).not.toContain(BREAKDOWN);
    expect(select.split(",").length).toBeLessThanOrEqual(16);
    expect(filter).toContain("DeletionMark eq false");
    expect(filter).toContain(`Организация_Key eq guid'${ORG}'`);
    expect(filter).toContain(`Ref_Key eq guid'${id(210)}'`);
    expect(f.posts).toHaveLength(0);
  });

  it("header через ДокументОснование_Key с совпадающей навигацией подтверждается", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210)] }, headerNav(SUPPLIER));
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ ДокументОснование_Key: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(res?.basisCheck.status).toBe("found");
    expect(res?.basisDocuments[0]).toMatchObject({ id: id(210), entitySet: SUPPLIER });
    expect(f.gets).toHaveLength(1);
    noSingleGets(f.gets);
  });

  it("строки подтверждаются только навигацией с реальным типом счёта", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210)], [CUSTOMER]: [] }, breakdownNav(SUPPLIER));
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }] }),
    );
    expect(res?.basisCheck.status).toBe("found");
    expect(res?.basisDocuments[0]).toMatchObject({
      id: id(210),
      entitySet: SUPPLIER,
      sourceFields: [BREAKDOWN],
      sourceTyped: false,
      asReference: false,
      organizationRef: ORG,
    });
    expect(f.gets).toHaveLength(1);
    noSingleGets(f.gets);
    expect(f.posts).toHaveLength(0);
  });

  it("повтор header и строки с тем же типом читается один раз одной коллекцией", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210)] }, breakdownNav(SUPPLIER));
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({
        ДокументОснование: id(210),
        ДокументОснование_Type: `StandardODATA.${SUPPLIER}`,
        [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }, { СчетНаОплату_Key: id(210) }],
      }),
    );
    expect(res?.basisCheck.status).toBe("found");
    expect(res?.basisDocuments).toHaveLength(1);
    expect(f.gets).toHaveLength(1);
  });

  it("две ссылки одного типа читаются одним getCollection с or", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210), invoice(211)] }, breakdownNav(SUPPLIER));
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }, { СчетНаОплату_Key: id(211) }] }),
    );
    expect(res?.basisCheck.status).toBe("found");
    expect(res?.basisDocuments.map((d) => d.id).sort()).toEqual([id(210), id(211)].sort());
    expect(f.gets).toHaveLength(1);
    noSingleGets(f.gets);
    const filter = new URLSearchParams(f.gets[0]!.split("?")[1]).get("$filter") ?? "";
    expect(filter).toContain(`Ref_Key eq guid'${id(210)}'`);
    expect(filter).toContain(`Ref_Key eq guid'${id(211)}'`);
    expect(filter).toMatch(/ or /);
  });

  it("header и строки разных типов читаются группами и дают два основания", async () => {
    const f = setup(
      { [SUPPLIER]: [invoice(210)], [CUSTOMER]: [{ ...invoice(220), Number: "СЧ-220" }] },
      breakdownNav(CUSTOMER),
    );
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({
        ДокументОснование: id(210),
        ДокументОснование_Type: `StandardODATA.${SUPPLIER}`,
        [BREAKDOWN]: [{ СчетНаОплату_Key: id(220) }],
      }),
    );
    expect(res?.basisCheck.status).toBe("found");
    expect(res?.basisDocuments.map((d) => d.id).sort()).toEqual([id(210), id(220)].sort());
    expect(new Set(res?.basisDocuments.map((d) => d.entitySet))).toEqual(new Set([SUPPLIER, CUSTOMER]));
    expect(f.gets).toHaveLength(2);
    noSingleGets(f.gets);
  });

  it("один id на два разных типа исключает весь подбор без чтений", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210)], [CUSTOMER]: [invoice(210)] }, breakdownNav(CUSTOMER));
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({
        ДокументОснование: id(210),
        ДокументОснование_Type: `StandardODATA.${SUPPLIER}`,
        [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }],
      }),
    );
    expect(res?.basisCheck.status).toBe("unverified");
    expect(res?.basisDocuments).toHaveLength(0);
    expect(f.gets).toHaveLength(0);
  });

  it("отключённая связь строк не читается по удаче", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210)], [CUSTOMER]: [invoice(210)] });
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }] }),
    );
    expect(res?.basisCheck.status).toBe("unverified");
    expect(res?.basisDocuments).toHaveLength(0);
    expect(f.gets).toHaveLength(0);
  });

  it("навигация на неопубликованный или зарплатный тип не подтверждается", async () => {
    for (const toType of [
      "Document_НеизвестныйДокумент",
      "Document_НачислениеЗарплатыРаботникамОрганизаций",
      "Document_ОперацияБух",
    ]) {
      const f = setup({ [SUPPLIER]: [invoice(210)] }, breakdownNav(toType));
      const res = await linkedDocuments(
        f.conn,
        OUTGOING,
        payment({ [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }] }),
      );
      expect(res?.basisCheck.status, toType).toBe("unverified");
      expect(res?.basisDocuments, toType).toHaveLength(0);
      expect(f.gets, toType).toHaveLength(0);
    }
  });

  it("навигация на неопубликованный в этой базе счёт не подтверждается", async () => {
    const store = baseStore();
    delete store[CUSTOMER];
    const f = fake1C({ store, entities: breakdownNav(CUSTOMER) as never });
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }] }),
    );
    expect(res?.basisCheck.status).toBe("unverified");
    expect(res?.basisDocuments).toHaveLength(0);
    expect(f.gets).toHaveLength(0);
  });

  it("недействительный _Type заголовка исключает подбор без чтений", async () => {
    for (const type of ["StandardODATA.Undefined", "Мусор", "StandardODATA.Edm_String"]) {
      const f = setup({ [SUPPLIER]: [invoice(210)] });
      const res = await linkedDocuments(
        f.conn,
        OUTGOING,
        payment({ ДокументОснование: id(210), ДокументОснование_Type: type }),
      );
      expect(res?.basisCheck.status, type).toBe("unverified");
      expect(res?.basisDocuments, type).toHaveLength(0);
      expect(f.gets, type).toHaveLength(0);
    }
  });

  it("противоречие _Type навигации заголовка исключает подбор", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210)], [CUSTOMER]: [invoice(210)] }, headerNav(CUSTOMER));
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(res?.basisCheck.status).toBe("unverified");
    expect(res?.basisDocuments).toHaveLength(0);
    expect(f.gets).toHaveLength(0);
    expect(f.posts).toHaveLength(0);
  });

  it("ошибочные дубликаты одного Ref_Key не подтверждаются", async () => {
    const clash = { ...invoice(210), Контрагент_Key: id(77) };
    const f = setup({ [SUPPLIER]: [invoice(210), clash] }, breakdownNav(SUPPLIER));
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }] }),
    );
    expect(res?.basisDocuments).toHaveLength(0);
    expect(res?.basisCheck.status).toBe("unverified");
    expect(f.gets).toHaveLength(1);
    noSingleGets(f.gets);
  });

  it("больше трёх ссылок обрезаются: partial без лишних чтений", async () => {
    const f = setup(
      { [SUPPLIER]: [invoice(210), invoice(211), invoice(212), invoice(213)] },
      breakdownNav(SUPPLIER),
    );
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({
        [BREAKDOWN]: [
          { СчетНаОплату_Key: id(210) },
          { СчетНаОплату_Key: id(211) },
          { СчетНаОплату_Key: id(212) },
          { СчетНаОплату_Key: id(213) },
        ],
      }),
    );
    expect(res?.basisCheck.status).toBe("partial");
    expect(res?.basisCheck.complete).toBe(false);
    expect(res?.basisDocuments).toHaveLength(3);
    expect(f.gets).toHaveLength(1);
    noSingleGets(f.gets);
  });

  it("валюта, удаление и закрытый статус исключают подбор без похожего документа", async () => {
    const fx = setup({ [SUPPLIER]: [invoice(210, { ВалютаДокумента_Key: id(77) })] });
    const byCurrency = await linkedDocuments(
      fx.conn,
      OUTGOING,
      payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(byCurrency?.basisDocuments).toHaveLength(0);
    expect(byCurrency?.basisCheck.status).toBe("unverified");

    const del = setup({ [SUPPLIER]: [invoice(210, { DeletionMark: true })] });
    expect(
      (
        await linkedDocuments(
          del.conn,
          OUTGOING,
          payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
        )
      )?.basisCheck.status,
    ).toBe("unverified");

    const closed = setup({ [SUPPLIER]: [{ ...invoice(210), Статус: "Аннулирован" }] });
    const byStatus = await linkedDocuments(
      closed.conn,
      OUTGOING,
      payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(byStatus?.basisDocuments).toHaveLength(0);

    // Похожий номер основанием не считается.
    const similar = setup({ [SUPPLIER]: [{ ...invoice(999), Number: "СЧ-210" }] });
    const miss = await linkedDocuments(
      similar.conn,
      OUTGOING,
      payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(miss?.basisDocuments).toHaveLength(0);
    expect(miss?.basisCheck.status).toBe("unverified");
  });

  it("неизвестный, зарплатный и неполный типы заголовка — unverified без чтения", async () => {
    for (const type of [
      "Document_НеизвестныйДокумент",
      "Document_НачислениеЗарплатыРаботникамОрганизаций",
      "Document_ОперацияБух",
    ]) {
      const f = setup({ [SUPPLIER]: [invoice(210)] });
      const res = await linkedDocuments(
        f.conn,
        OUTGOING,
        payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${type}` }),
      );
      expect(res?.basisCheck.status, type).toBe("unverified");
      expect(res?.basisDocuments, type).toHaveLength(0);
      expect(f.gets, type).toHaveLength(0);
    }
    const noType = setup({ [SUPPLIER]: [invoice(210)] });
    const missing = await linkedDocuments(noType.conn, OUTGOING, payment({ ДокументОснование: id(210) }));
    expect(missing?.basisCheck.status).toBe("unverified");
    expect(noType.gets).toHaveLength(0);
    expect(basisReadPath("Document_ОперацияБух", id(1))).toBeUndefined();
    expect(basisReadPath(SUPPLIER, id(210))).toBe(`/v1/documents/supplier-invoices/${id(210)}`);
  });

  it("карточка с Ref_Key требует явный маркер активности", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210)] }, breakdownNav(SUPPLIER));
    const { Ref_Key: _drop, DeletionMark: _mark, ...unsaved } = payment();
    void _drop;
    void _mark;
    const ok = await linkedDocuments(f.conn, OUTGOING, {
      ...unsaved,
      [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }],
    });
    expect(ok?.basisCheck.status).toBe("found");

    const g = setup({ [SUPPLIER]: [invoice(210)] }, breakdownNav(SUPPLIER));
    const { DeletionMark: _gone, ...noMarker } = payment();
    void _gone;
    const unverifiedRes = await linkedDocuments(g.conn, OUTGOING, {
      ...noMarker,
      [BREAKDOWN]: [{ СчетНаОплату_Key: id(210) }],
    });
    expect(unverifiedRes?.basisCheck.status).toBe("unverified");
    expect(unverifiedRes?.basisDocuments).toHaveLength(0);
    expect(g.gets).toHaveLength(0);
  });

  it("непроведённый счёт — только справка со статусом", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210, { Posted: false })] });
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(res?.basisCheck.status).toBe("found");
    expect(res?.basisDocuments[0]).toMatchObject({ asReference: true, posted: false });
    expect(res?.basisCheck.explanation).toMatch(/справка/i);
    expect(res?.basisCheck.explanation).not.toMatch(/полностью оплачен|полная оплата/i);
  });

  it("НДС только из полных строк: неполный набор нулей не выдумывает", async () => {
    const full = setup({ [SUPPLIER]: [invoice(210)] });
    const ok = await linkedDocuments(
      full.conn,
      OUTGOING,
      payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(ok?.basisDocuments[0]).toMatchObject({ vat: 150, vatComplete: true });

    const partial = setup({
      [SUPPLIER]: [{ ...invoice(210), Услуги: [{ LineNumber: 1, Сумма: 500 }] }],
    });
    const bad = await linkedDocuments(
      partial.conn,
      OUTGOING,
      payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(bad?.basisDocuments[0]?.vat).toBeUndefined();
    expect(bad?.basisDocuments[0]?.vatComplete).toBe(false);
  });

  it("ошибка чтения коллекции — incomplete, удалённый источник — unverified", async () => {
    const f = setup({ [SUPPLIER]: [invoice(210)] });
    f.failGetOn(() => new ODataError({ kind: "server", status: 500, message: "1С недоступна" }));
    const res = await linkedDocuments(
      f.conn,
      OUTGOING,
      payment({ ДокументОснование: id(210), ДокументОснование_Type: `StandardODATA.${SUPPLIER}` }),
    );
    expect(res?.basisCheck.status).toBe("incomplete");
    expect(f.posts).toHaveLength(0);

    const gone = setup({ [SUPPLIER]: [invoice(210)] });
    const deleted = await linkedDocuments(
      gone.conn,
      OUTGOING,
      payment({
        DeletionMark: true,
        ДокументОснование: id(210),
        ДокументОснование_Type: `StandardODATA.${SUPPLIER}`,
      }),
    );
    expect(deleted?.basisCheck.status).toBe("unverified");
    expect(gone.gets).toHaveLength(0);
  });

  it("разная конфигурация входящего направления: свой тип таблицы и навигации", async () => {
    const table = `${INCOMING}_${BREAKDOWN}`;
    const f = fake1C({
      store: { ...baseStore(), [CUSTOMER]: [invoice(310)] },
      entities: {
        [table]: {
          properties: [],
          navigations: [{ name: "СчетНаОплату", toType: CUSTOMER, collection: false }],
        },
      } as never,
    });
    const res = await linkedDocuments(
      f.conn,
      INCOMING,
      payment({ [BREAKDOWN]: [{ СчетНаОплату_Key: id(310) }] }),
    );
    expect(res?.basisCheck.status).toBe("found");
    expect(res?.basisDocuments[0]).toMatchObject({ id: id(310), entitySet: CUSTOMER });
    expect(f.gets).toHaveLength(1);
    noSingleGets(f.gets);
    expect(BREAKDOWN_TABLE).toBe(`${OUTGOING}_${BREAKDOWN}`);
  });
});
