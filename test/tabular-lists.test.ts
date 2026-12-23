import { describe, expect, it, vi } from "vitest";
import type { Connection } from "../src/context.js";
import { getWithTables } from "../src/odata/tabular.js";
import type { MetadataMap } from "../src/types/odata.js";
import { id, orDepth } from "./support/fake-1c.js";

/** Список с табличными частями: шапки и строки — отдельными лёгкими запросами, результат прежний. */

const SALES = "Document_РеализацияТоваровУслуг";
const prop = (name: string, type: string) => ({ name, type, nullable: true });
const entity = (name: string, properties: ReturnType<typeof prop>[]) => ({
  entitySet: name,
  properties,
  navigations: [],
});

function meta(rowSets: string[]): MetadataMap {
  const entities = new Map<string, unknown>([
    [
      SALES,
      entity(SALES, [
        prop("Ref_Key", "Edm.Guid"),
        prop("Number", "Edm.String"),
        prop("Товары", `Collection(StandardODATA.${SALES}_Товары_RowType)`),
        prop("Начисления", `Collection(StandardODATA.${SALES}_Начисления_RowType)`),
      ]),
    ],
    ...rowSets.map((t): [string, unknown] => [
      `${SALES}_${t}`,
      entity(`${SALES}_${t}`, [prop("Ref_Key", "Edm.Guid"), prop("LineNumber", "Edm.Int64")]),
    ]),
  ]);
  return { entities } as unknown as MetadataMap;
}

function setup(rowSets: string[], docs: number, fail?: string) {
  const refs = Array.from({ length: docs }, (_, i) => id(800 + i));
  const paths: string[] = [];
  const limits: unknown[] = [];
  const getCollection = vi.fn(async (path: string, opts: unknown) => {
    const url = decodeURIComponent(path);
    paths.push(url);
    limits.push(opts);
    if (fail && url.startsWith(fail)) throw new Error("таймаут");
    if (url.startsWith(`${SALES}?`))
      return { value: refs.map((r, i) => ({ Ref_Key: r, Number: String(i) })) };
    return {
      value: refs
        .filter((r, i) => url.includes(r) && i !== 1)
        .flatMap((r) => [
          { Ref_Key: r, LineNumber: "10", Цена: 2 },
          { Ref_Key: r, LineNumber: "2", Цена: 1 },
        ]),
    };
  });
  return { conn: { client: { getCollection } } as unknown as Connection, paths, limits, refs };
}

const query = { select: ["Ref_Key", "Number", "Товары", "Начисления"], top: 50 };

describe("список документов с табличными частями", () => {
  it("строки читаются отдельно по ссылкам, по порядку, документ без строк — пустая таблица", async () => {
    const s = setup(["Товары", "Начисления"], 3);
    const page = await getWithTables(s.conn, meta(["Товары", "Начисления"]), SALES, query, {
      attempts: 1,
      timeoutMs: 8000,
      countOnly: new Set(["Начисления"]),
    });
    expect(s.paths).toHaveLength(3);
    expect(s.paths[0]).toContain("$select=Ref_Key,Number&");
    expect(page.value.map((r) => (r["Товары"] as unknown[]).length)).toEqual([2, 0, 2]);
    expect((page.value[0]!["Товары"] as { LineNumber: string }[]).map((l) => l.LineNumber)).toEqual([
      "2",
      "10",
    ]);
    // Персональная таблица — только счёт строк, содержимое не запрошено.
    expect(s.paths.find((p) => p.startsWith(`${SALES}_Начисления`))).toContain("$select=Ref_Key,LineNumber");
    expect(s.limits.every((l) => JSON.stringify(l) === '{"attempts":1,"timeoutMs":8000}')).toBe(true);
  });

  it("много документов — один запрос строк, адрес короче предела 1cfresh, строки не теряются", async () => {
    const s = setup(["Товары"], 90);
    const page = await getWithTables(s.conn, meta(["Товары"]), SALES, { select: ["Ref_Key", "Товары"] });
    expect(s.paths.filter((p) => p.startsWith(`${SALES}_Товары`))).toHaveLength(1);
    expect(page.value.filter((r) => (r["Товары"] as unknown[]).length === 2)).toHaveLength(89);
    expect(Math.max(...s.paths.map((p) => encodeURI(p).length))).toBeLessThan(8000);
  });

  it("не помещается в один адрес — делится по длине, а не по числу документов", async () => {
    const s = setup(["Товары"], 250);
    const page = await getWithTables(s.conn, meta(["Товары"]), SALES, { select: ["Ref_Key", "Товары"] });
    const reads = s.paths.filter((p) => p.startsWith(`${SALES}_Товары`));
    expect(reads).toHaveLength(3);
    expect(Math.max(...reads.map((p) => encodeURI(p).length))).toBeLessThan(8000);
    expect(Math.max(...reads.map((p) => orDepth(p)))).toBeLessThan(12);
    expect(page.value.filter((r) => (r["Товары"] as unknown[]).length === 2)).toHaveLength(249);
  });

  it("набор строк не опубликован — прежний единый запрос", async () => {
    const s = setup([], 2);
    await getWithTables(s.conn, meta([]), SALES, query);
    expect(s.paths).toHaveLength(1);
    expect(s.paths[0]).toContain("$select=Ref_Key,Number,Товары,Начисления");
  });

  it("строки не прочитались — ошибка, а не документ с пустой таблицей", async () => {
    const s = setup(["Товары"], 2, `${SALES}_Товары`);
    await expect(getWithTables(s.conn, meta(["Товары"]), SALES, query)).rejects.toThrow("таймаут");
  });
});
