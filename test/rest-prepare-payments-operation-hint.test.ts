import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, KZT, ORG, id, type Row, type Store } from "./support/fake-1c.js";
import { fake1C } from "./support/fake-1c.js";

const OUT = "Document_ПлатежноеПоручениеИсходящее";
const SUP = "Document_СчетНаОплатуПоставщика";

function invoiceRow(set: string, ref: string, amount: number): Row {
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

function paymentProps(_set: string): Array<{ name: string; type?: string }> {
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
  ];
  return names.map((name) => ({
    name,
    ...(name === "Date" ? { type: "Edm.DateTime" } : name === "СуммаДокумента" ? { type: "Edm.Double" } : {}),
  }));
}

function fixture() {
  const store = baseStore();
  store[SUP] = [invoiceRow(SUP, id(210), 1500)];
  store[OUT] = [];
  const entities: Record<string, { properties: Array<{ name: string; type?: string }> }> = {
    [OUT]: { properties: paymentProps(OUT) },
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
      ].map((name) => ({
        name,
        ...(name === "Date"
          ? { type: "Edm.DateTime" }
          : name === "СуммаДокумента"
            ? { type: "Edm.Double" }
            : {}),
      })),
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
          target: "payment-orders-outgoing",
          organization: ORG,
          date: "2026-11-14",
          draft,
        },
      },
    );
  return { prepare };
}

it("hints verified operation and confirms amount when sum already matches basis", async () => {
  const { prepare } = fixture();
  const res = await prepare({
    basisDocument: { id: id(210), entitySet: SUP },
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1500,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const body = res.body as {
    ready: boolean;
    questions: Array<{ field: string; options?: Array<{ id?: string; value?: string }> }>;
    fieldOptions: Array<{ path: string; value: string; source: string; label: string }>;
    writeWith?: unknown;
  };
  expect(body.ready).toBe(false);
  expect(body.writeWith).toBeUndefined();
  const opQuestion = body.questions.find((q) => q.field === "operation");
  expect(opQuestion, JSON.stringify(body.questions)).toBeDefined();
  // Редактируемый шаблон: ожидаемый enum среди прочих, остальные не скрыты.
  const ids = (opQuestion!.options ?? []).map((o) => o.id ?? o.value);
  expect(ids).toContain("ОплатаПоставщику");
  expect(ids.length).toBeGreaterThan(1);
  const opHint = body.fieldOptions.find(
    (o) => o.source === "verified_basis" && o.value === "ОплатаПоставщику",
  );
  expect(opHint, JSON.stringify(body.fieldOptions)).toBeDefined();
  expect(opHint!.path).toContain("ВидОперации");
  expect(opHint!.label).not.toMatch(/НДС/i);
  const amountHints = body.fieldOptions.filter((o) => o.source === "verified_basis" && o.value === "1500.00");
  expect(amountHints.length).toBeGreaterThanOrEqual(1);
  expect(amountHints.every((o) => /amount|сумма/i.test(o.path + " " + o.label))).toBe(true);
  // Явная операция и строки не перезаписаны: готовности нет, вопрос остался.
  expect(body.questions.some((q) => q.field === "operation")).toBe(true);
});

it("does not hint operation when draft sum differs from basis", async () => {
  const { prepare } = fixture();
  const res = await prepare({
    basisDocument: { id: id(210), entitySet: SUP },
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 500,
  });
  const body = res.body as {
    fieldOptions: Array<{ path: string; value: string; source: string }>;
  };
  const opHint = (body.fieldOptions ?? []).find(
    (o) => o.source === "verified_basis" && o.value === "ОплатаПоставщику",
  );
  expect(opHint).toBeUndefined();
});

it("does not hint operation when explicit operation already set", async () => {
  const { prepare } = fixture();
  const res = await prepare({
    basisDocument: { id: id(210), entitySet: SUP },
    Контрагент_Key: BUYER,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1500,
    ВидОперации: "ПеречислениеНалога",
  });
  const body = res.body as {
    fieldOptions: Array<{ path: string; value: string; source: string }>;
  };
  const opHint = (body.fieldOptions ?? []).find(
    (o) => o.source === "verified_basis" && o.value === "ОплатаПоставщику",
  );
  expect(opHint).toBeUndefined();
});

it("checks organization, payer and currency on the verified invoice when the user only sent an amount", async () => {
  const { prepare } = fixture();
  const res = await prepare({ basis: id(210), fields: { СуммаДокумента: 1500 } });
  expect(res.status).toBe(200);
  const b = res.body as { fieldOptions: Array<{ value: string; source: string }> };
  expect(b.fieldOptions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: "ОплатаПоставщику", source: "verified_basis" }),
      expect.objectContaining({ value: "1500.00", source: "verified_basis" }),
    ]),
  );
  expect(res.body).not.toHaveProperty("writeWith");
});

it("never fills the operation for an explicitly conflicting currency", async () => {
  const { prepare } = fixture();
  const res = await prepare({ basis: id(210), currency: id(88), amount: 1500 });
  expect(res.body).not.toHaveProperty("writeWith");
  expect((res.body as Row).fieldOptions ?? []).not.toContainEqual(
    expect.objectContaining({ value: "ОплатаПоставщику", source: "verified_basis" }),
  );
});
