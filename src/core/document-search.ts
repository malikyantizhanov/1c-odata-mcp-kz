import { ProblemError } from "../errors.js";
import { isEmptySet, noteFound } from "../odata/empty-sets.js";
import { buildQuery } from "../odata/query.js";
import { withReadScope } from "../odata/read-scope.js";
import type { CallWarning } from "../tools/call-log.js";
import {
  DEFAULT_MAX_RESPONSE_CHARS,
  listResource,
  requireResource,
  resolveHeaderField,
  type CoreContext,
  type ListResult,
  type ListTotals,
} from "./engine.js";
import { problemDetails } from "./problem-details.js";
import { filterIndex, filterNamed, limitCapped, type RawQuery } from "./query.js";
import { publishedEntitySet, RESOURCES, resourcePath, type ResourceDef } from "./registry/index.js";

/**
 * GET /v1/documents с отборами — поиск сразу по всем видам документов: «что это за 150 000», «есть ли документы с этой
 * скамьёй», «что было с этим контрагентом 24.12». Прежде агент перебирал разделы скриптом: 100–150 чтений и 70–120 с на
 * вопрос, а раздел, о котором он не вспомнил, оставался непрочитанным (25.12.2026).
 *
 * Каждый вид отбирается тем же списком, что GET /v1/documents/{вид}. Отбор к виду неприменим — вид назван в skipped,
 * не прочитался — в failed и complete=false: «не найдено» здесь значит, что проверены все остальные.
 */
export interface DocumentSearch {
  resource: "documents";
  path: string;
  appliedFilters: Record<string, unknown>;
  /** Документов во всех проверенных видах. Сумм нет: поступления и списания складывать нельзя, они — в kinds. */
  totals?: Omit<ListTotals, "byCurrency">;
  /** hasMore — найдено больше: следующая страница — тот же путь с cursor=nextCursor, она читает только оставшиеся виды. */
  page: { limit: number; hasMore: boolean; complete: boolean; nextCursor?: string };
  /** Виды, в которых что-то нашлось. */
  kinds: Array<{ resource: string; title: string; path: string; totals?: ListTotals; shown: number }>;
  /** Сколько видов проверено — вместе с теми, где ничего нет. Со второй страницы — сколько видов ещё не дочитано. */
  checked: number;
  skipped: Array<{ filter: string; resources: string[] }>;
  failed: Array<{ resource: string; code: string; detail: string }>;
  asOf: string;
  warnings: CallWarning[];
  data: Array<Record<string, unknown>>;
}

const GROUPS = new Set(["documents", "e-docs", "payroll"]);
const PURPOSE = "НазначениеПлатежа";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Отборы, под которые подходит почти вся база: одних их для поиска мало. */
const BROAD = new Set(["to", "posted", "deleted", "organization", "currency", "counterpartyType"]);
/** Отборы для подсказки: понятны почти каждому виду. */
const COMMON = [
  ...["text", "amount", "amountMin", "amountMax", "number", "counterparty", "contract", "item", "comment"],
  ...["from", "to", "posted", "deleted", "organization", "currency"],
];
/** Место в поиске — это место в каждом виде: одним числом его не задать, для этого есть cursor. */
export const ONE_KIND_FILTERS: ReadonlySet<string> = new Set(["offset"]);
/** Оформление ответа, а не отбор. */
const SHAPE = new Set(["expand", "fields", "sort", "totals"]);
const SORTS = ["date", "number", "amount"] as const;
/** Запросов к 1С одновременно: 48 запросов при 8 — 5,4 с, при 12 — 4,7 с, при 16 — 4,3 с (25.12.2026). */
const SEARCH_READS = 12;
/** Столько документов вида читаем со строками одним запросом (предел отбора ids). */
const ROWS_PAGE = 100;
/** Все виды документов API: их отборы понимает поиск. */
const KINDS = RESOURCES.filter((r) => r.kind === "document" && r.wave === 1 && GROUPS.has(r.group));
/** Реквизиты строки результата: по ним документ узнают и открывают, остальное — в его карточке. */
const SHOWN = [
  ...["id", "number", "date", "posted", "deleted", "counterparty", "contract", "amount", "currency"],
  ...["incomingNumber", "registrationNumber", "status", "accrualMonth", "people", "comment"],
];

