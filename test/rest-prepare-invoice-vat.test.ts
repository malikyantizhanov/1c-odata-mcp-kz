import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

const OUT = "Document_ПлатежноеПоручениеИсходящее";
const SUP = "Document_СчетНаОплатуПоставщика";
const SECTION = "РасшифровкаПлатежа";

function invoiceRow(ref: string, amount: number, vat: number): Row {
  return {
    Ref_Key: ref,
    Number: "Сч-" + ref.slice(-4),
    Date: "2026-10-01T00:00:00",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: amount,
    СуммаНДС: vat,
    Posted: true,
    DeletionMark: false,
  };
}

function fixture(opts: { invoices: Row[] }) {
  const store = baseStore();
  store[SUP] = opts.invoices;
  store[OUT] = [];
  const entities: Record<string, { properties: Array<{ name: string; type?: string }> }> = {
    [OUT]: {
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
        SECTION,
      ].map((name) => ({
        name,
        ...(name === "Date"
          ? { type: "Edm.DateTime" }
          : name === "СуммаДокумента"
            ? { type: "Edm.Double" }
            : name === SECTION
              ? { type: `Collection(StandardODATA.${OUT}_${SECTION}_RowType)` }
              : {}),
      })),
    },
    [SUP]: {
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
        "СуммаНДС",
      ].map((name) => ({
        name,
        ...(name === "Date"
          ? { type: "Edm.DateTime" }
          : name === "СуммаДокумента" || name === "СуммаНДС"
            ? { type: "Edm.Double" }
            : {}),
      })),
    },
  };
  (entities as Record<string, { properties: Array<{ name: string; type?: string }>; navigations?: unknown }>)[
    OUT + "_" + SECTION
  ] = {
    properties: [
      { name: "СчетНаОплату_Key" },
      { name: "ДоговорКонтрагента_Key" },
      { name: "СуммаПлатежа", type: "Edm.Double" },
      { name: "СуммаНДС", type: "Edm.Double" },
    ],
    navigations: [
      { name: "СчетНаОплату", toType: "StandardODATA." + SUP, collection: false },
      { name: "ДоговорКонтрагента", toType: "StandardODATA.Catalog_ДоговорыКонтрагентов", collection: false },
    ],
  };
  const f = fake1C({ store: store as Store, entities: entities as never });
  const prepare = (draft: Record<string, unknown>) =>
    dispatch(
      { conn: f.conn, channel: "http" },
      {
        method: "POST",
        path: "/v1/prepare",
        body: {
          target: "payment-orders-outgoing",
          organization: ORG,
          date: "2026-11-14",
          draft,
        },
      },
    );
  return { f, prepare };
}

const fullDraft = (amount = 1500) => ({
  basisDocument: { id: id(210), entitySet: SUP },
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  ВидОперации: "ОплатаПоставщику",
  СуммаДокумента: amount,
});

it("не копирует НДС счёта в строку, а даёт справочный вариант", async () => {
  const { f, prepare } = fixture({ invoices: [invoiceRow(id(210), 1500, 180)] });
  const res = await prepare(fullDraft());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as {
    writeWith: { args: { tables?: Record<string, Row[]> } };
    fieldOptions: Array<{ path: string; value: string; label: string; source: string }>;
    questions: Array<{ field: string; text: string }>;
    notes: string[];
  };
  const rows = body.writeWith.args.tables?.[SECTION] ?? [];
  expect(rows).toHaveLength(1);
  // Существо платежа не тронуто: ссылка, договор и сумма — да; НДС — нет.
  expect(rows[0]).toMatchObject({ СчетНаОплату_Key: id(210), СуммаПлатежа: 1500 });
  expect(rows[0]).not.toHaveProperty("СуммаНДС");
  expect(rows[0]).not.toHaveProperty("СтавкаНДС_Key");
  // Контекстный вариант — только сумма, со честной подписью.
  const vatHints = body.fieldOptions.filter((o) => o.path.endsWith("СуммаНДС"));
  expect(vatHints).toHaveLength(1);
  expect(vatHints[0]).toMatchObject({
    path: "/draft/tables/" + SECTION + "/0/СуммаНДС",
    value: "180.00",
    source: "verified_basis",
  });
  expect(vatHints[0]!.label).toMatch(/сч[её]т/i);
  // Нет блокировок и вопросов про НДС.
  expect(body.questions.map((q) => q.field)).not.toContain("vat_amount");
  expect(body.notes.join("\n")).toMatch(/не значение строки платежа/);
  expect(f.posts).toHaveLength(0);
});

it("частичный платёж: значение счёта не предлагается, причина объяснена", async () => {
  const { prepare } = fixture({ invoices: [invoiceRow(id(210), 1500, 180)] });
  const res = await prepare(fullDraft(500));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as {
    writeWith: { args: { tables?: Record<string, Row[]> } };
    fieldOptions: Array<{ path: string; value: string; source: string }>;
    notes: string[];
  };
  const rows = body.writeWith.args.tables?.[SECTION] ?? [];
  expect(rows[0]).toMatchObject({ СуммаПлатежа: 500 });
  expect(rows[0]).not.toHaveProperty("СуммаНДС");
  expect(body.fieldOptions.filter((o) => o.path.endsWith("СуммаНДС"))).toEqual([]);
  expect(body.notes.join("\n")).toMatch(/частичн/);
});

it("недоказанный НДС счёта: тишина без подсказок и блоков", async () => {
  const { prepare } = fixture({ invoices: [{ ...invoiceRow(id(210), 1500, 180), СуммаНДС: undefined }] });
  const res = await prepare(fullDraft());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ready: true });
  const body = res.body as {
    fieldOptions: Array<{ path: string; source: string }>;
    questions: Array<{ field: string }>;
  };
  expect(body.fieldOptions.filter((o) => o.path.endsWith("СуммаНДС"))).toEqual([]);
  expect(body.questions.map((q) => q.field)).not.toContain("vat_amount");
});
