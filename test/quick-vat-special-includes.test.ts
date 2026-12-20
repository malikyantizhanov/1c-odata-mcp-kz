import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  BIN,
  BUYER,
  CONTRACT,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  baseStore,
  fake1C,
  id,
} from "./support/fake-1c.js";

/**
 * Явный sumIncludesVat при чисто спецрежимных строках («без НДС - не РК»).
 * Синтетика: спецрежим — нулевая ставка не из цены (УчитыватьНДС=true, СуммаНДС 0, точный ключ),
 * но 9 из 15 реальных реализаций на этом режиме несут СуммаВключаетНДС=true. Без явного выбора
 * оставляем false (как в проведённых 1С-документах), явное решение пользователя сохраняем как есть.
 */

const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const errText = (r: CallToolResult) => JSON.stringify(r.content);
type Row = Record<string, unknown>;

const VAT16 = id(501);
const VAT_NON_RK = id(507);
const SPECIAL = "без НДС - не РК";
const INVOICE = id(530);
const SALE_SET = "Document_РеализацияТоваровУслуг";
const INVOICE_SET = "Document_СчетНаОплатуПокупателю";

function specialStore(): ReturnType<typeof baseStore> {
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
      Ref_Key: VAT_NON_RK,
      Description: SPECIAL,
      Ставка: "0",
      МестоРеализацииНеРК: true,
      ДляОсвобожденногоОборота: false,
      DeletionMark: false,
    },
  ];
  store[SALE_SET] = [];
  return store;
}

const line = (over: Row = {}) => ({ name: SERVICE_NAME, quantity: 1, price: 1000, kind: "service", ...over });

describe("quick_invoice: явный sumIncludesVat при чисто спецрежимных строках", () => {
  it("без флага — default false: СуммаВключаетНДС=false, НДС 0, точный ключ, без подсказки", async () => {
    const f = fake1C({ store: specialStore() });
    const args = { buyer: BIN, date: "2026-10-08", lines: [line({ vatRate: SPECIAL })] };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({ ready: true, totals: { withVat: true, vat: 0, total: 1000 } });
    expect((plan["notes"] as string[]).join(" ")).not.toMatch(/По вашему выбору цена включает НДС/);
    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true });
    const body = f.posts.find((p) => p.set === INVOICE_SET)!.body;
    expect(body).toMatchObject({ УчитыватьНДС: true, СуммаВключаетНДС: false, СуммаДокумента: 1000 });
    expect((body["Услуги"] as Row[])[0]).toMatchObject({
      СтавкаНДС_Key: VAT_NON_RK,
      СуммаНДС: 0,
      Сумма: 1000,
    });
  });

  it("явный true — сохраняется: СуммаВключаетНДС=true, НДС 0, точный ключ, подсказка в плане", async () => {
    const f = fake1C({ store: specialStore() });
    const args = {
      buyer: BIN,
      date: "2026-10-08",
      sumIncludesVat: true,
      lines: [line({ vatRate: SPECIAL })],
    };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({ ready: true, totals: { withVat: true, vat: 0, total: 1000 } });
    expect((plan["notes"] as string[]).join(" ")).toMatch(/По вашему выбору цена включает НДС/);
    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true });
    const body = f.posts.find((p) => p.set === INVOICE_SET)!.body;
    expect(body).toMatchObject({ УчитыватьНДС: true, СуммаВключаетНДС: true, СуммаДокумента: 1000 });
    expect((body["Услуги"] as Row[])[0]).toMatchObject({
      СтавкаНДС_Key: VAT_NON_RK,
      СуммаНДС: 0,
      Сумма: 1000,
    });
  });

  it("явный false — сохраняется: СуммаВключаетНДС=false", async () => {
    const f = fake1C({ store: specialStore() });
    const args = {
      buyer: BIN,
      date: "2026-10-08",
      sumIncludesVat: false,
      lines: [line({ vatRate: SPECIAL })],
    };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({ ready: true });
    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true });
    const body = f.posts.find((p) => p.set === INVOICE_SET)!.body;
    expect(body).toMatchObject({ УчитыватьНДС: true, СуммаВключаетНДС: false });
    expect((body["Услуги"] as Row[])[0]).toMatchObject({ СтавкаНДС_Key: VAT_NON_RK, СуммаНДС: 0 });
  });

  it("смешанные строки — прежнее поведение: без флага true (default), явный false — false", async () => {
    const f = fake1C({ store: specialStore() });
    const args = {
      buyer: BIN,
      date: "2026-10-08",
      lines: [line({ vatRate: SPECIAL }), line({ vatRate: "16%" })],
    };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({ ready: true });
    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true });
    expect(f.posts.find((p) => p.set === INVOICE_SET)!.body).toMatchObject({
      УчитыватьНДС: true,
      СуммаВключаетНДС: true,
    });
    const g = fake1C({ store: specialStore() });
    const plan2 = sc(await g.quick({ ...args, sumIncludesVat: false }));
    const out2 = sc(
      await g.quick({ ...args, sumIncludesVat: false, confirm: true, operationId: plan2["operationId"] }),
    );
    expect(out2).toMatchObject({ created: true });
    expect(g.posts.find((p) => p.set === INVOICE_SET)!.body).toMatchObject({ СуммаВключаетНДС: false });
  });

  it("confirm с другим флагом, чем в плане, — отказ без записи, нужен новый план", async () => {
    const f = fake1C({ store: specialStore() });
    const args = { buyer: BIN, date: "2026-10-08", lines: [line({ vatRate: SPECIAL })] };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({ ready: true });
    const bad = await f.quick({
      ...args,
      sumIncludesVat: true,
      confirm: true,
      operationId: plan["operationId"],
    });
    expect(bad.isError).toBe(true);
    expect(errText(bad)).toMatch(/Параметры отличаются/);
    expect(f.posts).toEqual([]);
    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true });
    expect(f.posts.find((p) => p.set === INVOICE_SET)!.body).toMatchObject({ СуммаВключаетНДС: false });
  });
});

