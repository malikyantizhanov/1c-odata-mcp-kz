import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  BIN,
  BUYER,
  CONTRACT,
  SERVICE,
  SERVICE_NAME,
  baseStore,
  fake1C,
  id,
  type Row,
  type Store,
} from "./support/fake-1c.js";

import { availableVatChoices } from "../src/tools/write-kz.js";

// Exercise the same catalog lookup as the real workflow; only OData is simulated.
vi.mock("../src/tools/write-kz.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/tools/write-kz.js")>();
  return { ...original, availableVatChoices: vi.fn(original.availableVatChoices) };
});
const vatProbe = {
  get calls() {
    return vi.mocked(availableVatChoices).mock.calls.map(([, rates]) => rates);
  },
};

const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const errText = (r: CallToolResult) => JSON.stringify(r.content);

const VAT16A = id(9);
const VAT16B = id(12);
const VAT12 = id(13);
const VAT12B = id(14);
const VAT_DELETED = id(15);
const SALE_SET = "Document_РеализацияТоваровУслуг";

/** Плательщик НДС с раздвоённой «16%»: два активных варианта, один удалённый, «12%» в двух написаниях. */
function payerStore(): Store {
  const store = baseStore();
  store["Catalog_Организации"]![0]!["НомерСвидетельстваПоНДС"] = "0012345";
  store["Catalog_СтавкиНДС"] = [
    { Ref_Key: VAT16A, Description: "16%", DeletionMark: false },
    { Ref_Key: VAT16B, Description: "16%", DeletionMark: false },
    { Ref_Key: VAT12, Description: "12%", DeletionMark: false },
    { Ref_Key: VAT12B, Description: "НДС 12%", DeletionMark: false },
    { Ref_Key: id(10), Description: "без НДС", DeletionMark: false },
    { Ref_Key: VAT_DELETED, Description: "16%", DeletionMark: true },
  ];
  return store;
}

function useVat(): void {
  vi.mocked(availableVatChoices).mockClear();
}

const LINES_16B = [
  { name: SERVICE_NAME, quantity: 1, price: 1160, kind: "service", vatRate: "16%", vatRateRef: VAT16B },
];

