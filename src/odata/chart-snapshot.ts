import type { Connection } from "../context.js";
import type { ODataEntity } from "../types/odata.js";
import { CHART_CANDIDATES } from "./accounting.js";
import { fetchAll } from "./pagination.js";
import { requireEntity } from "./publication.js";
import { invalidateSubcontoKinds } from "./subconto-kinds.js";

const ACCOUNT_SELECT = [
  "Ref_Key",
  "Code",
  "Description",
  "Parent_Key",
  "Type",
  "OffBalance",
  "DeletionMark",
  "Валютный",
  "Количественный",
  "ЗапретитьИспользоватьВПроводках",
  "ExtDimensionTypes",
];

export const CHART_CACHE_TTL_MS = 60_000;
interface ChartSnapshot {
  chart: string;
  rows: ODataEntity[];
  loadedAt: string;
}
interface ChartEntry {
  promise: Promise<ChartSnapshot>;
  expiresAt: number;
  pending: boolean;
}
const chartCache = new WeakMap<object, ChartEntry>();

/** Снимок, который читается или уже прочитан; нового чтения не начинает. */
export const currentChart = (conn: Connection): Promise<ChartSnapshot> | undefined =>
  chartCache.get(conn)?.promise;

/** Explicit invalidation, including related subconto definitions; only this connection is affected. */
export function invalidateChart(conn: Connection): void {
  chartCache.delete(conn);
  invalidateSubcontoKinds(conn);
}

/** Bounded snapshot; concurrent readers share an in-flight refresh. Failed refresh never serves stale rows. */
export function loadChart(conn: Connection, refresh = false): Promise<ChartSnapshot> {
  const cached = chartCache.get(conn);
  if (cached && (cached.pending || (!refresh && Date.now() < cached.expiresAt))) return cached.promise;
  invalidateSubcontoKinds(conn);
  const entry: ChartEntry = {
    promise: undefined as unknown as Promise<ChartSnapshot>,
    expiresAt: 0,
    pending: true,
  };
  entry.promise = (async () => {
    const chart = await requireEntity(conn, CHART_CANDIDATES, "План счетов");
    const props = new Set(
      ((await conn.getMetadata()).entities.get(chart)?.properties ?? []).map((x) => x.name),
    );
    const select = props.size ? ACCOUNT_SELECT.filter((f) => props.has(f)) : ACCOUNT_SELECT;
    const { rows, truncated } = await fetchAll(conn.client, chart, { select, orderby: "Code" }, 500, 5000);
    if (truncated) throw new Error("План счетов больше 5000 счетов — чтение прервано.");
    entry.expiresAt = Date.now() + CHART_CACHE_TTL_MS;
    entry.pending = false;
    return { chart, rows, loadedAt: new Date().toISOString() };
  })();
  chartCache.set(conn, entry);
  void entry.promise.catch(() => {
    // An older rejected request must not evict a newer refresh after invalidation.
    if (chartCache.get(conn) === entry) chartCache.delete(conn);
  });
  return entry.promise;
}
