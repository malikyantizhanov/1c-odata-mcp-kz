import { isBankVoucher } from "../config/mapping.js";
import { assertBankDocumentAmounts } from "./bank-document-amounts.js";
import { sameRef } from "./guid.js";
import { notePreviewRead } from "./preview-reads.js";
import { plannedRead } from "./planned.js";
import { noteWriteAttempt } from "./write-dispatch.js";
import { noteReconciliation } from "./call-scope.js";
import { noteRead, noteSent } from "./written.js";
import type { Behavior, ConnectionConfig } from "../config/env.js";
import { logger } from "../logger.js";
import {
  ODataError,
  UncertainWrite,
  fromHttpStatus,
  isLockConflict,
  htmlText,
  isLostWriteResponse,
  isUniqueViolation,
  isUnavailablePage,
  looksLikeHtml,
  unavailablePageError,
  writeOutcomeUnknown,
} from "./errors.js";
import { notWritableMessage, readOnlyMessage } from "../write-status.js";
import type { MetadataMap, ODataCollection, ODataEntity } from "../types/odata.js";
import { assertNotReadOnlyCall } from "./read-only-scope.js";
import { forgetReads, scopedRead, withSharedReads } from "./read-scope.js";
import {
  currentCreateGuard,
  checkingPreview,
  wrapExecution,
  checkedView,
  stagePreview,
  bindEditPreview,
  currentWriteOperationId,
  currentWriteRequestHash,
  fingerprintWriteInput,
} from "./write-operation-context.js";
import {
  WriteNotSent,
  pendingSteps,
  resultSummary,
  keyHash,
  receiptContractKey,
  canRetryUnsent,
  importDifference,
  WriteOperationJournal,
  type JournalEntry,
  type BatchPlan,
  type OperationCheck,
} from "./write-journal.js";
import { fetchByKeys } from "./pagination.js";
import { readEntityAt, readListAt, type AddressLimit } from "./long-address.js";
import { sntNumberConflict } from "./snt-series.js";
import {
  basisFingerprint,
  saleSource,
  supplierContract,
  importFingerprint,
  invoiceKey,
} from "../tools/import-state.js";
import { InputError } from "../errors.js";
import { uuidV1 } from "./uuid-v1.js";
import {
  commandDifferences,
  expectedFields,
  stepFields,
  missingDocumentTotal,
  missingFields,
  normalizeEntity,
  patchValues,
  verifyCreated,
  type CreationCheck,
  verifiedWrite,
  WriteReview,
  type WriteReport,
} from "./write-verification.js";
import { hedged } from "./hedge.js";
import { safeFetch } from "./safe-fetch.js";

/** HTTP-методы только для чтения; остальные (POST/PATCH) считаются записью и гейтуются. */
const READ_METHODS = new Set(["GET", "HEAD"]);

type ImportBasisState = ReturnType<typeof import("../tools/import-state.js").importBasisState>;

/** В списках 1С отдаёт строки табличной части в произвольном порядке, в карточке — по номеру. Всюду — по номеру. */
function inLineOrder<T>(answer: T): T {
  const page = (answer as { value?: unknown } | undefined)?.value;
  const at = (row: { LineNumber?: unknown } | null) => Number(row?.LineNumber ?? 0);
  for (const entity of Array.isArray(page) ? (page as unknown[]) : [answer])
    for (const rows of entity && typeof entity === "object" ? Object.values(entity) : [])
      if (Array.isArray(rows) && rows.length > 1 && rows[0]?.LineNumber !== undefined)
        if (rows.some((row, i) => i > 0 && at(row) < at(rows[i - 1]))) rows.sort((a, b) => at(a) - at(b));
  return answer;
}

class UnconfirmedCreate extends ODataError {
  constructor(
    private readonly set: string,
    private readonly key: string,
    cause: unknown,
  ) {
    super({
      kind: "unknown",
      message: "Исход создания неизвестен. Ссылка пока не подтверждена в 1С.",
      cause,
    });
  }

  review(operationId: string) {
    return new WriteReview(
      {
        entitySet: this.set,
        ref: this.key,
        outcome: "outcome_unknown",
        problem: this.message + " Проверьте write.operation.status с operationId " + operationId + ".",
      },
      { operationId },
    );
  }
}

export class ODataClient {
  private readonly authHeader: string;
  private readonly address: AddressLimit = { rejected: Infinity };
  private journal: WriteOperationJournal | undefined;

  constructor(
    private readonly conn: ConnectionConfig,
    private readonly behavior: Behavior,
    private readonly verifyImportSource?: (
      basis: ODataEntity,
      actual: ODataEntity,
    ) => Promise<ImportBasisState>,
    private readonly metadata?: () => Promise<MetadataMap>,
  ) {
    const token = Buffer.from(`${conn.username}:${conn.password}`).toString("base64");
    this.authHeader = `Basic ${token}`;
  }

  /** Запрос к 1С. В общем HTTP-режиме (safeNetwork) — с проверкой адреса и без перенаправлений (safe-fetch.ts). */
  private send(url: string, init: RequestInit): Promise<Response> {
    const go = (signal?: AbortSignal | null): Promise<Response> => {
      const request = signal ? { ...init, signal } : init;
      return this.behavior.safeNetwork ? safeFetch(url, request) : fetch(url, request);
    };
    if (!READ_METHODS.has(init.method ?? "GET")) {
      noteWriteAttempt();
      return go();
    }
    const { hedgeMs } = this.behavior;
    return hedgeMs
      ? hedged(go, hedgeMs, init.signal, () => logger.warn({ url, afterMs: hedgeMs }, "odata hedge"))
      : go();
  }

  /** Журнал операций записи создаётся при первом обращении: чтению и read-only он не нужен. */
  private get writeJournal(): WriteOperationJournal {
    this.journal ??= new WriteOperationJournal(
      this.behavior.writeJournalDir,
      this.conn.name,
      this.conn.baseUrl,
    );
    return this.journal;
  }

  /**
   * Гард записи: запись запрещена, если
   *  1) вручную включён READ_ONLY=true (по умолчанию выключен), или
   *  2) у базы нет writable=true (ODATA_DB_<ИМЯ>_WRITABLE / "writable" в файле баз).
   */
  private assertWritable(method: string): void {
    if (READ_METHODS.has(method)) return;
    assertNotReadOnlyCall(method);
    if (checkingPreview()) throw new InputError("При сверке предпросмотра запись запрещена.");
    // Тексты — в write-status.ts: кто и как включает запись (READ_ONLY, файл баз, env, командный режим).
    if (this.behavior.readOnly) {
      throw new ODataError({
        kind: "bad_request",
        problemCode: "database_read_only",
        message: `Операция ${method}: ${readOnlyMessage()}`,
      });
    }
    if (!this.conn.writable) {
      throw new ODataError({
        kind: "bad_request",
        problemCode: "database_read_only",
        message: notWritableMessage(this.conn),
      });
    }
  }

