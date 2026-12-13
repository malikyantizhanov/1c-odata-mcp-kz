/** Одинаковая ссылка в JSON 1С, в фигурных скобках и в литерале OData. */
export function guidValue(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  let s = value.trim();
  if (s.startsWith("(") && s.endsWith(")")) s = s.slice(1, -1);
  if (/^guid'/i.test(s) && s.endsWith("'")) s = s.slice(5, -1);
  else if (s.startsWith("'") && s.endsWith("'")) s = s.slice(1, -1);
  if (s.startsWith("{") && s.endsWith("}")) s = s.slice(1, -1);
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)) return s.toLowerCase();
}

export const isGuid = (value: unknown): boolean => guidValue(value) !== undefined;

/** Ключ для индексов и множеств. Текстовые коды сохраняют регистр. */
export const guidOf = (value: string): string => guidValue(value) ?? value;

export function sameRef(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const ref = guidValue(a);
  return ref !== undefined && ref === guidValue(b);
}
