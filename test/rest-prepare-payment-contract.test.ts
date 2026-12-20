import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BUYER, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

// Synthetic fixtures only: all ids are GUID-shaped constants, no client data.
// An invoice that names no contract must never produce a silent ready=true
// with an empty row contract: the single confirmed compatible contract fills
// the row as an editable suggestion, zero or several block with a question.
const OUT = "Document_ПлатежноеПоручениеИсходящее";
const IN = "Document_ПлатежноеПоручениеВходящее";
const SUP = "Document_СчетНаОплатуПоставщика";
const CUS = "Document_СчетНаОплатуПокупателю";
const SECTION = "РасшифровкаПлатежа";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const USD = id(12);
const SUPPLIER_ONE = id(41);
const SUPPLIER_TWO = id(42);
const FOREIGN = id(43);
const OTHER_ORG = id(44);

const contractRow = (over: Row): Row => ({
  Ref_Key: id(40),
  Description: "Договор поставки",
  НомерДоговора: "1",
  ДатаДоговора: "2026-10-08T00:00:00",
  Owner_Key: BUYER,
  Организация_Key: ORG,
  ВидДоговора: "СПоставщиком",
  ДатаНачалаДействияДоговора: "0001-01-01T00:00:00",
  ДатаОкончанияДействияДоговора: "0001-01-01T00:00:00",
  IsFolder: false,
  DeletionMark: false,
  ...over,
});

function invoiceRow(set: string, ref: string, contract: string): Row {
  return {
    Ref_Key: ref,
    Number: "Сч-" + ref.slice(-4),
    Date: "2026-10-01T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: contract,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1500,
    Posted: false,
    DeletionMark: false,
  };
}

