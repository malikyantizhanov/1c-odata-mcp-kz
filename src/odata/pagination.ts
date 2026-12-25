import { guidOf } from "./guid.js";
import { InputError } from "../errors.js";
import type { ODataClient } from "./client.js";
import {
  and,
  buildQuery,
  cmp,
  odataGuid,
  odataString,
  or,
  orTree,
  packTerms,
  type QueryOptions,
} from "./query.js";
import type { ODataEntity } from "../types/odata.js";

/**
 * Сколько ключей класть в один $filter «поле eq guid'…' or …». 1С разворачивает or во вложенные скобки и на ~75
 * условиях отвечает 500 «Превышение допустимой вложенности операций», а адрес длиннее ~8 КБ веб-сервер 1cfresh
 * отклоняет с 414 Request-URI Too Large (замер на базе 1cfresh 10.12.2026: 70 ссылок — ответ, 75 — 500, 193 — 414).
 * 20 — для плоских условий и тяжёлых чтений регистров по полю. Объекты по Ref_Key читаются деревом условий (orTree):
 * около 100 ссылок одним запросом.
 */
export const KEY_FILTER_BATCH = 20;

const OBJECT_SET =
  /^(?:Catalog|Document|ChartOfAccounts|ChartOfCalculationTypes|ChartOfCharacteristicTypes|ExchangePlan|BusinessProcess|Task)_[^_/(?]+(_[^_/(?]+)?$/;

/**
 * Порядок, при котором страницы набора не пересекаются. Без $orderby 1С листает справочники, планы счетов и строки
 * документов как придётся: на следующей странице повторяются строки предыдущей, а часть набора не приходит вовсе.
 * Замер 25.12.2026 (1cfresh, по 500 строк): номенклатура — 847 разных из 3 141, договоры — 1 564 из 3 195, план счетов
 * по 100 — 256 из 355. С порядком по ссылке пришли все, время то же. Регистры и остатки листаются без потерь.
 */
export function pageOrder(set: string): string | undefined {
  const found = OBJECT_SET.exec(set);
  return found ? (found[1] ? "Ref_Key,LineNumber" : "Ref_Key") : undefined;
}

/**
 * Строки набора по списку GUID-ключей (по умолчанию Ref_Key: сколько поместится в адрес; прочие поля — по
 * KEY_FILTER_BATCH), по очереди: 1cfresh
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
  const order = pageOrder(entitySet);
  const rows: T[] = [];
  const terms = list.map((k) => {
    const key = odataGuid(k);
    return cmp(
      field,
      "eq",
      opts.referenceType ? "cast(" + key + ", " + odataString(opts.referenceType) + ")" : key,
    );
  });
  const rest =
    entitySet +
    buildQuery({
      ...(opts.filter ? { filter: opts.filter } : {}),
      ...(opts.select ? { select: opts.select } : {}),
      ...(order ? { orderby: order } : {}),
      top: maxRows,
      skip: maxRows,
    });
  const packs = packTerms(terms, rest).flatMap((pack) => {
    if (field === "Ref_Key") return [pack];
    const parts: string[][] = [];
    for (let i = 0; i < pack.length; i += KEY_FILTER_BATCH) parts.push(pack.slice(i, i + KEY_FILTER_BATCH));
    return parts;
  });
  const read = (pack: string[], limit: number) =>
    fetchAll<T>(
      client,
      entitySet,
      {
        filter: and(orTree(pack), opts.filter),
        ...(opts.select ? { select: opts.select } : {}),
      },
      // На строку больше, чем ссылок в пачке: полный ответ виден сразу, без второго запроса «есть ли ещё».
      opts.pageSize ?? Math.max(50, pack.length + 1),
      limit,
    );
  // По Ref_Key строк не больше, чем ссылок: предел не нужен, пачки читаются вместе.
  if (field === "Ref_Key" && opts.maxRows === undefined && packs.length > 1) {
    const pages = await Promise.all(packs.map((pack) => read(pack, pack.length + 1)));
    return { rows: pages.flatMap((page) => page.rows), truncated: pages.some((page) => page.truncated) };
  }
  for (const pack of packs) {
    // +1 строка сверх потолка — отличить «ровно потолок» от «больше потолка»
    const page = await read(pack, maxRows - rows.length + 1);
    rows.push(...page.rows);
    if (page.truncated && rows.length <= maxRows) return { rows, truncated: true };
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
  const truncated = await scanPages<T>(client, entitySet, opts, pageSize, maxRows, (batch, last) => {
    rows.push(...batch);
    return !last && enough?.(batch);
  });
  return { rows, truncated };
}

/** Продолжаем тем же запросом со сдвигом на число полученных строк.
 * Не переходим по произвольным адресам из nextLink. Счётчик относится ко всей выборке. */
async function scanPages<T extends ODataEntity>(
  client: ODataClient,
  set: string,
  asked: QueryOptions,
  pageSize: number,
  maxRows: number,
  collect: (batch: T[], last: boolean) => boolean | undefined,
): Promise<boolean> {
  // Одной странице порядок не нужен: пересекаться не с чем.
  const order = asked.orderby || (maxRows <= pageSize && !asked.skip) ? undefined : pageOrder(set);
  const opts = order ? { ...asked, orderby: order } : asked;
  let count: number | undefined;
  let promised = false;
  for (let read = 0; read < maxRows;) {
    const top = Math.min(pageSize, maxRows - read);
    const skip = (opts.skip ?? 0) + read;
    let page = await client.getCollection<T>(set + buildQuery({ ...opts, top, skip }));
    const select = opts.select;
    if (page && !Object.hasOwn(page, "value") && select?.length && !opts.expand?.length) {
      if (
        page["odata.nextLink"] ||
        page["@odata.nextLink"] ||
        page["odata.count"] !== undefined ||
        page["@odata.count"] !== undefined
      )
        return true;
      // Ответ на проекцию без коллекции не означает ноль строк. Один раз
      // запрашиваем ту же страницу целиком, наружу отдаём лишь выбранные поля.
      const full = await client.getCollection<T>(set + buildQuery({ ...opts, select: [], top, skip }));
      if (!Array.isArray(full?.value)) return true;
      page = {
        ...full,
        value: full.value.map(
          (row) =>
            Object.fromEntries(
              select.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]),
            ) as T,
        ),
      };
    }
    const batch = page?.value;
    if (!Array.isArray(batch) || batch.length > top || (promised && !batch.length)) return true;
    const end = skip + batch.length;
    const next = page["odata.nextLink"] ?? page["@odata.nextLink"];
    if (next) {
      const offset = new URLSearchParams(next.split("?").at(-1)).get("$skip");
      // Непрозрачное продолжение или пропуск строк нельзя заменить догадкой о сдвиге.
      if (!offset || !/^\d+$/.test(offset) || Number(offset) !== end) return true;
    }
    const raw = page["odata.count"] ?? page["@odata.count"];
    if (raw !== undefined) {
      if (!/^\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) return true;
      if (count !== undefined && count !== Number(raw)) return true;
      count = Number(raw);
    }
    if (count !== undefined && (end > count || (end === count && next))) return true;
    promised = !!next || (count !== undefined && end < count);
    if (promised && !batch.length) return true;
    const last = !promised && batch.length < top;
    if (collect(batch, last)) return true;
    if (last) return false;
    read += batch.length;
  }
  return true;
}

