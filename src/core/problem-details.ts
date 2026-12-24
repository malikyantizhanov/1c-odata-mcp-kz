import { humanError } from "./human-errors.js";
import { ODataError } from "../odata/errors.js";
import { problemOf } from "../tools/problem.js";

/**
 * Ошибка → тело `application/problem+json` (RFC 9457, план §5) с расширениями: code, field, allowedValues,
 * suggestion, retryable, traceId и REST-детали (allow, useEndpoint, restSteps, alternative, missing, candidates).
 * Те же коды, что в MCP structuredContent.error (src/tools/problem.ts).
 */
export interface ProblemDetails {
  type: string;
  status: number;
  code: string;
  title: string;
  detail: string;
  userMessage: string;
  [extension: string]: unknown;
}

const TITLES: Readonly<Record<string, string>> = {
  malformed_request: "Некорректный запрос",
  unknown_filter: "Неизвестный фильтр",
  unknown_field: "Неизвестное поле",
  unknown_sort: "Неизвестная сортировка",
  invalid_value: "Недопустимое значение",
  conflicting_params: "Противоречивые параметры",
  resource_unknown: "Ресурс не найден",
  resource_planned: "Ресурс второй волны",
  object_not_found: "Объект не найден",
  method_not_allowed: "Метод не поддерживается",
  document_posted: "Документ проведён",
  deletion_marked: "Объект помечен на удаление",
  folder_not_empty: "Папка не пуста",
  version_mismatch: "Версия объекта изменилась",
  precondition_required: "Нужен If-Match",
  missing_fields: "Не хватает полей",
  read_only_field: "Поле только для чтения",
  calculated_by_1c: "Суммы рассчитывает 1С",
  organization_required: "Не указана организация",
  ambiguous_reference: "Неоднозначная ссылка",
  not_found: "Значение не найдено",
  ref_not_found: "Ссылка не найдена",
  not_published: "Объект не опубликован в OData",
  database_read_only: "База только для чтения",
  write_disabled: "Запись отключена",
  cursor_mismatch: "Курсор от другого запроса",
  external_action: "Действие выполняется вне коннектора",
  not_implemented: "Не реализовано в REST",
  onec_rejected: "1С отклонила запрос",
  onec_unavailable: "1С недоступна",
  onec_timeout: "1С не ответила вовремя",
  onec_bad_response: "Некорректный ответ 1С",
  too_many_requests: "Слишком много запросов",
  internal_error: "Внутренняя ошибка",
  unauthorized: "Нужна авторизация",
  forbidden_scope: "Недостаточно прав",
  confirm_disabled: "Подтверждение через REST выключено",
  action_unknown: "Действие не найдено",
  invalid_input: "Неверные параметры",
  aggregate_overflow: "Слишком много данных для точного итога",
  onec_error: "Ошибка 1С",
  onec_forbidden: "1С отказала в доступе",
  operation_not_found: "Операция не найдена",
  operation_conflict: "Операция в другом состоянии",
  operation_expired: "Срок предпросмотра истёк",
  idempotency_key_reused: "Idempotency-Key уже использован",
  write_not_allowed: "Запись не разрешена",
  unsupported_profile: "Конфигурация не поддерживается",
  offset_requires_consent: "Нужно явное решение о зачёте аванса",
  payload_too_large: "Слишком большое тело запроса",
  unsupported_media_type: "Тип файла не разрешён",
  outcome_unknown: "Исход записи неизвестен",
  not_written: "Записи в 1С нет",
  post_not_applied: "Проведение не применилось",
  document_not_supported: "Вид документа не поддерживается",
  precondition_failed: "Проверки до записи не пройдены",
};

/**
 * Все коды problem+json. У каждого — якорь `<a id="код">` в разделе «Коды ошибок» docs/REST.md: туда ведёт `type`
 * (тест test/docs-anchors.test.ts — новый код без описания не пройдёт).
 */
export const PROBLEM_CODES: readonly string[] = Object.keys(TITLES);

/** Основа поля `type` problem+json — документация этого репозитория (не апстрима). Единственное место. */
export const PROBLEM_TYPE_BASE =
  "https://github.com/malikyantizhanov/1c-odata-mcp-kz/blob/main/docs/REST.md#";

/**
 * Статус REST по коду, а не сырой статус ответа 1С (план §5): сбой 1С — 502, недоступна — 503, не ответила — 504,
 * лимит — 429. Детерминированный отказ 1С остаётся 422 onec_rejected.
 */
const REST_STATUS: Readonly<Record<string, number>> = {
  onec_error: 502,
  onec_bad_response: 502,
  onec_unavailable: 503,
  onec_timeout: 504,
  too_many_requests: 429,
};

export function problemDetails(e: unknown, traceId?: string): ProblemDetails {
  const p = problemOf(e);
  const status = REST_STATUS[p.code] ?? (p.status && p.status >= 400 ? p.status : 500);
  const retryable = (e as { retryable?: unknown } | undefined)?.retryable === true ? true : p.retryable;
  return {
    type: PROBLEM_TYPE_BASE + p.code,
    status,
    code: p.code,
    title: TITLES[p.code] ?? p.code,
    detail: p.hint ? `${p.what} ${p.hint}` : p.what,
    ...(p.param ? { field: p.param } : {}),
    ...(p.allowedValues ? { allowedValues: p.allowedValues } : {}),
    ...(p.suggestion !== undefined ? { suggestion: p.suggestion } : {}),
    ...(p.useTool ? { useTool: p.useTool } : {}),
    ...(p.details ?? {}),
    userMessage: humanError(e instanceof ODataError ? e.message : p.what, humanError(TITLES[p.code] ?? "")),
    ...(e instanceof ODataError
      ? { onec: { ...(e.status ? { status: e.status } : {}), message: e.message } }
      : {}),
    // Повтор того же запроса имеет смысл только при 429/502/503/504 на чтении (план §5).
    retryable: retryable && [429, 502, 503, 504].includes(status),
    ...(traceId ? { traceId } : {}),
  };
}
