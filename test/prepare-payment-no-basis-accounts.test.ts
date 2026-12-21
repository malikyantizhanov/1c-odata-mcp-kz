/* eslint-disable @typescript-eslint/no-explicit-any -- exercise the same response in JSON and TOON */
import { describe, it, expect } from "vitest";
import { encode, decode } from "@toon-format/toon";
import { dispatch } from "../src/rest/router.js";
import { baseStore, fake1C, id, BUYER, ORG, KZT, CONTRACT, type Row } from "./support/fake-1c.js";
import {
  BU_SETTLE,
  BU_ADVANCE,
  SETTLEMENT_REGISTER as REGISTER,
  SETTLEMENT_RULE_LIMIT,
} from "../src/core/prepare/settlement-accounts.js";

const CASES = [
  ["bank-receipts", "Document_ПлатежныйОрдерПоступлениеДенежныхСредств", "ОплатаПокупателя"],
  ["payment-orders-incoming", "Document_ПлатежноеПоручениеВходящее", "ОплатаПокупателя"],
  ["bank-payments", "Document_ПлатежныйОрдерСписаниеДенежныхСредств", "ОплатаПоставщику"],
  ["payment-orders-outgoing", "Document_ПлатежноеПоручениеИсходящее", "ОплатаПоставщику"],
] as const;
const SECTION = "РасшифровкаПлатежа";
const CHART = "ChartOfAccounts_Типовой";
const ZERO = "00000000-0000-0000-0000-000000000000";
const RECEIVABLE = id(704),
  RECEIVED = id(711),
  PAYABLE = id(738),
  PAID = id(799),
  OTHER = id(826);
const REGULATED = "РасчетыВВалютеРегламентированногоУчета";
const rule = (changes: Row = {}): Row => ({
  Организация_Key: ZERO,
  Контрагент_Key: ZERO,
  Договор_Key: ZERO,
  ВидРасчетовПоДоговору: "",
  СчетУчетаРасчетовСПокупателем_Key: RECEIVABLE,
  СчетУчетаАвансовПолученных_Key: RECEIVED,
  СчетУчетаРасчетовСПоставщиком_Key: PAYABLE,
  СчетУчетаАвансовВыданных_Key: PAID,
  ...changes,
});
const line = (sum = 77.51, override: Row = {}): Row => ({
  ДоговорКонтрагента_Key: CONTRACT,
  СуммаПлатежа: sum,
  СуммаВзаиморасчетов: sum,
  КурсВзаиморасчетов: 1,
  КратностьВзаиморасчетов: 1,
  ...override,
});

