import { createHash } from "node:crypto";
import { ProblemError } from "../errors.js";
import { parseSort } from "../odata/arg-grammar.js";
import { guidValue } from "../odata/guid.js";
import { nameKey } from "../odata/name-match.js";
import type { CallWarning } from "../tools/call-log.js";
import { resourcePath } from "./registry/index.js";
import type { FilterSpec, ResourceDef, SortSpec } from "./registry/types.js";

/**
 * Грамматика запросов списков ядра (план §4): канонические параметры ресурса из реестра, их синонимы (прод, русские,
 * имена реквизитов 1С) — с предупреждением autocorrected; неизвестный или неприменимый к объекту параметр — 422
 * unknown_filter (тихого расширения выборки нет); сортировка — whitelist; курсор — непрозрачный токен.
 */

export type RawQuery = Readonly<Record<string, unknown>>;

export interface ParsedQuery {
  /** Канонический фильтр → нормализованное значение (строкой). */
  filters: Record<string, string>;
  /** Отборы по реквизитам 1С по имени (только регистры: измерения по схеме). */
  attributeFilters: Record<string, string>;
  limit: number;
  offset: number;
  sort?: string;
  fields: string[];
  ids: string[];
  /** Табличные части, которые отдаются вместе с документами списка. */
  expand: string[];
  /** Считать итоги по всему отбору (документы; totals=false — не считать). */
  totals: boolean;
  warnings: CallWarning[];
}

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 500;
export const MAX_KEYS = 20;
/** Ссылки читаются одним запросом 1С деревом условий (orTree): 100 помещаются в адрес. */
export const MAX_IDS = 100;

const SERVICE_PARAMS = new Set(["database", "format", "$format"]);

/** Первый реквизит-кандидат, который есть у объекта (метаданных нет — первый по списку). */
export const firstPresent = (candidates: readonly string[] | undefined, props: ReadonlySet<string>) =>
  candidates?.find((c) => props.has(c)) ?? (props.size ? undefined : candidates?.[0]);

function invalid(
  param: string,
  what: string,
  hint?: string,
  allowedValues?: readonly string[],
): ProblemError {
  return new ProblemError({
    code: "invalid_value",
    what,
    ...(hint ? { hint } : {}),
    param,
    ...(allowedValues ? { allowedValues } : {}),
    status: 422,
  });
}

