import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ODataError, UncertainWrite } from "../odata/errors.js";
import { NotPublishedError } from "../odata/publication.js";
import { AggregateOverflowError } from "../odata/aggregate.js";
import { InputError, ProblemError, type Problem } from "../errors.js";
import { logger } from "../logger.js";
import { WriteReview } from "../odata/write-verification.js";
import { scopeConnections, withCallScope, writeReport } from "../odata/call-scope.js";
import { callWarnings, currentTraceId, noteCallError, withToolCall } from "./call-log.js";
import { problemOf, type ToolError } from "./problem.js";

/** Общее поле выбора базы — добавляется во все инструменты. */
export const databaseField = z
  .string()
  .optional()
  .describe("Имя базы 1С из list_databases. Без указания — база по умолчанию.");

/** Общее поле фильтра по организации (юрлицу) внутри базы. */
export const organizationField = z
  .string()
  .optional()
  .describe("Название организации (юрлица) для фильтра. Без указания — все организации базы.");

// Формат + диапазон месяца (01-12) и дня (01-31): ловим «2025-13-99» на валидации.
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * Обязательное поле даты YYYY-MM-DD с валидацией формата (кривая дата → битый
 * $filter → 400/мусор). Для необязательного — `dateField(label).optional()`.
 */
export function dateField(label: string): z.ZodString {
  return z.string().regex(DATE_RE, "Дата должна быть в формате YYYY-MM-DD").describe(`${label} (YYYY-MM-DD)`);
}

/**
 * Аннотации инструментов (подсказки клиенту MCP о характере операции).
 * openWorldHint — обращение к внешней системе (1С). readOnlyHint — только чтение.
 * destructiveHint — операция меняет/портит данные (удаление, проведение).
 */
export const READ_HINTS = { readOnlyHint: true, openWorldHint: true } as const;
export const WRITE_HINTS = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
export const DESTRUCTIVE_HINTS = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: true,
} as const;

/**
 * Успешный результат инструмента: JSON-данные в текстовом блоке + structuredContent
 * для инструментов с outputSchema (SDK валидирует structuredContent против неё —
 * см. src/schemas/output.ts). Все вызовы ok() в кодовой базе передают объект.
 */
/** Успешный ответ: structuredContent и тот же JSON текстом — компактным, без отступов: модели его читают целиком,
 *  отступы — около пятой части токенов ответа (замер на проде 09.11.2026). */
export function ok(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data as Record<string, unknown>,
  };
}

/** Ошибка инструмента: помечаем isError, отдаём понятный текст вместо падения. */
export function fail(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

/**
 * Оборачивает тело инструмента: ловит ODataError/прочие и превращает
 * в аккуратный isError-результат. Сервер не должен падать из-за одного вызова.
 * Каждый вызов пишется в журнал вызовов (call-log.ts): самый внешний guard/обёртка — одна строка лога на вызов.
 */
export async function guard(toolName: string, fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  return withToolCall(toolName, undefined, () => guarded(toolName, fn));
}

/**
 * Самая внешняя обёртка вызова (registerTool в mcp/server.ts): открывает запись журнала с аргументами вызова,
 * вложенные guard() того же инструмента пишут в неё код ошибки.
 */
export function loggedCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
  fn: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  return withToolCall(toolName, args, fn);
}

async function guarded(toolName: string, fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  return withCallScope(async () => {
    try {
      const result = await fn();
      const data = result.structuredContent;
      if (
        toolName.startsWith("write.") &&
        data &&
        (!result.isError || data.unknown !== true) &&
        (data.outcome === "applied_with_conflict" ||
          data.outcome === "creation_conflict" ||
          data.outcome === "outcome_unknown" ||
          data.versionCheck === "unavailable" ||
          data.incomplete === true)
      )
        return reviewResult(
          result.isError && !data.problem && result.content[0]?.type === "text"
            ? { ...data, problem: result.content[0].text }
            : data,
        );
      const report = writeReport();
      if (!report || result.isError || !result.structuredContent) return result;
      const structuredContent = { ...result.structuredContent, ...report };
      const content = result.content.map((item) =>
        item.type === "text" && item.text === JSON.stringify(result.structuredContent)
          ? { ...item, text: JSON.stringify(structuredContent) }
          : item,
      );
      return { ...result, content, structuredContent };
    } catch (e) {
      if (e instanceof NotPublishedError && (await publishedAfterAll(toolName, e))) {
        // чтение — повторить по свежей карте; запись — не повторять сами (могла начаться), попросить повторить
        if (!toolName.startsWith("read.")) {
          return fail(
            "Состав OData этой базы 1С изменился после загрузки карты объектов — карта обновлена. Повторите операцию.",
          );
        }
        try {
          return await fn();
        } catch (again) {
          return failure(toolName, again);
        }
      }
      return failure(toolName, e);
    }
  });
}

/** Отказ «не опубликовано» по устаревшей карте: сверить состав баз вызова; объекты есть — карта перечитана, true. */
async function publishedAfterAll(toolName: string, e: NotPublishedError): Promise<boolean> {
  for (const conn of scopeConnections()) {
    try {
      if (await conn.recheckPublished(e.missing)) return true;
    } catch (err) {
      logger.warn({ tool: toolName, err: (err as Error).message }, "publication recheck failed");
    }
  }
  return false;
}

