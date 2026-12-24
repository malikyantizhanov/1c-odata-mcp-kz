/**
 * Классификация ошибок при работе с OData 1С.
 * Нормализуем разнородные сбои (сеть, HTTP, тело ошибки 1С) в один тип
 * с понятным русским сообщением и признаком «можно ли повторить».
 */

export type ODataErrorKind =
  | "auth" // 401/403 — неверные креды или нет прав в «Состав OData»
  | "not_found" // 404 — объект не опубликован или не существует
  | "bad_request" // 400 — кривой $filter/$select
  | "rate_limit" // 429
  | "server" // 5xx (кроме 502/503/504)
  | "unavailable" // 502/503/504 или HTML-страница «сервис (частично) недоступен» — временный сбой площадки
  | "timeout" // прервано по таймауту
  | "network" // DNS/соединение
  | "parse" // не удалось разобрать ответ
  | "unknown";

export class ODataError extends Error {
  readonly kind: ODataErrorKind;
  readonly status?: number;
  readonly odataCode?: string;
  readonly retryable: boolean;
  readonly notForwarded: boolean;
  readonly url?: string;
  /** Детерминированный отказ 1С (500 «Неверное значение…», XDTO, …): повтор того же запроса ничего не даст. */
  readonly deterministic: boolean;
  /** Код ошибки для единого формата (Problem.code), если он точнее вывода по kind/status. */
  readonly problemCode?: string;

  constructor(opts: {
    kind: ODataErrorKind;
    message: string;
    status?: number;
    odataCode?: string;
    retryable?: boolean;
    notForwarded?: boolean;
    url?: string;
    cause?: unknown;
    deterministic?: boolean;
    problemCode?: string;
  }) {
    super(opts.message, { cause: opts.cause });
    this.name = "ODataError";
    this.kind = opts.kind;
    this.status = opts.status;
    this.odataCode = opts.odataCode;
    this.notForwarded = opts.notForwarded === true;
    this.deterministic = opts.deterministic === true;
    this.retryable = this.deterministic ? false : (opts.retryable ?? RETRYABLE_DEFAULT[opts.kind]);
    this.url = opts.url;
    if (opts.problemCode) this.problemCode = opts.problemCode;
  }
}

/**
 * Тексты 1С, при которых 500 — не сбой, а отказ по существу запроса: повторять чтение бессмысленно (план §6).
 * Неверное значение/тип, XDTO, сравнение несовместимых полей, неизвестный реквизит, нарушение прав, синтаксис запроса.
 */
const DETERMINISTIC_500 =
  /неверн(?:ое|ый|ые)\s+(?:значени|тип|параметр)|xdto|нельзя\s+сравнивать|не\s+найден\s+реквизит|реквизит\s+не\s+найден|поле\s+объекта\s+не\s+обнаружено|нарушение\s+прав|недостаточно\s+прав|ошибка\s+преобразования|синтаксическ\w*\s+ошибк|неизвестн\w*\s+(?:поле|свойство|реквизит)|property\s+.*\s+not\s+found/iu;

export const isDeterministic1cText = (text: string | undefined): boolean =>
  !!text && DETERMINISTIC_500.test(text);

/** Запрос мог дойти до 1С, а в журнале пока нет подтверждённого результата. */
export class UncertainWrite extends ODataError {
  constructor(
    readonly operationId: string,
    message: string,
    cause?: unknown,
  ) {
    super({ kind: "unknown", message, cause });
  }
}

const UNBOUNDED_COMPARISON = /нельзя\s+сравнивать\s+поля\s+неограниченной\s+длины/iu;

export function isUnboundedComparison(error: unknown): error is ODataError {
  return error instanceof ODataError && UNBOUNDED_COMPARISON.test(error.message);
}

const UNIQUE_TEXT = /уникальн|duplicate key|unique constraint|уже существует/i;

/** Повод для сверки по ключу, не доказательство существования объекта. Код -1 бывает и у других ошибок. */
export function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof ODataError &&
    (error.status === 409 ||
      ((error.status === 400 || error.status === 500) &&
        (UNIQUE_TEXT.test(error.message) || (error.status === 500 && error.odataCode === "-1"))))
  );
}

const LOCK_CONFLICT =
  /конфликт\s+блокировок|время\s+ожидания\s+(?:предоставления\s+)?блокировки|взаимоблокировк|взаимн\p{L}*\s+блокировк|deadlock/iu;

