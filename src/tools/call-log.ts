import { mainObject, type WriteCheck } from "../core/readback.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { logger } from "../logger.js";
import { canonicalJson, sanitize } from "../redact.js";

/**
 * Журнал вызовов инструментов (этап 0 плана REST): одна строка лога на КАЖДЫЙ вызов — инструмент, база,
 * организация, длительность, исход, код и класс ошибки, число строк, усечение, хеш и санитизированные аргументы
 * (секреты скрыты, см. src/redact.ts), traceId. По этим строкам считаются метрики §12 плана.
 *
 * Вызов открывает самая внешняя обёртка (registerTool в mcp/server.ts или guard(), если её нет). Вложенные guard()
 * того же инструмента новой строки не пишут — только отмечают в записи вызова ошибку и предупреждения.
 *
 * Переменные окружения:
 *  - ODATA_TOOL_LOG=off — выключить журнал вызовов (по умолчанию включён);
 *  - ODATA_TOOL_LOG_ARGS=sanitized|keys|off — аргументы: значения без секретов (по умолчанию), только имена ключей
 *    или ничего (хеш аргументов пишется всегда).
 */

/** Предупреждение вызова: автоисправление имени, применённый синоним параметра и т.п. Попадает в ответ и лог. */
export interface CallWarning {
  code: string;
  /** Справка: исправлено только имя или пропущен лишний параметр — ответ тот же, выборка от этого не меняется. */
  level?: "info";
  param?: string;
  from?: unknown;
  to?: unknown;
  detail?: string;
}

export interface CallError {
  code: string;
  kind: string;
  message?: string;
}

interface CallRecord {
  tool: string;
  traceId: string;
  parentTraceId?: string | undefined;
  started: number;
  args?: Record<string, unknown> | undefined;
  databases: Set<string>;
  error?: CallError;
  warnings: CallWarning[];
}

const calls = new AsyncLocalStorage<CallRecord>();

/** Текущий вызов (если есть): traceId для ответа об ошибке. */
export const currentTraceId = (): string | undefined => calls.getStore()?.traceId;

/** Отметить базу, к которой обратился вызов (ServerContext.db → noteConnection). */
export function noteCallDatabase(name: string): void {
  calls.getStore()?.databases.add(name);
}

/** Первая ошибка вызова — самая точная (внутренний guard видит исключение, внешний — уже готовый ответ). */
export function noteCallError(error: CallError): void {
  const rec = calls.getStore();
  if (rec && !rec.error) rec.error = error;
}

/** Предупреждение для ответа инструмента (warnings[]) и для лога. Повторы не дублируются. */
export function noteCallWarning(warning: CallWarning): void {
  const rec = calls.getStore();
  if (!rec) return;
  const key = JSON.stringify(warning);
  if (!rec.warnings.some((w) => JSON.stringify(w) === key)) rec.warnings.push(warning);
}

export const callWarnings = (): CallWarning[] => [...(calls.getStore()?.warnings ?? [])];

/**
 * Предупреждения, которые записала работа fn (ядро REST, этап 2): внутри вызова инструмента — новые предупреждения
 * этого вызова (они же уйдут в его ответ и лог); вне вызова — во временной записи, без строки журнала.
 */
export async function collectWarnings<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; warnings: CallWarning[] }> {
  const rec = calls.getStore();
  if (rec) {
    const before = rec.warnings.length;
    const value = await fn();
    return { value, warnings: rec.warnings.slice(before) };
  }
  const scratch: CallRecord = {
    tool: "core",
    traceId: randomUUID(),
    started: performance.now(),
    databases: new Set(),
    warnings: [],
  };
  return calls.run(scratch, async () => ({ value: await fn(), warnings: scratch.warnings }));
}

/**
 * Выполняет вызов инструмента в записи журнала. Если запись этого же инструмента уже открыта (вложенный guard) —
 * просто выполняет fn. Вызов другого инструмента изнутри (шлюз, сценарий) — своя строка с parentTraceId.
 */
export async function withToolCall(
  tool: string,
  args: Record<string, unknown> | undefined,
  fn: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const parent = calls.getStore();
  if (parent && parent.tool === tool) {
    if (args && !parent.args) parent.args = args;
    return fn();
  }
  const rec: CallRecord = {
    tool,
    traceId: randomUUID(),
    parentTraceId: parent?.traceId,
    started: performance.now(),
    args,
    databases: new Set(),
    warnings: [],
  };
  return calls.run(rec, async () => {
    try {
      const result = await fn();
      emit(rec, result);
      return result;
    } catch (e) {
      noteCallError({ code: "internal_error", kind: "internal", message: (e as Error)?.message });
      emit(rec, undefined);
      throw e;
    }
  });
}

const toolLogEnabled = () => !/^(off|false|0|no)$/i.test(process.env.ODATA_TOOL_LOG ?? "");
const argsMode = (): "sanitized" | "keys" | "off" => {
  const v = (process.env.ODATA_TOOL_LOG_ARGS ?? "").toLowerCase();
  return v === "keys" || v === "off" ? v : "sanitized";
};

