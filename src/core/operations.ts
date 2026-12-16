import { createHash, randomUUID } from "node:crypto";
import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { logger } from "../logger.js";
import { isLostWriteResponse, ODataError, UncertainWrite } from "../odata/errors.js";
import type { CallWarning } from "../tools/call-log.js";
import { uuidV1 } from "../odata/uuid-v1.js";
import { fingerprintWriteInput } from "../odata/write-operation-context.js";
import { entityTag, WriteReview } from "../odata/write-verification.js";
import type { ODataEntity } from "../types/odata.js";
import { isKazakhstan } from "../tools/write-kz.js";
import { ADMIN_HINT, notWritableMessage, readOnlyMessage } from "../write-status.js";
import {
  executePlan,
  prepareAction,
  prepareCreate,
  prepareDelete,
  prepareUpdate,
  type CoreContext,
  type WritePlan,
  type WriteResult,
} from "./engine.js";
import { problemDetails, type ProblemDetails } from "./problem-details.js";
import { getResource, resourcePath } from "./registry/index.js";
import type { ResourceDef } from "./registry/types.js";

/**
 * Операции записи REST `/v1` (план §6–§7, DECISIONS #3, #6, #11): любой мутирующий запрос — предпросмотр (202,
 * operationId), записывает только POST /v1/operations/{id}/confirm с токеном бэкенда (проверку токена и канала делает
 * маршрутизатор). Confirm идёт без тела: записывается ровно то, что показано в предпросмотре (план в памяти сервера).
 *
 * Хранилище — в памяти процесса с TTL: предпросмотр живёт ODATA_REST_PREVIEW_TTL_MINUTES (по умолчанию 30 мин),
 * результат — сутки (повторный confirm отдаёт его же, без второй записи). Ограничение: один процесс — перезапуск
 * коннектора или второй экземпляр операций не видят (нужен новый предпросмотр; созданный объект находится по
 * plannedId). Учётные данные в операции не хранятся — только хеш подключения, к которому она привязана.
 *
 * Идемпотентность: Ref_Key создаваемого объекта назначается в предпросмотре (plannedId) — потерянный ответ 1С
 * досверяется чтением по нему, повторная отправка не может создать второй объект; правка досверяется по DataVersion
 * и полям; Idempotency-Key (или отпечаток запроса за 10 минут) не даёт двух предпросмотров одного запроса.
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

export type WriteKind = WritePlan["kind"];

export interface WriteRequest {
  kind: WriteKind;
  resource: string;
  id?: string | undefined;
  action?: string | undefined;
  body?: unknown;
  ifMatch?: string | undefined;
  postedPolicy?: string | undefined;
  idempotencyKey?: string | undefined;
  /** Метод и путь исходного запроса — для карточки и журнала. */
  method: string;
  path: string;
  /** Предупреждения маршрута (алиас ресурса в пути) — в карточку предпросмотра. */
  warnings?: CallWarning[] | undefined;
}

export interface OperationsContext {
  conn: Connection;
  organizationHeader?: string | undefined;
  channel: "http" | "gateway";
  /** Белый список пишущих MCP-инструментов командного режима (ODATA_HTTP_WRITE_TOOLS); нет — без ограничения. */
  writeTools?: ReadonlySet<string> | undefined;
  store?: OperationStore | undefined;
  traceId?: string | undefined;
}

export interface OpResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const JSON_TYPE = "application/json; charset=utf-8";
const PROBLEM_TYPE = "application/problem+json; charset=utf-8";
const MINUTE = 60_000;

interface Operation {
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
  idempotencyKey?: string | undefined;
  plan: WritePlan;
  /** Ref_Key, назначенный создаваемому объекту в предпросмотре. */
  plannedId?: string | undefined;
  /** MCP-инструменты записи, равнозначные этой операции (белый список командного режима). */
  tools: string[];
  /** Неизменная часть ответа: карточка, изменения, payload, право записи. */
  preview: Record<string, unknown>;
  result?: WriteResult | undefined;
  problem?: ProblemDetails | undefined;
  reconciled?: boolean;
  attempts: number;
  confirmedAt?: number | undefined;
  running?: Promise<void> | undefined;
}

export interface StoreOptions {
  /** Срок жизни предпросмотра. */
  previewTtlMs: number;
  /** Сколько хранить завершённую операцию (повторный confirm отдаёт сохранённый результат). */
  retainMs: number;
  /** Потолок числа операций в памяти. */
  max: number;
  /** Окно, в котором тот же запрос без Idempotency-Key возвращает прежний предпросмотр. */
  dedupeMs: number;
  now?: () => number;
}

