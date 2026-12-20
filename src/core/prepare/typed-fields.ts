import { EMPTY_GUID, guidValue } from "../../odata/guid.js";
import { KZ_FLOW_BY_SET } from "../../tools/kz-flow.js";
import { TRANSFERS } from "../../tools/payroll-write.js";
import type { MetadataMap, MetaProperty } from "../../types/odata.js";

/** Род поля по EDM-типу. */
export type TypedFieldKind =
  | "guid"
  | "string"
  | "boolean"
  | "datetime"
  | "decimal"
  | "double"
  | "integer"
  | "enum"
  | "reference"
  | "collection"
  | "other"
  | "unknown";

/** Поле шапки или строки с ограничениями из $metadata. */
export interface TypedField extends MetaProperty {
  kind: TypedFieldKind;
  allowedValues?: string[];
  hints?: string[];
  systemManaged: boolean;
  editable: boolean;
}

/** Табличная часть: имя, тип строк и их поля. */
export interface TypedTable {
  name: string;
  rowType: string;
  fields: TypedField[];
  transferFund?: string;
}

/** Схема prepare: поля шапки и табличных частей. */
export interface TypedSchema {
  entitySet: string;
  unknown: boolean;
  header: TypedField[];
  tables: TypedTable[];
}

/** Итог проверки значения. */
export type TypedValidation = { ok: true; normalized?: unknown } | { ok: false; reason: string };

const stripNs = (t: string): string => {
  const i = t.lastIndexOf(".");
  return i >= 0 ? t.slice(i + 1) : t;
};

/** Имя типа строк из Collection(…) или undefined. */
export function collectionRowType(type: string): string | undefined {
  const m = /^Collection\((.+)\)$/.exec((type ?? "").trim());
  return m ? stripNs(m[1]!) : undefined;
}

const isCollection = (type: string): boolean => collectionRowType(type) !== undefined;

/** Системные поля: ключи, версии, счётчики строк, дискриминаторы и служебные флаги. */
const SYSTEM_FIELDS = new Set([
  "Ref_Key",
  "DataVersion",
  "LineNumber",
  "Posted",
  "DeletionMark",
  "IsFolder",
  "Predefined",
  "PredefinedDataName",
  "Автор_Key",
]);

export function isSystemManagedField(name: string, keys: readonly string[] = []): boolean {
  if (SYSTEM_FIELDS.has(name)) return true;
  if (keys.includes(name)) return true;
  return name.endsWith("_Type");
}

/** Род поля. Не-Edm типы с точкой — ссылки; без точки — неизвестные. */
export function fieldKindOf(
  prop: Pick<MetaProperty, "name" | "type"> & { enumType?: string },
): TypedFieldKind {
  const type = prop.type ?? "";
  if (!type) return "unknown";
  if (isCollection(type)) return "collection";
  if (prop.enumType) return "enum";
  if (!type.startsWith("Edm.")) return type.includes(".") ? "reference" : "unknown";
  switch (type.slice(4)) {
    case "Guid":
      return "guid";
    case "String":
      return "string";
    case "Boolean":
      return "boolean";
    case "DateTime":
    case "DateTimeOffset":
      return "datetime";
    case "Decimal":
      return "decimal";
    case "Double":
    case "Single":
      return "double";
    case "Byte":
    case "SByte":
    case "Int16":
    case "Int32":
    case "Int64":
      return "integer";
    default:
      return "other";
  }
}

function toTypedField(
  prop: MetaProperty,
  keys: readonly string[],
  enumMembers: (name: string | undefined) => string[] | undefined,
  hintsFor: (name: string) => string[] | undefined,
): TypedField {
  const kind = fieldKindOf(prop);
  const allowedValues = kind === "enum" ? enumMembers(prop.enumType) : undefined;
  const hints = kind === "string" || kind === "enum" ? hintsFor(prop.name) : undefined;
  const systemManaged = isSystemManagedField(prop.name, keys);
  return {
    ...prop,
    kind,
    ...(allowedValues ? { allowedValues } : {}),
    ...(hints?.length && !allowedValues ? { hints } : {}),
    systemManaged,
    editable: !systemManaged,
  };
}