function kindsOf(raw: RawQuery, available: ReadonlySet<string>): ResourceDef[] {
  const named = listed(raw.kinds);
  const asked = named.length
    ? [...new Set(named.map((name) => requireResource(name, { write: false }).r))]
    : KINDS;
  const wrong = asked.find((r) => r.kind !== "document");
  if (wrong)
    throw new ProblemError({
      code: "invalid_value",
      what: `kinds: ${resourcePath(wrong)} — не документы.`,
      param: "kinds",
      allowedValues: KINDS.map((r) => r.name),
      status: 422,
    });
  return asked.filter((r) => publishedEntitySet(r, available));
}

interface Checked {
  /** Отборы, общие для всех видов. */
  query: RawQuery;
  limit: number;
  sort: string;
  fields: string[];
  expand: string;
  warnings: CallWarning[];
}

const listed = (value: unknown): string[] =>
  String(value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const INDEX = filterIndex({ filters: KINDS.flatMap((r) => r.filters) });
const nameOf = (key: string): string => filterNamed(INDEX, key)?.spec.name ?? key;

/** Где остановился поиск. */
interface Place {
  /** Запрос первой страницы. */
  q: Record<string, string>;
  /** Вид → сколько строк его выборки уже пройдено. Дочитанных видов здесь нет, их больше не читают. */
  at: Record<string, number>;
  /** Виды, которые не прочитались раньше: полной такая выборка не станет и на последней странице. */
  failed: string[];
  totals?: Omit<ListTotals, "byCurrency">;
}

/** Курсор поиска той же формы, что у списка вида («c1.» и запрос в q), только место — своё у каждого вида. */
const encodePlace = ({ q, at, failed, totals }: Place): string =>
  "c1." +
  Buffer.from(
    JSON.stringify({ q, at, ...(failed.length ? { failed } : {}), ...(totals ? { totals } : {}) }),
  ).toString("base64url");

function decodePlace(cursor: string): Place {
  try {
    const place = JSON.parse(Buffer.from(cursor.slice(3), "base64url").toString("utf8")) as Partial<Place>;
    const at = Object.entries(place.at!);
    if (
      cursor.startsWith("c1.") &&
      at.length &&
      at.every(([, n]) => Number.isSafeInteger(n) && n >= 0) &&
      Object.values(place.q!).every((value) => typeof value === "string")
    )
      return {
        q: place.q!,
        at: place.at!,
        failed: Array.isArray(place.failed) ? place.failed.map(String) : [],
        ...(place.totals ? { totals: place.totals } : {}),
      };
  } catch {
    // Повреждён — скажем то же, что о курсоре другого запроса.
  }
  throw new ProblemError({
    code: "invalid_value",
    what: "Курсор повреждён или выдан другим списком.",
    hint: "Начните поиск заново без cursor.",
    param: "cursor",
    status: 422,
  });
}

/** Запрос вместе с местом из cursor. Параметры первой страницы повторять можно, менять — нет. */
function resumed(input: RawQuery): { raw: RawQuery; place?: Place } {
  const key = Object.keys(input).find((name) => input[name] && nameOf(name) === "cursor");
  if (!key) return { raw: input };
  const { [key]: cursor, ...rest } = input;
  const place = decodePlace(String(cursor));
  const changed = Object.keys(rest).find(
    (name) => !["limit", "totals"].includes(nameOf(name)) && String(rest[name]) !== place.q[name],
  );
  if (changed)
    throw new ProblemError({
      code: "cursor_mismatch",
      what: `Курсор выдан для другого запроса: отличается «${changed}».`,
      hint: "Передайте cursor с теми же параметрами, что и в первом запросе, или начните поиск заново.",
      param: "cursor",
      status: 422,
    });
  return { raw: { ...place.q, ...rest }, place };
}

function checkedQuery(raw: RawQuery): Checked {
  const { kinds: _kinds, limit: asked, ...rest } = raw;
  const names = Object.keys(rest).map(nameOf);
  const shape = Object.fromEntries(Object.entries(rest).map(([key, value]) => [nameOf(key), value]));
  // totals понимает каждый вид сам; порядок, поля и строки — дело общего ответа.
  const query: RawQuery = Object.fromEntries(
    Object.entries(rest).filter(([key]) => !["expand", "fields", "sort"].includes(nameOf(key))),
  );
  const single = names.find((name) => ONE_KIND_FILTERS.has(name));
  const allowed = ["kinds", "limit", ...COMMON];
  if (single)
    throw new ProblemError({
      code: "unknown_filter",
      what: `«${single}» в поиске по всем видам документов не поддерживается.`,
      hint: "Следующая страница — cursor из page.nextCursor.",
      param: single,
      allowedValues: allowed,
      status: 422,
    });
  if (names.every((name) => BROAD.has(name) || SHAPE.has(name)))
    throw new ProblemError({
      code: "missing_fields",
      what: "Для поиска по всем видам документов нужен отбор.",
      hint: `Укажите text, amount, number, counterparty, contract, item, comment или from. Без отборов GET /v1/documents — перечень разделов.`,
      param: "text",
      allowedValues: allowed,
      status: 422,
    });
  const limit = asked === undefined ? DEFAULT_LIMIT : Number(asked);
  if (!Number.isInteger(limit) || limit < 1)
    throw new ProblemError({
      code: "invalid_value",
      what: `limit — целое от 1 до ${MAX_LIMIT}, получено ${String(asked)}.`,
      param: "limit",
      status: 422,
    });
  const sort = String(shape.sort ?? "") || "-date";
  if (!SORTS.some((name) => name === sort.replace(/^-/, "")))
    throw new ProblemError({
      code: "unknown_sort",
      what: `Сортировка «${sort}» в поиске по всем видам документов не поддерживается.`,
      param: "sort",
      allowedValues: SORTS.flatMap((name) => [`-${name}`, name]),
      status: 422,
    });
  return {
    query,
    sort,
    fields: listed(shape.fields),
    expand: listed(shape.expand).join(","),
    limit: Math.min(limit, MAX_LIMIT),
    warnings: limit > MAX_LIMIT ? [{ ...limitCapped(limit, MAX_LIMIT), level: "info" }] : [],
  };
}

/** В наборе нет ни одного документа, даже помеченного на удаление. Не прочитался — считаем, что есть. */
async function hasNone(ctx: CoreContext, set: string): Promise<boolean> {
  try {
    const query = buildQuery({ select: ["Ref_Key"], top: 1 });
    return !((await ctx.conn.client.getCollection(set + query)).value ?? []).length;
  } catch {
    return false;
  }
}

/** Список одного вида. Сумма есть не у каждого вида: такой вид отдаёт документы в своём порядке, а не выпадает. */
async function kindList(ctx: CoreContext, r: ResourceDef, own: RawQuery, sort: string): Promise<KindPage> {
  let after: number[] = [];
  let next = 0;
  const extras = {
    sameMonths: false,
    onPage: (each: number[], end: number) => {
      after = each;
      next = end;
    },
  };
  const read = async (query: RawQuery) => ({
    r,
    list: await listResource(ctx, r.name, query, extras),
    from: Number(own.offset ?? 0),
    after,
    next,
  });
  try {
    return await read({ ...own, sort });
  } catch (e) {
    if (problemDetails(e).code !== "unknown_sort") throw e;
    return read(own);
  }
}

/** Прочитанная страница вида: откуда начата, где продолжать после каждой строки и после всей страницы. */
interface KindPage {
  r: ResourceDef;
  list: ListResult;
  from: number;
  after: number[];
  next: number;
}

/**
 * Первые limit документов в общем порядке. Каждый раз берётся первый непоказанный документ одного из видов, порядок
 * внутри вида остаётся как в 1С: показанное — всегда начало его списка, поэтому продолжение ничего не пропускает.
 */
function merged<T extends Record<string, unknown>>(
  lists: readonly (readonly T[])[],
  sort: string,
  limit: number,
): T[] {
  const heads = lists.map(() => 0);
  const picked: T[] = [];
  while (picked.length < limit) {
    let best: number | undefined;
    for (const [i, list] of lists.entries()) {
      const row = list[heads[i]!];
      const leader = best === undefined ? undefined : lists[best]![heads[best]!];
      if (row && (!leader || (compared(row, leader, sort) || compared(row, leader, "-date")) < 0)) best = i;
    }
    if (best === undefined) break;
    picked.push(lists[best]![heads[best]!++]!);
  }
  return picked;
}

/** Общий поиск: документы всех видов по одному отбору, страницами. */
export async function searchDocuments(ctx: CoreContext, input: RawQuery): Promise<DocumentSearch> {
  const { raw, place } = resumed(input);
  const { query, limit, sort, fields, expand, warnings } = checkedQuery(raw);
  const available = await ctx.conn.available();
  const kinds = kindsOf(raw, available).filter((r) => !place || Object.hasOwn(place.at, r.name));
  const { entities } = await ctx.conn.getMetadata();
  /** Запрошенные поля, которые у вида есть. Назначение платежа в список само не входит, а без него платёж не узнать. */
  const fieldsOf = (r: ResourceDef) => {
    const em = entities.get(publishedEntitySet(r, available) ?? "");
    const props = new Set((em?.properties ?? []).map((p) => p.name));
    const own = fields.filter((name) => resolveHeaderField({ r, props, em }, name).kind === "ok");
    return [...new Set([...own, ...(props.has(PURPOSE) ? [PURPOSE] : [])])].join(",");
  };
  const client = ctx.conn.client;
  const { value: answers } = await withReadScope(
    client,
    () =>
      Promise.all(
        kinds.map(async (r) => {
          const set = publishedEntitySet(r, available)!;
          try {
            if (!place && (await isEmptySet(client, set, () => hasNone(ctx, set)))) return { r, empty: true };
            const asked = fieldsOf(r);
            const own = {
              ...query,
              limit: String(limit),
              ...(asked ? { fields: asked } : {}),
              // Итоги всего отбора посчитаны на первой странице: у дочитываемых видов они были бы частью.
              ...(place ? { offset: String(place.at[r.name]), totals: "false" } : {}),
            };
            const page = await kindList(ctx, r, own, sort);
            noteFound(client, set, page.list.data.length > 0);
            return { r, page };
          } catch (e) {
            return { r, error: e, problem: problemDetails(e) };
          }
        }),
      ),
    SEARCH_READS,
  );
  const read = answers.flatMap((a) => (a.page ? [a.page] : []));
  const refused = answers.flatMap((a) => (a.problem ? [a] : []));
  // Ошибка в самом запросе (нет такого параметра, не найден контрагент) у всех видов одна — её и называем.
  if (!read.length && refused.length)
    throw (refused.find((a) => a.problem!.code !== "unknown_filter") ?? refused[0]!).error;
  const skipped = new Map<string, string[]>();
  const failed: DocumentSearch["failed"] = (place?.failed ?? []).map((resource) => ({
    resource,
    code: "not_read",
    detail: "Вид не прочитался на предыдущей странице поиска: повторите поиск без cursor.",
  }));
  for (const { r, problem } of refused) {
    if (problem!.code === "unknown_filter") {
      const filter = String(problem!.field ?? "");
      skipped.set(filter, [...(skipped.get(filter) ?? []), r.name]);
    } else
      failed.push({
        resource: r.name,
        code: String(problem!.code),
        detail: String(problem!.detail ?? problem!.title),
      });
  }
  const found = read.filter(({ list }) => list.data.length);
  /** Поле, запрошенное именем 1С, строка списка называет общим именем. */
  const shownOf = (r: ResourceDef) => [
    ...SHOWN,
    ...r.fields
      .filter((f) => fields.some((name) => [f.name, ...f.onec, ...f.aliases].includes(name)))
      .map((f) => f.name),
  ];
  const picked = merged(
    found.map(({ r, list }) =>
      list.data.map((row) => ({
        resource: r.name,
        ...Object.fromEntries(
          shownOf(r)
            .filter((key) => row[key] !== undefined)
            .map((key) => [key, row[key]]),
        ),
        ...ownFields(row, fields),
      })),
    ),
    sort,
    limit,
  );
  const { data, unread } = expand
    ? await withRows(
        ctx,
        found.map(({ r }) => r),
        picked,
        expand,
      )
    : { data: picked, unread: [] };
  failed.push(...unread);
  // Вид дочитан, когда показаны все его строки и в 1С их больше нет. Вид без находок, упёршийся в предел просмотра,
  // тоже не дочитан: «не найдено» о нём ещё не сказать.
  const at = Object.fromEntries(
    read.flatMap(({ r, list, from, after, next }) => {
      const shown = data.filter((row) => row.resource === r.name).length;
      if (shown === list.data.length) return list.page.hasMore ? [[r.name, next]] : [];
      return [[r.name, shown ? after[shown - 1]! : from]];
    }),
  );
  const hasMore = Object.keys(at).length > 0;
  const totals = place
    ? place.totals
    : read.some(({ list }) => list.totals)
      ? totalsOf(read.map(({ list }) => list.totals))
      : undefined;
  const seen = new Set<string>();
  return {
    resource: "documents",
    path: "/v1/documents",
    appliedFilters: Object.assign({}, ...read.map(({ list }) => list.appliedFilters)) as Record<
      string,
      unknown
    >,
    ...(totals ? { totals } : {}),
    page: {
      limit,
      hasMore,
      complete: !failed.length && !hasMore,
      ...(hasMore
        ? {
            nextCursor: encodePlace({
              q: Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value)])),
              at,
              failed: failed.map(({ resource }) => resource),
              ...(totals ? { totals } : {}),
            }),
          }
        : {}),
    },
    kinds: found.map(({ r, list }) => ({
      resource: r.name,
      title: r.title,
      path: resourcePath(r),
      ...(list.totals ? { totals: list.totals } : {}),
      shown: data.filter((row) => row.resource === r.name).length,
    })),
    checked: read.length + answers.filter((a) => a.empty).length,
    skipped: [...skipped].map(([filter, resources]) => ({ filter, resources })),
    failed,
    asOf: new Date().toISOString(),
    // Одно и то же уведомление (принят синоним параметра) приходит от каждого вида.
    warnings: [
      ...warnings,
      ...(data.length < picked.length
        ? [
            {
              code: "response_truncated",
              detail: `Со строками поместилось ${data.length} документов из ${picked.length}, остальные — по page.nextCursor.`,
            },
          ]
        : []),
      ...read
        .flatMap(({ list }) => list.warnings)
        .filter((w) => {
          const key = JSON.stringify([w.code, w.param, w.detail]);
          return !seen.has(key) && seen.add(key);
        }),
    ],
    data,
  };
}

