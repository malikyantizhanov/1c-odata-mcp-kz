import { createHash, randomUUID } from "node:crypto";
import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { logger } from "../logger.js";
import { isLostWriteResponse, ODataError, UncertainWrite } from "../odata/errors.js";
import { sanitize } from "../redact.js";
import { emitConnectorWrite, type CallWarning, type WriteOutcome } from "../tools/call-log.js";
import { ensureHeaderCurrency } from "../tools/header-currency.js";
import { uuidV1 } from "../odata/uuid-v1.js";
import { guidOf } from "../odata/guid.js";
import { plannedCard, type PlannedCard } from "../odata/planned.js";
import { fingerprintWriteInput } from "../odata/write-operation-context.js";
import { entityTag, WriteReview } from "../odata/write-verification.js";
import type { ODataEntity } from "../types/odata.js";
import { isKazakhstan } from "../tools/write-kz.js";
import { bankCreationResult } from "./bank-paid.js";
import { checkObjects, checkSummary, mainObject, type WriteCheck } from "./readback.js";
import { seenAfterWrite, trackWritten, type WrittenObject } from "../odata/written.js";
import { ADMIN_HINT, notWritableMessage, readOnlyMessage } from "../write-status.js";
import {
  executePlan,
  prepareAction,
  prepareCreate,
  prepareDelete,
  prepareLines,
  prepareUpdate,
  rowChanges,
  sameValue,
  type CoreContext,
  type LinesSpec,
  type WritePlan,
  type WriteResult,
} from "./engine.js";
import {
  idempotencyKeyHash,
  MemoryOperationStore,
  storeOptionsFrom,
  type Operation,
  type OperationStatus,
  type OperationStore,
} from "./operation-store.js";
import { requestOrganization } from "./organization.js";
import { WRITE_READS, withReadScope, withSharedReads } from "../odata/read-scope.js";
import { cardPostingHints } from "./describe.js";
import {
  checkDocumentReferences,
  buildSummaryKnown,
  describeInvalidCreateReference,
} from "./preview-summary.js";
import {
  attachmentLocation,
  FILE_CONTENT,
  FILE_CONTENT_TYPE,
  FILE_CONTENT_TYPE_VALUE,
  MAX_ATTACHMENT_BYTES,
  parseAttachmentBody,
  prepareAttachment,
  readBackCheck,
  sha256Hex,
} from "./attachments.js";
import { problemDetails } from "./problem-details.js";
import { getResource, resourcePath } from "./registry/index.js";
import type { ResourceDef } from "./registry/types.js";
import { toolProblem, type ToolCaller } from "./reports.js";
import {
  alreadyExists,
  journalOutcome,
  needsInput,
  needsInputBody,
  plannedSteps,
  staleCandidate,
  staleProblem,
  textOf,
  toolCard,
  toolOutcome,
  uncertainProblem,
  workflowArgs,
  workflowOf,
  isEditing,
  workflowPath,
  type ToolOutcome,
  type WorkflowDef,
} from "./workflows.js";

/**
 * Операции записи REST `/v1` (план §6–§7, DECISIONS #3, #6, #11): любой мутирующий запрос — предпросмотр (202,
 * operationId), записывает только POST /v1/operations/{id}/confirm с токеном бэкенда (проверку токена и канала делает
 * маршрутизатор). Confirm идёт без тела: записывается ровно то, что показано в предпросмотре (план из журнала).
 *
 * Хранилище — `src/core/operation-store.ts`: в HTTP-режиме журнал на диске (PLAN2 PR 1) — предпросмотр, идущая и
 * завершённая операция переживают перезапуск; в stdio и тестах — память процесса. Предпросмотр живёт
 * ODATA_REST_PREVIEW_TTL_MINUTES (30 мин), результат — ODATA_REST_OPERATIONS_RETAIN_HOURS (7 дней), неопределённый
 * исход — год. Учётные данные в операции не хранятся — только хеш подключения, к которому она привязана.
 *
 * Идемпотентность: Ref_Key создаваемого объекта назначается в предпросмотре (plannedId) — потерянный ответ 1С
 * досверяется чтением по нему, повторная отправка не может создать второй объект; правка досверяется по DataVersion
 * и полям; Idempotency-Key (или отпечаток запроса за 10 минут) не даёт двух предпросмотров одного запроса. Confirm
 * выполняется под замком операции: второй процесс на том же томе получает 409, а не вторую запись.
 */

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
  /** Построчная правка …/lines/{table}[/{n}] (PLAN2 PR 2): план — patch с этой частью целиком. */
  lines?: LinesSpec | undefined;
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
  /**
   * Вызов пишущего MCP-инструмента сценария в памяти процесса (src/rest/tool-caller.ts, toolWriteCaller: только
   * REST_TOOL_WRITES). Нужен сценариям /v1/workflows/* — предпросмотру и confirm.
   */
  callWriteTool?: ToolCaller | undefined;
  /** Потолок файла вложения (ODATA_REST_MAX_UPLOAD_BYTES; по умолчанию 10 МБ — DECISIONS2 #3). */
  maxUploadBytes?: number | undefined;
  /** Паузы перед сверкой по GUID, когда 1С не ответила на запись: сначала узнаём исход, потом отвечаем. */
  settleDelaysMs?: readonly number[] | undefined;
  traceId?: string | undefined;
}

/** POST /v1/{group}/{resource}/{id}/attachments (PLAN2 PR 9): тело {name, contentBase64, description?}. */
export interface AttachmentRequest {
  resource: string;
  id: string;
  body: unknown;
  idempotencyKey?: string | undefined;
  method: string;
  path: string;
  warnings?: CallWarning[] | undefined;
}

/** Сценарий /v1/workflows/{name} (PLAN2 PR 3) или действие-инструмент (PR 5): тело — аргументы MCP-инструмента. */
export interface ToolRequest {
  resource: string;
  /** Действие на коллекции ресурса (copy-import-item); нет — сценарий /v1/workflows/{resource}. */
  action?: string | undefined;
  body: unknown;
  idempotencyKey?: string | undefined;
  method: string;
  path: string;
  warnings?: CallWarning[] | undefined;
}

export interface OpResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const JSON_TYPE = "application/json; charset=utf-8";
const PROBLEM_TYPE = "application/problem+json; charset=utf-8";
const MINUTE = 60_000;

let processStore: OperationStore = new MemoryOperationStore(storeOptionsFrom(process.env));

/** Общее хранилище процесса: HTTP /v1 и MCP-шлюз onec.request видят одни и те же операции. */
export function defaultOperationStore(): OperationStore {
  return processStore;
}

/** HTTP-режим при старте ставит журнал на диске (src/http.ts); stdio остаётся с памятью. */
export function setDefaultOperationStore(store: OperationStore): void {
  processStore = store;
}

const storeOf = (ctx: OperationsContext) => ctx.store ?? processStore;

/** Подключение без секретов: имя базы, адрес, логин (пароль и право записи не входят — их сверяет confirm). */
export function connKeyOf(conn: Connection): string {
  return createHash("sha256")
    .update([conn.cfg.name, conn.cfg.baseUrl, conn.cfg.username].join("\u0000"))
    .digest("hex");
}

const OPERATION_ID = /^op_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Внутренний operationId MCP-предпросмотра — корреляция журнала REST с журналом вызовов. Формат UUID, как у
 * operationId в обеих записях: обычные инструменты выдают randomUUID (v4), групповые сценарии (quick-*) — newCreateId
 * (детерминированная версия 8, src/odata/write-operation-context.ts). Проверяем только форму UUID, версию не
 * фиксируем, иначе поле пропадало бы ровно в целевых сценариях. */