function scenario(
  [target, set, op]: (typeof CASES)[number] = CASES[0],
  opts: {
    contract?: Row;
    accounts?: Row[];
    rules?: Row[];
    header?: Row;
    lines?: Row[];
    noRegister?: boolean;
    missingFields?: boolean;
    otherNav?: boolean;
  } = {},
) {
  const store = baseStore();
  store[set] = [];
  store[CHART] =
    opts.accounts ??
    [RECEIVABLE, RECEIVED, PAYABLE, PAID, OTHER].map((ref, i) => ({
      Ref_Key: ref,
      Code: "T" + (10 + i),
      Description: "Бухгалтерский счёт " + (i + 1),
      DeletionMark: false,
      IsFolder: false,
      Забалансовый: false,
    }));
  if (!opts.noRegister)
    store[REGISTER] = opts.rules ?? [
      rule(),
      rule({ ВидРасчетовПоДоговору: REGULATED }),
      rule({ ВидРасчетовПоДоговору: "РасчетыВИностраннойВалюте", СчетУчетаРасчетовСПокупателем_Key: OTHER }),
    ];
  Object.assign(store.Catalog_ДоговорыКонтрагентов![0]!, {
    ВидДоговора: op === "ОплатаПокупателя" ? "СПокупателем" : "СПоставщиком",
    ВалютаВзаиморасчетов_Key: KZT,
    ...opts.contract,
  });
  const nav = (name: string, toType: string) => ({ name, toType: toType, collection: false });
  const refs = (keys: string[]) => keys.map((name) => ({ name, type: "Edm.Guid" }));
  const f = fake1C({
    store,
    readOnly: true,
    honorSelect: true,
    entities: {
      [set]: {
        entitySet: set,
        class: "document",
        properties: [
          ...refs(["Ref_Key", "Организация_Key", "Контрагент_Key", "ВалютаДокумента_Key"]),
          { name: "Number", type: "Edm.String" },
          { name: "Date", type: "Edm.DateTime" },
          { name: "Posted", type: "Edm.Boolean" },
          { name: "DeletionMark", type: "Edm.Boolean" },
          { name: "ВидОперации", type: "Edm.String" },
          { name: "СуммаДокумента", type: "Edm.Decimal" },
          { name: SECTION, type: "Collection(StandardODATA." + set + "_" + SECTION + "_RowType)" },
        ],
        navigations: [nav("Контрагент", "Catalog_Контрагенты"), nav("ВалютаДокумента", "Catalog_Валюты")],
      },
      [set + "_" + SECTION]: {
        entitySet: set + "_" + SECTION,
        class: "other",
        properties: [
          ...refs([
            "СчетНаОплату_Key",
            "ДоговорКонтрагента_Key",
            ...(opts.missingFields ? [] : [BU_SETTLE, BU_ADVANCE]),
          ]),
          { name: "СуммаПлатежа", type: "Edm.Decimal" },
          { name: "СуммаВзаиморасчетов", type: "Edm.Decimal" },
          { name: "КурсВзаиморасчетов", type: "Edm.Decimal" },
          { name: "КратностьВзаиморасчетов", type: "Edm.Int64" },
        ],
        navigations: [
          nav("ДоговорКонтрагента", "Catalog_ДоговорыКонтрагентов"),
          nav(
            "СчетНаОплату",
            op === "ОплатаПокупателя" ? "Document_СчетНаОплатуПокупателю" : "Document_СчетНаОплатуПоставщика",
          ),
          nav(BU_SETTLE.slice(0, -4), opts.otherNav ? "ChartOfAccounts_Налоговый" : CHART),
          nav(BU_ADVANCE.slice(0, -4), CHART),
        ],
      },
    },
  });
  const draft = {
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    ВидОперации: op,
    СуммаДокумента: 77.51,
    tables: { [SECTION]: opts.lines ?? [line()] },
    ...opts.header,
  };
  const prepare = async () => {
    const request = {
      method: "POST",
      path: "/v1/prepare",
      body: { target, date: "2027-06-12", organization: ORG, draft },
    };
    const r = await dispatch({ conn: f.conn, channel: "http" }, request);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(f.posts).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
    expect(f.actions).toHaveLength(0);
    return r.body as Record<string, any>;
  };
  return { f, prepare, draft };
}