function rowProperties(meta: MetadataMap, entitySet: string, table: string, rowType: string): MetaProperty[] {
  const byRowType =
    meta.rowTypes?.get(rowType) ??
    [...(meta.rowTypes ?? new Map())].find(([k]) => stripNs(k) === rowType)?.[1];
  if (byRowType) return byRowType;
  return meta.entities.get(`${entitySet}_${table}`)?.properties ?? [];
}

/** Схема шапки и строк из живых метаданных. Неизвестный набор — unknown с пустыми списками. */
export function typedFields(meta: MetadataMap, entitySet: string): TypedSchema {
  const em = meta.entities.get(entitySet);
  if (!em) return { entitySet, unknown: true, header: [], tables: [] };
  const enums = KZ_FLOW_BY_SET.get(entitySet)?.enums;
  const headerHints = (name: string): string[] | undefined => enums?.[name];
  const header = em.properties
    .filter((p) => !isCollection(p.type))
    .map((p) => toTypedField(p, em.keys, (n) => (n && meta.enumTypes?.get(n)) || undefined, headerHints));
  const tables: TypedTable[] = em.properties
    .filter((p) => isCollection(p.type))
    .map((p) => {
      const rowType = collectionRowType(p.type) ?? `${entitySet}_${p.name}`;
      const rowHints = (name: string): string[] | undefined => enums?.[`${p.name}.${name}`];
      const fields = rowProperties(meta, entitySet, p.name, rowType)
        .filter((r) => !isCollection(r.type))
        .map((r) => toTypedField(r, [], (n) => (n && meta.enumTypes?.get(n)) || undefined, rowHints));
      const transferFund = (Object.keys(TRANSFERS) as Array<keyof typeof TRANSFERS>).find(
        (k) => TRANSFERS[k].entitySet === entitySet && TRANSFERS[k].table === p.name,
      );
      return { name: p.name, rowType, fields, ...(transferFund ? { transferFund } : {}) };
    });
  return { entitySet, unknown: false, header, tables };
}

// ─── Проверка значений ───

const INT_RANGES: Readonly<Record<string, [number, number]>> = {
  Byte: [0, 255],
  SByte: [-128, 127],
  Int16: [-32768, 32767],
  Int32: [-2147483648, 2147483647],
  Int64: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
};

const fail = (reason: string): TypedValidation => ({ ok: false, reason });

const isEmptyLike = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && value.trim() === "") ||
  guidValue(value) === EMPTY_GUID;

const ZERO_DATE = /^0001-01-01/;

function checkEmpty(field: TypedField, value: unknown): TypedValidation | undefined {
  if (
    !isEmptyLike(value) &&
    !(field.kind === "datetime" && typeof value === "string" && ZERO_DATE.test(value.trim()))
  )
    return undefined;
  return field.nullable ? { ok: true, normalized: undefined } : fail(`Поле «${field.name}» обязательно.`);
}

function checkGuid(field: TypedField, value: unknown): TypedValidation {
  if (typeof value !== "string") return fail(`Поле «${field.name}» — ссылка guid строкой.`);
  const g = guidValue(value);
  if (!g) return fail(`Поле «${field.name}» — некорректный guid.`);
  return { ok: true, normalized: g };
}

function checkBoolean(field: TypedField, value: unknown): TypedValidation {
  if (typeof value === "boolean") return { ok: true, normalized: value };
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (s === "true") return { ok: true, normalized: true };
    if (s === "false") return { ok: true, normalized: false };
  }
  return fail(`Поле «${field.name}» — boolean (true/false).`);
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

function validDate(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  return new Date(Date.UTC(y, mo - 1, d)).getUTCMonth() === mo - 1;
}

const pad = (n: number): string => String(n).padStart(2, "0");

