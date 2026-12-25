import { describe, expect, it, vi } from "vitest";
import { postingGaps } from "../src/core/prepare/complete-from-history.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch } from "../src/rest/router.js";
import { baseStore, fake1C, id, KZT, ORG } from "./support/fake-1c.js";

/**
 * Дозаполнение черновиков по проведённым документам. 24.12.2026 бухгалтер попросил поступления по списку людей: в карточку
 * ушли документы без договора, счёта и статьи затрат, хотя в прошлом месяце 1С провела такие же каждому.
 */

type Row = Record<string, unknown>;

const DOC = "Document_ПоступлениеТоваровУслуг";
const LINES = `${DOC}_Услуги`;
const CONTRACTS = "Catalog_ДоговорыКонтрагентов";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const PATH = "/v1/documents/purchases/complete";
const party = (n: number): string => id(7_000 + n);
const contract = (n: number): string => id(8_000 + n);
const [ITEM, COST, TAX_COST, ARTICLE, DEPARTMENT, NO_VAT, SETTLE] = [61, 62, 63, 64, 65, 66, 67].map(id);

const props = (row: Row, tables: Record<string, string> = {}) => ({
  properties: [
    ...Object.entries(row).map(([name, value]) => ({
      name,
      type: /Date$|^Дата/.test(name)
        ? "Edm.DateTime"
        : name.endsWith("_Key")
          ? "Edm.Guid"
          : typeof value === "boolean"
            ? "Edm.Boolean"
            : typeof value === "number"
              ? "Edm.Double"
              : "Edm.String",
    })),
    ...Object.entries(tables).map(([name, set]) => ({
      name,
      type: `Collection(StandardODATA.${set}_RowType)`,
    })),
  ],
  navigations: Object.keys(row)
    .filter((name) => /^Счет.+_Key$/.test(name))
    .map((name) => ({ name: name.slice(0, -4), toType: "ChartOfAccounts_Типовой" })),
});

const receipt = (n: number, who: number, date: string, more: Row = {}): Row => ({
  Ref_Key: id(n),
  Number: String(n),
  Date: `${date}T12:00:00`,
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: party(who),
  ДоговорКонтрагента_Key: contract(who),
  ВалютаДокумента_Key: KZT,
  ВидОперации: "Услуги",
  СчетУчетаРасчетовСКонтрагентом_Key: SETTLE,
  УчитыватьНДС: false,
  СуммаДокумента: 100 + n,
  Комментарий: "ГПХ",
  ...more,
});

const line = (n: number, more: Row = {}): Row => ({
  Ref_Key: id(n),
  LineNumber: "1",
  Номенклатура_Key: ITEM,
  Содержание: `Работа ${n}`,
  Количество: 1,
  Цена: 100 + n,
  Сумма: 100 + n,
  СтавкаНДС_Key: NO_VAT,
  СуммаНДС: 0,
  СчетЗатратБУ_Key: COST,
  СубконтоЗатратБУ1: ARTICLE,
  СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
  СубконтоЗатратБУ2: DEPARTMENT,
  СубконтоЗатратБУ2_Type: "StandardODATA.Catalog_ПодразделенияОрганизаций",
  СубконтоЗатратБУ3: "",
  СубконтоЗатратБУ3_Type: "StandardODATA.Undefined",
  СчетУчетаНДС_Key: EMPTY,
  СчетЗатратНУ_Key: TAX_COST,
  СубконтоЗатратНУ1: "",
  СубконтоЗатратНУ1_Type: "StandardODATA.Undefined",
  СубконтоЗатратНУ2: "",
  СубконтоЗатратНУ2_Type: "StandardODATA.Undefined",
  "СчетЗатратБУ@navigationLinkUrl": "Document_ПоступлениеТоваровУслуг_Услуги(1)/СчетЗатратБУ",
  ...more,
});

const card = (n: number, more: Row = {}): Row => ({
  Ref_Key: contract(n),
  Description: "Без договора",
  DeletionMark: false,
  IsFolder: false,
  Owner_Key: party(n),
  Организация_Key: ORG,
  ВидДоговора: "СПоставщиком",
  ...more,
});

function setup(
  docs: Row[],
  lines: Row[],
  contracts: Row[],
  more: Record<string, Row[]> = {},
  columns: Row = {},
) {
  const f = fake1C({
    store: {
      ...baseStore(),
      [DOC]: [...docs].sort((a, b) => String(b.Date).localeCompare(String(a.Date))),
      [LINES]: lines,
      [CONTRACTS]: contracts,
      Catalog_Контрагенты: [...new Set(contracts.map((c) => String(c.Owner_Key)))].map((ref) => ({
        Ref_Key: ref,
        Description: "Исполнитель",
        НаименованиеПолное: "Исполнитель",
        ИдентификационныйКодЛичности: "",
        ОсновнойДоговорКонтрагента_Key: EMPTY,
        DeletionMark: false,
        IsFolder: false,
      })),
      Catalog_СтатьиЗатрат: [{ Ref_Key: ARTICLE, Description: "Услуги ГПХ", DeletionMark: false }],
      Catalog_ПодразделенияОрганизаций: [
        { Ref_Key: DEPARTMENT, Description: "Основное", DeletionMark: false, Owner_Key: ORG },
      ],
      ...more,
    },
    entities: {
      [DOC]: props(receipt(1, 1, "2026-01-01"), { Услуги: LINES }),
      [LINES]: props({ ...line(1), ...columns }),
      [CONTRACTS]: props(card(1)),
    } as never,
  });
  const reads = vi.spyOn(f.conn.client, "getCollection");
  const complete = async (items: unknown) => {
    reads.mockClear();
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "POST", path: PATH, body: { items } },
    );
    return { status: res.status, body: res.body as Row, data: (res.body as { data: Row[] }).data };
  };
  return { ...f, reads, complete };
}

const draft = (who: number, row: Row = {}, more: Row = {}) => ({
  counterparty: party(who),
  date: "2026-11-30",
  attributes: { ВидОперации: "Услуги", ...more },
  tables: { Услуги: [{ Содержание: "Услуги за ноябрь", Количество: 1, Цена: 500, Сумма: 500, ...row }] },
});

const people = (n: number) => {
  const who = Array.from({ length: n }, (_, i) => i + 1);
  return setup(
    who.map((i) => receipt(i, i, "2026-10-31")),
    who.map((i) => line(i)),
    who.map((i) => card(i)),
  );
};

