import { ProblemError } from "../errors.js";
import type { CallWarning } from "../tools/call-log.js";
import { nameKey } from "./resource-names.js";

/**
 * Грамматика параметров списков (этап 1 плана REST, §4): синонимы параметров, которые агент передавал на проде
 * (inventory.md: counterparty вместо counterpartyRef, amount/date, includeDeleted, per_page, русские и 1С-имена),
 * применяются с предупреждением autocorrected; неизвестный параметр — ошибка unknown_filter со списком допустимых.
 * Раньше SDK молча выбрасывал незнакомые ключи — выборка тихо расширялась (7,5 % поисков на проде).
 *
 * Синонимы сравниваются без учёта регистра и «ё». Значение синонима может раскладываться на несколько параметров
 * (amount → minAmount = maxAmount, date → from = to).
 */

type Expand = (value: unknown) => Record<string, unknown>;
type Alias = string | { to: string; expand: Expand; note?: string };

export interface ToolGrammar {
  /** Синоним → канонический параметр (или разложение значения). */
  aliases: Readonly<Record<string, Alias>>;
  /** Неизвестный параметр — ошибка (иначе SDK молча выбросит ключ). */
  strict: boolean;
  /** Чем смотреть допустимые поля и значения. */
  useTool?: string;
}

const exactRange =
  (lo: string, hi: string): Expand =>
  (v) => ({ [lo]: v, [hi]: v });
/** deleted=include|only|exclude (REST) → includeDeleted. */
const inclusion =
  (to: string): Expand =>
  (v) => ({
    [to]:
      typeof v === "string"
        ? !/^(exclude|false|no|0|нет)$/i.test(v.trim())
        : v === undefined
          ? v
          : Boolean(v),
  });

const DB: Record<string, Alias> = {
  db: "database",
  base: "database",
  база: "database",
  database_name: "database",
};
const PAGE: Record<string, Alias> = {
  skip: "offset",
  $skip: "offset",
  top: "limit",
  $top: "limit",
  per_page: "limit",
  perpage: "limit",
  pagesize: "limit",
  page_size: "limit",
  maxresults: "limit",
  max_results: "limit",
  orderby: "sort",
  order_by: "sort",
  $orderby: "sort",
  sortby: "sort",
  sort_by: "sort",
  order: "sort",
  сортировка: "sort",
};

const SEARCH_DOCUMENTS: ToolGrammar = {
  strict: true,
  useTool: "read.schema.describe_entity",
  aliases: {
    ...DB,
    ...PAGE,
    documenttype: "entitySet",
    doctype: "entitySet",
    entity: "entitySet",
    entityname: "entitySet",
    entity_set: "entitySet",
    документ: "entitySet",
    вид: "entitySet",
    counterparty: "counterpartyRef",
    counterpartyid: "counterpartyRef",
    counterpartykey: "counterpartyRef",
    counterparty_ref: "counterpartyRef",
    контрагент: "counterpartyRef",
    контрагент_key: "counterpartyRef",
    organizationref: "organization",
    организация: "organization",
    организация_key: "organization",
    datefrom: "from",
    date_from: "from",
    fromdate: "from",
    startdate: "from",
    start_date: "from",
    periodstart: "from",
    period_start: "from",
    с: "from",
    датаначала: "from",
    начало: "from",
    dateto: "to",
    date_to: "to",
    todate: "to",
    enddate: "to",
    end_date: "to",
    periodend: "to",
    period_end: "to",
    по: "to",
    датаокончания: "to",
    конец: "to",
    date: { to: "from+to", expand: exactRange("from", "to"), note: "дата → период from=to" },
    дата: { to: "from+to", expand: exactRange("from", "to"), note: "дата → период from=to" },
    номер: "number",
    docnumber: "number",
    documentnumber: "number",
    search: "query",
    q: "query",
    text: "query",
    поиск: "query",
    numbercontains: "query",
    postedonly: "postedOnly",
    posted_only: "postedOnly",
    onlyposted: "postedOnly",
    проведен: "posted",
    проведенные: "postedOnly",
    amountmin: "minAmount",
    amount_min: "minAmount",
    minsum: "minAmount",
    sumfrom: "minAmount",
    amountfrom: "minAmount",
    суммаот: "minAmount",
    amountmax: "maxAmount",
    amount_max: "maxAmount",
    maxsum: "maxAmount",
    sumto: "maxAmount",
    amountto: "maxAmount",
    суммадо: "maxAmount",
    amount: {
      to: "minAmount+maxAmount",
      expand: exactRange("minAmount", "maxAmount"),
      note: "сумма → точное совпадение",
    },
    sum: {
      to: "minAmount+maxAmount",
      expand: exactRange("minAmount", "maxAmount"),
      note: "сумма → точное совпадение",
    },
    сумма: {
      to: "minAmount+maxAmount",
      expand: exactRange("minAmount", "maxAmount"),
      note: "сумма → точное совпадение",
    },
    суммадокумента: {
      to: "minAmount+maxAmount",
      expand: exactRange("minAmount", "maxAmount"),
      note: "сумма → точное совпадение",
    },
    purpose: "purposeContains",
    назначение: "purposeContains",
    назначениеплатежа: "purposeContains",
    comment: "commentContains",
    комментарий: "commentContains",
    видоперации: "operationKind",
    operationtype: "operationKind",
    operation_kind: "operationKind",
    select: "fields",
    columns: "fields",
    поля: "fields",
    extrafields: "fields",
  },
};

