import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "../src/mcp/server.js";
import { parseSort } from "../src/odata/arg-grammar.js";
import { BUYER, CONTRACT, ORG, baseStore, fake1C, id } from "./support/fake-1c.js";

/**
 * Этап 1 плана REST: единая грамматика списков. Синонимы параметров из прода применяются с предупреждением,
 * неизвестный параметр — ошибка unknown_filter (раньше SDK молча выбрасывал ключ и выборка расширялась),
 * сортировка — whitelist, search_documents ходит в 1С с $select.
 */

const PP = "Document_ПлатежноеПоручениеВходящее";
const pp = (n: number, sum: number, posted = true) => ({
  Ref_Key: id(600 + n),
  Number: String(n).padStart(11, "0"),
  Date: `2026-10-${String(10 + n).padStart(2, "0")}T10:00:00`,
  Posted: posted,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  СуммаДокумента: sum,
  НазначениеПлатежа: `Оплата ${n}`,
  ВидОперации: "ОплатаПокупателя",
  Комментарий: "",
});

async function connect() {
  const store = baseStore();
  store[PP] = [pp(1, 100), pp(2, 200), pp(3, 300, false)];
  const f = fake1C({ store });
  const server = createServer({ db: () => f.conn, defaultName: "default" } as never);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "c", version: "0" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { f, call };
}

const sc = (r: CallToolResult) => r.structuredContent as Record<string, unknown>;
const amounts = (r: CallToolResult) => (sc(r)["rows"] as Array<{ amount: number }>).map((x) => x.amount);

describe("search_documents: синонимы и неизвестные параметры", () => {
  it("counterparty, amount, dateFrom/dateTo — применены, в ответе warnings autocorrected", async () => {
    const { call } = await connect();
    const r = await call("read.document.search_documents", {
      entitySet: PP,
      counterparty: BUYER,
      amount: 200,
      dateFrom: "2026-10-01",
      dateTo: "2026-10-31",
    });
    expect(r.isError).toBeFalsy();
    expect(amounts(r)).toEqual([200]);
    expect(sc(r).appliedFilters).toMatchObject({ counterparty: { id: BUYER } });
    const warnings = sc(r)["warnings"] as Array<{ code: string; param: string; to: string }>;
    expect(warnings.map((w) => [w.param, w.to])).toEqual([
      ["amount", "minAmount+maxAmount"],
      ["dateFrom", "from"],
      ["dateTo", "to"],
    ]);
    expect(warnings.every((w) => w.code === "autocorrected")).toBe(true);
  });

  it("русские и 1С-имена: Контрагент_Key, НазначениеПлатежа, проведен", async () => {
    const { call } = await connect();
    const r = await call("read.document.search_documents", {
      entitySet: PP,
      Контрагент_Key: BUYER,
      НазначениеПлатежа: "Оплата",
      проведен: false,
    });
    expect(r.isError).toBeFalsy();
    expect(amounts(r)).toEqual([300]);
  });

  it("неизвестный параметр — unknown_filter со списком допустимых; 1С не вызывается", async () => {
    const { call, f } = await connect();
    const before = f.gets.length;
    const r = await call("read.document.search_documents", { entitySet: PP, vatRate: "16%" });
    expect(r.isError).toBe(true);
    expect(sc(r)["error"]).toMatchObject({
      code: "unknown_filter",
      param: "vatRate",
      useTool: "read.schema.describe_entity",
    });
    expect((sc(r)["error"] as { allowedValues: string[] }).allowedValues).toContain("counterpartyRef");
    expect(f.gets.length).toBe(before);
  });

  it("синоним и канонический параметр спорят — conflicting_params", async () => {
    const { call } = await connect();
    const r = await call("read.document.search_documents", {
      entitySet: PP,
      counterpartyRef: BUYER,
      counterparty: id(77),
    });
    expect(r.isError).toBe(true);
    expect(sc(r)["error"]).toMatchObject({ code: "conflicting_params" });
  });

  it("неприменимый отбор — не тихо: warnings filter_not_applied и unsupportedFilters", async () => {
    const { call } = await connect();
    const r = await call("read.document.search_documents", { entitySet: PP, commentContains: "x" });
    expect(r.isError).toBeFalsy();
    const r2 = await call("read.document.search_documents", {
      entitySet: "Document_СчетНаОплатуПокупателю",
      purposeContains: "x",
    });
    expect(sc(r2)["unsupportedFilters"]).toEqual(["НазначениеПлатежа"]);
    expect(sc(r2)["warnings"]).toEqual([
      expect.objectContaining({ code: "filter_not_applied", param: "purposeContains" }),
    ]);
  });

  it("sort: whitelist, -amount; неизвестное поле — unknown_sort", async () => {
    const { call, f } = await connect();
    const r = await call("read.document.search_documents", { entitySet: PP, sort: "-amount" });
    // подставная 1С $orderby не исполняет — проверяем запрос
    expect(decodeURIComponent(f.gets.at(-1)!)).toContain("$orderby=СуммаДокумента desc,Ref_Key");
    expect(amounts(r)).toHaveLength(3);
    expect(sc(r)["sort"]).toBe("-amount");
    const asc = await call("read.document.search_documents", {
      entitySet: PP,
      orderBy: "СуммаДокумента asc",
    });
    expect(decodeURIComponent(f.gets.at(-1)!)).toContain("$orderby=СуммаДокумента,Ref_Key");
    expect(asc.isError).toBeFalsy();
    const bad = await call("read.document.search_documents", { entitySet: PP, sort: "vat" });
    expect(sc(bad)["error"]).toMatchObject({ code: "unknown_sort", param: "sort" });
  });

  it("$select: в 1С только шапка, нужная ответу (без табличных частей)", async () => {
    const { call, f } = await connect();
    await call("read.document.search_documents", { entitySet: PP, fields: ["НазначениеПлатежа"] });
    const url = decodeURIComponent(f.gets.at(-1)!);
    expect(url).toContain("$select=Ref_Key,Number,Date,Posted,DeletionMark,СуммаДокумента,НазначениеПлатежа");
  });
});

