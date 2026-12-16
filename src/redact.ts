/**
 * Санитизация данных для логов: секреты (пароли, токены, ключи, заголовки авторизации, учётка базы в
 * X-OneC-Connection) заменяются на «[redacted]», длинные строки и массивы обрезаются. Используется журналом
 * вызовов инструментов (src/tools/call-log.ts) — в лог не должен попасть ни один секрет из аргументов.
 */

export const REDACTED = "[redacted]";

/**
 * Имена полей с секретами. «key» — только самостоятельное имя или apiKey/privateKey/accessKey/secretKey:
 * реквизиты 1С вида Контрагент_Key и Ref_Key — ссылки, а не секреты.
 */
const SECRET_KEY =
  /pass(?:word|wd|phrase)?$|^pwd$|secret|token|authori[sz]ation|credential|cookie|^(?:api|private|access|secret|client)[_-]?key$|^key$|x-onec-connection|^connection$|^dsn$/i;

/** Значение похоже на заголовок авторизации или JWT. */
const SECRET_VALUE =
  /^\s*(?:bearer|basic|digest|negotiate)\s+\S{6,}|^eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}$/i;

/** Логин и пароль внутри URL (https://user:pass@host/…). */
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi;

export const isSecretKey = (key: string): boolean => SECRET_KEY.test(key);

export interface SanitizeOptions {
  /** Предел длины строки (дальше — «…(+N)»). */
  maxString?: number;
  /** Предел элементов массива. */
  maxItems?: number;
  /** Предел вложенности. */
  maxDepth?: number;
}

/** Строка без логина/пароля в URL и без значений вида «Bearer …». */
export function redactString(value: string): string {
  if (SECRET_VALUE.test(value)) return REDACTED;
  return value.replace(URL_USERINFO, `$1${REDACTED}@`);
}

/** Копия значения для лога: секреты скрыты, строки и массивы обрезаны, глубина ограничена. */
export function sanitize(value: unknown, opts: SanitizeOptions = {}, depth = 0): unknown {
  const maxString = opts.maxString ?? 200;
  const maxItems = opts.maxItems ?? 10;
  const maxDepth = opts.maxDepth ?? 5;
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const clean = redactString(value);
    return clean.length > maxString ? `${clean.slice(0, maxString)}…(+${clean.length - maxString})` : clean;
  }
  if (typeof value !== "object") return typeof value === "function" ? "[function]" : value;
  if (depth >= maxDepth) return "[…]";
  if (Array.isArray(value)) {
    const items = value.slice(0, maxItems).map((v) => sanitize(v, opts, depth + 1));
    if (value.length > maxItems) items.push(`…(+${value.length - maxItems})`);
    return items;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>))
    out[k] =
      isSecretKey(k) && v !== undefined && v !== null && v !== "" ? REDACTED : sanitize(v, opts, depth + 1);
  return out;
}

/** Каноническая JSON-строка (ключи по алфавиту) без секретов — основа хеша аргументов. */
export function canonicalJson(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return typeof v === "string" ? redactString(v) : v;
    if (Array.isArray(v)) return v.map(walk);
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>)
        .sort()
        .map((k) => [k, isSecretKey(k) ? REDACTED : walk((v as Record<string, unknown>)[k])]),
    );
  };
  return JSON.stringify(walk(value)) ?? "null";
}