/** Значения через запятую, без пустых и повторов. */
export const listOf = (v: string | undefined): string[] => [
  ...new Set(
    (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];

/** Больше значений за один запрос не отбираем: условие «любое из» растёт в адресе на каждое. */
const ANY_OF = 20;

/** Значения отбора «любое из»: через «|», а номера, GUID и БИН — и через запятую (в них самих её не бывает). */
export const anyOf = (value: string): string[] => value.split("|");

function anyValues(spec: FilterSpec, text: string): string[] {
  const plain =
    spec.name === "number" || text.split(",").every((one) => /^(?:\d{12}|[0-9a-f-]{36})$/i.test(one.trim()));
  const values = [
    ...new Set(
      text
        .split(plain ? /[|,]/ : "|")
        .map((one) => one.trim())
        .filter(Boolean),
    ),
  ];
  if (values.length > ANY_OF)
    throw invalid(spec.name, `${spec.name}: не больше ${ANY_OF} значений за запрос.`);
  return values.length ? values : [text];
}

const asText = (param: string, value: unknown, many = false): string => {
  if (Array.isArray(value)) {
    const items = [...new Set(value.map((v) => String(v)))];
    if (items.length > 1 && !many && !["fields", "ids", "numbers", "expand"].includes(param))
      throw new ProblemError({
        code: "conflicting_params",
        what: `Параметр «${param}» передан несколько раз с разными значениями.`,
        hint: "Оставьте одно значение.",
        param,
        status: 422,
      });
    return items.join(",");
  }
  return value === undefined || value === null ? "" : String(value).trim();
};

const TRUE = /^(true|1|yes|да|on)$/i;
const FALSE = /^(false|0|no|нет|off)$/i;

function bool(param: string, v: string): boolean {
  if (TRUE.test(v)) return true;
  if (FALSE.test(v)) return false;
  throw invalid(param, `«${param}»: ожидается true или false, получено «${v}».`, undefined, [
    "true",
    "false",
  ]);
}

/** 1С-значения категории контрагента ↔ enum API (refilters.ts COUNTERPARTY_KINDS). */
export const COUNTERPARTY_TYPES: Readonly<Record<string, string>> = {
  "legal-entity": "ЮрЛицо",
  "sole-proprietor": "ИП",
  individual: "ФизЛицо",
  "non-resident": "Нерезидент",
  government: "Госорган",
};

/**
 * Значение синонима → значение канонического параметра. includeDeleted=true → deleted=include; DeletionMark=true →
 * deleted=only; postedOnly=false → posted=any; includeDismissed=true → status=all; 1С-категория → enum.
 */
function aliasValue(spec: FilterSpec, alias: string, value: string): string {
  const a = nameKey(alias);
  if (spec.name === "deleted" || spec.name === "folders") {
    if (/^include/.test(a) || a === "withdeleted" || a === "showdeleted")
      return bool(alias, value) ? "include" : "exclude";
    if (a === "deletionmark" || a === "isfolder") return bool(alias, value) ? "only" : "exclude";
  }
  if (spec.name === "posted" && (a === "postedonly" || a === "onlyposted"))
    return bool(alias, value) ? "true" : "any";
  if (spec.name === "status" && a === "includedismissed") return bool(alias, value) ? "all" : "active";
  return value;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Проверка и нормализация значения по типу фильтра. */
function normalize(spec: FilterSpec, value: string, named = false): string {
  const p = spec.name;
  if (spec.name === "counterpartyType") {
    const byOnec = Object.entries(COUNTERPARTY_TYPES).find(([, v]) => nameKey(v) === nameKey(value));
    if (byOnec) return byOnec[0];
  }
  switch (spec.type) {
    case "date": {
      const day = value.slice(0, 10);
      if (!DATE_RE.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`)))
        throw invalid(p, `«${p}»: дата в формате YYYY-MM-DD, получено «${value}».`);
      return day;
    }
    case "month": {
      const month = value.slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || (value.length > 7 && !DATE_RE.test(value.slice(0, 10))))
        throw invalid(p, `«${p}»: месяц в формате YYYY-MM, получено «${value}».`);
      return month;
    }
    case "list":
      return value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .join(",");
    case "number": {
      const n = Number(value.replace(",", "."));
      if (!value || !Number.isFinite(n)) throw invalid(p, `«${p}»: ожидается число, получено «${value}».`);
      return String(n);
    }
    case "boolean":
      return String(bool(p, value));
    case "enum": {
      // «Любой» у одних фильтров — any, у других — all: принимаем оба слова.
      const every = spec.values?.find((x) => x === "any" || x === "all");
      const hit =
        spec.values?.find((x) => nameKey(x) === nameKey(value)) ??
        (["any", "all"].includes(nameKey(value)) ? every : undefined);
      // Допустимые значения заданы явно — отклоняем чужие (в т.ч. у фильтров с реквизитом 1С: direction, Type…).
      if (!hit && spec.values?.length)
        throw invalid(
          p,
          `«${p}»: недопустимое значение «${value}».`,
          `Допустимо: ${spec.values.join(", ")}.`,
          spec.values,
        );
      return hit ?? value;
    }
    case "ref": {
      // Организацию — БИН/ИИН или названием (DECISIONS #7); контрагента — GUID, БИН/ИИН или названием.
      if (p === "organization") return value;
      if (p === "counterparty") {
        if (/^\d{12}$/.test(value)) return value;
        const guid = guidValue(value);
        if (guid) return guid;
        const name = value.trim();
        if (name) return name;
        throw invalid(p, `«${p}»: ожидается id (GUID), БИН/ИИН или название, получено «${value}».`);
      }
      const guid = guidValue(value);
      // В списках ссылку можно назвать кодом или названием («USD», «Основной склад») — ядро найдёт одну карточку.
      if (!guid && named && spec.ref && value) return value;
      if (!guid)
        throw invalid(
          p,
          `«${p}»: ожидается id (GUID), получено «${value}».`,
          spec.ref ? `Найти id: GET /v1/resolve?name=${spec.ref}, затем список ресурса с q=…` : undefined,
        );
      return guid;
    }
    case "guid-list": {
      const items = value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length > MAX_IDS) throw invalid(p, `«${p}»: не больше ${MAX_IDS} значений за запрос.`);
      const bad = items.filter((i) => !guidValue(i));
      if (bad.length) throw invalid(p, `«${p}»: не GUID: ${bad.join(", ")}.`);
      return items.map((i) => guidValue(i)!).join(",");
    }
    default:
      return value;
  }
}

/** Отбор по имени или синониму; у отбора по ссылке принимается и окончание Id: counterpartyId — это counterparty. */
export const filterNamed = <T>(index: ReadonlyMap<string, T>, key: string): T | undefined =>
  index.get(nameKey(key)) ?? (/[a-z]Id$/.test(key) ? index.get(nameKey(key.slice(0, -2))) : undefined);

/** Синоним → спецификация фильтра ресурса. */
export function filterIndex(
  r: Pick<ResourceDef, "filters">,
): Map<string, { spec: FilterSpec; alias: boolean }> {
  const index = new Map<string, { spec: FilterSpec; alias: boolean }>();
  for (const spec of r.filters) index.set(nameKey(spec.name), { spec, alias: false });
  for (const spec of r.filters)
    for (const a of spec.aliases) if (!index.has(nameKey(a))) index.set(nameKey(a), { spec, alias: true });
  return index;
}

const isRegister = (r: ResourceDef) =>
  r.kind === "accumulation-register" || r.kind === "information-register" || r.kind === "accounting-entries";

/**
 * Разбор параметров списка. props — реквизиты объекта по $metadata (пусто — метаданных нет, проверка применимости
 * пропускается). Ошибки — ProblemError 422 (unknown_filter, invalid_value, conflicting_params, cursor_mismatch).
 */
export function parseListQuery(
  r: ResourceDef,
  input: RawQuery,
  props: ReadonlySet<string> = new Set(),
): ParsedQuery {
  const raw = continued(r, input);
  const index = filterIndex(r);
  const filters: Record<string, string> = {};
  const from: Record<string, string> = {};
  const attributeFilters: Record<string, string> = {};
  const warnings: CallWarning[] = [];
  const unknown: string[] = [];
  for (const [key, rawValue] of Object.entries(raw)) {
    if (rawValue === undefined || SERVICE_PARAMS.has(key)) continue;
    const hit = filterNamed(index, key);
    if (!hit) {
      // Регистры: отбор по измерению/реквизиту именем 1С (план §2.3: «измерения по схеме»).
      if (isRegister(r) && props.has(key)) {
        attributeFilters[key] = asText(key, rawValue);
        continue;
      }
      unknown.push(key);
      continue;
    }
    const { spec } = hit;
    const text = asText(spec.name, rawValue, !!spec.many);
    const value =
      spec.many && spec.type === "ref"
        ? listOf(text)
            .map((one) => normalize(spec, one, true))
            .join(",") || normalize(spec, text, true)
        : spec.anyOf
          ? [...new Set(anyValues(spec, text).map((one) => normalize(spec, one, true)))].join("|")
          : normalize(spec, aliasValue(spec, key, text), true);
    const most = typeof spec.many === "number" ? spec.many : MAX_KEYS;
    if (spec.many && listOf(value).length > most)
      throw invalid(spec.name, `${spec.name}: не больше ${most} значений за запрос.`);
    if (Object.hasOwn(filters, spec.name) && filters[spec.name] !== value)
      throw new ProblemError({
        code: "conflicting_params",
        what: `Параметры «${key}» и «${from[spec.name]}» задают ${spec.name} по-разному.`,
        hint: `Оставьте один: ${spec.name}.`,
        param: key,
        status: 422,
      });
    filters[spec.name] = value;
    from[spec.name] = key;
    if (key !== spec.name)
      warnings.push({
        code: "autocorrected",
        level: "info",
        param: key,
        from: key,
        to: spec.name,
        detail: `Параметр «${key}» принят как «${spec.name}${value !== text ? `=${value}` : ""}».`,
      });
  }
  const allowed = r.filters.map((f) => f.name);
  if (unknown.length)
    throw new ProblemError({
      code: "unknown_filter",
      what:
        `Параметр${unknown.length > 1 ? "ы" : ""} ${unknown.map((k) => `«${k}»`).join(", ")} не поддерживается ` +
        `для ${resourcePath(r)} — запрос не выполнен, чтобы отбор не пропал молча.`,
      hint: `Допустимые параметры: ${allowed.join(", ")}. Схема — GET /v1/schema/${r.name}.`,
      param: unknown[0]!,
      allowedValues: allowed,
      details: { useEndpoint: `/v1/schema/${r.name}` },
      status: 422,
    });
  // Применимость: у фильтра по реквизиту 1С этого реквизита нет у объекта — тоже 422, а не пропуск (7,5 % на проде).
  // Фильтр по строкам табличной части (rows) проверяет ядро по метаданным части.
  if (props.size)
    for (const name of Object.keys(filters)) {
      const spec = r.filters.find((f) => f.name === name)!;
      if (spec.onec?.length && !spec.rows && !firstPresent(spec.onec, props))
        throw new ProblemError({
          code: "unknown_filter",
          what: `Фильтр «${name}» неприменим к ${resourcePath(r)}: в объекте 1С нет поля ${spec.onec.join(" / ")}.`,
          hint: `Допустимые параметры: ${allowed.join(", ")}.`,
          param: from[name] ?? name,
          allowedValues: allowed,
          details: { useEndpoint: `/v1/schema/${r.name}` },
          status: 422,
        });
    }
  if (filters.from && filters.to && filters.from > filters.to)
    throw invalid("from", `Период задан наоборот: from=${filters.from} позже to=${filters.to}.`);
  const asked = filters.limit ? Number(filters.limit) : DEFAULT_LIMIT;
  if (!Number.isInteger(asked) || asked < 1)
    throw invalid("limit", `limit — целое от 1 до ${MAX_LIMIT}, получено ${filters.limit}.`);
  const limit = Math.min(asked, MAX_LIMIT);
  // Полноту списка показывает page.complete; у отчёта страниц нет — там урезанный limit остаётся предупреждением.
  if (asked > limit) warnings.push({ ...limitCapped(asked, limit), level: "info" });
  const numbers = listOf(filters.numbers);
  if (numbers.length > MAX_KEYS)
    throw invalid("numbers", `numbers: не больше ${MAX_KEYS} номеров за запрос.`);
  const offsetParam = filters.offset ? Number(filters.offset) : 0;
  if (!Number.isInteger(offsetParam) || offsetParam < 0) throw invalid("offset", "offset — целое ≥ 0.");
  if (filters.offset !== undefined)
    warnings.push({
      code: "deprecated_param",
      level: "info",
      param: "offset",
      detail: "offset — устаревший способ продолжения: используйте page.nextCursor (cursor=…).",
    });
  const parsed: ParsedQuery = {
    filters: Object.fromEntries(
      Object.entries(filters).filter(
        ([k]) => !["limit", "cursor", "offset", "sort", "fields", "ids", "totals", "expand"].includes(k),
      ),
    ),
    attributeFilters,
    limit,
    offset: offsetParam,
    ...(filters.sort ? { sort: filters.sort } : {}),
    fields: listOf(filters.fields),
    ids: listOf(filters.ids),
    expand: listOf(filters.expand),
    totals: filters.totals !== "false",
    warnings,
  };
  if (filters.cursor) parsed.offset = decodeCursor(filters.cursor, queryHash(r, parsed));
  return parsed;
}

/** Больше предела строк за раз не бывает: отдаём предел и говорим об этом, а не отклоняем весь запрос. */
export const limitCapped = (asked: number, limit: number): CallWarning => ({
  code: "limit_capped",
  param: "limit",
  from: String(asked),
  to: String(limit),
  detail: `За один запрос — не больше ${limit} строк, отдано до ${limit} вместо ${asked}.`,
});

/**
 * Продолжение списка: отборы, сортировка и поля берутся из самого курсора, повторять их не нужно. Повторённые должны
 * совпасть — иначе cursor_mismatch.
 */
function continued(r: ResourceDef, raw: RawQuery): RawQuery {
  const index = filterIndex(r);
  const cursor = Object.entries(raw).find(([key, v]) => v && index.get(nameKey(key))?.spec.name === "cursor");
  return cursor ? { ...cursorQuery(asText("cursor", cursor[1])), ...raw } : raw;
}

export interface ParsedParams {
  /** Канонический параметр → нормализованное значение (строкой); без cursor. */
  params: Record<string, string>;
  /** Позиция продолжения из cursor (отчёты с paged). */
  offset: number;
  warnings: CallWarning[];
}

/**
 * Параметры отчёта или системного ресурса (обёртки над MCP-инструментами): та же грамматика, что у списков —
 * синонимы с предупреждением, неизвестный параметр — 422 unknown_filter, типы — 422 invalid_value; обязательный без
 * значения — 422 invalid_value; cursor — только у отчётов с продолжением (paged).
 */
export function parseParams(r: ResourceDef, input: RawQuery): ParsedParams {
  const raw = continued(r, input);
  const index = filterIndex(r);
  const params: Record<string, string> = {};
  const from: Record<string, string> = {};
  const warnings: CallWarning[] = [];
  const unknown: string[] = [];
  for (const [key, rawValue] of Object.entries(raw)) {
    if (rawValue === undefined || SERVICE_PARAMS.has(key)) continue;
    const hit = filterNamed(index, key);
    if (!hit) {
      unknown.push(key);
      continue;
    }
    const { spec } = hit;
    const text = asText(spec.name, rawValue);
    if (!text && spec.name === "subconto")
      throw invalid(spec.name, "Укажите непустое значение субконто — GUID, БИН/ИИН или наименование.");
    if (text === "") continue;
    const value = normalize(spec, aliasValue(spec, key, text));
    if (Object.hasOwn(params, spec.name) && params[spec.name] !== value)
      throw new ProblemError({
        code: "conflicting_params",
        what: `Параметры «${key}» и «${from[spec.name]}» задают ${spec.name} по-разному.`,
        hint: `Оставьте один: ${spec.name}.`,
        param: key,
        status: 422,
      });
    const capped = spec.name === "limit" && spec.max && Number(value) > spec.max ? spec.max : undefined;
    if (capped) warnings.push(limitCapped(Number(value), capped));
    params[spec.name] = capped ? String(capped) : value;
    from[spec.name] = key;
    if (key !== spec.name)
      warnings.push({
        code: "autocorrected",
        level: "info",
        param: key,
        from: key,
        to: spec.name,
        detail: `Параметр «${key}» принят как «${spec.name}${value !== text ? `=${value}` : ""}».`,
      });
  }
  const allowed = r.filters.map((f) => f.name);
  if (unknown.length)
    throw new ProblemError({
      code: "unknown_filter",
      what:
        `Параметр${unknown.length > 1 ? "ы" : ""} ${unknown.map((k) => `«${k}»`).join(", ")} не поддерживается ` +
        `для ${resourcePath(r)} — запрос не выполнен, чтобы отбор не пропал молча.`,
      hint: allowed.length
        ? `Допустимые параметры: ${allowed.join(", ")}. Схема — GET /v1/schema/${r.name}.`
        : `У ${resourcePath(r)} нет параметров.`,
      param: unknown[0]!,
      allowedValues: allowed,
      details: { useEndpoint: `/v1/schema/${r.name}` },
      status: 422,
    });
  const missing = r.filters.filter((f) => f.required && !params[f.name]).map((f) => f.name);
  if (missing.length)
    throw new ProblemError({
      code: "invalid_value",
      what: `Не хватает обязательных параметров ${resourcePath(r)}: ${missing.join(", ")}.`,
      hint: `Схема — GET /v1/schema/${r.name}.`,
      param: missing[0]!,
      allowedValues: missing,
      details: { missing },
      status: 422,
    });
  if (params.from && params.to && params.from > params.to)
    throw invalid("from", `Период задан наоборот: from=${params.from} позже to=${params.to}.`);
  if (params.limit !== undefined && (!Number.isInteger(Number(params.limit)) || Number(params.limit) < 1))
    throw invalid("limit", `limit — целое ≥ 1, получено ${params.limit}.`);
  const { cursor, ...rest } = params;
  const offset = cursor ? decodeCursor(cursor, paramsHash(r, rest)) : 0;
  return { params: rest, offset, warnings };
}

/** Отпечаток параметров отчёта для курсора (без limit и cursor). */
export function paramsHash(r: ResourceDef, params: Record<string, string>): string {
  const rest = Object.entries(params).filter(([k]) => k !== "limit" && k !== "cursor");
  return createHash("sha256")
    .update(JSON.stringify([r.name, rest.sort()]))
    .digest("hex")
    .slice(0, 16);
}

/** Отпечаток запроса для курсора: фильтры, сортировка, поля (не limit и не позиция). */
export function queryHash(
  r: ResourceDef,
  q: Pick<ParsedQuery, "filters" | "attributeFilters" | "sort" | "fields" | "ids"> & { expand?: string[] },
) {
  const canonical = JSON.stringify([
    r.name,
    Object.entries(q.filters).sort(),
    Object.entries(q.attributeFilters).sort(),
    q.sort ?? "",
    [...q.fields].sort(),
    [...q.ids].sort(),
    ...(q.expand?.length ? [[...q.expand].sort()] : []),
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * Курсор продолжения: «c1.» + base64url {o: позиция, h: отпечаток запроса, q: сам запрос списка}. Не подписан:
 * подмена равна обычному запросу с другими параметрами (доступ к данным не расширяет). Другие фильтры с этим курсором — 422 cursor_mismatch.
 */
export function encodeCursor(offset: number, hash: string, query?: Record<string, string>): string {
  const q = query && Object.keys(query).length ? { q: query } : {};
  return "c1." + Buffer.from(JSON.stringify({ o: offset, h: hash, ...q })).toString("base64url");
}

/** Отбор, сортировка и поля списка для курсора — каноническими именами. */
export function continuation(
  q: Pick<ParsedQuery, "filters" | "attributeFilters" | "sort" | "fields" | "ids"> & { expand?: string[] },
): Record<string, string> {
  return {
    ...q.filters,
    ...q.attributeFilters,
    ...(q.sort ? { sort: q.sort } : {}),
    ...(q.fields.length ? { fields: q.fields.join(",") } : {}),
    ...(q.ids.length ? { ids: q.ids.join(",") } : {}),
    ...(q.expand?.length ? { expand: q.expand.join(",") } : {}),
  };
}

/** Запрос из курсора; у повреждённого и старого курсора его нет — ошибку скажет decodeCursor. */
function cursorQuery(cursor: string): Record<string, string> {
  try {
    const { q } = JSON.parse(Buffer.from(cursor.slice(3), "base64url").toString("utf8")) as { q?: unknown };
    if (!q || typeof q !== "object") return {};
    return Object.fromEntries(
      Object.entries(q).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
  } catch {
    return {};
  }
}

export function decodeCursor(cursor: string, hash: string): number {
  let data: { o?: unknown; h?: unknown } | undefined;
  try {
    data = cursor.startsWith("c1.")
      ? JSON.parse(Buffer.from(cursor.slice(3), "base64url").toString("utf8"))
      : undefined;
  } catch {
    data = undefined;
  }
  if (!data || !Number.isSafeInteger(data.o) || (data.o as number) < 0 || typeof data.h !== "string")
    throw invalid(
      "cursor",
      "Курсор повреждён или от другой версии API.",
      "Начните список заново без cursor.",
    );
  if (data.h !== hash)
    throw new ProblemError({
      code: "cursor_mismatch",
      what: "Курсор выдан для другого запроса (фильтры, сортировка или поля отличаются).",
      hint: "Передавайте cursor с теми же параметрами, что и в первом запросе, или начните заново.",
      param: "cursor",
      status: 422,
    });
  return data.o as number;
}

/** Сортировка ресурса → $orderby (whitelist, тай-брейк). Нет сортировок у ресурса — без $orderby. */
export function orderBy(
  r: ResourceDef,
  sort: string | undefined,
  props: ReadonlySet<string>,
): { orderby: string | undefined; applied: string } {
  const fields = sortFields(r.sorts, props);
  if (!Object.keys(fields).length) {
    if (sort)
      throw new ProblemError({
        code: "unknown_sort",
        what: `Сортировка для ${resourcePath(r)} не поддерживается.`,
        param: "sort",
        allowedValues: [],
        status: 422,
      });
    return { orderby: undefined, applied: "" };
  }
  const tie = props.size === 0 || props.has("Ref_Key") ? "Ref_Key" : "";
  const fallback = (r.defaultSort ?? Object.keys(fields)[0]!)
    .split(",")
    .filter((s) => fields[s.replace(/^-/, "")])
    .join(",");
  const { orderby, applied } = parseSort(sort, fields, fallback || Object.keys(fields)[0]!, tie);
  return { orderby: orderby.replace(/,$/, ""), applied: applied + (tie ? ",id" : "") };
}

/** Сортировки ресурса, у которых есть реквизит в объекте: имя → {поле 1С, синонимы}. */
export function sortFields(
  sorts: readonly SortSpec[],
  props: ReadonlySet<string>,
): Record<string, { field: string; aliases: readonly string[] }> {
  const out: Record<string, { field: string; aliases: readonly string[] }> = {};
  for (const s of sorts) {
    const field = firstPresent(s.onec, props);
    if (field) out[s.name] = { field, aliases: s.aliases };
  }
  return out;
}