/** Хранилище операций в памяти процесса (см. ограничение в шапке модуля). */
export class OperationStore {
  private readonly ops = new Map<string, Operation>();
  private readonly keys = new Map<string, string>();
  readonly opts: StoreOptions;

  constructor(opts: Partial<StoreOptions> = {}) {
    this.opts = {
      previewTtlMs: 30 * MINUTE,
      retainMs: 24 * 60 * MINUTE,
      max: 5_000,
      dedupeMs: 10 * MINUTE,
      ...opts,
    };
  }

  now(): number {
    return (this.opts.now ?? Date.now)();
  }

  get size(): number {
    return this.ops.size;
  }

  private sweep(): void {
    const now = this.now();
    for (const op of [...this.ops.values()]) {
      if (op.status === "preview" && now > op.expiresAt) {
        op.status = "expired";
        op.updatedAt = op.expiresAt;
      }
      if (op.status !== "executing" && now - op.updatedAt > this.opts.retainMs) this.drop(op);
    }
    if (this.ops.size <= this.opts.max) return;
    const idle = [...this.ops.values()]
      .filter((o) => o.status !== "executing")
      .sort((a, b) => a.updatedAt - b.updatedAt);
    for (const op of idle.slice(0, this.ops.size - this.opts.max)) this.drop(op);
  }

  private drop(op: Operation): void {
    if (op.idempotencyKey) this.keys.delete(`${op.connKey}\n${op.idempotencyKey}`);
    this.ops.delete(op.id);
  }

  add(op: Operation): void {
    this.ops.set(op.id, op);
    if (op.idempotencyKey) this.keys.set(`${op.connKey}\n${op.idempotencyKey}`, op.id);
    this.sweep();
  }

  get(id: string, connKey: string): Operation | undefined {
    this.sweep();
    const op = this.ops.get(id);
    return op && op.connKey === connKey ? op : undefined;
  }

  byKey(connKey: string, key: string): Operation | undefined {
    const id = this.keys.get(`${connKey}\n${key}`);
    return id ? this.get(id, connKey) : undefined;
  }

  /** Тот же запрос без Idempotency-Key в окне dedupeMs — прежний предпросмотр (защита от двойного preview). */
  recentPreview(connKey: string, fingerprint: string): Operation | undefined {
    this.sweep();
    const now = this.now();
    return [...this.ops.values()].find(
      (o) =>
        o.connKey === connKey &&
        o.fingerprint === fingerprint &&
        o.status === "preview" &&
        !o.idempotencyKey &&
        now - o.createdAt <= this.opts.dedupeMs,
    );
  }

  list(connKey: string): Operation[] {
    this.sweep();
    return [...this.ops.values()]
      .filter((o) => o.connKey === connKey)
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1));
  }
}

/** Срок предпросмотра из окружения: ODATA_REST_PREVIEW_TTL_MINUTES (1–1440, по умолчанию 30). */
export function storeOptionsFrom(env: Record<string, string | undefined>): Partial<StoreOptions> {
  const ttl = Number(env.ODATA_REST_PREVIEW_TTL_MINUTES ?? "");
  return Number.isInteger(ttl) && ttl >= 1 && ttl <= 1440 ? { previewTtlMs: ttl * MINUTE } : {};
}

/** Общее хранилище процесса: HTTP /v1 и MCP-шлюз onec.request видят одни и те же операции. */
export const defaultOperationStore = new OperationStore(storeOptionsFrom(process.env));

const storeOf = (ctx: OperationsContext) => ctx.store ?? defaultOperationStore;

/** Подключение без секретов: имя базы, адрес, логин (пароль и право записи не входят — их сверяет confirm). */
export function connKeyOf(conn: Connection): string {
  return createHash("sha256")
    .update([conn.cfg.name, conn.cfg.baseUrl, conn.cfg.username].join("\u0000"))
    .digest("hex");
}

