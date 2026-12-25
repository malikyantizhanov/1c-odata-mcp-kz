import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { ProblemError } from "../errors.js";
import { logger } from "../logger.js";
import { WriteSnapshots } from "../odata/write-snapshot.js";
import type { WritePlan, WriteResult } from "./engine.js";
import type { ProblemDetails } from "./problem-details.js";

/**
 * Хранилище операций записи REST `/v1` (PLAN2 PR 1, DECISIONS2 #2, #9, #10).
 *
 * Две реализации одного интерфейса:
 * - `MemoryOperationStore` — в памяти процесса (stdio, тесты, откат `ODATA_REST_OPERATIONS_STORE=memory`);
 * - `FileOperationStore` — файл на операцию в каталоге `ODATA_REST_OPERATIONS_DIR` (в Docker `/data/rest-operations`):
 *   предпросмотр, идущая и завершённая операция переживают перезапуск, повторный confirm не создаёт дубль.
 *
 * Формат файла `op_<uuid>.json` (0600, каталог 0700): открытые поля для индекса и уборки (`v, id, connKey, database,
 * channel, status, kind, resource, objectId, createdAt, updatedAt, expiresAt, confirmedAt, attempts, fingerprint,
 * idemKeyHash, plannedId`) и `sealed` — AES-256-GCM (`WriteSnapshots`, ключ `.snapshot-key` в каталоге) от плана,
 * карточки, результата и ошибки. AAD — все открытые поля: файл нельзя ни переставить, ни подменить статус. Учётных
 * данных 1С, тел запросов и payload в открытом виде на диске нет; Idempotency-Key — только хешем. Байты файла
 * вложения (PLAN2 PR 9) — отдельно, `<id>.blob` (тот же ключ, метка — id): живут, пока операцию можно выполнить, и
 * удаляются после результата, отмены или истечения предпросмотра.
 *
 * Запись атомарна (tmp → fsync → rename → fsync каталога). Переходы состояния — под коротким замком
 * `<id>.update.lock` с перечитыванием файла; выполнение confirm — под замком `<id>.lock` (pid, хост, время): второй
 * процесс на том же томе получает `409 operation_conflict`, брошенный замок (процесс умер или старше 15 мин)
 * перехватывается — операция досверяется как «исход неизвестен».
 *
 * Сроки: предпросмотр — до `expiresAt`, завершённые — `retainMs` (7 дней), неопределённые (`executing`,
 * `outcome_unknown`, `incomplete`, `applied_with_conflict`) — год, как у журнала MCP: удаление разрешило бы опасный
 * повтор. Потолок числа операций — только для завершённых. Нечитаемая запись не удаляется никогда.
 */

export type OperationStatus =
  | "preview"
  | "executing"
  | "applied"
  | "already_applied"
  | "applied_with_conflict"
  | "incomplete"
  | "outcome_unknown"
  | "failed"
  | "cancelled"
  | "expired";

export interface Operation {
  id: string;
  /** Хеш подключения (имя, адрес, логин): операция видна и подтверждается только им. */
  connKey: string;
  database: string;
  channel: "http" | "gateway";
  status: OperationStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  method: string;
  path: string;
  fingerprint: string;
  /** sha256(connKey + Idempotency-Key): сам ключ не хранится. */
  idemKeyHash?: string | undefined;
  plan: WritePlan;
  /** Ref_Key, назначенный создаваемому объекту в предпросмотре. */
  plannedId?: string | undefined;
  /** Основания из того же списка: пока они не записаны, эту операцию не отправляем. */
  dependsOn?: Array<{ operationId: string; plannedId: string }> | undefined;
  /** MCP-инструменты записи, равнозначные этой операции (белый список командного режима). */
  tools: string[];
  /** Неизменная часть ответа: карточка, изменения, payload, право записи. */
  preview: Record<string, unknown>;
  result?: WriteResult | undefined;
  problem?: ProblemDetails | undefined;
  reconciled?: boolean | undefined;
  attempts: number;
  confirmedAt?: number | undefined;
  /** Запись журнала не читается (повреждена, чужой ключ, неизвестная версия): confirm заблокирован. */
  damaged?: string | undefined;
}

export interface StoreOptions {
  /** Срок жизни предпросмотра. */
  previewTtlMs: number;
  /** Сколько хранить завершённую операцию (повторный confirm отдаёт сохранённый результат). */
  retainMs: number;
  /** Сколько хранить операцию с неопределённым исходом. */
  uncertainRetainMs: number;
  /** Потолок числа завершённых операций. */
  max: number;
  /** Окно, в котором тот же запрос без Idempotency-Key возвращает прежний предпросмотр. */
  dedupeMs: number;
  /** Замок выполнения старше этого — брошен (больше дедлайна записи). */
  staleLockMs: number;
  now?: () => number;
}

export interface StoreInfo {
  store: "file" | "memory";
  retainHours: number;
  previewTtlMinutes: number;
}

export interface ExecutionLock {
  /** Замок был брошен другим процессом и перехвачен: исход прежней попытки неизвестен. */
  takenOver: boolean;
  release(): Promise<void>;
}