describe("complete: реквизиты черновика по проведённым документам", () => {
  it("заполняет договор, счета, номенклатуру и аналитику; своё содержание и сумму не трогает", async () => {
    const f = people(1);
    const { status, data } = await f.complete([{ key: "a", draft: draft(1) }]);
    expect(status).toBe(200);
    expect(data[0]).toMatchObject({
      key: "a",
      sample: { id: id(1), number: "1", date: "2026-10-31" },
      missing: [],
      fields: {
        ДоговорКонтрагента_Key: contract(1),
        ВалютаДокумента_Key: KZT,
        СчетУчетаРасчетовСКонтрагентом_Key: SETTLE,
        УчитыватьНДС: false,
      },
    });
    const [row] = (data[0]!.tables as { Услуги: Row[] }).Услуги;
    expect(row).toEqual({
      Номенклатура_Key: ITEM,
      СтавкаНДС_Key: NO_VAT,
      СуммаНДС: 0,
      СчетЗатратБУ_Key: COST,
      СубконтоЗатратБУ1: ARTICLE,
      СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
      СубконтоЗатратБУ2: DEPARTMENT,
      СубконтоЗатратБУ2_Type: "StandardODATA.Catalog_ПодразделенияОрганизаций",
      СчетЗатратНУ_Key: TAX_COST,
    });
    expect((data[0]!.fields as Row).Комментарий).toBeUndefined();
  });

  it("контрагент назван названием или ссылкой без _Key — история его, найденная ссылка в ответе", async () => {
    const f = people(1);
    const named = (who: string) => {
      const { counterparty: _ref, ...rest } = draft(1, {}, { Контрагент: who });
      return rest;
    };
    const { data } = await f.complete([
      { key: "имя", draft: named("Исполнитель") },
      { key: "ссылка", draft: named(party(1)) },
      { key: "никто", draft: named("Нет такого") },
    ]);
    for (const n of [0, 1])
      expect(data[n]).toMatchObject({ party: party(1), fields: { ДоговорКонтрагента_Key: contract(1) } });
    expect(data[2]).toMatchObject({ error: { detail: expect.any(String) } });
    expect(data[2]).not.toHaveProperty("party");
  });

  it("услуга названа другая — номенклатура своя, счёт и аналитика поставщика", async () => {
    const f = people(1);
    const other = id(777);
    const { data } = await f.complete([{ key: "a", draft: draft(1, { Номенклатура_Key: other }) }]);
    const [row] = (data[0]!.tables as { Услуги: Row[] }).Услуги;
    expect(row).toMatchObject({ СчетЗатратБУ_Key: COST, СубконтоЗатратБУ1: ARTICLE });
    expect(row).not.toHaveProperty("Номенклатура_Key");
    expect(row).not.toHaveProperty("Содержание");
    expect(data[0]!.missing).toEqual([]);
  });

  it("у поставщика разные затраты — для другой услуги счёт выбирает человек", async () => {
    const f = setup(
      [receipt(1, 1, "2026-10-31")],
      [line(1), line(1, { LineNumber: "2", Номенклатура_Key: id(778), СчетЗатратБУ_Key: SETTLE })],
      [card(1)],
    );
    const { data } = await f.complete([{ key: "a", draft: draft(1, { Номенклатура_Key: id(777) }) }]);
    expect(data[0]!.missing).toEqual(["Услуги[1].СчетЗатратБУ_Key"]);
  });

  it("сотня черновиков — столько же запросов документов и строк, сколько один", async () => {
    const one = people(1);
    await one.complete([{ key: "1", draft: draft(1) }]);
    const many = people(100);
    const { data } = await many.complete(
      Array.from({ length: 100 }, (_, i) => ({ key: String(i + 1), draft: draft(i + 1) })),
    );
    expect(data.every((d, i) => (d.fields as Row).ДоговорКонтрагента_Key === contract(i + 1))).toBe(true);
    // Длинные отборы делятся на части по длине адреса, но не по одному на документ.
    expect(many.reads.mock.calls.length).toBeLessThan(one.reads.mock.calls.length + 20);
  });

  it("новый человек в списке: учёт как у остальных, договор — единственный его", async () => {
    const f = setup(
      [receipt(1, 1, "2026-10-31"), receipt(2, 2, "2026-10-31")],
      [line(1), line(2)],
      [card(1), card(2), card(3)],
    );
    const { data } = await f.complete([1, 2, 3, 4].map((n) => ({ key: String(n), draft: draft(n) })));
    const newcomer = data[2]!;
    expect(newcomer).toMatchObject({
      likeOthers: true,
      missing: [],
      fields: { ДоговорКонтрагента_Key: contract(3) },
    });
    expect(newcomer.sample).toBeUndefined();
    expect((newcomer.tables as { Услуги: Row[] }).Услуги[0]).toMatchObject({ СчетЗатратБУ_Key: COST });
    // Содержание работы у каждого своё.
    expect((newcomer.tables as { Услуги: Row[] }).Услуги[0]).not.toHaveProperty("Содержание");
    expect(data[3]).toMatchObject({ likeOthers: true, missing: ["ДоговорКонтрагента_Key"] });
  });

  it("контрагент перешёл на другой договор — берётся последний, прежний назван", async () => {
    const old = { ДоговорКонтрагента_Key: contract(9) };
    const f = setup(
      [receipt(1, 1, "2026-10-31"), receipt(2, 1, "2026-09-30", old), receipt(3, 1, "2026-08-31", old)],
      [line(1), line(2), line(3)],
      [card(1), card(9, { Owner_Key: party(1), Description: "Договор № 25/01" })],
    );
    const { data } = await f.complete([{ key: "1", draft: draft(1) }]);
    expect(data[0]).toMatchObject({
      missing: [],
      contract: { id: contract(1), name: "Без договора" },
      previousContract: { id: contract(9), name: "Договор № 25/01" },
      sample: { id: id(1) },
    });
  });

  it("договоры чередуются — выбирает человек, названный им договор ведёт к своему образцу", async () => {
    const f = setup(
      [
        receipt(1, 1, "2026-10-31"),
        receipt(2, 1, "2026-09-30", { ДоговорКонтрагента_Key: contract(9) }),
        receipt(3, 1, "2026-08-31"),
      ],
      [line(1), line(2), line(3)],
      [card(1), card(9, { Owner_Key: party(1) })],
    );
    const { data } = await f.complete([{ key: "1", draft: draft(1) }]);
    expect(data[0]!.missing).toEqual(["ДоговорКонтрагента_Key"]);
    expect(data[0]!.notes).toEqual(["В прошлых документах договоры чередуются: выберите договор."]);
    const named = await f.complete([
      { key: "1", draft: draft(1, {}, { ДоговорКонтрагента_Key: contract(9) }) },
    ]);
    expect(named.data[0]).toMatchObject({ missing: [], sample: { id: id(2) } });
  });

  it("ещё не созданному контрагенту и контрагенту без договоров предлагается договор как у остальных", async () => {
    const f = people(3);
    const { counterparty: _none, ...unborn } = draft(1);
    const { data } = await f.complete([
      ...[1, 2, 3, 4].map((n) => ({ key: String(n), draft: draft(n) })),
      { key: "new", draft: unborn },
    ]);
    for (const row of [data[3]!, data[4]!])
      expect(row).toMatchObject({
        likeOthers: true,
        newContract: { name: "Без договора", kind: "СПоставщиком" },
        missing: ["ДоговорКонтрагента_Key"],
      });
    expect(data[0]).not.toHaveProperty("newContract");
  });

  it("именные договоры на нового контрагента не переносятся", async () => {
    const f = setup(
      [receipt(1, 1, "2026-10-31"), receipt(2, 2, "2026-10-31")],
      [line(1), line(2)],
      [card(1, { Description: "Договор № 1" }), card(2, { Description: "Договор № 2" })],
    );
    const { data } = await f.complete([1, 2, 3].map((n) => ({ key: String(n), draft: draft(n) })));
    expect(data[2]).not.toHaveProperty("newContract");
  });

  it("названное человеком не затирается, чужая аналитика к другому счёту не подставляется", async () => {
    const f = people(1);
    const { data } = await f.complete([
      { key: "1", draft: draft(1, { СчетЗатратБУ_Key: id(99) }, { УчитыватьНДС: true }) },
    ]);
    const [row] = (data[0]!.tables as { Услуги: Row[] }).Услуги;
    expect(row).not.toHaveProperty("СчетЗатратБУ_Key");
    expect(row).not.toHaveProperty("СубконтоЗатратБУ1");
    // Налоговый счёт прошлого документа — пара к его счёту, а не к названному.
    expect(row).not.toHaveProperty("СчетЗатратНУ_Key");
    expect(data[0]!.fields).not.toHaveProperty("УчитыватьНДС");
  });

  it("ставка НДС по прошлогоднему документу и сумма налога не переносятся", async () => {
    const f = setup([receipt(1, 1, "2025-12-31")], [line(1)], [card(1)]);
    const { data } = await f.complete([{ key: "1", draft: draft(1) }]);
    const [row] = (data[0]!.tables as { Услуги: Row[] }).Услуги;
    expect(row).toMatchObject({ СчетЗатратБУ_Key: COST });
    expect(row).not.toHaveProperty("СтавкаНДС_Key");
    expect(data[0]!.fields).not.toHaveProperty("УчитыватьНДС");
  });

  it("помеченный договор не ставится, непроведённый документ образцом не служит", async () => {
    const f = setup(
      [receipt(1, 1, "2026-10-31"), receipt(2, 2, "2026-10-31", { Posted: false })],
      [line(1), line(2)],
      [card(1, { DeletionMark: true }), card(2)],
    );
    const { data } = await f.complete([1, 2].map((n) => ({ key: String(n), draft: draft(n) })));
    expect(data[0]!.missing).toEqual(["ДоговорКонтрагента_Key"]);
    expect(data[1]!.sample).toBeUndefined();
    expect(data[1]!.missing).toEqual([
      "СчетУчетаРасчетовСКонтрагентом_Key",
      "Услуги[1].Номенклатура_Key",
      "Услуги[1].СчетЗатратБУ_Key",
    ]);
  });

  it("ошибка одного черновика не останавливает остальные; пустой список и чужой метод — отказ", async () => {
    const f = people(1);
    const { data } = await f.complete([
      { key: "1", draft: draft(1) },
      { key: "2", draft: { ...draft(1), нетТакого: 1 } },
    ]);
    expect(data[0]!.missing).toEqual([]);
    expect(data[1]).toMatchObject({ key: "2", error: { code: "unknown_field" } });
    expect((await f.complete([])).status).toBe(422);
    const get = await dispatch({ conn: f.conn, channel: "http" }, { method: "GET", path: PATH, query: {} });
    expect(get.status).toBe(405);
  });
});

