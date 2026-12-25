import type { Connection } from "../context.js";
import type { MetadataMap, ODataCollection, ODataEntity } from "../types/odata.js";
import { buildQuery, cmp, odataGuid, orTree, packTerms, type QueryOptions } from "./query.js";

/**
 * Список документов вместе с табличными частями.
 *
 * 1С отвечает на список шапок за доли секунды, а тот же список с табличными частями в $select соединяет таблицы между
 * собой: на тестовой базе одна таблица — секунды, четыре — дольше таймаута (25 с × 3 попытки = 78 с на одну карточку).
 * Поэтому шапки читаются отдельно, а строки — запросами к наборам `<Документ>_<Таблица>` по ссылкам найденных
 * документов: один запрос на таблицу примерно на 100 документов. Вид без опубликованного набора строк читается
 * по-прежнему, одним запросом.
 */

type Row = ODataEntity;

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

/** Поля шапки (и таблицы без своего набора) отдельно от таблиц, строки которых читаются своими запросами. */
export function splitSelect(
  meta: MetadataMap,
  entitySet: string,
  select: readonly string[],
): { header: string[]; tables: Map<string, string> } {
  const tables = new Map<string, string>();
  for (const name of select) {
    const set = rowSetName(meta, entitySet, name);
    if (set) tables.set(name, set);
  }
  return { header: select.filter((name) => !tables.has(name)), tables };
}

const limitsOf = (opts: ReadLimits): ReadLimits => ({
  ...(opts.attempts ? { attempts: opts.attempts } : {}),
  ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
});

const lineOrder = (a: Row, b: Row): number => Number(a.LineNumber ?? 0) - Number(b.LineNumber ?? 0);

/** Строки записи из списка — как в карточке: без ссылки на сам документ и адресов навигации, которые 1С добавляет в списках. */
export function cardRows(row: ODataEntity): ODataEntity {
  const line = (raw: ODataEntity) =>
    raw && typeof raw === "object"
      ? Object.fromEntries(
          Object.entries(raw).filter(
            ([k, v]) => !k.endsWith("@navigationLinkUrl") && !(k === "Ref_Key" && v === row.Ref_Key),
          ),
        )
      : raw;
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, Array.isArray(value) ? value.map(line) : value]),
  );
}

/** Дочитывает строки табличных частей к уже прочитанным шапкам. Ошибка чтения — исключение, а не пустая таблица. */
export async function attachTables(
  conn: Connection,
  tables: ReadonlyMap<string, string>,
  rows: readonly Row[],
  opts: TabularOptions = {},
): Promise<void> {
  const refs = [...new Set(rows.map((r) => r?.Ref_Key).filter((v): v is string => typeof v === "string"))];
  if (!refs.length) return;
  const terms = refs.map((r) => cmp("Ref_Key", "eq", odataGuid(r)));
  const read = async ([table, set]: [string, string]): Promise<[string, Map<string, Row[]>]> => {
    const select = opts.countOnly?.has(table) ? { select: ["Ref_Key", "LineNumber"] } : {};
    const pages = await Promise.all(
      packTerms(terms, set + buildQuery(select)).map((pack) =>
        conn.client.getCollection<Row>(set + buildQuery({ ...select, filter: orTree(pack) }), limitsOf(opts)),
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
}

export async function getWithTables(
  conn: Connection,
  meta: MetadataMap,
  entitySet: string,
  query: QueryOptions & { select: string[] },
  opts: TabularOptions = {},
): Promise<ODataCollection<Row>> {
  const { header, tables } = splitSelect(meta, entitySet, query.select);
  const page = await conn.client.getCollection<Row>(
    entitySet + buildQuery({ ...query, select: header }),
    limitsOf(opts),
  );
  await attachTables(conn, tables, Array.isArray(page?.value) ? page.value : [], opts);
  return page;
}