export interface OperationStore {
  readonly kind: "file" | "memory";
  readonly opts: StoreOptions;
  /** Идущие confirm этого процесса: параллельный confirm ждёт ту же запись. */
  readonly running: Map<string, Promise<void>>;
  now(): number;
  info(): StoreInfo;
  /** Новая операция. Idempotency-Key уже занят (другой запрос, другой процесс) — возвращается прежняя. */
  add(op: Operation): Promise<Operation>;
  /** Актуальное состояние (файл перечитывается); чужое подключение — undefined. */
  get(id: string, connKey: string): Promise<Operation | undefined>;
  byKey(connKey: string, idemKeyHash: string): Promise<Operation | undefined>;
  recentPreview(
    connKey: string,
    fingerprint: string,
    accepts?: (op: Operation) => boolean,
  ): Promise<Operation | undefined>;
  /** Операции подключения, новые первыми: страница и общее число по отбору статусов. */
  list(
    connKey: string,
    statuses: readonly OperationStatus[],
    limit: number,
  ): Promise<{ ops: Operation[]; total: number }>;
  /** Переход состояния под замком: свежая запись → fn (false — без записи) → сохранение. */
  update(id: string, connKey: string, fn: (op: Operation) => boolean | void): Promise<Operation | undefined>;
  /** Сохранить состояние операции (под замком выполнения). */
  save(op: Operation): Promise<void>;
  /** Замок выполнения confirm; занят живым исполнителем — undefined. */
  acquire(id: string): Promise<ExecutionLock | undefined>;
  /**
   * Содержимое файла операции-вложения (PLAN2 PR 9): отдельно от операции, на диске — зашифрованным `<id>.blob`.
   * Нужно, пока операцию можно выполнить (preview, executing, outcome_unknown); после — удаляется (dropBlob и уборка).
   */
  putBlob(id: string, data: Buffer): Promise<void>;
  /** Содержимое файла; нет или не расшифровывается — undefined. */
  getBlob(id: string): Promise<Buffer | undefined>;
  dropBlob(id: string): Promise<void>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Дольше недели карточка не ждёт: за это время меняются курс, остатки и сам документ. */
const MAX_PREVIEW_TTL_MINUTES = (7 * DAY) / MINUTE;

export const DEFAULT_STORE_OPTIONS: Readonly<Omit<StoreOptions, "now">> = {
  previewTtlMs: 30 * MINUTE,
  retainMs: 168 * HOUR,
  uncertainRetainMs: 365 * DAY,
  max: 5_000,
  dedupeMs: 10 * MINUTE,
  staleLockMs: 15 * MINUTE,
};

const withDefaults = (opts: Partial<StoreOptions>): StoreOptions => ({
  ...DEFAULT_STORE_OPTIONS,
  ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)),
});

const UNCERTAIN: ReadonlySet<OperationStatus> = new Set([
  "executing",
  "outcome_unknown",
  "incomplete",
  "applied_with_conflict",
]);

/** Статусы, в которых содержимое файла вложения ещё может уйти в 1С (confirm или повтор после неизвестного исхода). */
const BLOB_NEEDED: ReadonlySet<OperationStatus> = new Set(["preview", "executing", "outcome_unknown"]);

/** Нужен ли ещё файл вложения: операции нет, повреждена, истекла или завершена — нет. */
const blobNeeded = (o: Retained | undefined, now: number) =>
  !!o && !o.damaged && BLOB_NEEDED.has(o.status) && !(o.status === "preview" && now > o.expiresAt);

/** Предпросмотр с истёкшим сроком — expired (время перехода — сам срок). */
export function expireIfDue<T extends Pick<Operation, "status" | "expiresAt" | "updatedAt">>(
  op: T,
  now: number,
): T {
  if (op.status === "preview" && now > op.expiresAt) {
    op.status = "expired";
    op.updatedAt = op.expiresAt;
  }
  return op;
}

type Retained = Pick<Operation, "status" | "updatedAt" | "expiresAt"> & { damaged?: string | undefined };

/** Пора ли удалить: предпросмотр — нет; неопределённые — через год; завершённые — через retainMs; нечитаемые — никогда. */
function due(o: Retained, now: number, opts: StoreOptions): boolean {
  if (o.damaged) return false;
  const status = o.status === "preview" && now > o.expiresAt ? "expired" : o.status;
  const updatedAt = status !== o.status ? o.expiresAt : o.updatedAt;
  if (status === "preview") return false;
  return now - updatedAt > (UNCERTAIN.has(status) ? opts.uncertainRetainMs : opts.retainMs);
}

/** Что убрать: просроченные + сверх потолка самые старые завершённые (неопределённые не вытесняются). */
function toDrop<T extends Retained & { id: string }>(all: T[], now: number, opts: StoreOptions): T[] {
  const drop = all.filter((o) => due(o, now, opts));
  const gone = new Set(drop.map((o) => o.id));
  const finished = all
    .filter((o) => !gone.has(o.id) && !o.damaged && o.status !== "preview" && !UNCERTAIN.has(o.status))
    .sort((a, b) => a.updatedAt - b.updatedAt);
  if (finished.length > opts.max) drop.push(...finished.slice(0, finished.length - opts.max));
  return drop;
}

const byNewest = (a: Pick<Operation, "createdAt" | "id">, b: Pick<Operation, "createdAt" | "id">) =>
  b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1);

const infoOf = (kind: "file" | "memory", opts: StoreOptions): StoreInfo => ({
  store: kind,
  retainHours: Math.round((opts.retainMs / HOUR) * 100) / 100,
  previewTtlMinutes: Math.round((opts.previewTtlMs / MINUTE) * 100) / 100,
});

