import { guidOf } from "./guid.js";
import { InputError } from "../errors.js";
import type { ODataClient } from "./client.js";
import { and, buildQuery, cmp, odataGuid, odataString, or, type QueryOptions } from "./query.js";
import type { ODataEntity } from "../types/odata.js";

/**
 * Сколько ключей класть в один $filter «поле eq guid'…' or …». 1С разворачивает or во вложенные скобки и на ~75
 * условиях отвечает 500 «Превышение допустимой вложенности операций», а адрес длиннее ~8 КБ веб-сервер 1cfresh
 * отклоняет с 414 Request-URI Too Large (замер на базе 1cfresh 10.12.2026: 70 ссылок — ответ, 75 — 500, 193 — 414).
 * 20 — с запасом и для фильтров, где к ссылкам добавлены другие условия.
 */
export const KEY_FILTER_BATCH = 20;

/**
 * Строки набора по списку GUID-ключей (по умолчанию Ref_Key) — пачками по KEY_FILTER_BATCH, по очереди: 1cfresh
 * держит запросы одного пользователя в очереди, одновременные пачки упираются в тайм-аут. Пустые ключи и повторы
 * отброшены; filter — дополнительное условие к каждой пачке. maxRows — потолок строк по всем пачкам (по умолчанию —
 * число ключей: по Ref_Key на ключ одна строка); больше строк — truncated.
 */
export async function fetchByKeys<T extends ODataEntity = ODataEntity>(
  client: ODataClient,
  entitySet: string,
  keys: Iterable<string | null | undefined>,
  opts: {
    field?: string;
    /** Вид ссылки для составного поля 1С (без префикса StandardODATA). */
    referenceType?: string;
    select?: string[];
    filter?: string | undefined;
    pageSize?: number;
    maxRows?: number;
  } = {},
): Promise<{ rows: T[]; truncated: boolean }> {
  const field = opts.field ?? "Ref_Key";
  const distinct = new Set<string>();
  for (const key of keys) {
    const normalized = key && guidOf(key.trim());
    if (normalized) distinct.add(normalized);
  }
  const list = [...distinct];
  const maxRows = opts.maxRows ?? list.length;
  const rows: T[] = [];
  for (let i = 0; i < list.length; i += KEY_FILTER_BATCH) {
    const part = list.slice(i, i + KEY_FILTER_BATCH);
    // +1 строка сверх потолка — отличить «ровно потолок» от «больше потолка»
    const page = await fetchAll<T>(
      client,
      entitySet,
      {
        filter: and(
          or(
            ...part.map((k) => {
              const key = odataGuid(k);
              return cmp(
                field,
                "eq",
                opts.referenceType ? "cast(" + key + ", " + odataString(opts.referenceType) + ")" : key,
              );
            }),
          ),
          opts.filter,
        ),
        ...(opts.select ? { select: opts.select } : {}),
      },
      opts.pageSize ?? 50,
      maxRows - rows.length + 1,
    );
    rows.push(...page.rows);
    if (rows.length > maxRows) {
      rows.length = maxRows;
      return { rows, truncated: true };
    }
  }
  return { rows, truncated: false };
}

/**
 * Тянет страницы через $top/$skip, пока не достигнут конец данных
 * или защитный лимит maxRows. 1С не делает серверной автопагинации,
 * поэтому листаем сами.
 *
 * @param entitySet  имя набора, напр. "Catalog_Контрагенты"
 * @param opts       опции запроса (top трактуется как размер страницы)
 * @param maxRows    жёсткий максимум суммарно возвращаемых строк
 */
export async function fetchAll<T extends ODataEntity = ODataEntity>(
  client: ODataClient,
  entitySet: string,
  opts: QueryOptions,
  pageSize: number,
  maxRows: number,
  enough?: (batch: T[]) => boolean,
): Promise<{ rows: T[]; truncated: boolean }> {
  const rows: T[] = [];
  let skip = opts.skip ?? 0;
  let truncated = false;

  for (;;) {
    const remaining = maxRows - rows.length;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const top = Math.min(pageSize, remaining);
    const query = buildQuery({ ...opts, top, skip });
    const page = await client.getCollection<T>(`${entitySet}${query}`);
    const batch = page.value ?? [];
    rows.push(...batch);

    // Конец данных: вернулось меньше, чем просили.
    if (batch.length < top) break;
    if (enough?.(batch)) return { rows, truncated: true };
    skip += batch.length;
  }

  return { rows, truncated };
}

/**
 * Полная проверка по ключу или периоду. Отбор по строкам
 * табличной части делаем на каждой странице, сохраняя только совпадения.
 */
export async function fetchMatches(
  client: ODataClient,
  set: string,
  opts: { filter: string; select?: string[]; orderby?: string },
  pageSize = 100,
  matches?: (row: ODataEntity) => boolean,
): Promise<ODataEntity[]> {
  const rows: ODataEntity[] = [];
  for (let skip = 0; ; skip += pageSize) {
    const query = buildQuery({ orderby: "Ref_Key", ...opts, top: pageSize, skip });
    const { value = [] } = await client.getCollection(set + query);
    for (const row of value) if (!matches || matches(row)) rows.push(row);
    if (!value.length || value.length < pageSize) return rows;
  }
}

/** Раскладываем длинное условие «или» по размеру закодированного запроса.
 * Один элемент может совпасть и по краткому, и по полному названию. */
export async function fetchCatalogMatches(
  client: ODataClient,
  set: string,
  opts: { terms: string[]; select: string[]; filter?: string },
  pageSize: number,
) {
  const { terms, select, filter } = opts;
  const matches = new Map<string, ODataEntity>();
  let chunk: string[] = [];
  const query = () => ({ filter: and(filter, or(...chunk)), select });
  const read = async () => {
    for (const row of await fetchMatches(client, set, query(), pageSize))
      matches.set(guidOf(String(row.Ref_Key)), row);
  };
  for (const term of terms) {
    chunk.push(term);
    // Оставляем место для имени набора, порядка и параметров страницы.
    if (chunk.length > 1 && buildQuery(query()).length > 7400) {
      chunk.pop();
      await read();
      chunk = [term];
    }
  }
  if (chunk.length) await read();
  return [...matches.values()];
}

/** Похожие названия показываем в пределах лимита. Дополнительная строка отличает точное попадание в лимит. */
export async function fetchSuggestions(
  client: ODataClient,
  set: string,
  opts: QueryOptions,
  pageSize: number,
  limit: number,
) {
  const { rows } = await fetchAll(client, set, { orderby: "Ref_Key", ...opts }, pageSize, limit + 1);
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

export class IncompleteDuplicateCheck extends InputError {
  constructor(set: string) {
    super("Проверка дублей неполная. Не получены все кандидаты из «" + set + "». Запись остановлена.");
  }
}

/** Одной дополнительной строкой отличаем точное попадание в лимит от неполной проверки. */
export async function fetchDuplicateCandidates(
  client: ODataClient,
  set: string,
  opts: QueryOptions,
  pageSize: number,
  maxRows: number,
) {
  const page = await fetchAll(client, set, opts, pageSize, maxRows + 1);
  if (page.truncated || page.rows.length > maxRows) throw new IncompleteDuplicateCheck(set);
  return page;
}
