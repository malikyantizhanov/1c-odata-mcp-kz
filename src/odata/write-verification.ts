import { isBankVoucher } from "../config/mapping.js";
import { documentAmounts } from "./document-totals.js";
import { EMPTY_GUID, guidOf, isEmptyReferenceValue, isReferenceType, sameRef } from "./guid.js";
import { createHash } from "node:crypto";
import type { MetadataMap, MetaProperty, ODataEntity as Row } from "../types/odata.js";
import { isLostWriteResponse, isUniqueViolation } from "./errors.js";
import { noteReconciliation, noteWrite } from "./call-scope.js";

/** Токен карточки для прежних клиентов. Условия HTTP сервер может игнорировать. */
export function entityTag(row: Row): string | undefined {
  const v = row.DataVersion;
  return typeof v === "string" && v ? 'W/"' + v + '"' : httpTag(row);
}

function httpTag(row: Row): string | undefined {
  const tag = row["odata.etag"] ?? row["@odata.etag"];
  return typeof tag === "string" && tag ? tag : undefined;
}

function counter(value: unknown): bigint | undefined {
  if (typeof value !== "string" || value.length !== 12) return undefined;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 8 && bytes.toString("base64") === value ? bytes.readBigUInt64BE() : undefined;
}

// Для проверки после перезапуска достаточно отпечатков полей. Снимок команды хранится отдельно.
export interface ExpectedFields {
  [name: string]: string | ExpectedFields[];
}

// Сравниваем день в представлении 1С без пересчёта в часовой пояс хоста.
// Режим задаёт только отправленная дата. Время, явно заданное в команде, сохраняет точность.
const midnight = /^\d{4}-\d\d-\d\d(?:T00:00:00(?:\.0+)?(?:Z|[+-]\d\d:\d\d)?)?$/;
const timestamp = /^\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?)?$/;

const dateTypes = new Set(["Edm.Date", "Edm.DateTime", "Edm.DateTimeOffset"]);

class CalendarDay {
  private constructor(readonly day: string) {}

  static from(value: unknown) {
    return typeof value === "string" && timestamp.test(value) ? new CalendarDay(value.slice(0, 10)) : value;
  }
}

function digest(value: unknown, expected?: string): string {
  // При отложенной сверке PATCH доступен только отпечаток. Старые отпечатки остаются точными.
  // У Edm.String формат GUID, скобки и регистр являются частью текста.
  // Новый префикс сохраняет совместимость со старыми отпечатками журнала.
  if (expected?.startsWith("text:"))
    return (
      "text:" +
      createHash("sha256")
        .update(JSON.stringify([typeof value, value]))
        .digest("hex")
    );
  if (expected?.startsWith("day:")) value = CalendarDay.from(value);
  if (value instanceof CalendarDay) return "day:" + digest(value.day);
  const text = value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
  const normalized = guidOf(text);
  return createHash("sha256")
    .update(JSON.stringify(value == null ? null : normalized))
    .digest("hex");
}

/** Составное поле может содержать обычный текст. Фактический тип важнее наличия колонки _Type. */
export function referenceField(name: string, row: Row, properties: MetaProperty[] = []): boolean {
  const typeField = name + "_Type";
  const actual = row[typeField];
  if (typeof actual === "string" && actual) return isReferenceType(actual);
  const declared = properties.find((p) => p.name === name)?.type;
  return (
    properties.some((p) => p.name === typeField) ||
    (declared ? isReferenceType(declared) : name.endsWith("_Key"))
  );
}

function tableSet(set: string, name: string, type?: string, metadata?: MetadataMap) {
  const section = set + "_" + name;
  const rowType = type?.match(/Collection\((?:[^.]+\.)?([^)]+)\)/)?.[1];
  return rowType && !metadata?.entities.has(section) ? rowType : section;
}

// Для старых проверок и регистров в журнале могут быть отпечатки любого из трёх представлений.
const emptyRefHashes = new Set([null, "", EMPTY_GUID].map((v) => digest(v)));