const LIST_CATALOG: ToolGrammar = {
  strict: true,
  useTool: "read.schema.describe_entity",
  aliases: {
    ...DB,
    ...PAGE,
    catalog: "entitySet",
    catalogname: "entitySet",
    entity: "entitySet",
    entityname: "entitySet",
    entity_set: "entitySet",
    справочник: "entitySet",
    search: "query",
    q: "query",
    text: "query",
    name: "query",
    description: "query",
    наименование: "query",
    поиск: "query",
    код: "code",
    owner_key: "owner",
    ownerkey: "owner",
    ownerref: "owner",
    владелец: "owner",
    владелец_key: "owner",
    counterparty: "owner",
    counterpartyref: "owner",
    контрагент: "owner",
    fields: "select",
    columns: "select",
    поля: "select",
    folders: { to: "includeFolders", expand: inclusion("includeFolders") },
    includegroups: "includeFolders",
    withfolders: "includeFolders",
    deleted: { to: "includeDeleted", expand: inclusion("includeDeleted") },
    withdeleted: "includeDeleted",
    showdeleted: "includeDeleted",
  },
};

export const TOOL_GRAMMARS: Readonly<Record<string, ToolGrammar>> = {
  "read.document.search_documents": SEARCH_DOCUMENTS,
  "read.catalog.list_catalog": LIST_CATALOG,
};

const ALIAS_INDEX = new Map(
  Object.entries(TOOL_GRAMMARS).map(([tool, g]) => [
    tool,
    new Map(Object.entries(g.aliases).map(([k, v]) => [nameKey(k), v] as const)),
  ]),
);

/** Ключи, которые всегда пропускаются (формат ответа). */
const SERVICE_KEYS = new Set(["raw"]);

/**
 * Применяет синонимы параметров. Канонический параметр уже задан с другим значением — ошибка conflicting_params
 * (непонятно, какой хотел агент). known — канонические параметры инструмента (ключи схемы).
 */
export function applyAliases(
  tool: string,
  args: Record<string, unknown>,
  known: ReadonlySet<string>,
): { args: Record<string, unknown>; warnings: CallWarning[] } {
  const index = ALIAS_INDEX.get(tool);
  if (!index || !args || typeof args !== "object") return { args, warnings: [] };
  const out: Record<string, unknown> = {};
  const warnings: CallWarning[] = [];
  const fromAlias = new Map<string, string>();
  for (const [key, value] of Object.entries(args))
    if (known.has(key) || SERVICE_KEYS.has(key)) out[key] = value;
  for (const [key, value] of Object.entries(args)) {
    if (known.has(key) || SERVICE_KEYS.has(key)) continue;
    // Тот же параметр в другом регистре («EntitySet», «Limit») — тоже синоним.
    const caseHit = [...known].find((k) => nameKey(k) === nameKey(key));
    const alias: Alias | undefined = caseHit ?? index.get(nameKey(key));
    if (!alias) {
      out[key] = value;
      continue;
    }
    const spread = typeof alias === "string" ? { [alias]: value } : alias.expand(value);
    for (const [to, v] of Object.entries(spread)) {
      if (Object.hasOwn(out, to) && JSON.stringify(out[to]) !== JSON.stringify(v))
        throw new ProblemError({
          code: "conflicting_params",
          what: `Параметры «${key}» и «${fromAlias.get(to) ?? to}» задают одно и то же (${to}) по-разному.`,
          hint: `Оставьте один: ${to}.`,
          param: key,
          status: 422,
        });
      out[to] = v;
      fromAlias.set(to, key);
    }
    warnings.push({
      code: "autocorrected",
      param: key,
      from: key,
      to: typeof alias === "string" ? alias : alias.to,
      detail:
        `Параметр «${key}» принят как «${typeof alias === "string" ? alias : alias.to}»` +
        (typeof alias === "object" && alias.note ? ` (${alias.note})` : "") +
        ".",
    });
  }
  return { args: out, warnings };
}

