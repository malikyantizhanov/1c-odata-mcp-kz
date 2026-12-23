import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Connection } from "../context.js";
import type { MetadataMap, ODataEntity } from "../types/odata.js";
import { logger } from "../logger.js";
import { getDocumentMovements } from "../odata/movements.js";
import { commandDifferences, type StoredValue } from "../odata/write-verification.js";
import { writtenObjects, type WrittenObject } from "../odata/written.js";
import { omitLargeBinary } from "../tools/documents.js";
import { getDocumentPostings } from "../tools/registers.js";

/**
 * Проверка записи внутри самой операции. Коннектор знает GUID каждого записанного объекта, поэтому сам перечитывает
 * его после последнего шага, сравнивает с отправленным и возвращает итог в том же ответе: вызывающему не нужны
 * отдельные запросы документа, проводок и движений. Сбой чтения не отменяет запись — он назван в status и error.
 */
export interface FieldDifference {
  field: string;
  expected: unknown;
  actual: unknown;
}

export interface ObjectCheck {
  entitySet: string;
  ref: string;
  ops: WrittenObject["ops"];
  /** matched — всё отправленное стоит в 1С; different — названы поля; missing — объекта нет; unread — не прочитан. */
  status: "matched" | "different" | "missing" | "unread";
  number?: string;
  date?: string;
  total?: number;
  posted?: boolean;
  deletionMark?: boolean;
  dataVersion?: string;
  compared: string[];
  differences: FieldDifference[];
  /** Обрезано или округлено самой 1С при хранении: документ тот же, но значение стоит посмотреть. */
  stored?: FieldDifference[];
  /** Поля, которых 1С не вернула: это не расхождение. */
  notCompared?: string[];
  error?: string;
  /** Объект 1С как есть — тот же вид, что у read.document.get_document. */
  document?: ODataEntity;
  /** После проведения и его отмены — тот же вид, что у чтения проводок и движений документа. */
  postings?: unknown;
  movements?: unknown;
}

export interface WriteCheck {
  status: "matched" | "different" | "unread";
  objects: ObjectCheck[];
}

/** Содержимое файла 1С отдаёт в другом представлении: его сверяет контрольная сумма вложения. */
const UNCOMPARED = /_Base64Data(?:_Type)?$/;
const MAX_OBJECTS = 20;
/** Чтение после записи не должно удерживать ответ дольше самой записи. */
const READ_BUDGET_MS = 40_000;