function comparisonEntries(fields: object) {
  return Object.entries(fields).filter(
    ([k, v]) => v !== undefined && k !== "DataVersion" && !k.startsWith("odata.") && !k.includes("@"),
  );
}

export function expectedFields(fields: object): ExpectedFields {
  return Object.fromEntries(
    comparisonEntries(fields).map(([k, v]) => [
      k,
      Array.isArray(v)
        ? v.map(expectedFields)
        : digest(v, (fields as Row)[k + "_Type"] === "Edm.String" ? "text:" : undefined),
    ]),
  );
}

/** Значение, которое 1С привела к своему хранению: длинная строка обрезана, лишние знаки числа округлены. */
export interface StoredValue {
  field: string;
  sent: unknown;
  stored: unknown;
}

const MIN_CUT_TEXT = 8;

/**
 * Длину строк и точность чисел 1С хранит по типу реквизита, а $metadata их часто не называет: вх. номер в 26 знаков
 * записывается первыми 25, цена 40,1875 — как 40,19. Это тот же документ, а не чужой. Другой текст, короткий
 * остаток и число, которое не получается округлением отправленного, остаются расхождением.
 */
function storedAs(sent: unknown, got: unknown, type?: string): boolean {
  if (sent == null || got == null || typeof sent === "boolean" || typeof got === "boolean") return false;
  const normalized = (v: unknown) => typeof v === "string" && /^-?\d+e-?\d+$/.test(v);
  const text = typeof sent === "string" && typeof got === "string" && !(normalized(sent) && normalized(got));
  if (type === "Edm.String" || (!type && text)) {
    if (typeof sent !== "string" || typeof got !== "string") return false;
    const kept = got.trimEnd();
    if (sent.trimEnd() === kept) return true;
    return kept.length >= MIN_CUT_TEXT && !isGuidText(sent) && sent.slice(0, got.length).trimEnd() === kept;
  }
  const amount = decimal(got);
  return [2, 3].some((scale) => decimal(sent, scale) === amount);
}

