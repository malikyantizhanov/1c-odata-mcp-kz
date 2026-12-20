import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { SETTLEMENT_RULE_LIMIT } from "../src/core/prepare/settlement-accounts.js";
import { baseStore, BUYER, CONTRACT, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

// Synthetic fixtures only: all ids are GUID-shaped constants, no client data.
// Register «Счета учёта расчётов с контрагентами» suggests the two БУ accounts
// for the allocation rows; codes are never used, every link is read back here.
const OUT = "Document_ПлатежноеПоручениеИсходящее";
const IN = "Document_ПлатежноеПоручениеВходящее";
const SUP = "Document_СчетНаОплатуПоставщика";
const CUS = "Document_СчетНаОплатуПокупателю";
const SECTION = "РасшифровкаПлатежа";
const REG = "InformationRegister_СчетаУчетаРасчетовСКонтрагентами";
const CHART = "ChartOfAccounts_Типовой";
const BU_SETTLE = "СчетУчетаРасчетовСКонтрагентомБУ_Key";
const BU_ADVANCE = "СчетУчетаРасчетовПоАвансам_Key";
const EMPTY = "00000000-0000-0000-0000-000000000000";

const SETTLE = id(801);
const ADVANCE = id(802);
const OTHER_SETTLE = id(803);
const OTHER_ADVANCE = id(804);
const DEAD = id(805);
const OTHER_CONTRACT = id(806);
const REGULATED = "РасчетыВВалютеРегламентированногоУчета";
const FOREIGN = "РасчетыВИностраннойВалюте";

function invoiceRow(set: string, ref: string, amount = 1500): Row {
  return {
    Ref_Key: ref,
    Number: "Сч-" + ref.slice(-4),
    Date: "2026-10-01T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: amount,
    Posted: false,
    DeletionMark: false,
  };
}

// Outgoing side reads supplier columns, incoming side reads buyer columns.
const rule = (over: Row): Row => ({
  Организация_Key: EMPTY,
  Контрагент_Key: EMPTY,
  Договор_Key: EMPTY,
  ВидРасчетовПоДоговору: "",
  ...over,
});
const outRule = (settle = SETTLE, advance = ADVANCE, over: Row = {}): Row =>
  rule({ СчетУчетаРасчетовСПоставщиком_Key: settle, СчетУчетаАвансовВыданных_Key: advance, ...over });
const inRule = (settle = SETTLE, advance = ADVANCE, over: Row = {}): Row =>
  rule({ СчетУчетаРасчетовСПокупателем_Key: settle, СчетУчетаАвансовПолученных_Key: advance, ...over });
const chartRow = (ref: string, over: Row = {}): Row => ({
  Ref_Key: ref,
  Code: "сч-" + ref.slice(-4),
  Description: "Счёт " + ref.slice(-4),
  DeletionMark: false,
  ...over,
});

function fixture(opts: {
  direction?: "out" | "in";
  register?: Row[];
  chart?: Row[];
  withSettlementSum?: boolean;
  withAccountsRows?: boolean;
  contractCurrency?: string;
}) {
  const direction = opts.direction ?? "out";
  const paymentSet = direction === "out" ? OUT : IN;
  const invoiceSet = direction === "out" ? SUP : CUS;
  const store = baseStore();
  store[invoiceSet] = [invoiceRow(invoiceSet, id(210))];
  store[paymentSet] = [];
  const contract = store.Catalog_ДоговорыКонтрагентов!.find((r) => r.Ref_Key === CONTRACT)!;
  contract.ВалютаВзаиморасчетов_Key = opts.contractCurrency ?? KZT;
  if (opts.register !== undefined) store[REG] = opts.register;
  store[CHART] = opts.chart ?? [chartRow(SETTLE), chartRow(ADVANCE)];
  const rowProps = [
    { name: "СчетНаОплату_Key" },
    { name: "ДоговорКонтрагента_Key" },
    { name: "СуммаПлатежа", type: "Edm.Double" },
    ...(opts.withAccountsRows === false ? [] : [{ name: BU_SETTLE }, { name: BU_ADVANCE }]),
    ...(opts.withSettlementSum ? [{ name: "СуммаВзаиморасчетов", type: "Edm.Double" }] : []),
  ];
  const headerProps = (
    [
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
      "СчетОрганизации_Key",
      "ДокументОснование",
      "ДокументОснование_Type",
    ] as const
  ).map((name) => ({
    name,
    ...(name === "Date" ? { type: "Edm.DateTime" } : name === "СуммаДокумента" ? { type: "Edm.Double" } : {}),
  }));
  const entities: Record<
    string,
    {
      properties: Array<{ name: string; type?: string }>;
      navigations?: Array<{ name: string; toType: string; collection: boolean }>;
    }
  > = {
    [paymentSet]: {
      properties: [
        ...headerProps,
        { name: SECTION, type: `Collection(StandardODATA.${paymentSet}_${SECTION}_RowType)` },
      ],
    },
    [invoiceSet]: {
      properties: [
        "Ref_Key",
        "Number",
        "Date",
        "Posted",
        "DeletionMark",
        "Организация_Key",
        "Контрагент_Key",
        "ДоговорКонтрагента_Key",
        "ВалютаДокумента_Key",
        "СуммаДокумента",
      ].map((name) => ({
        name,
        ...(name === "Date"
          ? { type: "Edm.DateTime" }
          : name === "СуммаДокумента"
            ? { type: "Edm.Double" }
            : {}),
      })),
    },
    [paymentSet + "_" + SECTION]: {
      properties: rowProps,
      navigations: [
        { name: "СчетНаОплату", toType: "StandardODATA." + invoiceSet, collection: false },
        {
          name: "ДоговорКонтрагента",
          toType: "StandardODATA.Catalog_ДоговорыКонтрагентов",
          collection: false,
        },
        {
          name: "СчетУчетаРасчетовСКонтрагентомБУ",
          toType: "StandardODATA.ChartOfAccounts_Типовой",
          collection: false,
        },
        {
          name: "СчетУчетаРасчетовПоАвансам",
          toType: "StandardODATA.ChartOfAccounts_Типовой",
          collection: false,
        },
      ],
    },
  };
  const f = fake1C({ store: store as Store, entities });
  const prepare = (draft: Record<string, unknown>) =>
    dispatch(
      { conn: f.conn, channel: "http" },
      {
        method: "POST",
        path: "/v1/prepare",
        body: {
          target: direction === "out" ? "payment-orders-outgoing" : "payment-orders-incoming",
          organization: ORG,
          date: "2026-11-14",
          draft,
        },
      },
    );
  return { f, prepare, invoiceSet };
}

const fullDraft = (invoiceSet: string, extra: Row = {}) => ({
  basisDocument: { id: id(210), entitySet: invoiceSet },
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  ВидОперации: invoiceSet === SUP ? "ОплатаПоставщику" : "ОплатаПокупателя",
  СуммаДокумента: 1500,
  ...extra,
});

type WriteBody = {
  writeWith: { args: Row; rest: { body: Row } };
  fieldOptions: Array<{ path: string; value: string; source: string }>;
  questions: Array<{ field: string; text: string }>;
  notes: string[];
};
const rowsOf = (body: WriteBody) => (body.writeWith.args.tables?.[SECTION] ?? []) as Row[];

it("fills both БУ accounts from a unanimous outgoing rule, 1:1 settlement sum", async () => {
  const { f, prepare, invoiceSet } = fixture({ register: [outRule()], withSettlementSum: true });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as WriteBody;
  expect(rowsOf(body)[0]).toMatchObject({
    [BU_SETTLE]: SETTLE,
    [BU_ADVANCE]: ADVANCE,
    СуммаВзаиморасчетов: 1500,
  });
  expect((body.writeWith.rest.body.tables as Row)?.[SECTION]).toMatchObject([
    { [BU_SETTLE]: SETTLE, [BU_ADVANCE]: ADVANCE, СуммаВзаиморасчетов: 1500 },
  ]);
  const paths = body.fieldOptions.filter((o) => o.source === "settlement_register").map((o) => o.path);
  expect(paths).toEqual(
    expect.arrayContaining([
      `/draft/tables/${SECTION}/0/${BU_SETTLE}`,
      `/draft/tables/${SECTION}/0/${BU_ADVANCE}`,
    ]),
  );
  expect(body.notes.some((n) => n.includes("регистра"))).toBe(true);
  expect(f.posts).toHaveLength(0);
});

it("fills buyer-side accounts for an incoming payment", async () => {
  const { prepare, invoiceSet } = fixture({ direction: "in", register: [inRule()] });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  expect(rowsOf(res.body as WriteBody)[0]).toMatchObject({ [BU_SETTLE]: SETTLE, [BU_ADVANCE]: ADVANCE });
});

it("asks with alternatives when two general rules disagree", async () => {
  const { f, prepare, invoiceSet } = fixture({
    register: [outRule(), outRule(OTHER_SETTLE, OTHER_ADVANCE)],
    chart: [chartRow(SETTLE), chartRow(ADVANCE), chartRow(OTHER_SETTLE), chartRow(OTHER_ADVANCE)],
  });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  expect(body.questions.some((q) => q.field === "tables")).toBe(true);
  const values = body.fieldOptions.filter((o) => o.source === "settlement_register").map((o) => o.value);
  expect(values).toEqual(expect.arrayContaining([SETTLE, ADVANCE, OTHER_SETTLE, OTHER_ADVANCE]));
  expect(f.posts).toHaveLength(0);
});

it("prefers the contract-specific rule over the general one and ignores a foreign contract", async () => {
  const { prepare, invoiceSet } = fixture({
    register: [
      outRule(),
      outRule(OTHER_SETTLE, OTHER_ADVANCE, { Договор_Key: CONTRACT }),
      outRule(DEAD, DEAD, { Договор_Key: OTHER_CONTRACT }),
    ],
    chart: [
      chartRow(SETTLE),
      chartRow(ADVANCE),
      chartRow(OTHER_SETTLE),
      chartRow(OTHER_ADVANCE),
      chartRow(DEAD),
    ],
  });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  expect(rowsOf(res.body as WriteBody)[0]).toMatchObject({
    [BU_SETTLE]: OTHER_SETTLE,
    [BU_ADVANCE]: OTHER_ADVANCE,
  });
});

it("uses the regulated-kind rule when the proven contract currency is tenge", async () => {
  const { prepare, invoiceSet } = fixture({
    register: [
      outRule(OTHER_SETTLE, OTHER_ADVANCE, { ВидРасчетовПоДоговору: FOREIGN }),
      outRule(SETTLE, ADVANCE, { ВидРасчетовПоДоговору: REGULATED }),
    ],
  });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  expect(rowsOf(res.body as WriteBody)[0]).toMatchObject({ [BU_SETTLE]: SETTLE, [BU_ADVANCE]: ADVANCE });
});

it("blocks with a typed question when the register is not published", async () => {
  const { f, prepare, invoiceSet } = fixture({ register: undefined });
  expect(REG in f.store).toBe(false);
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  expect(body.questions.some((q) => q.field === "tables" && q.text.includes(BU_SETTLE))).toBe(true);
  expect(f.posts).toHaveLength(0);
});

it("keeps compatibility when the row schema has no БУ columns", async () => {
  // Same published register, but this paper form has no БУ columns in its rows:
  // the previous behaviour stays, nothing is suggested.
  const { prepare, invoiceSet } = fixture({ register: [outRule()], withAccountsRows: false });
  const compat = await prepare(fullDraft(invoiceSet));
  expect(compat.status, JSON.stringify(compat.body)).toBe(200);
  expect(compat.body).toMatchObject({ ready: true });
  const compatRows = ((compat.body as WriteBody).writeWith.args.tables?.[SECTION] ?? []) as Row[];
  expect(compatRows[0]).not.toHaveProperty(BU_SETTLE);
  expect(
    ((compat.body as WriteBody).fieldOptions ?? []).some((o) => o.source === "settlement_register"),
  ).toBe(false);
});

it("never overwrites an explicit row account", async () => {
  const { prepare, invoiceSet } = fixture({
    register: [outRule()],
    chart: [chartRow(SETTLE), chartRow(ADVANCE), chartRow(OTHER_SETTLE)],
  });
  const res = await prepare({
    ...fullDraft(invoiceSet),
    tables: { [SECTION]: [{ СчетНаОплату_Key: id(210), СуммаПлатежа: 1500, [BU_SETTLE]: OTHER_SETTLE }] },
  });
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  expect(body.questions.some((q) => q.field === "tables")).toBe(true);
});

it("fills every row of a split over the same invoice", async () => {
  const { prepare, invoiceSet } = fixture({ register: [outRule()] });
  const res = await prepare({
    ...fullDraft(invoiceSet),
    tables: {
      [SECTION]: [
        { СчетНаОплату_Key: id(210), СуммаПлатежа: 1000 },
        { СчетНаОплату_Key: id(210), СуммаПлатежа: 500 },
      ],
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const rows = rowsOf(res.body as WriteBody);
  expect(rows).toHaveLength(2);
  for (const line of rows) expect(line).toMatchObject({ [BU_SETTLE]: SETTLE, [BU_ADVANCE]: ADVANCE });
});

it("blocks when the register account is dead in the chart", async () => {
  const { prepare, invoiceSet } = fixture({
    register: [outRule()],
    chart: [chartRow(SETTLE, { DeletionMark: true }), chartRow(ADVANCE)],
  });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  expect(body.questions.some((q) => q.field === "tables")).toBe(true);
});

it("fills the settlement account but asks for an empty advance", async () => {
  const { prepare, invoiceSet } = fixture({ register: [outRule(SETTLE, EMPTY)] });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  expect(body.questions.some((q) => q.field === "tables" && q.text.includes(BU_ADVANCE))).toBe(true);
});

it("blocks instead of guessing over a truncated rule selection", async () => {
  const many = Array.from({ length: SETTLEMENT_RULE_LIMIT + 5 }, () => outRule());
  const { prepare, invoiceSet } = fixture({ register: many });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  expect(body.questions.some((q) => q.field === "tables")).toBe(true);
});

it("blocks when the explicit settlement sum differs in the same currency", async () => {
  const { prepare, invoiceSet } = fixture({ register: [outRule()], withSettlementSum: true });
  const res = await prepare({
    ...fullDraft(invoiceSet),
    tables: {
      [SECTION]: [{ СчетНаОплату_Key: id(210), СуммаПлатежа: 1500, СуммаВзаиморасчетов: 100 }],
    },
  });
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as WriteBody).writeWith).toBeUndefined();
  expect((res.body as WriteBody).questions.some((q) => q.field === "tables")).toBe(true);
});
