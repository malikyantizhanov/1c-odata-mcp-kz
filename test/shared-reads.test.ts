import { afterEach, describe, expect, it, vi } from "vitest";
import { checkDocumentReferences } from "../src/core/preview-summary.js";
import type { WritePlan } from "../src/core/engine.js";
import type { Connection } from "../src/context.js";
import { ODataClient } from "../src/odata/client.js";
import { forgetReads, withReadScope, withSharedReads } from "../src/odata/read-scope.js";
import { pointOf } from "../src/odata/ref-reads.js";
import { fake1C } from "./support/fake-1c.js";

/** Проверка ссылок перед записью: справочники читаются вместе, а соседние документы пачки не читают их заново. */

const DOC = "Document_Проверка";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SETS = ["Catalog_Организации", "Catalog_Контрагенты", "Catalog_Валюты"] as const;
const FIELDS = ["Организация", "Контрагент", "ВалютаДокумента"];

function base() {
  const { conn } = fake1C({ store: {} });
  const paths: string[] = [];
  const marked = new Set<string>();
  const load = { now: 0, peak: 0 };
  const prop = (name: string, type = "Edm.String") => ({ name, type });
  const entities = new Map<string, unknown>(
    SETS.map((set) => [
      set,
      { name: set, properties: ["Ref_Key", "DeletionMark", "IsFolder", "Description"].map((f) => prop(f)) },
    ]),
  );
  entities.set(DOC, {
    name: DOC,
    properties: FIELDS.map((f) => prop(`${f}_Key`, "Edm.Guid")),
    navigation: [],
  });
  vi.spyOn(conn, "getMetadata").mockResolvedValue({ entities } as never);
  vi.spyOn(conn.client, "request").mockImplementation((async (path: string) => {
    paths.push(decodeURIComponent(path));
    load.peak = Math.max(load.peak, ++load.now);
    await new Promise((resolve) => setTimeout(resolve, 15));
    load.now--;
    const point = pointOf(path);
    if (!point) return {};
    return {
      value: point.refs.map((ref) => ({
        Ref_Key: ref,
        DeletionMark: marked.has(ref),
        IsFolder: false,
        Description: "Имя",
      })),
    };
  }) as ODataClient["request"]);
  return { conn: conn as Connection, paths, marked, load };
}

const plan = (party: number) =>
  ({
    kind: "create",
    entitySet: DOC,
    payload: { Организация_Key: id(1), Контрагент_Key: id(party), ВалютаДокумента_Key: id(3) },
  }) as unknown as WritePlan;

afterEach(() => vi.useRealTimers());

describe("проверка ссылок перед записью", () => {
  it("справочники одного документа читаются одновременно, названия — тем же запросом", async () => {
    const { conn, paths, load } = base();
    expect(await checkDocumentReferences(conn, plan(2), { labels: true })).toBeUndefined();
    expect(paths).toHaveLength(SETS.length);
    expect(load.peak).toBe(SETS.length);
    expect(paths.every((p) => p.includes("DeletionMark") && p.includes("Description"))).toBe(true);
  });

  it("соседний документ пачки читает только своего контрагента", async () => {
    const { conn, paths } = base();
    const check = (party: number) =>
      withSharedReads(conn.client, () => checkDocumentReferences(conn, plan(party)));
    await check(2);
    const first = paths.length;
    await Promise.all([check(4), check(2)]);
    expect(first).toBe(SETS.length);
    expect(paths.slice(first)).toHaveLength(1);
    expect(paths.at(-1)).toContain(id(4));
  });

  it("пометка на удаление видна свежему чтению, а общее чтение забывается через полминуты", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { conn, marked } = base();
    const check = () => checkDocumentReferences(conn, plan(2));
    expect(await withSharedReads(conn.client, check)).toBeUndefined();
    marked.add(id(2));
    expect(await withSharedReads(conn.client, check)).toBeUndefined();
    expect((await withReadScope(conn.client, check)).value).toMatchObject({
      kind: "deleted",
      target: SETS[1],
    });
    vi.advanceTimersByTime(30_001);
    expect(await withSharedReads(conn.client, check)).toMatchObject({ kind: "deleted", target: SETS[1] });
  });

  it("запись справочника через это подключение сбрасывает общие чтения", async () => {
    const { conn, marked } = base();
    const check = () => withSharedReads(conn.client, () => checkDocumentReferences(conn, plan(2)));
    await check();
    marked.add(id(2));
    forgetReads(conn.client, "Catalog_Контрагенты");
    expect(await check()).toMatchObject({ kind: "deleted", target: SETS[1] });
  });
});