function valueAt(row: unknown, path: string): unknown {
  let current = row;
  for (const part of path.split(".")) {
    const match = /^([^[]+)(?:\[(\d+)\])?$/.exec(part);
    if (!match || !current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[match[1]!];
    if (match[2]) current = Array.isArray(current) ? current[Number(match[2]) - 1] : undefined;
  }
  return Array.isArray(current) ? `строк: ${current.length}` : current;
}

async function within<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("1С не успела ответить на чтение после записи.")),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

export async function checkObject(
  conn: Connection,
  written: WrittenObject,
  metadata: MetadataMap | undefined,
  deadline: number,
): Promise<ObjectCheck> {
  const { entitySet, ref, ops } = written;
  const sent = Object.fromEntries(Object.entries(written.fields).filter(([k]) => !UNCOMPARED.test(k)));
  const base: ObjectCheck = { entitySet, ref, ops, status: "unread", compared: [], differences: [] };
  const posting = entitySet.startsWith("Document_") && ops.some((op) => op === "post" || op === "unpost");
  // Проводки и движения читаем раньше документа: его версия тогда подтверждает, что за время чтения он не изменился.
  const [postings, movements] = posting
    ? await Promise.all([
        within(getDocumentPostings(conn, entitySet, ref), deadline).catch((e: unknown) => ({
          error: message(e),
        })),
        within(getDocumentMovements(conn, entitySet, ref, { limit: 200 }), deadline).catch((e: unknown) => ({
          error: message(e),
        })),
      ])
    : [undefined, undefined];
  let row: ODataEntity | undefined;
  try {
    row =
      !posting && written.seen
        ? (written.seen as ODataEntity)
        : await within(conn.client.readAssigned(entitySet, ref), deadline);
  } catch (e) {
    return { ...base, error: message(e), ...(posting ? { postings, movements } : {}) };
  }
  if (!row) return { ...base, status: "missing" };
  const missing: string[] = [];
  const stored: StoredValue[] = [];
  const names = [...new Set(commandDifferences(entitySet, sent, row, metadata, missing, sent, stored))];
  const unseen = new Set(missing);
  const differences = names
    .filter((field) => !unseen.has(field))
    .map((field) => ({ field, expected: valueAt(sent, field), actual: valueAt(row, field) }));
  if (row.DeletionMark === true && sent.DeletionMark !== true)
    differences.push({ field: "DeletionMark", expected: false, actual: true });
  const total = Number(row.СуммаДокумента);
  const number = row.Number ?? row.Code;
  return {
    ...base,
    status: differences.length ? "different" : "matched",
    ...(typeof number === "string" && number ? { number } : {}),
    ...(typeof row.Date === "string" ? { date: row.Date } : {}),
    ...(row.СуммаДокумента !== undefined && Number.isFinite(total) ? { total } : {}),
    ...(typeof row.Posted === "boolean" ? { posted: row.Posted } : {}),
    ...(typeof row.DeletionMark === "boolean" ? { deletionMark: row.DeletionMark } : {}),
    ...(typeof row.DataVersion === "string" ? { dataVersion: row.DataVersion } : {}),
    compared: Object.keys(sent).filter((k) => !k.includes("@") && k !== "DataVersion" && !unseen.has(k)),
    differences,
    ...(stored.length
      ? {
          stored: stored.map(({ field }) => ({
            field,
            expected: valueAt(sent, field),
            actual: valueAt(row, field),
          })),
        }
      : {}),
    ...(missing.length ? { notCompared: [...unseen] } : {}),
    document: omitLargeBinary(row, entitySet),
    ...(posting ? { postings, movements } : {}),
  };
}

/** Итог по всем объектам, записанным в текущей области trackWritten. Ничего не записано — undefined. */
export function checkWritten(conn: Connection): Promise<WriteCheck | undefined> {
  return checkObjects(conn, writtenObjects());
}

export async function checkObjects(
  conn: Connection,
  objects: WrittenObject[],
): Promise<WriteCheck | undefined> {
  const written = objects.slice(-MAX_OBJECTS);
  if (!written.length) return undefined;
  const deadline = Date.now() + READ_BUDGET_MS;
  try {
    const metadata = await within(conn.getMetadata(), deadline).catch(() => undefined);
    const checks = await Promise.all(written.map((w) => checkObject(conn, w, metadata, deadline)));
    return {
      status: checks.some((o) => o.status === "different" || o.status === "missing")
        ? "different"
        : checks.every((o) => o.status === "matched")
          ? "matched"
          : "unread",
      objects: checks,
    };
  } catch (e) {
    logger.warn({ error: message(e) }, "write readback failed");
    return undefined;
  }
}

/** Краткий итог для журнала операций: без копии документа и движений. */
export function checkSummary(check: WriteCheck): WriteCheck {
  return {
    status: check.status,
    objects: check.objects.map(({ document: _d, postings: _p, movements: _m, ...rest }) => rest),
  };
}

/** Главный объект операции: названный в ответе, иначе последний записанный документ, иначе последний объект. */
export function mainObject(check: WriteCheck, ref?: unknown): ObjectCheck | undefined {
  const wanted = typeof ref === "string" ? ref.replace(/[{}]/g, "").toLowerCase() : undefined;
  const reversed = [...check.objects].reverse();
  return (
    (wanted ? reversed.find((o) => o.ref === wanted) : undefined) ??
    reversed.find((o) => o.entitySet.startsWith("Document_")) ??
    reversed[0]
  );
}

/** Ответ инструмента записи + итог проверки. Отказ тоже получает его, если часть шагов уже записана. */
export async function withVerification(
  connection: () => Connection,
  result: CallToolResult,
): Promise<CallToolResult> {
  if (!writtenObjects().length || (!result.isError && !result.structuredContent)) return result;
  let verification: WriteCheck | undefined;
  try {
    verification = await checkWritten(connection());
  } catch (e) {
    logger.warn({ error: message(e) }, "write readback failed");
  }
  return verification
    ? { ...result, structuredContent: { ...result.structuredContent, verification } }
    : result;
}
