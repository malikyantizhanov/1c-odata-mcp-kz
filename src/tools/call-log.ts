import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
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
  const operationId = data?.operationId ?? args.operationId;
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
    ...(write ? { mode: args.confirm === true ? "confirm" : "preview" } : {}),
    ...(typeof operationId === "string" ? { operationId } : {}),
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
    if (line.outcome === "error") logger.warn(line, "tool call");
    else logger.info(line, "tool call");
  } catch {
    // журнал не должен ломать вызов
  }
}