/** Хранилище операций в памяти процесса: перезапуск их стирает. */
export class MemoryOperationStore implements OperationStore {
  readonly kind = "memory" as const;
  readonly opts: StoreOptions;
  readonly running = new Map<string, Promise<void>>();
  private readonly ops = new Map<string, Operation>();
  private readonly keys = new Map<string, string>();
  private readonly held = new Set<string>();
  private readonly blobs = new Map<string, Buffer>();

  constructor(opts: Partial<StoreOptions> = {}) {
    this.opts = withDefaults(opts);
  }

  now(): number {
    return (this.opts.now ?? Date.now)();
  }

  get size(): number {
    return this.ops.size;
  }

  info(): StoreInfo {
    return infoOf(this.kind, this.opts);
  }

  private sweep(): void {
    const now = this.now();
    for (const op of this.ops.values()) expireIfDue(op, now);
    for (const op of toDrop([...this.ops.values()], now, this.opts)) {
      if (op.idemKeyHash) this.keys.delete(op.idemKeyHash);
      this.ops.delete(op.id);
    }
    for (const id of this.blobs.keys()) if (!blobNeeded(this.ops.get(id), now)) this.blobs.delete(id);
  }

  async add(op: Operation): Promise<Operation> {
    if (op.idemKeyHash) {
      const prior = this.ops.get(this.keys.get(op.idemKeyHash) ?? "");
      if (prior) return prior;
      this.keys.set(op.idemKeyHash, op.id);
    }
    this.ops.set(op.id, op);
    this.sweep();
    return op;
  }

  async get(id: string, connKey: string): Promise<Operation | undefined> {
    this.sweep();
    const op = this.ops.get(id);
    return op && op.connKey === connKey ? op : undefined;
  }

  async byKey(connKey: string, idemKeyHash: string): Promise<Operation | undefined> {
    const id = this.keys.get(idemKeyHash);
    return id ? this.get(id, connKey) : undefined;
  }

  async recentPreview(
    connKey: string,
    fingerprint: string,
    accepts: (op: Operation) => boolean = () => true,
  ): Promise<Operation | undefined> {
    this.sweep();
    const now = this.now();
    return [...this.ops.values()].find(
      (o) =>
        o.connKey === connKey &&
        o.fingerprint === fingerprint &&
        o.status === "preview" &&
        !o.idemKeyHash &&
        now - o.createdAt <= this.opts.dedupeMs &&
        accepts(o),
    );
  }

  async list(connKey: string, statuses: readonly OperationStatus[], limit: number) {
    this.sweep();
    const all = [...this.ops.values()]
      .filter((o) => o.connKey === connKey && (!statuses.length || statuses.includes(o.status)))
      .sort(byNewest);
    return { ops: all.slice(0, limit), total: all.length };
  }

  async update(id: string, connKey: string, fn: (op: Operation) => boolean | void) {
    const op = await this.get(id, connKey);
    if (op) fn(op);
    return op;
  }

  async save(op: Operation): Promise<void> {
    this.ops.set(op.id, op);
  }

  async acquire(id: string): Promise<ExecutionLock | undefined> {
    if (this.held.has(id)) return undefined;
    this.held.add(id);
    return { takenOver: false, release: async () => void this.held.delete(id) };
  }

  async putBlob(id: string, data: Buffer): Promise<void> {
    this.blobs.set(id, Buffer.from(data));
  }

  async getBlob(id: string): Promise<Buffer | undefined> {
    return this.blobs.get(id);
  }