const isGuidText = (value: string) => /^\{?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?$/i.test(value);

function differences(
  expected: ExpectedFields,
  actual: Row,
  prefix = "",
  missing?: string[],
  set = "",
  metadata?: MetadataMap,
  /** Отправленные значения той же формы, что expected: без них доступны только отпечатки. */
  sent?: Row,
  stored?: StoredValue[],
): string[] {
  const properties = metadata?.entities.get(set)?.properties;
  const changed: string[] = [];
  for (const [name, value] of Object.entries(expected)) {
    const key = prefix + name;
    const got = actual[name];
    if (!Object.hasOwn(actual, name)) {
      missing?.push(key);
      changed.push(key);
      continue;
    }
    if (Array.isArray(value)) {
      if (!Array.isArray(got) || value.length !== got.length) changed.push(key);
      if (Array.isArray(got)) {
        const numbered = value.length && value.every((row) => row.LineNumber);
        const positions = new Map<string, Row>();
        if (numbered) {
          for (const row of got) {
            if (row?.LineNumber != null) positions.set(digest(row.LineNumber), row);
          }
          if (
            positions.size !== got.length ||
            new Set(value.map((row) => row.LineNumber)).size !== value.length
          )
            changed.push(key);
        }
        const section = tableSet(set, name, properties?.find((p) => p.name === name)?.type, metadata);
        value.forEach((row, i) => {
          const item = numbered ? positions.get(String(row.LineNumber)) : got[i];
          const path = key + "[" + (i + 1) + "]";
          if (!item || typeof item !== "object") changed.push(path);
          else
            changed.push(
              ...differences(
                row,
                item,
                path + ".",
                missing,
                section,
                metadata,
                (sent?.[name] as Row[] | undefined)?.[i],
                stored,
              ),
            );
        });
      }
    } else if (digest(got, value) !== value) {
      if (emptyRefHashes.has(value) && isEmptyReferenceValue(got) && referenceField(name, actual, properties))
        continue;
      const type = properties?.find((p) => p.name === name)?.type;
      if (
        sent &&
        name !== "Ref_Key" &&
        !referenceField(name, actual, properties) &&
        !dateTypes.has(type ?? "") &&
        storedAs(sent[name], got, type)
      ) {
        stored?.push({ field: key, sent: sent[name], stored: got });
        continue;
      }
      changed.push(key);
    }
  }
  return changed;
}

export interface OperationStep {
  name: string;
  state:
    | "prepared"
    | "executing"
    | "succeeded"
    | "rejected"
    | "applied_with_conflict"
    | "creation_conflict"
    | "outcome_unknown"
    | "incomplete";
  operationId?: string;
  savedRef?: string;
}

export interface WriteReport {
  outcome?: "applied" | "applied_with_conflict" | "creation_conflict" | "outcome_unknown" | "incomplete";
  incomplete?: boolean;
  savedRef?: string;
  operationSteps?: OperationStep[];
  catalogUpdates?: string[];
  versionCheck?: "unavailable";
  dataVersionBefore?: string;
  dataVersionAfter?: string;
  reconciled?: boolean;
  differingFields?: string[];
  actualValues?: Record<string, string | number | boolean | null>;
  number?: unknown;
  date?: unknown;
  notVerified?: string[];
  notCompared?: string[];
  comparisonIncomplete?: boolean;
  problem?: string;
  ref?: string;
  entitySet?: string;
  action?: string;
  posted?: boolean;
}

/** Останавливает следующие шаги составной записи. На границе MCP это результат для сверки. */
export class WriteReview extends Error {
  constructor(
    readonly report: WriteReport,
    readonly details: Row = {},
  ) {
    super(report.problem);
  }
}

// Сравниваем десятичные значения без преобразования строк через Number.
// Округление применяется только к отправленной величине, с явным Scale из EDM.
function decimal(value: unknown, scale?: number): unknown {
  const parts = /^([+-]?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!parts) return value;
  const exponent = Number(parts[4] ?? 0);
  if (Math.abs(exponent) > 1000) return value;
  const fraction = parts[3] ?? "";
  let places = fraction.length - exponent;
  let digits = BigInt(parts[2]! + fraction);
  if (scale !== undefined && scale >= 0 && places > scale) {
    const unit = 10n ** BigInt(places - scale);
    digits = (digits + unit / 2n) / unit;
    places = scale;
  }
  if (!digits) return "0";
  while (digits % 10n === 0n) {
    digits /= 10n;
    places--;
  }
  return (parts[1] === "-" ? "-" : "") + digits + "e" + -places;
}

/** Общее представление значений для сравнения команды, карточки и факта в 1С. */
export function byLineNumber<T extends Row>(rows: T[]): T[] {
  if (!rows.every((r) => r?.LineNumber != null && Number.isSafeInteger(Number(r.LineNumber)))) return rows;
  return [...rows].sort((a, b) => Number(a.LineNumber) - Number(b.LineNumber));
}

export function normalizeEntity(
  entitySet: string,
  data: Row,
  metadata?: MetadataMap,
  options: {
    submitted?: boolean;
    /** Реально переданные поля, включая образцы чисел при неполных метаданных. */
    shape?: Row;
    /** Для сравнения снимков и отложенной сверки берём из команды только точность дат. */
    datesFrom?: Row;
  } = {},
) {
  const normalize = (
    row: Row,
    set: string,
    properties: MetaProperty[],
    submitted: boolean,
    shape: Row,
  ): Row =>
    Object.fromEntries(
      Object.entries(row).map(([name, value]) => {
        const property = properties.find((p) => p.name === name);
        if (Array.isArray(value)) {
          const section = tableSet(set, name, property?.type, metadata);
          const fields = metadata?.entities.get(section);
          const sample = Array.isArray(shape[name]) ? (shape[name] as Row[]) : [];
          const byNumber = new Map(sample.map((row) => [String(row?.LineNumber), row]));
          return [
            name,
            byLineNumber(value).map((item, i) =>
              item && typeof item === "object"
                ? normalize(
                    item ?? {},
                    section,
                    fields?.properties ?? [],
                    submitted,
                    (item?.LineNumber == null ? sample[i] : byNumber.get(String(item.LineNumber))) ?? {},
                  )
                : item,
            ),
          ];
        }
        if (isEmptyReferenceValue(value) && referenceField(name, row, properties)) return [name, ""];
        if (property?.type && dateTypes.has(property.type)) {
          const reference = shape[name];
          if (typeof reference === "string" && midnight.test(reference))
            return [name, CalendarDay.from(value)];
        }
        if (name === "LineNumber" && value != null) return [name, String(value)];
        if (
          property?.type === "Edm.Decimal" ||
          (!property?.type && options.shape && typeof shape[name] === "number" && name !== "LineNumber")
        )
          return [name, decimal(value, submitted ? property?.scale : undefined)];
        return [name, value];
      }),
    );
  const properties = metadata?.entities.get(entitySet)?.properties ?? [];
  return normalize(
    data,
    entitySet,
    properties,
    !!options.submitted,
    options.shape ?? options.datesFrom ?? (options.submitted ? data : {}),
  );
}

/** 1С хранит null у составного значения Undefined как пустую строку.
 * Явное очищение ссылки нулевым GUID и обычные nullable-поля передаём без изменений. */
export function patchValues(fields: Row): Row {
  const out = { ...fields };
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      out[key] = value.map((row) => (row && typeof row === "object" ? patchValues(row) : row));
    } else if (value === null) {
      const type = fields[key + "_Type"];
      if (type === "StandardODATA.Undefined" || type === "Undefined") out[key] = "";
    }
  }
  return out;
}

