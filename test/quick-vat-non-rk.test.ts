import { describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { dispatch } from "../src/rest/router.js";
import { connectionToolCaller, toolWriteCaller } from "../src/rest/tool-caller.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { BIN, BUYER, CONTRACT, SERVICE, SERVICE_NAME, baseStore, fake1C, id } from "./support/fake-1c.js";
import { isSpecialNonRkVat, vatPercent } from "../src/tools/write-kz.js";

const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const errText = (r: CallToolResult) => JSON.stringify(r.content);
type Row = Record<string, unknown>;

const VAT16 = id(501);
const VAT12 = id(502);
const VAT10 = id(503);
const VAT5 = id(504);
const VAT0 = id(505);
const VAT_FREE = id(506);
const VAT_NON_RK = id(507);
const SPECIAL = "без НДС - не РК";

/** Семь активных записей, как в реальной базе: проценты — оба флага false; два нулевых режима — разные. */
function rkStore(): ReturnType<typeof baseStore> {
  const store = baseStore();
  store["Catalog_Организации"]![0]!["НомерСвидетельстваПоНДС"] = "0012345";
  store["Catalog_СтавкиНДС"] = [
    {
      Ref_Key: VAT16,
      Description: "16%",
      Ставка: "16",
      МестоРеализацииНеРК: false,
      ДляОсвобожденногоОборота: false,
      DeletionMark: false,
    },
    {
      Ref_Key: VAT12,
      Description: "12%",
      Ставка: "12",
      МестоРеализацииНеРК: false,
      ДляОсвобожденногоОборота: false,
      DeletionMark: false,
    },
    {
      Ref_Key: VAT10,
      Description: "10%",
      Ставка: "10",
      МестоРеализацииНеРК: false,
      ДляОсвобожденногоОборота: false,
      DeletionMark: false,
    },
    {
      Ref_Key: VAT5,
      Description: "5%",
      Ставка: "5",
      МестоРеализацииНеРК: false,
      ДляОсвобожденногоОборота: false,
      DeletionMark: false,
    },
    {
      Ref_Key: VAT0,
      Description: "0%",
      Ставка: "0",
      МестоРеализацииНеРК: false,
      ДляОсвобожденногоОборота: false,
      DeletionMark: false,
    },
    {
      Ref_Key: VAT_FREE,
      Description: "без НДС",
      Ставка: "0",
      МестоРеализацииНеРК: false,
      ДляОсвобожденногоОборота: true,
      DeletionMark: false,
    },
    {
      Ref_Key: VAT_NON_RK,
      Description: SPECIAL,
      Ставка: "0",
      МестоРеализацииНеРК: true,
      ДляОсвобожденногоОборота: false,
      DeletionMark: false,
    },
  ];
  return store;
}

const line = (over: Row = {}) => ({ name: SERVICE_NAME, quantity: 1, price: 1000, kind: "service", ...over });

describe("спецрежим без НДС - не РК: контракт", () => {
  it("хелперы отличают спецрежим от общего без НДС и 0%", () => {
    expect(isSpecialNonRkVat(SPECIAL)).toBe(true);
    expect(isSpecialNonRkVat("без НДС")).toBe(false);
    expect(isSpecialNonRkVat("0%")).toBe(false);
    expect(vatPercent(SPECIAL)).toBe(0);
  });

  it("quick_invoice: явная ставка без ссылки — точный ключ, НДС 0, УчитыватьНДС true, включает false", async () => {
    const f = fake1C({ store: rkStore() });
    const args = { buyer: BIN, date: "2026-10-08", lines: [line({ vatRate: SPECIAL })] };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({
      ready: true,
      lines: [{ vatRate: SPECIAL, vat: 0, sum: 1000 }],
      totals: { sum: 1000, vat: 0, total: 1000, withVat: true },
    });
    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true, invoice: { posted: false, total: 1000 } });
    const body = f.posts.find((p) => p.set === "Document_СчетНаОплатуПокупателю")!.body;
    expect(body).toMatchObject({ УчитыватьНДС: true, СуммаВключаетНДС: false, СуммаДокумента: 1000 });
    expect((body["Услуги"] as Row[])[0]).toMatchObject({
      СтавкаНДС_Key: VAT_NON_RK,
      СуммаНДС: 0,
      Сумма: 1000,
    });
  });

  it("quick_invoice: пара ставка + ссылка на тот же режим пишется точным ключом", async () => {
    const f = fake1C({ store: rkStore() });
    const args = {
      buyer: BIN,
      date: "2026-10-08",
      lines: [line({ vatRate: SPECIAL, vatRateRef: VAT_NON_RK })],
    };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({
      ready: true,
      lines: [{ vatRate: SPECIAL, vatRateRef: VAT_NON_RK, vat: 0 }],
    });
    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true });
    const body = f.posts.find((p) => p.set === "Document_СчетНаОплатуПокупателю")!.body;
    expect((body["Услуги"] as Row[])[0]).toMatchObject({ СтавкаНДС_Key: VAT_NON_RK, СуммаНДС: 0 });
  });

  it("quick_invoice: ссылка без ставки на запись спецрежима определяет режим, а не 16% и не без НДС", async () => {
    const f = fake1C({ store: rkStore() });
    const plan = sc(
      await f.quick({ buyer: BIN, date: "2026-10-08", lines: [line({ vatRateRef: VAT_NON_RK })] }),
    );
    expect(plan).toMatchObject({
      ready: true,
      totals: { withVat: true },
      lines: [{ vatRate: SPECIAL, vatRateRef: VAT_NON_RK, vat: 0 }],
    });
    const out = sc(
      await f.quick({
        buyer: BIN,
        date: "2026-10-08",
        lines: [line({ vatRateRef: VAT_NON_RK })],
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(out).toMatchObject({ created: true, invoice: { posted: false, total: 1000 } });
    const body = f.posts.find((p) => p.set === "Document_СчетНаОплатуПокупателю")!.body;
    expect(body).toMatchObject({ УчитыватьНДС: true, СуммаВключаетНДС: false, СуммаДокумента: 1000 });
    expect((body["Услуги"] as Row[])[0]).toMatchObject({
      СтавкаНДС_Key: VAT_NON_RK,
      СуммаНДС: 0,
      Сумма: 1000,
    });
  });

  it("противоречие ставка/ссылка и дубли спецрежима — ошибка-уточнение, без автоподмены", async () => {
    const f = fake1C({ store: rkStore() });
    const base = { buyer: BIN, date: "2026-10-08" };
    for (const lines of [
      [line({ vatRate: SPECIAL, vatRateRef: VAT16 })],
      [line({ vatRate: SPECIAL, vatRateRef: VAT_FREE })],
      [line({ vatRate: "0%", vatRateRef: VAT_NON_RK })],
      [line({ vatRate: "без НДС", vatRateRef: VAT_NON_RK })],
    ]) {
      const res = await f.quick({ ...base, lines });
      expect(res.isError, JSON.stringify(lines)).toBe(true);
      expect(errText(res)).toMatch(/не найден среди действующих ставок НДС/);
    }
    expect(f.posts).toEqual([]);
    const dup = rkStore();
    dup["Catalog_СтавкиНДС"]!.push({
      Ref_Key: id(508),
      Description: SPECIAL,
      Ставка: "0",
      МестоРеализацииНеРК: true,
      ДляОсвобожденногоОборота: false,
      DeletionMark: false,
    });
    const d = fake1C({ store: dup });
    const res = await d.quick({ ...base, lines: [line({ vatRate: SPECIAL })] });
    expect(res.isError).toBe(true);
    expect(errText(res)).toMatch(/Несколько действующих ставок НДС/);
    expect(d.posts).toEqual([]);
  });

  it("запись с названием спецрежима, но чужими признаками — не вариант", async () => {
    const store = rkStore();
    store["Catalog_СтавкиНДС"] = store["Catalog_СтавкиНДС"]!.map((r) =>
      r["Ref_Key"] === VAT_NON_RK ? { ...r, МестоРеализацииНеРК: false, ДляОсвобожденногоОборота: true } : r,
    );
    const f = fake1C({ store });
    const res = await f.quick({ buyer: BIN, date: "2026-10-08", lines: [line({ vatRate: SPECIAL })] });
    expect(res.isError).toBe(true);
    expect(errText(res)).toMatch(/не найдена в справочнике/);
    expect(f.posts).toEqual([]);
    const res2 = await f.quick({
      buyer: BIN,
      date: "2026-10-08",
      lines: [line({ vatRateRef: VAT_NON_RK })],
    });
    expect(res2.isError).toBe(true);
  });

  it("общее без НДС и 0% не изменились: без НДС — без учёта НДС, 0% — с учётом", async () => {
    const f = fake1C({ store: rkStore() });
    const args = { buyer: BIN, date: "2026-10-08", lines: [line({ vatRate: "без НДС" })] };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({ ready: true, totals: { withVat: false } });
    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true });
    const body = f.posts.find((p) => p.set === "Document_СчетНаОплатуПокупателю")!.body;
    expect(body).toMatchObject({ УчитыватьНДС: false, СуммаВключаетНДС: false });
    expect((body["Услуги"] as Row[])[0]).toMatchObject({ СуммаНДС: 0 });
    expect((body["Услуги"] as Row[])[0]).not.toHaveProperty("СтавкаНДС_Key");
    const g = fake1C({ store: rkStore() });
    const zero = sc(await g.quick({ buyer: BIN, date: "2026-10-08", lines: [line({ vatRate: "0%" })] }));
    expect(zero).toMatchObject({
      ready: true,
      totals: { withVat: true },
      lines: [{ vatRate: "0%", vat: 0 }],
    });
  });

  it("quick_sale напрямую: спецрежим пишется точным ключом с НДС 0", async () => {
    const store = rkStore();
    store["Document_РеализацияТоваровУслуг"] = [];
    const f = fake1C({ store });
    const args = {
      buyer: BUYER,
      contract: CONTRACT,
      date: "2026-10-08",
      print: "none",
      lines: [{ ref: SERVICE, quantity: 1, price: 1000, kind: "service", vatRate: SPECIAL }],
    };
    const plan = sc(await f.call("write.sales.quick_sale", args));
    expect(plan).toMatchObject({ ready: true, mode: "без основания", totals: { withVat: true } });
    const out = sc(
      await f.call("write.sales.quick_sale", { ...args, confirm: true, operationId: plan["operationId"] }),
    );
    expect(out).toMatchObject({ created: true });
    const body = f.posts.find((p) => p.set === "Document_РеализацияТоваровУслуг")!.body;
    expect(body).toMatchObject({ УчитыватьНДС: true, СуммаВключаетНДС: false });
    expect((body["Услуги"] as Row[])[0]).toMatchObject({ СтавкаНДС_Key: VAT_NON_RK, СуммаНДС: 0 });
  });

  it("POST /v1/prepare: явный спецрежим готов, writeWith несёт ставку и ссылку", async () => {
    const f = fake1C({ store: rkStore(), readOnly: true });
    const ctx = {
      channel: "http" as const,
      conn: f.conn,
      callTool: connectionToolCaller(f.conn),
      callWriteTool: toolWriteCaller(f.conn),
      operations: new MemoryOperationStore(),
    };
    const res = await dispatch(ctx, {
      method: "POST",
      path: "/v1/prepare",
      body: {
        target: "quick-invoice",
        organization: f.store["Catalog_Организации"]![0]!["Ref_Key"],
        date: "2026-10-10",
        draft: { buyer: BIN, lines: [{ name: SERVICE_NAME, quantity: 1, price: 1000, vatRate: SPECIAL }] },
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const p = res.body as {
      validationIssues?: unknown[];
      writeWith: { args: { lines: Row[] } };
      lines: Row[];
    };
    expect(p.validationIssues ?? []).toEqual([]);
    expect(p.writeWith.args.lines).toMatchObject([{ vatRate: SPECIAL }]);
    expect(p.lines).toMatchObject([{ vatRate: SPECIAL, status: "found" }]);
    expect(f.posts).toHaveLength(0);
  });
});