function fixture(opts: {
  direction?: "out" | "in";
  invoiceContract?: string;
  extraContracts?: Row[];
  withUsd?: boolean;
}) {
  const direction = opts.direction ?? "out";
  const paymentSet = direction === "out" ? OUT : IN;
  const invoiceSet = direction === "out" ? SUP : CUS;
  const store = baseStore();
  store[invoiceSet] = [invoiceRow(invoiceSet, id(210), opts.invoiceContract ?? EMPTY)];
  store[paymentSet] = [];
  store.Catalog_ДоговорыКонтрагентов = [
    ...(store.Catalog_ДоговорыКонтрагентов ?? []),
    ...(opts.extraContracts ?? []),
  ];
  if (opts.withUsd)
    store.Catalog_Валюты = [
      ...(store.Catalog_Валюты ?? []),
      { Ref_Key: USD, Code: "840", Description: "USD" },
    ];
  const entities: Record<string, { properties: Array<{ name: string; type?: string }> }> = {
    [paymentSet]: {
      properties: [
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
      ]
        .map((name) => ({
          name,
          ...(name === "Date"
            ? { type: "Edm.DateTime" }
            : name === "СуммаДокумента"
              ? { type: "Edm.Double" }
              : {}),
        }))
        .concat([{ name: SECTION, type: `Collection(StandardODATA.${paymentSet}_${SECTION}_RowType)` }]),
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
      properties: [
        { name: "СчетНаОплату_Key" },
        { name: "ДоговорКонтрагента_Key" },
        { name: "СуммаПлатежа", type: "Edm.Double" },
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

const fullDraft = (invoiceId: string, invoiceSet: string, extra: Row = {}) => ({
  basisDocument: { id: invoiceId, entitySet: invoiceSet },
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  ВидОперации: invoiceSet === SUP ? "ОплатаПоставщику" : "ОплатаПокупателя",
  СуммаДокумента: 1500,
  ...extra,
});

type WriteBody = {
  writeWith?: { args: Row; rest: { body: Row } };
  fieldOptions: Array<{ path: string; value: string; source: string }>;
  questions: Array<{ field: string; text: string; options: Array<{ id: string }> }>;
};
const rowsOf = (body: WriteBody) => (body.writeWith?.args.tables?.[SECTION] ?? []) as Row[];

it("fills the single confirmed contract as an editable suggestion", async () => {
  const { f, prepare, invoiceSet } = fixture({
    extraContracts: [contractRow({ Ref_Key: SUPPLIER_ONE })],
  });
  const res = await prepare(fullDraft(id(210), invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as WriteBody;
  expect(rowsOf(body)[0]).toMatchObject({
    СчетНаОплату_Key: id(210),
    ДоговорКонтрагента_Key: SUPPLIER_ONE,
    СуммаПлатежа: 1500,
  });
  const hint = body.fieldOptions.find(
    (o) => o.path === `/draft/tables/${SECTION}/0/ДоговорКонтрагента_Key` && o.value === SUPPLIER_ONE,
  );
  expect(hint?.source).toBe("verified_basis");
  expect(f.posts).toHaveLength(0);
});

it("asks with variants when several contracts are compatible", async () => {
  const { f, prepare, invoiceSet } = fixture({
    extraContracts: [contractRow({ Ref_Key: SUPPLIER_ONE }), contractRow({ Ref_Key: SUPPLIER_TWO })],
  });
  const res = await prepare(fullDraft(id(210), invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  const question = body.questions.find((q) => q.field === "contract");
  expect(question).toBeDefined();
  const ids = (question?.options ?? []).map((o) => o.id);
  expect(ids).toEqual(expect.arrayContaining([SUPPLIER_ONE, SUPPLIER_TWO]));
  expect(f.posts).toHaveLength(0);
});

it("asks when no contract is confirmed", async () => {
  const { prepare, invoiceSet } = fixture({});
  const res = await prepare(fullDraft(id(210), invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  // The base buyer-kind contract does not fit a supplier payment: no fill.
  expect(JSON.stringify(res.body)).not.toContain(SUPPLIER_ONE);
  expect(body.questions.some((q) => q.field === "contract")).toBe(true);
});

it("keeps the user's own valid contract without asking again", async () => {
  const { prepare, invoiceSet } = fixture({
    extraContracts: [contractRow({ Ref_Key: SUPPLIER_ONE }), contractRow({ Ref_Key: SUPPLIER_TWO })],
  });
  const res = await prepare(fullDraft(id(210), invoiceSet, { ДоговорКонтрагента_Key: SUPPLIER_TWO }));
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as WriteBody;
  expect(rowsOf(body)[0]).toMatchObject({ ДоговорКонтрагента_Key: SUPPLIER_TWO });
  expect(body.questions.some((q) => q.field === "contract")).toBe(false);
});

it("blocks an explicit contract that is deleted", async () => {
  const { prepare, invoiceSet } = fixture({
    extraContracts: [
      contractRow({ Ref_Key: SUPPLIER_ONE, DeletionMark: true }),
      contractRow({ Ref_Key: SUPPLIER_TWO }),
    ],
  });
  const res = await prepare(fullDraft(id(210), invoiceSet, { ДоговорКонтрагента_Key: SUPPLIER_ONE }));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  const options = body.questions.flatMap((q) => (q.field.includes("contract") ? q.options : []));
  expect(options.map((o) => o.id)).toContain(SUPPLIER_TWO);
  expect(options.map((o) => o.id)).not.toContain(SUPPLIER_ONE);
});

it("blocks an explicit contract of another organization", async () => {
  const { prepare, invoiceSet } = fixture({
    extraContracts: [
      contractRow({ Ref_Key: FOREIGN, Организация_Key: OTHER_ORG }),
      contractRow({ Ref_Key: SUPPLIER_TWO }),
    ],
  });
  const res = await prepare(fullDraft(id(210), invoiceSet, { ДоговорКонтрагента_Key: FOREIGN }));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  const options = body.questions.flatMap((q) => (q.field.includes("contract") ? q.options : []));
  expect(options.map((o) => o.id)).toContain(SUPPLIER_TWO);
  expect(options.map((o) => o.id)).not.toContain(FOREIGN);
});

it("blocks when the invoice contract is deleted, with variants to pick from", async () => {
  const DELETED = id(45);
  const { prepare } = fixture({
    invoiceContract: DELETED,
    extraContracts: [
      contractRow({ Ref_Key: SUPPLIER_ONE }),
      contractRow({ Ref_Key: DELETED, DeletionMark: true }),
    ],
  });
  const res = await prepare(fullDraft(id(210), SUP));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  expect(body.questions.some((q) => q.field === "contract")).toBe(true);
});

it("does not suggest the single contract over a currency doubt", async () => {
  const { prepare, invoiceSet } = fixture({
    withUsd: true,
    extraContracts: [contractRow({ Ref_Key: SUPPLIER_ONE, ВалютаВзаиморасчетов_Key: USD })],
  });
  const res = await prepare(fullDraft(id(210), invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  const body = res.body as WriteBody;
  expect(body.writeWith).toBeUndefined();
  expect(JSON.stringify(body.fieldOptions)).not.toContain(SUPPLIER_ONE);
  expect(body.questions.some((q) => q.field === "contract")).toBe(true);
});

it("a deleted contract present in both the invoice and the draft is still invalid", async () => {
  const { prepare, invoiceSet } = fixture({
    invoiceContract: SUPPLIER_ONE,
    extraContracts: [contractRow({ Ref_Key: SUPPLIER_ONE, DeletionMark: true })],
  });
  const res = await prepare(fullDraft(id(210), invoiceSet, { ДоговорКонтрагента_Key: SUPPLIER_ONE }));
  const body = res.body as WriteBody;
  expect(body).toMatchObject({ ready: false });
  expect(body.writeWith).toBeUndefined();
  expect(body.questions).toContainEqual(expect.objectContaining({ field: "lines[0].contract" }));
  expect(body.questions.flatMap((q) => q.options).map((o) => o.id)).not.toContain(SUPPLIER_ONE);
});

it("a single contract with unknown direction is not proof of a supplier agreement", async () => {
  const { prepare, invoiceSet } = fixture({
    extraContracts: [contractRow({ Ref_Key: SUPPLIER_ONE, ВидДоговора: "" })],
  });
  const res = await prepare(fullDraft(id(210), invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as WriteBody).writeWith).toBeUndefined();
});

it.each([undefined, "", "2026-02-30T00:00:00", "invalid"])(
  "keeps an optional contract for manual selection when its period is not proven (%s)",
  async (value) => {
    const { prepare, invoiceSet } = fixture({
      extraContracts: [contractRow({ Ref_Key: SUPPLIER_ONE, ДатаОкончанияДействияДоговора: value })],
    });
    const { body } = await prepare(fullDraft(id(210), invoiceSet));
    expect(rowsOf(body as WriteBody).some((row) => row.ДоговорКонтрагента_Key === SUPPLIER_ONE)).toBe(false);
    expect(
      (body as WriteBody).fieldOptions.some(
        (opt) => opt.source === "verified_basis" && opt.value === SUPPLIER_ONE,
      ),
    ).toBe(false);
  },
);