  /** Таймаут записи: не меньше таймаута чтения (см. Behavior.writeTimeoutMs). */
  private writeTimeoutMs(): number {
    return Math.max(this.behavior.writeTimeoutMs ?? this.behavior.timeoutMs, this.behavior.timeoutMs);
  }

  /** Абсолютный URL: базовый URL + относительный путь (path уже с query). */
  private url(path: string): string {
    return new URL(path, this.conn.baseUrl).toString();
  }

  /**
   * Низкоуровневый запрос с таймаутом и retry.
   * Возвращает распарсенный JSON указанного типа.
   */
  async request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    ifMatch?: string,
    opts: { missingOk?: boolean; attempts?: number; timeoutMs?: number } = {},
  ): Promise<T> {
    const exchange = () => this.exchange<T>(path, method, body, ifMatch, opts);
    return READ_METHODS.has(method) ? exchange() : this.pastLocks(path, exchange);
  }

  /** Записи, идущие вместе, 1С иногда разводит откатом одной из них: её отправляем снова, но не больше двух раз. */
  private async pastLocks<T>(path: string, write: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await write();
      } catch (e) {
        if (attempt > LOCK_RETRIES || !isLockConflict(e)) throw e;
        logger.warn({ path, attempt }, "odata lock conflict, retrying");
        await backoff(attempt);
      }
    }
  }

  private async exchange<T>(
    path: string,
    method: string,
    body: unknown,
    ifMatch: string | undefined,
    opts: { missingOk?: boolean; attempts?: number; timeoutMs?: number },
  ): Promise<T> {
    this.assertWritable(method);
    const url = this.url(path);
    // Запись (POST/PATCH/PUT, в том числе действия Post/Unpost без тела) повторять небезопасно — без retry:
    // запрос мог дойти до 1С. Повторяется только чтение.
    const isWrite = !READ_METHODS.has(method);
    const maxAttempts = isWrite ? 1 : (opts.attempts ?? this.behavior.retries + 1);
    const timeoutMs = isWrite
      ? this.writeTimeoutMs()
      : Math.min(opts.timeoutMs ?? this.behavior.timeoutMs, this.behavior.timeoutMs);
    const sent = isWrite ? noteSent(path, method, body) : undefined;

    let lastErr: ODataError | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const started = performance.now();
      try {
        logger.debug({ url, method, attempt }, "odata request");
        const res = await this.send(url, {
          method,
          headers: {
            Authorization: this.authHeader,
            ...(ifMatch ? { "If-Match": ifMatch } : {}),
            Accept: "application/json",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: controller.signal,
        });

        const ms = Math.round(performance.now() - started);
        if (!res.ok) {
          const text = await res.text().catch(() => undefined);
          const err = fromHttpStatus(res.status, url, text);
          // Ожидаемое «нет записи» (регистр сведений по ключу) — не ошибка: в лог на уровне debug.
          if (opts.missingOk && res.status === 404)
            logger.debug({ url, status: res.status, ms }, "odata not found (expected)");
          else logger.warn({ url, status: res.status, ms, kind: err.kind }, "odata error");
          if (isWrite && err.kind === "unavailable") throw writeOutcomeUnknown(err);
          if (err.retryable && attempt < maxAttempts) {
            lastErr = err;
            await backoff(attempt, res.headers?.get?.("Retry-After"));
            continue;
          }
          throw err;
        }

        logger.debug({ url, status: res.status, ms }, "odata ok");
        // Действия (Post/Unpost) могут вернуть пустое тело — это не ошибка.
        const text = await res.text();
        if (/^\s*</.test(text) || looksLikeHtml(text, res.headers?.get?.("Content-Type"))) {
          // 1cfresh отвечает HTML-страницей (часто с кодом 200) и при временной недоступности сервиса,
          // и на ошибки прав/исключения 1С. Первое — временный сбой: чтение повторяем, запись — нет.
          if (isUnavailablePage(text)) {
            const err = unavailablePageError(res.status, url, text);
            logger.warn({ url, status: res.status, ms, kind: err.kind }, "odata unavailable page");
            if (isWrite) throw writeOutcomeUnknown(err);
            if (attempt < maxAttempts) {
              lastErr = err;
              await backoff(attempt, res.headers?.get?.("Retry-After"));
              continue;
            }
            throw err;
          }
          const page = htmlText(text);
          throw new ODataError({
            kind: "parse",
            status: res.status,
            url,
            message:
              `Сервис вернул HTML-страницу вместо ответа OData (HTTP ${res.status}). Признаков временной недоступности ` +
              "в ней нет: обычно это нет прав пользователя OData на объект (роль/«Доступ запрещен») или исключение 1С." +
              (isWrite
                ? " Для записи исход неизвестен — проверьте write.operation.status / документ перед повтором."
                : "") +
              (page ? ` Текст страницы: «${page}»` : ""),
          });
        }
        const value = text ? inLineOrder(JSON.parse(text)) : undefined;
        sent?.(true);
        const tag = res.headers?.get?.("ETag");
        if (tag && (ifMatch || (method === "GET" && value?.Ref_Key))) {
          const entity = value ?? {};
          if (typeof entity === "object" && !Array.isArray(entity)) {
            // Версия ответа (в том числе после PATCH с пустым телом) не является реквизитом для копирования.
            Object.defineProperty(entity, "odata.etag", { value: tag, configurable: true });
            return entity as T;
          }
        }
        return value as T;
      } catch (e) {
        const err = normalize(e, url);
        if (err.retryable && attempt < maxAttempts) {
          lastErr = err;
          logger.warn({ url, kind: err.kind, attempt }, "retrying");
          await backoff(attempt);
          continue;
        }
        sent?.(isLostWriteResponse(err) ? undefined : false);
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr ?? new ODataError({ kind: "unknown", message: "Запрос не выполнен", url });
  }

  private readonly readList = (path: string) => this.request<ODataCollection<ODataEntity>>(path);

  /** Запрос коллекции (массив в поле value). */
  async getCollection<T extends ODataEntity = ODataEntity>(
    path: string,
    limits: { attempts?: number; timeoutMs?: number } = {},
  ): Promise<ODataCollection<T>> {
    const page = await plannedRead(
      path,
      () =>
        scopedRead(
          this,
          path,
          () =>
            readListAt<T>(path, this.address, (at) =>
              this.request<ODataCollection<T>>(at, "GET", undefined, undefined, limits),
            ),
          this.readList,
        ),
      (rest) => this.getCollection(rest, limits),
    );
    notePreviewRead(this, path, page.value ?? []);
    return page;
  }

  /** Запрос одной сущности по полному пути с ключом. */
  async getEntity<T extends ODataEntity = ODataEntity>(path: string): Promise<T> {
    const row = await plannedRead(
      path,
      () =>
        scopedRead(
          this,
          path,
          () => readEntityAt<T>(path, this.address, (at) => this.request<T>(at)),
          this.readList,
        ),
      this.readList,
    );
    notePreviewRead(this, path, [row]);
    noteRead(path, row);
    return row;
  }

  /**
   * Сущность по ключу, которой может не быть (запись регистра сведений: пустой регистр — норма, а не ошибка).
   * 404 — undefined без предупреждения в логе; прочие ошибки — как у getEntity.
   */
  async findEntity<T extends ODataEntity = ODataEntity>(path: string): Promise<T | undefined> {
    try {
      const row = await plannedRead(
        path,
        () =>
          scopedRead(
            this,
            path,
            () => this.request<T>(path, "GET", undefined, undefined, { missingOk: true }),
            this.readList,
          ),
        this.readList,
      );
      notePreviewRead(this, path, [row]);
      return row;
    } catch (e) {
      if (e instanceof ODataError && e.kind === "not_found") return undefined;
      throw e;
    }
  }

  /** Запись: прочитанное до неё в этом вызове больше не используется. */
  async write<T>(path: string, method: string, body?: object, ifMatch?: string): Promise<T> {
    try {
      return await this.request<T>(path, method, body, ifMatch);
    } finally {
      forgetReads(this, path);
    }
  }

  /** Создаёт объект (POST). Возвращает созданную сущность с Ref_Key. */
  async create<T extends ODataEntity = ODataEntity>(
    entitySet: string,
    payload: ODataEntity,
    findExisting?: () => Promise<ODataEntity | undefined>,
    comparisonFields: (command: ODataEntity) => ODataEntity = (command) => command,
    onVerified?: (check: CreationCheck) => void,
  ): Promise<T> {
    // Гард — до резервирования в журнале: в режиме только-чтение операция не должна оставлять следов.
    this.assertWritable("POST");
    const send = async (refKey: string, command: ODataEntity, entry?: JournalEntry): Promise<ODataEntity> => {
      try {
        const amounts = () => assertBankDocumentAmounts(entitySet, command, (path) => this.getEntity(path));
        await withSharedReads(this, amounts).catch(amounts);
      } catch (cause) {
        if (!entry) throw cause;
        throw new WriteNotSent("Расшифровка платежа не прошла проверку до отправки", { cause });
      }
      const guard = currentCreateGuard();
      if (guard) {
        try {
          const found = await guard();
          if (found) return found as T;
        } catch (cause) {
          throw new ODataError({
            kind: "bad_request",
            notForwarded: true,
            message: cause instanceof Error ? cause.message : "Проверка перед записью не выполнена.",
            cause,
          });
        }
      }
      try {
        // Назначенная ссылка важнее служебных полей скопированной карточки.
        const created = await this.write<T>(`${entitySet}?$format=json`, "POST", {
          ...command,
          Ref_Key: refKey,
        });
        if (!created?.Ref_Key)
          throw new ODataError({
            kind: "unknown",
            message: "1С ответила на создание без ссылки. Результат записи нужно сверить.",
          });
        // Импорт ниже сверяет документ целиком с учётом источника. Для обычного POST
        // проверяем возвращённые поля, перед зависимой записью обязательно читаем недостающие.
        if (entry && !entry.importKey) {
          const expected = comparisonFields(command);
          const metadata = await this.metadata?.().catch(() => undefined);
          const short =
            missingFields(expected, created) || missingDocumentTotal(entitySet, expected, created, metadata);
          const post = verifyCreated(entitySet, refKey, short ? {} : expected, created, metadata);
          // Для квитанции create_document читаем всю карточку здесь, до успеха в журнале.
          // У ордера с датой выписки обработчик 1С может сбросить время после ответа-эха.
          // Это относится и к копии, у которой нет отдельной квитанции create_document.
          const verifyStatement = isBankVoucher(entitySet) && Object.hasOwn(expected, "ДатаВыписки");
          if (short || onVerified || verifyStatement) {
            const actual = await this.readAssigned(entitySet, refKey).catch(() =>
              short || verifyStatement ? undefined : created,
            );
            if (!actual) throw new UnconfirmedCreate(entitySet, refKey, undefined);
            const check =
              actual === created ? post : verifyCreated(entitySet, refKey, expected, actual, metadata);
            onVerified?.(check);
            return actual as T;
          }
        }
        return created;
      } catch (error) {
        const lost = isLostWriteResponse(error);
        if (!isUniqueViolation(error) && !lost) throw error;
        const saved = await this.readAssigned(entitySet, refKey).catch((cause) => {
          if (currentWriteOperationId()) throw new UnconfirmedCreate(entitySet, refKey, cause);
          throw error;
        });
        if (!saved) {
          if (currentWriteOperationId() && (lost || (error instanceof ODataError && error.status === 500)))
            throw new UnconfirmedCreate(entitySet, refKey, error);
          throw error;
        }
        const check = verifyCreated(
          entitySet,
          refKey,
          comparisonFields(command),
          saved,
          await this.metadata?.().catch(() => undefined),
        );
        onVerified?.(check);
        noteReconciliation();
        return { ...saved, _create_reconciled: true };
      }
    };
    const operationId = currentWriteOperationId();
    if (operationId) {
      const requestHash = currentWriteRequestHash();
      if (!requestHash) throw new Error("Для подтверждённой записи отсутствует отпечаток предпросмотра.");
      const previous = await this.writeJournal.lookup(operationId);
      if (!previous)
        throw new UncertainWrite(
          operationId,
          "Не найден исходный dry-run в журнале. Восстановите журнал и сверьте запись в 1С.",
        );
      const retryRefKey =
        previous?.state === "outcome_unknown" &&
        !previous.importKey &&
        !previous.importClaim &&
        !previous.check &&
        !previous.review &&
        previous.requestHash === requestHash &&
        previous.entitySet === entitySet
          ? previous.refKey
          : undefined;
      return this.writeJournal
        .execute<ODataEntity>(
          operationId,
          entitySet,
          payload,
          requestHash,
          async (entry, command) => {
            const refKey = entry.refKey;
            if (!refKey)
              throw new WriteNotSent("Нет ключа создания", {
                cause: new InputError("В журнале нет ссылки для создания. Нужен новый предпросмотр."),
              });
            let found: ODataEntity | undefined;
            if (retryRefKey) {
              const actual = await this.readAssigned(entitySet, refKey);
              if (actual) {
                const check = verifyCreated(
                  entitySet,
                  refKey,
                  comparisonFields(command),
                  actual,
                  await this.metadata?.().catch(() => undefined),
                );
                onVerified?.(check);
                noteReconciliation();
                return { ...actual, _create_reconciled: true, _operation_replayed: true };
              }
            }
            if (entry.importKey) {
              try {
                found = await findExisting?.();
                if (!found && entitySet === "Document_СНТ") {
                  const conflict = await sntNumberConflict(this, payload);
                  if (conflict) throw new InputError(conflict);
                }
              } catch (cause) {
                throw new WriteNotSent("Предзаписная сверка не пройдена", { cause });
              }
            }
            const created = found ?? (await send(refKey, command, entry));
            if (!entry.importKey) return created;
            const reconciled = created._create_reconciled === true;
            const existing = !!found || reconciled;
            const savedRef = created.Ref_Key ?? refKey;
            const actual = reconciled ? created : await this.readAssigned(entitySet, savedRef);
            if (!actual)
              throw new ODataError({ kind: "unknown", message: "1С не подтвердила запись по ссылке." });
            let problem: string | undefined;
            try {
              ({ problem } = await this.compareImport(entry, actual));
            } catch (cause) {
              problem =
                cause instanceof InputError
                  ? cause.message
                  : "Не удалось подтвердить реквизиты записи в 1С. " + (cause as Error).message;
            }
            if (
              problem &&
              !existing &&
              entitySet === "Document_СНТ" &&
              !/^(?:Номер СНТ |В 1С записана СНТ №|Не удалось подтвердить)/.test(problem)
            )
              problem =
                "Расхождение после записи СНТ № " + (actual.НомерСНТ || actual.Number) + ". " + problem;
            return {
              ...actual,
              _import_fact: true,
              ...(reconciled ? { _create_reconciled: true } : {}),
              ...(existing ? { _import_existing: true } : {}),
              ...(problem ? { _import_problem: problem } : {}),
            };
          },
          undefined,
          retryRefKey,
        )
        .catch((error) => {
          // Состояние журнала допускает сверку и повтор только с прежним ключом.
          if (error instanceof ODataError && error.cause instanceof UnconfirmedCreate)
            throw error.cause.review(operationId);
          throw error;
        }) as Promise<T>;
    }
    // Прямой вызов клиента вне MCP. Между вызовами ключ может сохранить только вызывающая сторона.
    return send(payload.Ref_Key || uuidV1(), payload) as Promise<T>;
  }

  /** Повторная сверка после обрыва или перезапуска. Ошибка чтения не означает отказ в записи. */
  async checkAssigned(entry: JournalEntry, actual: ODataEntity) {
    if (!entry.refKey) return;
    try {
      const command = await this.writeJournal.command(entry);
      if (!command) {
        // У старого случайного ключа ровно один владелец. Детерминированный ключ
        // мог быть подготовлен в другом журнале с другими реквизитами.
        if (entry.refKey !== this.writeJournal.creationRef(entry.operationId, entry.entitySet)) return;
        throw new WriteReview({
          outcome: "outcome_unknown",
          entitySet: entry.entitySet,
          ref: entry.refKey,
          problem: "В старом журнале нет снимка для проверки найденного объекта. Сверьте его реквизиты в 1С.",
        });
      }
      verifyCreated(
        entry.entitySet,
        entry.refKey,
        command,
        actual,
        await this.metadata?.().catch(() => undefined),
      );
    } catch (error) {
      if (error instanceof InputError) throw new UncertainWrite(entry.operationId, error.message, error);
      if (!(error instanceof WriteReview)) throw error;
      await this.recordReview(entry.operationId, error.report);
      throw new WriteReview(error.report, { operationId: entry.operationId, status: error.report.outcome });
    }
  }

  /** У 1С могут меняться порядок JSON, порядок строк и представление Decimal.
   * Если эквивалентны ВСЕ поля, строим карточку из исходной команды, включая исходный порядок.
   * Версия, ссылки и отпечаток запроса независимо проверяются журналом. */
  async previewCommand(set: string, fresh: ODataEntity): Promise<ODataEntity> {
    const id = currentWriteOperationId();
    if (!id || this.behavior.readOnly || !this.conn.writable) return fresh;
    const entry = await this.operationEntry(id);
    if (!entry || entry.version !== 2 || entry.entitySet !== set) return fresh;
    const saved = await this.preparedCommand(entry);
    const meta = await this.metadata?.().catch(() => undefined);
    const hash = (row: ODataEntity) =>
      fingerprintWriteInput(set, { row: normalizeEntity(set, row, meta, { datesFrom: saved }) });
    return hash(saved) === hash(fresh) ? saved : fresh;
  }

  async copyCommand(source: string): Promise<ODataEntity> {
    const id = currentWriteOperationId();
    const entry = id && (await this.operationEntry(id));
    if (
      !entry ||
      !entry.command ||
      entry.copySource !== source ||
      entry.requestHash !== currentWriteRequestHash()
    )
      throw new InputError(
        "Источник копии или параметры изменились после согласования. Выполните новый предпросмотр.",
      );
    return (await this.writeJournal.command(entry))!;
  }

  async checkPrepared(id: string, entitySet: string, payload: ODataEntity, requestHash: string) {
    const entry = await this.operationEntry(id);
    if (!entry) throw new InputError("Шаг отсутствует в исходном плане. Выполните новый предпросмотр.");
    this.writeJournal.assertMatches(entry, entitySet, payload, requestHash);
    return this.preparedCommand(entry);
  }

  async preparedCommand(entry: JournalEntry) {
    const command = await this.writeJournal.command(entry);
    if (!command) throw new InputError("Не найден снимок команды. Получите новый предпросмотр.");
    return command;
  }

  async readAssigned(entitySet: string, refKey: string): Promise<ODataEntity | undefined> {
    try {
      const row = await this.getEntity(entitySet + "(guid'" + refKey + "')?$format=json");
      if (!sameRef(row?.Ref_Key, refKey)) throw new Error("Ответ не содержит запрошенную ссылку.");
      return row;
    } catch (cause) {
      if (cause instanceof ODataError && cause.kind === "not_found") return undefined;
      throw new ODataError({ kind: "unknown", message: "Не удалось сверить запись по ссылке.", cause });
    }
  }

  /** При повторе в другом экземпляре свою ссылку сверит обычный путь создания. */
  async currentCreationRef(entitySet: string) {
    const id = currentWriteOperationId();
    if (!id) return;
    if (id[14] === "8") return this.writeJournal.creationRef(id, entitySet);
    const entry = await this.writeJournal.lookup(id);
    if (!entry)
      throw new UncertainWrite(
        id,
        "Для старого operationId нужен исходный журнал. Сверьте ранее назначенную ссылку.",
      );
    return entry.refKey;
  }

  /**
   * Предпросмотр операции записи: отпечаток в журнал. Для создания (withRefKey) назначается и
   * Ref_Key будущего объекта — подтверждение отправит именно его.
   */
  async prepareCreate(
    entitySet: string,
    payload: Record<string, unknown>,
    {
      withRefKey = true,
      refKey,
      edvsCatalog,
      steps,
      fields,
      copySource,
    }: {
      steps?: string[];
      fields?: ODataEntity;
      copySource?: string;
      withRefKey?: boolean;
      refKey?: string;
      edvsCatalog?: JournalEntry["edvsCatalog"];
    } = {},
  ): Promise<void> {
    assertNotReadOnlyCall("prepareCreate");
    // Предпросмотр при выключенной записи ничего не пишет на диск (READ_ONLY=true или база без writable).
    if (this.behavior.readOnly || !this.conn.writable) return;
    await assertBankDocumentAmounts(entitySet, fields ?? payload, (path) => this.getEntity(path));
    const id = currentWriteOperationId();
    const requestHash = currentWriteRequestHash();
    if (!id || !requestHash)
      throw new Error("Для предпросмотра записи отсутствуют operationId и отпечаток запроса.");
    const prepare = async (viewHash?: string) => {
      if (!withRefKey) bindEditPreview(this.conn.baseUrl, entitySet, { payload, viewHash });
      const operationId = currentWriteOperationId()!;
      await this.writeJournal.prepare(
        operationId,
        entitySet,
        payload,
        requestHash,
        withRefKey ? (refKey ?? this.writeJournal.creationRef(operationId, entitySet)) : undefined,
        edvsCatalog,
        [],
        steps?.map((name) => ({ name, state: "prepared" })),
        { command: fields ?? payload, copySource, derivedRef: withRefKey && !refKey },
        viewHash,
      );
      if (!withRefKey && viewHash && !checkingPreview() && this.behavior.legacyEditConfirm !== false)
        await this.writeJournal.rememberEdit(requestHash, operationId);
    };
    if (!stagePreview(id, prepare)) await prepare();
  }

  legacyEditId(requestHash: string, prepare: () => Promise<string>) {
    assertNotReadOnlyCall("legacyEditId");
    this.assertWritable("PATCH");
    return this.writeJournal.legacyEditId(requestHash, prepare);
  }

  /** План с дочерними operationId. Статус вычисляется по их журналам без повторной отправки. */
  async prepareGroup(
    operationId: string,
    requestHash: string,
    entitySet: string,
    steps: { name: string; operationId: string }[],
    batch?: BatchPlan,
  ) {
    assertNotReadOnlyCall("prepareGroup");
    if (this.behavior.readOnly || !this.conn.writable) return;
    const prepare = async (viewHash?: string) => {
      await this.writeJournal.prepare(
        operationId,
        entitySet,
        { steps, ...(batch ? { batch } : {}) },
        requestHash,
        undefined,
        undefined,
        [],
        steps.map((step) => ({ ...step, state: "prepared" })),
        undefined,
        viewHash,
      );
      if (batch && !checkingPreview())
        await this.writeJournal.rememberBatch(batch.hash, operationId, steps.at(-1)!.operationId);
    };
    if (!stagePreview(operationId, prepare)) await prepare();
  }

  async batchMember(hash: string, set: string, ref: string, since: string, current: ODataEntity) {
    const command = await this.writeJournal.batchCommand(hash, set, ref, since);
    if (!command) return false;
    // Добавленную в 1С значимую ссылку нельзя пропустить при сравнении
    // только переданных полей. Пустые реквизиты 1С может вернуть и без них в POST.
    for (const name of ["ДокументОснование", "ДоговорКонтрагента", "Договор", "Контрагент"]) {
      for (const key of [name, name + "_Key"]) {
        const value = current[key];
        if (!(key in command) && value && !sameRef(value, "00000000-0000-0000-0000-000000000000"))
          return false;
      }
    }
    // Пустая при создании таблица могла не входить в POST. Добавленные строки тоже существенны.
    for (const section of ["Товары", "Услуги"])
      if (!(section in command) && Array.isArray(current[section]) && current[section].length) return false;
    const metadata = await this.metadata?.().catch(() => undefined);
    return commandDifferences(set, command, current, metadata).length === 0;
  }

  edvsCatalogFor(ref: string) {
    return this.writeJournal.edvsCatalogFor(ref);
  }

  pendingSntNumbers(org: string, year: string, identity: string[], source: string[]) {
    return this.writeJournal.pendingNumbers(org, year, identity, source);
  }

  async checkRelatedImport(identities: string[][]) {
    const pending = await this.writeJournal.pendingForIdentities(identities);
    if (!pending) return;
    const actual = await this.findImportEntry(pending);
    throw new InputError(
      actual
        ? String(
            actual._import_problem ||
              "По исходному поступлению найдена СНТ № " +
                (actual.НомерСНТ || actual.Number) +
                ". Сверьте основание.",
          )
        : "По исходному поступлению запрос на запись СНТ уже отправлен. Проверьте результат операции " +
            pending.operationId +
            " через write.operation.status.",
    );
  }

  pendingImportBases(org: string) {
    return this.writeJournal.pendingImportBases(org);
  }

  async withImportClaim<T>(
    identity: string[],
    confirm: boolean,
    work: () => Promise<T>,
    source = identity,
    retired: string[] = [],
    payload?: ODataEntity,
    agreedBasis?: string,
  ): Promise<T> {
    assertNotReadOnlyCall("withImportClaim");
    const id = currentWriteOperationId();
    const hash = currentWriteRequestHash();
    if (confirm && (!id || !hash))
      throw new Error("Для записи импорта требуется подтверждённый предпросмотр.");
    const result = await this.writeJournal.withImportClaim(
      identity,
      confirm ? { id: id!, hash: hash! } : undefined,
      (entry) => this.findImportEntry(entry),
      work,
      source,
      hash,
      retired,
      payload,
      agreedBasis,
    );
    if (!confirm)
      wrapExecution((execute) =>
        this.withImportClaim(identity, true, execute, source, retired, payload, agreedBasis),
      );
    return result;
  }

  private async compareImport(
    entry: JournalEntry,
    actual: ODataEntity,
    knownBasis?: ODataEntity,
    importSource?: ImportBasisState,
    previousFields?: ODataEntity,
  ) {
    if (entry.entitySet === "Document_СНТ" && !actual.DeletionMark) {
      const collision = await sntNumberConflict(this, actual);
      if (collision) return { problem: collision, numberOnly: false };
      if (entry.basisFingerprint || (entry.sourceHash && actual.ВидОперации === "Ввоз")) {
        const isImport = actual.ВидОперации === "Ввоз";
        const set = isImport ? "Document_ПоступлениеТоваровУслуг" : "Document_РеализацияТоваровУслуг";
        const basis =
          knownBasis ??
          (await this.getEntity(set + "(guid'" + actual.ДокументОснование + "')?$format=json").catch(
            (error) => {
              if (error instanceof ODataError && error.kind === "not_found") return undefined;
              throw error;
            },
          ));
        const source = basis && invoiceKey(basis);
        if (
          !basis ||
          !sameRef(basis.Ref_Key, actual.ДокументОснование) ||
          basis.DeletionMark ||
          (isImport && !basis.Posted) ||
          (isImport && source && keyHash(source) !== entry.sourceHash)
        )
          return {
            problem: "Основание найденной СНТ или исходная ТОРГ-12 изменились. Сверьте документы в 1С.",
            numberOnly: false,
          };
        if (isImport) {
          try {
            if (!importSource && !this.verifyImportSource)
              throw new InputError("Не удалось проверить реквизиты импортной СНТ в базе.");
            const fingerprint = importSource ?? (await this.verifyImportSource!(basis, actual));
            if (
              entry.basisFingerprint &&
              entry.basisFingerprint !== fingerprint.current &&
              !(
                source &&
                keyHash(source) === entry.sourceHash &&
                entry.basisFingerprint === fingerprint.beforeLink
              ) &&
              entry.basisFingerprint !== basisFingerprint(basis)
            )
              throw new InputError(
                "Основание СНТ или код ТН ВЭД изменились после согласования. Сверьте поступление и товары.",
              );
          } catch (cause) {
            return { problem: (cause as Error).message, numberOnly: false };
          }
        } else if (entry.basisFingerprint) {
          try {
            const goods = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"].flatMap((k) =>
              ((actual[k] as ODataEntity[]) ?? []).map((r) => r.Товар),
            );
            const current = await saleSource(this, basis, goods, actual.ДоговорПоставки_Key);
            if (current.fingerprint !== entry.basisFingerprint)
              throw new InputError(
                "Реализация, ТН ВЭД товара или договор изменились после согласования. Сверьте основание СНТ.",
              );
          } catch (cause) {
            if (!(cause instanceof InputError)) throw cause;
            return { problem: cause.message, numberOnly: false };
          }
        }
      }
    }
    if (entry.importKey && entry.entitySet === "Document_ПоступлениеТоваровУслуг" && !actual.DeletionMark) {
      if (entry.basisFingerprint) {
        const ref = actual.ДоговорКонтрагента_Key;
        const { rows } = await fetchByKeys(this, "Catalog_ДоговорыКонтрагентов", [String(ref)]);
        const contract = rows[0];
        if (
          !contract ||
          !supplierContract(contract, actual.Контрагент_Key, actual.Организация_Key) ||
          receiptContractKey(ref, contract.НомерДоговора) !== entry.basisFingerprint
        )
          return {
            problem:
              "Договор найденного поступления расходится с согласованной ТОРГ-12. Сверьте договор, его номер и поставщика.",
            numberOnly: false,
          };
      }
      const refs = new Set(((actual.Товары as ODataEntity[]) ?? []).map((r) => String(r.Номенклатура_Key)));
      const { rows } = await fetchByKeys(this, "Catalog_Номенклатура", refs);
      if (rows.length !== refs.size || rows.some((r) => r.Услуга || r.IsFolder || r.DeletionMark))
        return {
          problem:
            "В строках поступления указана услуга или отсутствует действующий товар. Сверьте номенклатуру.",
          numberOnly: false,
        };
    }
    const problem =
      previousFields && !importDifference(entry, { ...actual, ...previousFields })
        ? undefined
        : importDifference(entry, actual);
    const agreed = entry.agreedSnt?.НомерСНТ;
    const numberOnly = !!(
      problem &&
      agreed &&
      !actual.DeletionMark &&
      agreed !== actual.НомерСНТ &&
      entry.agreedFingerprint === importFingerprint(entry.entitySet, { ...actual, НомерСНТ: agreed })
    );
    return { problem, numberOnly };
  }

  async readImportOutcome(entry: JournalEntry) {
    const ref = entry.result?.Ref_Key ?? entry.refKey;
    if (!ref) return undefined;
    let actual: ODataEntity;
    try {
      actual = await this.getEntity<ODataEntity>(entry.entitySet + "(guid'" + ref + "')?$format=json");
    } catch (e) {
      if (!(e instanceof ODataError && e.kind === "not_found")) throw e;
      if (entry.state === "executing" || entry.state === "outcome_unknown")
        this.writeJournal.observedIn1C(entry.operationId, false);
      return undefined;
    }
    this.writeJournal.observedIn1C(entry.operationId, true);
    if (!sameRef(actual.Ref_Key, ref)) return undefined;
    return { actual, ...(await this.compareImport(entry, actual)) };
  }

  private async findImportEntry(entry: JournalEntry) {
    const outcome = await this.readImportOutcome(entry);
    if (!outcome) return undefined;
    if (outcome.problem) return { ...outcome.actual, _import_problem: outcome.problem };
    if (!checkingPreview() && (await this.operationEntry(entry.operationId)))
      await this.reconcileOperation(entry.operationId, outcome.actual);
    return outcome.actual;
  }

  async savedSntComparison(
    actual: ODataEntity,
    basis: ODataEntity,
    source?: ImportBasisState,
    previousFields?: ODataEntity,
  ) {
    const approved = await this.writeJournal.sntApproval(String(actual.Ref_Key));
    return approved
      ? {
          ...(await this.compareImport(approved, actual, basis, source, previousFields)),
          sameRequest: approved.requestHash === currentWriteRequestHash(),
        }
      : undefined;
  }

  async agreedImportDifference(actual: ODataEntity) {
    const id = currentWriteOperationId();
    const entry = id && (await this.writeJournal.lookup(id));
    return entry ? importDifference(entry, actual) : undefined;
  }

  async matchesFirstReceiptPreview(id: string, receiptRequest: string) {
    const metadata = await this.metadata?.().catch(() => undefined);
    return this.writeJournal.matchesFirstReceiptPreview(id, receiptRequest, metadata);
  }

  inspectOperation<T>(id: string, work: () => Promise<T>) {
    return this.writeJournal.inspect(id, work);
  }

  /** Запись журнала операции записи (для write.operation.status). */
  operationEntry(operationId: string) {
    return this.writeJournal.forDisplay(operationId);
  }

  saveCatalogUpdates(operationId: string, updates: string[]) {
    return this.writeJournal.saveCatalogUpdates(operationId, updates);
  }

  recordReview(operationId: string, report: WriteReport) {
    return this.writeJournal.recordReview(operationId, report);
  }

  /** Ссылка владельца отличается от ссылки созданного объекта. Для сверки сохраняем обе. */
  async setMain(savedRef: string, entitySet: string, ref: string, field: string) {
    return this.writeStep("makeMain", savedRef, async () => {
      const path = entitySet + "(guid'" + ref + "')?$format=json";
      const fields = { [field]: savedRef };
      const before = await this.getEntity(path);
      if (sameRef(before[field], savedRef) && !before.DeletionMark) return;
      const owner = checkedView()?.owner as ODataEntity | undefined;
      if (
        before.DeletionMark ||
        (owner && (before[field] !== owner.currentMain || before.DataVersion !== owner.dataVersion))
      )
        throw new InputError(
          "Во время создания изменились владелец или его основной счёт. Проверьте сохранённую запись.",
        );
      const id = currentWriteOperationId();
      if (id)
        await this.writeJournal.setStep(id, "makeMain", "executing", {
          kind: "fields",
          entitySet,
          ref,
          version: before.DataVersion as string,
          fields: expectedFields(fields),
          previous: expectedFields(before),
        });
      await this.patch(path, fields, before);
    });
  }

  /** Зависимая запись. Сохраняем только название шага, ссылки и отпечатки ожидаемых полей. */
  async writeStep<T>(
    name: string,
    savedRef: string | undefined,
    work: () => Promise<T>,
    check?: OperationCheck,
  ): Promise<T> {
    assertNotReadOnlyCall("writeStep");
    const id = currentWriteOperationId();
    if (id) await this.writeJournal.setStep(id, name, "executing", check);
    try {
      const result = await work();
      if (id) await this.writeJournal.setStep(id, name, "succeeded");
      return result;
    } catch (error) {
      const review = error instanceof WriteReview ? error : undefined;
      const state =
        review?.report.outcome === "applied_with_conflict"
          ? "applied_with_conflict"
          : review?.report.incomplete && review.report.outcome === "applied"
            ? "incomplete"
            : review
              ? "outcome_unknown"
              : "rejected";
      const entry = id ? await this.writeJournal.setStep(id, name, state) : undefined;
      if (name === "Unpost" && review?.report.posted === false) savedRef ??= check?.ref;
      if (!review && !savedRef) throw error;
      const report: WriteReport = {
        ...(review?.report ?? {
          outcome: "incomplete",
          problem: "Объект сохранён. Шаг «" + name + "» не завершён. Сверьте операцию в 1С.",
        }),
        ...(savedRef ? { savedRef, incomplete: true } : {}),
        ...(entry?.operationSteps ? { operationSteps: entry.operationSteps } : {}),
      };
      // При editOnce итог запишет execute. У создания POST уже зафиксирован в журнале.
      if (id && entry?.refKey) await this.recordReview(id, report);
      throw new WriteReview(report, {
        ...review?.details,
        ...(!review ? { reason: (error as Error).message } : {}),
      });
    }
  }

  async reconcileStep(entry: JournalEntry, result: ODataEntity) {
    const step = entry.operationSteps?.find((s) => s.state === "executing" || s.state === "outcome_unknown");
    if (step) {
      const next = await this.writeJournal.setStep(entry.operationId, step.name, "succeeded");
      const partial = pendingSteps(next, result.Ref_Key);
      if (partial) {
        await this.recordReview(entry.operationId, partial);
        return partial;
      }
    }
    await this.reconcileOperation(entry.operationId, result);
    return undefined;
  }

  /** Фиксирует найденный сверкой результат неизвестной операции. */
  reconcileOperation(operationId: string, result: ODataEntity, edvsCatalogComplete = false): Promise<void> {
    return this.writeJournal.reconcile(operationId, result, edvsCatalogComplete);
  }

  /**
   * PATCH, который нельзя слепо повторять (добавление/удаление строки документа): при
   * подтверждении с operationId идёт через журнал. key — стабильная часть операции
   * (одинаковая в предпросмотре и подтверждении), check — как сверить результат с 1С.
   */
  async patchOnce<T extends ODataEntity = ODataEntity>(
    path: string,
    payload: object,
    entitySet: string,
    key: Record<string, unknown>,
    check?: OperationCheck,
    before?: ODataEntity,
    verify?: "final",
  ): Promise<T> {
    this.assertWritable("PATCH");
    const snapshot = before ?? (await this.getEntity(path));
    const send = (command: ODataEntity) => this.patch<T>(path, command, snapshot, verify);
    const expected = verify ? stepFields(snapshot, payload) : (payload as ODataEntity);
    const meta = await this.metadata?.().catch(() => undefined);
    const verification: OperationCheck = {
      normalized: !!meta,
      ...(check ?? { kind: "fields", ref: String(key.ref) }),
      ...(typeof snapshot.DataVersion === "string" ? { version: snapshot.DataVersion } : {}),
      fields: expectedFields(
        normalizeEntity(entitySet, expected, meta, { submitted: true, datesFrom: payload as ODataEntity }),
      ),
      previous: expectedFields(
        Object.fromEntries(
          Object.entries(normalizeEntity(entitySet, snapshot, meta)).filter(
            ([k]) => !Object.hasOwn(payload, k),
          ),
        ),
      ),
    };
    return this.editOnce(entitySet, key, payload, send, verification);
  }

  /** У составной правки журнал охватывает весь цикл, включая отмену проведения и повторное проведение. */
  async editOnce<T extends ODataEntity>(
    entitySet: string,
    key: Record<string, unknown>,
    fields: object,
    send: (command: ODataEntity) => Promise<T>,
    check?: OperationCheck,
  ): Promise<T> {
    assertNotReadOnlyCall("editOnce");
    this.assertWritable("PATCH");
    const operationId = currentWriteOperationId();
    if (!operationId) return send(fields as ODataEntity);
    const requestHash = currentWriteRequestHash();
    if (!requestHash) throw new Error("Для подтверждённой записи отсутствует отпечаток предпросмотра.");
    return this.writeJournal.execute(
      operationId,
      entitySet,
      key,
      requestHash,
      (_entry, command) => send(command),
      check,
    );
  }

  /** Итог уже подтверждённой операции (для повтора до повторного чтения 1С); undefined — не подтверждалась. */
  operationSettled(operationId: string, requestHash: string, reconcileImport = false) {
    return this.inspectOperation(operationId, () =>
      this.readSettlement(operationId, requestHash, reconcileImport),
    );
  }

  private async readSettlement(
    operationId: string,
    requestHash: string,
    reconcileImport = false,
  ): Promise<
    | {
        entitySet: string;
        result: Record<string, string>;
        recorded?: Record<string, string>;
        reconciled?: boolean;
        problem?: string | undefined;
      }
    | undefined
  > {
    if (this.behavior.readOnly || !this.conn.writable) return undefined;
    if (reconcileImport) {
      const entry = await this.operationEntry(operationId);
      if (!entry || (entry.requestHash === requestHash && canRetryUnsent(entry))) return undefined;
      if (
        entry.requestHash === requestHash &&
        ["succeeded", "executing", "outcome_unknown"].includes(entry.state)
      ) {
        const outcome = await this.readImportOutcome(entry);
        if (!outcome) {
          if (entry.state === "succeeded")
            throw new InputError("Запись из карточки больше не найдена в 1С. Сверьте документ.");
          return undefined;
        }
        if (entry.state !== "succeeded" && !outcome.problem)
          await this.reconcileOperation(operationId, outcome.actual);
        return {
          entitySet: entry.entitySet,
          result: resultSummary(outcome.actual),
          problem: outcome.problem,
          ...(entry.result && outcome.problem ? { recorded: entry.result } : {}),
        };
      }
      return this.writeJournal.settled(operationId, requestHash, entry);
    }
    const entry = await this.operationEntry(operationId);
    if (
      (entry?.state === "outcome_unknown" || entry?.state === "executing") &&
      entry.refKey &&
      !entry.importKey &&
      !entry.importClaim &&
      !entry.check &&
      !entry.review &&
      entry.requestHash === requestHash
    ) {
      const actual = await this.readAssigned(entry.entitySet, entry.refKey).catch((error) => {
        throw new UnconfirmedCreate(entry.entitySet, entry.refKey!, error).review(operationId);
      });
      if (!actual) {
        // Активная отправка остаётся заблокирована. После обрыва возможен только тот же ключ.
        return entry.state === "executing"
          ? this.writeJournal.settled(operationId, requestHash, entry)
          : undefined;
      }
      await this.checkAssigned(entry, actual);
      await this.reconcileOperation(operationId, actual);
      const partial = pendingSteps(entry, actual.Ref_Key);
      if (partial) throw new WriteReview(partial, { operationId, replayed: true });
      noteReconciliation();
      return { entitySet: entry.entitySet, result: resultSummary(actual), reconciled: true };
    }
    return this.writeJournal.settled(operationId, requestHash, entry);
  }

  /** Состояние журнала для health_check (только когда запись в базу включена). */
  private startupCheck?: Promise<void>;

  checkJournalOnStartup() {
    if (this.behavior.readOnly || !this.conn.writable) return;
    this.startupCheck ??= this.writeJournal.snapshotKeyOk().then((ok) => {
      if (!ok)
        logger.warn(
          "Не удалось проверить ключ снимков журнала записи. Проверьте writeJournal в health_check.",
        );
    });
    return this.startupCheck;
  }

  async journalSummary() {
    if (this.behavior.readOnly || !this.conn.writable) return undefined;
    return this.writeJournal.summary();
  }

  /** Сверка показала, что операция до 1С не дошла. */
  markOperationNotApplied(operationId: string): Promise<void> {
    return this.writeJournal.markNotApplied(operationId);
  }

  /**
   * Запись регистра сведений (POST в набор) — без журнала операций: вызывающий делает upsert по ключу записи
   * (есть — patchRecord, нет — createRecord), повтор безопасен. Объект создания с журналом — create().
   */
  async createRecord<T extends ODataEntity = ODataEntity>(entitySet: string, payload: object): Promise<T> {
    this.assertWritable("POST");
    return this.write<T>(`${entitySet}?$format=json`, "POST", payload);
  }

  /** Изменение записи регистра сведений по ключу записи (PATCH). */
  async patchRecord<T extends ODataEntity = ODataEntity>(path: string, payload: object): Promise<T> {
    this.assertWritable("PATCH");
    return this.write<T>(path, "PATCH", payload);
  }

  /** Передаём снимок, из которого собран PATCH. Для простой правки читаем его здесь. */
  async patch<T extends ODataEntity = ODataEntity>(
    path: string,
    payload: object,
    before?: ODataEntity | string,
    verification?: "step" | "final",
  ): Promise<T> {
    this.assertWritable("PATCH");
    const read = () => this.getEntity<T>(path.split("?")[0] + "?$format=json");
    const fields = patchValues(payload as ODataEntity);
    const { actual } = await verifiedWrite({
      path,
      before: typeof before === "object" ? before : await read(),
      fields,
      verification,
      metadata: this.metadata,
      read,
      send: (tag) => this.write<T>(path, "PATCH", fields, typeof before === "string" ? before : tag),
    });
    return actual as T;
  }

  /** Проведение и отмена проведения. Ответ может быть пустым, состояние сверяем по документу. */
  async action<T = unknown>(path: string, before?: ODataEntity | string): Promise<T> {
    this.assertWritable("POST");
    const match = /\/(Post|Unpost)(?:\(\))?(?:\?|$)/.exec(path);
    if (!match) return this.write<T>(path, "POST");
    const action = match[1] === "Post" ? "Post" : "Unpost";
    const read = () => this.getEntity(path.slice(0, match.index) + "?$format=json");
    const { actual } = await verifiedWrite({
      path,
      action,
      metadata: this.metadata,
      verification: "step",
      before: typeof before === "object" ? before : await read(),
      fields: { Posted: action === "Post" },
      read,
      send: (tag) => this.write(path, "POST", undefined, typeof before === "string" ? before : tag),
    });
    return actual as T;
  }

  /**
   * Bound-действие с сырым ответом: HTTP-статус и текст тела как есть (без JSON.parse).
   * Ошибка HTTP (не 2xx) бросается как обычно — с сообщением 1С. Нужен, чтобы post_document
   * мог показать, что именно ответила 1С, когда действие «прошло», а документ не провёлся.
   */
  async actionRaw(path: string, ifMatch?: string): Promise<{ status: number; body: string }> {
    try {
      return await this.pastLocks(path, () => this.actionOnce(path, ifMatch));
    } finally {
      forgetReads(this, path);
    }
  }

  private async actionOnce(path: string, ifMatch?: string): Promise<{ status: number; body: string }> {
    this.assertWritable("POST");
    const sent = noteSent(path, "POST", undefined);
    const url = this.url(path);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.writeTimeoutMs());
    try {
      const res = await this.send(url, {
        method: "POST",
        headers: {
          Authorization: this.authHeader,
          Accept: "application/json",
          ...(ifMatch ? { "If-Match": ifMatch } : {}),
        },
        signal: controller.signal,
      });
      const body = await res.text();
      if (!res.ok) {
        const err = fromHttpStatus(res.status, url, body);
        throw err.kind === "unavailable" ? writeOutcomeUnknown(err) : err;
      }
      if (looksLikeHtml(body, res.headers?.get?.("Content-Type")) && isUnavailablePage(body))
        throw writeOutcomeUnknown(unavailablePageError(res.status, url, body));
      logger.debug({ url, status: res.status }, "odata action ok");
      sent(true);
      return { status: res.status, body };
    } catch (e) {
      const err = normalize(e, url);
      sent(isLostWriteResponse(err) ? undefined : false);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Сырой текст (для $metadata — это XML, не JSON). Чтение: временные сбои повторяются, как в request. */
  async getText(path: string): Promise<string> {
    this.assertWritable("GET");
    const url = this.url(path);
    const maxAttempts = this.behavior.retries + 1;
    let lastErr: ODataError | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.behavior.timeoutMs);
      let retryAfter: string | null = null;
      try {
        const res = await this.send(url, {
          method: "GET",
          headers: { Authorization: this.authHeader },
          signal: controller.signal,
        });
        retryAfter = res.headers?.get?.("Retry-After") ?? null;
        if (!res.ok) {
          const body = await res.text().catch(() => undefined);
          throw fromHttpStatus(res.status, url, body);
        }
        const text = await res.text();
        if (looksLikeHtml(text, res.headers?.get?.("Content-Type")) && isUnavailablePage(text))
          throw unavailablePageError(res.status, url, text);
        return text;
      } catch (e) {
        const err = normalize(e, url);
        if (err.retryable && attempt < maxAttempts) {
          lastErr = err;
          logger.warn({ url, kind: err.kind, attempt }, "retrying");
          await backoff(attempt, retryAfter);
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr ?? new ODataError({ kind: "unknown", message: "Запрос не выполнен", url });
  }
}

/** Преобразует исключение fetch/AbortController в ODataError. */
function normalize(e: unknown, url: string): ODataError {
  if (e instanceof ODataError) return e;
  if (e instanceof Error && e.name === "AbortError") {
    return new ODataError({ kind: "timeout", message: "Превышен таймаут запроса", url, cause: e });
  }
  return new ODataError({
    kind: "network",
    message: e instanceof Error ? e.message : "Сетевая ошибка",
    url,
    cause: e,
  });
}

/** Экспоненциальная пауза с учётом заголовка Retry-After (если есть). */
/** 1С ждёт чужую блокировку до 20 с на попытку, поэтому повторов немного. */
const LOCK_RETRIES = 2;

async function backoff(attempt: number, retryAfter?: string | null): Promise<void> {
  let ms = Math.min(1_000 * 2 ** (attempt - 1), 10_000);
  if (retryAfter) {
    const sec = Number(retryAfter);
    if (Number.isFinite(sec)) ms = Math.max(ms, sec * 1_000);
  }
  await new Promise((r) => setTimeout(r, ms));
}
