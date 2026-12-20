import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

// Synthetic bank-choice fixtures: all ids are GUID-shaped constants, no client data.
// The invoice card carries the org account in its structural unit
// (СтруктурнаяЕдиница + СтруктурнаяЕдиница_Type), the payment must only suggest it.

const OUT = "Document_ПлатежноеПоручениеИсходящее";
const IN = "Document_ПлатежноеПоручениеВходящее";
const SUP = "Document_СчетНаОплатуПоставщика";
const CUS = "Document_СчетНаОплатуПокупателю";
const SECTION = "РасшифровкаПлатежа";
const BANK_TYPE = "StandardODATA.Catalog_БанковскиеСчета";
// Published bank-account cards carry a composite owner: Owner + Owner_Type,
// where Owner_Type names the owner catalogue (Catalog_Организации for our
// accounts) — see baseStore in test/support/fake-1c.ts and src/odata/owner.ts.
// BANK_TYPE above is only the structural-unit discriminator
// (СтруктурнаяЕдиница_Type), never an Owner_Type.
const ORG_TYPE = "StandardODATA.Catalog_Организации";
const EMPTY = "00000000-0000-0000-0000-000000000000";

const ORG_ACC = id(501);
const ALT_ACC = id(508);
const USD = id(506);
const USD_ACC = id(503);
const CLOSED_ACC = id(504);
const FOREIGN_ACC = id(505);
const FOREIGN_ORG = id(509);
const CASHBOX = id(507);
const CONTRACT2 = id(601);
const DELETED_CONTRACT = id(602);
const INV = id(710);

function invoiceRow(set: string, ref: string, extra: Row = {}): Row {
  return {
    Ref_Key: ref,
    Number: "Сч-" + ref.slice(-4),
    Date: "2026-10-01T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1500,
    Posted: false,
    DeletionMark: false,
    ...extra,
  };
}

function paymentProps(set: string, extra: string[] = []): Array<{ name: string; type?: string }> {
  const names = [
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
    ...extra,
  ];
  const props = names.map((name) => ({
    name,
    ...(name === "Date"
      ? { type: "Edm.DateTime" }
      : name === "СуммаДокумента"
        ? { type: "Edm.Double" }
        : {}),
  }));
  props.push({ name: SECTION, type: `Collection(StandardODATA.${set}_${SECTION}_RowType)` });
  return props;
}