describe("quick_sale: явный sumIncludesVat и флаг основания", () => {
  it("напрямую без основания: default false, явный true — true (НДС 0, точный ключ)", async () => {
    const sale = (f: ReturnType<typeof fake1C>, args: Row) => f.call("write.sales.quick_sale", args);
    const base = {
      buyer: BUYER,
      contract: CONTRACT,
      date: "2026-10-08",
      print: "none",
      lines: [{ ref: SERVICE, quantity: 1, price: 1000, kind: "service", vatRate: SPECIAL }],
    };
    const f = fake1C({ store: specialStore() });
    const plan = sc(await sale(f, base));
    expect(plan).toMatchObject({ ready: true, totals: { withVat: true } });
    const out = sc(await sale(f, { ...base, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true });
    expect(f.posts.find((p) => p.set === SALE_SET)!.body).toMatchObject({
      УчитыватьНДС: true,
      СуммаВключаетНДС: false,
    });
    const g = fake1C({ store: specialStore() });
    const plan2 = sc(await sale(g, { ...base, sumIncludesVat: true }));
    expect((plan2["notes"] as string[]).join(" ")).toMatch(/По вашему выбору цена включает НДС/);
    const out2 = sc(
      await sale(g, { ...base, sumIncludesVat: true, confirm: true, operationId: plan2["operationId"] }),
    );
    expect(out2).toMatchObject({ created: true });
    const body = g.posts.find((p) => p.set === SALE_SET)!.body;
    expect(body).toMatchObject({ УчитыватьНДС: true, СуммаВключаетНДС: true });
    expect((body["Услуги"] as Row[])[0]).toMatchObject({ СтавкаНДС_Key: VAT_NON_RK, СуммаНДС: 0 });
  });

  it("на основании счёта: флаг основания true не теряется", async () => {
    const store = specialStore();
    store[INVOICE_SET] = [
      {
        Ref_Key: INVOICE,
        Number: "00000000004",
        Date: "2026-10-07T12:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ДоговорКонтрагента_Key: CONTRACT,
        ВалютаДокумента_Key: KZT,
        КурсВзаиморасчетов: 1,
        КратностьВзаиморасчетов: 1,
        УчитыватьНДС: true,
        СуммаВключаетНДС: true,
        СуммаДокумента: 1000,
        Услуги: [
          {
            LineNumber: 1,
            Номенклатура_Key: SERVICE,
            Содержание: SERVICE_NAME,
            Количество: 1,
            Цена: 1000,
            Сумма: 1000,
            СтавкаНДС_Key: VAT_NON_RK,
            СуммаНДС: 0,
          },
        ],
        Товары: [],
      },
    ];
    const f = fake1C({ store });
    const plan = sc(
      await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-12", print: "none" }),
    );
    expect(plan).toMatchObject({ ready: true });
    const out = sc(
      await f.call("write.sales.quick_sale", {
        basis: INVOICE,
        date: "2026-10-12",
        print: "none",
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(out).toMatchObject({ created: true });
    expect(f.posts.find((p) => p.set === SALE_SET)!.body).toMatchObject({
      УчитыватьНДС: true,
      СуммаВключаетНДС: true,
    });
  });
});

describe("REST создаёт ровно проверенную версию при нулевом НДС", () => {
  for (const [name, set] of [
    ["quick-invoice", INVOICE_SET],
    ["quick-sale", SALE_SET],
  ] as const) {
    for (const flag of [undefined, false, true]) {
      it(name + " · sumIncludesVat=" + String(flag), async () => {
        const f = fake1C({ store: specialStore() });
        const ctx = {
          conn: f.conn,
          channel: "http" as const,
          operations: new MemoryOperationStore(),
          confirm: { configured: true, authorized: true },
          callWriteTool: toolWriteCaller(f.conn),
        };
        const args = {
          buyer: BIN,
          date: "2026-10-09",
          lines: [line({ vatRate: SPECIAL })],
          ...(flag === undefined ? {} : { sumIncludesVat: flag }),
        };
        const r = await dispatch(ctx, { method: "POST", path: "/v1/workflows/" + name, body: args });
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        const obj = r.body as {
          operationId: string;
          card: { summary: { payload: Record<string, unknown> } };
        };
        expect(obj.card.summary.payload).toMatchObject({
          УчитыватьНДС: true,
          СуммаВключаетНДС: flag ?? false,
          Услуги: [{ СтавкаНДС_Key: VAT_NON_RK, СуммаНДС: 0 }],
        });
        expect(f.posts).toHaveLength(0);
        const result = await dispatch(ctx, {
          method: "POST",
          path: "/v1/operations/" + obj.operationId + "/confirm",
        });
        expect(result.status, JSON.stringify(result.body)).toBe(201);
        const docs = f.posts.filter((x) => x.set === set);
        expect(docs).toHaveLength(1);
        expect(docs[0]?.body).toMatchObject({
          УчитыватьНДС: true,
          СуммаВключаетНДС: flag ?? false,
          Услуги: [{ СтавкаНДС_Key: VAT_NON_RK, СуммаНДС: 0 }],
        });
      });
    }
  }
});