describe("общий образец на весь список", () => {
  // 24.12.2026: ко всем 111 поступлениям приложен один образец и пустая ссылка договора.
  const OTHER_COST = id(68);
  const shared = (more: Row = {}) => {
    const f = setup(
      [
        receipt(1, 1, "2026-10-31"),
        receipt(2, 2, "2026-10-31"),
        receipt(9, 9, "2026-10-31", { ...more, Услуги: [line(9, { СчетЗатратБУ_Key: OTHER_COST })] }),
      ],
      [line(1), line(2), line(9, { СчетЗатратБУ_Key: OTHER_COST })],
      [card(1), card(2), card(9)],
    );
    const one = (who: number) => ({
      key: String(who),
      draft: { ...draft(who, {}, { ДоговорКонтрагента_Key: EMPTY }), sampleRef: id(9) },
    });
    return { f, items: [one(1), one(2), one(3)] };
  };

  it("счета — из образца, договор — свой, образец читается один раз", async () => {
    const { f, items } = shared();
    const single = vi.spyOn(f.conn.client, "getEntity");
    const { data } = await f.complete(items);
    expect(single.mock.calls.filter(([path]) => String(path).startsWith(DOC))).toHaveLength(1);
    expect(data.map((x) => (x.fields as Row).ДоговорКонтрагента_Key)).toEqual([
      contract(1),
      contract(2),
      undefined,
    ]);
    for (const x of data) {
      expect((x.tables as Record<string, Row[]>).Услуги![0]).toMatchObject({
        СчетЗатратБУ_Key: OTHER_COST,
        СубконтоЗатратБУ1: ARTICLE,
      });
      expect(x.namedSample).toMatchObject({ id: id(9), number: "9" });
    }
    // Новый человек: счета уже есть из образца, не хватает только договора — предлагается принятый в базе.
    expect(data[2]).toMatchObject({
      missing: ["ДоговорКонтрагента_Key"],
      newContract: { name: "Без договора", kind: "СПоставщиком" },
    });
    expect(data[2]).not.toHaveProperty("likeOthers");
  });

  it.each([
    ["чужой организации", { Организация_Key: id(999) }],
    ["помеченный на удаление", { DeletionMark: true }],
    ["другой операции", { ВидОперации: "Товары" }],
  ])("образец %s не переносится: работает своя история", async (_, more) => {
    const { f, items } = shared(more);
    const { data } = await f.complete(items.slice(0, 2));
    expect(data[0]).not.toHaveProperty("namedSample");
    expect((data[0]!.tables as Record<string, Row[]>).Услуги![0]).toMatchObject({ СчетЗатратБУ_Key: COST });
  });
});