const TOOL_OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;
const iso = (ms: number) => new Date(ms).toISOString();
const tagOf = (v: string | undefined) => v?.replace(/^W\//, "").replace(/^"|"$/g, "");

/** MCP-инструменты, право на которые покрывает эту запись (белый список ODATA_HTTP_WRITE_TOOLS). */
export function writeToolsFor(plan: Pick<WritePlan, "kind" | "action" | "tool">, r: ResourceDef): string[] {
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
    case "tool":
      // Сценарий — ровно его инструмент: ODATA_HTTP_WRITE_TOOLS должен содержать именно его.
      return plan.tool ? [plan.tool.name] : [...own];
    case "attachment":
      // Файл — новый элемент справочника «…ПрисоединенныеФайлы»: своего инструмента у него нет (как у справочника
      // без профильного create) — общий инструмент записи справочников.
      return ["write.entity.update_entity"];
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

/** Отказы доступа из writeBlock: зависят от подключения запроса, а не от документа. */
const ACCESS_BLOCKS = new Set(["database_read_only", "write_not_allowed"]);

/**
 * Предпросмотр переиспользуется только при том же праве записи. Агент проверяет проведение подключением «только
 * чтение»; отдай мы его предпросмотр карточке бухгалтера, она 10 минут считала бы запись в базу выключенной.
 */
function sameAccess(ctx: OperationsContext): (op: Operation) => boolean {
  return (op) => {
    const code = (op.preview.writeBlocked as { code?: string } | undefined)?.code;
    return (code && ACCESS_BLOCKS.has(code) ? code : undefined) === writeBlock(ctx, op.tools)?.code;
  };
}

const VERB: Record<WriteKind, string> = {
  create: "Создать",
  replace: "Заменить целиком",
  patch: "Изменить",
  delete: "Пометить на удаление",
  action: "Действие",
  tool: "Сценарий",
  attachment: "Прикрепить файл",
};

const entityPath = (plan: WritePlan) => `${plan.entitySet}(guid'${plan.id}')?$format=json`;

/** Больше изменённых ячеек в ответ не выписываем: у части остаётся только число строк, без `listed`. */
const MAX_CELL_CHANGES = 300;
const NAMED = new Set(["create", "patch", "replace"]);

/**
 * Прежние и новые ссылки правки — для их названий в карточке. Без названий бухгалтер видел «Статья движения денежных
 * средств — ссылка fddd9a2e…» (25.12.2026, 126 строк карточек из 130).
 */
function changedReferences(plan: WritePlan, changes: Array<Record<string, unknown>>): ODataEntity[] {
  const payload = plan.payload ?? {};
  const before: ODataEntity = {};
  const after: ODataEntity = {};
  const put = (target: ODataEntity, c: Record<string, unknown>, row: ODataEntity): void => {
    if (typeof c.table !== "string") Object.assign(target, row);
    else ((target[c.table] ??= []) as ODataEntity[]).push(row);
  };
  for (const c of changes) {
    if (c.row) put(c.deleted ? before : after, c, c.row as ODataEntity);
    if (typeof c.field !== "string" || c.table === true) continue;
    const rows = typeof c.table === "string" ? payload[c.table] : undefined;
    const source = Array.isArray(rows) ? (rows as ODataEntity[])[Number(c.line) - 1] : payload;
    const typeName = c.field + "_Type";
    const type = source?.[typeName];
    const was = changes.find((x) => x.field === typeName && x.table === c.table && x.line === c.line)?.from;
    put(after, c, { [c.field]: c.to, ...(type ? { [typeName]: type } : {}) });
    put(before, c, { [c.field]: c.from, ...((was ?? type) ? { [typeName]: was ?? type } : {}) });
  }
  return [after, before];
}

/** Что изменится: поле, было, станет (табличная часть — число строк; присланный список заменяет прежний). */
async function changesOf(conn: Connection, plan: WritePlan): Promise<Array<Record<string, unknown>>> {
  // Строки: построчно («Услуги, строка 2: Количество 1 → 3») — посчитано в предпросмотре по тому же чтению.
  if (plan.lines) return plan.lines.changes;
  const payload = Object.entries(plan.payload ?? {}).filter(([k]) => k !== "Ref_Key");
  switch (plan.kind) {
    case "create":
      return payload.map(([field, to]) =>
        Array.isArray(to) ? { field, table: true, rows: to.length } : { field, to },
      );
    case "delete":
      return [{ field: "DeletionMark", from: false, to: true }];
    case "tool":
      return plan.steps.map((s) => ({
        op: s.op,
        path: s.path,
        text: `${s.op === "patch" ? "Изменить" : "Создать"}: ${s.title}`,
      }));
    case "attachment": {
      const a = plan.attachment!;
      return [
        {
          field: "attachments",
          added: a.name,
          size: a.size,
          sha256: a.sha256,
          text: `Новый файл «${a.name}» (${a.size} байт) в ${a.filesCatalog}`,
        },
      ];
    }
    case "action":
      return plan.action === "restore"
        ? [{ field: "DeletionMark", from: true, to: false }]
        : [
            {
              field: "Posted",
              from: plan.action !== "post",
              to: plan.action === "post",
            },
          ];
    default: {
      const current = await conn.client.getEntity(entityPath(plan));
      return payload.flatMap(([field, to]) => {
        const from = current[field];
        if (Array.isArray(to)) {
          const old = Array.isArray(from) ? (from as ODataEntity[]) : [];
          const cells = rowChanges(field, old, to as ODataEntity[]);
          const listed = cells.length <= MAX_CELL_CHANGES;
          return [
            {
              field,
              table: true,
              from: old.length,
              to: to.length,
              ...(listed ? { listed: cells.length } : {}),
              note: "список строк заменяется присланным; колонки, не названные в строке документа, остаются прежними",
            },
            ...(listed ? cells : []),
          ];
        }
        return sameValue(from, to) ? [] : [{ field, from: from ?? null, to }];
      });
    }
  }
}

/** Предпросмотр записи: план ядра → операция в статусе preview (202) или ответ «уже сделано» (200). */
function checkIdempotencyKey(key: string | undefined): void {
  if (key !== undefined && !IDEMPOTENCY_KEY.test(key))
    throw new ProblemError({
      code: "malformed_request",
      what: "Idempotency-Key — от 1 до 200 печатных символов ASCII без пробелов.",
      param: "Idempotency-Key",
      status: 400,
    });
}

async function requireKazakhstan(conn: Connection): Promise<void> {
  if (!(await isKazakhstan(conn)))
    throw new ProblemError({
      code: "unsupported_profile",
      what: "По метаданным не удалось подтвердить 1С:Бухгалтерию для Казахстана — запись через API не выполняется.",
      hint: "Проверьте подключение и публикацию: GET /v1/system/capabilities.",
      status: 422,
    });
}

export async function previewWrite(ctx: OperationsContext, req: WriteRequest): Promise<OpResponse> {
  const { value } = await withReadScope(ctx.conn.client, () => buildPreview(ctx, req), WRITE_READS);
  return value;
}

async function buildPreview(ctx: OperationsContext, req: WriteRequest): Promise<OpResponse> {
  const store = storeOf(ctx);
  const connKey = connKeyOf(ctx.conn);
  checkIdempotencyKey(req.idempotencyKey);
  const fingerprint = fingerprintWriteInput(`rest:${req.kind}`, {
    connKey,
    resource: req.resource,
    id: req.id ?? null,
    action: req.action ?? null,
    body: req.body ?? null,
    ifMatch: req.ifMatch ?? null,
    postedPolicy: req.postedPolicy ?? null,
    organization: ctx.organizationHeader ?? null,
    ...(req.lines ? { lines: req.lines } : {}),
  });
  const idemKeyHash = req.idempotencyKey ? idempotencyKeyHash(connKey, req.idempotencyKey) : undefined;
  const previous = idemKeyHash
    ? await store.byKey(connKey, idemKeyHash)
    : await store.recentPreview(connKey, fingerprint, sameAccess(ctx));
  // Stateless-хит после изменения объекта — не отдавать старый basisVersion: ниже строится свежий предпросмотр
  // (старая операция не мутируется, её confirm по-прежнему отклоняется сверкой версии). Повтор с тем же явным
  // Idempotency-Key — настоящая идемпотентность, возвращается как есть.
  if (previous && (idemKeyHash || !(await staleVersionedPreview(ctx, previous))))
    return replayPreview(previous, fingerprint, store);
  await requireKazakhstan(ctx.conn);
  const core: CoreContext = {
    conn: ctx.conn,
    organizationHeader: ctx.organizationHeader,
  };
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
  // Generic create: явно недействительная ссылка (пометка на удаление/папка по точной коллекции)
  // останавливает запись до разрешения: 202 с writeBlocked, confirm откажет без POST/PATCH.
  // Приоритет — у рабочих блоков доступа (read-only, белый список): они проверяются первыми.
  let refBlock: { code: string; reason: string } | undefined;
  if (!block) {
    const invalid = await checkDocumentReferences(ctx.conn, plan, { labels: true });
    if (invalid) {
      const text = describeInvalidCreateReference(invalid);
      refBlock = {
        code: "invalid_reference",
        reason: `${text.reason} ${text.hint}`,
      };
    }
  }
  // KZT/KZT с явным курсом/кратностью ≠ 1: предупреждение rate_differs останавливает
  // запись до разрешения (202 с writeBlocked, confirm 403 без POST/PATCH) — как
  // недействительная ссылка. Приоритет — у блоков доступа и недействительных ссылок.
  let rateBlock: { code: string; reason: string } | undefined;
  if (
    !block &&
    !refBlock &&
    plan.kind === "create" &&
    plan.warnings?.some((w) => w.code === "rate_differs")
  ) {
    rateBlock = {
      code: "rate_differs",
      reason:
        "Для расчётов в тенге по тенговому договору курс и кратность должны быть равны 1. " +
        "Уберите курс и кратность (для тенге всегда 1/1) или исправьте на 1/1 и сделайте новый предпросмотр.",
    };
  }
  const effectiveBlock = block ?? refBlock ?? rateBlock;
  const changes = await changesOf(ctx.conn, plan).catch(() => undefined);
  const now = store.now();
  const id = `op_${randomUUID()}`;
  const repost = plan.steps.length === 3;
  // Создание, правка и проведение (PLAN2 PR 7): правила ресурса «что API не считает» и ожидаемые проводки из KZ_FLOW —
  // подсказка, а не расчёт. Пометка, снятие пометки и отмена проведения их не меняют.
  const shapes = plan.kind !== "delete" && (plan.kind !== "action" || plan.action === "post");
  const hints = shapes ? cardPostingHints(r, plan.entitySet) : undefined;
  // Имена ссылок для утверждаемой карточки — только чтение при формировании ответа (не команда записи, не пересчёт,
  // не body 1С): card.summary.known = { guid: "имя" }. При создании — всех ссылок документа, при правке — прежних и
  // новых значений изменённых реквизитов. Действия и файлы ссылок не меняют; без доказательства имя не выводим.
  const summaryKnown =
    plan.payload && typeof plan.payload === "object" && NAMED.has(plan.kind)
      ? await buildSummaryKnown(
          ctx.conn,
          plan.entitySet,
          ...(plan.kind === "create"
            ? [plan.payload as Record<string, unknown>]
            : changedReferences(plan, changes ?? [])),
        ).catch(() => undefined)
      : undefined;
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
    ...(idemKeyHash ? { idemKeyHash } : {}),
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
      ...(plan.lines
        ? {
            lines: {
              table: plan.lines.table,
              op: plan.lines.op,
              ...(plan.lines.lineNumber ? { lineNumber: plan.lines.lineNumber } : {}),
            },
          }
        : {}),
      ...(plannedId ? { plannedId, location: `${resourcePath(r)}/${plannedId}` } : {}),
      card: {
        title:
          plan.kind === "action"
            ? `${r.title}: ${plan.steps[0]?.title ?? plan.action}`
            : plan.lines
              ? `${r.title}: ${plan.steps.find((s) => s.op === "patch")?.title ?? "изменить строки"}`
              : `${r.title}: ${VERB[plan.kind].toLowerCase()}${r.kind === "document" && plan.kind === "create" ? " (черновик, без проведения)" : ""}`,
        steps: plan.steps.map((s, i) => ({ n: i + 1, ...s })),
        notes: shapes && r.writeNotes ? [...plan.notes, ...r.writeNotes] : plan.notes,
        ...(plan.postedTogether ? { postedTogether: plan.postedTogether } : {}),
        warnings: plan.warnings,
        ...(repost ? { repost: true, temporarilyUnposted: true } : {}),
        ...(hints ? { postingHints: hints } : {}),
        ...(summaryKnown && Object.keys(summaryKnown).length ? { summary: { known: summaryKnown } } : {}),
      },
      ...(changes ? { changes } : {}),
      payload: plan.payload ?? {},
      ...(plan.basisVersion ? { basisVersion: plan.basisVersion } : {}),
      ...(repost ? { postedPolicy: "repost" } : {}),
      writable: !effectiveBlock,
      ...(effectiveBlock ? { writeBlocked: effectiveBlock } : {}),
      equivalentTools: tools,
    },
  };
  // Тот же Idempotency-Key успел занять параллельный запрос (или другой процесс) — его операция.
  const stored = await store.add(op);
  if (stored.id !== op.id) return replayPreview(stored, fingerprint, store);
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

/**
 * Stateless-dedupe (без Idempotency-Key, по отпечатку за 10 минут) вернул недавний предпросмотр: убедиться, что
 * объект в 1С не изменился после него. Версия объекта в отпечаток не входит — одиночный post/unpost без тела и
 * If-Match даёт тот же отпечаток до и после правки документа, поэтому без этой проверки второй preview после
 * правки вернул бы старый operationId со старым basisVersion, а confirm — 412 version_mismatch.
 *
 * Проверяется только stateless-хит; повтор с тем же явным Idempotency-Key — настоящая идемпотентность и
 * возвращается как есть (его confirm при уходе версии по-прежнему отклоняется сверкой в executePlan).
 *
 * true — хит устарел (версия другая или её не перечитать: объект могли удалить — свежий prepare даст точную
 * ошибку вместо скрытия её старым preview): строить новый предпросмотр. false — объект тот же, replay прежней
 * операции. Старая операция не мутируется.
 */
async function staleVersionedPreview(ctx: OperationsContext, previous: Operation): Promise<boolean> {
  const basis = previous.plan.basisVersion;
  const entitySet = previous.plan.entitySet;
  const id = previous.plan.id;
  // Без версии и адреса объекта (create, вложение, инструмент без версии) проверять нечего — replay как раньше.
  if (!basis || !entitySet || !id) return false;
  try {
    const current = await ctx.conn.client.getEntity(
      `${entitySet}(guid'${id}')?$format=json&$select=Ref_Key,DataVersion`,
    );
    return tagOf(entityTag(current)) !== tagOf(basis);
  } catch {
    return true;
  }
}

/** Тот же запрос — прежняя операция (`replayed: true`); тот же Idempotency-Key с другим запросом — 422. */
function replayPreview(previous: Operation, fingerprint: string, store: OperationStore): OpResponse {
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
    headers: {
      "Content-Type": JSON_TYPE,
      Location: `/v1/operations/${previous.id}`,
    },
    body: view(previous, store, { replayed: true }),
  };
}

