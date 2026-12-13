import {
  normalizeEntity,
  WriteReview,
  type WriteReport,
  type ExpectedFields,
  type OperationStep,
} from "./write-verification.js";
import { checkingPreview } from "./write-operation-context.js";
import { guidOf, sameRef } from "./guid.js";
import { WriteSnapshots } from "./write-snapshot.js";
import { numericSntNumber } from "./snt-series.js";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, join } from "node:path";
import { InputError } from "../errors.js";
import { importEntities, importFingerprint } from "../tools/import-state.js";
import type { MetadataMap, ODataEntity } from "../types/odata.js";
import { ODataError, UncertainWrite } from "./errors.js";

const OPERATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
const UNCERTAIN_RETENTION_MS = 365 * 24 * 60 * 60 * 1_000;
const STALE_FILE_MS = 24 * 60 * 60 * 1_000;
const IMPORT_PENDING_MS = 120_000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

export interface BatchPlan {
  hash: string;
  visible: string[];
}

export type OperationState = OperationStep["state"];

/** До отправки PATCH сохраняем версию и хеши ожидаемых полей. Старые записи содержат только счётчик строк. */
export type OperationCheck = {
  ref: string;
  entitySet?: string;
  version?: string;
  fields?: ExpectedFields;
  previous?: ExpectedFields;
  normalized?: boolean;
} & ({ kind: "lineCount"; section: string; before: number; expected: number } | { kind: "fields" });

export interface JournalEntry {
  version: 1 | 2;
  derivedRef?: true;
  viewHash?: string;
  operationId: string;
  database: string;
  entitySet: string;
  payloadHash: string;
  dateFields?: string[]; // только чтение старых отпечатков
  command?: string; // снимок команды, зашифрованный ключом каталога
  copySource?: string;
  catalogReceipt?: string;
  requestHash: string;
  state: OperationState;
  createdAt: string;
  updatedAt: string;
  result?: Record<string, string>;
  errorKind?: string;
  check?: OperationCheck;
  review?: WriteReport;
  operationSteps?: OperationStep[];
  /** Ref_Key, который MCP задаёт создаваемому объекту: по нему сверка — простым GET. */
  refKey?: string;
  /** Ключ прежнего формата журнала, только для чтения. */
  importClaim?: string;
  importKey?: string;
  sourceHash?: string;
  series?: string;
  agreedFingerprint?: string;
  standardReceipt?: true;
  edvsCatalog?: { item: string; field: string; hash: string }[]; // Проверка незавершённого заполнения номенклатуры.
  basisFingerprint?: string;
  problem?: string;
  agreedSnt?: Record<string, string>;
  importBasisRef?: string;
}

/**
 * Durable, local idempotency journal for confirmed OData creates and non-idempotent document edits.
 * Stores exact commands and detailed catalog receipts encrypted separately from the public summary.
 */
export class WriteOperationJournal {
  private readonly directory: string;
  private lastPrunedAt = 0;
  private readonly scope = new AsyncLocalStorage<{
    key: string;
    ref: string;
    sourceHash: string;
    basisFingerprint?: string | undefined;
  }>();
  private readonly namespace: string;
  private readonly closed = new Set<string>();
  private readonly checkedMissing = new Set<string>();

  observedIn1C(id: string, found: boolean) {
    if (found) this.checkedMissing.delete(id);
    else this.checkedMissing.add(id);
  }
  // У двух подключений к одной публикации могут быть разные каталоги и ключи снимков.
  private static readonly committing = new Map<string, Promise<void>>();
  private static readonly inspections = new Map<string, Set<Promise<void>>>();
  private static readonly sent = new Map<string, { entry: JournalEntry; journal: WriteOperationJournal }>();

  constructor(rootDirectory: string, database: string, baseUrl: string) {
    const namespace = createHash("sha256").update(`${database}\n${baseUrl}`).digest("hex").slice(0, 24);
    this.namespace = createHash("sha256").update(baseUrl.replace(/\/+$/, "")).digest("hex");
    this.directory = join(rootDirectory, namespace);
    this.database = database;
    this.snapshots = new WriteSnapshots(this.directory);
  }

  private readonly database: string;
  private readonly snapshots: WriteSnapshots;

  // Меняться могут состояние и квитанции. Согласованные ключи и состав плана защищены GCM.
  private label(entry: JournalEntry) {
    if (entry.version === 1) return entry.operationId + "/" + entry.payloadHash;
    return JSON.stringify([
      entry.version,
      this.namespace,
      entry.database,
      entry.entitySet,
      entry.operationId,
      entry.requestHash,
      entry.payloadHash,
      entry.viewHash,
      entry.copySource,
      entry.derivedRef,
      entry.refKey,
      entry.importKey,
      entry.sourceHash,
      entry.basisFingerprint,
      entry.agreedFingerprint,
      entry.edvsCatalog,
      entry.operationSteps?.map((s) => [s.name, s.operationId]),
    ]);
  }

  async command(entry: JournalEntry): Promise<ODataEntity | undefined> {
    this.assertCurrent(entry);
    if (!entry.command && entry.version === 1) return;
    if (
      !entry.command ||
      (entry.derivedRef && entry.refKey !== this.creationRef(entry.operationId, entry.entitySet))
    )
      throw new InputError("Повреждён снимок команды. Нужен новый предпросмотр.");
    const command = await this.snapshots.read<ODataEntity>(this.label(entry), entry.command);
    if (!command || typeof command !== "object" || Array.isArray(command))
      throw new InputError("Не удалось прочитать снимок команды. Нужен новый предпросмотр.");
    return command;
  }

  private assertCurrent(entry: JournalEntry) {
    if (entry.version === 1 && entry.state === "prepared")
      throw new InputError(
        "Старый снимок операции нельзя подтвердить. Получите новый предпросмотр с новым operationId.",
      );
  }

  // Повреждение одного файла видно в health_check. Прямое обращение к его ID по-прежнему запрещено.
  private async scanEntry(id: string) {
    try {
      return await this.lookup(id);
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
    }
  }

  async forDisplay(operationId: string): Promise<(JournalEntry & { catalogUpdates?: string[] }) | undefined> {
    const entry = await this.lookup(operationId);
    if (!entry?.catalogReceipt) return entry;
    try {
      const catalogUpdates = await this.snapshots.read<string[]>(
        operationId + "/catalog",
        entry.catalogReceipt,
      );
      if (entry.review) entry.review.catalogUpdates = catalogUpdates;
      return { ...entry, catalogUpdates };
    } catch (error) {
      throw this.unknownResult(operationId, error);
    }
  }

