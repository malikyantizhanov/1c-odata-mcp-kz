import type { Connection } from "../context.js";
import type { MetadataMap, ODataCollection, ODataEntity } from "../types/odata.js";
import { buildQuery, cmp, odataGuid, or, type QueryOptions } from "./query.js";

/**
 * Список документов вместе с табличными частями.
 *
 * 1С отвечает на список шапок за доли секунды, а тот же список с табличными частями в $select соединяет таблицы между
 * собой: на тестовой базе одна таблица — секунды, четыре — дольше таймаута (25 с × 3 попытки = 78 с на одну карточку).
 * Поэтому шапки читаются отдельно, а строки — запросами к наборам `<Документ>_<Таблица>` по ссылкам найденных
 * документов. Вид без опубликованного набора строк читается по-прежнему, одним запросом.
 */

type Row = ODataEntity;

/** Ссылок в одном отборе строк: адрес запроса остаётся короче 4 КБ. */
const REFS_PER_READ = 40;

/** Вспомогательное чтение (подсказки к документу): одна попытка, чтобы не держать основной ответ. */
export const AUXILIARY_READ = { attempts: 1, timeoutMs: 15_000 } as const;

export interface ReadLimits {
  attempts?: number;
  timeoutMs?: number;
}

export interface TabularOptions extends ReadLimits {
  /** Таблицы, от которых нужно только число строк: содержимое не читается. */
  countOnly?: ReadonlySet<string>;
}

/** Опубликованный набор строк табличной части; нет набора — undefined. */
export function rowSetName(meta: MetadataMap, entitySet: string, table: string): string | undefined {
  const type = meta.entities.get(entitySet)?.properties.find((p) => p.name === table)?.type ?? "";
  if (!type.startsWith("Collection(")) return undefined;
  const name = /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(type)?.[1] ?? `${entitySet}_${table}`;
  const set = meta.entities.get(name);
  return set?.properties.some((p) => p.name === "Ref_Key") ? name : undefined;
}

const lineOrder = (a: Row, b: Row): number => Number(a.LineNumber ?? 0) - Number(b.LineNumber ?? 0);

export async function getWithTables(
  conn: Connection,
  meta: MetadataMap,
  entitySet: string,
  query: QueryOptions & { select: string[] },
  opts: TabularOptions = {},
): Promise<ODataCollection<Row>> {
  const limits: ReadLimits = {
    ...(opts.attempts ? { attempts: opts.attempts } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  };
  const tables = new Map<string, string>();
  for (const name of query.select) {
    const set = rowSetName(meta, entitySet, name);
    if (set) tables.set(name, set);
  }
  const page = await conn.client.getCollection<Row>(
    entitySet + buildQuery({ ...query, select: query.select.filter((name) => !tables.has(name)) }),
    limits,
  );
  const rows = Array.isArray(page?.value) ? page.value : [];
  const refs = [...new Set(rows.map((r) => r?.Ref_Key).filter((v): v is string => typeof v === "string"))];
  if (!refs.length) return page;
  const chunks: string[][] = [];
  for (let i = 0; i < refs.length; i += REFS_PER_READ) chunks.push(refs.slice(i, i + REFS_PER_READ));
  const read = async ([table, set]: [string, string]): Promise<[string, Map<string, Row[]>]> => {
    const select = opts.countOnly?.has(table) ? { select: ["Ref_Key", "LineNumber"] } : {};
    const pages = await Promise.all(
      chunks.map((part) =>
        conn.client.getCollection<Row>(
          set + buildQuery({ ...select, filter: or(...part.map((r) => cmp("Ref_Key", "eq", odataGuid(r)))) }),
          limits,
        ),
      ),
    );
    const lines = new Map<string, Row[]>();
    for (const found of pages) {
      if (!Array.isArray(found?.value)) throw new Error(`Ответ ${set} не является коллекцией строк.`);
      for (const line of found.value) {
        const key = String(line.Ref_Key);
        const own = lines.get(key);
        if (own) own.push(line);
        else lines.set(key, [line]);
      }
    }
    return [table, lines];
  };
  // Документ без строк — пустая таблица, как в ответе 1С с табличной частью.
  for (const [table, lines] of await Promise.all([...tables].map(read)))
    for (const row of rows) row[table] = (lines.get(String(row.Ref_Key)) ?? []).sort(lineOrder);
  return page;
}
