/**
 * Ошибка данных, которые передал вызывающий: не найден склад, договор, счёт
 * плана счетов, банковский счёт организации; неоднозначный запрос.
 *
 * Отличается от сбоя сервера тем, что чинится на стороне вызывающего — уточнить
 * название, взять Ref_Key из справочника. Поэтому guard отдаёт её текст как есть,
 * без префикса «Внутренняя ошибка инструмента»: это не поломка сервера, а
 * подсказка модели, что именно поправить в аргументах.
 */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

/** Шаг подсказки: какой инструмент (и с какими аргументами) вызвать, чтобы продолжить. */
export interface ProblemStep {
  tool: string;
  args?: Record<string, unknown>;
  note?: string;
}

/**
 * Единый структурный формат ошибки (этап 1 плана REST, §5). В MCP он лежит в structuredContent.error, в REST
 * (этап 3+) станет телом application/problem+json. Текст для модели — what и hint.
 */
export interface Problem {
  /** Машинный код: unknown_filter, document_posted, resource_unknown, … */
  code: string;
  /** Что случилось — по-русски, для модели и человека. */
  what: string;
  /** Как исправить. */
  hint?: string;
  /** Каким инструментом продолжить. */
  useTool?: string;
  /** Параметр запроса, к которому относится ошибка. */
  param?: string;
  /** Допустимые значения параметра. */
  allowedValues?: readonly string[];
  /** Готовое исправление (напр. правильное имя объекта). */
  suggestion?: unknown;
  /** Последовательность шагов (правка проведённого: распровести → изменить → провести). */
  steps?: readonly ProblemStep[];
  /** HTTP-статус будущего REST-ответа (§5 плана). */
  status?: number;
  /**
   * Расширения REST (problem+json, этап 2+): `allow` и `useEndpoint` у 405, `restSteps` и `alternative` у
   * document_posted, `missing` у missing_fields, `candidates` у ambiguous_reference и т.п.
   */
  details?: Record<string, unknown>;
}

/** Ошибка входных данных со структурой Problem. Наследует InputError: прежние проверки instanceof работают. */
export class ProblemError extends InputError {
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(problem.hint ? `${problem.what} ${problem.hint}` : problem.what);
    this.name = "ProblemError";
    this.problem = { status: 422, ...problem };
  }
}
