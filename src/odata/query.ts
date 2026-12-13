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
  return `substringof(${odataString(substr)}, ${field})`;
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