describe.each(CASES)("payment without an invoice %s", (resource, set, op) => {
  it("copies only the verified pair to both write channels and lossless TOON", async () => {
    const { prepare, draft } = scenario([resource, set, op]);
    const original = JSON.stringify(draft);
    const data = await prepare();
    const match =
      op === "ОплатаПокупателя"
        ? { [BU_SETTLE]: RECEIVABLE, [BU_ADVANCE]: RECEIVED }
        : { [BU_SETTLE]: PAYABLE, [BU_ADVANCE]: PAID };
    expect(data.ready, JSON.stringify(data.questions)).toBe(true);
    expect(data.writeWith.args.tables[SECTION]).toMatchObject([{ ...line(), ...match }]);
    expect(data.writeWith.rest.body.tables[SECTION]).toMatchObject([{ ...line(), ...match }]);
    expect(data.writeWith.args.fields).not.toHaveProperty("ДокументОснование");
    expect(
      data.fieldOptions.filter((o: any) => o.source === "settlement_register").map((o: any) => o.value),
    ).toEqual(expect.arrayContaining(Object.values(match)));
    const json = JSON.parse(JSON.stringify(data));
    expect(decode(encode(json), { strict: true })).toStrictEqual(json);
    expect(JSON.stringify(draft)).toBe(original);
  });
});
it("does not rewrite amounts, rates or unrelated rows in a split payment", async () => {
  const lines = [line(0.01), line(77.5)];
  const out = await scenario(CASES[0], { lines }).prepare();
  expect(out.ready).toBe(true);
  for (const [n, original] of lines.entries())
    expect(out.writeWith.args.tables[SECTION][n]).toMatchObject({
      ...original,
      [BU_SETTLE]: RECEIVABLE,
      [BU_ADVANCE]: RECEIVED,
    });
});
it.each([
  { noRegister: true },
  { rules: [rule({ Active: false })] },
  { rules: [rule({ Активность: false })] },
  { rules: [rule({ DeletionMark: true })] },
  { rules: [rule({ Period: "2030-01-01T00:00:00" })] },
  {
    accounts: [
      { Ref_Key: RECEIVABLE, DeletionMark: false, ЗапретитьИспользоватьВПроводках: true },
      { Ref_Key: RECEIVED, DeletionMark: false, ЗапретитьИспользоватьВПроводках: false },
    ],
  },
  { rules: [rule(), rule({ СчетУчетаРасчетовСПокупателем_Key: OTHER })] },
  { rules: Array.from({ length: SETTLEMENT_RULE_LIMIT + 1 }, () => rule()) },
  { rules: [rule({ СчетУчетаАвансовПолученных_Key: ZERO })] },
  {
    accounts: [
      { Ref_Key: RECEIVABLE, DeletionMark: true },
      { Ref_Key: RECEIVED, DeletionMark: false },
    ],
  },
  { lines: [line(77.51, { [BU_SETTLE]: OTHER })] },
])("requires a verifiable pair under disagreement or read gaps %#", async (options) => {
  const b = await scenario(CASES[0], options).prepare();
  expect(b.ready).toBe(false);
  expect(b.writeWith).toBeUndefined();
  expect(b.questions.length).toBeGreaterThan(0);
});
it.each([
  { header: { ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств" } },
  { header: { ВидОперации: "ВозвратДенежныхСредствПоставщиком" } },
  { lines: [line(77.51, { СчетНаОплату_Key: OTHER })] },
  { lines: [line(77.51, { ДоговорКонтрагента_Key: ZERO })] },
  { lines: [line(77.51, { КурсВзаиморасчетов: 2 })] },
  { lines: [line(77.51, { КратностьВзаиморасчетов: 2 })] },
  { lines: [line(20.51), line(57, { ДоговорКонтрагента_Key: OTHER })] },
  { contract: { DeletionMark: true } },
  { contract: { ДатаНачалаДействияДоговора: "2028-01-01T00:00:00" } },
  { contract: { ВалютаВзаиморасчетов_Key: OTHER } },
  { contract: { Организация_Key: OTHER } },
  { contract: { Owner_Key: OTHER } },
  { contract: { ДатаОкончанияДействияДоговора: "2020-01-01T00:00:00" } },
  { contract: { ВидДоговора: "СПоставщиком" } },
  { otherNav: true },
  { missingFields: true },
])("does not infer accounts outside the proven scope %#", async (options) => {
  const { f, prepare } = scenario(CASES[0], options);
  const b = await prepare();
  expect(b.writeWith?.args.tables[SECTION][0]?.[BU_SETTLE]).toBeUndefined();
  expect(f.gets.some((g) => g.startsWith(REGISTER + "?"))).toBe(false);
});

it("keeps a complete explicit pair and makes no registry request", async () => {
  const explicit = line(77.51, { [BU_SETTLE]: OTHER, [BU_ADVANCE]: RECEIVED });
  const { f, prepare } = scenario(CASES[0], { lines: [explicit], noRegister: true });
  const b = await prepare();
  expect(b.ready).toBe(true);
  expect(b.writeWith.rest.body.tables[SECTION]).toMatchObject([explicit]);
  expect(f.gets.some((g) => g.startsWith(REGISTER + "?"))).toBe(false);
});
it("uses only the active setting even when an obsolete setting conflicts", async () => {
  const { prepare } = scenario(CASES[0], {
    rules: [
      rule({ Active: true, DeletionMark: false }),
      rule({ Active: false, DeletionMark: false, СчетУчетаРасчетовСПокупателем_Key: OTHER }),
      rule({ Active: true, DeletionMark: true, СчетУчетаРасчетовСПокупателем_Key: OTHER }),
    ],
  });
  const b = await prepare();
  expect(b.ready).toBe(true);
  expect(b.writeWith.rest.body.tables[SECTION]).toMatchObject([
    { [BU_SETTLE]: RECEIVABLE, [BU_ADVANCE]: RECEIVED },
  ]);
});
