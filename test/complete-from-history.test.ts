import { describe, expect, it, vi } from "vitest";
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
    expect(data[1]!.missing).toEqual(["Услуги[1].СчетЗатратБУ_Key"]);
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