  async saveCatalogUpdates(operationId: string, updates: string[]) {
    const catalogReceipt = await this.snapshots.seal(operationId + "/catalog", updates);
    await this.transition(operationId, (entry) => ({ ...entry, catalogReceipt }));
  }

  /** UUIDv8 из SHA-256, общий для экземпляров одной базы независимо от каталога журнала. */
  creationRef(operationId: string, entitySet: string) {
    return naturalRef(keyHash(["create", this.namespace, entitySet, operationId.toLowerCase()]));
  }

  // Запрос соседа может уйти уже после нашего предпросмотра. Завершённые записи неизменны.
  private async pending(): Promise<JournalEntry[]> {
    const prefix = this.namespace + "/";
    const sent = WriteOperationJournal.sent;
    const files = await readdir(this.directory).catch((error: unknown) => {
      if (isNodeError(error, "ENOENT")) return [];
      throw error;
    });
    for (const file of files) {
      const id = file.slice(0, -5);
      if (!file.endsWith(".json") || !OPERATION_ID_RE.test(id) || this.closed.has(id)) continue;
      const entry = await this.scanEntry(id);
      if (!entry) continue;
      if (entry.state === "executing" || entry.state === "outcome_unknown")
        sent.set(prefix + id, { entry, journal: this });
      else {
        // Один каталог может быть снимком другого: prepared не доказывает, что запрос соседа не ушёл.
        if (entry.state !== "prepared") {
          sent.delete(prefix + id);
          if (entry.state === "succeeded") this.closed.add(id);
        }
      }
    }
    const pending: JournalEntry[] = [];
    for (const [key, { entry }] of sent) {
      if (!entry.series && Date.now() - Date.parse(entry.updatedAt) > UNCERTAIN_RETENTION_MS)
        sent.delete(key);
      else if (key.startsWith(prefix)) pending.push(entry);
    }
    return pending;
  }

  async pendingNumbers(org: string, year: string, identity: string[], source: string[]) {
    const key = keyHash(identity),
      sourceHash = keyHash(source);
    const occupied = new Set<string>();
    let reserved: Record<string, string> | undefined;
    for (const entry of await this.pending()) {
      if (entry.entitySet !== "Document_СНТ" || (entry.series && entry.series !== org + "/" + year)) continue;
      const number = entry.agreedSnt;
      if (!number?.НомерСНТ) continue;
      if ((entry.importKey ?? entry.importClaim) === key || entry.sourceHash === sourceHash)
        reserved = number;
      else occupied.add(numericSntNumber(number.НомерСНТ));
    }
    return { occupied, reserved };
  }

  /** Атомарный резерв в каталоге единственного писателя. Файл ссылается на уже сохранённую операцию. */
  private async reserveNumber(entry: JournalEntry) {
    if (!entry.importKey || !entry.series || !entry.agreedSnt?.НомерСНТ) return;
    const number = entry.agreedSnt.НомерСНТ;
    const path = join(this.directory, keyHash([entry.series, numericSntNumber(number)]) + ".snt-number");
    for (;;) {
      try {
        await link(this.recordPath(entry.operationId), path);
        return { path, own: true };
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
      }
      let owner: JournalEntry;
      try {
        owner = JSON.parse(await readFile(path, "utf8")) as JournalEntry;
      } catch (error) {
        if (isNodeError(error, "ENOENT")) continue;
        throw error;
      }
      // Повтор подтверждённой карточки после сверки использует тот же уникальный Ref_Key в 1С.
      if (sameRef(owner.refKey, entry.refKey)) return { path, own: owner.operationId === entry.operationId };
      const current = await this.lookup(owner.operationId);
      if (current && (current.state === "executing" || current.state === "outcome_unknown"))
        throw new InputError("Номер СНТ " + number + " уже зарезервирован. Нужен новый предпросмотр.");
      await rm(path, { force: true });
    }
  }

  async pendingForIdentities(identities: string[][]) {
    if (!identities.length) return undefined;
    const keys = new Set(identities.map(keyHash));
    return (await this.pending()).find((entry) => keys.has(entry.importKey ?? entry.importClaim ?? ""));
  }

  private approvalPath(ref: string) {
    return join(this.directory, "snt-" + keyHash([guidOf(ref)]) + ".approval");
  }

  /** Один согласованный снимок на записанный Ref_Key, даже после очистки журнала операций. */
  async sntApproval(ref: string): Promise<JournalEntry | undefined> {
    try {
      const entry: JournalEntry = JSON.parse(await readFile(this.approvalPath(ref), "utf8"));
      if (entry.database !== this.database || !sameRef(entry.refKey, ref) || !entry.agreedFingerprint)
        throw new InputError("Не удалось проверить согласованный снимок СНТ.");
      return entry;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }
    return (await this.pending()).find((e) => e.series && e.agreedFingerprint && sameRef(e.refKey, ref));
  }

  async pendingImportBases(org: string) {
    const prefix = guidOf(org) + "/";
    return (await this.pending())
      .filter((entry) => entry.series?.toLowerCase().startsWith(prefix))
      .flatMap((entry) => (entry.importBasisRef ? [entry.importBasisRef] : []));
  }