const OPERATION_ID = /^op_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;
const iso = (ms: number) => new Date(ms).toISOString();
const tagOf = (v: string | undefined) => v?.replace(/^W\//, "").replace(/^"|"$/g, "");

/** MCP-инструменты, право на которые покрывает эту запись (белый список ODATA_HTTP_WRITE_TOOLS). */
export function writeToolsFor(plan: Pick<WritePlan, "kind" | "action">, r: ResourceDef): string[] {
  const own = (r.tools ?? []).filter((t) => t.startsWith("write."));
  const doc = r.kind === "document";
  switch (plan.kind) {
    case "create": {
      const creates = own.filter((t) => /create|quick/.test(t));
      return doc
        ? ["write.document.create_document", ...creates]
        : creates.length
          ? creates
          : ["write.entity.update_entity"];
    }
    case "replace":
    case "patch": {
      const updates = own.filter((t) => /update|set_/.test(t));
      return doc
        ? ["write.document.update_document", ...updates]
        : [...updates, "write.entity.update_entity"];
    }
    case "delete":
      return ["write.entity.mark_for_deletion"];
    case "action":
      return plan.action === "restore"
        ? ["write.entity.mark_for_deletion"]
        : ["write.document.post_document"];
  }
}

/** Почему запись невозможна (те же проверки, что у MCP-инструментов: READ_ONLY, writable базы, белый список). */
function writeBlock(
  ctx: OperationsContext,
  tools: readonly string[],
): { code: string; reason: string } | undefined {
  const { conn } = ctx;
  const shared = ctx.writeTools ? { writeTools: [...ctx.writeTools].sort() } : undefined;
  if (conn.behavior.readOnly) return { code: "database_read_only", reason: readOnlyMessage(shared) };
  if (conn.cfg.writable !== true) return { code: "database_read_only", reason: notWritableMessage(conn.cfg) };
  if (ctx.writeTools && !tools.some((t) => ctx.writeTools!.has(t)))
    return {
      code: "write_not_allowed",
      reason:
        `Запись через REST здесь выключена: в ODATA_HTTP_WRITE_TOOLS (белый список записи командного режима) нет ` +
        `ни одного из инструментов ${tools.join(", ")}. ${ADMIN_HINT}`,
    };
  return undefined;
}

const VERB: Record<WriteKind, string> = {
  create: "Создать",
  replace: "Заменить целиком",
  patch: "Изменить",
  delete: "Пометить на удаление",
  action: "Действие",
};

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === undefined || a === null || a === "") && (b === undefined || b === null || b === "")) return true;
  const na = Number(a);
  const nb = Number(b);
  if (typeof a !== "boolean" && typeof b !== "boolean" && a !== "" && b !== "" && !isNaN(na) && !isNaN(nb))
    return na === nb;
  return String(a) === String(b);
}

const entityPath = (plan: WritePlan) => `${plan.entitySet}(guid'${plan.id}')?$format=json`;

/** Что изменится: поле, было, станет (табличная часть — число строк; она заменяется целиком). */
async function changesOf(conn: Connection, plan: WritePlan): Promise<Array<Record<string, unknown>>> {
  const payload = Object.entries(plan.payload ?? {}).filter(([k]) => k !== "Ref_Key");
  switch (plan.kind) {
    case "create":
      return payload.map(([field, to]) =>
        Array.isArray(to) ? { field, table: true, rows: to.length } : { field, to },
      );
    case "delete":
      return [{ field: "DeletionMark", from: false, to: true }];
    case "action":
      return plan.action === "restore"
        ? [{ field: "DeletionMark", from: true, to: false }]
        : [{ field: "Posted", from: plan.action !== "post", to: plan.action === "post" }];
    default: {
      const current = await conn.client.getEntity(entityPath(plan));
      return payload.flatMap(([field, to]) => {
        const from = current[field];
        if (Array.isArray(to))
          return [
            {
              field,
              table: true,
              from: Array.isArray(from) ? from.length : 0,
              to: to.length,
              note: "табличная часть заменяется целиком",
            },
          ];
        return sameValue(from, to) ? [] : [{ field, from: from ?? null, to }];
      });
    }
  }
}