export function commandDifferences(
  entitySet: string,
  command: Row,
  actual: Row,
  metadata?: MetadataMap,
  missing?: string[],
  submitted: Row = command,
  stored?: StoredValue[],
) {
  const sent = normalizeEntity(entitySet, command, metadata, { submitted: true, shape: submitted });
  const read = normalizeEntity(entitySet, actual, metadata, { shape: submitted });
  return differences(expectedFields(sent), read, "", missing, entitySet, metadata, sent, stored);
}

/** Даже при наличии самой таблицы ответ может содержать лишь ключи строк. */
export function missingFields(expected: Row, actual: Row): boolean {
  return Object.entries(expected).some(([name, value]) => {
    if (value === undefined) return false;
    if (!Object.hasOwn(actual, name)) return true;
    if (!Array.isArray(value)) return false;
    const rows = actual[name];
    if (!Array.isArray(rows) || rows.length !== value.length) return true;
    const numbered = new Map(rows.map((r) => [String(r?.LineNumber), r]));
    return value.some((item, i) => {
      const row = item?.LineNumber == null ? rows[i] : numbered.get(String(item.LineNumber));
      return !row || missingFields(item, row);
    });
  });
}

/** В квитанции достаточно имён. Поля строк проверены вместе с соответствующей таблицей. */
export interface CreationCheck {
  ok: boolean;
  compared: string[];
  notCompared: string[];
  mismatch: string[];
}

// При повторе возвращаем состав первоначальной сверки по снимку успешной операции.
// Текущая карточка могла законно измениться уже после создания, например при проведении.
export function confirmedCreation(command: Row): CreationCheck {
  const compared = comparisonEntries({ ...command, Ref_Key: true }).map(([name]) => name);
  return { ok: true, compared, notCompared: [], mismatch: [] };
}

/** Когда итога нет в команде, его всё равно видели в карточке.
 * Для публикуемой суммы нужен ответ с этим полем, даже если POST вернул всё переданное. */