describe("list_catalog: синонимы и неизвестные параметры", () => {
  it("search/Owner_Key/deleted=include → query/owner/includeDeleted", async () => {
    const { call } = await connect();
    const r = await call("read.catalog.list_catalog", {
      entitySet: "Catalog_ДоговорыКонтрагентов",
      Owner_Key: BUYER,
      deleted: "include",
    });
    expect(r.isError).toBeFalsy();
    expect((sc(r)["rows"] as Array<{ ref: string }>).map((x) => x.ref)).toEqual([CONTRACT]);
    expect((sc(r)["warnings"] as Array<{ to: string }>).map((w) => w.to)).toEqual([
      "owner",
      "includeDeleted",
    ]);
  });

  it("неизвестный параметр — unknown_filter", async () => {
    const { call } = await connect();
    const r = await call("read.catalog.list_catalog", { entitySet: "Catalog_Контрагенты", bin: "123" });
    expect(sc(r)["error"]).toMatchObject({ code: "unknown_filter", param: "bin" });
  });

  it("sort=-code", async () => {
    const { call, f } = await connect();
    await call("read.catalog.list_catalog", { entitySet: "Catalog_Номенклатура", sort: "-code" });
    expect(decodeURIComponent(f.gets.at(-1)!)).toContain("$orderby=Code desc,Ref_Key");
  });
});

describe("get_document: fields → $select", () => {
  it("только нужные поля; неизвестное поле — unknown_field", async () => {
    const { call, f } = await connect();
    const r = await call("read.document.get_document", {
      entitySet: PP,
      ref: id(601),
      fields: ["Number", "Posted"],
    });
    expect(r.isError).toBeFalsy();
    const doc = f.gets.map(decodeURIComponent).find((g) => g.startsWith(`${PP}(guid'`));
    expect(doc).toContain("$select=Ref_Key,Number,Posted");
    const bad = await call("read.document.get_document", { entitySet: PP, ref: id(601), fields: ["НДС"] });
    expect(sc(bad)["error"]).toMatchObject({ code: "unknown_field", param: "fields" });
  });
});

describe("parseSort", () => {
  const fields = { date: { field: "Date", aliases: ["дата"] }, number: { field: "Number", aliases: [] } };
  it("по умолчанию и с тай-брейком", () => {
    expect(parseSort(undefined, fields, "-date", "Ref_Key")).toEqual({
      orderby: "Date desc,Ref_Key",
      applied: "-date",
    });
    expect(parseSort("Дата asc, -number", fields, "-date", "Ref_Key").orderby).toBe(
      "Date,Number desc,Ref_Key",
    );
  });
});