/** Предпросмотр записи: план ядра → операция в статусе preview (202) или ответ «уже сделано» (200). */
export async function previewWrite(ctx: OperationsContext, req: WriteRequest): Promise<OpResponse> {
  const store = storeOf(ctx);
  const connKey = connKeyOf(ctx.conn);
  if (req.idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(req.idempotencyKey))
    throw new ProblemError({
      code: "malformed_request",
      what: "Idempotency-Key — от 1 до 200 печатных символов ASCII без пробелов.",
      param: "Idempotency-Key",
      status: 400,
    });
  const fingerprint = fingerprintWriteInput(`rest:${req.kind}`, {
    connKey,
    resource: req.resource,
    id: req.id ?? null,
    action: req.action ?? null,
    body: req.body ?? null,
    ifMatch: req.ifMatch ?? null,
    postedPolicy: req.postedPolicy ?? null,
    organization: ctx.organizationHeader ?? null,
  });
  const previous = req.idempotencyKey
    ? store.byKey(connKey, req.idempotencyKey)
    : store.recentPreview(connKey, fingerprint);
  if (previous) {
    if (previous.fingerprint !== fingerprint)
      throw new ProblemError({
        code: "idempotency_key_reused",
        what: "Этот Idempotency-Key уже использован для другого запроса (другие путь, тело или заголовки).",
        hint: "Для нового запроса — новый ключ. Прежняя операция: GET /v1/operations/" + previous.id,
        param: "Idempotency-Key",
        details: { operationId: previous.id },
        status: 422,
      });
    return {
      status: previous.status === "preview" ? 202 : 200,
      headers: { "Content-Type": JSON_TYPE, Location: `/v1/operations/${previous.id}` },
      body: view(previous, store, { replayed: true }),
    };
  }
  if (!(await isKazakhstan(ctx.conn)))
    throw new ProblemError({
      code: "unsupported_profile",
      what: "По метаданным не удалось подтвердить 1С:Бухгалтерию для Казахстана — запись через API не выполняется.",
      hint: "Проверьте подключение и публикацию: GET /v1/system/capabilities.",
      status: 422,
    });
  const core: CoreContext = { conn: ctx.conn, organizationHeader: ctx.organizationHeader };
  const plan = await prepare(core, req);
  if (req.warnings?.length) plan.warnings = [...req.warnings, ...plan.warnings];
  const r = getResource(plan.resource)!;
  const target = plan.id ? `${resourcePath(r)}/${plan.id}` : resourcePath(r);
  if (plan.alreadyApplied)
    return {
      status: 200,
      headers: { "Content-Type": JSON_TYPE },
      body: {
        status: "already_applied",
        outcome: "already_applied",
        resource: r.name,
        path: target,
        id: plan.id,
        ...(plan.kind === "delete" ? { alreadyMarked: true } : {}),
        notes: plan.notes,
        warnings: plan.warnings,
        traceId: ctx.traceId,
      },
    };
  let plannedId: string | undefined;
  if (plan.kind === "create") {
    // Ссылка назначается заранее: confirm после потерянного ответа досверяет по ней, а не создаёт второй объект.
    // UUID v1 — как у ссылок самой 1С и у Ref_Key, которые задаёт MCP (src/odata/uuid-v1.ts).
    plannedId = uuidV1();
    plan.payload = { Ref_Key: plannedId, ...(plan.payload ?? {}) };
  }
  const tools = writeToolsFor(plan, r);
  const block = plan.previewOnly
    ? {
        code: "write_disabled",
        reason: plan.notes.find((n) => n.includes("DECISIONS #11")) ?? "Только предпросмотр.",
      }
    : writeBlock(ctx, tools);
  const changes = await changesOf(ctx.conn, plan).catch(() => undefined);
  const now = store.now();
  const id = `op_${randomUUID()}`;
  const repost = plan.steps.length === 3;
  const op: Operation = {
    id,
    connKey,
    database: ctx.conn.cfg.name,
    channel: ctx.channel,
    status: "preview",
    createdAt: now,
    updatedAt: now,
    expiresAt: now + store.opts.previewTtlMs,
    method: req.method,
    path: req.path,
    fingerprint,
    ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}),
    plan,
    ...(plannedId ? { plannedId } : {}),
    tools,
    attempts: 0,
    preview: {
      method: req.method,
      path: req.path,
      resource: r.name,
      kind: plan.kind,
      ...(plan.action ? { action: plan.action } : {}),
      ...(plan.id ? { id: plan.id } : {}),
      ...(plannedId ? { plannedId, location: `${resourcePath(r)}/${plannedId}` } : {}),
      card: {
        title:
          plan.kind === "action"
            ? `${r.title}: ${plan.steps[0]?.title ?? plan.action}`
            : `${r.title}: ${VERB[plan.kind].toLowerCase()}${r.kind === "document" && plan.kind === "create" ? " (черновик, без проведения)" : ""}`,
        steps: plan.steps.map((s, i) => ({ n: i + 1, ...s })),
        notes: plan.notes,
        warnings: plan.warnings,
        ...(repost ? { repost: true, temporarilyUnposted: true } : {}),
      },
      ...(changes ? { changes } : {}),
      payload: plan.payload ?? {},
      ...(plan.basisVersion ? { basisVersion: plan.basisVersion } : {}),
      ...(repost ? { postedPolicy: "repost" } : {}),
      writable: !block,
      ...(block ? { writeBlocked: block } : {}),
      equivalentTools: tools,
    },
  };
  store.add(op);
  logger.info(
    {
      operationId: id,
      resource: r.name,
      kind: plan.kind,
      status: op.status,
      base: op.database,
      channel: ctx.channel,
      traceId: ctx.traceId,
    },
    "rest operation",
  );
  return {
    status: 202,
    headers: { "Content-Type": JSON_TYPE, Location: `/v1/operations/${id}` },
    body: view(op, store),
  };
}