// Старые клиенты продолжают операцию при любом ref. Причину оставляем и в тексте MCP.
function reviewResult(data: Record<string, unknown>): CallToolResult {
  const { ref, ...rest } = data;
  if (data.incomplete && !data.outcome) rest.outcome = "incomplete";
  const reason = String(
    data.problem || data.note || "Операция выполнена не полностью. Сверьте изменения в 1С.",
  );
  const text =
    (data.outcome === "outcome_unknown" && !/неизвест/i.test(reason) ? "Исход записи неизвестен. " : "") +
    reason +
    (data.reason ? " " + String(data.reason) : "") +
    " Не продолжайте запись и не повторяйте её с новым operationId.";
  return {
    isError: true,
    content: [{ type: "text", text }],
    structuredContent: {
      ...rest,
      // Старые обработчики пачек сохраняют operationId только при unknown=true.
      unknown: true,
      ...(ref ? { targetRef: ref } : {}),
      done: false,
      verified: false,
      note: text,
    },
  };
}

/**
 * Ошибка в едином формате (этап 1): текст — как раньше (старые клиенты читают его), structuredContent.error —
 * {code, what, hint, useTool, param, allowedValues, retryable, traceId} (src/tools/problem.ts).
 */
export function failWith(text: string, error: ToolError): CallToolResult {
  // traceId — только в журнале вызовов: ответ одного и того же отказа должен быть одинаковым (шлюз ≡ прямой вызов).
  const warnings = callWarnings();
  return {
    content: [{ type: "text", text }],
    isError: true,
    structuredContent: { error, ...(warnings.length ? { warnings } : {}) },
  };
}

/**
 * Предупреждения вызова (автоисправление имени объекта, применённый синоним параметра…) — в ответ: в
 * structuredContent.warnings ([{code, param, from, to, detail}]) и строкой текста. Модель видит, что запрос
 * исполнен не буквально, и в следующий раз пишет правильно.
 */
export function withCallWarnings(result: CallToolResult): CallToolResult {
  const warnings = callWarnings();
  if (!warnings.length || !result) return result;
  const data = result.structuredContent;
  if (result.isError) {
    if (data && typeof data === "object" && data.warnings === undefined)
      return { ...result, structuredContent: { ...data, warnings } };
    return result;
  }
  const note =
    "Внимание: " +
    warnings.map((w) => w.detail ?? `${w.param ?? ""}: ${String(w.from)} → ${String(w.to)}`).join(" ");
  if (data && typeof data === "object" && data.warnings === undefined) {
    const structuredContent = { ...data, warnings };
    const json = JSON.stringify(data);
    let replaced = false;
    const content = result.content.map((item) => {
      if (item.type !== "text" || item.text !== json) return item;
      replaced = true;
      return { ...item, text: JSON.stringify(structuredContent) };
    });
    return {
      ...result,
      structuredContent,
      content: replaced ? content : [...content, { type: "text", text: note }],
    };
  }
  return { ...result, content: [...result.content, { type: "text", text: note }] };
}

/** Отказ со структурой Problem без исключения (код, подсказка, инструмент). */
export function failProblem(problem: Problem | ProblemError): CallToolResult {
  return failure("", problem instanceof ProblemError ? problem : new ProblemError(problem));
}

function failure(toolName: string, e: unknown): CallToolResult {
  const problem = problemOf(e);
  noteCallError({
    code: problem.code,
    kind: problem.kind,
    message: e instanceof Error ? e.message : String(e),
  });
  if (e instanceof WriteReview) {
    const [conn] = scopeConnections();
    return reviewResult({
      ...(conn ? { database: conn.cfg.name } : {}),
      ...writeReport(e.report),
      ...e.details,
      ...e.report,
      done: false,
      verified: false,
      note: e.message,
    });
  }
  if (e instanceof UncertainWrite)
    return reviewResult({ operationId: e.operationId, outcome: "outcome_unknown", problem: e.message });
  // Неверные аргументы (InputError/ProblemError), «не опубликовано», переполнение агрегата — текст как есть:
  // это чинится уточнением запроса. ODataError — «[kind] текст». В лог всё пишет журнал вызовов (call-log.ts).
  if (
    e instanceof NotPublishedError ||
    e instanceof InputError ||
    e instanceof AggregateOverflowError ||
    e instanceof ODataError
  )
    return failWith(
      e instanceof NotPublishedError || e instanceof ODataError ? problem.what : e.message,
      problem,
    );
  const msg = e instanceof Error ? e.message : String(e);
  // Сбой самого сервера: стек — отдельной строкой, исход вызова — в журнале вызовов.
  logger.error({ tool: toolName, traceId: currentTraceId(), stack: (e as Error)?.stack }, msg);
  return failWith(`Внутренняя ошибка инструмента ${toolName}: ${msg}`, problem);
}

/** Помечает усечённый по лимиту результат, чтобы модель это видела. */
export function withTruncationNote<T>(
  rows: T[],
  truncated: boolean,
  maxRows: number,
): { rows: T[]; count: number; truncated: boolean; note?: string } {
  return {
    rows,
    count: rows.length,
    truncated,
    ...(truncated ? { note: `Результат усечён до ${maxRows} строк. Уточните фильтр или период.` } : {}),
  };
}

/** Короткий список для сообщения: первые limit элементов и «и ещё N» — вместо простыни на 50 строк. */
export function shortList(items: readonly string[], limit = 10, sep = "; "): string {
  return items.length > limit
    ? `${items.slice(0, limit).join(sep)} и ещё ${items.length - limit}`
    : items.join(sep);
}