  async withImportClaim<T>(
    identity: string[],
    confirmation: { id: string; hash: string } | undefined,
    reconcile: (entry: JournalEntry) => Promise<ODataEntity | undefined>,
    work: () => Promise<T>,
    source = identity,
    requestHash?: string,
    retired: string[] = [],
    payload?: ODataEntity,
    basisFingerprint?: string,
  ): Promise<T> {
    const key = keyHash(identity),
      sourceHash = keyHash(source);
    // Одна ТОРГ-12 сохраняет ссылку и при замене помеченного поступления копией F9.
    let ref = naturalRef(sourceHash);
    const set = importEntities[identity[0]!];
    let previousRef: string | undefined;
    for (const e of await this.pending()) {
      if (e.entitySet !== set) continue;
      const knownKey = e.importKey ?? e.importClaim;
      const match =
        knownKey === key ||
        e.sourceHash === sourceHash ||
        sameRef(e.refKey, ref) ||
        e.requestHash === requestHash ||
        (!knownKey &&
          !!payload &&
          !!e.agreedFingerprint &&
          e.agreedFingerprint === importFingerprint(e.entitySet, payload)) ||
        (payload && e.payloadHash === this.payloadHash(e.entitySet, payload));
      if (!match && e.version === 1 && !knownKey && !e.standardReceipt)
        throw new InputError(
          "У старой операции импорта неизвестен исход. Сначала сверьте в 1С операцию " + e.operationId + ".",
        );
      if (!match) continue;
      if (e.version === 2) {
        try {
          const owner = WriteOperationJournal.sent.get(this.namespace + "/" + e.operationId)?.journal ?? this;
          await owner.command(e);
        } catch (error) {
          throw this.unknownResult(e.operationId, error);
        }
      }
      const checkedBefore = this.checkedMissing.has(e.operationId);
      const found = await reconcile(e);
      if (found) {
        WriteOperationJournal.sent.delete(this.namespace + "/" + e.operationId);
        if (found._import_problem) throw new InputError(String(found._import_problem));
        throw new ReconciledImport(found);
      }
      // Старый случайный Ref_Key можно продолжить, только если удалось отождествить исходную запись.
      if (
        !e.refKey ||
        (e.sourceHash && e.sourceHash !== sourceHash && !checkedBefore) ||
        (previousRef && !sameRef(previousRef, e.refKey)) ||
        Date.now() - Date.parse(e.updatedAt) < IMPORT_PENDING_MS
      )
        throw new InputError(
          "Результат предыдущей записи ещё не установлен. Проверьте операцию " +
            e.operationId +
            " через write.operation.status.",
        );
      previousRef = e.refKey;
      ref = e.refKey;
    }
    const occupied = new Set(retired);
    while (occupied.delete(ref)) ref = naturalRef(createHash("sha256").update(ref).digest("hex"));
    if (confirmation) {
      const e = await this.lookup(confirmation.id);
      if (e) {
        this.assertCurrent(e);
        if (e.version === 2) await this.command(e);
      }
      if (e && ((e.state !== "prepared" && !canRetryUnsent(e)) || e.requestHash !== confirmation.hash))
        throw new InputError(
          "Параметры подтверждения отличаются от предпросмотра или операция уже выполнена.",
        );
      if (
        e?.importKey &&
        (!sameRef(e.refKey, ref) || e.sourceHash !== sourceHash || e.basisFingerprint !== basisFingerprint)
      )
        throw new InputError(
          "Запись по естественному ключу изменилась после согласования. Нужен новый предпросмотр.",
        );
      if (e && canRetryUnsent(e))
        await this.transition(e.operationId, (current) => {
          if (!canRetryUnsent(current)) throw this.unknownResult(e.operationId);
          return { ...current, state: "prepared", importKey: key, sourceHash, refKey: current.refKey ?? ref };
        });
    }
    return this.scope.run({ key, ref, sourceHash, basisFingerprint }, work);
  }