/** Неизвестные параметры после разбора схемой: строгий инструмент — ошибка unknown_filter. */
export function unknownParamsProblem(
  tool: string,
  args: Record<string, unknown>,
  parsed: Record<string, unknown>,
  known: ReadonlySet<string>,
): ProblemError | undefined {
  const grammar = TOOL_GRAMMARS[tool];
  if (!grammar?.strict || !args || typeof args !== "object") return undefined;
  const unknown = Object.keys(args).filter((k) => !SERVICE_KEYS.has(k) && !Object.hasOwn(parsed, k));
  if (!unknown.length) return undefined;
  const allowed = [...known].sort();
  return new ProblemError({
    code: "unknown_filter",
    what: `Параметр${unknown.length > 1 ? "ы" : ""} ${unknown.map((k) => `«${k}»`).join(", ")} не поддерживается в ${tool} — отбор не применён бы молча, поэтому запрос не выполнен.`,
    hint: `Допустимые параметры: ${allowed.join(", ")}. Поля документа для fields — ${grammar.useTool ?? "read.schema.describe_entity"}.`,
    param: unknown[0]!,
    allowedValues: allowed,
    ...(grammar.useTool ? { useTool: grammar.useTool } : {}),
    status: 422,
  });
}

/**
 * Сортировка: whitelist ресурса. Вход — «-date,number», «Date desc», «СуммаДокумента asc»; выход — $orderby с
 * тай-брейком по ссылке (стабильные страницы). Неизвестное поле — unknown_sort с допустимыми значениями.
 */
export function parseSort(
  sort: string | undefined,
  fields: Readonly<Record<string, { field: string; aliases: readonly string[] }>>,
  fallback: string,
  tieBreak: string,
): { orderby: string; applied: string } {
  const text = sort?.trim();
  if (!text) return { orderby: `${fallbackOrder(fallback, fields)},${tieBreak}`, applied: fallback };
  const parts: string[] = [];
  const applied: string[] = [];
  for (const raw of text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const m = /^([+-]?)\s*([^\s]+)(?:\s+(asc|desc))?$/i.exec(raw);
    const key = m ? nameKey(m[2]!) : "";
    const entry = Object.entries(fields).find(
      ([name, f]) =>
        nameKey(name) === key || nameKey(f.field) === key || f.aliases.some((a) => nameKey(a) === key),
    );
    if (!m || !entry) {
      const allowed = Object.keys(fields).flatMap((n) => [n, `-${n}`]);
      throw new ProblemError({
        code: "unknown_sort",
        what: `Сортировка «${raw}» не поддерживается.`,
        hint: `Допустимо: ${allowed.join(", ")} (минус — по убыванию), несколько — через запятую.`,
        param: "sort",
        allowedValues: allowed,
        status: 422,
      });
    }
    const desc = m[1] === "-" || m[3]?.toLowerCase() === "desc";
    parts.push(`${entry[1].field}${desc ? " desc" : ""}`);
    applied.push(`${desc ? "-" : ""}${entry[0]}`);
  }
  return { orderby: [...parts, tieBreak].join(","), applied: applied.join(",") };
}

function fallbackOrder(fallback: string, fields: Readonly<Record<string, { field: string }>>): string {
  return fallback
    .split(",")
    .map((s) => {
      const desc = s.startsWith("-");
      const f = fields[s.replace(/^-/, "")]!;
      return `${f.field}${desc ? " desc" : ""}`;
    })
    .join(",");
}