function checkDateTime(field: TypedField, value: unknown): TypedValidation {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return fail(`Поле «${field.name}» — некорректная дата.`);
    return {
      ok: true,
      normalized: `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}T${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}`,
    };
  }
  if (typeof value !== "string") return fail(`Поле «${field.name}» — дата строкой.`);
  const s = value.trim();
  const only = DATE_ONLY.exec(s);
  if (only) {
    if (!validDate(Number(only[1]), Number(only[2]), Number(only[3])))
      return fail(`Поле «${field.name}» — несуществующая дата.`);
    return { ok: true, normalized: `${s}T00:00:00` };
  }
  const dt = DATE_TIME.exec(s);
  if (!dt) return fail(`Поле «${field.name}» — дата «ГГГГ-ММ-ДД» или «ГГГГ-ММ-ДДTчч:мм:сс».`);
  const y = Number(dt[1]);
  const mo = Number(dt[2]);
  const d = Number(dt[3]);
  const hh = Number(dt[4]);
  const mi = Number(dt[5]);
  const ss = dt[6] === undefined ? 0 : Number(dt[6]);
  if (!validDate(y, mo, d) || hh > 23 || mi > 59 || ss > 59)
    return fail(`Поле «${field.name}» — несуществующая дата.`);
  if (dt[7]) return { ok: true, normalized: s };
  return {
    ok: true,
    normalized: `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${dt[6] === undefined ? "00" : dt[6]!.padStart(2, "0")}`,
  };
}

function checkInteger(field: TypedField, value: unknown): TypedValidation {
  const base = field.type.startsWith("Edm.") ? field.type.slice(4) : "Int64";
  const [lo, hi] = INT_RANGES[base] ?? INT_RANGES["Int64"]!;
  if (typeof value === "number") {
    if (!Number.isInteger(value))
      return fail(`Поле «${field.name}» — целое (${base}): дробь не принимается.`);
    if (!Number.isSafeInteger(value) || value < lo || value > hi)
      return fail(`Поле «${field.name}» — целое в диапазоне ${lo}…${hi}.`);
    return { ok: true, normalized: value };
  }
  if (typeof value === "string") {
    const raw = value.trim();
    if (!/^[+-]?\d+$/.test(raw)) return fail(`Поле «${field.name}» — целое (${base}): дробь не принимается.`);
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < lo || n > hi)
      return fail(`Поле «${field.name}» — целое в диапазоне ${lo}…${hi}.`);
    return { ok: true, normalized: n };
  }
  return fail(`Поле «${field.name}» — целое (${base}).`);
}

/** Строгий десятичный текст: без пробелов и подчёркиваний; запятая — только десятичная. */
function normalizeDecimalText(raw: string): string | undefined {
  const s = raw.trim();
  if (!s || /\s/.test(s) || s.includes("_")) return undefined;
  const hasComma = s.includes(",");
  const hasDot = s.includes(".");
  if (hasComma && hasDot) return undefined;
  let t = s;
  if (hasComma) {
    if ((s.match(/,/g) ?? []).length !== 1) return undefined;
    t = s.replace(",", ".");
  }
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(t)) return undefined;
  return t;
}

function splitDecimal(t: string): { int: string; frac: string } {
  const body = t.replace(/^[+-]/, "");
  const dot = body.indexOf(".");
  if (dot < 0) return { int: body, frac: "" };
  return { int: body.slice(0, dot), frac: body.slice(dot + 1) };
}