/** Счётчики видов вместе. Хотя бы у одного вида итог неполный — общего числа нет. */
function totalsOf(all: ReadonlyArray<ListTotals | undefined>): Omit<ListTotals, "byCurrency"> {
  if (all.some((t) => !t?.complete)) return { complete: false };
  const sum = (key: "count" | "posted" | "drafts") => all.reduce((n, t) => n + (t![key] ?? 0), 0);
  return { count: sum("count"), posted: sum("posted"), drafts: sum("drafts"), complete: true };
}

/** Реквизиты сверх общих полей строки: назначение платежа и запрошенные в fields. */
function ownFields(row: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const { [PURPOSE]: purpose, ...rest } = (row.attributes ?? {}) as Record<string, unknown>;
  return {
    ...(purpose ? { purpose } : {}),
    ...(fields.length && Object.keys(rest).length ? { attributes: rest } : {}),
  };
}

/** Документ без суммы (кадровый приказ) — всегда после остальных. */
function compared(a: Record<string, unknown>, b: Record<string, unknown>, sort: string): number {
  const by = sort.replace(/^-/, "");
  if (a[by] === undefined || b[by] === undefined)
    return Number(a[by] === undefined) - Number(b[by] === undefined);
  const order = by === "amount" ? Number(a[by]) - Number(b[by]) : String(a[by]).localeCompare(String(b[by]));
  return sort.startsWith("-") ? -order : order;
}