export function missingDocumentTotal(entitySet: string, command: Row, actual: Row, metadata?: MetadataMap) {
  return (
    entitySet.startsWith("Document_") &&
    command.СуммаДокумента === undefined &&
    actual.СуммаДокумента === undefined &&
    metadata?.entities.get(entitySet)?.properties.some((p) => p.name === "СуммаДокумента") &&
    documentAmounts(command).totals !== undefined
  );
}

/** В ответе GET допустимы вычисленные поля 1С, но должны совпадать все переданные значения. */
export function verifyCreated(
  entitySet: string,
  ref: string,
  command: Row,
  actual: Row,
  metadata?: MetadataMap,
): CreationCheck {
  const expected = { ...command, Ref_Key: ref };
  const notCompared: string[] = [];
  const changed = new Set(commandDifferences(entitySet, expected, actual, metadata, notCompared));
  if (entitySet.startsWith("Document_") && Object.keys(command).length) {
    for (const field of documentAmounts(command, actual).differing) changed.add(field);
    if (missingDocumentTotal(entitySet, command, actual, metadata)) {
      changed.add("СуммаДокумента");
      notCompared.push("СуммаДокумента");
    }
  }
  if (actual.DeletionMark === true) changed.add("DeletionMark");
  if (changed.size) {
    const actualValues = Object.fromEntries(
      Object.entries(actual).filter(
        (entry): entry is [string, string | number | boolean | null] =>
          changed.has(entry[0]) &&
          (entry[1] === null || ["string", "number", "boolean"].includes(typeof entry[1])),
      ),
    );
    throw new WriteReview({
      outcome: "creation_conflict",
      entitySet,
      ref,
      number: actual.Number ?? actual.Code,
      date: actual.Date,
      posted: typeof actual.Posted === "boolean" ? actual.Posted : undefined,
      actualValues,
      differingFields: [...changed],
      ...(notCompared.length ? { notCompared, comparisonIncomplete: true } : {}),
      problem:
        isBankVoucher(entitySet) && changed.has("ДатаВыписки")
          ? "Дата и время выписки в 1С не подтверждены. Сверьте платёжный ордер в 1С. Не создавайте его повторно."
          : notCompared.length
            ? "1С вернула не все реквизиты для сверки. Зависимые записи остановлены. Проверьте документ в 1С."
            : "По назначенной ссылке найден объект с другими реквизитами. Зависимые записи остановлены. Сверьте объект в 1С.",
    });
  }
  return confirmedCreation(command);
}

/** Оставляем в ответе инструмента карточку и реквизиты уже выполненных шагов. */
export async function withWriteDetails<T>(details: Row, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof WriteReview) throw new WriteReview(error.report, { ...details, ...error.details });
    throw error;
  }
}

/** Для регистра без Ref_Key и версии проверяем все отправленные поля по составному ключу. */
export async function writeRegister<T extends Row>(
  entitySet: string,
  method: "POST" | "PATCH",
  fields: object,
  send: () => Promise<unknown>,
  read: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const expected = expectedFields(fields);
  try {
    await send();
    return undefined;
  } catch (e) {
    if (!isLostWriteResponse(e) && !(method === "POST" && isUniqueViolation(e))) throw e;
    const actual = await read().catch(() => undefined);
    const changed = actual && differences(expected, actual);
    if (actual && !changed?.length) {
      noteReconciliation();
      return actual;
    }
    throw new WriteReview({
      entitySet,
      outcome: "outcome_unknown",
      differingFields: changed,
      problem:
        "Не удалось подтвердить запись регистра по составному ключу. Сверьте данные в 1С перед повтором.",
    });
  }
}

/**
 * Итог расчёта, который 1С сама записывает в документ при проведении и его отмене. Это второе сохранение того же
 * действия: версия растёт больше чем на 1, но документ никто не правил.
 */
const POSTING_RESULTS: Record<string, readonly string[]> = {
  Document_ЗакрытиеМесяца: ["Состояние", "Ошибки"],
};