  async dropBlob(id: string): Promise<void> {
    this.blobs.delete(id);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Журнал на диске

const RECORD_VERSION = 1;
const RECORD = /^(op_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
const OPERATION_ID = /^op_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UPDATE_LOCK_STALE_MS = 30_000;
const TMP_STALE_MS = DAY;
/** Идентификатор этого запуска процесса: замок с тем же pid, но другим запуском, оставлен прежним процессом. */
const PROCESS_RUN = randomUUID();

interface OpenRecord {
  v: number;
  id: string;
  connKey: string;
  database: string;
  channel: "http" | "gateway";
  status: OperationStatus;
  kind: WritePlan["kind"];
  resource: string;
  objectId: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  confirmedAt: string | null;
  attempts: number;
  fingerprint: string;
  idemKeyHash: string | null;
  plannedId: string | null;
}

interface SealedPart {
  method: string;
  path: string;
  plan: WritePlan;
  tools: string[];
  preview: Record<string, unknown>;
  result?: WriteResult | undefined;
  problem?: ProblemDetails | undefined;
  reconciled?: boolean | undefined;
  dependsOn?: Operation["dependsOn"];
}

/** Строка индекса в памяти: открытые поля (для поиска, уборки и списка без расшифровки). */
interface IndexEntry extends Retained {
  id: string;
  connKey: string;
  createdAt: number;
  fingerprint: string;
  idemKeyHash?: string | undefined;
}

interface LockInfo {
  pid: number;
  host: string;
  run: string;
  at: number;
}

export interface RestoreReport {
  dir: string;
  loaded: number;
  /** `executing` без живого исполнителя → `outcome_unknown` (повторный confirm досверит). */
  recovered: number;
  /** Файлы операций, которые не удалось прочитать (не удаляются; confirm по ним заблокирован). */
  unreadable: string[];
  outcomeUnknown: Array<{ operationId: string; plannedId?: string; resource: string; database: string }>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (v: unknown) => (typeof v === "string" ? Date.parse(v) : NaN);
const isErrno = (e: unknown, code: string) => (e as NodeJS.ErrnoException | undefined)?.code === code;
const delay = (t: number) => new Promise((r) => setTimeout(r, t));

/** Открытые поля в фиксированном порядке — и для файла, и для AAD. */
function openOf(op: Operation): OpenRecord {
  return {
    v: RECORD_VERSION,
    id: op.id,
    connKey: op.connKey,
    database: op.database,
    channel: op.channel,
    status: op.status,
    kind: op.plan.kind,
    resource: op.plan.resource,
    objectId: op.plan.id ?? null,
    createdAt: iso(op.createdAt),
    updatedAt: iso(op.updatedAt),
    expiresAt: iso(op.expiresAt),
    confirmedAt: op.confirmedAt === undefined ? null : iso(op.confirmedAt),
    attempts: op.attempts,
    fingerprint: op.fingerprint,
    idemKeyHash: op.idemKeyHash ?? null,
    plannedId: op.plannedId ?? null,
  };
}

/** Разбор открытых полей файла; неизвестная версия или битые поля — undefined. */
function parseOpen(raw: unknown): OpenRecord | undefined {
  const r = raw as Partial<OpenRecord> | null;
  if (!r || typeof r !== "object" || r.v !== RECORD_VERSION) return undefined;
  const strings = [
    "id",
    "connKey",
    "database",
    "channel",
    "status",
    "kind",
    "resource",
    "fingerprint",
  ] as const;
  if (strings.some((k) => typeof r[k] !== "string")) return undefined;
  if ([r.createdAt, r.updatedAt, r.expiresAt].some((t) => isNaN(ms(t)))) return undefined;
  if (typeof r.attempts !== "number") return undefined;
  return {
    v: r.v,
    id: r.id!,
    connKey: r.connKey!,
    database: r.database!,
    channel: r.channel!,
    status: r.status!,
    kind: r.kind!,
    resource: r.resource!,
    objectId: typeof r.objectId === "string" ? r.objectId : null,
    createdAt: r.createdAt!,
    updatedAt: r.updatedAt!,
    expiresAt: r.expiresAt!,
    confirmedAt: typeof r.confirmedAt === "string" ? r.confirmedAt : null,
    attempts: r.attempts,
    fingerprint: r.fingerprint!,
    idemKeyHash: typeof r.idemKeyHash === "string" ? r.idemKeyHash : null,
    plannedId: typeof r.plannedId === "string" ? r.plannedId : null,
  };
}

const sealLabel = (open: OpenRecord) => "rest-operation\n" + JSON.stringify(open);
const blobLabel = (id: string) => "rest-operation-blob\n" + id;
const BLOB = /^(op_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.blob$/;

function entryOf(open: OpenRecord, damaged?: string): IndexEntry {
  return {
    id: open.id,
    connKey: open.connKey,
    status: open.status,
    createdAt: ms(open.createdAt),
    updatedAt: ms(open.updatedAt),
    expiresAt: ms(open.expiresAt),
    fingerprint: open.fingerprint,
    ...(open.idemKeyHash ? { idemKeyHash: open.idemKeyHash } : {}),
    ...(damaged ? { damaged } : {}),
  };
}

/**
 * Операция, запись которой не читается: видна по id со статусом outcome_unknown, confirm и cancel заблокированы.
 * Что известно из открытых полей (ресурс, вид, plannedId, объект) — в карточке для сверки с 1С.
 */
function damagedOperation(id: string, connKey: string, reason: string, open?: OpenRecord): Operation {
  const resource = open?.resource ?? "";
  const kind = open?.kind ?? "create";
  const at = open ? ms(open.updatedAt) : 0;
  return {
    id,
    connKey,
    database: open?.database ?? "",
    channel: open?.channel ?? "http",
    status: "outcome_unknown",
    createdAt: open ? ms(open.createdAt) : at,
    updatedAt: at,
    expiresAt: open ? ms(open.expiresAt) : at,
    method: "",
    path: "",
    fingerprint: open?.fingerprint ?? "",
    plan: {
      kind,
      resource,
      path: "",
      entitySet: "",
      ...(open?.objectId ? { id: open.objectId } : {}),
      steps: [],
      notes: [],
      warnings: [],
      writable: false,
    },
    ...(open?.plannedId ? { plannedId: open.plannedId } : {}),
    tools: [],
    preview: {
      ...(resource ? { resource } : {}),
      kind,
      ...(open?.objectId ? { id: open.objectId } : {}),
      ...(open?.plannedId ? { plannedId: open.plannedId } : {}),
    },
    attempts: open?.attempts ?? 0,
    damaged: reason,
  };
}

type ReadOutcome =
  | { kind: "missing" }
  | { kind: "ok"; open: OpenRecord; sealed: string }
  | { kind: "damaged"; reason: string; open?: OpenRecord | undefined };

/** Журнал операций REST на диске (см. шапку модуля). */
export class FileOperationStore implements OperationStore {
  readonly kind = "file" as const;
  readonly opts: StoreOptions;
  readonly running = new Map<string, Promise<void>>();
  readonly dir: string;
  private readonly snapshots: WriteSnapshots;
  private readonly index = new Map<string, IndexEntry>();
  private ready?: Promise<RestoreReport>;
  private timer?: NodeJS.Timeout | undefined;

  constructor(dir: string, opts: Partial<StoreOptions> = {}) {
    this.dir = dir;
    this.opts = withDefaults(opts);
    this.snapshots = new WriteSnapshots(dir);
  }

  now(): number {
    return (this.opts.now ?? Date.now)();
  }

  info(): StoreInfo {
    return infoOf(this.kind, this.opts);
  }

  /** Открыть каталог: проверка записи, загрузка индекса, executing → outcome_unknown, уборка, часовой таймер. */
  init(): Promise<RestoreReport> {
    this.ready ??= this.load();
    return this.ready;
  }

  /** Остановить часовую уборку (тесты; в процессе таймер и так не держит выход). */
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  private async load(): Promise<RestoreReport> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700).catch(() => undefined);
    // Каталог должен принимать запись сейчас, а не при первом confirm.
    const probe = this.path(`.write-probe-${randomUUID()}`);
    const handle = await open(probe, "wx", 0o600);
    try {
      await handle.writeFile("ok");
      await handle.sync();
    } finally {
      await handle.close();
      await rm(probe, { force: true });
    }
    const report: RestoreReport = {
      dir: this.dir,
      loaded: 0,
      recovered: 0,
      unreadable: [],
      outcomeUnknown: [],
    };
    for (const name of await readdir(this.dir)) {
      const id = RECORD.exec(name)?.[1];
      if (!id) continue;
      const rec = await this.readRecord(id);
      if (rec.kind === "missing") continue;
      if (rec.kind === "damaged") {
        report.unreadable.push(id);
        if (rec.open) this.index.set(id, entryOf(rec.open, rec.reason));
        continue;
      }
      report.loaded += 1;
      this.index.set(id, entryOf(rec.open));
    }
    for (const entry of [...this.index.values()]) {
      if (entry.damaged || entry.status !== "executing") continue;
      if (await this.lockHeld(entry.id)) continue;
      const op = await this.updateLoaded(entry.id, entry.connKey, (o) => {
        if (o.status !== "executing") return false;
        o.status = "outcome_unknown";
        o.updatedAt = this.now();
      });
      await rm(this.path(`${entry.id}.lock`), { force: true });
      if (op?.status === "outcome_unknown" && !op.damaged) report.recovered += 1;
    }
    for (const entry of this.index.values()) {
      if (entry.damaged || entry.status !== "outcome_unknown") continue;
      const op = await this.getLoaded(entry.id, entry.connKey);
      if (op && !op.damaged)
        report.outcomeUnknown.push({
          operationId: op.id,
          ...(op.plannedId ? { plannedId: op.plannedId } : {}),
          resource: op.plan.resource,
          database: op.database,
        });
    }
    await this.sweep(true);
    this.timer = setInterval(() => {
      this.sweep(true).catch((e: unknown) =>
        logger.warn({ err: (e as Error).message, dir: this.dir }, "rest operations sweep failed"),
      );
    }, HOUR);
    this.timer.unref();
    return report;
  }

  private async readRecord(id: string): Promise<ReadOutcome> {
    let text: string;
    try {
      text = await readFile(this.path(`${id}.json`), "utf8");
    } catch (e) {
      if (isErrno(e, "ENOENT")) return { kind: "missing" };
      return { kind: "damaged", reason: "файл не читается" };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { kind: "damaged", reason: "файл повреждён (не JSON)" };
    }
    const open = parseOpen(raw);
    if (!open || open.id !== id) {
      const v = (raw as { v?: unknown } | null)?.v;
      return {
        kind: "damaged",
        reason:
          v !== RECORD_VERSION ? `неизвестная версия записи (${String(v)})` : "повреждены открытые поля",
      };
    }
    const sealed = (raw as { sealed?: unknown }).sealed;
    if (typeof sealed !== "string") return { kind: "damaged", reason: "нет зашифрованной части", open };
    return { kind: "ok", open, sealed };
  }

  private async decode(id: string, connKey: string, rec: ReadOutcome): Promise<Operation | undefined> {
    if (rec.kind === "missing") return undefined;
    if (rec.kind === "damaged") {
      if (rec.open && rec.open.connKey !== connKey) return undefined;
      // Чей файл — неизвестно (открытые поля не читаются): id случаен, знает его только получивший предпросмотр.
      return damagedOperation(id, connKey, rec.reason, rec.open);
    }
    if (rec.open.connKey !== connKey) return undefined;
    let part: SealedPart;
    try {
      part = await this.snapshots.read<SealedPart>(sealLabel(rec.open), rec.sealed);
    } catch {
      return damagedOperation(
        id,
        connKey,
        "запись не расшифровывается (ключ журнала другой или файл изменён)",
        rec.open,
      );
    }
    const o = rec.open;
    return {
      id: o.id,
      connKey: o.connKey,
      database: o.database,
      channel: o.channel,
      status: o.status,
      createdAt: ms(o.createdAt),
      updatedAt: ms(o.updatedAt),
      expiresAt: ms(o.expiresAt),
      method: part.method,
      path: part.path,
      fingerprint: o.fingerprint,
      ...(o.idemKeyHash ? { idemKeyHash: o.idemKeyHash } : {}),
      plan: part.plan,
      ...(o.plannedId ? { plannedId: o.plannedId } : {}),
      tools: part.tools,
      preview: part.preview,
      ...(part.result ? { result: part.result } : {}),
      ...(part.problem ? { problem: part.problem } : {}),
      ...(part.reconciled ? { reconciled: true } : {}),
      ...(part.dependsOn?.length ? { dependsOn: part.dependsOn } : {}),
      attempts: o.attempts,
      ...(o.confirmedAt ? { confirmedAt: ms(o.confirmedAt) } : {}),
    };
  }

  private async write(op: Operation): Promise<void> {
    if (op.damaged) throw new Error(`запись операции ${op.id} повреждена — не перезаписываем`);
    const open = openOf(op);
    const part: SealedPart = {
      method: op.method,
      path: op.path,
      plan: op.plan,
      tools: op.tools,
      preview: op.preview,
      ...(op.result ? { result: op.result } : {}),
      ...(op.problem ? { problem: op.problem } : {}),
      ...(op.reconciled ? { reconciled: true } : {}),
      ...(op.dependsOn?.length ? { dependsOn: op.dependsOn } : {}),
    };
    const sealed = await this.snapshots.seal(sealLabel(open), part);
    await this.writeAtomic(`${op.id}.json`, JSON.stringify({ ...open, sealed }));
    this.index.set(op.id, entryOf(open));
  }

  private async writeAtomic(name: string, data: string): Promise<void> {
    const target = this.path(name);
    const tmp = `${target}.${randomUUID()}.tmp`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(data, "utf8");
      await handle.sync();
    } catch (e) {
      await handle.close();
      await rm(tmp, { force: true });
      throw e;
    }
    await handle.close();
    try {
      await rename(tmp, target);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    const dirHandle = await open(this.dir, "r").catch(() => undefined);
    if (dirHandle)
      try {
        await dirHandle.sync().catch(() => undefined);
      } finally {
        await dirHandle.close();
      }
  }

  /** Короткий замок перехода состояния (общий для процессов на одном томе). */
  private async withUpdateLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const lockPath = this.path(`${id}.update.lock`);
    let handle;
    for (let attempt = 0; !handle; attempt++) {
      try {
        handle = await open(lockPath, "wx", 0o600);
      } catch (e) {
        if (!isErrno(e, "EEXIST")) throw e;
        const age = await stat(lockPath).then(
          (s) => Date.now() - s.mtimeMs,
          () => 0,
        );
        if (age > UPDATE_LOCK_STALE_MS) await rm(lockPath, { force: true });
        else if (attempt >= 300)
          throw new ProblemError({
            code: "operation_conflict",
            what: `Операция ${id} сейчас меняется другим запросом.`,
            hint: `Повторите позже; состояние — GET /v1/operations/${id}.`,
            status: 409,
          });
        else await delay(10);
      }
    }
    try {
      return await work();
    } finally {
      await handle.close();
      await rm(lockPath, { force: true });
    }
  }

  private async readLock(id: string): Promise<LockInfo | undefined | null> {
    try {
      const info = JSON.parse(await readFile(this.path(`${id}.lock`), "utf8")) as LockInfo;
      return typeof info?.at === "number" ? info : undefined;
    } catch (e) {
      return isErrno(e, "ENOENT") ? null : undefined;
    }
  }

  /** Брошен ли замок: старше staleLockMs, или на этом хосте его процесса уже нет (перезапуск контейнера). */
  private abandoned(info: LockInfo | undefined): boolean {
    if (!info) return false; // замок пишется прямо сейчас
    if (this.now() - info.at > this.opts.staleLockMs) return true;
    if (info.host !== hostname()) return false;
    if (info.run === PROCESS_RUN) return false;
    if (info.pid === process.pid) return true;
    try {
      process.kill(info.pid, 0);
      return false;
    } catch (e) {
      return isErrno(e, "ESRCH");
    }
  }

  private async lockHeld(id: string): Promise<boolean> {
    const info = await this.readLock(id);
    return info !== null && !this.abandoned(info);
  }

  async acquire(id: string): Promise<ExecutionLock | undefined> {
    await this.init();
    const lockPath = this.path(`${id}.lock`);
    let takenOver = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(lockPath, "wx", 0o600);
        try {
          const info: LockInfo = { pid: process.pid, host: hostname(), run: PROCESS_RUN, at: this.now() };
          await handle.writeFile(JSON.stringify(info));
          await handle.sync();
        } finally {
          await handle.close();
        }
        return { takenOver, release: () => rm(lockPath, { force: true }) };
      } catch (e) {
        if (!isErrno(e, "EEXIST")) throw e;
      }
      const info = await this.readLock(id);
      if (info === null) continue; // освободили между попытками
      if (!this.abandoned(info)) return undefined;
      // Перехват: переименовать может только один; чужой свежий замок возвращается на место.
      const aside = `${lockPath}.${randomUUID()}.abandoned`;
      try {
        await rename(lockPath, aside);
      } catch (e) {
        if (isErrno(e, "ENOENT")) continue;
        throw e;
      }
      const moved = await readFile(aside, "utf8")
        .then((t) => JSON.parse(t) as LockInfo)
        .catch(() => undefined);
      if (!(["pid", "host", "run", "at"] as const).every((k) => moved?.[k] === info?.[k])) {
        await rename(aside, lockPath).catch(() => undefined);
        return undefined;
      }
      await rm(aside, { force: true });
      takenOver = true;
    }
    return undefined;
  }

