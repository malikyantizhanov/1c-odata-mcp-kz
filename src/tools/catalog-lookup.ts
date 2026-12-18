import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import { catalogFields } from "../odata/catalog-fields.js";
import { ODataError } from "../odata/errors.js";
import {
  FUZZY_SURE,
  fuzzyCandidates,
  nameScore,
  normalizeName,
  soleStrong,
  taxIdFilter,
} from "../odata/fuzzy.js";
import { guidValue } from "../odata/guid.js";
import { fetchAll, fetchCatalogMatches } from "../odata/pagination.js";
import { ensurePublished } from "../odata/publication.js";
import {
  and,
  buildQuery,
  cmp,
  contains,
  exactNameTerms,
  or,
  odataString,
  withTextFilter,
} from "../odata/query.js";
import type { ODataEntity } from "../types/odata.js";
import { codeFilterValues, noAccessMessage } from "./catalog-read.js";

/** Кандидат из справочника: строка, ссылка, название, оценка 0..1 и совпало ли название буквально. */
export interface CatalogHit {
  row: ODataEntity;
  ref: string;
  name: string;
  score: number;
  /** Название совпало буквально (без учёта регистра, кавычек и пробелов). */
  literal: boolean;
  /** Найден только по расшифровке сокращения (ПО → программного обеспечения) — сам не подставляется. */
  viaAlias?: boolean;
}

/**
 * Подбор элемента справочника без исключений «не найден / неоднозначно» (общий для resolveCatalogItem, понятных
 * полей записи и read.document.prepare_document):
 *  • found — ровно один точный (guid, БИН, код, точное название или то же название без ОПФ/регистра/азбуки);
 *  • probable — ровно один сильный (оценка ≥ 0.9), не точный: подставить можно, но спросить;
 *  • choose — несколько точных/сильных или только слабые (0.6–0.9);
 *  • not_found — ничего (guid помеченного на удаление — тоже, с deleted).
 * how — на каком шаге остановились: guid → taxId → code → exact → contains → fuzzy; total — сколько строк нашёл шаг.
 */
export interface CatalogCandidates {
  status: "found" | "probable" | "choose" | "not_found";
  how: "guid" | "taxId" | "code" | "exact" | "contains" | "fuzzy";
  match?: CatalogHit | undefined;
  candidates: CatalogHit[];
  total: number;
  deleted?: boolean;
}

export interface CatalogCandidatesOptions {
  /** Доп. отбор на сервере (владелец, Услуга). */
  filter?: string | undefined;
  /** Доп. поля строк (БИН, код, Услуга…). */
  select?: string[];
  /** Сколько вариантов вернуть (по умолчанию 10). */
  limit?: number;
  /** Цифры — БИН/ИИН (12 цифр — точно, 4–11 — часть), если у справочника есть такое поле. */
  taxId?: boolean;
  /** Только цифры — код справочника (по умолчанию да). */
  code?: boolean;
  /** Группы тоже (по умолчанию — только элементы). */
  folders?: boolean;
  /** Варианты запроса: текст в кавычках и название без ОПФ — для вхождения (по умолчанию нет). */
  variants?: boolean;
  /** Доп. запросы только для вариантов (расшифровки сокращений): найденное ими само не подставляется. */
  aliases?: string[];
  /** Сколько строк вхождения читать (по умолчанию 21). */
  scan?: number;
  /** Шаг «точное название» уже выполнен пакетом (catalogExactBatch) и ничего не дал. */
  skipExact?: boolean;
  /** Поиск для отдельного разрешения ссылок должен различать отказ чтения и пустую выдачу. */
  propagateLookupErrors?: boolean;
}

