/* eslint-disable @typescript-eslint/no-explicit-any -- the response is checked as agents receive it */
/**
 * Платёж поставщику без регистра счетов: шесть проведённых платежей тому же контрагенту одинаковы, а подготовка
 * отвечала «готово» с пустыми счетами, и агент спрашивал их у владельца (24.12.2026).
 */
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, type Row } from "./support/fake-1c.js";
import { BU_ADVANCE, BU_SETTLE, SETTLEMENT_REGISTER } from "../src/core/prepare/settlement-accounts.js";

const SET = "Document_ПлатежноеПоручениеИсходящее";
const LINES = "РасшифровкаПлатежа";
const ARTICLES = "Catalog_СтатьиДвиженияДенежныхСредств";
const ARTICLE = "СтатьяДвиженияДенежныхСредств_Key";
const [PAYABLE, PAID, OTHER, SUPPLIES] = [id(738), id(799), id(826), id(640)];

const line = (change: Row = {}): Row => ({
  ДоговорКонтрагента_Key: CONTRACT,
  СуммаПлатежа: 500,
  СуммаВзаиморасчетов: 500,
  КурсВзаиморасчетов: 1,
  КратностьВзаиморасчетов: 1,
  [BU_SETTLE]: PAYABLE,
  [BU_ADVANCE]: PAID,
  [ARTICLE]: SUPPLIES,
  ...change,
});
const paid = (n: number, rows: Row[] = [line()], change: Row = {}): Row => ({
  Ref_Key: id(900 + n),
  Number: `0000000${n}`,
  Date: `2026-12-0${n}T12:00:00`,
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  ВидОперации: "ОплатаПоставщику",
  СуммаДокумента: 500,
  [LINES]: rows,
  ...change,
});