function writeCaller(ctx: OperationsContext): ToolCaller {
  if (!ctx.callWriteTool)
    throw new ProblemError({
      code: "internal_error",
      what: "Вызов инструментов сценариев недоступен в этом канале.",
      status: 500,
    });
  return ctx.callWriteTool;
}

/**
 * Предпросмотр сценария (PLAN2 PR 3): тело → аргументы MCP-инструмента → его предпросмотр (confirm=false, в 1С ничего
 * не пишется) → операция вида tool в статусе preview (202). Инструменту не хватает данных (варианты, вопросы) —
 * 200 needs_input без операции (DECISIONS2 #5). Тот же запрос (Idempotency-Key или отпечаток за 10 минут) — прежняя
 * операция, инструмент повторно не вызывается.
 */
// Эти инструменты меняют существующий объект и не назначают идентификатор предпросмотра MCP.
const directEdits = new Set([
  "write.counterparty.update_counterparty",
  "write.catalog.update_nomenclature",
  "write.document.update_power_of_attorney",
  "write.warehouse.update_kitting",
  "write.entity.move_to_folder",
  "write.snt.link_import_receipt",
  "write.accounting.set_operation_entries",
]);
function editHash(tool: string, sc: Record<string, unknown>) {
  return fingerprintWriteInput(tool, { ...sc, elapsedMs: undefined });
}
function workflowTarget(def: WorkflowDef, args: Record<string, unknown>): WorkflowDef {
  if (def.resource !== "fund-transfer") return def;
  const target = (
    {
      opv: "pension-transfers",
      so: "social-transfers",
      ep: "single-payment-transfers",
    } as Record<string, string>
  )[String(args.fund)];
  return target ? { ...def, target, stepResource: () => target } : def;
}
export async function previewTool(ctx: OperationsContext, req: ToolRequest): Promise<OpResponse> {
  let def = workflowOf(req.resource, req.action);
  const r = getResource(req.resource)!;
  if (!def)
    throw new ProblemError({
      code: "not_implemented",
      what: `POST ${resourcePath(r)}${req.action ? `/actions/${req.action}` : ""}: через REST /v1 пока не выполняется.`,
      hint: "Сейчас — MCP-инструментом write.* с предпросмотром и согласием пользователя.",
      useTool: r.tools?.find((t) => t.startsWith("write.")) ?? "write.operation.status",
      status: 501,
    });
  const store = storeOf(ctx);
  const connKey = connKeyOf(ctx.conn);
  checkIdempotencyKey(req.idempotencyKey);
  // Синонимы полей тела (сценарий с нормализацией) — предупреждениями в карточку и ответ.
  const normalized: CallWarning[] = [];
  const args = workflowArgs(def, req.body, normalized);
  def = workflowTarget(def, args);
  if (normalized.length) req = { ...req, warnings: [...(req.warnings ?? []), ...normalized] };
  const fingerprint = fingerprintWriteInput("rest:tool", {
    connKey,
    resource: def.resource,
    ...(def.action ? { action: def.action } : {}),
    body: args,
    organization: ctx.organizationHeader ?? null,
  });
  const idemKeyHash = req.idempotencyKey ? idempotencyKeyHash(connKey, req.idempotencyKey) : undefined;
  const previous = idemKeyHash
    ? await store.byKey(connKey, idemKeyHash)
    : await store.recentPreview(connKey, fingerprint, sameAccess(ctx));
  // Stateless-хит после изменения объекта — свежий предпросмотр вместо старого basisVersion (как в previewWrite).
  if (previous && (idemKeyHash || !(await staleVersionedPreview(ctx, previous))))
    return replayPreview(previous, fingerprint, store);
  await requireKazakhstan(ctx.conn);
  const call = writeCaller(ctx);
  // Организация (DECISIONS #7): поле тела → X-Organization → единственная в базе; несколько — 422 с перечнем.
  let organization: Record<string, unknown> | undefined;
  // Организацию задаёт основание (счёт quick-sale) — коннектор её не разрешает: пометка в карточке.
  const orgNote = def.organizationFrom?.(args);
  if (def.organizationArg && !orgNote) {
    const given = args[def.organizationArg];
    const org = await requestOrganization(ctx.conn, {
      explicit: typeof given === "string" ? given : undefined,
      header: ctx.organizationHeader,
      required: true,
    });
    if (org.organization) {
      args[def.organizationArg] = org.organization.ref;
      organization = {
        id: org.organization.ref,
        name: org.organization.name,
        source: org.source,
      };
    }
  }
  const answer = (body: Record<string, unknown>): OpResponse => ({
    status: 200,
    headers: { "Content-Type": JSON_TYPE },
    body: {
      ...body,
      warnings: [...(req.warnings ?? []), ...((body.warnings as CallWarning[] | undefined) ?? [])],
      traceId: ctx.traceId,
    },
  });
  // Подготовка инструментом чтения (ЭДВС): пока план не готов — needs_input; готов — аргументы записи из её ответа.
  let toolArgs = args;
  if (def.prepare) {
    const prepared = await call(def.prepare.tool, args);
    if (prepared.isError) throw toolProblem(prepared);
    const next = def.prepare.next(args, (prepared.structuredContent ?? {}) as Record<string, unknown>);
    if ("needsInput" in next) return answer(needsInputBody(def, next.needsInput, {}));
    if ("existing" in next) return answer(alreadyExists(def, next.existing)!);
    toolArgs = next.args;
  }
  const result = await call(def.tool, toolArgs);
  if (result.isError) throw toolProblem(result);
  const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
  // Объект уже есть (та же ТОРГ-12, тот же артикул) — операции нет, второй не создаётся.
  const existing = alreadyExists(def, sc);
  if (existing) return answer(existing);
  const asked = needsInput(def, sc);
  if (asked) return answer(asked);
  const toolOperationId = typeof sc.operationId === "string" ? sc.operationId : "";
  const previewHash =
    !toolOperationId && directEdits.has(def.tool) && sc.dryRun === true ? editHash(def.tool, sc) : undefined;
  if (!toolOperationId && !previewHash)
    throw new ProblemError({
      code: "internal_error",
      what: `${def.tool} не вернул operationId предпросмотра — подтверждать нечего.`,
      status: 502,
    });
  const c = toolCard(
    def,
    sc,
    previewHash ? [{ name: def.target }] : await plannedSteps(ctx.conn, def, toolOperationId),
  );
  const tools = [def.tool];
  const block = writeBlock(ctx, tools);
  const plan: WritePlan = {
    kind: "tool",
    resource: def.resource,
    ...(def.action ? { action: def.action } : {}),
    path: req.path || workflowPath(def),
    entitySet: "",
    steps: c.steps,
    writable: !block,
    warnings: [...(req.warnings ?? []), ...c.warnings],
    notes: orgNote ? [...c.notes, orgNote] : c.notes,
    // Confirm зовёт инструмент записи с теми же аргументами, что у предпросмотра (у ЭДВС — с планом подготовки).
    tool: {
      name: def.tool,
      args: toolArgs,
      operationId: toolOperationId,
      ...(previewHash ? { previewHash } : {}),
      steps: c.planned,
    },
  };
  const target = getResource(def.target)!;
  const now = store.now();
  const id = `op_${randomUUID()}`;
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
    ...(idemKeyHash ? { idemKeyHash } : {}),
    plan,
    ...(c.plannedId ? { plannedId: c.plannedId } : {}),
    tools,
    attempts: 0,
    preview: {
      method: req.method,
      path: req.path,
      resource: def.resource,
      kind: "tool",
      ...(def.action ? { action: def.action } : {}),
      ...(c.plannedId
        ? {
            plannedId: c.plannedId,
            location: `${resourcePath(target)}/${c.plannedId}`,
          }
        : {}),
      card: {
        title: c.title,
        steps: c.steps.map((s, i) => ({ n: i + 1, ...s })),
        ...(organization ? { organization } : {}),
        ...c.card,
        notes: plan.notes,
        warnings: plan.warnings,
      },
      changes: await changesOf(ctx.conn, plan),
      writable: !block,
      ...(block ? { writeBlocked: block } : {}),
      equivalentTools: tools,
    },
  };
  const stored = await store.add(op);
  if (stored.id !== op.id) return replayPreview(stored, fingerprint, store);
  logger.info(
    {
      operationId: id,
      resource: def.resource,
      kind: "tool",
      tool: def.tool,
      status: op.status,
      base: op.database,
      channel: ctx.channel,
      traceId: ctx.traceId,
      ...(TOOL_OPERATION_ID.test(toolOperationId) ? { toolOperationId } : {}),
    },
    "rest operation",
  );
  return {
    status: 202,
    headers: { "Content-Type": JSON_TYPE, Location: `/v1/operations/${id}` },
    body: view(op, store),
  };
}