/** Для буквального сравнения: регистр, ё/е, кавычки и пробелы не важны. */
const literalKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/["'«»“”„]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Текст в кавычках («…», „…“, "…") — самое точное в запросе: из «тоо „пупки“» берём «пупки». */
export function quotedPart(text: string): string | undefined {
  const m = /[«„“"]([^«»„“”"]{2,})[»“”"]/.exec(text);
  return m?.[1]?.trim() || undefined;
}

/** Общее для подбора: поля справочника, отбор «живых» элементов, $select и кандидат из строки для запроса text. */
async function lookupBase(conn: Connection, entity: string, opts: CatalogCandidatesOptions) {
  const fields = await catalogFields(conn, entity);
  const props = (await conn.getMetadata()).entities.get(entity)?.properties ?? [];
  const has = (n: string) => props.some((p) => p.name === n);
  const live = and(
    fields.isFolder && !opts.folders ? cmp(fields.isFolder, "eq", "false") : undefined,
    has("DeletionMark") ? cmp("DeletionMark", "eq", "false") : undefined,
    opts.filter,
  );
  const select = [
    ...new Set([fields.ref, fields.name, ...(opts.select ?? []).filter((f) => !props.length || has(f))]),
  ];
  const hitFor =
    (text: string) =>
    (row: ODataEntity, score: number, viaAlias = false): CatalogHit => ({
      row,
      ref: String(guidValue(row[fields.ref]) ?? row[fields.ref]),
      name: String(row[fields.name] ?? ""),
      score,
      literal: literalKey(String(row[fields.name] ?? "")) === literalKey(text),
      ...(viaAlias ? { viaAlias } : {}),
    });
  return { fields, has, live, select, hitFor };
}

/** Шаг «точное название» сразу для многих запросов: столько названий в одном отборе (5 вариантов регистра на каждое). */
const EXACT_BATCH = 12;

/**
 * Точные названия нескольких запросов одним чтением на EXACT_BATCH названий (строки prepare: 15 услуг — 2 запроса
 * вместо 15). По каждому тексту — результат шага «точное название» catalogCandidates (found — одно, choose —
 * несколько) или undefined: точного нет, дальше обычный подбор с skipExact. guid, БИН и только цифры (код) сюда не
 * попадают — у них свои шаги.
 */
export async function catalogExactBatch(
  conn: Connection,
  entity: string,
  texts: readonly string[],
  opts: CatalogCandidatesOptions = {},
): Promise<Map<string, CatalogCandidates | undefined>> {
  const { fields, live, select, hitFor } = await lookupBase(conn, entity, opts);
  const limit = opts.limit ?? 10;
  const todo = [...new Set(texts.map((t) => t.trim()))].filter(
    (t) =>
      t &&
      !guidValue(t) &&
      !(opts.code !== false && /^\d+$/.test(t)) &&
      !(opts.taxId && fields.inn && /^\d[\d\s]*$/.test(t)),
  );
  const chunks: string[][] = [];
  for (let i = 0; i < todo.length; i += EXACT_BATCH) chunks.push(todo.slice(i, i + EXACT_BATCH));
  const found = await Promise.all(
    chunks.map((chunk) =>
      withTextFilter((term) =>
        fetchCatalogMatches(
          conn.client,
          entity,
          {
            terms: chunk.flatMap((t) => exactNameTerms(fields.name, t, term)),
            filter: live || undefined,
            select,
          },
          50,
        ),
      ),
    ),
  );
  const rows = found.flat();
  const out = new Map<string, CatalogCandidates | undefined>();
  for (const t of todo) {
    const hit = hitFor(t);
    const exact = rows.filter((r) => literalKey(String(r[fields.name] ?? "")) === literalKey(t));
    const hits = exact.map((r) => hit(r, 1));
    out.set(
      t,
      hits.length === 1
        ? { status: "found", how: "exact", match: hits[0], candidates: hits, total: 1 }
        : hits.length > 1
          ? { status: "choose", how: "exact", candidates: hits.slice(0, limit), total: hits.length }
          : undefined,
    );
  }
  return out;
}

export async function catalogCandidates(
  conn: Connection,
  entity: string,
  value: string,
  opts: CatalogCandidatesOptions = {},
): Promise<CatalogCandidates> {
  const text = value.trim();
  const limit = opts.limit ?? 10;
  const { fields, has, live, select, hitFor } = await lookupBase(conn, entity, opts);
  const hit = hitFor(text);
  const scoreOf = (row: ODataEntity) =>
    Math.max(
      ...[fields.name, fields.fullName].filter(Boolean).map((f) => nameScore(text, String(row[f] ?? ""))),
    );
  const sorted = (hits: CatalogHit[]) =>
    hits.sort((a, b) => Number(b.literal) - Number(a.literal) || b.score - a.score);
  const result = (
    how: CatalogCandidates["how"],
    status: CatalogCandidates["status"],
    hits: CatalogHit[],
    match?: CatalogHit,
  ): CatalogCandidates => ({
    status,
    how,
    ...(match ? { match } : {}),
    candidates: hits.slice(0, limit),
    total: hits.length,
  });
  const find = (filter: string | undefined, maxRows: number) =>
    fetchAll(
      conn.client,
      entity,
      { select, filter: and(filter, live) || undefined, orderby: `${fields.name},${fields.ref}` },
      50,
      maxRows,
    ).then((r) => r.rows);

  // 1. Ссылка.
  const guid = guidValue(text);
  if (guid) {
    const row = await conn.client
      .getEntity(
        `${entity}(guid'${guid}')${buildQuery({ select: [...select, ...(has("DeletionMark") ? ["DeletionMark"] : [])] })}`,
      )
      .catch((e: unknown) => {
        if (e instanceof ODataError && e.kind === "not_found") return undefined;
        throw e;
      });
    if (!row) return result("guid", "not_found", []);
    const h = { ...hit(row, 1), ref: guid };
    if (row["DeletionMark"] === true) return { ...result("guid", "not_found", [], h), deleted: true };
    return result("guid", "found", [h], h);
  }
  // 2. БИН/ИИН.
  const digits = text.replace(/\s+/g, "");
  const tax = opts.taxId && fields.inn ? taxIdFilter(fields.inn, digits) : undefined;
  if (tax) {
    const rows = await find(tax, 21);
    const hits = rows.map((r) => hit(r, digits.length === 12 ? 1 : 0.9));
    if (hits.length === 1) return result("taxId", "found", hits, hits[0]);
    if (hits.length || digits.length === 12)
      return result("taxId", hits.length ? "choose" : "not_found", hits);
  }
  // 3. Код (только цифры): точное совпадение с нормализацией нулей.
  if (opts.code !== false && /^\d+$/.test(text) && fields.code) {
    let length: number | undefined;
    try {
      const sample = await conn.client.getCollection(entity + buildQuery({ select: [fields.code], top: 1 }));
      const first = sample.value?.[0]?.[fields.code];
      length = typeof first === "string" && first ? first.length : undefined;
    } catch {
      // образец кода не прочитан — ищем по введённым вариантам
    }
    const rows = await find(
      or(...codeFilterValues(text, length).map((c) => cmp(fields.code, "eq", odataString(c)))),
      11,
    );
    const hits = rows.map((r) => hit(r, 1));
    if (hits.length === 1) return result("code", "found", hits, hits[0]);
    if (hits.length) return result("code", "choose", hits);
  }
  // 4. Точное название (варианты регистра). НаименованиеПолное eq не используем: в БК КЗ это 500.
  // skipExact — шаг уже сделан пакетом (catalogExactBatch) и точного нет.
  const exact = opts.skipExact
    ? []
    : await withTextFilter((term) =>
        fetchCatalogMatches(
          conn.client,
          entity,
          { terms: exactNameTerms(fields.name, text, term), filter: live || undefined, select },
          50,
        ),
      ).then((rows) => rows.filter((r) => literalKey(String(r[fields.name] ?? "")) === literalKey(text)));
  if (exact.length === 1) return result("exact", "found", [hit(exact[0]!, 1)], hit(exact[0]!, 1));
  if (exact.length > 1)
    return result(
      "exact",
      "choose",
      exact.map((r) => hit(r, 1)),
    );
  // 5. Вхождение: весь текст; с вариантами — ещё текст в кавычках и название без ОПФ.
  const queries = [
    text,
    ...(opts.variants ? [quotedPart(text), normalizeName(text)].filter((q): q is string => !!q) : []),
  ].filter((q, i, all) => q.length >= 2 && all.findIndex((x) => x.toLowerCase() === q.toLowerCase()) === i);
  for (const q of queries) {
    const rows = await find(contains(fields.name, q), opts.scan ?? 21);
    if (!rows.length) continue;
    const hits = sorted(rows.map((r) => hit(r, scoreOf(r))));
    const literal = hits.filter((h) => h.literal);
    if (literal.length === 1) return result("contains", "found", hits, literal[0]);
    const same = hits.filter((h) => h.score >= 0.98);
    if (same.length === 1) return result("contains", "found", hits, same[0]);
    if (same.length > 1 || literal.length > 1) return result("contains", "choose", hits);
    const strong = hits.length === 1 && hits[0]!.score >= FUZZY_SURE ? hits[0] : soleStrong(hits);
    return result("contains", strong ? "probable" : "choose", hits, strong);
  }
  // 6. Похожее написание (ё/е, кавычки, латиница ↔ кириллица, опечатки) и расшифровки сокращений.
  const fuzzy = (q: string) =>
    fuzzyCandidates(conn, entity, q, {
      nameFields: [fields.name, fields.fullName].filter(Boolean),
      select: [...select, fields.fullName].filter(Boolean),
      filter: live || undefined,
      limit,
    }).catch((e: unknown) => {
      if (opts.propagateLookupErrors || e instanceof InputError) throw e;
      return [];
    });
  const direct = (await fuzzy(text)).map((h) => hit(h.row, h.score));
  const byRef = new Map(direct.map((h) => [h.ref, h]));
  for (const alias of opts.aliases ?? [])
    for (const h of await fuzzy(alias)) {
      const ah = hit(h.row, h.score, true);
      const prev = byRef.get(ah.ref);
      if (!prev) byRef.set(ah.ref, ah);
      else if (prev.score < ah.score) byRef.set(ah.ref, { ...ah, viaAlias: true });
    }
  const hits = sorted([...byRef.values()]);
  if (!hits.length) return result("fuzzy", "not_found", []);
  const own = hits.filter((h) => !h.viaAlias);
  const same = own.filter((h) => h.score >= 0.98);
  if (same.length === 1 && hits.filter((h) => h.score >= 0.98).length === 1)
    return result("fuzzy", "found", hits, same[0]);
  const strong = soleStrong(hits);
  if (strong && !strong.viaAlias) return result("fuzzy", "probable", hits, strong);
  return result("fuzzy", "choose", hits);
}

/**
 * Элемент справочника по Ref_Key, по коду (только цифры: точный код с нормализацией нулей) или по названию: точное совпадение, иначе по части названия. Группы и помеченные на
 * удаление не берутся. Не найден или неоднозначен — InputError с вариантами (модель уточняет у пользователя).
 */
export async function resolveCatalogItem(
  conn: Connection,
  entity: string,
  value: string,
  label: string,
): Promise<{ ref: string; name: string }> {
  const text = value.trim();
  ensurePublished(await conn.available(), entity, `Справочник «${label}»`);
  let found: CatalogCandidates;
  try {
    found = await catalogCandidates(conn, entity, text, {
      select: [(await catalogFields(conn, entity)).fullName].filter(Boolean),
      scan: 11,
    });
  } catch (e) {
    if (e instanceof ODataError && e.kind === "auth") throw new InputError(noAccessMessage(entity, e.status));
    throw e;
  }
  const list = (hits: CatalogHit[]) => hits.map((h) => `«${h.name}» (${h.ref})`).join("; ");
  const pick = (h: CatalogHit) => ({ ref: h.ref, name: h.name });
  switch (found.how) {
    case "guid":
      if (found.match) return pick(found.match);
      throw new InputError(`${label}: элемента ${guidValue(text) ?? text} нет в ${entity}.`);
    case "code":
      if (found.status === "found") return pick(found.match!);
      throw new InputError(
        `${label} с кодом «${text}» неоднозначна: ${list(found.candidates)}. Передайте Ref_Key.`,
      );
    case "exact":
    case "contains":
      if (found.total === 1 || (found.how === "exact" && found.match))
        return pick(found.match ?? found.candidates[0]!);
      throw new InputError(
        `${label} «${text}» неоднозначна: ${list(found.candidates.slice(0, 10))}${found.total > 10 ? " и другие" : ""}. Передайте Ref_Key или точное название.`,
      );
    default:
      break;
  }
  // Вхождения нет — похожие по написанию: тот же текст с точностью до регистра, ё/е и кавычек — это он и есть.
  const similar = found.candidates.filter((h) => !h.viaAlias);
  const same = similar.filter((h) => h.score >= 0.98);
  if (same.length === 1) return pick(same[0]!);
  throw new InputError(
    similar.length
      ? `${label} «${text}» не найдена в ${entity} точно; похожие (score 0..1): ` +
          similar.map((h) => `«${h.name}» (${h.ref}, score ${h.score})`).join("; ") +
          ". Передайте Ref_Key нужной (уточните у пользователя)."
      : `${label} «${text}» не найдена в ${entity} ни по вхождению, ни по похожему написанию. Посмотрите список: ` +
          `read.catalog.list_catalog (entitySet=${entity}), затем передайте Ref_Key или точное название. ` +
          "Нужного элемента может не быть — тогда его заводят в 1С.",
  );
}