/**
 * 1С сама ответила, что запись помешала соседней: транзакция откатана целиком, объект прежний. Такую запись можно
 * отправить ещё раз. Документ, открытый кем-то на экране («не удалось заблокировать»), сюда не входит: ждать бесполезно.
 */
export function isLockConflict(error: unknown): boolean {
  return (
    error instanceof ODataError &&
    (error.kind === "server" || error.kind === "bad_request") &&
    LOCK_CONFLICT.test(error.message)
  );
}

/** После отправки не получен достоверный ответ. Явный отказ шлюза и блокировка 412 сюда не входят. */
export function isLostWriteResponse(error: unknown): error is ODataError {
  return (
    error instanceof ODataError &&
    !error.notForwarded &&
    (["network", "timeout", "unavailable", "parse"].includes(error.kind) ||
      (error.kind === "unknown" && !error.status))
  );
}

const RETRYABLE_DEFAULT: Record<ODataErrorKind, boolean> = {
  auth: false,
  not_found: false,
  bad_request: false,
  rate_limit: true,
  server: true,
  unavailable: true,
  timeout: true,
  network: true,
  parse: false,
  unknown: false,
};

/** Строит ODataError из HTTP-статуса и (опционально) тела ответа. */
export function fromHttpStatus(status: number, url: string, body?: string): ODataError {
  const { detail, odataCode } = extract1cError(body);
  const base = (msg: string, kind: ODataErrorKind) =>
    new ODataError({
      kind,
      status,
      odataCode,
      url,
      ...(detail && UNBOUNDED_COMPARISON.test(detail) ? { retryable: false } : {}),
      message: detail ? `${msg}: ${detail}` : msg,
    });

  if (status === 401 || status === 403) {
    return base(
      "Ошибка авторизации (401/403). Проверьте логин/пароль и что объект включён в «Состав OData»",
      "auth",
    );
  }
  if (status === 404) {
    return base(
      "Объект не найден (404). Вероятно, не добавлен в «Настройка стандартного интерфейса OData → Состав»",
      "not_found",
    );
  }
  if (status === 412)
    return new ODataError({
      kind: "bad_request",
      status,
      odataCode,
      url,
      problemCode: "version_mismatch",
      message:
        "1С отклонила запись (412). Возможна блокировка объекта, перечитайте его" +
        (detail ? `: ${detail}` : ""),
    });
  if (status === 400) return base("Некорректный запрос к OData (400)", "bad_request");
  // Предел адреса у веб-серверов публикации разный: 414 — около 8 КБ, 420 «Not found» — уже с 4 КБ (long-address.ts).
  if (status === 414 || (status === 420 && url.length >= 3_000))
    return base(
      `Адрес запроса слишком длинный для веб-сервера базы (${status}): сократите набор полей или список значений`,
      "bad_request",
    );
  if ([429, 502, 503, 504].includes(status)) {
    const page = body && looksLikeHtml(body) ? htmlText(body, 300) : "";
    const notForwarded =
      status !== 504 &&
      /(?:^|[.!:]\s*)\s*(?:шлюз\s+)?запрос\s+не\s+(?:был\s+)?(?:передан|отправлен)\s+(?:в|до)\s+1с(?=[\s.,!;:]|$)|(?:^|[.!:]\s*)\s*request (?:was )?not (?:forwarded|sent) (?:to (?:1c|upstream))|(?:upstream connect error|connect\(\) failed).*connection refused/iu.test(
        detail || page || body || "",
      );
    if (notForwarded)
      return new ODataError({
        kind: status === 429 ? "rate_limit" : "unavailable",
        status,
        url,
        notForwarded,
        message: "Шлюз не передал запрос в 1С (HTTP " + status + "). Повторите предпросмотр.",
      });
    if (status === 429) return base("Слишком много запросов (429)", "rate_limit");
    return new ODataError({
      kind: "unavailable",
      status,
      url,
      message:
        `${hostOf(url)} временно недоступен: ${UNAVAILABLE_STATUS_TEXT[status]}. Это сбой площадки, а не ошибка в запросе или ` +
        "правах — повторите позже." +
        (detail ? ` Ответ: ${detail}` : page ? ` Текст страницы: «${page}»` : ""),
    });
  }
  if (status >= 500) {
    const err = base(`Ошибка сервера 1С (${status})`, "server");
    if (!isDeterministic1cText(detail)) return err;
    return new ODataError({
      kind: "server",
      status,
      odataCode,
      url,
      deterministic: true,
      message: err.message,
    });
  }
  return base(`Неожиданный ответ OData (${status})`, "unknown");
}