/**
 * Предпросмотр вложения (PLAN2 PR 9, DECISIONS2 #3): тело проверяется до 1С (тип по расширению и сигнатуре, потолок),
 * затем владелец и справочник его файлов; операция вида attachment в статусе preview (202) с карточкой «имя, размер,
 * sha256, тип, владелец, plannedId файла». Байты — в журнале отдельно (store.putBlob, на диске зашифрованы), в
 * операции и ответах — только sha256. Тот же файл (Idempotency-Key или отпечаток за 10 минут) — прежняя операция.
 */
export async function previewAttachment(ctx: OperationsContext, req: AttachmentRequest): Promise<OpResponse> {
  const store = storeOf(ctx);
  const connKey = connKeyOf(ctx.conn);
  checkIdempotencyKey(req.idempotencyKey);
  const file = parseAttachmentBody(req.body, ctx.maxUploadBytes ?? MAX_ATTACHMENT_BYTES);
  const fingerprint = fingerprintWriteInput("rest:attachment", {
    connKey,
    resource: req.resource,
    id: req.id,
    name: file.name,
    sha256: file.sha256,
    description: file.description ?? null,
  });
  const idemKeyHash = req.idempotencyKey ? idempotencyKeyHash(connKey, req.idempotencyKey) : undefined;
  const previous = idemKeyHash
    ? await store.byKey(connKey, idemKeyHash)
    : await store.recentPreview(connKey, fingerprint, sameAccess(ctx));
  // Stateless-хит после изменения объекта — свежий предпросмотр вместо старого basisVersion (как в previewWrite).
  if (previous && (idemKeyHash || !(await staleVersionedPreview(ctx, previous))))
    return replayPreview(previous, fingerprint, store);
  await requireKazakhstan(ctx.conn);
  const plan = await prepareAttachment(
    { conn: ctx.conn, organizationHeader: ctx.organizationHeader },
    req.resource,
    req.id,
    file,
  );
  if (req.warnings?.length) plan.warnings = [...req.warnings, ...plan.warnings];
  const a = plan.attachment!;
  const r = getResource(plan.resource)!;
  // Ref_Key файла назначается заранее: confirm после потерянного ответа досверяет по нему, второго файла не будет.
  const plannedId = uuidV1();
  plan.payload = { Ref_Key: plannedId, ...(plan.payload ?? {}) };
  const tools = writeToolsFor(plan, r);
  const block = writeBlock(ctx, tools);
  const now = store.now();
  const id = `op_${randomUUID()}`;
  const location = attachmentLocation(a, plannedId);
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
    ...(idemKeyHash ? { idemKeyHash } : {}),
    plan,
    plannedId,
    tools,
    attempts: 0,
    preview: {
      method: req.method,
      path: req.path,
      resource: r.name,
      kind: plan.kind,
      id: plan.id,
      plannedId,
      location,
      card: {
        title: `${r.title}: прикрепить файл «${a.name}»`,
        steps: plan.steps.map((s, i) => ({ n: i + 1, ...s })),
        attachment: {
          name: a.name,
          size: a.size,
          sha256: a.sha256,
          contentType: a.contentType,
          extension: a.extension,
          owner: { id: plan.id, path: a.ownerPath, resource: r.name },
          filesCatalog: a.filesCatalog,
        },
        notes: plan.notes,
        warnings: plan.warnings,
      },
      changes: await changesOf(ctx.conn, plan),
      // Содержимое (ФайлХранилище_Base64Data) в предпросмотр и журнал операции не попадает — только sha256.
      payload: plan.payload,
      writable: !block,
      ...(block ? { writeBlocked: block } : {}),
      equivalentTools: tools,
    },
  };
  const stored = await store.add(op);
  if (stored.id !== op.id) return replayPreview(stored, fingerprint, store);
  await store.putBlob(id, file.bytes);
  logger.info(
    {
      operationId: id,
      resource: r.name,
      kind: plan.kind,
      status: op.status,
      size: a.size,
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
  if (req.lines)
    return prepareLines(core, req.resource, req.id!, req.lines, req.body, {
      ifMatch: req.ifMatch,
      postedPolicy: req.postedPolicy,
    });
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
      return prepareDelete(core, req.resource, req.id!, {
        ifMatch: req.ifMatch,
      });
    case "action":
      return prepareAction(core, req.resource, req.id!, req.action!, {
        ifMatch: req.ifMatch,
      });
    case "tool":
    case "attachment":
      throw new ProblemError({
        code: "internal_error",
        what: `Операция вида ${req.kind} готовится своим предпросмотром (previewTool / previewAttachment).`,
        status: 500,
      });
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
    ...(op.damaged
      ? {
          damaged: true,
          instruction: `Запись журнала не читается (${op.damaged}): повторная отправка заблокирована. Сверьте объект в 1С${op.plannedId ? ` по plannedId ${op.plannedId}` : ""}; нужна запись — новый предпросмотр.`,
        }
      : {}),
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
    ...(r.id
      ? {
          id: r.id,
          ...(r.location || res ? { location: r.location ?? `${resourcePath(res!)}/${r.id}` } : {}),
        }
      : {}),
    ...(r.posted !== undefined ? { posted: r.posted } : {}),
    ...(r.deleted !== undefined ? { deleted: r.deleted } : {}),
    steps: r.steps,
    ...(r.instruction ? { instruction: r.instruction } : {}),
    ...(op.reconciled ? { reconciled: true } : {}),
    ...(r.data ? { data: r.data } : {}),
    ...(r.verification ? { verification: r.verification } : {}),
  };
}

function notFound(ctx: OperationsContext, id: string): ProblemError {
  const memory = storeOf(ctx).kind === "memory";
  return new ProblemError({
    code: "operation_not_found",
    what: `Операции ${id} нет: неверный id, другая база или истёк срок хранения${memory ? ", либо коннектор перезапускался (журнал операций — в памяти процесса)" : ""}.`,
    hint: "Сделайте новый предпросмотр. Созданный ранее объект ищите по plannedId из прежнего предпросмотра.",
    param: "operationId",
    status: 404,
  });
}

/** Операция подключения или undefined (неверный id, чужая база, истёк срок хранения). */
export async function findOperation(ctx: OperationsContext, id: string): Promise<Operation | undefined> {
  return OPERATION_ID.test(id) ? storeOf(ctx).get(id, connKeyOf(ctx.conn)) : undefined;
}

/** Связь элемента списка с его основаниями — в журнале: её соблюдает и одиночное подтверждение. */
export async function linkOperation(
  ctx: OperationsContext,
  id: string,
  dependsOn: NonNullable<Operation["dependsOn"]>,
): Promise<void> {
  const saved = await storeOf(ctx).update(id, connKeyOf(ctx.conn), (op) => {
    op.dependsOn = dependsOn;
  });
  if (!saved) throw notFound(ctx, id);
}

const WRITTEN_STATES: readonly OperationStatus[] = ["applied", "already_applied", "applied_with_conflict"];

/**
 * Операции, объекты которых ещё не записаны, но уже нужны новому предпросмотру: договор — к создаваемому контрагенту,
 * поступление — к ним обоим. GUID назначен заранее, поэтому зависимый документ проверяется целиком до первой записи.
 * cards — карточки справочников, какими их запишет 1С, вместе с их собственными основаниями.
 */
export async function plannedParents(
  ctx: OperationsContext,
  ids: readonly string[],
): Promise<{ parents: NonNullable<Operation["dependsOn"]>; cards: PlannedCard[] }> {
  const parents: NonNullable<Operation["dependsOn"]> = [];
  const cards: PlannedCard[] = [];
  const seen = new Set<string>();
  const add = async (id: string, direct: boolean): Promise<void> => {
    if (seen.has(id)) return;
    seen.add(id);
    const op = await findOperation(ctx, id);
    if (!op) {
      if (direct) throw notFound(ctx, id);
      return;
    }
    const written = WRITTEN_STATES.includes(op.status);
    if (direct) {
      if (!op.plannedId || (!written && op.status !== "preview"))
        throw new ProblemError({
          code: "precondition_failed",
          what: op.plannedId
            ? "Предпросмотр основания больше не действует."
            : "Основание не создаёт объект с назначенным GUID.",
          hint: "Сделайте новый предпросмотр основания, затем зависимого документа.",
          param: "dependsOn",
          details: { basisOperation: id, basisStatus: op.status, writeAttempted: false },
          status: 409,
        });
      parents.push({ operationId: id, plannedId: op.plannedId });
    }
    if (written) return; // карточка уже в 1С
    cards.push(...(await cardsOf(ctx.conn, op)));
    for (const basis of op.dependsOn ?? []) await add(basis.operationId, false);
  };
  for (const id of new Set(ids)) await add(id, true);
  return { parents, cards };
}

async function cardsOf(conn: Connection, op: Operation): Promise<PlannedCard[]> {
  const found: Array<{ entitySet: string; ref: string; command: ODataEntity }> = [];
  if (op.plan.kind === "create" && op.plannedId && op.plan.payload)
    found.push({ entitySet: op.plan.entitySet, ref: op.plannedId, command: op.plan.payload as ODataEntity });
  else if (op.plan.tool) {
    const { client } = conn;
    const group = await client.operationEntry(op.plan.tool.operationId);
    const steps = await Promise.all(
      (group?.operationSteps ?? []).map((s) => s.operationId && client.operationEntry(s.operationId)),
    );
    for (const entry of [group, ...steps])
      if (entry && entry.refKey)
        found.push({
          entitySet: entry.entitySet,
          ref: entry.refKey,
          command: await client.preparedCommand(entry),
        });
  }
  const catalogs = found.filter((f) => f.entitySet.startsWith("Catalog_"));
  if (!catalogs.length) return [];
  const meta = await conn.getMetadata().catch(() => undefined);
  return catalogs.map((f) => plannedCard(f.entitySet, f.ref, f.command, meta?.entities.get(f.entitySet)));
}