/** Снимок до проведения без итогов расчёта. undefined — у вида их нет или снимок их не содержит (прочитан частично). */
function withoutPostingResults(target: WriteReport, before: Row): Row | undefined {
  const results = target.action && target.entitySet ? POSTING_RESULTS[target.entitySet] : undefined;
  if (!results || !results.every((name) => Object.hasOwn(before, name))) return undefined;
  return Object.fromEntries(Object.entries(before).filter(([name]) => !results.includes(name)));
}

export function verifyObservation(
  before: Row,
  expected: ExpectedFields,
  actual: Row | undefined,
  lost: boolean,
  target: WriteReport,
  options: { previous?: ExpectedFields; partial?: boolean; metadata?: MetadataMap } = {},
): WriteReport {
  const v = counter(before.DataVersion);
  const next = counter(actual?.DataVersion);
  const versions = {
    ...(typeof before.DataVersion === "string" ? { dataVersionBefore: before.DataVersion } : {}),
    ...(typeof actual?.DataVersion === "string" ? { dataVersionAfter: actual.DataVersion } : {}),
  };
  const compare = (fields: ExpectedFields, row: Row) =>
    differences(fields, row, "", undefined, target.entitySet, options.metadata);
  const changed = actual && lost ? compare(expected, actual) : undefined;
  // После обрыва одного прироста счётчика недостаточно. Могла пройти только чужая запись.
  const confirmed = !lost || (changed !== undefined && !changed.length);
  if (confirmed && v !== undefined && next === v + 1n)
    return { ...versions, outcome: "applied", ...(lost ? { reconciled: true } : {}) };

  const conflict = confirmed && v !== undefined && next !== undefined && next > v + 1n;
  const own = conflict && actual ? withoutPostingResults(target, before) : undefined;
  if (own && !compare({ ...expectedFields(own), ...expected }, actual!).length)
    return { ...versions, outcome: "applied", ...(lost ? { reconciled: true } : {}) };
  let fields = changed;
  let comparisonIncomplete = false;
  if (conflict && actual) {
    const compared = { ...(options.previous ?? expectedFields(before)), ...expected };
    // Если повторное чтение недоступно, в коротком ответе PATCH могут быть только версия и ссылка.
    if (options.partial) {
      for (const name of Object.keys(compared)) {
        if (Object.hasOwn(actual, name)) continue;
        delete compared[name];
        comparisonIncomplete = true;
      }
    }
    fields = compare(compared, actual);
  }
  throw new WriteReview({
    ...target,
    ...versions,
    ...(typeof actual?.Posted === "boolean" ? { posted: actual.Posted } : {}),
    ...(v === undefined || (actual && next === undefined) ? { versionCheck: "unavailable" } : {}),
    ...(fields ? { differingFields: fields } : {}),
    ...(comparisonIncomplete ? { comparisonIncomplete } : {}),
    outcome: conflict ? "applied_with_conflict" : "outcome_unknown",
    problem: conflict
      ? "Запись применена с конфликтом. Между чтением и проверкой объект менялся. Сверьте изменения в 1С."
      : v === undefined || (actual && next === undefined)
        ? "Исход записи неизвестен. 1С не предоставила проверяемую DataVersion. Эффект записи не сверен. Проверьте объект в 1С."
        : "Исход записи неизвестен. Не удалось подтвердить версию и ожидаемые поля. Сверьте объект в 1С перед повтором.",
  });
}

/** После каждого шага сохраняются реквизиты, на которых строилась карточка.
 * Сервер меняет версию и служебные аннотации. Остальные изменения должны быть согласованы. */
export function stepFields(before: Row, changes: object): Row {
  return Object.fromEntries(
    Object.entries({ ...before, ...changes }).filter(
      ([name, value]) =>
        value !== undefined && name !== "DataVersion" && !name.startsWith("odata.") && !name.includes("@"),
    ),
  );
}

