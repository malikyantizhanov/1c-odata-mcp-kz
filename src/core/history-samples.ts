import type { Connection } from "../context.js";
import { guidValue } from "../odata/guid.js";
import { KZ_UTC_OFFSET_MINUTES } from "../odata/kz-time.js";
import { and, buildQuery, cmp, odataGuid, orTree, packTerms } from "../odata/query.js";
import { attachTables, AUXILIARY_READ, splitSelect } from "../odata/tabular.js";
import type { ODataEntity } from "../types/odata.js";

/**
 * Выборки прошлых документов для одного или многих источников без запроса на каждый источник.
 *
 * Правила сравнения (payment-history, document-history) не читают 1С сами: они отдают описание нужной выборки (yield)
 * и получают её обратно. runHistories ведёт все источники шагами и на каждом шаге сливает выборки с общей областью
 * (вид, организация, валюта) в один запрос шапок, где отличающиеся отборы соединены через or, а строки всех
 * найденных документов читает одним запросом на таблицу. Число запросов зависит от числа областей и таблиц, а не от
 * числа документов.
 */

type Row = ODataEntity;

export interface SampleRequest {
  entitySet: string;
  select: string[];
  /** Условия, общие для слияния: организация, валюта, проведение, пометка удаления. */
  scope: string[];
  /** Отбор именно этого источника: поле и ссылка (контрагент, свой банковский счёт). */
  own: ReadonlyArray<readonly [field: string, ref: string]>;
  dateType: string;
  /** Окно дат: since ≤ Date < before. */
  since: number;
  before: number;
  top: number;
  countOnly?: ReadonlySet<string>;
}

export interface Sample {
  value: Row[];
  /** Выборка упёрлась в предел: более старые документы не прочитаны. */
  limited: boolean;
}

export type HistorySteps<T> = AsyncGenerator<SampleRequest, T, Sample>;

/** Больше образцов не показываем: нужны самые похожие, а не вся история. */
export const SIMILAR_MAX = 10;

/**
 * Образец — не ниже 60 % сходства и не дальше 20 пунктов от лучшего. По трём базам (24.12.2026, около 3 900 образцов):
 * 100 % — совпали договор, счёт стороны, назначение и счета учёта; 60 % — та же сторона и назначение, но другой договор
 * или счета; ниже — только сторона и общие слова.
 */
const CLOSE = 60;
const BEHIND_BEST = 20;

export interface Ranked {
  id: string;
  when: number;
  match: { score: number; pattern: string };
}

/** Сходство в процентах: 100 — совпало всё, что совпало бы у точного двойника источника. */
export const similarity = (score: number, twin: number | undefined): number =>
  Math.max(0, Math.min(100, Math.round((100 * score) / Math.max(twin ?? score, 1))));

/**
 * Самые похожие по убыванию сходства. При равном сходстве вперёд идут разные способы учёта (по одному свежему), чтобы
 * расхождение было видно, затем более новые. differingPatterns — способы учёта среди достаточно похожих. Пусто —
 * близких нет, best — сходство ближайшего.
 */
export function closest<T extends Ranked>(
  rows: readonly T[],
  twin: number | undefined,
  max: number,
): { chosen: T[]; differingPatterns: number; best: number } {
  const best = Math.max(...rows.map((r) => similarity(r.match.score, twin)));
  const close = rows
    .filter((r) => similarity(r.match.score, twin) >= Math.max(CLOSE, best - BEHIND_BEST))
    .sort((a, b) => b.match.score - a.match.score || b.when - a.when || a.id.localeCompare(b.id));
  const used = new Map<string, number>();
  const turn = new Map<T, number>();
  for (const r of close) {
    const key = JSON.stringify([r.match.score, r.match.pattern]);
    turn.set(r, used.get(key) ?? 0);
    used.set(key, (used.get(key) ?? 0) + 1);
  }
  // Сортировка устойчива: внутри одной очереди сохраняется порядок по дате.
  close.sort((a, b) => b.match.score - a.match.score || turn.get(a)! - turn.get(b)!);
  const differingPatterns = new Set(close.map((r) => r.match.pattern)).size;
  return { chosen: close.slice(0, max), differingPatterns, best };
}

/** Страница общей выборки шапок и предел страниц: дальше источник честно помечается limited. */
const PAGE = 1_000;
const MAX_PAGES = 5;

const offsetMs = KZ_UTC_OFFSET_MINUTES * 60_000;

/** Момент времени из даты 1С; без часового пояса — время Казахстана. Не дата — undefined. */
export function moment(value: unknown): number | undefined {
  if (typeof value !== "string") return;
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2}))?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
    value.trim(),
  );
  if (!m) return;
  const [, day, hm = "00:00", seconds = "00", fraction = "", zone] = m;
  const calendar = new Date(day + "T00:00:00Z");
  if (
    !Number.isFinite(calendar.getTime()) ||
    calendar.toISOString().slice(0, 10) !== day ||
    day! < "1900-01-01"
  )
    return;
  const time = Date.parse(`${day}T${hm}:${seconds}${fraction}${zone ?? "+05:00"}`);
  return Number.isFinite(time) ? time : undefined;
}

export const localStamp = (time: number): string => new Date(time + offsetMs).toISOString().slice(0, 19);

function dateLiteral(time: number, type: string): string {
  return type === "Edm.DateTimeOffset"
    ? `datetimeoffset'${new Date(time).toISOString()}'`
    : `datetime'${localStamp(time)}'`;
}

const ownFilter = (r: SampleRequest): string =>
  and(...r.own.map(([field, ref]) => cmp(field, "eq", odataGuid(ref))));