/** Основание из списка ещё не записано — документ сослался бы на пустой GUID. */
async function requireDependencies(ctx: OperationsContext, op: Operation): Promise<void> {
  for (const basis of op.dependsOn ?? []) {
    const parent = await findOperation(ctx, basis.operationId);
    if (parent && WRITTEN_STATES.includes(parent.status)) {
      const id = guidOf(String(parent.result?.id ?? ""));
      if (!id || id === guidOf(basis.plannedId)) continue;
      // Вместо создания нашёлся прежний объект: согласованный документ ссылается на GUID, которого в 1С нет.
      throw new ProblemError({
        code: "precondition_failed",
        what: "Основание записано с другой ссылкой, чем в предпросмотре документа — в 1С ничего не отправлено.",
        hint: "Сделайте новый предпросмотр документа со ссылкой на записанный объект.",
        details: {
          basis: basis.plannedId,
          basisOperation: basis.operationId,
          written: id,
          writeAttempted: false,
        },
        status: 409,
      });
    }
    throw new ProblemError({
      code: "precondition_failed",
      what: "Документ-основание из этого списка ещё не записан — в 1С ничего не отправлено.",
      hint: "Сначала подтвердите основание, затем этот документ.",
      details: { basis: basis.plannedId, basisOperation: basis.operationId, writeAttempted: false },
      status: 409,
    });
  }
}

async function requireOp(ctx: OperationsContext, id: string): Promise<Operation> {
  const op = OPERATION_ID.test(id) ? await storeOf(ctx).get(id, connKeyOf(ctx.conn)) : undefined;
  if (!op) throw notFound(ctx, id);
  return op;
}

/** Запись журнала не читается: confirm и cancel заблокированы, файл не удаляется (PLAN2 PR 1). */
function damagedProblem(op: Operation): ProblemError {
  return new ProblemError({
    code: "operation_conflict",
    what: `Запись журнала операции ${op.id} повреждена (${op.damaged}) — повторная отправка заблокирована.`,
    hint: op.plannedId
      ? `Сверьте объект в 1С по plannedId: GET ${viewLocation(op) ?? op.plannedId}. Нужна запись — новый предпросмотр.`
      : "Сверьте объект в 1С (GET объекта). Нужна запись — новый предпросмотр.",
    details: {
      operationStatus: op.status,
      damaged: true,
      ...(op.plannedId ? { plannedId: op.plannedId } : {}),
    },
    status: 409,
  });
}

function viewLocation(op: Operation): string | undefined {
  const r = getResource(op.plan.resource);
  return r && op.plannedId ? `${resourcePath(r)}/${op.plannedId}` : undefined;
}

/** Запрос на запись 1С столько не выполняет: объекта (или правки) всё ещё нет — запись не состоялась. */
const NOT_WRITTEN_AFTER_MS = 15 * MINUTE;

interface Observed {
  result?: WriteResult;
  missing?: boolean;
  /** Документ был в 1С, но его удалили. */
  removed?: boolean;
}

/** Что показало чтение 1С: записано, точно не записано или пока не ясно (undefined). */
async function observeOutcome(ctx: OperationsContext, op: Operation): Promise<Observed | undefined> {
  if (op.plan.kind !== "tool") {
    const result = await reconcile(ctx.conn, op);
    return result ? { result } : { missing: true };
  }
  const plan = op.plan.tool;
  const base = workflowOf(op.plan.resource, op.plan.action);
  // У правок с отпечатком карточки своего журнала нет: сверять не с чем.
  if (!plan || plan.previewHash || !base || !ctx.callWriteTool) return undefined;
  const def = workflowTarget(base, plan.args);
  const status = await ctx.callWriteTool("write.operation.status", { operationId: plan.operationId });
  const sc = (status.structuredContent ?? {}) as Record<string, unknown>;
  const state = String(sc.status ?? "");
  // Расхождение инструмент отдаёт ошибкой, но документ при этом в 1С есть.
  if (state === "creation_conflict") return observeConflict(ctx, op, def, plan);
  if (status.isError) return undefined;
  if (state === "not_found" || state === "rejected" || state === "prepared") return { missing: true };
  const known = (state === "succeeded" || state === "found_reconciled") && typeof sc.ref === "string";
  // Журнал инструмента мог не сохраниться, а ссылка документа назначена в предпросмотре и есть в самой операции. Если по
  // ней пусто, без журнала это ничего не доказывает: первые шаги сценария могли записаться.
  const ref = known ? (sc.ref as string) : state === "not_in_journal" ? op.plannedId : undefined;
  if (!ref) return undefined;
  let actual: ODataEntity | undefined;
  for (const set of getResource(def.target)?.onecNames ?? []) {
    actual = await ctx.conn.client.readAssigned(set, ref).catch(() => undefined);
    if (actual) break;
  }
  if (!known && !actual) return undefined;
  const doc = {
    ref,
    ...((sc.number ?? actual?.Number) ? { number: sc.number ?? actual?.Number } : {}),
    ...(typeof actual?.Posted === "boolean" ? { posted: actual.Posted } : {}),
  };
  const outcome = toolOutcome(def, plan, {
    content: [],
    structuredContent: {
      created: true,
      reconciled: true,
      ...(def.resultKey ? { [def.resultKey]: doc } : doc),
      ...(Array.isArray(sc.operationSteps) ? { operationSteps: sc.operationSteps } : {}),
    },
  });
  return outcome.status === "applied" ? { result: outcome.result } : undefined;
}

/**
 * Документ по назначенной ссылке нашёлся, но часть полей отличается от отправленных. Ссылку назначили мы сами, поэтому
 * запись состоялась: исход известен, а отличия названы в verification. Раньше такая операция навсегда оставалась
 * «неизвестной», хотя документ в 1С был.
 */
async function observeConflict(
  ctx: OperationsContext,
  op: Operation,
  def: WorkflowDef,
  plan: NonNullable<WritePlan["tool"]>,
): Promise<Observed | undefined> {
  const { client } = ctx.conn;
  const ref = op.plannedId;
  const entry = ref ? await client.operationEntry(plan.operationId) : undefined;
  if (!ref || !entry) return undefined;
  const steps = entry.operationSteps ?? [];
  const candidates = steps.length
    ? await Promise.all(steps.map((s) => (s.operationId ? client.operationEntry(s.operationId) : undefined)))
    : [entry];
  const created = candidates.find((e) => e?.refKey?.toLowerCase() === ref.toLowerCase());
  if (!created) return undefined;
  const check = await checkObjects(ctx.conn, [
    { entitySet: created.entitySet, ref, ops: ["create"], fields: await client.preparedCommand(created) },
  ]);
  const seen = check?.objects[0];
  if (!check || !seen || seen.status === "unread") return undefined;
  // Расхождение нашли в самом документе — значит, он был записан, а теперь удалён. Расхождение в другом шаге
  // (договор, номенклатура) о документе ничего не говорит.
  if (seen.status === "missing")
    return created.state === "creation_conflict" ? { missing: true, removed: true } : undefined;
  const doc = {
    ref,
    ...(seen.number ? { number: seen.number } : {}),
    ...(typeof seen.posted === "boolean" ? { posted: seen.posted } : {}),
  };
  const outcome = toolOutcome(def, plan, {
    content: [],
    structuredContent: {
      created: true,
      reconciled: true,
      ...(def.resultKey ? { [def.resultKey]: doc } : doc),
      verification: checkSummary(check),
    },
  });
  if (outcome.status !== "applied") return undefined;
  const fields = seen.differences.map((d) => d.field);
  return {
    result: fields.length
      ? {
          ...outcome.result,
          outcome: "applied_with_conflict",
          instruction: `Документ записан в 1С, но часть полей отличается от согласованных: ${fields.join(", ")}. Создавать заново не нужно.`,
        }
      : outcome.result,
  };
}

/**
 * Исход записи неизвестен — спрашиваем саму 1С по назначенной в предпросмотре ссылке (или версии). Только чтение, повторной
 * отправки нет. Раньше исход выяснял лишь повторный confirm, и без него операция оставалась неизвестной навсегда, хотя
 * документ в 1С был.
 */
async function settleOnRead(ctx: OperationsContext, op: Operation): Promise<Operation> {
  if (op.status !== "outcome_unknown" || op.damaged) return op;
  const store = storeOf(ctx);
  const seen = await observeOutcome(ctx, op).catch(() => undefined);
  if (!seen) return op;
  if (seen.missing && !seen.removed && store.now() - op.updatedAt < NOT_WRITTEN_AFTER_MS) return op;
  const settled = await store.update(op.id, op.connKey, (cur) => {
    if (cur.status !== "outcome_unknown") return false; // тем временем досверил повторный confirm
    cur.updatedAt = store.now();
    if (seen.result) {
      cur.reconciled = true;
      cur.status = seen.result.outcome;
      cur.result = seen.result;
      cur.problem = undefined;
      return;
    }
    cur.status = "failed";
    cur.result = undefined;
    cur.problem = problemDetails(
      new ProblemError({
        code: "not_written",
        what: seen.removed
          ? "Документ был записан, но сейчас его в 1С нет."
          : "1С не ответила на запись, и записи в 1С нет.",
        hint: "Сделайте новый предпросмотр.",
        details: { writeAttempted: true, operationClosed: true, notApplied: true },
        status: 409,
      }),
      ctx.traceId,
    );
  });
  const now = settled ?? op;
  if (now.status !== "outcome_unknown") {
    if (now.plan.kind === "attachment") await store.dropBlob(now.id).catch(() => undefined);
    logger.info(
      {
        operationId: now.id,
        resource: now.plan.resource,
        kind: now.plan.kind,
        status: now.status,
        ...((now.result?.id ?? now.plannedId) ? { ref: now.result?.id ?? now.plannedId } : {}),
        base: now.database,
        traceId: ctx.traceId,
      },
      "rest operation settled on read",
    );
  }
  return now;
}

