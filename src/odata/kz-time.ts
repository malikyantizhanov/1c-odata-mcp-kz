import { isBankInstruction, isBankVoucher } from "../config/mapping.js";
import { previewDate } from "./write-operation-context.js";

/**
 * Время Казахстана для дат документов 1С.
 * В OData дата документа хранится без зоны. При записи используем время предпросмотра
 * по Алматы. Проверки, которым нужны актуальные остатки, передают текущее время явно.
 *
 * Сдвиг фиксированный: с 01.03.2024 весь Казахстан живёт по UTC+05:00. Базы часовых поясов старше 2024 года
 * для Asia/Almaty дают +06:00 — на них не опираемся.
 */

export const KZ_UTC_OFFSET_MINUTES = 5 * 60;

const pad = (n: number): string => String(n).padStart(2, "0");

/** Время команды по Алматы: дата «ГГГГ-ММ-ДД», время «ЧЧ:ММ:СС» и вместе — для 1С. */
export function kzNow(now: Date = previewDate()): { date: string; time: string; dateTime: string } {
  const t = new Date(now.getTime() + KZ_UTC_OFFSET_MINUTES * 60_000);
  const date = `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  const time = `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`;
  return { date, time, dateTime: `${date}T${time}` };
}

const DATE_PART =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Дата документа для 1С: день — как назвал бухгалтер, время — по Алматы на момент предпросмотра.
 * Без даты — сейчас по Алматы. Дата с настоящим временем («2026-11-06T12:20:05») — как есть; полночь
 * («…T00:00:00») считается «время не задано»: так приходят даты от моделей и форм.
 */
export function docDate(date?: string | null, now: Date = previewDate()): string {
  const current = kzNow(now);
  const s = String(date ?? "").trim();
  if (!s) return current.dateTime;
  const m = DATE_PART.exec(s);
  if (!m) return s; // не дата — пусть её отвергнет проверка 1С с понятной ошибкой
  const [, day, hh, mm, ss] = m;
  if (hh !== undefined && !(hh === "00" && mm === "00" && (ss ?? "00") === "00")) {
    return `${day}T${hh}:${mm}:${ss ?? "00"}`;
  }
  return `${day}T${current.time}`;
}

/**
 * Время выписки для платёжного документа: явное время — как есть; голая или
 * полуночная дата в день начисления — время начисления (так выписывают
 * бухгалтеры 1С: Date и ДатаВыписки совпадают). Другой день — буквально:
 * календарный день сохраняем, время не выдумываем.
 */
export function statementDate(accrual: unknown, statement: unknown): unknown {
  if (typeof statement !== "string" || typeof accrual !== "string") return statement;
  const s = statement.trim();
  if (!s) return statement;
  const day = accrual.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || s.slice(0, 10) !== day) return statement;
  const m = DATE_PART.exec(s);
  if (!m) return statement;
  const [, , hh, mm, ss] = m;
  if (hh !== undefined && !(hh === "00" && mm === "00" && (ss ?? "00") === "00")) return statement;
  return accrual;
}

/**
 * Дата документа, который 1С хранит только как день (без времени):
 * день — как назвал бухгалтер, время — всегда полночь, как 1С и вернёт.
 * Без даты — сегодня по Алматы, полночь. Не дата — как есть, её отвергнет 1С.
 * Сейчас так хранится Date у Document_ЭлектронныйАктВыполненныхРабот:
 * отправленное время 1С отбрасывает, сверка падает на ровном месте.
 */
export function dayDate(date?: string | null, now: Date = previewDate()): string {
  const s = String(date ?? "").trim();
  if (!s) return `${kzNow(now).date}T00:00:00`;
  const m = DATE_PART.exec(s);
  if (!m) return s; // не дата — пусть её отвергнет проверка 1С с понятной ошибкой
  return `${m[1]}T00:00:00`;
}

// OData KZ returns a local wall-clock time. Do not assume a zone or truncate nonzero fractions.
export function localSecond(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.0+)?$/.test(value)
  )
    return;
  const second = value.slice(0, 19);
  const date = new Date(second + "Z");
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === second ? second : undefined;
}

/** У ордеров день выписки независим от времени документа. Пустое значение не порождает дату. */
export function applyStatementDate(
  entitySet: string,
  fields: Record<string, unknown>,
  source?: { date: unknown; statement: unknown },
): void {
  if (!Object.hasOwn(fields, "ДатаВыписки")) return;
  const value = fields.ДатаВыписки;
  if (isBankVoucher(entitySet)) {
    if (typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value))
      fields.ДатаВыписки = value + "T00:00:00";
    return;
  }
  // Только две локальные метки из исходной команды доказывают отдельную полночь
  // выписки. После дополнения голой даты в normalizeFields это уже неразличимо.
  if (source && isBankInstruction(entitySet)) {
    const when = localSecond(source.date);
    if (
      when &&
      !when.endsWith("T00:00:00") &&
      when === localSecond(fields.Date) &&
      source.statement === value &&
      localSecond(source.statement)
    )
      return;
  }
  fields.ДатаВыписки = statementDate(fields.Date, value);
}