function prepare(core: CoreContext, req: WriteRequest): Promise<WritePlan> {
  switch (req.kind) {
    case "create":
      return prepareCreate(core, req.resource, req.body);
    case "replace":
    case "patch":
      return prepareUpdate(core, req.resource, req.id!, req.body, {
        mode: req.kind,
        ifMatch: req.ifMatch,
        postedPolicy: req.postedPolicy,
      });
    case "delete":
      return prepareDelete(core, req.resource, req.id!, { ifMatch: req.ifMatch });
    case "action":
      return prepareAction(core, req.resource, req.id!, req.action!, { ifMatch: req.ifMatch });
  }
}

/** Представление операции: GET /v1/operations/{id}, ответ предпросмотра. */
function view(
  op: Operation,
  store: OperationStore,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const live = op.status === "preview";
  return {
    operationId: op.id,
    status: op.status,
    ...extra,
    createdAt: iso(op.createdAt),
    updatedAt: iso(op.updatedAt),
    ...(live ? { expiresAt: iso(op.expiresAt) } : {}),
    ...op.preview,
    ...(op.confirmedAt ? { confirmedAt: iso(op.confirmedAt), attempts: op.attempts } : {}),
    ...(op.result ? { result: resultBody(op) } : {}),
    ...(op.problem ? { problem: op.problem } : {}),
    ...(live
      ? {
          confirm: {
            method: "POST",
            path: `/v1/operations/${op.id}/confirm`,
            header: "X-Confirm-Token",
            by: "backend",
            note: "Подтверждает только бэкенд по нажатию пользователя (токен ODATA_REST_CONFIRM_TOKEN); агент — никогда.",
          },
          cancel: { method: "POST", path: `/v1/operations/${op.id}/cancel` },
          ttlSeconds: Math.max(0, Math.round((op.expiresAt - store.now()) / 1000)),
        }
      : {}),
  };
}

function resultBody(op: Operation): Record<string, unknown> {
  const r = op.result!;
  const res = getResource(r.resource);
  return {
    outcome: r.outcome,
    ...(r.id ? { id: r.id, ...(res ? { location: `${resourcePath(res)}/${r.id}` } : {}) } : {}),
    ...(r.posted !== undefined ? { posted: r.posted } : {}),
    ...(r.deleted !== undefined ? { deleted: r.deleted } : {}),
    steps: r.steps,
    ...(r.instruction ? { instruction: r.instruction } : {}),
    ...(op.reconciled ? { reconciled: true } : {}),
    ...(r.data ? { data: r.data } : {}),
  };
}

function requireOp(ctx: OperationsContext, id: string): Operation {
  const op = OPERATION_ID.test(id) ? storeOf(ctx).get(id, connKeyOf(ctx.conn)) : undefined;
  if (!op)
    throw new ProblemError({
      code: "operation_not_found",
      what: `Операции ${id} нет: неверный id, другая база, истёк срок хранения или коннектор перезапускался (операции живут в памяти процесса).`,
      hint: "Сделайте новый предпросмотр. Созданный ранее объект ищите по plannedId из прежнего предпросмотра.",
      param: "operationId",
      status: 404,
    });
  return op;
}

export function getOperation(ctx: OperationsContext, id: string): OpResponse {
  const op = requireOp(ctx, id);
  return { status: 200, headers: { "Content-Type": JSON_TYPE }, body: view(op, storeOf(ctx)) };
}

const LIST_PARAMS = ["status", "limit"];
const STATUSES: readonly OperationStatus[] = [
  "preview",
  "executing",
  "applied",
  "already_applied",
  "applied_with_conflict",
  "incomplete",
  "outcome_unknown",
  "failed",
  "cancelled",
  "expired",
];