describe("создание документа с sampleRef", () => {
  const create = (f: ReturnType<typeof setup>, body: Row) =>
    dispatch({ conn: f.conn, channel: "http" }, { method: "POST", path: "/v1/documents/purchases", body });

  it("REST берёт пустые счета и субконто из образца, как write.document.create_document", async () => {
    // Живая 1С отдаёт документ вместе со строками.
    const f = setup(
      [receipt(1, 1, "2026-10-31"), receipt(2, 2, "2026-10-31", { Услуги: [line(2)] })],
      [line(1), line(2)],
      [card(1), card(2)],
    );
    const res = await create(f, {
      ...draft(1, { Номенклатура_Key: ITEM }, { ВалютаДокумента_Key: KZT }),
      sampleRef: id(2),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const body = JSON.stringify(res.body);
    expect(body).toContain(COST);
    expect(body).toContain("Из образца № 2");
    // Контрагент и договор образца в документ не переходят.
    expect(body).not.toContain(contract(2));
  });

  it("неверный образец — 422, а не молча пропущенный параметр", async () => {
    const f = people(1);
    const bad = await create(f, { ...draft(1), sampleRef: "№ 5" });
    expect(bad).toMatchObject({ status: 422, body: { field: "sampleRef" } });
  });
});

describe("подготовка поступления: договор из прошлого документа", () => {
  const prepare = async (f: ReturnType<typeof setup>, more: Row = {}) => {
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      {
        method: "POST",
        path: "/v1/prepare",
        body: {
          target: "purchases",
          draft: { counterparty: party(1), date: "2026-11-30", ВидОперации: "Услуги", ...more },
        },
      },
    );
    const fields = (res.body as { fields: Row[] }).fields;
    return (name: string) => fields.find((x) => x.field === name);
  };
  const other = { ВидДоговора: "Прочее" };

  it("истории нет — договор вида «Прочее» сам не выбирается", async () => {
    const field = await prepare(setup([], [], [card(1, other)]));
    expect(field("contract")!.status).not.toBe("found");
  });

  it("несколько договоров — берётся из последнего проведённого, валюта оттуда же", async () => {
    const f = setup(
      [receipt(1, 1, "2026-10-31"), receipt(2, 1, "2026-09-30", { ДоговорКонтрагента_Key: contract(9) })],
      [line(1), line(2)],
      [card(1, other), card(9, { ...other, Owner_Key: party(1), Description: "Договор № 25" })],
    );
    const field = await prepare(f);
    expect(field("contract")).toMatchObject({ status: "found", guid: contract(1) });
    expect(field("contract")!.note).toBe("Как в проведённом № 1 от 31.10.2026. До этого был «Договор № 25».");
    expect(field("currency")).toMatchObject({ status: "found", guid: KZT });
  });
});

describe("такой же документ уже есть в 1С", () => {
  // 24.12.2026: из 118 поступлений списка семь были внесены раньше, план предлагал создать их снова.
  const NOV = "2026-11-30";
  const twin = (n: number, who: number, more: Row = {}) =>
    receipt(n, who, NOV, { СуммаДокумента: 500, ...more });

  it("называет проведённый документ и черновик этого дня на ту же сумму", async () => {
    const f = setup(
      [receipt(1, 1, "2026-10-31"), twin(11, 1), twin(12, 2, { Posted: false })],
      [line(1), line(11)],
      [card(1), card(2), card(3)],
    );
    const { data } = await f.complete([1, 2, 3].map((n) => ({ key: String(n), draft: draft(n) })));
    expect(data[0]!.existing).toEqual([{ id: id(11), number: "11", date: NOV, amount: 500, posted: true }]);
    expect(data[1]!.existing).toEqual([{ id: id(12), number: "12", date: NOV, amount: 500, posted: false }]);
    expect(data[2]).not.toHaveProperty("existing");
  });

  it.each([
    ["другая сумма", twin(11, 1, { СуммаДокумента: 501 }), {}],
    ["другой день", receipt(11, 1, "2026-11-29", { СуммаДокумента: 500 }), {}],
    ["помечен на удаление", twin(11, 1, { DeletionMark: true }), {}],
    ["другая операция", twin(11, 1, { ВидОперации: "Товары" }), {}],
    ["другой названный договор", twin(11, 1), { ДоговорКонтрагента_Key: contract(9) }],
  ])("%s — не повтор", async (_, doc, more) => {
    const f = setup([doc], [line(11)], [card(1), card(9, { Owner_Key: party(1) })]);
    const { data } = await f.complete([{ key: "1", draft: draft(1, {}, more) }]);
    expect(data[0]).not.toHaveProperty("existing");
  });

  it("сумма с налогом сверху тоже сравнивается", async () => {
    const f = setup([twin(11, 1, { СуммаДокумента: 560 })], [line(11)], [card(1)]);
    const { data } = await f.complete([{ key: "1", draft: draft(1, { СуммаНДС: 60 }) }]);
    expect(data[0]!.existing).toHaveLength(1);
  });

  it("на сотню черновиков запросов не больше, чем частей по длине адреса", async () => {
    const f = people(100);
    await f.complete(Array.from({ length: 100 }, (_, i) => ({ key: String(i + 1), draft: draft(i + 1) })));
    expect(f.reads.mock.calls.length).toBeLessThan(45);
  });
});

describe("проведение документа с пустыми реквизитами", () => {
  const NAMES = "договор, счёт расчётов с контрагентом, счёт затрат (Услуги, строка 1)";
  const bare = { ДоговорКонтрагента_Key: EMPTY, СчетУчетаРасчетовСКонтрагентом_Key: EMPTY, Posted: false };
  const world = (doc: Row, row: Row) => {
    const f = setup([receipt(11, 1, "2026-11-30", { ...doc, Услуги: [line(11, row)] })], [], [card(1)]);
    const ctx = {
      conn: f.conn,
      channel: "http" as const,
      operations: new MemoryOperationStore(),
      confirm: { configured: true, authorized: true },
    };
    return { f, call: (path: string) => dispatch(ctx, { method: "POST", path }) };
  };
  const POST = `/v1/documents/purchases/${id(11)}/actions/post`;

  it("называет пустые реквизиты до кнопки, в 1С ничего не уходит", async () => {
    const { f, call } = world(bare, { СчетЗатратБУ_Key: EMPTY });
    const res = await call(POST);
    expect(res).toMatchObject({ status: 409, body: { code: "missing_posting_fields" } });
    expect(JSON.stringify(res.body)).toContain(NAMES);
    expect(f.actions).toHaveLength(0);
  });

  it("реквизит стёрли после предпросмотра — подтверждение не проводит", async () => {
    const { f, call } = world({ Posted: false }, {});
    const preview = await call(POST);
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    f.store[DOC]![0]!.ДоговорКонтрагента_Key = EMPTY;
    const { operationId } = preview.body as { operationId: string };
    const res = await call(`/v1/operations/${operationId}/confirm`);
    expect(res).toMatchObject({ status: 409, body: { code: "missing_posting_fields" } });
    expect(f.actions).toHaveLength(0);
  });

  it("строка без суммы и комиссия счёта не требуют", () => {
    const empty = { ДоговорКонтрагента_Key: contract(1), СчетУчетаРасчетовСКонтрагентом_Key: EMPTY };
    const row = { Сумма: 0, СчетЗатратБУ_Key: EMPTY };
    expect(
      postingGaps(DOC, { ...empty, ВидОперации: "ПоступлениеНаКомиссию", Услуги: [row] }),
    ).toBeUndefined();
    expect(postingGaps(DOC, { ...empty, ВидОперации: "Услуги", Услуги: [row] })!.fields).toEqual([
      "СчетУчетаРасчетовСКонтрагентом_Key",
    ]);
    expect(postingGaps("Document_СчетНаОплатуПокупателю", empty)).toBeUndefined();
  });
});

describe("статья затрат и подразделение, названные по смыслу", () => {
  // 24.12.2026: «Нужно указывать договор, счет затрат, статьи затрат и подразделение» — план уходил отдельным
  // инструментом: без прошлых документов, без описания услуги и без отсева уже внесённого.
  const [K_ART, K_DEP, K_PARTY, RENT, SALES, WITH_PARTY, NO_ARTICLE] = [71, 72, 73, 74, 75, 76, 77].map(id);
  const dims = (...kinds: string[]) =>
    kinds.map((k, i) => ({ LineNumber: String(i + 1), ExtDimensionType_Key: k }));
  const named = (Ref_Key: string, Description: string, more: Row = {}) => ({
    Ref_Key,
    Description,
    DeletionMark: false,
    ...more,
  });
  const accounting = {
    ChartOfCharacteristicTypes_ВидыСубконтоТиповые: [
      named(K_ART, "Статьи затрат", { ValueType: { Types: ["CatalogRef.СтатьиЗатрат"] } }),
      named(K_DEP, "Подразделения", { ValueType: { Types: ["CatalogRef.ПодразделенияОрганизаций"] } }),
      named(K_PARTY, "Контрагенты", { ValueType: { Types: ["CatalogRef.Контрагенты"] } }),
    ],
    ChartOfAccounts_Типовой: [
      { Ref_Key: COST, Code: "7210", ExtDimensionTypes: dims(K_ART, K_DEP) },
      { Ref_Key: TAX_COST, Code: "7210Н", ExtDimensionTypes: dims(K_ART) },
      { Ref_Key: WITH_PARTY, Code: "7310", ExtDimensionTypes: dims(K_ART, K_PARTY) },
      { Ref_Key: NO_ARTICLE, Code: "7110", ExtDimensionTypes: dims(K_DEP) },
    ],
    Catalog_СтатьиЗатрат: [named(ARTICLE, "Услуги ГПХ"), named(RENT, "Аренда", { Code: "00007" })],
    Catalog_ПодразделенияОрганизаций: [
      named(DEPARTMENT, "Основное", { Owner_Key: ORG }),
      named(SALES, "Отдел продаж", { Owner_Key: ORG }),
    ],
  };
  const people = (n: number, more: (i: number) => Row = () => ({})) => {
    const who = Array.from({ length: n }, (_, i) => i + 1);
    return setup(
      who.map((i) => receipt(i, i, "2026-10-31")),
      who.map((i) => line(i, more(i))),
      who.map((i) => card(i)),
      accounting,
    );
  };
  const row = (data: Row[], n = 0) => (data[n]!.tables as { Услуги: Row[] }).Услуги[0]!;

  it("счёт — из прошлого документа, названное — на место по этому счёту; что поставлено, сказано", async () => {
    const f = people(1);
    const { data } = await f.complete([
      { key: "1", draft: draft(1, { СтатьяЗатрат: "Аренда", Подразделение: "Отдел продаж" }) },
    ]);
    expect(data[0]).toMatchObject({ missing: [], placed: { Услуги: [["СтатьяЗатрат", "Подразделение"]] } });
    expect(row(data)).toMatchObject({
      СчетЗатратБУ_Key: COST,
      СубконтоЗатратБУ1: RENT,
      СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
      СубконтоЗатратБУ2: SALES,
      СубконтоЗатратБУ2_Type: "StandardODATA.Catalog_ПодразделенияОрганизаций",
      СубконтоЗатратНУ1: RENT,
    });
    // Налоговый счёт устроен иначе: подразделения в нём нет, это не потеря.
    expect(data[0]).not.toHaveProperty("skipped");
  });

  it("английские имена, код статьи и счёт, названный человеком; прошлых документов нет", async () => {
    const f = people(0);
    const { data } = await f.complete([
      {
        key: "1",
        draft: draft(5, { СчетЗатратБУ_Key: COST, costArticle: "00007", department: { ref: SALES } }),
      },
    ]);
    expect(data[0]!.placed).toEqual({ Услуги: [["costArticle", "department"]] });
    expect(row(data)).toMatchObject({ СубконтоЗатратБУ1: RENT, СубконтоЗатратБУ2: SALES });
  });

  it("счёта нет — поля остаются в черновике, счёт назван; неверная статья — ошибка только этого черновика", async () => {
    const f = people(1);
    const { data } = await f.complete([
      { key: "new", draft: draft(5, { СтатьяЗатрат: "Аренда" }) },
      { key: "bad", draft: draft(1, { СтатьяЗатрат: "Космос" }) },
      { key: "account", draft: draft(1, { СтатьяЗатрат: "Аренда", СчетЗатратБУ_Key: NO_ARTICLE }) },
      { key: "ok", draft: draft(1) },
    ]);
    expect(data[0]!.missing).toContain("Услуги[1].СчетЗатратБУ_Key");
    expect(data[0]).not.toHaveProperty("placed");
    expect(data[1]!.error).toMatchObject({
      code: "invalid_input",
      detail: expect.stringContaining("«Космос»"),
    });
    expect(data[2]!.error).toMatchObject({ detail: expect.stringContaining("7110") });
    expect(data[3]!.missing).toEqual([]);
  });

  it("у счёта затрат нет такой аналитики — сказано, что не записано", async () => {
    const f = people(1, () => ({ СчетЗатратБУ_Key: WITH_PARTY, СубконтоЗатратБУ2: EMPTY }));
    const { data } = await f.complete([
      { key: "1", draft: draft(1, { СтатьяЗатрат: "Аренда", Подразделение: "Отдел продаж" }) },
    ]);
    expect(row(data)).toMatchObject({ СубконтоЗатратБУ1: RENT, СубконтоЗатратБУ2: party(1) });
    expect(data[0]!.skipped).toEqual([{ table: "Услуги", line: 1, what: "подразделение", account: "7310" }]);
  });

  it("сотня строк — справочники и счета читаются один раз", async () => {
    const f = people(100);
    const single = vi.spyOn(f.conn.client, "getEntity");
    const items = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        key: String(i),
        draft: draft(i + 1, { СтатьяЗатрат: "Аренда", Подразделение: "Отдел продаж" }),
      }));
    await f.complete(items(1));
    const [entities, collections] = [single.mock.calls.length, f.reads.mock.calls.length];
    single.mockClear();
    const { data } = await f.complete(items(100));
    expect(data.every((_, i) => row(data, i).СубконтоЗатратБУ1 === RENT)).toBe(true);
    expect(single.mock.calls.length).toBeLessThanOrEqual(entities);
    expect(f.reads.mock.calls.length).toBeLessThan(collections + 20);
  });

  it("истории нет ни у кого — как такие строки вела организация, готовыми вариантами с образцом", async () => {
    // 24.12.2026: без этого агент 80 с читал справочники, чтобы задать бухгалтеру один вопрос.
    const other = { СубконтоЗатратБУ1: RENT, СубконтоЗатратБУ2: SALES };
    const f = setup(
      [
        receipt(1, 1, "2026-08-31"),
        receipt(2, 2, "2026-10-31"),
        receipt(3, 3, "2026-11-10", { Услуги: [line(3, other)] }),
        receipt(4, 4, "2026-11-20"),
        receipt(5, 5, "2026-11-25", { ВидОперации: "Оборудование" }),
      ],
      // № 4 учтён двумя способами: образцом он быть не может.
      [
        line(1),
        line(2),
        line(3, other),
        line(4),
        { ...line(4, other), LineNumber: "2" },
        line(5, { СубконтоЗатратБУ2: SALES }),
      ],
      [card(1), card(2), card(3), card(4), card(5), card(9)],
      accounting,
    );
    const { data, body } = await f.complete([{ key: "9", draft: draft(9) }]);
    expect(data[0]!.missing).toContain("Услуги[1].СчетЗатратБУ_Key");
    expect(body.ways).toEqual([
      {
        table: "Услуги",
        names: { СчетЗатратБУ: "7210", СубконтоЗатратБУ1: "Услуги ГПХ", СубконтоЗатратБУ2: "Основное" },
        documents: 2,
        sample: { id: id(2), number: "2", date: "2026-10-31", amount: 102 },
      },
      {
        table: "Услуги",
        names: { СчетЗатратБУ: "7210", СубконтоЗатратБУ1: "Аренда", СубконтоЗатратБУ2: "Отдел продаж" },
        documents: 1,
        sample: { id: id(3), number: "3", date: "2026-11-10", amount: 103 },
      },
    ]);
    // Выбранный вариант передаётся одним sampleRef.
    const chosen = await f.complete([{ key: "9", draft: { ...draft(9), sampleRef: id(3) } }]);
    expect(row(chosen.data)).toMatchObject({ СчетЗатратБУ_Key: COST, ...other });
    expect(chosen.body).not.toHaveProperty("ways");
  });

  it("одно название в сотне черновиков ищется в справочнике один раз", async () => {
    // Стенд, 24.12.2026: 118 черновиков со статьёй «Услуги ГПХ» — сотни одинаковых запросов разом и 10 с вместо 2.
    const f = people(100);
    const cost = { СчетЗатратБУ_Key: COST, СубконтоЗатратБУ1: "Услуги ГПХ", СубконтоЗатратБУ2: "Основное" };
    const sent = vi.mocked(f.conn.client.request).mock.calls;
    const before = sent.length;
    const { data } = await f.complete(
      Array.from({ length: 100 }, (_, i) => ({ key: String(i + 1), draft: draft(i + 1, cost) })),
    );
    expect(data.every((d) => !d.error && d.sample)).toBe(true);
    const asked = sent
      .slice(before)
      .filter(([path]) => /^Catalog_(СтатьиЗатрат|Подразделения)/.test(decodeURIComponent(path)));
    expect(asked.length).toBeLessThanOrEqual(4);
  });

  it("счёта с таким guid в 1С нет — ошибка одного черновика, остальные дозаполнены", async () => {
    const f = people(2);
    const lost = { СчетЗатратБУ_Key: id(999), СубконтоЗатратБУ1: "Услуги ГПХ" };
    const { status, data } = await f.complete([
      { key: "1", draft: draft(1, lost) },
      { key: "2", draft: draft(2) },
    ]);
    expect(status).toBe(200);
    expect(data[0]).toMatchObject({ error: { code: "ref_not_found" } });
    expect(data[1]).toMatchObject({ missing: [], fields: { ДоговорКонтрагента_Key: contract(2) } });
  });

  it("контрагент в аналитике прошлого документа — контрагент нового; чужой документ не переносится", async () => {
    const slots = (i: number): Row => ({
      СчетЗатратБУ_Key: WITH_PARTY,
      СубконтоЗатратБУ2: id(7_000 + i),
      СубконтоЗатратБУ2_Type: "StandardODATA.Catalog_Контрагенты",
      СубконтоЗатратБУ3: id(9_999),
      СубконтоЗатратБУ3_Type: "StandardODATA.Document_ПоступлениеТоваровУслуг",
    });
    const f = people(2, slots);
    const { data } = await f.complete([
      { key: "1", draft: draft(1) },
      { key: "2", draft: draft(2, { СтатьяЗатрат: "Аренда" }) },
    ]);
    expect(row(data)).toMatchObject({
      СубконтоЗатратБУ2: id(7_001),
      СубконтоЗатратБУ2_Type: "StandardODATA.Catalog_Контрагенты",
    });
    expect(row(data)).not.toHaveProperty("СубконтоЗатратБУ3");
    expect(row(data, 1)).toMatchObject({ СубконтоЗатратБУ1: RENT, СубконтоЗатратБУ2: id(7_002) });
  });

  it("создание документа: то же самое, счёт — свой или из образца; без счёта — понятный отказ", async () => {
    const f = setup([receipt(1, 1, "2026-10-31", { Услуги: [line(1)] })], [line(1)], [card(1)], accounting);
    const create = (row: Row, more: Row = {}) =>
      dispatch(
        { conn: f.conn, channel: "http" },
        {
          method: "POST",
          path: "/v1/documents/purchases",
          body: {
            ...draft(
              1,
              { Номенклатура_Key: ITEM, СтатьяЗатрат: "Аренда", ...row },
              { ВалютаДокумента_Key: KZT },
            ),
            ...more,
          },
        },
      );
    for (const res of [
      await create({ СчетЗатратБУ_Key: COST, Подразделение: "Отдел продаж" }),
      await create({ department: "Отдел продаж" }, { sampleRef: id(1) }),
    ]) {
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const text = JSON.stringify(res.body);
      expect(text).toContain(RENT);
      expect(text).toContain(SALES);
      expect(text).not.toContain('"СтатьяЗатрат"');
    }
    const refused = await create({});
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toMatch(/счёт в строке не указан; укажите СчетЗатратБУ_Key/);
  });
});