const textOf = (result: CallToolResult | undefined): string => {
  const item = result?.content?.find((c) => c.type === "text");
  return item && item.type === "text" ? item.text : "";
};

/** Хеш аргументов (без секретов): одинаковые запросы агента склеиваются при разборе логов. */
export function argsHash(args: Record<string, unknown> | undefined): string {
  return createHash("sha256")
    .update(canonicalJson(args ?? {}))
    .digest("hex")
    .slice(0, 16);
}

const WRITE_LOG_MAX_BYTES = 20 * 1024 * 1024;
const WRITE_LOG_BACKUPS = 3;

export type WriteOutcome = "ok" | "discrepancy" | "unknown" | "error";

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

function firstBoolean(...values: unknown[]): boolean | undefined {
  for (const v of values) {
    if (typeof v === "boolean") return v;
  }
  return undefined;
}

function extractWriteFacts(
  args: Record<string, unknown>,
  data: Record<string, unknown> | undefined,
  isError: boolean,
): Record<string, unknown> {
  const doc =
    data?.document && typeof data.document === "object" && !Array.isArray(data.document)
      ? (data.document as Record<string, unknown>)
      : undefined;
  // Сценарии (счёт, реализация) держат ссылку во вложенной карточке: вид, GUID и номер берём из перечитанного объекта.
  const verification = data?.verification as WriteCheck | undefined;
  const seen = verification?.objects ? mainObject(verification, data?.ref) : undefined;
  const entitySet = firstString(
    data?.entitySet,
    seen?.entitySet,
    args.entitySet,
    doc?.entitySet,
    typeof data?.willCreate === "string" &&
      (data.willCreate.startsWith("Document_") || data.willCreate.startsWith("Catalog_"))
      ? data.willCreate
      : undefined,
  );
  const ref = firstString(
    data?.ref,
    data?.Ref_Key,
    seen?.ref,
    data?.savedRef,
    data?.targetRef,
    data?.id,
    doc?.Ref_Key,
    doc?.ref,
    args.ref,
  );
  const number = firstString(
    data?.number,
    data?.Number,
    data?.code,
    data?.Code,
    data?.sntNumber,
    seen?.number,
    doc?.Number,
    doc?.Code,
  );
  const dateRaw = firstString(seen?.date, data?.date, data?.Date, doc?.Date, args.date);
  const date = dateRaw ? dateRaw.slice(0, 19) : undefined;
  const total = firstNumber(seen?.total, data?.total, data?.СуммаДокумента, doc?.СуммаДокумента);
  const posted = firstBoolean(seen?.posted, data?.posted, data?.Posted, doc?.Posted);
  const created = firstBoolean(data?.created);
  const updated = firstBoolean(data?.updated);
  const deleted = firstBoolean(data?.deleted, data?.deletionMark, data?.DeletionMark);
  const replayed = data?.replayed === true ? true : undefined;
  const existing = data?.existing === true ? true : undefined;
  const rawDiffs = Array.isArray(data?.differingFields)
    ? data.differingFields
    : verification?.objects?.flatMap((o) => o.differences);
  const differingFields = rawDiffs?.length
    ? rawDiffs
        .map((f) =>
          typeof f === "string"
            ? f
            : f && typeof f === "object" && typeof (f as { field?: unknown }).field === "string"
              ? (f as { field: string }).field
              : undefined,
        )
        .filter((f): f is string => Boolean(f))
        .slice(0, 25)
    : undefined;
  const problem =
    typeof data?.problem === "string" && data.problem.trim()
      ? (sanitize(data.problem.trim(), { maxString: 300 }) as string)
      : undefined;
  const rawOutcome = typeof data?.outcome === "string" ? data.outcome : undefined;
  const writeOutcome: WriteOutcome =
    isError || rawOutcome === "failed" || data?.notApplied === true
      ? "error"
      : rawOutcome === "outcome_unknown" || data?.unknown === true
        ? "unknown"
        : rawOutcome === "creation_conflict" ||
            rawOutcome === "applied_with_conflict" ||
            Boolean(differingFields?.length) ||
            Boolean(problem)
          ? "discrepancy"
          : "ok";

  return {
    writeOutcome,
    ...(entitySet ? { entitySet: sanitize(entitySet, { maxString: 120 }) } : {}),
    ...(ref ? { ref: sanitize(ref.replace(/[{}]/g, ""), { maxString: 64 }) } : {}),
    ...(number ? { number: sanitize(number, { maxString: 64 }) } : {}),
    ...(date ? { date } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(posted !== undefined ? { posted } : {}),
    ...(created !== undefined ? { created } : {}),
    ...(updated !== undefined ? { updated } : {}),
    ...(deleted !== undefined ? { deleted } : {}),
    ...(replayed ? { replayed: true } : {}),
    ...(existing ? { existing: true } : {}),
    ...(verification?.status ? { verification: verification.status } : {}),
    ...(differingFields?.length ? { differingFields } : {}),
    ...(problem ? { problem } : {}),
  };
}

function appendWriteLogFile(record: Record<string, unknown>): void {
  const file = process.env.ODATA_WRITE_LOG_FILE?.trim();
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      size = 0;
    }
    if (size >= WRITE_LOG_MAX_BYTES) {
      for (let i = WRITE_LOG_BACKUPS - 1; i >= 1; i -= 1) {
        try {
          renameSync(`${file}.${i}`, `${file}.${i + 1}`);
        } catch {
          // предыдущего архива может не быть
        }
      }
      try {
        renameSync(file, `${file}.1`);
      } catch {
        // гонка ротации безопасна
      }
    }
    appendFileSync(
      file,
      JSON.stringify({ time: new Date().toISOString(), event: "connector_write", ...record }) + "\n",
      "utf8",
    );
  } catch {
    // запись файла журнала никогда не роняет операцию 1С
  }
}