/** Одна отправка. PATCH возвращает новую версию, для действий и потерянного ответа нужен GET. */
export async function verifiedWrite<T>({
  path,
  before,
  fields,
  send,
  read,
  action,
  verification,
  metadata,
}: {
  path: string;
  before: Row;
  fields: object;
  send: (ifMatch?: string) => Promise<T>;
  read: () => Promise<Row>;
  action?: "Post" | "Unpost";
  verification?: "step" | "final";
  metadata?: () => Promise<MetadataMap>;
}) {
  const snapshot = { ...before };
  const target: WriteReport = {
    entitySet: path.split("(")[0],
    ref: /guid'([^']+)'/.exec(path)?.[1],
    ...(action ? { action } : {}),
  };
  const agreed = verification
    ? stepFields(withoutPostingResults(target, snapshot) ?? snapshot, fields)
    : (fields as Row);
  let response: T | undefined;
  let lost = false;
  try {
    response = await send(httpTag(before) ?? entityTag(before));
  } catch (e) {
    if (!isLostWriteResponse(e)) throw e;
    lost = true;
  }
  const returned = !action && response && typeof response === "object" ? (response as Row) : undefined;
  const v = counter(snapshot.DataVersion);
  const next = counter(returned?.DataVersion);
  let actual = returned;
  let reread = false;
  if (lost || action || !returned || (v !== undefined && next === undefined))
    actual = await read().catch(() => undefined);
  else if (
    v !== undefined &&
    next !== undefined &&
    (next > v + 1n || (next === v + 1n && (verification === "final" || missingFields(agreed, returned))))
  ) {
    // Короткий ответ дополняем чтением. При недоступном GET сохраняем версию из PATCH.
    const current = await read().catch(() => undefined);
    if (current && (counter(current.DataVersion) ?? 0n) >= next) {
      actual = current;
      reread = true;
    }
  }
  if (target.ref && actual?.Ref_Key && !sameRef(actual.Ref_Key, target.ref)) actual = undefined;
  const meta = await metadata?.().catch(() => undefined);
  const set = target.entitySet!;
  const shape = fields as Row;
  const expected = expectedFields(normalizeEntity(set, shape, meta, { submitted: true, shape }));
  const report = verifyObservation(
    normalizeEntity(set, snapshot, meta),
    expected,
    actual && normalizeEntity(set, actual, meta, { shape }),
    lost,
    target,
    { partial: !!returned && returned === actual, metadata: meta },
  );
  if (actual && (verification || (!action && !lost))) {
    const observed = {
      ...target,
      ...report,
      incomplete: true,
      ...(typeof actual.Posted === "boolean" ? { posted: actual.Posted } : {}),
    };
    const presentFields = (row: Row) =>
      Object.fromEntries(Object.entries(agreed).filter(([key]) => Object.hasOwn(row, key)));
    const compare = (expected: Row, read: Row) =>
      commandDifferences(set, expected, read, meta, undefined, shape);
    const changed = compare(presentFields(actual), actual);
    // Даже если пришлось дочитать часть полей, не теряем уже увиденное в самом PATCH расхождение.
    if (returned && returned !== actual && verification) {
      const present = Object.fromEntries(
        Object.entries(agreed).filter(([k, v]) => !missingFields({ [k]: v }, returned)),
      );
      for (const field of compare(present, returned)) if (!changed.includes(field)) changed.push(field);
    }
    const partial =
      missingFields(agreed, actual) ||
      (verification === "final" && returned && !reread && next !== undefined);
    if (changed.length || partial)
      throw new WriteReview({
        ...observed,
        ...(changed.length
          ? { differingFields: changed, ...(verification ? { notVerified: changed } : {}) }
          : {}),
        ...(partial ? { comparisonIncomplete: true } : {}),
        problem: partial
          ? "Изменение записано. Фактические поля не проверены. Сверьте документ в 1С перед продолжением."
          : "Изменение записано, но 1С вернула другие значения полей. Сверьте документ перед продолжением.",
      });
  }
  noteWrite(report, target);
  return { actual: actual!, response, report };
}