function fixture(opts: {
  direction?: "out" | "in";
  invoiceExtra?: Row;
  bankAccounts?: Row[];
  contracts?: Row[];
  counterpartyAccount?: boolean;
}) {
  const direction = opts.direction ?? "out";
  const paymentSet = direction === "out" ? OUT : IN;
  const invoiceSet = direction === "out" ? SUP : CUS;
  const store = baseStore();
  store[invoiceSet] = [invoiceRow(invoiceSet, INV, opts.invoiceExtra)];
  store[paymentSet] = [];
  store.Catalog_БанковскиеСчета = [
    {
      Ref_Key: ORG_ACC,
      Description: "Основной счёт",
      НомерСчета: "KZ86125KZT1004100100",
      Банк_Key: id(6),
      Owner: ORG,
      Owner_Type: ORG_TYPE,
      DeletionMark: false,
      ВалютаДенежныхСредств_Key: KZT,
    },
    {
      Ref_Key: ALT_ACC,
      Description: "Запасной счёт",
      НомерСчета: "KZ71125KZT1004100200",
      Банк_Key: id(6),
      Owner: ORG,
      Owner_Type: ORG_TYPE,
      DeletionMark: false,
      ВалютаДенежныхСредств_Key: KZT,
    },
    ...(opts.bankAccounts ?? []),
  ];
  store.Catalog_Валюты = [
    ...(store.Catalog_Валюты ?? []),
    { Ref_Key: USD, Code: "840", Description: "USD" },
  ];
  store.Catalog_Кассы = [{ Ref_Key: CASHBOX, Description: "Касса", DeletionMark: false }];
  store.Catalog_ДоговорыКонтрагентов = [
    ...(store.Catalog_ДоговорыКонтрагентов ?? []),
    {
      Ref_Key: CONTRACT2,
      Description: "Договор поставки",
      НомерДоговора: "12",
      ДатаДоговора: "2026-09-01T00:00:00",
      Owner_Key: BUYER,
      Организация_Key: ORG,
      ВидДоговора: direction === "out" ? "СПоставщиком" : "СПокупателем",
      IsFolder: false,
      DeletionMark: false,
    },
    ...(opts.contracts ?? []),
  ];
  const entities: Record<string, { properties: Array<{ name: string; type?: string }> }> = {
    [paymentSet]: {
      properties: paymentProps(
        paymentSet,
        opts.counterpartyAccount ? ["СчетКонтрагента_Key"] : [],
      ),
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
        "СтруктурнаяЕдиница",
        "СтруктурнаяЕдиница_Type",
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

const fullDraft = (invoiceSet: string, extra: Row = {}) => ({
  basisDocument: { id: INV, entitySet: invoiceSet },
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  ВидОперации: invoiceSet === SUP ? "ОплатаПоставщику" : "ОплатаПокупателя",
  СуммаДокумента: 1500,
  ...extra,
});

const unitOf = (ref: string, type: string = BANK_TYPE): Row => ({
  СтруктурнаяЕдиница: ref,
  СтруктурнаяЕдиница_Type: type,
});

it("suggests the verified org account from a supplier invoice", async () => {
  const { prepare, invoiceSet } = fixture({ invoiceExtra: unitOf(ORG_ACC) });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as {
    writeWith: { args: Row; rest: { body: Row } };
    fieldOptions: Array<{ path: string; value: string; label: string; source: string }>;
    fields: Array<{ field: string; status: string; guid?: string; candidates: unknown[] }>;
    fieldValues: Array<{ path: string; source: string }>;
    notes: string[];
  };
  expect(body.writeWith.args.fields).toMatchObject({ СчетОрганизации_Key: ORG_ACC });
  expect(body.writeWith.rest.body).toMatchObject({ СчетОрганизации_Key: ORG_ACC });
  // The breakdown from the verified invoice is still there.
  const rows = body.writeWith.args.tables?.[SECTION] as Row[];
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ СчетНаОплату_Key: INV, СуммаПлатежа: 1500 });
  // The suggestion is marked with its source and stays changeable.
  const hint = body.fieldOptions.find(
    (o) => o.source === "verified_basis" && o.value === ORG_ACC,
  );
  expect(hint?.path).toContain("СчетОрганизации");
  expect(hint?.label).toContain("основани");
  // Alternatives are preserved, the choice is not forced.
  const entry = body.fields.find((f) => f.field === "bank_account");
  expect(entry?.status).toBe("default");
  expect(entry?.guid).toBe(ORG_ACC);
  expect(entry?.candidates.map((c) => (c as Row).guid)).toEqual(
    expect.arrayContaining([ORG_ACC, ALT_ACC]),
  );
  expect(body.fieldValues.some((v) => v.path === hint?.path)).toBe(true);
  expect(body.notes.some((n) => n.includes("Уточните другой счёт"))).toBe(true);
  // The payment itself is not claimed to have happened.
  expect(res.body).toMatchObject({
    linkedPaymentCheck: expect.objectContaining({ settlementVerified: false }),
  });
});

it("suggests our account for an incoming payment without touching the counterparty account", async () => {
  const { prepare, invoiceSet } = fixture({
    direction: "in",
    invoiceExtra: unitOf(ALT_ACC),
    counterpartyAccount: true,
  });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as { writeWith: { args: Row; rest: { body: Row } } };
  expect(body.writeWith.args.fields).toMatchObject({ СчетОрганизации_Key: ALT_ACC });
  expect(body.writeWith.args.fields).not.toHaveProperty("СчетКонтрагента_Key");
  expect(body.writeWith.rest.body).not.toHaveProperty("СчетКонтрагента_Key");
});

it("never overrides an explicit account", async () => {
  const { prepare, invoiceSet } = fixture({ invoiceExtra: unitOf(ORG_ACC) });
  const res = await prepare(fullDraft(invoiceSet, { СчетОрганизации_Key: ALT_ACC }));
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as {
    writeWith: { args: Row };
    fieldOptions: Array<{ source: string; value: string }>;
  };
  expect(body.writeWith.args.fields).toMatchObject({ СчетОрганизации_Key: ALT_ACC });
  expect(
    body.fieldOptions.filter((o) => o.source === "verified_basis").map((o) => o.value),
  ).not.toContain(ORG_ACC);
});

it.each([
  ["foreign", { Ref_Key: FOREIGN_ACC, Owner: FOREIGN_ORG, Owner_Type: ORG_TYPE, DeletionMark: false }],
  [
    "closed",
    {
      Ref_Key: CLOSED_ACC,
      Owner: ORG,
      Owner_Type: ORG_TYPE,
      DeletionMark: false,
      ДатаЗакрытия: "2026-01-01T00:00:00",
    },
  ],
  [
    "wrong currency",
    {
      Ref_Key: USD_ACC,
      Owner: ORG,
      Owner_Type: ORG_TYPE,
      DeletionMark: false,
      ВалютаДенежныхСредств_Key: USD,
    },
  ],
])("does not suggest an unverified (%s) structural unit", async (_name, card) => {
  const { prepare, invoiceSet } = fixture({
    invoiceExtra: unitOf(String(card.Ref_Key)),
    bankAccounts: [{ Description: "Сомнительный", ...card }],
  });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as {
    writeWith: { args: Row };
    fieldOptions: Array<{ source: string; value: string }>;
  };
  expect(body.writeWith.args.fields).not.toHaveProperty("СчетОрганизации_Key");
  expect(
    body.fieldOptions.filter((o) => o.source === "verified_basis").map((o) => o.value),
  ).not.toContain(card.Ref_Key);
});

it("does not suggest a cash desk structural unit", async () => {
  const { prepare, invoiceSet } = fixture({
    invoiceExtra: unitOf(CASHBOX, "StandardODATA.Catalog_Кассы"),
  });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as {
    writeWith: { args: Row };
    fieldOptions: Array<{ source: string; value: string }>;
  };
  expect(body.writeWith.args.fields).not.toHaveProperty("СчетОрганизации_Key");
  expect(body.fieldOptions.some((o) => o.source === "verified_basis" && o.value === CASHBOX)).toBe(
    false,
  );
});

it("blocks a deleted contract instead of copying it, offering confirmed ones", async () => {
  const { prepare, invoiceSet } = fixture({
    invoiceExtra: { ...unitOf(ORG_ACC), ДоговорКонтрагента_Key: DELETED_CONTRACT },
    contracts: [
      {
        Ref_Key: DELETED_CONTRACT,
        Description: "Удалённый",
        Owner_Key: BUYER,
        Организация_Key: ORG,
        ВидДоговора: "СПоставщиком",
        IsFolder: false,
        DeletionMark: true,
      },
    ],
  });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.body).toMatchObject({ ready: false });
  expect((res.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  const body = res.body as { questions: Array<{ field: string; text: string; options: Array<{ id: string }> }> };
  const q = body.questions.find((x) => x.field === "contract");
  expect(q?.text).toContain("не подтверждён");
  expect(q?.options.map((o) => o.id)).toEqual(expect.arrayContaining([CONTRACT2]));
});

it("shows confirmed contracts when the invoice has none, inventing nothing", async () => {
  const { prepare, invoiceSet } = fixture({
    invoiceExtra: { ...unitOf(ORG_ACC), ДоговорКонтрагента_Key: EMPTY },
  });
  const res = await prepare(fullDraft(invoiceSet));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as {
    writeWith: { args: Row };
    fieldOptions: Array<{ path: string; value: string; source: string }>;
    notes: string[];
  };
  const rows = body.writeWith.args.tables?.[SECTION] as Row[];
  expect(rows).toHaveLength(1);
  expect(rows[0]?.["ДоговорКонтрагента_Key"]).toBeUndefined();
  const option = body.fieldOptions.find(
    (o) => o.value === CONTRACT2 && o.path.includes("ДоговорКонтрагента_Key"),
  );
  expect(option?.path).toBe("/draft/tables/" + SECTION + "/0/ДоговорКонтрагента_Key");
  expect(body.notes.some((n) => n.includes("договор"))).toBe(true);
});