/**
 * Строки табличных частей — только у отобранных документов, по видам, одним запросом на вид. Ответ не длиннее
 * ODATA_MAX_RESPONSE_CHARS: не поместившиеся документы отрезаны с конца, а не отданы без строк.
 */
async function withRows(
  ctx: CoreContext,
  kinds: readonly ResourceDef[],
  picked: Array<Record<string, unknown> & { resource: string }>,
  expand: string,
): Promise<{
  data: Array<Record<string, unknown> & { resource: string }>;
  unread: DocumentSearch["failed"];
}> {
  const tables = new Map<string, Record<string, unknown>>();
  const unread: DocumentSearch["failed"] = [];
  await withReadScope(
    ctx.conn.client,
    () =>
      Promise.all(
        kinds.map(async (r) => {
          const ids = picked.filter((row) => row.resource === r.name).map((row) => String(row.id));
          try {
            for (let i = 0; i < ids.length; i += ROWS_PAGE) {
              const query = {
                ids: ids.slice(i, i + ROWS_PAGE).join(","),
                limit: String(ROWS_PAGE),
                totals: "false",
                deleted: "include",
                expand,
              };
              for (let cursor: string | undefined, first = true; first || cursor; first = false) {
                const page = await listResource(ctx, r.name, cursor ? { cursor, totals: "false" } : query);
                for (const row of page.data)
                  tables.set(String(row.id), {
                    tables: row.tables ?? {},
                    ...(row.rowNames ? { rowNames: row.rowNames } : {}),
                  });
                cursor = page.page.nextCursor;
              }
            }
          } catch (e) {
            const problem = problemDetails(e);
            // Названной части у этого вида нет — документ остаётся без строк, это не сбой чтения.
            if (problem.code !== "unknown_field")
              unread.push({ resource: r.name, code: problem.code, detail: problem.detail });
          }
        }),
      ),
    SEARCH_READS,
  );
  const room = ctx.conn.behavior.maxResponseChars ?? DEFAULT_MAX_RESPONSE_CHARS;
  const data: Array<Record<string, unknown> & { resource: string }> = [];
  let size = 0;
  for (const row of picked) {
    const full = { ...row, ...tables.get(String(row.id)) };
    size += JSON.stringify(full).length;
    if (size > room && data.length) break;
    data.push(full);
  }
  return { data, unread };
}