export async function getOperation(ctx: OperationsContext, id: string): Promise<OpResponse> {
  const op = await settleOnRead(ctx, await requireOp(ctx, id));
  return {
    status: 200,
    headers: { "Content-Type": JSON_TYPE },
    body: view(op, storeOf(ctx)),
  };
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

/**
 * GET /v1/operations?status=&limit= — недавние операции этого подключения, новые первыми. `status=outcome_unknown` —
 * что сверить с 1С после сбоя (DECISIONS2 #10); у них в строке plannedId.
 */
export async function listOperations(
  ctx: OperationsContext,
  query: Record<string, unknown>,
): Promise<OpResponse> {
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
  const { ops, total } = await storeOf(ctx).list(connKeyOf(ctx.conn), statuses as OperationStatus[], limit);
  return {
    status: 200,
    headers: { "Content-Type": JSON_TYPE },
    body: {
      page: { limit, hasMore: total > limit, complete: total <= limit },
      appliedFilters: { ...(statuses.length ? { status: statuses } : {}) },
      traceId: ctx.traceId,
      data: ops.map((o) => ({
        operationId: o.id,
        status: o.status,
        ...(o.method ? { method: o.method, path: o.path } : {}),
        resource: o.plan.resource,
        kind: o.plan.kind,
        title: (o.preview.card as { title?: string } | undefined)?.title,
        createdAt: iso(o.createdAt),
        updatedAt: iso(o.updatedAt),
        ...(o.status === "preview" ? { expiresAt: iso(o.expiresAt) } : {}),
        ...(o.plannedId && o.status !== "preview" ? { plannedId: o.plannedId } : {}),
        ...(o.damaged ? { damaged: true } : {}),
      })),
    },
  };
}

/** POST /v1/operations/{id}/cancel: отменить предпросмотр (повтор — тот же ответ). Выполненную — нельзя. */
export async function cancelOperation(ctx: OperationsContext, id: string): Promise<OpResponse> {
  const store = storeOf(ctx);
  const found = await requireOp(ctx, id);
  if (found.damaged) throw damagedProblem(found);
  let replayed = false;
  // Переход — под замком с перечитыванием: параллельный confirm (в т.ч. из другого процесса) не проскочит.
  const op =
    (await store.update(id, found.connKey, (cur) => {
      replayed = cur.status === "cancelled";
      if (cur.status !== "preview" && cur.status !== "expired") return false;
      cur.status = "cancelled";
      cur.updatedAt = store.now();
    })) ?? found;
  if (op.damaged) throw damagedProblem(op);
  if (replayed)
    return {
      status: 200,
      headers: { "Content-Type": JSON_TYPE },
      body: view(op, store, { replayed: true }),
    };
  if (op.status !== "cancelled")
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
  if (op.plan.kind === "attachment") await store.dropBlob(op.id).catch(() => undefined);
  logger.info(
    {
      operationId: op.id,
      status: op.status,
      base: op.database,
      traceId: ctx.traceId,
    },
    "rest operation",
  );
  return {
    status: 200,
    headers: { "Content-Type": JSON_TYPE },
    body: view(op, store),
  };
}

/**
 * Шапка с курсом взаиморасчётов: доказанное противоречие KZT/KZT, пропущенное предпросмотром, — отказ до записи
 * (403, без POST). Чтения недоступны — пропускаем.
 */
async function currencyProblem(conn: Connection, plan: WritePlan): Promise<ProblemError | undefined> {
  if (plan.kind !== "create" || !plan.payload) return undefined;
  const header = await ensureHeaderCurrency(conn, plan.entitySet, plan.payload).catch(() => undefined);
  if (header?.rateMismatch)
    return new ProblemError({
      code: "precondition_failed",
      what: header.rateMismatch,
      hint: "Ничего не записано. Сделайте новый предпросмотр с курсом 1 и кратностью 1 для тенге.",
      param: "КурсВзаиморасчетов",
      status: 403,
    });
  // Валюта договора изменилась (или договор перепроверен иначе) после показа чистой шапки:
  // явная валюта подписанной команды теперь противоречит валюте взаиморасчётов.
  // Подписанную команду не меняем — отказ и новый предпросмотр. Предпросмотр, уже
  // показавший currency_differs, подтверждает осознанно — его не блокируем.
  if (header?.mismatch && !plan.warnings?.some((w) => w.code === "currency_differs"))
    return new ProblemError({
      code: "precondition_failed",
      what: header.mismatch,
      hint: "Валюта договора изменилась после предпросмотра. Ничего не записано. Сделайте новый предпросмотр.",
      param: "ВалютаДокумента_Key",
      status: 403,
    });
  return undefined;
}

/** Недействительная ссылка в документе — отказ до записи. */
async function assertCurrentReferences(conn: Connection, plan: WritePlan): Promise<void> {
  const invalid = await checkDocumentReferences(conn, plan);
  if (!invalid) return;
  const text = describeInvalidCreateReference(invalid);
  throw new ProblemError({ code: "invalid_reference", what: text.reason, hint: text.hint, status: 403 });
}

/**
 * POST /v1/operations/{id}/confirm (канал и токен бэкенда проверены маршрутизатором). Повтор не пишет второй раз:
 * завершённая операция отдаёт сохранённый результат (`replayed: true`), идущая — ждёт ту же запись, после
 * неизвестного исхода — досверка по назначенной ссылке / версии и только потом (если в 1С ничего не дошло) отправка.
 */
export async function confirmOperation(ctx: OperationsContext, id: string): Promise<OpResponse> {
  const store = storeOf(ctx);
  for (;;) {
    const op = await requireOp(ctx, id);
    const pending = store.running.get(op.id);
    if (!pending) {
      // Место занимается синхронно после чтения: параллельный confirm этого процесса ждёт, а не пишет второй раз.
      let done!: () => void;
      store.running.set(
        op.id,
        new Promise<void>((resolve) => {
          done = resolve;
        }),
      );
      try {
        return await confirmClaimed(ctx, store, op);
      } finally {
        store.running.delete(op.id);
        done();
      }
    }
    await pending;
    const after = await requireOp(ctx, id);
    if (FINISHED.has(after.status)) return confirmResponse(after, true);
  }
}

/** Статусы, в которых confirm отдаёт сохранённый ответ и ничего не пишет. */
const FINISHED: ReadonlySet<OperationStatus> = new Set([
  "applied",
  "already_applied",
  "applied_with_conflict",
  "incomplete",
  "outcome_unknown",
  "failed",
]);

/** Можно ли выполнять: отменён / истёк / повреждён — ошибка; завершён — сохранённый ответ; иначе undefined. */
function settled(op: Operation, store: OperationStore): OpResponse | undefined {
  if (op.damaged) throw damagedProblem(op);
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
      return undefined;
    default:
      return confirmResponse(op, true);
  }
}