  async add(op: Operation): Promise<Operation> {
    await this.init();
    let claimed: string | undefined;
    if (op.idemKeyHash) {
      const keyFile = this.path(`idem-${op.idemKeyHash}`);
      for (let attempt = 0; !claimed; attempt++) {
        try {
          const handle = await open(keyFile, "wx", 0o600);
          try {
            await handle.writeFile(op.id);
            await handle.sync();
          } finally {
            await handle.close();
          }
          claimed = keyFile;
        } catch (e) {
          if (!isErrno(e, "EEXIST") || attempt >= 2) throw e;
          const prior = (await readFile(keyFile, "utf8").catch(() => "")).trim();
          const found = OPERATION_ID.test(prior) ? await this.get(prior, op.connKey) : undefined;
          if (found) return found;
          // Ключ ссылается на удалённую уборкой операцию — освобождаем.
          await rm(keyFile, { force: true });
        }
      }
    }
    try {
      await this.write(op);
    } catch (e) {
      if (claimed) await rm(claimed, { force: true });
      throw e;
    }
    await this.sweep(false);
    return op;
  }

  async get(id: string, connKey: string): Promise<Operation | undefined> {
    await this.init();
    return this.getLoaded(id, connKey);
  }

  /** get без ожидания init — для самой загрузки. */
  private async getLoaded(id: string, connKey: string): Promise<Operation | undefined> {
    if (!OPERATION_ID.test(id)) return undefined;
    const rec = await this.readRecord(id);
    if (rec.kind === "missing") {
      this.index.delete(id);
      return undefined;
    }
    const op = await this.decode(id, connKey, rec);
    if (!op) return undefined;
    if (rec.kind === "ok") this.index.set(id, entryOf(rec.open, op.damaged));
    return expireIfDue(op, this.now());
  }