/** GET /v1/operations?status=&limit= — недавние операции этого подключения, новые первыми. */
export function listOperations(ctx: OperationsContext, query: Record<string, unknown>): OpResponse {
  const extra = Object.keys(query).filter((k) => !LIST_PARAMS.includes(k));
  if (extra.length)
    throw new ProblemError({
      code: "unknown_filter",
      what: `Параметры ${extra.join(", ")} у операций не поддерживаются.`,
      param: extra[0]!,
      allowedValues: LIST_PARAMS,
      status: 422,
    });
  const statuses =
    query.status === undefined
      ? []
      : String(query.status)
          .split(",")
          .map((s) => s.trim());
  const wrong = statuses.filter((s) => !STATUSES.includes(s as OperationStatus));
  if (wrong.length)
    throw new ProblemError({
      code: "invalid_value",
      what: `status «${wrong.join(", ")}» неизвестен.`,
      param: "status",
      allowedValues: [...STATUSES],
      status: 422,
    });
  const limit = query.limit === undefined ? 20 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new ProblemError({
      code: "invalid_value",
      what: "limit — целое от 1 до 100.",
      param: "limit",
      status: 422,
    });
  const all = storeOf(ctx)
    .list(connKeyOf(ctx.conn))
    .filter((o) => !statuses.length || statuses.includes(o.status));
  return {
    status: 200,
    headers: { "Content-Type": JSON_TYPE },
    body: {
      page: { limit, hasMore: all.length > limit, complete: all.length <= limit },
      appliedFilters: { ...(statuses.length ? { status: statuses } : {}) },
      traceId: ctx.traceId,
      data: all.slice(0, limit).map((o) => ({
        operationId: o.id,
        status: o.status,
        method: o.method,
        path: o.path,
        resource: o.plan.resource,
        kind: o.plan.kind,
        title: (o.preview.card as { title?: string } | undefined)?.title,
        createdAt: iso(o.createdAt),
        updatedAt: iso(o.updatedAt),
        ...(o.status === "preview" ? { expiresAt: iso(o.expiresAt) } : {}),
      })),
    },
  };
}

/** POST /v1/operations/{id}/cancel: отменить предпросмотр (повтор — тот же ответ). Выполненную — нельзя. */
export function cancelOperation(ctx: OperationsContext, id: string): OpResponse {
  const store = storeOf(ctx);
  const op = requireOp(ctx, id);
  if (op.status === "cancelled")
    return { status: 200, headers: { "Content-Type": JSON_TYPE }, body: view(op, store, { replayed: true }) };
  if (op.status !== "preview" && op.status !== "expired")
    throw new ProblemError({
      code: "operation_conflict",
      what: `Операция в статусе ${op.status} — отменить нельзя (отмена только у предпросмотра).`,
      hint:
        op.status === "outcome_unknown"
          ? "Исход неизвестен: повторите confirm (досверка без дубля) или проверьте объект."
          : "Чтобы вернуть изменения — новая запись (правка, unpost, пометка на удаление).",
      details: { operationStatus: op.status },
      status: 409,
    });
  op.status = "cancelled";
  op.updatedAt = store.now();
  logger.info(
    { operationId: op.id, status: op.status, base: op.database, traceId: ctx.traceId },
    "rest operation",
  );
  return { status: 200, headers: { "Content-Type": JSON_TYPE }, body: view(op, store) };
}

/**
 * POST /v1/operations/{id}/confirm (канал и токен бэкенда проверены маршрутизатором). Повтор не пишет второй раз:
 * завершённая операция отдаёт сохранённый результат (`replayed: true`), идущая — ждёт ту же запись, после
 * неизвестного исхода — досверка по назначенной ссылке / версии и только потом (если в 1С ничего не дошло) отправка.
 */
export async function confirmOperation(ctx: OperationsContext, id: string): Promise<OpResponse> {
  const store = storeOf(ctx);
  const op = requireOp(ctx, id);
  if (op.running) {
    await op.running;
    return confirmResponse(op, true);
  }
  switch (op.status) {
    case "cancelled":
      throw new ProblemError({
        code: "operation_conflict",
        what: "Предпросмотр отменён — подтверждать нечего.",
        hint: "Сделайте новый предпросмотр.",
        details: { operationStatus: op.status },
        status: 409,
      });
    case "expired":
      throw new ProblemError({
        code: "operation_expired",
        what: `Срок предпросмотра истёк (${Math.round(store.opts.previewTtlMs / MINUTE)} мин) — данные 1С могли измениться.`,
        hint: "Сделайте новый предпросмотр.",
        details: { operationStatus: op.status },
        status: 410,
      });
    case "preview":
    case "outcome_unknown":
    case "executing":
      break;
    default:
      return confirmResponse(op, true);
  }
  if (op.plan.previewOnly)
    throw new ProblemError({
      code: "write_disabled",
      what: `Создание ${op.plan.path} отключено: доступны чтение и предпросмотр (DECISIONS #11).`,
      hint: `Используйте ${getResource(op.plan.resource)?.useInstead ?? "manual-entries"} с согласием.`,
      status: 403,
    });
  const block = writeBlock(ctx, op.tools);
  if (block) throw new ProblemError({ code: block.code, what: block.reason, status: 403 });
  const retry = op.status !== "preview";
  op.status = "executing";
  op.attempts += 1;
  op.confirmedAt ??= store.now();
  op.running = execute(ctx, op, retry).finally(() => {
    op.running = undefined;
    op.updatedAt = store.now();
  });
  await op.running;
  return confirmResponse(op, false);
}

