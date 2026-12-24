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

function setup(docs: Row[], lines: Row[], contracts: Row[]) {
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
    },
    entities: {
      [DOC]: props(receipt(1, 1, "2026-01-01"), { Услуги: LINES }),
      [LINES]: props(line(1)),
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
    expect(row).toMatchObject({ СчетЗатратНУ_Key: TAX_COST });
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
    expect(data[1]!.missing).toEqual(["СчетУчетаРасчетовСКонтрагентом_Key", "Услуги[1].СчетЗатратБУ_Key"]);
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