/**
 * Полная проверка по ключу или периоду. Отбор по строкам
 * табличной части делаем на каждой странице, сохраняя только совпадения.
 */
export async function fetchMatches(
  client: ODataClient,
  set: string,
  opts: { filter: string; select?: string[]; orderby?: string; required?: string[] },
  pageSize = 100,
  matches?: (row: ODataEntity) => boolean,
): Promise<ODataEntity[]> {
  const rows: ODataEntity[] = [];
  const { required, ...query } = opts;
  const incomplete = await scanPages(
    client,
    set,
    { orderby: "Ref_Key", ...query },
    pageSize,
    Infinity,
    (batch) => {
      for (const row of batch) {
        if (required) requireComparisonFields(set, row, required);
        if (!matches || matches(row)) rows.push(row);
      }
      return false;
    },
  );
  if (incomplete) throw new IncompleteDuplicateCheck(set);
  return rows;
}

export function requireComparisonFields(set: string, row: ODataEntity, fields: string[]) {
  if (
    !row ||
    fields.some((key) => !Object.hasOwn(row, key) || row[key] == null || (key === "Ref_Key" && !row[key]))
  )
    throw new IncompleteDuplicateCheck(set);
}

/** Раскладываем длинное условие «или» по размеру закодированного запроса.
 * Один элемент может совпасть и по краткому, и по полному названию. */
export async function fetchCatalogMatches(
  client: ODataClient,
  set: string,
  opts: { terms: string[]; select: string[]; filter?: string; maxRows?: number },
  pageSize: number,
) {
  const { terms, select, filter } = opts;
  const matches = new Map<string, ODataEntity>();
  let chunk: string[] = [];
  const query = () => ({ filter: and(filter, or(...chunk)), select });
  const read = async () => {
    const rows = opts.maxRows
      ? (
          await fetchDuplicateCandidates(
            client,
            set,
            { ...query(), orderby: "Ref_Key" },
            pageSize,
            opts.maxRows,
          )
        ).rows
      : await fetchMatches(client, set, query(), pageSize);
    for (const row of rows) {
      requireComparisonFields(set, row, ["Ref_Key"]);
      matches.set(guidOf(String(row.Ref_Key)), row);
    }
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

export class IncompleteDuplicateCheck extends InputError {
  constructor(
    set: string,
    readonly overLimit = false,
  ) {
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
  if (page.truncated || page.rows.length > maxRows)
    throw new IncompleteDuplicateCheck(set, page.rows.length > maxRows);
  return page;
}