/**
 * Проведение (отмена) «прошло», но Posted перечитан в прежнем состоянии — 1С отказала молча: 409 post_not_applied
 * (план §3, «Действия»), а не «исход неизвестен». Состояние документа известно — повтор только новым предпросмотром.
 */
function postNotApplied(plan: WritePlan, e: unknown): ProblemError | undefined {
  if (plan.kind !== "action" || (plan.action !== "post" && plan.action !== "unpost")) return undefined;
  if (!(e instanceof WriteReview) || typeof e.report.posted !== "boolean") return undefined;
  const wanted = plan.action === "post";
  if (e.report.posted === wanted) return undefined;
  return new ProblemError({
    code: "post_not_applied",
    what: wanted
      ? "1С приняла проведение, но документ не проведён."
      : "1С приняла отмену проведения, но документ остался проведённым.",
    hint: "Откройте документ в 1С: обычно причина — незаполненные реквизиты, остатки или закрытый период. Исправьте и сделайте новый предпросмотр действия.",
    details: { posted: e.report.posted },
    status: 409,
  });
}

/** Исход записи не известен: запрос мог дойти до 1С (обрыв, недоступность, таймаут, непроверенная запись). */
function unknownOutcome(e: unknown): boolean {
  if (e instanceof UncertainWrite) return true;
  if (e instanceof WriteReview) return e.report.outcome !== "applied_with_conflict";
  if (e instanceof ProblemError) return e.problem.code === "operation_conflict";
  return e instanceof ODataError && (e.kind === "unavailable" || isLostWriteResponse(e));
}

async function execute(ctx: OperationsContext, op: Operation, retry: boolean): Promise<void> {
  const core: CoreContext = { conn: ctx.conn, organizationHeader: ctx.organizationHeader };
  try {
    const reconciled = retry ? await reconcile(ctx.conn, op) : undefined;
    if (reconciled) op.reconciled = true;
    const result = reconciled ?? (await executePlan(core, op.plan));
    op.result = result;
    op.problem = undefined;
    op.status = result.outcome;
  } catch (e) {
    if (e instanceof WriteReview && e.report.outcome === "applied_with_conflict") {
      op.status = "applied_with_conflict";
      op.result = {
        outcome: "applied",
        resource: op.plan.resource,
        ...(op.plan.id ? { id: op.plan.id } : {}),
        steps: op.plan.steps.map((s) => ({ op: s.op, status: "done" as const })),
        instruction:
          "Запись дошла, но объект за это время менял кто-то ещё (версия сдвинулась больше чем на 1). Откройте объект и проверьте поля" +
          (e.report.differingFields?.length ? `: ${e.report.differingFields.join(", ")}` : "") +
          ".",
      };
      op.problem = undefined;
    } else {
      const refused = postNotApplied(op.plan, e);
      op.problem = problemDetails(refused ?? e, ctx.traceId);
      op.status = !refused && unknownOutcome(e) ? "outcome_unknown" : "failed";
    }
  }
  logger.info(
    {
      operationId: op.id,
      resource: op.plan.resource,
      kind: op.plan.kind,
      status: op.status,
      attempts: op.attempts,
      ...(op.problem ? { errorCode: op.problem.code } : {}),
      base: op.database,
      traceId: ctx.traceId,
    },
    "rest operation",
  );
}

/**
 * Досверка после неизвестного исхода: создание — чтение по назначенному Ref_Key; правка и действия — версия и
 * состояние объекта. undefined — в 1С ничего не дошло, можно отправить снова (для создания — с той же ссылкой).
 * Объект изменился не так, как в плане, — 409 operation_conflict: повторно не отправляем.
 */
