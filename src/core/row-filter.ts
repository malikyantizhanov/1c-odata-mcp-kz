import type { ODataClient } from "../odata/client.js";
import { guidValue } from "../odata/guid.js";
import type { EntityMeta } from "../types/odata.js";
import { fetchAll } from "../odata/pagination.js";
import { firstPresent } from "./query.js";
import type { FilterSpec } from "./registry/types.js";

/** Потолок строк табличной части для отбора по строкам: больше — отказ, а не неполный список. */
export const ROW_FILTER_SCAN_ROWS = 5_000;

export interface RowTarget {
  table: string;
  rowSet: string;
  column: string;
}

/**
 * Части и колонки фильтра по строкам (PLAN2 PR 6) по $metadata: все части из `rows`, у строки которых есть колонка из
 * `onec` (номенклатура поступления — и в «Товарах», и в «Услугах»). Метаданных объекта нет — первый кандидат. Нет
 * такой части или колонки — пусто: фильтр неприменим.
 */
export function rowFilterTargets(
  entities: ReadonlyMap<string, EntityMeta>,
  entitySet: string,
  em: EntityMeta | undefined,
  spec: Pick<FilterSpec, "rows" | "onec">,
): RowTarget[] {
  const tables = spec.rows ?? [];
  if (!em?.properties.length) {
    const [table] = tables;
    const column = spec.onec?.[0];
    return table && column ? [{ table, rowSet: `${entitySet}_${table}`, column }] : [];
  }
  return tables.flatMap((table) => {
    const type = em.properties.find((p) => p.name === table)?.type ?? "";
    if (!type.startsWith("Collection(")) return [];
    const rowSet = /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(type)?.[1] ?? `${entitySet}_${table}`;
    const column = firstPresent(
      spec.onec,
      new Set((entities.get(rowSet)?.properties ?? []).map((p) => p.name)),
    );
    return column ? [{ table, rowSet, column }] : [];
  });
}

/** Ref_Key документов, в строках частей которых колонка равна значению. Строк больше предела — `tooMany`: имя части. */
export async function refsByRows(
  client: ODataClient,
  targets: readonly RowTarget[],
  condition: (t: RowTarget) => string,
): Promise<{ refs: Set<string>; tooMany?: string }> {
  const refs = new Set<string>();
  const parts = await Promise.all(
    targets.map(async (t) => ({
      t,
      rows: (
        await fetchAll(
          client,
          t.rowSet,
          { filter: condition(t), select: ["Ref_Key"] },
          1000,
          ROW_FILTER_SCAN_ROWS + 1,
        )
      ).rows,
    })),
  );
  for (const { t, rows } of parts) {
    if (rows.length > ROW_FILTER_SCAN_ROWS) return { refs, tooMany: t.table };
    for (const row of rows) {
      const ref = guidValue(row["Ref_Key"]);
      if (ref) refs.add(ref);
    }
  }
  return { refs };
}