describe("налоговый учёт строки — по бухгалтерскому", () => {
  // 25.12.2026: в трёх поступлениях сверка нашла расхождение — тип аналитики НУ ушёл без значения, а счёта НУ
  // в документе не было. Правило взято из 28 тыс. строк проведённых документов 55 баз.
  const [K_ART, K_DEP, K_ITEM, RENT, SALES, CHILD, OTHER, TAX_OTHER, LONE] = [
    81, 82, 83, 84, 85, 86, 87, 88, 89,
  ].map(id);
  // 1С отдаёт виды субконто и не по порядку: место — LineNumber.
  const dims = (...kinds: string[]) =>
    kinds.map((k, i) => ({ LineNumber: String(i + 1), ExtDimensionType_Key: k })).reverse();
  const named = (Ref_Key: string, Description: string) => ({ Ref_Key, Description, DeletionMark: false });
  const account = (Ref_Key: string, Code: string, kinds: string[], Parent_Key = EMPTY) => ({
    Ref_Key,
    Code,
    Description: Code,
    Parent_Key,
    ExtDimensionTypes: dims(...kinds),
  });
  const pair = (book: string, tax: string, more: Row = {}) => ({
    Period: "1980-01-01T00:00:00",
    Active: true,
    СчетБУ_Key: book,
    СчетНУ_Key: tax,
    СчетКоррБУ_Key: EMPTY,
    ...more,
  });
  const MAP = "InformationRegister_СоответствиеСчетовБУиНУ";
  const books = (pairs: Row[] = [pair(COST, TAX_COST), pair(OTHER, TAX_OTHER)]): Record<string, Row[]> => ({
    ChartOfCharacteristicTypes_ВидыСубконтоТиповые: [
      named(K_ART, "Статьи затрат"),
      named(K_DEP, "Подразделения"),
      named(K_ITEM, "Номенклатура"),
    ],
    ChartOfAccounts_Типовой: [
      account(COST, "7210", [K_ART, K_DEP]),
      account(CHILD, "7211", [K_ART, K_DEP], COST),
      account(OTHER, "7110", [K_DEP, K_ART]),
      account(LONE, "9999", [K_ART]),
      account(TAX_COST, "7200Н", [K_ART]),
      account(TAX_OTHER, "7100Н", [K_ART, K_ITEM]),
    ],
    Catalog_СтатьиЗатрат: [named(ARTICLE, "Услуги ГПХ"), named(RENT, "Аренда")],
    Catalog_ПодразделенияОрганизаций: [
      { ...named(DEPARTMENT, "Основное"), Owner_Key: ORG },
      { ...named(SALES, "Отдел продаж"), Owner_Key: ORG },
    ],
    Catalog_Номенклатура: [{ ...named(ITEM, "Услуги по договору"), Услуга: true, IsFolder: false }],
    [MAP]: pairs.length ? [{ Recorder: EMPTY, RecordSet: pairs }] : [],
  });
  const withTax = {
    СубконтоЗатратНУ1: ARTICLE,
    СубконтоЗатратНУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
  };
  const one = (pairs?: Row[], more: Row = {}) =>
    setup(
      [receipt(1, 1, "2026-10-31")],
      [line(1, { ...withTax, ...more })],
      [card(1), card(2)],
      books(pairs),
    );
  const row = (data: Row[], n = 0) => (data[n]!.tables as { Услуги: Row[] }).Услуги[0]!;
  const lone = (r: Row) =>
    Object.keys(r).filter((k) => k.endsWith("_Type") && !Object.hasOwn(r, k.replace(/_Type$/, "")));

  it("назван другой счёт — счёт НУ по соответствию, аналитика НУ из БУ, номенклатура — своя", async () => {
    const f = one();
    const { data } = await f.complete([
      {
        key: "1",
        draft: draft(1, { СчетЗатратБУ_Key: OTHER, СтатьяЗатрат: "Аренда", Номенклатура_Key: ITEM }),
      },
    ]);
    expect(row(data)).toMatchObject({
      СубконтоЗатратБУ2: RENT,
      СчетЗатратНУ_Key: TAX_OTHER,
      СубконтоЗатратНУ1: RENT,
      СубконтоЗатратНУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
      СубконтоЗатратНУ2: ITEM,
    });
    expect(row(data)).not.toHaveProperty("СубконтоЗатратБУ1");
    expect(data[0]!.missing).toEqual([]);
  });

  it("названа другая статья — в НУ она же, а не прошлая", async () => {
    const { data } = await one().complete([{ key: "1", draft: draft(1, { СубконтоЗатратБУ1: RENT }) }]);
    expect(row(data)).toMatchObject({
      СчетЗатратНУ_Key: TAX_COST,
      СубконтоЗатратБУ2: DEPARTMENT,
      СубконтоЗатратНУ1: RENT,
    });
    expect(lone(row(data))).toEqual([]);
  });

  it("счёта нет в соответствии — как у старшего, и это сказано; старшего нет — сказано и это", async () => {
    const { data } = await one().complete([
      { key: "1", draft: draft(1, { СчетЗатратБУ_Key: CHILD }) },
      { key: "2", draft: draft(1, { СчетЗатратБУ_Key: LONE }) },
    ]);
    expect(row(data)).toMatchObject({ СчетЗатратНУ_Key: TAX_COST });
    expect(data[0]!.notes).toEqual([
      "Услуги, строка 1: для счёта 7211 соответствия в 1С нет, счёт НУ взят как у старшего 7210.",
    ]);
    expect(row(data, 1)).not.toHaveProperty("СчетЗатратНУ_Key");
    expect(data[1]!.notes).toEqual([
      "Услуги, строка 1: для счёта 9999 соответствия в 1С нет, счёт НУ не заполнен.",
    ]);
  });

  it("проведённые документы организации важнее соответствия; спорное соответствие — не ответ", async () => {
    const own = one([pair(COST, TAX_OTHER)]);
    // У второго истории нет, счёт назван: политика видна по документу первого.
    const { data } = await own.complete([
      { key: "1", draft: draft(1) },
      { key: "2", draft: draft(2, { СчетЗатратБУ_Key: COST }) },
    ]);
    expect(row(data, 1)).toMatchObject({ СчетЗатратНУ_Key: TAX_COST });
    const doubt = one([pair(OTHER, TAX_OTHER), pair(OTHER, TAX_COST), pair(COST, TAX_COST)]);
    const { data: unsure } = await doubt.complete([
      { key: "1", draft: draft(1, { СчетЗатратБУ_Key: OTHER }) },
    ]);
    expect(row(unsure)).not.toHaveProperty("СчетЗатратНУ_Key");
  });

  it("сотня строк — соответствие и счета читаются один раз; без регистра документ дозаполняется как раньше", async () => {
    const f = one();
    const { data } = await f.complete(
      Array.from({ length: 100 }, (_, i) => ({
        key: String(i),
        draft: draft(1, { СчетЗатратБУ_Key: OTHER }),
      })),
    );
    expect(data.every((_, i) => row(data, i).СчетЗатратНУ_Key === TAX_OTHER)).toBe(true);
    expect(f.reads.mock.calls.filter(([set]) => String(set).startsWith(MAP)).length).toBe(1);
    const { data: bare } = await one([]).complete([
      { key: "1", draft: draft(1, { СчетЗатратБУ_Key: OTHER }) },
    ]);
    expect(row(bare)).not.toHaveProperty("СчетЗатратНУ_Key");
    expect(bare[0]).not.toHaveProperty("error");
  });

  it("новый человек, у остальных разные статьи: тип без значения не переносится, аналитика — только со счётом", async () => {
    const f = setup(
      [receipt(1, 1, "2026-10-31"), receipt(2, 2, "2026-10-31")],
      [line(1, withTax), line(2, { СубконтоЗатратБУ1: RENT, ...withTax, СубконтоЗатратНУ1: RENT })],
      [card(1), card(2), card(3)],
      books(),
    );
    const { data } = await f.complete([1, 2, 3].map((n) => ({ key: String(n), draft: draft(n) })));
    expect(data[2]).toMatchObject({ likeOthers: true });
    expect(row(data, 2)).toMatchObject({ СчетЗатратБУ_Key: COST, СчетЗатратНУ_Key: TAX_COST });
    expect(row(data, 2)).not.toHaveProperty("СубконтоЗатратБУ1");
    for (const n of [0, 1, 2]) expect(lone(row(data, n))).toEqual([]);
  });

  it("услуга без номенклатуры не проводится — это сказано до карточки", async () => {
    const { data } = await one().complete([
      { key: "new", draft: draft(2, { СчетЗатратБУ_Key: COST }) },
      { key: "old", draft: draft(1) },
    ]);
    expect(data.map((d) => d.missing)).toEqual([
      ["СчетУчетаРасчетовСКонтрагентом_Key", "Услуги[1].Номенклатура_Key"],
      [],
    ]);
  });

  it("создание документа: налоговый счёт и аналитика — в предпросмотре, тип без значения не уходит", async () => {
    const f = setup(
      [receipt(1, 1, "2026-10-31", { Услуги: [line(1, withTax)] })],
      [line(1, withTax)],
      [card(1)],
      books(),
    );
    const create = async (more: Row, sampleRef?: string) => {
      const res = await dispatch(
        { conn: f.conn, channel: "http" },
        {
          method: "POST",
          path: "/v1/documents/purchases",
          body: {
            ...draft(1, { Номенклатура_Key: ITEM, ...more }, { ВалютаДокумента_Key: KZT }),
            ...(sampleRef ? { sampleRef } : {}),
          },
        },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      return JSON.stringify(res.body);
    };
    const plain = await create({
      СчетЗатратБУ_Key: COST,
      СтатьяЗатрат: "Аренда",
      СубконтоЗатратБУ3_Type: "StandardODATA.Catalog_СтатьиЗатрат",
    });
    expect(plain, plain).toContain(TAX_COST);
    expect(plain).toMatch(new RegExp(`СубконтоЗатратНУ1"?:\\s*"${RENT}`));
    expect(plain).not.toContain("СубконтоЗатратБУ3_Type");
    // Счёт назван другой: налоговый счёт образца к нему не относится.
    const other = await create({ СчетЗатратБУ_Key: OTHER, СубконтоЗатратБУ2: RENT }, id(1));
    expect(other).toContain(TAX_OTHER);
    expect(other).not.toContain(TAX_COST);
  });

  it("правка строки: сменили счёт или статью — налоговый учёт меняется следом; другая правка его не трогает", async () => {
    const tax = { ...withTax, СубконтоЗатратНУ2: "" };
    const doc = receipt(1, 1, "2026-10-31", { Posted: false, Услуги: [line(1, tax)] });
    const f = setup([doc], [line(1, tax)], [card(1)], books());
    const edit = async (body: Row) => {
      const res = await dispatch(
        { conn: f.conn, channel: "http" },
        { method: "PATCH", path: `/v1/documents/purchases/${id(1)}/lines/Услуги/1`, body },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const { payload } = res.body as { payload: { Услуги: Row[] } };
      return payload.Услуги[0]!;
    };
    expect(await edit({ СубконтоЗатратБУ1: RENT })).toMatchObject({
      СчетЗатратНУ_Key: TAX_COST,
      СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
      СубконтоЗатратНУ1: RENT,
    });
    const moved = await edit({ СчетЗатратБУ_Key: OTHER, СубконтоЗатратБУ2: RENT });
    expect(moved).toMatchObject({
      СчетЗатратНУ_Key: TAX_OTHER,
      СубконтоЗатратНУ1: RENT,
      СубконтоЗатратНУ2: ITEM,
    });
    expect(moved).not.toHaveProperty("СубконтоЗатратБУ1");
    expect(await edit({ Содержание: "Аренда за ноябрь" })).toMatchObject({
      СчетЗатратНУ_Key: TAX_COST,
      СубконтоЗатратБУ1: ARTICLE,
      СубконтоЗатратНУ1: ARTICLE,
    });
  });

  it("правка чужого поля не дописывает налоговый счёт, пустой и до неё", async () => {
    // 25.12.2026: к статье ДДС добавлялся счёт НУ, и 19 согласованных правок из 36 не записались.
    const bare = { СчетЗатратНУ_Key: EMPTY, СубконтоЗатратНУ1: "", СубконтоЗатратНУ2: "" };
    const rows = [line(1, bare), line(2, { ...bare, LineNumber: "2", Содержание: "Уборка" })];
    const doc = receipt(1, 1, "2026-10-31", { Posted: false, Услуги: rows });
    const f = setup([doc], rows, [card(1)], books());
    let notes: string[] = [];
    const send = async (method: string, sub: string, body: Row) => {
      const res = await dispatch(
        { conn: f.conn, channel: "http" },
        { method, path: `/v1/documents/purchases/${id(1)}${sub}`, body },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const answer = res.body as { payload: { Услуги: Row[] }; card: { notes: string[] } };
      notes = answer.card.notes.filter((n) => n.includes("счёт НУ"));
      return answer.payload.Услуги;
    };
    const plain = rows.map((r) => {
      const out: Row = { ...r };
      delete out.LineNumber;
      delete out.Ref_Key;
      return out;
    });
    const text = "Аренда за ноябрь";
    const lineOnly = { ...plain[0], Содержание: text };
    for (const saved of [
      await send("PATCH", "", { Услуги: [lineOnly, plain[1]] }),
      await send("PUT", "/lines/Услуги", { rows: [lineOnly, plain[1]] }),
      // Строк стало меньше: оставшаяся сравнивается с такой же по учёту.
      await send("PATCH", "", { Услуги: [lineOnly] }),
    ]) {
      expect(saved[0]!.Содержание).toBe(text);
      for (const r of saved) expect(r.СчетЗатратНУ_Key ?? EMPTY, JSON.stringify(r)).toBe(EMPTY);
      expect(notes).toEqual([]);
    }
    // Счёт сменили — налоговый следует за ним, соседняя строка прежняя.
    const other: Row = {
      ...plain[0],
      СчетЗатратБУ_Key: OTHER,
      СубконтоЗатратБУ2: RENT,
      СубконтоЗатратБУ2_Type: "StandardODATA.Catalog_СтатьиЗатрат",
    };
    for (const k of ["СубконтоЗатратБУ1", "СубконтоЗатратБУ1_Type"]) delete other[k];
    const moved = await send("PATCH", "", { Услуги: [other, plain[1]] });
    expect(moved[0]).toMatchObject({ СчетЗатратНУ_Key: TAX_OTHER, СубконтоЗатратНУ1: RENT });
    expect(moved[1]!.СчетЗатратНУ_Key ?? EMPTY).toBe(EMPTY);
    expect(notes).toEqual(["Услуги, строка 1: счёт НУ поставлен по счёту БУ, заданному в этой правке."]);
    // Счёт НУ очистили намеренно — он не возвращается.
    const filled = setup([{ ...doc, Услуги: [line(1, withTax)] }], [line(1, withTax)], [card(1)], books());
    const res = await dispatch(
      { conn: filled.conn, channel: "http" },
      {
        method: "PATCH",
        path: `/v1/documents/purchases/${id(1)}`,
        body: { Услуги: [{ ...plain[0], ...bare }] },
      },
    );
    const wiped = (res.body as { payload: { Услуги: Row[] } }).payload.Услуги[0]!;
    expect(wiped).toMatchObject({ СчетЗатратБУ_Key: COST, СчетЗатратНУ_Key: EMPTY });
    expect(wiped.СубконтоЗатратНУ1 || "").toBe("");
    // Новая строка заполняется как при создании.
    const added = await send("POST", "/lines/Услуги", { ...plain[0], Содержание: "Охрана" });
    expect(added.at(-1)).toMatchObject({ СчетЗатратНУ_Key: TAX_COST });
    expect(added[0]!.СчетЗатратНУ_Key ?? EMPTY).toBe(EMPTY);
  });
});

describe("правка строк документа: не названные колонки остаются прежними", () => {
  // 25.12.2026: в платеже сменили счёт расчётов, а из строки стёрлась статья движения денежных средств.
  const old = [
    line(1, { ЗаявкаНаРасход: "№ 5" }),
    line(2, { LineNumber: "2", Содержание: "Уборка", ЗаявкаНаРасход: "№ 6" }),
  ];
  const [OTHER_ITEM] = [91].map(id);
  const edit = async (rows: Row[], method = "PATCH") => {
    const f = setup(
      [receipt(1, 1, "2026-10-31", { Posted: false, Услуги: old })],
      old,
      [card(1)],
      {
        Catalog_Номенклатура: [
          { Ref_Key: ITEM, Description: "Услуги", DeletionMark: false, IsFolder: false },
          { Ref_Key: OTHER_ITEM, Description: "Охрана", DeletionMark: false, IsFolder: false },
        ],
      },
      { ЗаявкаНаРасход: "" },
    );
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      method === "PATCH"
        ? { method, path: `/v1/documents/purchases/${id(1)}`, body: { Услуги: rows } }
        : { method, path: `/v1/documents/purchases/${id(1)}/lines/Услуги`, body: { rows } },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const answer = res.body as {
      payload: { Услуги: Row[] };
      card: { notes: string[]; summary?: { known?: Record<string, string> } };
      changes: Row[];
    };
    return {
      rows: answer.payload.Услуги,
      notes: answer.card.notes.join(" "),
      changes: answer.changes,
      known: answer.card.summary?.known ?? {},
    };
  };

  it.each(["PATCH", "PUT"])(
    "%s: меняется только названное, карточка перечисляет сохранённое",
    async (method) => {
      const { rows, notes } = await edit(
        [{ LineNumber: 1, Содержание: "Аренда" }, { LineNumber: 2 }],
        method,
      );
      expect(rows).toHaveLength(2);
      for (const [i, was] of old.entries())
        for (const [k, v] of Object.entries(was))
          if (k !== "Ref_Key" && !/_Type$|@/.test(k))
            expect(rows[i]![k] || "", `${i + 1}: ${k}`).toEqual(
              (i === 0 && k === "Содержание" ? "Аренда" : v) || "",
            );
      expect(notes).toContain("Из прежних строк сохранено");
      expect(notes).toContain("ЗаявкаНаРасход");
    },
  );

  it("явное null очищает, сумма изменённой цены не переносится, строка находится по номеру", async () => {
    const { rows } = await edit([{ LineNumber: 2, ЗаявкаНаРасход: null, Цена: 500 }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      LineNumber: "1",
      Содержание: "Уборка",
      Цена: 500,
      СчетЗатратБУ_Key: COST,
    });
    expect(rows[0]!.ЗаявкаНаРасход).toBeNull();
    expect(rows[0]).not.toHaveProperty("Сумма");
  });

  it("другая номенклатура — другая строка: прежние колонки к ней не относятся", async () => {
    const { rows, notes } = await edit([{ Номенклатура_Key: OTHER_ITEM, Количество: 1 }, { LineNumber: 2 }]);
    expect(rows[0]).not.toHaveProperty("Содержание");
    expect(rows[1]).toMatchObject({ Содержание: "Уборка" });
    expect(notes).not.toContain("строка 1:");
  });

  it.each(["PATCH", "PUT"])("%s: карточка говорит, что было и что станет, с названиями", async (method) => {
    // 25.12.2026: вместо изменений карточка повторяла всю строку, а статью показывала обрывком ссылки.
    const { changes, known } = await edit(
      [
        { LineNumber: 1, Содержание: "Аренда" },
        { ...old[1], Номенклатура_Key: OTHER_ITEM },
      ],
      method,
    );
    const cells = changes.filter((c) => typeof c.table === "string" && c.field);
    expect(cells).toContainEqual(
      expect.objectContaining({ table: "Услуги", line: 1, field: "Содержание", to: "Аренда" }),
    );
    expect(cells.filter((c) => c.line === 1)).toHaveLength(1);
    expect(cells).toContainEqual(
      expect.objectContaining({ table: "Услуги", line: 2, field: "Номенклатура_Key", to: OTHER_ITEM }),
    );
    expect(known).toMatchObject({ [ITEM]: "Услуги", [OTHER_ITEM]: "Охрана" });
    if (method === "PATCH")
      expect(changes).toContainEqual(
        expect.objectContaining({ field: "Услуги", table: true, from: 2, to: 2, listed: cells.length }),
      );
  });

  it("новая и лишняя строка названы отдельно, правка без отличий пуста", async () => {
    const more = await edit([{ LineNumber: 1 }, { LineNumber: 2 }, { Номенклатура_Key: OTHER_ITEM }]);
    expect(more.changes.filter((c) => typeof c.table === "string")).toEqual([
      expect.objectContaining({ line: 3, added: true }),
    ]);
    expect(more.known).toMatchObject({ [OTHER_ITEM]: "Охрана" });
    const less = await edit([{ LineNumber: 1 }]);
    expect(less.changes.filter((c) => typeof c.table === "string")).toEqual([
      expect.objectContaining({ line: 2, deleted: true }),
    ]);
    const same = await edit([{ LineNumber: 1 }, { LineNumber: 2 }]);
    expect(same.changes).toEqual([expect.objectContaining({ field: "Услуги", listed: 0 })]);
  });
});
