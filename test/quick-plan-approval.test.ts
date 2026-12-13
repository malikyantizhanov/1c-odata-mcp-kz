import { expect, it, vi } from "vitest";
import {
  BUYER,
  CONTRACT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  VAT_NONE,
  baseStore,
  fake1C,
  id,
  type Row,
} from "./support/fake-1c.js";
import { ODataError } from "../src/odata/errors.js";
const sale = "write.sales.quick_sale";
const bill = "write.sales.quick_invoice";
const invoices = "Document_СчетНаОплатуПокупателю";
const sales = "Document_РеализацияТоваровУслуг";
const basis = id(703);
const input = {
  buyer: BUYER,
  date: "2026-10-08",
  lines: [{ name: SERVICE_NAME, quantity: 1, price: 47, kind: "service" }],
};
const invoice = (Ref_Key: string) => ({
  Ref_Key,
  Number: "00000000006",
  Date: "2026-10-08T12:00:00",
  Posted: false,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CONTRACT,
  СуммаДокумента: 47,
  Услуги: [
    {
      LineNumber: 1,
      Номенклатура_Key: SERVICE,
      Содержание: SERVICE_NAME,
      Количество: 1,
      Цена: 47,
      Сумма: 47,
      СтавкаНДС_Key: VAT_NONE,
      СуммаНДС: 0,
    },
  ],
  Товары: [],
});
it.each(["buyer-bin", "bank-number", "contract-number", "line-ref", "duplicate", "same"])(
  "quick invoice rechecks %s",
  async (mode) => {
    const f = fake1C({ printOnCreate: false });
    const first = await f.call(bill, input);
    expect(first.structuredContent?.ready, JSON.stringify(first.content)).toBe(true);
    const shown = first.structuredContent!;
    if (mode === "buyer-bin") f.store.Catalog_Контрагенты![0]!.ИдентификационныйКодЛичности = "9".repeat(12);
    if (mode === "bank-number") f.store.Catalog_БанковскиеСчета![0]!.НомерСчета = "TEST-BANK-02";
    if (mode === "contract-number") f.store.Catalog_ДоговорыКонтрагентов![0]!.НомерДоговора = "R-200";
    if (mode === "line-ref") f.store.Catalog_Номенклатура![0]!.Ref_Key = id(999);
    if (mode === "duplicate") f.store[invoices]!.push(invoice(basis));
    const fresh = await f.call(bill, input);
    expect(fresh.structuredContent?.ready, JSON.stringify(fresh.content)).toBe(true);
    const visible = (r: Row) => [r.buyer, r.bankAccount, r.contract, r.lines, r.possibleDuplicates];
    if (mode !== "same")
      expect(visible(fresh.structuredContent!), JSON.stringify(visible(shown))).not.toEqual(visible(shown));
    const r = await f.call(bill, { ...input, operationId: shown.operationId, confirm: true });
    if (mode === "same") expect(r.structuredContent?.created, JSON.stringify(r.content)).toBe(true);
    else
      expect(
        f.posts.map((p) => p.set),
        JSON.stringify(r.structuredContent),
      ).toEqual([]);
  },
);
it.each(["new-by-number", "renumber-by-ref", "new-sale", "same"])("quick sale basis %s", async (mode) => {
  const store = baseStore();
  const source = invoice(basis);
  store[invoices] = [source];
  store[sales] = [];
  const f = fake1C({ store, printOnCreate: false });
  const params = {
    basis: mode === "new-by-number" ? "6" : basis,
    basisDate: "2026-10-08",
    date: "2026-10-08",
  };
  const first = await f.call(sale, params);
  expect(first.structuredContent?.ready, JSON.stringify(first.content)).toBe(true);
  const shown = first.structuredContent!;
  if (mode === "new-by-number" || mode === "renumber-by-ref") source.Number = "00000000009";
  if (mode === "new-by-number") store[invoices]!.push(invoice(id(712)));
  if (mode === "new-sale")
    store[sales]!.push({
      ...invoice(id(605)),
      ДокументОснование: basis,
      ДокументОснование_Type: "StandardODATA." + invoices,
    });
  const fresh = await f.call(sale, params);
  expect(fresh.structuredContent?.ready, JSON.stringify(fresh.content)).toBe(true);
  if (mode === "new-sale")
    expect(fresh.structuredContent!.possibleDuplicates).toMatchObject([{ reason: "same_basis" }]);
  if (mode === "new-by-number") expect(fresh.structuredContent!.basis).toMatchObject({ ref: id(712) });
  if (mode === "renumber-by-ref") expect(fresh.structuredContent!.basis).toMatchObject({ number: "9" });
  const r = await f.call(sale, { ...params, operationId: shown.operationId, confirm: true });
  if (mode === "same") expect(r.structuredContent?.created, JSON.stringify(r.content)).toBe(true);
  else
    expect(
      f.posts.map((p) => p.set),
      JSON.stringify(r.structuredContent),
    ).toEqual([]);
});
it("group conflict retains differing fields and target on repeat and status", async () => {
  const f = fake1C({ printOnCreate: false });
  const plan = await f.call(bill, input);
  const operationId = plan.structuredContent!.operationId;
  const http = vi.mocked(f.conn.client.request);
  const send = http.getMockImplementation()!;
  http.mockImplementation(async (...req) => {
    const out = await send(...req);
    if (req[1] === "POST") {
      f.store[invoices]!.at(-1)!.СуммаДокумента = 999;
      throw new ODataError({ kind: "timeout", message: "lost" });
    }
    return out;
  });
  const confirm = () => f.call(bill, { ...input, operationId, confirm: true });
  const results = [await confirm(), await confirm(), await f.call("write.operation.status", { operationId })];
  expect(f.posts).toHaveLength(1);
  const step = String(
    (await f.conn.client.operationEntry(String(operationId)))!.operationSteps![0]!.operationId,
  );
  const child = await f.call("write.operation.status", { operationId: step });
  const facts = {
    outcome: "creation_conflict",
    unknown: true,
    targetRef: f.posts[0]!.body.Ref_Key,
    differingFields: ["СуммаДокумента"],
  };
  expect(child.structuredContent).toMatchObject(facts);
  for (const r of results) {
    expect(r.isError, JSON.stringify(r.content)).toBe(true);
    expect.soft(r.structuredContent).toMatchObject(facts);
  }
});
