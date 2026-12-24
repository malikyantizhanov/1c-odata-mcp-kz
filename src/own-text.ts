/**
 * Разобранные данные без ссылок на исходный текст. V8 хранит отрезок длинной строки ссылкой на неё целиком: 1 700 имён
 * объектов держали в памяти всё описание базы, 9 МБ на каждую (снимок памяти 24.12.2026 — 121 МБ на 14 баз).
 * Строки заменяются своими копиями на месте, одинаковые получают одну копию.
 */
export function ownStrings<T>(value: T): T {
  const kept = new Map<string, string>();
  const own = (text: string): string => {
    const known = kept.get(text);
    if (known !== undefined) return known;
    const copy = Buffer.from(text, "utf8").toString("utf8");
    kept.set(copy, copy);
    return copy;
  };
  const walk = (node: object): void => {
    const fields = node as Record<string, unknown>;
    for (const key of Object.keys(fields)) {
      const item = fields[key];
      if (typeof item === "string") fields[key] = own(item);
      else if (item !== null && typeof item === "object") walk(item);
    }
  };
  if (typeof value === "string") return own(value) as T;
  if (value !== null && typeof value === "object") walk(value);
  return value;
}