  async byKey(connKey: string, idemKeyHash: string): Promise<Operation | undefined> {
    await this.init();
    const prior = (await readFile(this.path(`idem-${idemKeyHash}`), "utf8").catch(() => "")).trim();
    return OPERATION_ID.test(prior) ? this.get(prior, connKey) : undefined;
  }

  async recentPreview(
    connKey: string,
    fingerprint: string,
    accepts: (op: Operation) => boolean = () => true,
  ): Promise<Operation | undefined> {
    await this.init();
    const now = this.now();
    for (const e of this.index.values()) {
      if (
        e.connKey !== connKey ||
        e.fingerprint !== fingerprint ||
        e.idemKeyHash ||
        e.damaged ||
        e.status !== "preview" ||
        now > e.expiresAt ||
        now - e.createdAt > this.opts.dedupeMs
      )
        continue;
      const op = await this.get(e.id, connKey);
      if (op?.status === "preview" && !op.damaged && accepts(op)) return op;
    }
    return undefined;
  }

  async list(connKey: string, statuses: readonly OperationStatus[], limit: number) {
    await this.init();
    const now = this.now();
    const statusOf = (e: IndexEntry): OperationStatus =>
      e.damaged ? "outcome_unknown" : e.status === "preview" && now > e.expiresAt ? "expired" : e.status;
    const hits = [...this.index.values()]
      .filter((e) => e.connKey === connKey && (!statuses.length || statuses.includes(statusOf(e))))
      .sort(byNewest);
    const ops: Operation[] = [];
    for (const e of hits.slice(0, limit)) {
      const op = await this.get(e.id, connKey);
      if (op) ops.push(op);
    }
    return { ops, total: hits.length };
  }