async function prepare(posted: Row[], draft: Row, rules?: Row[]) {
  const store = baseStore();
  store[SET] = posted;
  store.ChartOfAccounts_Типовой = [PAYABLE, PAID, OTHER].map((ref) => ({
    Ref_Key: ref,
    DeletionMark: false,
    IsFolder: false,
    Забалансовый: false,
  }));
  store[ARTICLES] = [SUPPLIES, id(641)].map((ref) => ({
    Ref_Key: ref,
    Description: "Статья",
    DeletionMark: false,
  }));
  if (rules) store[SETTLEMENT_REGISTER] = rules;
  Object.assign(store.Catalog_ДоговорыКонтрагентов![0]!, {
    ВидДоговора: "СПоставщиком",
    ВалютаВзаиморасчетов_Key: KZT,
  });
  const nav = (name: string, toType: string) => ({ name, toType, collection: false });
  const guid = (name: string) => ({ name, type: "Edm.Guid" });
  const f = fake1C({
    store,
    readOnly: true,
    honorSelect: true,
    entities: {
      [SET]: {
        entitySet: SET,
        class: "document",
        properties: [
          ...["Ref_Key", "Организация_Key", "Контрагент_Key", "ВалютаДокумента_Key"].map(guid),
          { name: "Number", type: "Edm.String" },
          { name: "Date", type: "Edm.DateTime" },
          { name: "Posted", type: "Edm.Boolean" },
          { name: "DeletionMark", type: "Edm.Boolean" },
          { name: "ВидОперации", type: "Edm.String" },
          { name: "СуммаДокумента", type: "Edm.Decimal" },
          { name: LINES, type: `Collection(StandardODATA.${SET}_${LINES}_RowType)` },
        ],
        navigations: [nav("Контрагент", "Catalog_Контрагенты"), nav("ВалютаДокумента", "Catalog_Валюты")],
      },
      [`${SET}_${LINES}`]: {
        entitySet: `${SET}_${LINES}`,
        class: "other",
        properties: [
          ...["ДоговорКонтрагента_Key", BU_SETTLE, BU_ADVANCE, ARTICLE].map(guid),
          { name: "СуммаПлатежа", type: "Edm.Decimal" },
          { name: "СуммаВзаиморасчетов", type: "Edm.Decimal" },
          { name: "КурсВзаиморасчетов", type: "Edm.Decimal" },
          { name: "КратностьВзаиморасчетов", type: "Edm.Int64" },
        ],
        navigations: [
          nav("ДоговорКонтрагента", "Catalog_ДоговорыКонтрагентов"),
          nav(BU_SETTLE.slice(0, -4), "ChartOfAccounts_Типовой"),
          nav(BU_ADVANCE.slice(0, -4), "ChartOfAccounts_Типовой"),
          nav(ARTICLE.slice(0, -4), ARTICLES),
        ],
      },
    },
  });
  const body = {
    target: "payment-orders-outgoing",
    date: "2027-06-12",
    organization: ORG,
    draft: { Контрагент_Key: BUYER, СуммаДокумента: 3000, ...draft },
  };
  const r = await dispatch({ conn: f.conn, channel: "http" }, { method: "POST", path: "/v1/prepare", body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect([f.posts, f.patches, f.actions].map((x) => x.length)).toEqual([0, 0, 0]);
  return r.body as Record<string, any>;
}

const same = [paid(3), paid(2), paid(1)];
const operation = { ВидОперации: "ОплатаПоставщику" };
const row = { ДоговорКонтрагента_Key: CONTRACT, СуммаПлатежа: 3000 };

describe("payment row from posted payments", () => {
  it.each([
    ["a row without accounts", { ...operation, tables: { [LINES]: [row] } }],
    ["only a counterparty and an amount", {}],
  ])("completes %s", async (_, draft) => {
    const data = await prepare(same, draft);
    expect(data.ready, JSON.stringify(data.questions)).toBe(true);
    const full = { ...line(), ...row, СуммаВзаиморасчетов: 3000 };
    expect(data.writeWith.args.tables[LINES]).toEqual([full]);
    expect(data.writeWith.rest.body.tables[LINES]).toEqual([full]);
    expect(data.writeWith.args.fields.ВидОперации).toBe("ОплатаПоставщику");
    const known = data.fieldOptions.filter((o: any) => o.source === "posted_history");
    expect(known.map((o: any) => o.value)).toEqual(expect.arrayContaining([PAYABLE, PAID, SUPPLIES]));
    expect(data.notes.join(" ")).toContain("№ 00000003 от 03.12.2026 и ещё 2");
  });

  it.each([
    ["different accounts", [paid(2), paid(1, [line({ [BU_SETTLE]: OTHER })])]],
    ["another contract", [paid(1, [line({ ДоговорКонтрагента_Key: id(555) })])]],
    ["a draft", [paid(1, [line()], { Posted: false })]],
    ["a deleted payment", [paid(1, [line()], { DeletionMark: true })]],
    ["another organization", [paid(1, [line()], { Организация_Key: id(556) })]],
  ])("does not choose accounts from %s", async (_, posted) => {
    const data = await prepare(posted, { ...operation, tables: { [LINES]: [row] } });
    expect(data.writeWith?.args.tables[LINES][0]?.[BU_SETTLE]).toBeUndefined();
  });

  it("keeps the values of the draft", async () => {
    const own = { ...row, [BU_SETTLE]: OTHER, [ARTICLE]: id(641) };
    const data = await prepare(same, { ...operation, tables: { [LINES]: [own] } });
    expect(data.writeWith?.args.tables[LINES][0]).toMatchObject(own);
    expect(data.writeWith?.args.tables[LINES][0]?.[BU_ADVANCE]).toBeUndefined();
  });

  it("does not settle a disagreement with the register", async () => {
    const zero = id(0);
    const rule = {
      Организация_Key: zero,
      Контрагент_Key: zero,
      Договор_Key: zero,
      ВидРасчетовПоДоговору: "",
      СчетУчетаРасчетовСПоставщиком_Key: PAYABLE,
      СчетУчетаАвансовВыданных_Key: PAID,
    };
    const data = await prepare(
      same,
      { ...operation, ВалютаДокумента_Key: KZT, tables: { [LINES]: [{ ...row, [BU_SETTLE]: OTHER }] } },
      [rule],
    );
    expect(data.ready).toBe(false);
    expect(data.questions.length).toBeGreaterThan(0);
  });
});