  async prepare(
    operationId: string,
    entitySet: string,
    payload: Record<string, unknown>,
    requestHash: string,
    refKey?: string,
    edvsCatalog?: JournalEntry["edvsCatalog"],
    dateFields: string[] = [],
    operationSteps?: OperationStep[],
    snapshot?: { command: ODataEntity; copySource?: string; derivedRef?: boolean },
    viewHash?: string,
  ): Promise<void> {
    this.validateOperationId(operationId);

    const now = new Date().toISOString();
    const scope = this.scope.getStore();
    const payloadHash = this.payloadHash(entitySet, payload);
    const entry: JournalEntry = {
      version: 2,
      viewHash,
      operationId,
      database: this.database,
      entitySet,
      payloadHash,
      copySource: snapshot?.copySource,
      ...(!scope && snapshot?.derivedRef ? { derivedRef: true as const } : {}),
      ...(dateFields.length ? { dateFields } : {}),
      ...(operationSteps?.length ? { operationSteps } : {}),
      requestHash,
      state: "prepared",
      ...agreedSeries(entitySet, payload),
      ...(edvsCatalog?.length ? { edvsCatalog } : {}),
      ...(!scope && entitySet === "Document_ПоступлениеТоваровУслуг" && payload.ВидОперации === "Импорт"
        ? { agreedFingerprint: importFingerprint(entitySet, payload) }
        : {}),
      ...(!scope && entitySet === "Document_ПоступлениеТоваровУслуг" && payload.ВидОперации !== "Импорт"
        ? { standardReceipt: true as const }
        : {}),
      createdAt: now,
      updatedAt: now,
      ...(scope
        ? {
            importKey: scope.key,
            sourceHash: scope.sourceHash,
            ...(scope.basisFingerprint ? { basisFingerprint: scope.basisFingerprint } : {}),
            refKey: scope.ref,
            agreedFingerprint: importFingerprint(entitySet, payload),
          }
        : refKey
          ? { refKey }
          : {}),
    };

    if (!checkingPreview()) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await this.pruneExpired();
      entry.command = await this.snapshots.seal(this.label(entry), snapshot?.command ?? payload);
      try {
        await this.writeNew(this.recordPath(operationId), entry);
        return;
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
      }
    }
    const existing = await this.read(operationId);
    this.assertMatches(existing, entitySet, payload, requestHash);
    const saved = await this.command(existing);
    if (existing.copySource !== snapshot?.copySource)
      throw new InputError("Источник копии изменился. Выполните новый предпросмотр.");
    if (
      this.label(existing) !== this.label(entry) ||
      !saved ||
      this.payloadHash(entitySet, saved) !== this.payloadHash(entitySet, snapshot?.command ?? payload)
    )
      throw new InputError(
        "Карточка, связанные записи или проверки изменились. Выполните новый предпросмотр.",
      );
  }

  // Протокол C не возвращает UUID. Индекс живёт столько же, сколько последняя карточка
  // с данными аргументами, и указывает на неё также после отправки или перезапуска.
  private editIndex(requestHash: string) {
    return join(this.directory, keyHash(["edit", requestHash]) + ".latest");
  }

  async rememberEdit(requestHash: string, id: string) {
    return this.writePointer(this.editIndex(requestHash), id);
  }

  private async writePointer(path: string, id: string) {
    const tmp = path + "." + randomUUID() + ".tmp";
    await writeFile(tmp, id, { mode: 0o600, flag: "wx", flush: true });
    await rename(tmp, path);
  }

  private batchIndex(hash: string, ref: string) {
    return join(this.directory, keyHash(["batch", hash, guidOf(ref)]) + ".batch");
  }

  async rememberBatch(hash: string, operationId: string, documentId: string) {
    const child = await this.read(documentId);
    if (!child.refKey) throw new InputError("У документа пачки нет назначенной ссылки.");
    await this.writePointer(this.batchIndex(hash, child.refKey), operationId);
  }

  /** Индекс — только подсказка. Подтверждаем принадлежность по защищённому плану
   * и успешной дочерней записи именно этого документа в этой базе. */
  async batchCommand(hash: string, set: string, ref: string, since: string) {
    try {
      const id = await readFile(this.batchIndex(hash, ref), "utf8");
      const group = await this.lookup(id);
      if (!group || group.entitySet !== set) return;
      const plan = await this.command(group);
      if ((plan?.batch as BatchPlan | undefined)?.hash !== hash) return;
      const childId = group.operationSteps?.at(-1)?.operationId;
      const child = childId && (await this.lookup(childId));
      if (
        !child ||
        child.state !== "succeeded" ||
        child.entitySet !== set ||
        child.updatedAt < since ||
        !sameRef(child.refKey, ref) ||
        !sameRef(child.result?.Ref_Key, ref)
      )
        return;
      return await this.command(child);
    } catch {
      // При утрате связи документ остаётся в проверке дублей.
      return;
    }
  }

  private static readonly preparing = new Map<string, Promise<string>>();

  async legacyEditId(requestHash: string, prepare: () => Promise<string>): Promise<string> {
    const path = this.editIndex(requestHash);
    const pending = WriteOperationJournal.preparing;
    const previous = pending.get(path);
    if (previous) return previous;
    const select = async () => {
      let id;
      try {
        id = await readFile(path, "utf8");
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) throw error;
        return prepare();
      }
      const entry = await this.read(id);
      if (entry.requestHash !== requestHash || entry.refKey)
        throw new InputError("Не удалось определить согласованную правку. Передайте operationId.");
      return id;
    };
    const selected = select();
    pending.set(path, selected);
    try {
      return await selected;
    } finally {
      pending.delete(path);
    }
  }

  /** Первый предпросмотр старого клиента переживает смену HTTP-сессии и перезапуск.
   * В индексе та же запись журнала (UUID и хеши), с тем же сроком хранения. */
  async matchesFirstReceiptPreview(
    id: string,
    receiptRequest: string,
    metadata?: MetadataMap,
  ): Promise<boolean> {
    this.validateOperationId(id);
    const entry = await this.read(id);
    // Если старый индекс уже существует, именно его первый снимок должен
    // попасть в общий индекс для явной базы и базы по умолчанию.
    let source = this.recordPath(id);
    let matches = true;
    for (const hash of new Set([entry.requestHash, receiptRequest])) {
      const index = join(this.directory, `receipt-${createHash("sha256").update(hash).digest("hex")}.json`);
      try {
        await link(source, index);
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
        const first: JournalEntry = JSON.parse(await readFile(index, "utf8"));
        // Идентичность первого согласования — только для повторного dry-run услуг.
        // Явное время уже входит в receiptRequest, автоматически подставленное не меняет карточку.
        const identity = async (record: JournalEntry) => {
          const command = await this.command(record);
          if (!command) return record.payloadHash;
          return this.payloadHash(record.entitySet, {
            ...normalizeEntity(record.entitySet, command, metadata),
            Date: typeof command.Date === "string" ? command.Date.slice(0, 10) : command.Date,
          });
        };
        matches &&= first.database === entry.database && (await identity(first)) === (await identity(entry));
      }
      source = index;
    }
    return matches;
  }

  async execute<T extends ODataEntity>(
    operationId: string,
    entitySet: string,
    payload: Record<string, unknown>,
    requestHash: string,
    send: (prepared: JournalEntry, command: ODataEntity) => Promise<T>,
    check?: OperationCheck,
    retryRefKey?: string,
  ): Promise<T> {
    this.validateOperationId(operationId);
    let entry = await this.read(operationId);
    this.assertMatches(entry, entitySet, payload, requestHash);
    // Только явное повторное подтверждение создания после GET по тому же ключу.
    // Запущенный запрос, импорт со своим резервом и PATCH повторять здесь нельзя.
    const retry = (e: JournalEntry) =>
      !!retryRefKey &&
      retryRefKey === e.refKey &&
      e.state === "outcome_unknown" &&
      !e.importKey &&
      !e.check &&
      !e.review;
    const existingResult = retry(entry) ? undefined : this.resultForExisting<T>(entry);
    if (existingResult !== undefined) return existingResult;

    const lockPath = this.lockPath(operationId);
    let lock: Awaited<ReturnType<typeof open>> | undefined;
    try {
      if (!entry.importKey) lock = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) throw error;
      entry = await this.read(operationId);
      this.assertMatches(entry, entitySet, payload, requestHash);
      const racedResult = this.resultForExisting<T>(entry);
      if (racedResult !== undefined) return racedResult;
      throw this.unknownResult(operationId);
    }

    let requestStarted = false;
    try {
      entry = await this.read(operationId);
      this.assertMatches(entry, entitySet, payload, requestHash);
      const racedResult = retry(entry) ? undefined : this.resultForExisting<T>(entry);
      if (racedResult !== undefined) return racedResult;
      if (entry.state !== "prepared" && !retry(entry)) throw this.unknownResult(operationId);

      const command = await this.command(entry);
      if (!command) throw this.unknownResult(operationId);
      entry = await this.transition(operationId, (current) => {
        this.assertMatches(current, entitySet, payload, requestHash);
        if (current.command !== entry.command || (current.state !== "prepared" && !retry(current)))
          throw this.unknownResult(operationId);
        return {
          ...current,
          state: "executing",
          ...(this.scope.getStore() ? { importKey: this.scope.getStore()!.key } : {}),
          ...agreedSeries(entitySet, payload),
          ...(check ? { check } : {}),
        };
      });
      const pendingKey = this.namespace + "/" + operationId;
      WriteOperationJournal.sent.set(pendingKey, { entry, journal: this });
      this.checkedMissing.delete(operationId);
      requestStarted = true;

      let result: T;
      let reservation;
      try {
        try {
          reservation = await this.reserveNumber(entry);
        } catch (cause) {
          throw new WriteNotSent("Номер СНТ не зарезервирован", { cause });
        }
        result = await send(entry, command);
      } catch (cause) {
        const rejected = !retryRefKey && isDefinitiveRejection(cause);
        const review = cause instanceof WriteReview ? cause.report : undefined;
        const conflict = reviewConflict(review);
        let failed: JournalEntry;
        try {
          failed = await this.afterInspections(
            operationId,
            (current) => {
              if (current.state === "succeeded" && !hasMismatch(review)) return current;
              if (cause instanceof WriteNotSent) return { ...current, state: "prepared" };
              return {
                ...current,
                ...(review ? { review } : {}),
                state:
                  conflict ??
                  ((review?.incomplete && review.outcome === "applied") || review?.outcome === "incomplete"
                    ? "incomplete"
                    : rejected
                      ? "rejected"
                      : "outcome_unknown"),
                ...(cause instanceof ODataError
                  ? { errorKind: cause.notForwarded ? "request_not_forwarded" : cause.kind }
                  : {}),
              };
            },
            review,
          );
        } catch (journalError) {
          if (journalError instanceof WriteReview) throw journalError;
          throw this.unknownResult(operationId, journalError);
        }
        await rm(lockPath, { force: true }).catch(() => undefined);
        if (failed.state !== "outcome_unknown") {
          if (reservation?.own) await rm(reservation.path, { force: true });
          WriteOperationJournal.sent.delete(pendingKey);
          if (failed.state === "succeeded") return this.resultForExisting<T>(failed)!;
          throw cause instanceof WriteNotSent ? cause.cause : cause;
        }
        WriteOperationJournal.sent.set(pendingKey, { entry: failed, journal: this });
        if (review) throw cause;
        throw this.unknownResult(operationId, cause);
      }

      try {
        await this.afterInspections(operationId, (current) => ({
          ...current,
          review: undefined,
          state: "succeeded",
          ...recordedResult(current, result),
        }));
      } catch (journalError) {
        // A write on the server may have succeeded. Keep the send lock on a storage error.
        if (journalError instanceof WriteReview) {
          if (reservation?.own) await rm(reservation.path, { force: true });
          throw journalError;
        }
        throw this.unknownResult(operationId, journalError);
      }
      await rm(lockPath, { force: true }).catch(() => undefined);
      if (reservation) await rm(reservation.path, { force: true });
      WriteOperationJournal.sent.delete(pendingKey);
      return result;
    } catch (error) {
      if (!requestStarted || error instanceof WriteReview)
        await rm(lockPath, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await lock?.close().catch(() => undefined);
    }
  }

  /**
   * Сводка для health_check: доступен ли каталог журнала для записи и какие операции ждут
   * сверки (исход неизвестен) — чтобы они не терялись. Каталог создаётся, если его нет.
   */
  async snapshotKeyOk() {
    return (await this.summary()).snapshotKeyOk;
  }

  async summary(): Promise<{
    dir: string;
    writable: boolean;
    snapshotKeyOk: boolean;
    uncertain: string[];
    error?: string;
  }> {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const probe = join(this.directory, `.probe-${randomUUID()}`);
      await (await open(probe, "wx", 0o600)).close();
      await rm(probe, { force: true });
    } catch (error) {
      return {
        dir: this.directory,
        writable: false,
        snapshotKeyOk: false,
        uncertain: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const uncertain: string[] = [];
    let readable = true;
    for (const file of await readdir(this.directory)) {
      if (!file.endsWith(".json")) continue;
      try {
        const entry = JSON.parse(await readFile(join(this.directory, file), "utf8")) as JournalEntry;
        // После восстановления ключ и проба могут быть новыми, а часть записей — со старого тома.
        // Сначала проверяем сами снимки. Не создаём новый ключ взамен утраченного при диагностике.
        if (readable) {
          try {
            if (entry.command || entry.version === 2) await this.command(entry);
            if (entry.catalogReceipt)
              await this.snapshots.read(entry.operationId + "/catalog", entry.catalogReceipt);
          } catch {
            readable = false;
          }
        }
        if (
          entry.state === "executing" ||
          entry.state === "outcome_unknown" ||
          entry.state === "incomplete" ||
          pendingSteps(entry)
        )
          uncertain.push(entry.operationId);
      } catch {
        uncertain.push(file.slice(0, -".json".length));
      }
    }
    return {
      dir: this.directory,
      writable: true,
      snapshotKeyOk: readable && (await this.snapshots.healthy()),
      uncertain,
    };
  }

  // У записи без шага номенклатуры такой шаг позже появиться не может. Активные записи
  // перечитываем и после перезапуска, в том числе когда сам POST ЭДВС уже завершён.
  private readonly withoutEdvsCatalog = new Set<string>();

  async edvsCatalogFor(ref: string): Promise<JournalEntry[]> {
    let files: string[];
    try {
      files = await readdir(this.directory);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return [];
      throw error;
    }
    const ids = files
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5))
      .filter((id) => OPERATION_ID_RE.test(id) && !this.withoutEdvsCatalog.has(id));
    const found: JournalEntry[] = [];
    for (let i = 0; i < ids.length; i += 32) {
      const entries = await Promise.all(ids.slice(i, i + 32).map((id) => this.scanEntry(id)));
      for (const entry of entries) {
        if (!entry) continue;
        if (!entry.edvsCatalog?.length) this.withoutEdvsCatalog.add(entry.operationId);
        else if (
          sameRef(entry.refKey, ref) &&
          (!entry.result?.Ref_Key || sameRef(entry.result.Ref_Key, ref)) &&
          entry.state !== "prepared" &&
          entry.state !== "rejected"
        )
          found.push(entry);
      }
    }
    return found;
  }

  /** Ref_Key, назначенный операции при предпросмотре (у старых записей и правок строк — нет). */
  async refKeyOf(operationId: string): Promise<string | undefined> {
    return (await this.lookup(operationId))?.refKey;
  }

  /** Сохраняем шаг до сетевого запроса, включая хеши для отложенной проверки. */
  async setStep(id: string, name: string, state: OperationState, check?: OperationCheck) {
    const update = (entry: JournalEntry) => {
      const step = entry.operationSteps?.find((s) => s.name === name);
      if (!step) throw new InputError("Шаг не был согласован в предпросмотре. Сверьте операцию в 1С.");
      step.state = state;
      if (state === "executing") entry.check = check;
      if (state === "succeeded") step.savedRef = entry.check?.ref ?? entry.result?.Ref_Key;
      if (state === "succeeded" || state === "rejected") entry.check = undefined;
      return entry;
    };
    return state === "executing" ? this.afterInspections(id, update) : this.transition(id, update);
  }

  async recordReview(operationId: string, review: WriteReport) {
    const conflict = reviewConflict(review);
    const { catalogUpdates, ...summary } = review;
    const catalogReceipt =
      catalogUpdates && (await this.snapshots.seal(operationId + "/catalog", catalogUpdates));
    await this.transition(
      operationId,
      (entry) => ({
        ...entry,
        ...(catalogReceipt ? { catalogReceipt } : {}),
        review: summary,
        state:
          conflict ??
          (review.outcome === "incomplete" || (review.outcome === "applied" && review.incomplete)
            ? "incomplete"
            : "outcome_unknown"),
      }),
      review,
    );
    if (conflict) WriteOperationJournal.sent.delete(this.namespace + "/" + operationId);
  }

  /** Запись журнала по id (undefined — такой операции нет); для инструмента статуса. */
  async lookup(operationId: string): Promise<JournalEntry | undefined> {
    this.validateOperationId(operationId);
    try {
      return await this.read(operationId);
    } catch (error) {
      if (error instanceof InputError && error.message.includes("не найден в локальном журнале"))
        return undefined;
      throw error;
    }
  }

  /**
   * Результат неизвестной операции выяснен сверкой с 1С (объект найден по метке):
   * фиксируем успех, чтобы повторное подтверждение вернуло ссылку, а не блокировалось.
   */
  async reconcile(operationId: string, result: ODataEntity, edvsCatalogComplete = false): Promise<void> {
    await this.transition(operationId, async (entry) => {
      if (entry.state === "succeeded" && !(edvsCatalogComplete && entry.edvsCatalog)) return entry;
      if (edvsCatalogComplete && entry.edvsCatalog) {
        const command = await this.command(entry);
        delete entry.edvsCatalog;
        if (command) entry.command = await this.snapshots.seal(this.label(entry), command);
      }
      return { ...entry, review: undefined, state: "succeeded", ...recordedResult(entry, result) };
    });
    WriteOperationJournal.sent.delete(this.namespace + "/" + operationId);
    await rm(this.lockPath(operationId), { force: true }).catch(() => undefined);
  }

  /**
   * Сверка показала, что запись до 1С не дошла (документ в исходном состоянии):
   * операция закрывается как неприменённая, повтор по этому id запрещён — нужен новый предпросмотр.
   */
  async markNotApplied(operationId: string): Promise<void> {
    await this.transition(operationId, (entry) => {
      if (entry.state === "succeeded" || entry.state === "rejected") return entry;
      return { ...entry, state: "rejected", errorKind: "not_applied" };
    });
    WriteOperationJournal.sent.delete(this.namespace + "/" + operationId);
    await rm(this.lockPath(operationId), { force: true }).catch(() => undefined);
  }

  /**
   * Состояние операции для подтверждения с этим operationId — до того, как инструмент
   * заново прочитает 1С: успешную возвращает сразу, неизвестную/отклонённую — ошибкой.
   * undefined — подтверждение ещё не выполнялось (или операции нет в журнале).
   */
  async settled(
    operationId: string,
    requestHash: string,
    known?: JournalEntry,
  ): Promise<{ entitySet: string; result: Record<string, string>; problem?: string } | undefined> {
    const entry = known ?? (await this.lookup(operationId));
    if (!entry || entry.state === "prepared") return undefined;
    if (entry.database !== this.database || entry.requestHash !== requestHash) {
      throw new InputError(
        `Данные, объект или база не совпадают с dry-run для operationId ${operationId}. Выполните новый предпросмотр.`,
      );
    }
    this.resultForExisting(entry); // неизвестный/отклонённый исход — ошибкой
    return {
      entitySet: entry.entitySet,
      result: entry.result ?? {},
      ...(entry.problem ? { problem: entry.problem } : {}),
    };
  }

  private resultForExisting<T extends ODataEntity>(entry: JournalEntry): T | undefined {
    const review = entry.review ?? pendingSteps(entry);
    if (review)
      throw new WriteReview(review, {
        operationSteps: entry.operationSteps,
        operationId: entry.operationId,
        replayed: true,
        ...(entry.refKey && entry.result?.Ref_Key
          ? { savedRef: entry.result.Ref_Key, incomplete: true }
          : {}),
      });
    if (entry.state === "succeeded") {
      return { ...(entry.result ?? {}), _operation_replayed: true } as unknown as T;
    }
    if (entry.state === "rejected" && entry.errorKind === "not_applied") {
      throw new InputError(
        `Операция operationId ${entry.operationId} не была применена (сверено с документом в 1С). Выполните новый предпросмотр с новым operationId.`,
      );
    }
    if (entry.state === "rejected") {
      throw new InputError(
        `Попытка записи operationId ${entry.operationId} ранее была отклонена. Исправьте данные, выполните новый dry-run и подтвердите новый operationId.`,
      );
    }
    if (entry.state === "executing" || entry.state === "outcome_unknown") {
      throw this.unknownResult(entry.operationId);
    }
    return undefined;
  }

  assertMatches(
    entry: JournalEntry,
    entitySet: string,
    payload: Record<string, unknown>,
    requestHash: string,
  ): void {
    this.assertCurrent(entry);
    if (entry.database !== this.database) {
      throw new InputError("operationId создан для другой базы 1С.");
    }
    if (
      entry.entitySet !== entitySet ||
      entry.payloadHash !== this.payloadHash(entitySet, payload) ||
      entry.requestHash !== requestHash
    ) {
      throw new InputError(
        `Данные, объект или база не совпадают с dry-run для operationId ${entry.operationId}. Выполните новый предпросмотр.`,
      );
    }
  }

  private async read(operationId: string): Promise<JournalEntry> {
    let text: string;
    try {
      text = await readFile(this.recordPath(operationId), "utf8");
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        throw new InputError(
          `operationId ${operationId} не найден в локальном журнале. Сначала выполните новый dry-run.`,
        );
      }
      throw error;
    }
    try {
      const entry = JSON.parse(text) as JournalEntry;
      if ((entry.version !== 1 && entry.version !== 2) || entry.operationId !== operationId || !entry.state)
        throw new Error("invalid entry");
      if (
        entry.state === "rejected" &&
        (entry.errorKind === "rate_limit" || entry.errorKind === "not_forwarded") &&
        Object.values(importEntities).includes(entry.entitySet)
      ) {
        // Старый формат не сохранял доказательство, что в 1С не ушёл именно запрос.
        return { ...entry, state: "outcome_unknown" };
      }
      return entry;
    } catch {
      throw new InputError(
        `Запись operationId ${operationId} в локальном журнале повреждена. Повторная отправка заблокирована. Сверьте запись в 1С перед новым предпросмотром.`,
      );
    }
  }

  private async writeNew(path: string, entry: JournalEntry): Promise<void> {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(entry), "utf8");
      await handle.sync();
    } catch (error) {
      await rm(path, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await handle.close();
    }
  }

  // Если GET статуса уже начался в этом сервисе, учитываем его результат и в ответе
  // исполнителя. Ожидание идёт вне файловой блокировки, иначе сверка не сможет завершиться.
  async inspect<T>(id: string, work: () => Promise<T>): Promise<T> {
    const key = this.recordPath(id);
    // После начала фиксации новые запросы читают уже её результат.
    const committing = WriteOperationJournal.committing;
    while (committing.has(key)) await committing.get(key);
    const active = WriteOperationJournal.inspections;
    const checks = active.get(key) ?? new Set<Promise<void>>();
    active.set(key, checks);
    let finish!: () => void;
    const check = new Promise<void>((resolve) => {
      finish = resolve;
    });
    checks.add(check);
    try {
      return await work();
    } finally {
      finish();
      checks.delete(check);
      if (!checks.size) active.delete(key);
    }
  }

  /** Исполнитель закрывает приём сверок на время перехода. Иначе ещё один GET
   * может прочитать executing между ожиданием предыдущих проверок и rename. */
  private async afterInspections(
    id: string,
    update: (entry: JournalEntry) => JournalEntry,
    review?: WriteReport,
  ) {
    const key = this.recordPath(id);
    const committing = WriteOperationJournal.committing;
    if (committing.has(key)) throw this.unknownResult(id);
    let release!: () => void;
    committing.set(
      key,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    try {
      const checks = WriteOperationJournal.inspections.get(key);
      if (checks) await Promise.all(checks);
      return await this.transition(id, update, review);
    } finally {
      committing.delete(key);
      release();
    }
  }

  // Блокировка отправки живёт весь HTTP-запрос. Для изменения записи нужна
  // отдельная короткая блокировка, общая для исполнителя и сверки на одном томе.
  private async transition(
    id: string,
    update: (current: JournalEntry) => JournalEntry | Promise<JournalEntry>,
    incoming?: WriteReport,
  ): Promise<JournalEntry> {
    this.validateOperationId(id);
    const path = this.recordPath(id) + ".update.tmp";
    let lock;
    for (let attempt = 0; !lock; attempt++) {
      try {
        lock = await open(path, "wx", 0o600);
      } catch (error) {
        if (!isNodeError(error, "EEXIST") || attempt >= 200) throw this.unknownResult(id, error);
        await delay(10);
      }
    }
    try {
      const current = await this.read(id);
      if (hasMismatch(current.review) && (reviewConflict(current.review) || !reviewConflict(incoming))) {
        throw new WriteReview(current.review!, {
          operationId: id,
          status: current.state,
          operationSteps: current.operationSteps,
          ...(current.result?.Ref_Key ? { savedRef: current.result.Ref_Key, incomplete: true } : {}),
        });
      }
      const next = await update(current);
      next.updatedAt = new Date().toISOString();
      await this.replace(next);
      return next;
    } finally {
      await lock.close();
      await rm(path, { force: true });
    }
  }

  private async replace(entry: JournalEntry): Promise<void> {
    const path = this.recordPath(entry.operationId);
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(entry), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      if (
        entry.state === "succeeded" &&
        entry.series &&
        entry.agreedFingerprint &&
        entry.refKey &&
        sameRef(entry.result?.Ref_Key, entry.refKey)
      ) {
        // Первый согласованный снимок неизменен. Журнал подтверждений и резерв номера живут своим сроком.
        await link(temporaryPath, this.approvalPath(entry.refKey)).catch((error: unknown) => {
          if (!isNodeError(error, "EEXIST")) throw error;
        });
      }
      await rename(temporaryPath, path);
      const directoryHandle = await open(dirname(path), "r").catch(() => undefined);
      if (directoryHandle) {
        try {
          await directoryHandle.sync().catch(() => undefined);
        } finally {
          await directoryHandle.close();
        }
      }
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Раз в час чистит каталог журнала:
   *  - завершённые/отклонённые/непотверждённые записи старше 90 дней;
   *  - записи с неизвестным исходом — только через год (раньше нельзя: удаление разрешило бы опасный повтор);
   *  - «осиротевшие» .lock (записи нет, она завершена, либо подтверждение так и не отправлялось > суток);
   *  - зависшие .tmp старше суток.
   */
  private async pruneExpired(): Promise<void> {
    const now = Date.now();
    if (now - this.lastPrunedAt < PRUNE_INTERVAL_MS) return;
    this.lastPrunedAt = now;
    let files: string[];
    try {
      files = await readdir(this.directory);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      throw error;
    }
    const remove = (name: string) => rm(join(this.directory, name), { force: true }).catch(() => undefined);
    const ageOf = async (name: string): Promise<number> => {
      try {
        return now - (await stat(join(this.directory, name))).mtimeMs;
      } catch {
        return 0;
      }
    };
    const states = new Map<string, OperationState | undefined>();
    await Promise.all(
      files
        .filter((file) => file.endsWith(".json"))
        .map(async (file) => {
          const id = file.slice(0, -".json".length);
          try {
            const entry = JSON.parse(await readFile(join(this.directory, file), "utf8")) as JournalEntry;
            const age = now - Date.parse(entry.updatedAt);
            const uncertain =
              entry.state === "executing" ||
              entry.state === "outcome_unknown" ||
              entry.state === "incomplete" ||
              !!pendingSteps(entry);
            if (
              !(uncertain && entry.series) &&
              !(entry.edvsCatalog?.length && (uncertain || entry.state === "succeeded")) &&
              age > (uncertain ? UNCERTAIN_RETENTION_MS : TERMINAL_RETENTION_MS)
            ) {
              await remove(file);
              this.withoutEdvsCatalog.delete(id);
              await remove(`${id}.lock`);
              return;
            }
            states.set(id, entry.state);
          } catch {
            // Нечитаемые записи не трогаем: удаление могло бы сделать повтор небезопасным.
            states.set(id, "outcome_unknown");
          }
        }),
    );
    await Promise.all(
      files.map(async (file) => {
        if (file.endsWith(".latest") || file.endsWith(".batch")) {
          if ((await ageOf(file)) > TERMINAL_RETENTION_MS) {
            const id = await readFile(join(this.directory, file), "utf8").catch(() => undefined);
            if (id && !states.has(id)) await remove(file);
          }
        } else if (file.endsWith(".tmp")) {
          if ((await ageOf(file)) > STALE_FILE_MS) await remove(file);
        } else if (file.endsWith(".lock")) {
          const state = states.get(file.slice(0, -".lock".length));
          const age = await ageOf(file);
          const done = state === undefined || state === "succeeded" || state === "rejected";
          // prepared + старый lock: процесс упал до отправки (состояние «executing» пишется до POST).
          if ((done && age > PRUNE_INTERVAL_MS) || (state === "prepared" && age > STALE_FILE_MS)) {
            await remove(file);
          }
        }
      }),
    );
  }

  private recordPath(operationId: string): string {
    return join(this.directory, `${operationId}.json`);
  }

  private lockPath(operationId: string): string {
    return join(this.directory, `${operationId}.lock`);
  }

  private payloadHash(entitySet: string, payload: Record<string, unknown>): string {
    return createHash("sha256")
      .update(JSON.stringify([entitySet, canonicalize(payload)]))
      .digest("hex");
  }

  private validateOperationId(operationId: string): void {
    if (!OPERATION_ID_RE.test(operationId))
      throw new InputError("operationId должен быть UUID из предпросмотра.");
  }

  private unknownResult(operationId: string, cause?: unknown): ODataError {
    // Недоступность площадки (502/503/504, страница «сервис недоступен») — с её текстом: бухгалтеру важно, что это сбой 1cfresh.
    const reason =
      cause instanceof ODataError
        ? cause.kind === "unavailable"
          ? ` (${cause.kind}: ${cause.message})`
          : ` (${cause.kind})`
        : "";
    return new UncertainWrite(
      operationId,
      `Результат записи operationId ${operationId} неизвестен${reason}. Автоматического повтора нет. ` +
        "Уточните исход через write.operation.status по указанному operationId.",
      cause,
    );
  }
}

/** Успех основного POST не подтверждает, что завершены зависимые шаги. */
export function pendingSteps(
  entry: JournalEntry,
  savedRef = entry.result?.Ref_Key ??
    entry.operationSteps?.find((s) => s.state === "succeeded" && s.savedRef)?.savedRef,
): WriteReport | undefined {
  if (!savedRef || !entry.operationSteps?.some((s) => s.state !== "succeeded")) return;
  return {
    outcome: "incomplete",
    incomplete: true,
    savedRef,
    operationSteps: entry.operationSteps,
    problem: "Объект сохранён. Выполнены не все согласованные шаги. Сверьте их в 1С.",
  };
}

export function hasMismatch(report?: WriteReport) {
  return !!(
    reviewConflict(report) ||
    report?.notVerified?.length ||
    // Сразу после обрыва чтение может вернуть ещё прежнюю версию до записи.
    (report?.differingFields?.length &&
      !(
        report.outcome === "outcome_unknown" &&
        report.dataVersionBefore &&
        report.dataVersionBefore === report.dataVersionAfter
      )) ||
    (report?.outcome === "applied" && report.incomplete)
  );
}

function reviewConflict(report?: WriteReport) {
  const outcome = report?.outcome;
  return outcome === "creation_conflict" || outcome === "applied_with_conflict" ? outcome : undefined;
}

export class WriteNotSent extends Error {}

export const receiptContractKey = (ref: unknown, number: unknown) =>
  keyHash([
    guidOf(String(ref)),
    String(number ?? "")
      .trim()
      .replace(/^№\s*/, "")
      .toLowerCase(),
  ]);

export const keyHash = (key: string[]) => createHash("sha256").update(JSON.stringify(key)).digest("hex");

// UUIDv8 из естественного ключа. Две установки получают тот же уникальный первичный ключ 1С.
function naturalRef(hash: string): string {
  const bytes = Buffer.from(hash.slice(0, 32), "hex");
  bytes[6] = (bytes[6]! & 15) | 128;
  bytes[8] = (bytes[8]! & 63) | 128;
  const h = bytes.toString("hex");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join("-");
}

export function canRetryUnsent(entry: JournalEntry) {
  return !!entry.importKey && entry.state === "rejected" && entry.errorKind === "request_not_forwarded";
}

function isDefinitiveRejection(error: unknown): boolean {
  return (
    error instanceof ODataError &&
    (error.notForwarded || ["auth", "not_found", "bad_request"].includes(error.kind))
  );
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, nested]) => [key, canonicalize(nested)]),
    );
  }
  return value;
}