  async update(id: string, connKey: string, fn: (op: Operation) => boolean | void) {
    await this.init();
    return this.updateLoaded(id, connKey, fn);
  }

  private updateLoaded(id: string, connKey: string, fn: (op: Operation) => boolean | void) {
    return this.withUpdateLock(id, async () => {
      const op = await this.getLoaded(id, connKey);
      if (!op || op.damaged) return op;
      if (fn(op) === false) return op;
      await this.write(op);
      return op;
    });
  }

  async save(op: Operation): Promise<void> {
    await this.init();
    await this.withUpdateLock(op.id, () => this.write(op));
  }

  /** Байты файла — `<id>.blob` (0600): AES-256-GCM тем же ключом журнала, метка — id операции. */
  async putBlob(id: string, data: Buffer): Promise<void> {
    await this.init();
    if (!OPERATION_ID.test(id)) throw new Error(`неверный id операции ${id}`);
    const sealed = await this.snapshots.seal(blobLabel(id), { data: data.toString("base64") });
    await this.writeAtomic(`${id}.blob`, sealed);
  }

  async getBlob(id: string): Promise<Buffer | undefined> {
    await this.init();
    if (!OPERATION_ID.test(id)) return undefined;
    try {
      const sealed = await readFile(this.path(`${id}.blob`), "utf8");
      const part = await this.snapshots.read<{ data?: unknown }>(blobLabel(id), sealed);
      return typeof part.data === "string" ? Buffer.from(part.data, "base64") : undefined;
    } catch {
      return undefined;
    }
  }

  async dropBlob(id: string): Promise<void> {
    if (OPERATION_ID.test(id)) await rm(this.path(`${id}.blob`), { force: true });
  }