async function reconcile(conn: Connection, op: Operation): Promise<WriteResult | undefined> {
  const { plan } = op;
  const r = getResource(plan.resource)!;
  if (plan.kind === "create") {
    const found = await conn.client.readAssigned(plan.entitySet, op.plannedId!);
    if (!found) return undefined;
    return {
      outcome: "applied",
      resource: plan.resource,
      id: op.plannedId!,
      ...(r.kind === "document" ? { posted: found.Posted === true } : {}),
      steps: [{ op: "create", status: "done" }],
    };
  }
  const current: ODataEntity = await conn.client.getEntity(entityPath(plan));
  const tag = entityTag(current);
  if (plan.basisVersion && tag && tagOf(tag) === tagOf(plan.basisVersion)) return undefined;
  const posted = current.Posted === true;
  const deleted = current.DeletionMark === true;
  const done = plan.steps.map((s) => ({ op: s.op, status: "done" as const }));
  const applied = (extra: Partial<WriteResult> = {}): WriteResult => ({
    outcome: "applied",
    resource: plan.resource,
    id: plan.id!,
    steps: done,
    ...extra,
  });
  switch (plan.kind) {
    case "delete":
      if (deleted) return applied({ deleted: true });
      break;
    case "action":
      if (plan.action === "post" && posted) return applied({ posted: true });
      if (plan.action === "unpost" && !posted) return applied({ posted: false });
      if (plan.action === "restore" && !deleted) return applied({ deleted: false });
      break;
    default: {
      const fieldsMatch = Object.entries(plan.payload ?? {}).every(
        ([k, v]) => Array.isArray(v) || (v !== null && typeof v === "object") || sameValue(current[k], v),
      );
      const repost = plan.steps.length === 3;
      if (fieldsMatch && (!repost || posted)) return applied(repost ? { posted: true } : {});
      if (repost && !posted)
        return {
          outcome: "incomplete",
          resource: plan.resource,
          id: plan.id!,
          posted: false,
          steps: plan.steps.map((s) => ({
            op: s.op,
            status:
              s.op === "unpost" || (s.op === "patch" && fieldsMatch)
                ? ("done" as const)
                : ("failed" as const),
          })),
          instruction: fieldsMatch
            ? "Изменения записаны, но документ не проведён и остаётся непроведённым. Проведите: POST …/actions/post. Повторно автоматически не проводим."
            : "Проведение отменено, изменение не записано: документ непроведён. Повторите правку (PATCH) и проведите (actions/post).",
        };
    }
  }
  throw new ProblemError({
    code: "operation_conflict",
    what: "Исход прежней попытки не подтверждён: объект изменился, но не так, как в предпросмотре.",
    hint: "Откройте объект (GET), сверьте с карточкой и при необходимости сделайте новый предпросмотр. Повторно не отправляем.",
    details: { currentVersion: tag, basisVersion: plan.basisVersion },
    status: 409,
  });
}

/** Ответ confirm: 201 (создано, Location) / 200 (изменено, исход неизвестен, частично) / problem+json (отказ). */
function confirmResponse(op: Operation, replayed: boolean): OpResponse {
  const r = getResource(op.plan.resource)!;
  if (op.status === "failed" && op.problem)
    return {
      status: op.problem.status,
      headers: { "Content-Type": PROBLEM_TYPE },
      body: { ...op.problem, operationId: op.id, operationStatus: op.status, replayed },
    };
  const base = { operationId: op.id, status: op.status, replayed, resource: r.name };
  if (op.status === "outcome_unknown")
    return {
      status: 200,
      headers: { "Content-Type": JSON_TYPE },
      body: {
        ...base,
        outcome: "outcome_unknown",
        retryable: true,
        instruction:
          "Исход записи неизвестен (1С не ответила). Не создавайте заново: повторите POST …/confirm — он сначала досверит " +
          `объект${op.plannedId ? ` по назначенной ссылке ${op.plannedId}` : " по версии"} и отправит запись, только если в 1С её нет. Статус — GET /v1/operations/${op.id}.`,
        ...(op.problem ? { problem: op.problem } : {}),
      },
    };
  const result = op.result ? resultBody(op) : {};
  const created = op.plan.kind === "create" && op.status === "applied";
  return {
    status: created ? 201 : 200,
    headers: {
      "Content-Type": JSON_TYPE,
      ...(created && typeof result.location === "string" ? { Location: result.location } : {}),
    },
    body: {
      ...base,
      ...result,
      ...(op.status === "applied_with_conflict" ? { outcome: "applied_with_conflict" } : {}),
    },
  };
}
