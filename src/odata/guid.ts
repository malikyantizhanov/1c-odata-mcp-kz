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

export const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";

/** Только для полей ссылочного или составного типа. Отсутствующее поле не означает очистку. */
export function isEmptyReferenceValue(value: unknown): boolean {
  return value === null || value === "" || guidValue(value) === EMPTY_GUID;
}

/** Тип реально выбранного варианта составного реквизита 1С. */
export function isReferenceType(type: string): boolean {
  const name = type.replace(/^StandardODATA\./, "");
  return (
    name === "Edm.Guid" ||
    name === "Undefined" ||
    /^(Catalog|Document|ChartOfAccounts|ChartOfCharacteristicTypes|ChartOfCalculationTypes|ExchangePlan|BusinessProcess|Task)_/.test(
      name,
    )
  );
}

/** Для известных ссылочных полей. В обычном тексте пустые значения различны. */
export function sameReferenceValue(a: unknown, b: unknown): boolean {
  return sameRef(a, b) || (isEmptyReferenceValue(a) && isEmptyReferenceValue(b));
}

export function sameRef(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const ref = guidValue(a);
  return ref !== undefined && ref === guidValue(b);
}