  /**
   * Уборка: просроченные и сверх потолка завершённые — файл, ключ идемпотентности, замки. full — ещё и брошенные
   * временные файлы (раз в час и при старте). Нечитаемые записи не трогаются.
   */
  private async sweep(full: boolean): Promise<void> {
    const now = this.now();
    for (const e of toDrop([...this.index.values()], now, this.opts)) {
      this.index.delete(e.id);
      await rm(this.path(`${e.id}.json`), { force: true });
      if (e.idemKeyHash) await rm(this.path(`idem-${e.idemKeyHash}`), { force: true });
      await rm(this.path(`${e.id}.lock`), { force: true });
      await rm(this.path(`${e.id}.blob`), { force: true });
    }
    if (!full) return;
    for (const name of await readdir(this.dir).catch(() => [] as string[])) {
      // Файл вложения: операция завершена, отменена, истекла, повреждена или её нет — байты больше не нужны.
      const blobOf = BLOB.exec(name)?.[1];
      if (blobOf) {
        const entry = this.index.get(blobOf);
        // Операции нет в индексе этого процесса, но файл есть — её завёл другой процесс на том же томе: не трогаем.
        const foreign =
          !entry &&
          (await stat(this.path(`${blobOf}.json`)).then(
            () => true,
            () => false,
          ));
        if (!foreign && !blobNeeded(entry, now)) await rm(this.path(name), { force: true });
        continue;
      }
      if (!name.endsWith(".tmp") && !name.endsWith(".abandoned")) continue;
      const age = await stat(this.path(name)).then(
        (s) => Date.now() - s.mtimeMs,
        () => 0,
      );
      if (age > TMP_STALE_MS) await rm(this.path(name), { force: true });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Настройки

export interface RestOperationsConfig {
  store: "file" | "memory";
  /** ODATA_REST_OPERATIONS_STORE задан явно. */
  explicit: boolean;
  dir: string;
  options: Partial<StoreOptions>;
}

/** Срок предпросмотра (ODATA_REST_PREVIEW_TTL_MINUTES, до 7 суток, иначе 30) и хранения (без ошибок — для stdio). */
export function storeOptionsFrom(env: Record<string, string | undefined>): Partial<StoreOptions> {
  const ttl = Number(env.ODATA_REST_PREVIEW_TTL_MINUTES ?? "");
  const retain = Number(env.ODATA_REST_OPERATIONS_RETAIN_HOURS ?? "");
  return {
    ...(Number.isInteger(ttl) && ttl >= 1 && ttl <= MAX_PREVIEW_TTL_MINUTES
      ? { previewTtlMs: ttl * MINUTE }
      : {}),
    ...(Number.isInteger(retain) && retain >= 1 && retain <= 8760 ? { retainMs: retain * HOUR } : {}),
  };
}

/**
 * Настройки журнала операций HTTP-режима: ODATA_REST_OPERATIONS_STORE (file — по умолчанию, memory),
 * ODATA_REST_OPERATIONS_DIR (по умолчанию — `rest-operations` рядом с ODATA_WRITE_JOURNAL_DIR: в Docker
 * `/data/rest-operations`), ODATA_REST_OPERATIONS_RETAIN_HOURS (1–8760, по умолчанию 168). Неверное значение —
 * ошибка старта.
 */
export function restOperationsConfigFrom(
  env: Record<string, string | undefined>,
  writeJournalDir: string,
): RestOperationsConfig {
  const rawStore = env.ODATA_REST_OPERATIONS_STORE?.trim().toLowerCase() || undefined;
  if (rawStore && rawStore !== "file" && rawStore !== "memory")
    throw new Error("ODATA_REST_OPERATIONS_STORE: допустимо file или memory");
  const rawRetain = env.ODATA_REST_OPERATIONS_RETAIN_HOURS?.trim();
  const retain = rawRetain ? Number(rawRetain) : undefined;
  if (retain !== undefined && (!Number.isInteger(retain) || retain < 1 || retain > 8760))
    throw new Error("ODATA_REST_OPERATIONS_RETAIN_HOURS: целое число часов от 1 до 8760");
  const dir = env.ODATA_REST_OPERATIONS_DIR?.trim() || join(dirname(writeJournalDir), "rest-operations");
  return {
    store: (rawStore as "file" | "memory" | undefined) ?? "file",
    explicit: !!rawStore,
    dir,
    options: { ...storeOptionsFrom(env), ...(retain ? { retainMs: retain * HOUR } : {}) },
  };
}

/**
 * Хранилище операций HTTP-режима (DECISIONS2 #9). Каталог недоступен на запись: при включённом подтверждении
 * (ODATA_REST_CONFIRM_TOKEN) или явном `file` — ошибка старта; иначе предупреждение и хранилище в памяти.
 */
export async function openOperationStore(
  cfg: RestOperationsConfig,
  opts: { confirmConfigured: boolean },
): Promise<{ store: OperationStore; report?: RestoreReport; warning?: string }> {
  if (cfg.store === "memory") return { store: new MemoryOperationStore(cfg.options) };
  const store = new FileOperationStore(cfg.dir, cfg.options);
  try {
    return { store, report: await store.init() };
  } catch (e) {
    store.close();
    const why = `каталог журнала операций REST ${cfg.dir} недоступен на запись (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
    if (opts.confirmConfigured || cfg.explicit)
      throw new Error(
        `${why}: ${opts.confirmConfigured ? "при ODATA_REST_CONFIRM_TOKEN" : "при ODATA_REST_OPERATIONS_STORE=file"} коннектор не стартует — подключите том или задайте ODATA_REST_OPERATIONS_DIR`,
        { cause: e },
      );
    return {
      store: new MemoryOperationStore(cfg.options),
      warning: `${why}; операции REST — в памяти процесса (перезапуск их стирает)`,
    };
  }
}

/** sha256(connKey + Idempotency-Key): ключ на диске и в памяти — только хешем. */
export function idempotencyKeyHash(connKey: string, key: string): string {
  return createHash("sha256").update(`${connKey}\n${key}`).digest("hex");
}