function checkDecimal(field: TypedField, value: unknown): TypedValidation {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return fail(`Поле «${field.name}» — десятичное число.`);
    text = String(value);
    if (/[eE]/.test(text)) return fail(`Поле «${field.name}» — десятичное без экспоненты.`);
  } else if (typeof value === "string") {
    const t = normalizeDecimalText(value);
    if (t === undefined) return fail(`Поле «${field.name}» — десятичное число.`);
    text = t;
  } else {
    return fail(`Поле «${field.name}» — десятичное число.`);
  }
  const { int, frac } = splitDecimal(text);
  if (field.scale !== undefined && frac.length > field.scale)
    return fail(
      `Поле «${field.name}» — знаков после запятой больше scale=${field.scale}: округление запрещено.`,
    );
  if (field.precision !== undefined) {
    const intDigits = int.replace(/^0+/, "") || "0";
    const total = (intDigits === "0" ? 0 : intDigits.length) + frac.length;
    if (field.scale !== undefined && intDigits !== "0" && intDigits.length > field.precision - field.scale)
      return fail(
        `Поле «${field.name}» — целая часть не помещается в precision=${field.precision} при scale=${field.scale}.`,
      );
    if (total > field.precision)
      return fail(`Поле «${field.name}» — цифр больше precision=${field.precision}.`);
  }
  return { ok: true, normalized: typeof value === "string" ? text : value };
}

function checkDouble(field: TypedField, value: unknown): TypedValidation {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return fail(`Поле «${field.name}» — число.`);
    return { ok: true, normalized: value };
  }
  if (typeof value === "string") {
    const t = normalizeDecimalText(value);
    if (t === undefined) return fail(`Поле «${field.name}» — число.`);
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(t)) return fail(`Поле «${field.name}» — число.`);
    const n = Number(t);
    if (!Number.isFinite(n)) return fail(`Поле «${field.name}» — число.`);
    return { ok: true, normalized: n };
  }
  return fail(`Поле «${field.name}» — число.`);
}

function checkString(field: TypedField, value: unknown): TypedValidation {
  if (typeof value !== "string") return fail(`Поле «${field.name}» — строка.`);
  if (field.maxLength !== undefined && [...value].length > field.maxLength)
    return fail(`Поле «${field.name}» — длина больше maxLength=${field.maxLength}.`);
  if (field.name === "КодНазначенияПлатежа" && !/^\d{3}$/.test(value.trim()))
    return fail(`Поле «КодНазначенияПлатежа» (КНП) — три цифры.`);
  return { ok: true, normalized: value };
}

function checkEnum(field: TypedField, value: unknown): TypedValidation {
  if (typeof value !== "string" || !value.trim())
    return fail(`Поле «${field.name}» — значение перечисления строкой.`);
  const allowed = field.allowedValues;
  if (!allowed) return { ok: true, normalized: value };
  if (!allowed.includes(value.trim()))
    return fail(
      `Поле «${field.name}» — нет значения в перечислении ${field.enumType ?? ""}. Допустимые: ${allowed.join(", ")}.`,
    );
  return { ok: true, normalized: value.trim() };
}

function checkReference(field: TypedField, value: unknown): TypedValidation {
  if (typeof value === "string" && guidValue(value)) return { ok: true, normalized: guidValue(value)! };
  return fail(`Поле «${field.name}» — ссылка guid строкой.`);
}

/** Проверка значения на точный тип поля из $metadata. */
export function validateTypedValue(
  field: TypedField | (MetaProperty & { enumType?: string; allowedValues?: string[] }),
  value: unknown,
): TypedValidation {
  const full: TypedField = {
    ...(field as MetaProperty),
    kind: (field as TypedField).kind ?? fieldKindOf(field),
    systemManaged: (field as TypedField).systemManaged ?? false,
    editable: (field as TypedField).editable ?? true,
  };
  const empty = checkEmpty(full, value);
  if (empty) return empty;
  switch (full.kind) {
    case "guid":
      return checkGuid(full, value);
    case "boolean":
      return checkBoolean(full, value);
    case "datetime":
      return checkDateTime(full, value);
    case "integer":
      return checkInteger(full, value);
    case "decimal":
      return checkDecimal(full, value);
    case "double":
      return checkDouble(full, value);
    case "string":
      return checkString(full, value);
    case "enum":
      return checkEnum(full, value);
    case "reference":
      return checkReference(full, value);
    case "collection":
      return fail(`Поле «${full.name}» — табличная часть: задаётся массивом строк.`);
    default:
      return fail(`Поле «${full.name}» — тип ${full.type || "неизвестен"} prepare не проверяет.`);
  }
}