async function confirmClaimed(
  ctx: OperationsContext,
  store: OperationStore,
  op: Operation,
): Promise<OpResponse> {
  const early = settled(op, store);
  if (early) return early;
  if (op.plan.previewOnly)
    throw new ProblemError({
      code: "write_disabled",
      what: `Создание ${op.plan.path} отключено: доступны чтение и предпросмотр (DECISIONS #11).`,
      hint: `Используйте ${getResource(op.plan.resource)?.useInstead ?? "manual-entries"} с согласием.`,
      status: 403,
    });
  const block = writeBlock(ctx, op.tools);
  if (block)
    throw new ProblemError({
      code: block.code,
      what: block.reason,
      status: 403,
    });
  // Недействительная ссылка или KZT/KZT-противоречие, пойманные предпросмотром:
  // подтверждать нечего — отказ без POST/PATCH, даже если повторное чтение на
  // confirm тех же сведений уже не даёт (связь пропала, справочник недоступен).
  const storedBlock = (op.preview as { writeBlocked?: unknown }).writeBlocked;
  const storedCode =
    storedBlock !== null && typeof storedBlock === "object"
      ? (storedBlock as { code?: unknown }).code
      : undefined;
  const storedReason =
    storedBlock !== null && typeof storedBlock === "object"
      ? (storedBlock as { reason?: unknown }).reason
      : undefined;
  if (
    (storedCode === "invalid_reference" || storedCode === "rate_differs") &&
    typeof storedReason === "string"
  )
    throw new ProblemError({
      code: storedCode,
      what: storedReason,
      hint:
        storedCode === "rate_differs"
          ? "Уберите курс и кратность (для тенге всегда 1/1) и сделайте новый предпросмотр."
          : "Выберите действующее значение и сделайте новый предпросмотр.",
      status: 403,
    });
  // Отказ окончателен только по свежим чтениям: общие с соседними документами могли устареть на полминуты.
  const { client } = ctx.conn;
  if (await withSharedReads(client, () => currencyProblem(ctx.conn, op.plan))) {
    const { value: problem } = await withReadScope(client, () => currencyProblem(ctx.conn, op.plan));
    if (problem) throw problem;
  }
  await requireDependencies(ctx, op);
  // Пометка могла появиться после предпросмотра: перед записью create перепроверяем ссылки
  // (пачки по коллекциям, без GET на строку и без полного справочника).
  if (!op.attempts) {
    const current = () => assertCurrentReferences(ctx.conn, op.plan);
    await withSharedReads(client, current).catch(current);
  }
  // Замок выполнения: другой процесс на том же томе уже пишет эту операцию — 409, без второй записи.
  const lock = await store.acquire(op.id);
  if (!lock)
    throw new ProblemError({
      code: "operation_conflict",
      what: "Операция сейчас выполняется (другой экземпляр коннектора).",
      hint: `Проверьте состояние: GET /v1/operations/${op.id}; повторный confirm после завершения отдаст тот же результат.`,
      details: { operationStatus: "executing" },
      status: 409,
    });
  try {
    let retry = false;
    let response: OpResponse | undefined;
    // Под замком — свежее состояние с диска: его мог завершить или отменить другой процесс.
    const current = await store.update(op.id, op.connKey, (cur) => {
      response = settled(cur, store);
      if (response) return false;
      // Повтор после неизвестного исхода или перехваченного замка — сначала досверка с 1С.
      retry = cur.status !== "preview" || lock.takenOver;
      cur.status = "executing";
      cur.attempts += 1;
      cur.confirmedAt ??= store.now();
      cur.updatedAt = store.now();
    });
    if (!current) throw notFound(ctx, op.id);
    if (current.damaged) throw damagedProblem(current);
    if (response) return response;
    const check = await trackWritten(() => execute(ctx, current, retry));
    current.updatedAt = store.now();
    await store.save(current);
    // Файл вложения после результата не нужен (результат остаётся); исход неизвестен — нужен для повтора.
    if (current.plan.kind === "attachment" && current.status !== "outcome_unknown")
      await store.dropBlob(current.id).catch(() => undefined);
    const answer = confirmResponse(current, false);
    return check && current.status !== "failed"
      ? { ...answer, body: { ...(answer.body as object), verification: check } }
      : answer;
  } finally {
    await lock.release();
  }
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

/** Байтов файла вложения в журнале нет (или не те): в 1С ничего не отправлено — операция failed, нужен новый предпросмотр. */
class AttachmentContentMissing extends ProblemError {}

/** Исход записи не известен: запрос мог дойти до 1С (обрыв, недоступность, таймаут, непроверенная запись). */
function unknownOutcome(e: unknown): boolean {
  if (e instanceof AttachmentContentMissing) return false;
  if (e instanceof UncertainWrite) return true;
  if (e instanceof WriteReview) return e.report.outcome !== "applied_with_conflict";
  if (e instanceof ProblemError)
    return e.problem.code === "operation_conflict" || e.problem.code === "outcome_unknown";
  return e instanceof ODataError && (e.kind === "unavailable" || isLostWriteResponse(e));
}

/**
 * Confirm сценария: тот же инструмент с теми же аргументами, confirm=true и его operationId — сверку карточки и payload,
 * групповую запись и квитанцию делает журнал инструмента. Повтор после неизвестного исхода (retry) — сначала
 * write.operation.status: всё создано — инструмент отдаст квитанцию из журнала без записи; ничего не ушло (prepared) —
 * обычный confirm; иначе — снова «исход неизвестен», без вызова записи.
 */
async function runTool(
  call: ToolCaller,
  def: WorkflowDef,
  plan: NonNullable<WritePlan["tool"]>,
  retry: boolean,
): Promise<ToolOutcome> {
  if (plan.previewHash) {
    if (retry)
      return {
        status: "outcome_unknown",
        problem: uncertainProblem("Сверьте изменения в базе. Повторная отправка отключена."),
      };
    const check = await call(plan.name, { ...plan.args, confirm: false });
    if (check.isError || editHash(plan.name, check.structuredContent ?? {}) !== plan.previewHash)
      return {
        status: "failed",
        problem: staleProblem(def, "Данные изменились. Подготовьте новую карточку."),
      };
    return toolOutcome(def, plan, await call(plan.name, { ...plan.args, confirm: true }));
  }
  if (retry) {
    const status = await call("write.operation.status", {
      operationId: plan.operationId,
    });
    const sc = (status.structuredContent ?? {}) as Record<string, unknown>;
    const state = String(sc.status ?? "");
    const steps = Array.isArray(sc.operationSteps)
      ? (sc.operationSteps as Array<Record<string, unknown>>).map((s) => ({
          name: s.name,
          state: s.state,
          ...(s.savedRef ? { ref: s.savedRef } : {}),
        }))
      : undefined;
    if (status.isError)
      return def.noToolReplay
        ? journalOutcome(def, plan, {
            status: "unverifiable",
            problem: toolProblem(status).problem.what,
          })!
        : {
            status: "outcome_unknown",
            problem: uncertainProblem(
              `Досверка по журналу ${def.tool} не удалась: ${toolProblem(status).problem.what}`,
            ),
          };
    if (state === "rejected")
      return {
        status: "failed",
        problem: new ProblemError({
          code: "onec_rejected",
          what: "1С отклонила запись шага сценария — в 1С ничего не создано.",
          hint: "Исправьте причину и сделайте новый предпросмотр.",
          details: { ...(steps ? { operationSteps: steps } : {}) },
          status: 422,
        }),
      };
    // Инструмент вне ветки повтора server.ts (ЭДВС): исход — только по журналу; prepared — обычный confirm ниже.
    if (def.noToolReplay) {
      const settled = journalOutcome(def, plan, sc);
      if (settled) return settled;
    } else if (!["prepared", "succeeded", "found_reconciled"].includes(state))
      return {
        status: "outcome_unknown",
        problem: uncertainProblem(
          (typeof sc.problem === "string" && sc.problem) ||
            `Состояние операции ${def.tool}: ${state || "неизвестно"}.`,
          { toolStatus: state, ...(steps ? { operationSteps: steps } : {}) },
        ),
      };
  }
  const result = await call(plan.name, {
    ...plan.args,
    confirm: true,
    operationId: plan.operationId,
  });
  if (staleCandidate(result)) {
    // Отказ «нужен новый предпросмотр» без needsNewCard: 412, только если журнал инструмента подтверждает, что
    // ничего не отправлено; иначе — обычный разбор ответа.
    const status = await call("write.operation.status", {
      operationId: plan.operationId,
    }).catch(() => undefined);
    const state = (status?.structuredContent as Record<string, unknown> | undefined)?.status;
    if (status && !status.isError && state === "prepared")
      return { status: "failed", problem: staleProblem(def, textOf(result)) };
  }
  return toolOutcome(def, plan, result);
}

/** Инструмент не назвал исход: расхождение полей видно сразу, потерянный ответ 1С — с паузами. Только чтение. */
async function settleTool(
  ctx: OperationsContext,
  op: Operation,
  problem: ProblemError,
): Promise<WriteResult | undefined> {
  const conflict = [problem.problem.details?.toolOutcome, problem.problem.details?.toolStatus].includes(
    "creation_conflict",
  );
  for (const delay of conflict ? [0] : (ctx.settleDelaysMs ?? [])) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const seen = await observeOutcome(ctx, op).catch(() => undefined);
    if (seen?.result) return seen.result;
  }
  return undefined;
}

async function executeTool(ctx: OperationsContext, op: Operation, retry: boolean): Promise<void> {
  const plan = op.plan.tool;
  const baseDef = workflowOf(op.plan.resource, op.plan.action);
  const def = baseDef && plan ? workflowTarget(baseDef, plan.args) : baseDef;
  let outcome: ToolOutcome;
  if (!def || !plan || !ctx.callWriteTool)
    // До вызова инструмента: в 1С ничего не ушло.
    outcome = {
      status: "failed",
      problem: new ProblemError({
        code: "internal_error",
        what: `Сценарий ${op.plan.resource} не исполняется в этом процессе — в 1С ничего не записано.`,
        status: 500,
      }),
    };
  else
    try {
      outcome = await runTool(ctx.callWriteTool, def, plan, retry);
    } catch (e) {
      // Вызов оборвался (таймаут, сбой процесса инструмента): запись могла дойти — повтор confirm досверит.
      outcome = {
        status: "outcome_unknown",
        problem:
          e instanceof ProblemError && unknownOutcome(e)
            ? e
            : uncertainProblem(
                `Вызов ${plan.name} прервался: ${e instanceof Error ? e.message : String(e)}.`,
              ),
      };
    }
  if (outcome.status === "outcome_unknown") {
    const found = await settleTool(ctx, op, outcome.problem);
    if (found) outcome = { status: "applied", result: found, reconciled: true };
  }
  if (outcome.status === "applied") {
    op.result = outcome.result;
    op.problem = undefined;
    op.status = outcome.result.outcome;
    if (retry || outcome.reconciled) op.reconciled = true;
  } else {
    op.result = undefined;
    op.problem = problemDetails(outcome.problem, ctx.traceId);
    op.status = outcome.status;
  }
}

/** Результат вложения: 201, Location файла, что записано и совпало ли прочитанное из 1С содержимое. */
function attachmentResult(op: Operation, check: Record<string, unknown>): WriteResult {
  const a = op.plan.attachment!;
  const fileId = op.plannedId!;
  const location = attachmentLocation(a, fileId);
  return {
    outcome: "applied",
    resource: op.plan.resource,
    id: fileId,
    location,
    steps: [{ op: "create", status: "done" }],
    data: {
      attachment: {
        id: fileId,
        name: a.name,
        size: a.size,
        sha256: a.sha256,
        contentType: a.contentType,
        filesCatalog: a.filesCatalog,
        owner: { id: op.plan.id, path: a.ownerPath },
        path: location,
      },
      contentCheck: check,
    },
    ...(check.verified === false
      ? {
          instruction:
            `Файл записан в 1С (${a.filesCatalog}, ${fileId}), но прочитанное содержимое не подтверждено (${String(check.reason ?? "sha256 не совпал")}). ` +
            `Откройте файл в 1С или GET ${location}; повторно не отправляем.`,
        }
      : {}),
  };
}

/**
 * Запись вложения: байты — из журнала (sha256 сверяется с планом), POST элемента справочника файлов с назначенным
 * Ref_Key (потерянный ответ досверяет клиент OData по нему же; содержимое и его тип при сверке не сравниваются —
 * представление содержимого в 1С проверяет перечитывание ниже). Содержимое — base64 с полем типа «…_Type» (без него 1С — 400);
 * тип добавляется здесь, а не в плане: так его получат и предпросмотры, сохранённые в журнале до исправления.
 */
async function executeAttachment(ctx: OperationsContext, op: Operation): Promise<WriteResult> {
  const plan = op.plan;
  const a = plan.attachment!;
  const blob = await storeOf(ctx).getBlob(op.id);
  if (!blob || sha256Hex(blob) !== a.sha256)
    throw new AttachmentContentMissing({
      code: "operation_conflict",
      what: `Содержимое файла «${a.name}» в журнале операций ${blob ? "не совпадает с предпросмотром" : "недоступно"} — в 1С ничего не отправлено.`,
      hint: "Сделайте новый предпросмотр с тем же файлом.",
      details: { resend: false },
      status: 409,
    });
  const command = {
    ...(plan.payload ?? {}),
    Ref_Key: op.plannedId!,
    [FILE_CONTENT_TYPE]: FILE_CONTENT_TYPE_VALUE,
    [FILE_CONTENT]: blob.toString("base64"),
  };
  await ctx.conn.client.create(plan.entitySet, command, undefined, (c) =>
    Object.fromEntries(Object.entries(c).filter(([k]) => k !== FILE_CONTENT && k !== FILE_CONTENT_TYPE)),
  );
  return attachmentResult(op, await readBackCheck({ conn: ctx.conn }, a, op.plannedId!));
}

/** Объект обычной операции REST: вид, GUID и отправленные значения известны из плана. */
function plannedObject(op: Operation): WrittenObject | undefined {
  const { plan } = op;
  const ref = op.plannedId ?? plan.id;
  if (plan.kind === "tool" || !ref) return undefined;
  const { Ref_Key: _ref, ...fields } = (plan.payload ?? {}) as Record<string, unknown>;
  const ops: WrittenObject["ops"] = [];
  for (const step of plan.steps) {
    if (step.op === "create" || step.op === "patch" || step.op === "post" || step.op === "unpost")
      ops.push(step.op);
    else ops.push("patch");
    if (step.op === "post") fields.Posted = true;
    if (step.op === "unpost") fields.Posted = false;
    if (step.op === "mark-deleted") fields.DeletionMark = true;
    if (step.op === "restore") fields.DeletionMark = false;
  }
  return { entitySet: plan.entitySet, ref: ref.toLowerCase(), ops, fields };
}

