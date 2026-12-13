import { createHash } from "node:crypto";
import type { ODataEntity as Row } from "../types/odata.js";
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

function digest(value: unknown) {
  const text = value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
  const normalized = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(text) ? text.toLowerCase() : text;
  return createHash("sha256")
    .update(JSON.stringify(value == null ? null : normalized))
    .digest("hex");
}

export function expectedFields(fields: object): ExpectedFields {
  return Object.fromEntries(
    Object.entries(fields)
      .filter(
        ([k, v]) => v !== undefined && k !== "DataVersion" && !k.startsWith("odata.") && !k.includes("@"),
      )
      .map(([k, v]) => [k, Array.isArray(v) ? v.map(expectedFields) : digest(v)]),
  );
}

function differences(expected: ExpectedFields, actual: Row, prefix = ""): string[] {
  const changed: string[] = [];
  for (const [name, value] of Object.entries(expected)) {
    const key = prefix + name;
    const got = actual[name];
    if (Array.isArray(value)) {
      if (!Array.isArray(got) || value.length !== got.length) changed.push(key);
      if (Array.isArray(got))
        value.forEach((row, i) => {
          const path = key + "[" + (i + 1) + "]";
          if (!got[i] || typeof got[i] !== "object") changed.push(path);
          else changed.push(...differences(row, got[i], path + "."));
        });
    } else if (!Object.hasOwn(actual, name) || digest(got) !== value) changed.push(key);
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

/** В ответе GET допустимы вычисленные поля 1С, но должны совпадать все переданные значения. */
export function verifyCreated(entitySet: string, ref: string, command: Row, actual: Row) {
  const expected = expectedFields({ ...command, Ref_Key: ref });
  const changed = differences(expected, actual);
  if (actual.DeletionMark === true && !changed.includes("DeletionMark")) changed.push("DeletionMark");
  if (changed.length)
    throw new WriteReview({
      outcome: "creation_conflict",
      entitySet,
      ref,
      differingFields: changed,
      problem:
        "По назначенной ссылке найден объект с другими реквизитами. Зависимые записи остановлены. Сверьте объект в 1С.",
    });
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

export function verifyObservation(
  before: Row,
  expected: ExpectedFields,
  actual: Row | undefined,
  lost: boolean,
  target: WriteReport,
  options: { previous?: ExpectedFields; partial?: boolean } = {},
): WriteReport {
  const v = counter(before.DataVersion);
  const next = counter(actual?.DataVersion);
  const versions = {
    ...(typeof before.DataVersion === "string" ? { dataVersionBefore: before.DataVersion } : {}),
    ...(typeof actual?.DataVersion === "string" ? { dataVersionAfter: actual.DataVersion } : {}),
  };
  const changed = actual && lost ? differences(expected, actual) : undefined;
  // После обрыва одного прироста счётчика недостаточно. Могла пройти только чужая запись.
  const confirmed = !lost || (changed !== undefined && !changed.length);
  if (confirmed && v !== undefined && next === v + 1n)
    return { ...versions, outcome: "applied", ...(lost ? { reconciled: true } : {}) };

  const conflict = confirmed && v !== undefined && next !== undefined && next > v + 1n;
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
    fields = differences(compared, actual);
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

/** Одна отправка. PATCH возвращает новую версию, для действий и потерянного ответа нужен GET. */
export async function verifiedWrite<T>({
  path,
  before,
  fields,
  send,
  read,
  action,
}: {
  path: string;
  before: Row;
  fields: object;
  send: (ifMatch?: string) => Promise<T>;
  read: () => Promise<Row>;
  action?: "Post" | "Unpost";
}) {
  const snapshot = { ...before };
  const expected = expectedFields(fields);
  const target: WriteReport = {
    entitySet: path.split("(")[0],
    ref: /guid'([^']+)'/.exec(path)?.[1],
    ...(action ? { action } : {}),
  };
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
  if (lost || action || !returned || (v !== undefined && next === undefined))
    actual = await read().catch(() => undefined);
  else if (v !== undefined && next !== undefined && next > v + 1n) {
    // Даже при недоступном GET скачок уже доказан ответом PATCH.
    const current = await read().catch(() => undefined);
    if (current && (counter(current.DataVersion) ?? 0n) >= next) actual = current;
  }
  if (target.ref && actual?.Ref_Key && actual.Ref_Key.toLowerCase() !== target.ref.toLowerCase())
    actual = undefined;
  const report = verifyObservation(snapshot, expected, actual, lost, target, {
    partial: !!returned && returned === actual,
  });
  noteWrite(report, target);
  return { actual: actual!, response, report };
}