/** Общая область: такие выборки можно прочитать одним запросом. */
const scopeKey = (r: SampleRequest): string =>
  JSON.stringify([r.entitySet, r.select, r.scope, r.dateType, r.own.map(([field]) => field)]);

const linked = (page: object): boolean => "odata.nextLink" in page || "@odata.nextLink" in page;

/** Шапки для выборок одной области. */
async function readHeaders(
  conn: Connection,
  header: string[],
  group: readonly SampleRequest[],
): Promise<Sample[]> {
  const first = group[0]!;
  const since = Math.min(...group.map((r) => r.since));
  const query = (own: string, before: number, top: number): string =>
    first.entitySet +
    buildQuery({
      select: header,
      filter: and(
        ...first.scope,
        cmp("Date", "lt", dateLiteral(before, first.dateType)),
        cmp("Date", "ge", dateLiteral(since, first.dateType)),
        own,
      ),
      orderby: "Date desc",
      top,
    });
  const read = async (own: string, before: number, top: number) => {
    const page = await conn.client.getCollection<Row>(query(own, before, top), AUXILIARY_READ);
    if (!Array.isArray(page?.value)) throw new Error("Ответ 1С не является коллекцией документов.");
    return page;
  };
  if (group.length === 1) {
    const page = await read(ownFilter(first), first.before, first.top);
    return [{ value: page.value, limited: linked(page) || page.value.length >= first.top }];
  }
  const byOwn = new Map<string, SampleRequest[]>();
  for (const r of group) byOwn.set(ownFilter(r), [...(byOwn.get(ownFilter(r)) ?? []), r]);
  const out = new Map<SampleRequest, Sample>();
  const readPack = async (pack: string[]): Promise<void> => {
    const members = pack.flatMap((own) => byOwn.get(own)!);
    const own = pack.length > 1 ? orTree(pack.map((p) => (p.includes(" and ") ? `(${p})` : p))) : pack[0]!;
    // Первой страницы обычно хватает; если её занял один активный контрагент, дальше — крупными.
    let top = Math.min(
      PAGE,
      members.reduce((n, r) => n + r.top, 0),
    );
    const rows = new Map<string, Row>();
    const pick = (r: SampleRequest): Row[] =>
      [...rows.values()]
        .filter((row) => {
          const when = moment(row.Date);
          return (
            when !== undefined &&
            when < r.before &&
            when >= r.since &&
            r.own.every(([field, ref]) => guidValue(row[field]) === ref)
          );
        })
        .slice(0, r.top);
    let before = Math.max(...members.map((r) => r.before));
    let complete = false;
    for (let n = 0; n < MAX_PAGES && !complete; n++) {
      const page = await read(own, before, top);
      const known = rows.size;
      for (const row of page.value) rows.set(String(row.Ref_Key), row);
      complete = page.value.length < top && !linked(page);
      const oldest = moment(page.value.at(-1)?.Date);
      // Дальше листать незачем: у каждого источника выборка полна или его окно уже пройдено.
      if (complete || rows.size === known || oldest === undefined) break;
      if (members.every((r) => pick(r).length >= r.top || oldest < r.since)) {
        for (const r of members) {
          const value = pick(r);
          out.set(r, { value, limited: value.length >= r.top });
        }
        return;
      }
      // Следующая страница — с той же секунды: у документов бывает одинаковое время, повторы отсекает Map.
      before = oldest + 1_000;
      top = PAGE;
    }
    for (const r of members) {
      const value = pick(r);
      out.set(r, { value, limited: !complete || value.length >= r.top });
    }
  };
  await Promise.all(packTerms([...byOwn.keys()], query("", first.before, PAGE)).map(readPack));
  return group.map((r) => out.get(r)!);
}

/** Все выборки одного шага; сбой чтения получает только его область. */
async function readSamples(
  conn: Connection,
  requests: readonly SampleRequest[],
): Promise<Array<Sample | Error>> {
  const meta = await conn.getMetadata();
  const groups = new Map<string, SampleRequest[]>();
  for (const r of requests) groups.set(scopeKey(r), [...(groups.get(scopeKey(r)) ?? []), r]);
  const out = new Map<SampleRequest, Sample | Error>();
  const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));
  await Promise.all(
    [...groups.values()].map(async (group) => {
      const first = group[0]!;
      try {
        const { header, tables } = splitSelect(meta, first.entitySet, first.select);
        const samples = await readHeaders(conn, header, group);
        const rows = [...new Set(samples.flatMap((s) => s.value))];
        await attachTables(conn, tables, rows, {
          ...AUXILIARY_READ,
          ...(first.countOnly ? { countOnly: first.countOnly } : {}),
        });
        group.forEach((r, i) => out.set(r, samples[i]!));
      } catch (e) {
        for (const r of group) out.set(r, asError(e));
      }
    }),
  );
  return requests.map((r) => out.get(r)!);
}

/** Ведёт подбор для всех источников шагами; порядок ответа — порядок источников. */
export async function runHistories<T>(conn: Connection, runs: ReadonlyArray<HistorySteps<T>>): Promise<T[]> {
  const results = new Array<T>(runs.length);
  let active = await Promise.all(runs.map(async (run, i) => ({ run, i, step: await run.next() })));
  for (;;) {
    for (const { i, step } of active) if (step.done) results[i] = step.value;
    const waiting = active.flatMap(({ run, i, step }) =>
      step.done ? [] : [{ run, i, request: step.value }],
    );
    if (!waiting.length) return results;
    const samples = await readSamples(
      conn,
      waiting.map((w) => w.request),
    );
    active = await Promise.all(
      waiting.map(async ({ run, i }, n) => {
        const sample = samples[n]!;
        return { run, i, step: await (sample instanceof Error ? run.throw(sample) : run.next(sample)) };
      }),
    );
  }
}
