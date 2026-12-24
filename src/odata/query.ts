import { isUnboundedComparison } from "./errors.js";
import { guidValue } from "./guid.js";

/**
 * Типобезопасный билдер OData-запросов (v3).
 *
 * Пользовательский ввод НИКОГДА не склеивается в $filter напрямую —
 * только через эти хелперы с корректным экранированием. Это защита
 * от инъекций в запрос и от сломанного синтаксиса.
 */

/** Экранирует строковый литерал OData: одинарная кавычка удваивается. */
export function odataString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** GUID-литерал OData v3: guid'xxxxxxxx-...'. Валидирует формат. */
export function odataGuid(value: string): string {
  const v = guidValue(value);
  if (!v) {
    throw new Error(`Некорректный GUID: ${value}`);
  }
  return `guid'${v}'`;
}

/** Условие «поле содержит подстроку» (OData v3: substringof). */
export function contains(field: string, substr: string): string {
  // Казахская «ә» и похожая латинская «ə» смешаны и в запросах, и в карточках одной базы — ищем обе.
  const spellings = new Set([
    substr,
    substr.replaceAll("ə", "ә").replaceAll("Ə", "Ә"),
    substr.replaceAll("ә", "ə").replaceAll("Ә", "Ə"),
  ]);
  const found = [...spellings].map((text) => `substringof(${odataString(text)}, ${field})`);
  return found.length > 1 ? `(${found.join(" or ")})` : found[0]!;
}

export type Comparison = "eq" | "ne" | "gt" | "ge" | "lt" | "le";

/** Бинарное условие: <field> <op> <literal>. literal уже должен быть экранирован. */
export function cmp(field: string, op: Comparison, literal: string): string {
  return `${field} ${op} ${literal}`;
}

export function and(...parts: Array<string | undefined>): string {
  return parts.filter(Boolean).join(" and ");
}

export function or(...parts: Array<string | undefined>): string {
  const items = parts.filter(Boolean);
  return items.length > 1 ? `(${items.join(" or ")})` : items.join(" or ");
}

/** Адрес (набор и параметры) длиннее ~8 КБ веб-сервер 1cfresh отклоняет с 414; место оставлено под адрес базы. */
const MAX_PATH = 7_500;

/** Длина адреса после кодирования: имя набора приходит кириллицей, в адресе каждая её буква — 6 знаков. */
export const addressLength = (path: string): number => path.replace(/[^\x20-\x7e]/g, "%00%00").length;

/** « or » и пара скобок дерева после кодирования адреса. */
const OR_COST = 10;

/**
 * Условия через or, сгруппированные деревом: ((a or b) or (c or d)). Плоскую цепочку 1С разворачивает во вложенные
 * скобки и на ~75 условиях отвечает «Превышение допустимой вложенности операций»; глубина дерева — логарифм, предел
 * остаётся только у длины адреса (замер 24.12.2026: 115 ссылок одним запросом — 0,12–0,19 с). $batch и in(…)
 * стандартный интерфейс 1С не поддерживает.
 */
export function orTree(terms: readonly string[]): string {
  const join = (from: number, to: number): string => {
    if (to - from === 1) return terms[from]!;
    const middle = (from + to) >> 1;
    return `(${join(from, middle)} or ${join(middle, to)})`;
  };
  return terms.length ? join(0, terms.length) : "";
}

/**
 * Делит условия на пачки, каждая из которых помещается в один адрес. rest — остальной адрес: набор, $select, прочие
 * условия.
 */
export function packTerms(terms: readonly string[], rest: string): string[][] {
  const packs: string[][] = [];
  const free = MAX_PATH - addressLength(rest);
  let room = 0;
  for (const term of terms) {
    const cost = encodeURIComponent(term).length + OR_COST;
    if (!packs.length || cost > room) {
      packs.push([]);
      room = free;
    }
    packs.at(-1)!.push(term);
    room -= cost;
  }
  return packs;
}