describe("quick_invoice: явный vatRateRef", () => {
  it("две активные «16%»: явная ссылка выбирает указанную и видна в preview", async () => {
    const store = payerStore();
    useVat();
    const f = fake1C({ store });
    const args = { buyer: BIN, date: "2026-10-08", lines: LINES_16B, paymentCode: "851" };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({
      ready: true,
      lines: [{ vatRate: "16%", vatRateRef: VAT16B, vat: 160 }],
      totals: { sum: 1160, vat: 160, total: 1160, withVat: true },
    });
    expect(vatProbe.calls).toEqual([["16%"]]);

    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true, invoice: { posted: false, total: 1160 } });
    const body = f.posts.find((p) => p.set === "Document_СчетНаОплатуПокупателю")!.body;
    expect((body["Услуги"] as Row[])[0]).toMatchObject({ СтавкаНДС_Key: VAT16B, СуммаНДС: 160 });
    expect(readFileSync(out["pdf"].path).subarray(0, 4).toString()).toBe("%PDF");
  });

  it("один процент с разными ref в двух строках: каждая хранит свою ссылку", async () => {
    const store = payerStore();
    useVat();
    const f = fake1C({ store });
    const args = {
      buyer: BIN,
      date: "2026-10-08",
      lines: [
        { ref: SERVICE, quantity: 1, price: 1160, kind: "service", vatRate: "16%", vatRateRef: VAT16A },
        {
          name: "Разработка сайта",
          quantity: 1,
          price: 2320,
          kind: "service",
          vatRate: "16%",
          vatRateRef: VAT16B,
        },
      ],
    };
    const plan = sc(await f.quick(args));
    expect(plan).toMatchObject({
      ready: true,
      lines: [{ vatRateRef: VAT16A }, { vatRateRef: VAT16B }],
    });
    const out = sc(await f.quick({ ...args, confirm: true, operationId: plan["operationId"] }));
    expect(out).toMatchObject({ created: true });
    const rows = f.posts.find((p) => p.set === "Document_СчетНаОплатуПокупателю")!.body["Услуги"] as Row[];
    expect(rows[0]).toMatchObject({ СтавкаНДС_Key: VAT16A });
    expect(rows[1]).toMatchObject({ СтавкаНДС_Key: VAT16B });
  });

  it("ссылка на чужой процент и на удалённую ставку — ошибка, подмены нет", async () => {
    const store = payerStore();
    useVat();
    const f = fake1C({ store });
    const base = { buyer: BIN, date: "2026-10-08" };
    for (const lines of [
      [{ name: SERVICE_NAME, price: 100, kind: "service", vatRate: "12%", vatRateRef: VAT16B }],
      [{ name: SERVICE_NAME, price: 100, kind: "service", vatRate: "16%", vatRateRef: VAT12 }],
      [{ name: SERVICE_NAME, price: 100, kind: "service", vatRate: "16%", vatRateRef: VAT_DELETED }],
    ]) {
      const res = await f.quick({ ...base, lines });
      expect(res.isError, JSON.stringify(lines)).toBe(true);
      expect(errText(res)).toMatch(/не найден среди действующих ставок НДС/);
    }
    expect(f.posts).toEqual([]);
  });

  it("пустой и не-GUID vatRateRef — ошибка валидации", async () => {
    const store = payerStore();
    useVat();
    const f = fake1C({ store });
    for (const vatRateRef of ["", "   ", "not-a-guid", "00000000-0000-0000-0000-000000000000"]) {
      const res = await f.quick({
        buyer: BIN,
        date: "2026-10-08",
        lines: [{ name: SERVICE_NAME, price: 100, kind: "service", vatRate: "16%", vatRateRef }],
      });
      expect(res.isError, vatRateRef || "<empty>").toBe(true);
      expect(errText(res)).toMatch(/vatRateRef/);
    }
    expect(f.posts).toEqual([]);
  });

  it("ссылка без процента: ставка — из справочника, а не 16% по умолчанию", async () => {
    const store = payerStore();
    useVat();
    const f = fake1C({ store });
    const plan = sc(
      await f.quick({
        buyer: BIN,
        date: "2026-10-08",
        lines: [{ name: SERVICE_NAME, quantity: 1, price: 1120, kind: "service", vatRateRef: VAT12B }],
      }),
    );
    expect(plan).toMatchObject({
      ready: true,
      lines: [{ vatRate: "12%", vatRateRef: VAT12B, vat: 120 }],
    });
    expect((plan["notes"] as string[]).join(" ")).not.toMatch(/не задана/);
    // Ссылка без процента читает все коды ставок, а не гадает один.
    expect(vatProbe.calls).toHaveLength(1);
    expect([...vatProbe.calls[0]!].sort()).toEqual(["0%", "10%", "12%", "16%", "5%", "без НДС"].sort());
  });

  it("неплательщик со ссылкой без процента: 16% не подменяется, ставка — из базы", async () => {
    const store = baseStore();
    store["Catalog_СтавкиНДС"] = [
      { Ref_Key: VAT12, Description: "12%", DeletionMark: false },
      { Ref_Key: id(10), Description: "без НДС", DeletionMark: false },
    ];
    useVat();
    const f = fake1C({ store });
    const plan = sc(
      await f.quick({
        buyer: BIN,
        date: "2026-10-08",
        lines: [{ name: SERVICE_NAME, quantity: 1, price: 1120, kind: "service", vatRateRef: VAT12 }],
      }),
    );
    expect(plan).toMatchObject({
      ready: true,
      lines: [{ vatRate: "12%", vatRateRef: VAT12 }],
      totals: { withVat: true },
    });
    expect((plan["notes"] as string[]).join(" ")).toMatch(/не плательщик/);
  });

  it("без выбора: неоднозначность сохраняется, дополнительной выборки нет", async () => {
    const store = payerStore();
    useVat();
    const f = fake1C({ store });
    const res = await f.quick({
      buyer: BIN,
      date: "2026-10-08",
      lines: [{ name: SERVICE_NAME, price: 1160, kind: "service", vatRate: "16%" }],
    });
    expect(res.isError).toBe(true);
    expect(errText(res)).toMatch(/Несколько действующих ставок НДС/);
    expect(vatProbe.calls).toEqual([]);
  });

  it("без выбора: обычный preview без поля vatRateRef", async () => {
    const store = baseStore();
    useVat();
    const f = fake1C({ store });
    const plan = sc(
      await f.quick({
        buyer: BIN,
        date: "2026-10-08",
        lines: [{ name: SERVICE_NAME, price: 100, kind: "service" }],
      }),
    );
    expect(plan).toMatchObject({ ready: true, lines: [{ vatRate: "без НДС" }] });
    expect(plan["lines"][0]).not.toHaveProperty("vatRateRef");
    expect(vatProbe.calls).toEqual([]);
  });
});