/**
 * 1С не ответила на запись. Спрашиваем её саму: по назначенной ссылке или версии видно, дошла ли команда. Ничего не
 * отправляем повторно. undefined — за отведённое время не выяснилось.
 */
async function settleUnknown(ctx: OperationsContext, op: Operation): Promise<WriteResult | undefined> {
  for (const delay of ctx.settleDelaysMs ?? []) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const found = await reconcile(ctx.conn, op);
      if (found) return found;
    } catch (e) {
      if (e instanceof ProblemError) return undefined;
    }
  }
  return undefined;
}

/** Исполнение и проверка записанного. Полный итог (с документом и движениями) — только в живом ответе. */
async function execute(
  ctx: OperationsContext,
  op: Operation,
  retry: boolean,
): Promise<WriteCheck | undefined> {
  const started = performance.now();
  const core: CoreContext = {
    conn: ctx.conn,
    organizationHeader: ctx.organizationHeader,
  };
  if (op.plan.kind === "tool") await executeTool(ctx, op, retry);
  else
    try {
      const reconciled = retry ? await reconcile(ctx.conn, op) : undefined;
      if (reconciled) op.reconciled = true;
      else if (retry) {
        // Сначала досверяем прежнюю попытку, проверяем ссылки только перед фактическим повтором.
        await assertCurrentReferences(ctx.conn, op.plan);
      }
      const result =
        reconciled ??
        (op.plan.kind === "attachment" ? await executeAttachment(ctx, op) : await executePlan(core, op.plan));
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
          steps: op.plan.steps.map((s) => ({
            op: s.op,
            status: "done" as const,
          })),
          instruction:
            "Запись дошла, но объект за это время менял кто-то ещё (версия сдвинулась больше чем на 1). Откройте объект и проверьте поля" +
            (e.report.differingFields?.length ? `: ${e.report.differingFields.join(", ")}` : "") +
            ".",
        };
        op.problem = undefined;
      } else {
        const refused = postNotApplied(op.plan, e);
        const unknown = !refused && unknownOutcome(e);
        const found = unknown ? await settleUnknown(ctx, op) : undefined;
        if (found) {
          op.result = found;
          op.problem = undefined;
          op.status = found.outcome;
          op.reconciled = true;
        } else {
          op.problem = problemDetails(refused ?? e, ctx.traceId);
          op.status = unknown ? "outcome_unknown" : "failed";
        }
      }
    }
  let check: WriteCheck | undefined = op.result?.verification;
  const target = plannedObject(op);
  if (target && op.status !== "failed" && op.status !== "outcome_unknown")
    // Прочитанное этой же операцией после записи второй раз не запрашиваем.
    check = await checkObjects(ctx.conn, [{ ...target, seen: seenAfterWrite(target.entitySet, target.ref) }]);
  if (op.result && check) op.result.verification = checkSummary(check);
  const seen = check && mainObject(check, op.result?.id);
  const durationMs = Math.round(performance.now() - started);
  const ref = op.result?.id ?? op.plannedId ?? op.plan.id;
  logger.info(
    {
      operationId: op.id,
      resource: op.plan.resource,
      ...(op.plan.entitySet ? { entitySet: op.plan.entitySet } : {}),
      kind: op.plan.kind,
      status: op.status,
      attempts: op.attempts,
      durationMs,
      ...(ref ? { ref } : {}),
      ...(typeof op.result?.posted === "boolean" ? { posted: op.result.posted } : {}),
      ...(typeof op.result?.deleted === "boolean" ? { deleted: op.result.deleted } : {}),
      ...(op.problem ? { errorCode: op.problem.code } : {}),
      base: op.database,
      traceId: ctx.traceId,
    },
    "rest operation",
  );
  if (op.plan.kind !== "tool") {
    const writeOutcome: WriteOutcome =
      op.status === "failed"
        ? "error"
        : op.status === "outcome_unknown"
          ? "unknown"
          : op.status === "applied_with_conflict" ||
              op.status === "incomplete" ||
              check?.status === "different" ||
              Boolean(op.result?.instruction)
            ? "discrepancy"
            : "ok";
    emitConnectorWrite({
      transport: "rest",
      operationId: op.id,
      resource: op.plan.resource,
      ...(op.plan.entitySet ? { entitySet: op.plan.entitySet } : {}),
      kind: op.plan.kind,
      status: op.status,
      writeOutcome,
      outcome: writeOutcome === "error" ? "error" : "ok",
      attempts: op.attempts,
      durationMs,
      ...(ref ? { ref } : {}),
      ...(seen?.number ? { number: seen.number } : {}),
      ...(seen?.date ? { date: seen.date.slice(0, 19) } : {}),
      ...(seen?.total !== undefined ? { total: seen.total } : {}),
      ...(typeof (seen?.posted ?? op.result?.posted) === "boolean"
        ? { posted: seen?.posted ?? op.result?.posted }
        : {}),
      ...(typeof op.result?.deleted === "boolean" ? { deleted: op.result.deleted } : {}),
      ...(op.plan.kind === "create" && op.result ? { created: true } : {}),
      ...(check ? { verification: check.status } : {}),
      ...(seen?.differences.length
        ? { differingFields: seen.differences.map((d) => d.field).slice(0, 25) }
        : {}),
      ...(op.reconciled ? { reconciled: true } : {}),
      ...(op.result?.instruction ? { problem: sanitize(op.result.instruction, { maxString: 300 }) } : {}),
      ...(op.problem
        ? {
            errorCode: op.problem.code,
            errorMessage: sanitize(op.problem.detail ?? op.problem.title, {
              maxString: 300,
            }),
          }
        : {}),
      database: op.database,
      ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
    });
  }
  // Исход неизвестен — отдельная строка для разбора (DECISIONS2 #10): что сверить, по какой ссылке. Без тел.
  if (op.status === "outcome_unknown")
    logger.warn(
      {
        operationId: op.id,
        resource: op.plan.resource,
        kind: op.plan.kind,
        ...(op.plannedId ? { plannedId: op.plannedId } : op.plan.id ? { objectId: op.plan.id } : {}),
        base: op.database,
        traceId: ctx.traceId,
      },
      "rest operation outcome unknown",
    );
  return check;
}

/**
 * Досверка после неизвестного исхода: создание — чтение по назначенному Ref_Key; правка и действия — версия и
 * состояние объекта. undefined — в 1С ничего не дошло, можно отправить снова (для создания — с той же ссылкой).
 * Объект изменился не так, как в плане, — 409 operation_conflict: повторно не отправляем.
 */
async function reconcile(conn: Connection, op: Operation): Promise<WriteResult | undefined> {
  const { plan } = op;
  const r = getResource(plan.resource)!;
  // Вложение: файл по назначенному Ref_Key есть — записан прежней попыткой, повторно не отправляем.
  if (plan.kind === "attachment") {
    const found = await conn.client.readAssigned(plan.entitySet, op.plannedId!);
    return found
      ? attachmentResult(op, await readBackCheck({ conn }, plan.attachment!, op.plannedId!))
      : undefined;
  }
  if (plan.kind === "create") {
    const found = await conn.client.readAssigned(plan.entitySet, op.plannedId!);
    if (!found) return undefined;
    return bankCreationResult(
      plan,
      {
        outcome: "applied",
        resource: plan.resource,
        id: op.plannedId!,
        ...(r.kind === "document" ? { posted: found.Posted === true } : {}),
        steps: [{ op: "create", status: "done" }],
      },
      found,
    );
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
      // Часть построчной правки сверяется по строкам; часть из PATCH объекта — как раньше (только шапка).
      const fieldsMatch = Object.entries(plan.payload ?? {}).every(([k, v]) =>
        Array.isArray(v)
          ? !plan.lines || sameRows(current[k], v)
          : (v !== null && typeof v === "object") || sameValue(current[k], v),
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

/** Часть в 1С совпадает с планом построчной правки: столько же строк, присланные колонки — те же значения. */
function sameRows(current: unknown, planned: unknown[]): boolean {
  if (!Array.isArray(current) || current.length !== planned.length) return false;
  const byNumber = new Map(
    (current as Array<Record<string, unknown>>).map((row) => [String(row?.LineNumber), row]),
  );
  return planned.every((p) => {
    const want = p as Record<string, unknown>;
    const got = byNumber.get(String(want.LineNumber));
    return (
      !!got &&
      Object.entries(want).every(([k, v]) => k.endsWith("_Type") || k.includes("@") || sameValue(got[k], v))
    );
  });
}

/** Ответ confirm: 201 (создано, Location) / 200 (изменено, исход неизвестен, частично) / problem+json (отказ). */
function confirmResponse(op: Operation, replayed: boolean): OpResponse {
  const r = getResource(op.plan.resource)!;
  if (op.status === "failed" && op.problem)
    return {
      status: op.problem.status,
      headers: { "Content-Type": PROBLEM_TYPE },
      body: {
        ...op.problem,
        operationId: op.id,
        operationStatus: op.status,
        replayed,
      },
    };
  const base = {
    operationId: op.id,
    status: op.status,
    replayed,
    resource: r.name,
  };
  // Сценарий без повтора (ЭДВС): журнал инструмента исход не подтвердил — 409, повторной отправки не будет.
  if (op.status === "outcome_unknown" && op.plan.kind === "tool" && op.problem?.code === "operation_conflict")
    return {
      status: 409,
      headers: { "Content-Type": PROBLEM_TYPE },
      body: {
        ...op.problem,
        operationId: op.id,
        operationStatus: op.status,
        replayed,
      },
    };
  if (op.status === "outcome_unknown")
    return {
      status: 200,
      headers: { "Content-Type": JSON_TYPE },
      body: {
        ...base,
        outcome: "outcome_unknown",
        retryable: true,
        instruction:
          "Исход записи неизвестен. Не создавайте заново: повторите POST …/confirm — он сначала досверит " +
          `объект${op.plannedId ? ` по назначенной ссылке ${op.plannedId}` : " по версии"} и отправит запись, только если в 1С её нет. Статус — GET /v1/operations/${op.id}.`,
        ...(op.problem ? { problem: op.problem } : {}),
      },
    };
  const result = op.result ? resultBody(op) : {};
  // Сценарий создаёт документ (и при нужде договор, номенклатуру): 201 и Location документа, как у создания;
  // вложение — 201 и Location файла (…/{id}/attachments/{fileId}).
  const created =
    (op.plan.kind === "create" ||
      (op.plan.kind === "tool" && !isEditing(op.plan)) ||
      op.plan.kind === "attachment") &&
    op.status === "applied";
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
