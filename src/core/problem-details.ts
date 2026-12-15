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
};

export const PROBLEM_TYPE_BASE = "https://github.com/evilbruce666/1c-odata-mcp/blob/main/docs/REST.md#";

export function problemDetails(e: unknown, traceId?: string): ProblemDetails {
  const p = problemOf(e);
  const status = p.status && p.status >= 400 ? p.status : 500;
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
    // Повтор того же запроса имеет смысл только при 429/502/503/504 на чтении (план §5).
    retryable: p.retryable && [429, 502, 503, 504].includes(status),
    ...(traceId ? { traceId } : {}),
  };
}