/** Отдельная структурированная запись в лог коннектора о результате реальной записи (успех и ошибки). */
export function emitConnectorWrite(record: Record<string, unknown> & { writeOutcome: WriteOutcome }): void {
  if (!toolLogEnabled()) return;
  try {
    if (record.writeOutcome === "ok") logger.info(record, "connector write");
    else logger.warn(record, "connector write");
    appendWriteLogFile(record);
  } catch {
    // журнал не должен ломать вызов
  }
}

/** Строка журнала по итогам вызова (экспорт — для тестов). */
export function callLogLine(
  rec: Pick<
    CallRecord,
    "tool" | "traceId" | "parentTraceId" | "args" | "databases" | "error" | "warnings"
  > & {
    durationMs: number;
  },
  result: CallToolResult | undefined,
): Record<string, unknown> {
  const args = rec.args ?? {};
  const data = result?.structuredContent as Record<string, unknown> | undefined;
  const isError = !result || result.isError === true;
  const structured = (data?.error ?? undefined) as { code?: unknown; kind?: unknown } | undefined;
  const error: CallError | undefined = isError
    ? (rec.error ?? {
        code: typeof structured?.code === "string" ? structured.code : "tool_error",
        kind: typeof structured?.kind === "string" ? structured.kind : "tool",
      })
    : undefined;
  const rowsArray = Array.isArray(data?.rows) ? (data.rows as unknown[]) : undefined;
  const rows = typeof data?.count === "number" ? data.count : rowsArray?.length;
  const database =
    [...rec.databases][0] ?? (typeof args.database === "string" && args.database ? args.database : undefined);
  const mode = argsMode();
  const write = rec.tool.startsWith("write.");
  const confirmedWrite = write && (args.confirm === true || rec.tool === "write.operation.status");
  const operationId = data?.operationId ?? args.operationId;
  const writeFacts = write ? extractWriteFacts(args, data, isError) : undefined;
  return {
    tool: rec.tool,
    traceId: rec.traceId,
    ...(rec.parentTraceId ? { parentTraceId: rec.parentTraceId } : {}),
    ...(database ? { database } : {}),
    ...(rec.databases.size > 1 ? { databases: [...rec.databases] } : {}),
    ...(typeof args.organization === "string" && args.organization
      ? { organization: sanitize(args.organization, { maxString: 100 }) }
      : {}),
    durationMs: Math.round(rec.durationMs),
    outcome: isError ? "error" : "ok",
    ...(write ? { mode: confirmedWrite ? "confirm" : "preview" } : {}),
    ...(typeof operationId === "string" ? { operationId } : {}),
    ...(writeFacts ?? {}),
    ...(error
      ? {
          errorCode: error.code,
          errorKind: error.kind,
          errorMessage: sanitize(error.message ?? textOf(result), { maxString: 300 }),
        }
      : {}),
    ...(typeof rows === "number" ? { rows } : {}),
    ...(data?.truncated === true || data?.complete === false ? { truncated: true } : {}),
    ...(rec.warnings.length
      ? { warnings: rec.warnings.map((w) => w.code + (w.param ? `:${w.param}` : "")) }
      : {}),
    argsHash: argsHash(args),
    ...(mode === "off" ? {} : { argKeys: Object.keys(args).sort() }),
    ...(mode === "sanitized" ? { args: sanitize(args) } : {}),
  };
}

function emit(rec: CallRecord, result: CallToolResult | undefined): void {
  if (!toolLogEnabled()) return;
  try {
    const line = callLogLine({ ...rec, durationMs: performance.now() - rec.started }, result);
    const nonOkWrite =
      line.mode === "confirm" && typeof line.writeOutcome === "string" && line.writeOutcome !== "ok";
    if (line.outcome === "error" || nonOkWrite) logger.warn(line, "tool call");
    else logger.info(line, "tool call");
    if (line.mode === "confirm" && typeof line.writeOutcome === "string") {
      const { args: _args, argKeys: _argKeys, ...summary } = line;
      emitConnectorWrite({
        transport: "mcp",
        ...summary,
        writeOutcome: line.writeOutcome as WriteOutcome,
      });
    }
  } catch {
    // журнал не должен ломать вызов
  }
}