// В $metadata БК КЗ нет MaxLength. Для произвольных строковых реквизитов
// допустим только отбор кандидатов, точное совпадение проверяем по прочитанным полям.
const boundedText = new Set(["Description", "Code", "Number"]);
type TextTerm = typeof contains;
const textCandidate: TextTerm = (field, value) =>
  boundedText.has(field) ? cmp(field, "eq", odataString(value)) : contains(field, value);

/** Только для чтения кандидатов. Если 1С отвергла сравнение, перестраиваем
 * термы указанного поля (без имени поля — все строковые eq) из исходных значений. */
export async function withTextFilter<T>(read: (term: TextTerm) => Promise<T>): Promise<T> {
  const fallback = new Set<string>();
  for (;;) {
    const compared = new Set<string>();
    try {
      return await read((field, value) => {
        if (!boundedText.has(field) || fallback.has(field)) return contains(field, value);
        compared.add(field);
        return textCandidate(field, value);
      });
    } catch (error) {
      if (!isUnboundedComparison(error) || !compared.size) throw error;
      const field = [...compared].find((f) => error.message.includes("." + f));
      if (field) fallback.add(field);
      else for (const f of compared) fallback.add(f);
    }
  }
}

/** Варианты полного названия в публикациях с разными правилами сравнения регистра. */
export function exactNameTerms(field: string, name: string, term: TextTerm = textCandidate): string[] {
  const collapsed = name.trim().replace(/\s+/g, " ");
  const lower = collapsed.toLowerCase();
  const variants = new Set([
    name.trim(),
    collapsed,
    lower,
    collapsed.toUpperCase(),
    lower.charAt(0).toUpperCase() + lower.slice(1),
  ]);
  return [...variants].map((v) => term(field, v));
}

/** Опции OData-запроса. */
export interface QueryOptions {
  select?: string[];
  filter?: string;
  orderby?: string;
  top?: number;
  skip?: number;
  expand?: string[];
  /** Запросить общее число записей (odata.count). */
  count?: boolean;
}

/**
 * Кодирует значение параметра для 1С OData.
 *
 * ВАЖНО: используем encodeURIComponent, а НЕ URLSearchParams. Последний
 * кодирует пробел как '+', а 1С внутри $filter НЕ декодирует '+' в пробел
 * (отвечает 400). encodeURIComponent кодирует пробел как %20 — это работает.
 * Ключи параметров ($filter и т.п.) оставляем без кодирования.
 */
function encodeValue(v: string): string {
  return encodeURIComponent(v);
}

/**
 * Собирает query-string из опций. $format=json добавляется всегда.
 * Возвращает строку вида "?$top=100&$filter=...".
 */
export function buildQuery(opts: QueryOptions): string {
  const parts: string[] = ["$format=json"];

  if (opts.select?.length) parts.push(`$select=${encodeValue(opts.select.join(","))}`);
  if (opts.filter) parts.push(`$filter=${encodeValue(opts.filter)}`);
  if (opts.orderby) parts.push(`$orderby=${encodeValue(opts.orderby)}`);
  if (typeof opts.top === "number") parts.push(`$top=${opts.top}`);
  if (typeof opts.skip === "number") parts.push(`$skip=${opts.skip}`);
  if (opts.expand?.length) parts.push(`$expand=${encodeValue(opts.expand.join(","))}`);
  if (opts.count) parts.push("$inlinecount=allpages");

  return `?${parts.join("&")}`;
}

/**
 * Параметр Period для остатков «на конец дня»: Balance(Period) в 1С — остаток на НАЧАЛО момента, поэтому
 * движения документов с временем 23:59:59 (так 1С датирует документы конца месяца) в Period=…T23:59:59
 * не попадают. Берём начало следующего дня. date — 'YYYY-MM-DD'.
 */
export function endOfDayBalancePeriod(date: string): string {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return `datetime'${next.toISOString().slice(0, 10)}T00:00:00'`;
}