describe("quick_sale: явный vatRateRef", () => {
  const saleStore = (): Store => {
    const store = payerStore();
    store[SALE_SET] = [];
    return store;
  };

  it("прямой режим: ссылка строки попадает в строки, preview и созданный документ", async () => {
    const store = saleStore();
    useVat();
    const f = fake1C({ store });
    const args = {
      buyer: BUYER,
      contract: CONTRACT,
      date: "2026-10-08",
      lines: [
        { ref: SERVICE, quantity: 1, price: 1160, kind: "service", vatRate: "16%", vatRateRef: VAT16B },
      ],
      print: "none",
    };
    const plan = sc(await f.call("write.sales.quick_sale", args));
    expect(plan).toMatchObject({
      ready: true,
      mode: "без основания",
      lines: [{ vatRateRef: VAT16B }],
    });
    const out = sc(
      await f.call("write.sales.quick_sale", { ...args, confirm: true, operationId: plan["operationId"] }),
    );
    expect(out).toMatchObject({ created: true });
    const body = f.posts.find((p) => p.set === SALE_SET)!.body;
    expect((body["Услуги"] as Row[])[0]).toMatchObject({ СтавкаНДС_Key: VAT16B, СуммаНДС: 160 });
  });

  it("ручная ссылка только второй строки не переносится на первую при группировке", async () => {
    const store = saleStore();
    useVat();
    const f = fake1C({ store });
    const result = sc(
      await f.call("write.sales.quick_sale", {
        buyer: BUYER,
        contract: CONTRACT,
        date: "2026-10-08",
        print: "none",
        lines: [
          { ref: SERVICE, quantity: 1, price: 500, kind: "service", vatRate: "без НДС" },
          { ref: SERVICE, quantity: 1, price: 1160, kind: "service", vatRate: "16%", vatRateRef: VAT16B },
        ],
      }),
    );
    expect(result.ready).toBe(true);
    expect(result.lines[0]).not.toHaveProperty("vatRateRef");
    expect(result.lines[1]).toMatchObject({ vatRateRef: VAT16B });
  });

  it("прямой режим без выбора: поле vatRateRef в preview отсутствует", async () => {
    const store = baseStore();
    store[SALE_SET] = [];
    useVat();
    const f = fake1C({ store });
    const plan = sc(
      await f.call("write.sales.quick_sale", {
        buyer: BUYER,
        contract: CONTRACT,
        date: "2026-10-08",
        lines: [{ ref: SERVICE, quantity: 1, price: 100, kind: "service" }],
        print: "none",
      }),
    );
    expect(plan).toMatchObject({ ready: true, mode: "без основания" });
    for (const line of plan["lines"] as Row[]) expect(line).not.toHaveProperty("vatRateRef");
    expect(vatProbe.calls).toEqual([]);
  });
});

it("расчёт в предпросмотре учитывает точные половины сотой", async () => {
  const store = baseStore();
  const f = fake1C({ store });
  const plan = sc(
    await f.call("write.sales.quick_invoice", {
      buyer: BUYER,
      date: "2026-10-08",
      lines: [
        { name: SERVICE_NAME, quantity: 1, price: 1.005 },
        { name: SERVICE_NAME, quantity: 1.25, price: 2.34 },
      ],
    }),
  );
  expect(plan).toMatchObject({ ready: true, lines: [{ sum: 1.01 }, { sum: 2.93 }] });
});