const UNAVAILABLE_STATUS_TEXT: Record<number, string> = {
  502: "502 Bad Gateway — веб-сервер публикации не получил ответа от 1С",
  503: "503 Service Unavailable — сервис перегружен или на технических работах",
  504: "504 Gateway Timeout — 1С не ответила веб-серверу публикации вовремя",
};

/** Хост из URL запроса (для текста ошибки), напр. «1cfresh.kz». */
export function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname : "Сервис 1С";
  } catch {
    return "Сервис 1С";
  }
}

/** Тело похоже на HTML-страницу (а не на JSON или XML OData). */
export function looksLikeHtml(body: string, contentType?: string | null): boolean {
  if (contentType && /text\/html/i.test(contentType)) return true;
  return (
    /^\s*(<!doctype html|<html[\s>])/i.test(body) || /<(body|head|title)[\s>]/i.test(body.slice(0, 2000))
  );
}

/**
 * Страница 1cfresh/веб-сервера «сервис временно (частично) недоступен», «технические работы», 502/503/504 —
 * временный сбой площадки (её обычно отдают с кодом 200). Отличаем от страниц «доступ запрещён» и исключений 1С.
 */
const UNAVAILABLE_PAGE_RE =
  /частично\s+недоступ|временно\s+недоступ|(сервис|сервер|приложение|база)\s+(сейчас\s+)?недоступ|технически[хе]\s+работ|регламентн[а-я]*\s+работ|перегружен|service\s+(is\s+)?(temporarily\s+)?unavailable|temporarily\s+unavailable|bad\s+gateway|gateway\s+time-?out|under\s+maintenance/i;

export function isUnavailablePage(body: string): boolean {
  return UNAVAILABLE_PAGE_RE.test(htmlText(body, 5000));
}

/** HTML-страница «сервис недоступен» с кодом 200 — как 503: для чтения повторяется. */
export function unavailablePageError(status: number, url: string, body: string): ODataError {
  return new ODataError({
    kind: "unavailable",
    status,
    url,
    message:
      `${hostOf(url)} временно недоступен: вместо ответа OData пришла страница «сервис недоступен» (HTTP ${status}). ` +
      `Это сбой площадки, а не нехватка прав или ошибка 1С — повторите позже. Текст страницы: «${htmlText(body, 300)}»`,
  });
}

/**
 * Запись, прерванная недоступностью площадки (502/503/504, страница «сервис недоступен», обрыв): запрос мог дойти
 * до 1С. Не повторяется — исход неизвестен, сначала сверка.
 */
export function writeOutcomeUnknown(err: ODataError): ODataError {
  if (err.notForwarded) return err;
  return new ODataError({
    kind: "unavailable",
    status: err.status,
    url: err.url,
    retryable: false,
    cause: err,
    message:
      `${hostOf(err.url)} временно недоступен; исход записи неизвестен — проверьте write.operation.status / документ ` +
      `перед повтором. Подробности: ${err.message}`,
  });
}

/** Пытается достать человекочитаемое сообщение из тела ошибки OData (JSON или XML). */
function extract1cError(body?: string): { detail?: string; odataCode?: string } {
  if (!body) return {};
  try {
    // OData v3 (1С) кладёт ошибку в ключ "odata.error", v2/v4 — в "error".
    const json = JSON.parse(body);
    const error = json?.["odata.error"] ?? json?.error;
    const m = error?.message;
    return {
      detail: typeof m === "string" ? m : m?.value,
      odataCode: error?.code == null ? undefined : String(error.code),
    };
  } catch {
    // не JSON — пробуем грубо выдрать <message> из XML
    const match = body.match(/<message[^>]*>([^<]+)<\/message>/i);
    if (match?.[1]) return { detail: match[1].trim(), odataCode: body.match(/<code>([^<]+)<\/code>/i)?.[1] };
    if (UNIQUE_TEXT.test(body) || UNBOUNDED_COMPARISON.test(body)) return { detail: htmlText(body, 500) };
  }
  return {};
}

/**
 * Текст HTML-страницы без разметки (1cfresh иногда отвечает HTML вместо OData — в ней бывает текст исключения 1С).
 * Скрипты и стили убираются, сущности раскодируются, пробелы схлопываются; результат обрезается до max символов.
 */
export function htmlText(body: string, max = 800): string {
  const text = body
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|h\d|li|tr|title)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&")
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, " | ")
    .replace(/^(\s|\|)+|(\s|\|)+$/g, "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