function agreedSeries(entitySet: string, payload: ODataEntity) {
  return entitySet === "Document_СНТ"
    ? {
        agreedSnt: resultSummary(payload),
        ...(payload.ВидОперации === "Ввоз" && payload.ДокументОснование
          ? { importBasisRef: guidOf(String(payload.ДокументОснование)) }
          : {}),
        series: String(payload.Организация_Key) + "/" + String(payload.Date).slice(0, 4),
      }
    : {};
}

export function resultSummary(result: ODataEntity): Record<string, string> {
  const summary: Record<string, string> = {};
  for (const key of ["Ref_Key", "Code", "Number", "НомерСНТ"] as const) {
    const value = result[key];
    if (typeof value === "string") summary[key] = value;
  }
  if (result.ВидОперации === "Импорт" || result.НомерСНТ) {
    summary.Date = String(result.Date ?? "").slice(0, 10);
    if (result.ВалютаКод) summary.ВалютаКод = String(result.ВалютаКод);
    if (result.СуммаДокумента != null) summary.СуммаДокумента = String(result.СуммаДокумента);
    if (typeof result.Posted === "boolean") summary.Posted = String(result.Posted);
  }
  return summary;
}

export function importDifference(entry: JournalEntry, actual: ODataEntity): string | undefined {
  if (actual.DeletionMark) return "Найденная запись 1С помечена на удаление. Сверьте документ.";
  if (actual._import_problem) return String(actual._import_problem);
  if (
    !entry.agreedFingerprint &&
    (entry.importClaim ||
      entry.agreedSnt ||
      (entry.entitySet === "Document_ПоступлениеТоваровУслуг" && !entry.standardReceipt))
  )
    return "В старой карточке нет согласованных реквизитов для сверки. Проверьте первичку найденного документа в 1С.";
  if (!entry.agreedFingerprint && !entry.agreedSnt) return undefined;
  const agreedNumber = entry.agreedSnt?.НомерСНТ;
  const number = String(actual.НомерСНТ ?? "");
  if (agreedNumber && agreedNumber !== number)
    return (
      "В 1С записана СНТ № " +
      (number || "(не указан)") +
      ". В карточке согласована СНТ № " +
      agreedNumber +
      ". Сверьте документы перед продолжением."
    );
  if (entry.agreedFingerprint && entry.agreedFingerprint !== importFingerprint(entry.entitySet, actual))
    return "Строки или реквизиты найденной записи 1С отличаются от согласованных. Сверьте запись и подтвердите актуальные данные.";
  return undefined;
}
function recordedResult(entry: JournalEntry, actual: ODataEntity) {
  const problem = importDifference(entry, actual);
  return { result: resultSummary(actual), ...(problem ? { problem } : {}) };
}

export function importFactFields(row: ODataEntity) {
  return {
    ...(row.ВалютаКод ? { currency: String(row.ВалютаКод) } : {}),
    ...(row.НомерСНТ ? { sntNumber: String(row.НомерСНТ) } : {}),
    ...(row.Date ? { date: String(row.Date).slice(0, 10) } : {}),
    ...(row.СуммаДокумента != null ? { total: Number(row.СуммаДокумента) } : {}),
    ...(row.Posted != null ? { posted: String(row.Posted) === "true" } : {}),
  };
}

/** Запись стала видна по Ref_Key между поиском по реквизитам и самим POST. */
export class ReconciledImport extends Error {
  constructor(readonly actual: ODataEntity) {
    super("Запись найдена по ссылке в 1С.");
  }
}
