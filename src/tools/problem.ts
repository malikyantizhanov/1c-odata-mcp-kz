import { InputError, ProblemError, type Problem } from "../errors.js";

export const POSTED_EDIT_TEXT =
  "Документ проведён — так его не меняют. Отмените проведение (write.document.post_document post=false), " +
  "внесите изменения и проведите снова.";
import { AggregateOverflowError } from "../odata/aggregate.js";
import { ODataError, UncertainWrite, type ODataErrorKind } from "../odata/errors.js";
import { NotPublishedError, publicationHelp } from "../odata/publication.js";
import { WriteReview } from "../odata/write-verification.js";

/**
 * Единый формат ошибки инструмента (этап 1 плана REST, §5): structuredContent.error у любого isError-ответа guard().
 * Текст ответа (content[0].text) не меняется — старые клиенты читают его как раньше; новые — поля code, hint, useTool,
 * param, allowedValues. Те же коды пишет журнал вызовов и (позже) REST в problem+json.
 */
export interface ToolError extends Problem {
  /** Класс: input — чинится аргументами; onec — ответ 1С; publication — состав OData; write — исход записи; internal. */
  kind: "input" | "onec" | "publication" | "limit" | "write" | "internal";
  /** Можно ли повторить тот же запрос позже без изменений. */
  retryable: boolean;
}

const ONEC: Record<ODataErrorKind, { code: string; status: number }> = {
  auth: { code: "onec_forbidden", status: 403 },
  not_found: { code: "object_not_found", status: 404 },
  bad_request: { code: "onec_rejected", status: 422 },
  rate_limit: { code: "too_many_requests", status: 429 },
  server: { code: "onec_error", status: 502 },
  unavailable: { code: "onec_unavailable", status: 503 },
  timeout: { code: "onec_timeout", status: 504 },
  network: { code: "onec_unavailable", status: 503 },
  parse: { code: "onec_bad_response", status: 502 },
  unknown: { code: "onec_error", status: 502 },
};

const STATUS_BY_CODE: Record<string, number> = {
  version_mismatch: 412,
  database_read_only: 403,
  onec_rejected: 422,
};

/**
 * Правка проведённого документа (100 ошибок на проде): 409 document_posted со шагами «распровести → изменить →
 * провести». Каждый шаг — отдельная операция со своим согласием; автоматически здесь ничего не перепроводится.
 */
export function documentPostedProblem(opts: {
  entitySet: string;
  ref: string;
  tool: string;
  what: string;
}): ProblemError {
  const target = { entitySet: opts.entitySet, ref: opts.ref };
  return new ProblemError({
    code: "document_posted",
    what: opts.what,
    param: "ref",
    useTool: "write.document.post_document",
    steps: [
      { tool: "write.document.post_document", args: { ...target, post: false }, note: "отменить проведение" },
      { tool: opts.tool, args: target, note: "внести изменения (новый предпросмотр и согласие)" },
      { tool: "write.document.post_document", args: { ...target, post: true }, note: "провести снова" },
    ],
    status: 409,
  });
}

/** Структурная ошибка по исключению. */
export function problemOf(e: unknown): ToolError {
  if (e instanceof ProblemError) return { ...e.problem, kind: "input", retryable: false };
  if (e instanceof NotPublishedError) {
    const guessed = e.missing.every((m) => m.similar?.length);
    const similar = [...new Set(e.missing.flatMap((m) => m.similar ?? []))];
    return guessed
      ? {
          code: "resource_unknown",
          what: publicationHelp(e.missing),
          param: "entitySet",
          allowedValues: similar,
          ...(similar.length === 1 ? { suggestion: similar[0] } : {}),
          useTool: "read.schema.list_entities",
          status: 404,
          kind: "publication",
          retryable: false,
        }
      : {
          code: "not_published",
          what: publicationHelp(e.missing),
          hint: "Объект нужно добавить в «Состав OData» этой базы (это делает администратор 1С).",
          status: 424,
          kind: "publication",
          retryable: false,
        };
  }
  if (e instanceof AggregateOverflowError)
    return { code: "aggregate_overflow", what: e.message, status: 422, kind: "limit", retryable: false };
  if (e instanceof InputError)
    return { code: "invalid_input", what: e.message, status: 422, kind: "input", retryable: false };
  if (e instanceof UncertainWrite || e instanceof WriteReview)
    return {
      code: "outcome_unknown",
      what: e.message,
      useTool: "write.operation.status",
      status: 200,
      kind: "write",
      retryable: false,
    };
  if (e instanceof ODataError) {
    const base = ONEC[e.kind];
    const code = e.problemCode ?? (e.deterministic ? "onec_rejected" : base.code);
    return {
      code,
      what: `[${e.kind}] ${e.message}`,
      status: STATUS_BY_CODE[code] ?? e.status ?? base.status,
      kind: "onec",
      retryable: e.retryable,
      ...(code === "version_mismatch"
        ? { hint: "Объект изменился или заблокирован: перечитайте его и получите новый предпросмотр." }
        : {}),
    };
  }
  return {
    code: "internal_error",
    what: e instanceof Error ? e.message : String(e),
    status: 500,
    kind: "internal",
    retryable: false,
  };
}
