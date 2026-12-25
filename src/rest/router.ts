import { serverVersion } from "../version.js";
import { WRITE_READS, withReadScope } from "../odata/read-scope.js";
import { confirmList, previewList } from "./operation-list.js";
import { isDocumentHistorySet } from "../core/prepare/document-history.js";
import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { guidValue } from "../odata/guid.js";
import { findPaymentsForInvoice, isInvoiceEntitySet } from "../core/linked-payments.js";
import { requestOrganization } from "../core/organization.js";
import { isPaymentHistorySet } from "../core/payment-context.js";
import { locateRef } from "../odata/locate-ref.js";
import type { CallWarning } from "../tools/call-log.js";
import { bulkRead } from "../core/bulk-read.js";
import {
  getResourceItem,
  completeDrafts,
  similarDocs,
  listLines,
  listResource,
  methodNotAllowed,
  requireResource,
  resolveTarget,
  type CoreContext,
  type LinesSpec,
} from "../core/engine.js";
import { apiIndex, describeResource, groupIndex, resolveName } from "../core/describe.js";
import { searchDocuments } from "../core/document-search.js";
import {
  cancelOperation,
  confirmOperation,
  defaultOperationStore,
  getOperation,
  listOperations,
  previewAttachment,
  previewTool,
  previewWrite,
  type OperationsContext,
  type WriteRequest,
} from "../core/operations.js";
import { prepareRest } from "../core/prepare/rest.js";
import {
  BANK_LOOKUP_FILTERS,
  BANK_LOOKUP_HINT,
  fullIban,
  lookupBankAccountByIban,
  lookupBankAccountsByCounterparty,
  lookupScopedBankAccount,
} from "../core/bank-lookup.js";
import { itemActions } from "../core/workflow-inputs.js";
import { workflowOf } from "../core/workflows.js";
import type { OperationStore } from "../core/operation-store.js";
import { problemDetails } from "../core/problem-details.js";
import { callToolData, runReport, type ToolCaller } from "../core/reports.js";
import { parseParams, type RawQuery } from "../core/query.js";
import {
  GROUPS,
  getResource,
  objectResource,
  resolveResource,
  resourceForEntitySet,
  resourcePath,
  subresourcesOf,
  type GroupName,
  type Method,
  type ResourceDef,
} from "../core/registry/index.js";
import { buildOpenApi } from "./openapi.js";

/**
 * Маршрутизатор REST `/v1` (план §2–§8, §10). Не зависит от транспорта: его вызывают HTTP-режим (src/rest/http.ts,
 * за той же аутентификацией, что /mcp) и MCP-шлюз onec.request (DECISIONS #2).
 *
 * GET: индекс, группы, схема, resolve, OpenAPI, списки и объекты ресурсов первой волны, подресурсы, отчёты, система,
 * операции. Запись (этап 4): POST коллекции, PUT/PATCH/DELETE объекта, строки …/lines/{table}[/{n}] (волна 2, PR 2)
 * и actions post/unpost/restore, сценарии /v1/workflows/* и действие items/actions/copy-import-item через
 * MCP-инструмент (волна 2, PR 3–5), вложения POST …/{id}/attachments (волна 2, PR 9) — только предпросмотр (202,
 * operationId, src/core/operations.ts); записывает POST /v1/operations/{id}/confirm — только с токеном бэкенда
 * (DECISIONS #3), через шлюз — никогда. Ресурсы «только чтение» — 405 с Allow и подсказкой; записи, которые REST пока
 * не выполняет самостоятельно (например, расчёт зарплаты), обслуживаются внешними приложениями.
 */

export interface RestContext {
  /** Подключение к базе (X-OneC-Connection / database). Нет — только маршруты по реестру (индекс, схема, resolve). */
  conn?: Connection | undefined;
  /** Заголовок X-Organization (DECISIONS #7). */
  organizationHeader?: string | undefined;
  /** Вызов MCP-инструмента чтения (отчёты, проводки, движения, печать…). */
  callTool?: ToolCaller | undefined;
  /**
   * Вызов пишущего MCP-инструмента сценария (src/rest/tool-caller.ts, toolWriteCaller: только REST_TOOL_WRITES). Получают
   * только сценарии /v1/workflows/* и confirm их операций; маршрутам чтения он не передаётся.
   */
  callWriteTool?: ToolCaller | undefined;
  /** Откуда запрос: HTTP (rag-buh) или MCP-шлюз агента (onec.request) — шлюзу confirm запрещён всегда. */
  channel: "http" | "gateway";
  /** Подтверждение записи: задан ли ODATA_REST_CONFIRM_TOKEN и совпал ли он в запросе (только HTTP). */
  confirm?: { configured: boolean; authorized: boolean } | undefined;
  /** Белый список пишущих MCP-инструментов командного режима (ODATA_HTTP_WRITE_TOOLS); нет — без ограничения. */
  writeTools?: ReadonlySet<string> | undefined;
  /** Хранилище операций (по умолчанию — общее для процесса). */
  operations?: OperationStore | undefined;
  /** Потолок файла вложения (ODATA_REST_MAX_UPLOAD_BYTES; по умолчанию 10 МБ). */
  maxUploadBytes?: number | undefined;
  /** Описания инструментов общего режима (GET /v1/tools). */
  tools?: (() => Promise<unknown[]>) | undefined;
  /** Паузы сверки по GUID после потерянного ответа 1С (ODATA_REST_SETTLE_DELAYS_MS). */
  settleDelaysMs?: readonly number[] | undefined;
  traceId?: string | undefined;
}

export interface RestRequest {
  method: string;
  /** Путь с `/v1` (`/v1/documents/sales`) или без него. */
  path: string;
  query?: Record<string, unknown> | undefined;
  body?: unknown;
  /** Заголовки записи: If-Match (ETag из GET) и Idempotency-Key. */
  headers?: { ifMatch?: string | undefined; idempotencyKey?: string | undefined } | undefined;
}

export interface RestResponse {
  status: number;
  headers: Record<string, string>;
  body?: unknown;
  /** Двоичный ответ (PDF печатной формы, файл вложения). */
  binary?: { data: Buffer; contentType: string; fileName?: string | undefined };
}

const JSON_TYPE = "application/json; charset=utf-8";
const PROBLEM_TYPE = "application/problem+json; charset=utf-8";

const ENTITY_KINDS = new Set([
  "catalog",
  "document",
  "accumulation-register",
  "information-register",
  "chart-of-accounts",
]);

/** Обработать запрос: любой сбой — problem+json (RFC 9457) с кодом, статусом и traceId. */
export async function dispatch(ctx: RestContext, req: RestRequest): Promise<RestResponse> {
  const traceId = ctx.traceId ?? randomUUID();
  try {
    const res = await route({ ...ctx, traceId }, req);
    return { ...res, headers: { "X-Trace-Id": traceId, ...res.headers } };
  } catch (e) {
    return problemResponse(e, traceId);
  }
}

export function problemResponse(e: unknown, traceId: string): RestResponse {
  const body = problemDetails(e, traceId);
  const headers: Record<string, string> = { "Content-Type": PROBLEM_TYPE, "X-Trace-Id": traceId };
  if (Array.isArray(body.allow)) headers.Allow = (body.allow as string[]).join(", ");
  if (body.status === 503) headers["Retry-After"] = "30";
  return { status: body.status, headers, body };
}

const ok = (body: unknown, headers: Record<string, string> = {}, status = 200): RestResponse => ({
  status,
  headers: { "Content-Type": JSON_TYPE, ...headers },
  body,
});

function notAllowed(allow: string[], what: string, extra: Record<string, unknown> = {}): ProblemError {
  return new ProblemError({
    code: "method_not_allowed",
    what,
    allowedValues: allow,
    details: { allow, ...extra },
    status: 405,
  });
}

const notFound = (what: string, extra: Record<string, unknown> = {}): ProblemError =>
  new ProblemError({ code: "resource_unknown", what, status: 404, ...extra });

function requireConn(ctx: RestContext): Connection {
  if (!ctx.conn)
    throw new ProblemError({
      code: "malformed_request",
      what: "Нужно подключение к базе 1С: заголовок X-OneC-Connection (HTTP) или параметр database (MCP).",
      status: 400,
    });
  return ctx.conn;
}

function requireCaller(ctx: RestContext): ToolCaller {
  if (!ctx.callTool)
    throw new ProblemError({ code: "internal_error", what: "Инструменты чтения недоступны.", status: 500 });
  return ctx.callTool;
}

const core = (ctx: RestContext): CoreContext => ({
  conn: requireConn(ctx),
  organizationHeader: ctx.organizationHeader,
});

const opsCtx = (ctx: RestContext): OperationsContext => ({
  conn: requireConn(ctx),
  organizationHeader: ctx.organizationHeader,
  channel: ctx.channel,
  writeTools: ctx.writeTools,
  store: ctx.operations,
  callWriteTool: ctx.callWriteTool,
  maxUploadBytes: ctx.maxUploadBytes,
  settleDelaysMs: ctx.settleDelaysMs,
  traceId: ctx.traceId,
});

/**
 * Мутирующий запрос → предпросмотр операции (202). Параметры запроса — только postedPolicy у PUT/PATCH (остальные
 * — 422, тихого пропуска нет); тело — JSON-объект (у DELETE и действий — пустое).
 */
async function writePreview(
  ctx: RestContext,
  req: RestRequest,
  r: ResourceDef,
  write: Omit<WriteRequest, "resource" | "method" | "path" | "body" | "ifMatch" | "idempotencyKey">,
  warnings: CallWarning[],
): Promise<RestResponse> {
  const q = queryOf(req);
  noParams(req, write.kind === "patch" || write.kind === "replace" ? ["postedPolicy"] : []);
  // Удаление строки — без тела, как DELETE объекта.
  const needsBody = write.lines
    ? write.lines.op !== "delete"
    : write.kind === "create" || write.kind === "patch" || write.kind === "replace";
  if (!needsBody && req.body !== undefined && !(isPlainObject(req.body) && !Object.keys(req.body).length))
    throw new ProblemError({
      code: "malformed_request",
      what: `${req.method.toUpperCase()} ${req.path}: тело не нужно — передайте пустое.`,
      status: 400,
    });
  if (needsBody && !isPlainObject(req.body))
    throw new ProblemError({
      code: "malformed_request",
      what: write.lines
        ? write.lines.op === "replace"
          ? 'Тело PUT …/lines/{table} — JSON-объект {"rows": [строки]}.'
          : "Тело — JSON-объект строки: колонки (реквизиты 1С или английские синонимы)."
        : "Тело запроса — JSON-объект с полями (общие поля по-английски, реквизиты 1С, tables).",
      hint: `Поля ресурса — GET /v1/schema/${r.name}.`,
      status: 400,
    });
  const res = await previewWrite(opsCtx(ctx), {
    ...write,
    resource: r.name,
    method: req.method.toUpperCase(),
    path: req.path,
    ...(needsBody ? { body: req.body } : {}),
    ifMatch: req.headers?.ifMatch,
    idempotencyKey: req.headers?.idempotencyKey,
    ...(q.postedPolicy !== undefined ? { postedPolicy: String(q.postedPolicy) } : {}),
    warnings,
  });
  return withTrace(res, ctx);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** Параметры запроса без пустых значений; повтор параметра — массив (грамматика ядра сама решит, ошибка ли это). */
const queryOf = (req: RestRequest): RawQuery => req.query ?? {};

function noParams(req: RestRequest, allowed: readonly string[] = []): void {
  const extra = Object.keys(queryOf(req)).filter((k) => !allowed.includes(k));
  if (extra.length)
    throw new ProblemError({
      code: "unknown_filter",
      what: `Параметры ${extra.join(", ")} здесь не поддерживаются.`,
      param: extra[0]!,
      allowedValues: [...allowed],
      status: 422,
    });
}

function segmentsOf(path: string): string[] {
  const clean = path.split("?")[0]!.replace(/\/+$/, "");
  const rest = clean.replace(/^\/?v1(?=\/|$)/, "");
  if (rest === clean && clean !== "" && !clean.startsWith("/v1") && clean.startsWith("/"))
    throw notFound(`Путь ${path} вне API: все ресурсы — под /v1.`, { details: { useEndpoint: "/v1" } });
  try {
    return rest
      .split("/")
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
  } catch {
    throw new ProblemError({
      code: "malformed_request",
      what: `Неверная кодировка пути ${path}.`,
      status: 400,
    });
  }
}

async function route(ctx: RestContext, req: RestRequest): Promise<RestResponse> {
  const method = req.method.toUpperCase();
  const segs = segmentsOf(req.path);
  const get = (handler: () => Promise<RestResponse> | RestResponse, allow = ["GET"]) => {
    if (method !== "GET" && method !== "HEAD")
      throw notAllowed(allow, `${method} не поддерживается для ${req.path}: только ${allow.join(", ")}.`);
    return handler();
  };

  if (!segs.length) return get(() => ok(apiIndex()));
  const [head, ...tail] = segs;
  switch (head) {
    case "prepare":
      if (tail.length) throw notFound("У подготовки нет подресурсов.");
      if (method !== "POST") throw notAllowed(["POST"], "Для подготовки нужен POST.");
      noParams(req);
      return ok(await prepareRest(requireConn(ctx), req.body, ctx.organizationHeader));
    case "read":
      // Много списков 1С целиком за один вызов: для серверных сценариев. Модели закрыт — ответ на мегабайты.
      if (tail.length || ctx.channel === "gateway")
        throw notFound("Пакетное чтение недоступно.", { useEndpoint: "/v1" });
      if (method !== "POST") throw notAllowed(["POST"], "Для пакетного чтения нужен POST.");
      noParams(req);
      return ok({ data: await bulkRead(requireConn(ctx), req.body) });
    case "openapi.json":
      return get(() => ok(buildOpenApi()));
    case "resolve":
      return get(async () => {
        noParams(req, ["name"]);
        const name = String(queryOf(req).name ?? "").trim();
        if (!name)
          throw new ProblemError({
            code: "invalid_value",
            what: "Нужен параметр name: имя 1С, русское название или алиас.",
            param: "name",
            status: 422,
          });
        return ok(resolveName(name, ctx.conn ? await ctx.conn.available() : undefined));
      });
    case "schema":
      return get(async () => {
        noParams(req);
        if (!tail.length)
          throw notFound("Укажите ресурс: /v1/schema/{resource}.", { details: { useEndpoint: "/v1" } });
        const schema = tail.join("/");
        return ok(
          await describeResource(
            /^(?:catalogs\/)?bank-accounts\/lookup$/.test(schema) ? "bank-accounts" : schema,
            ctx.conn,
          ),
        );
      });
    case "tools":
      return get(() => toolSchemas(ctx, req, tail));
    case "operations":
      return operations(ctx, req, method, tail);
    case "registers":
      if (!tail.length)
        return get(() =>
          ok({
            group: "registers",
            groups: GROUPS.filter((g) => g.name.startsWith("registers/")).map((g) => ({
              name: g.name,
              title: g.title,
              path: `/v1/${g.name}`,
              hint: g.hint,
            })),
          }),
        );
      return groupRoute(ctx, req, method, `registers/${tail[0]}`, tail.slice(1));
    default:
      return groupRoute(ctx, req, method, head!, tail);
  }
}

/** /v1/{group}[/{resource}[/…]] */
async function groupRoute(
  ctx: RestContext,
  req: RestRequest,
  method: string,
  group: string,
  rest: string[],
): Promise<RestResponse> {
  const g = GROUPS.find((x) => x.name === group);
  if (!g) {
    // /v1/sales, /v1/Document_РеализацияТоваровУслуг: чтение узнанного раздела — сразу, иначе подсказка пути.
    const known = isRead(method) ? resolveResource(group, { allowFuzzy: false })?.resource : undefined;
    if (known && ENTITY_KINDS.has(known.kind))
      return entityRoute(ctx, req, method, known, rest, [movedPath(group, known)]);
    const hit = resolveResource([group, ...rest].join("/"), { allowFuzzy: true }) ?? resolveResource(group);
    throw notFound(`Группы «${group}» нет в API.`, {
      hint: hit
        ? `Ресурс — ${resourcePath(hit.resource)}.`
        : "Группы — GET /v1, поиск — GET /v1/resolve?name=…",
      param: "group",
      allowedValues: GROUPS.map((x) => x.name),
      ...(hit ? { suggestion: resourcePath(hit.resource) } : {}),
      details: { useEndpoint: hit ? resourcePath(hit.resource) : "/v1/resolve" },
    });
  }
  if (!rest.length) {
    if (method !== "GET" && method !== "HEAD")
      throw notAllowed(["GET"], `${method} к группе не применяется.`);
    // Документы с отборами — поиск сразу по всем видам; без отборов — перечень разделов.
    if (g.name === "documents" && Object.keys(queryOf(req)).some((key) => key !== "limit"))
      return ok(await searchDocuments(core(ctx), queryOf(req)));
    noParams(req, ["limit"]); // список разделов отдаётся целиком
    return ok(await groupIndex(g.name, ctx.conn));
  }
  const { r, warnings } = resourceInGroup(g.name, rest[0]!, method);
  const sub = rest.slice(1);
  switch (r.kind) {
    case "report":
    case "system":
      if (sub.length) throw notFound(`У ${resourcePath(r)} нет подресурсов.`);
      if (method !== "GET" && method !== "HEAD")
        throw notAllowed(
          ["GET"],
          `${resourcePath(r)} — ${r.kind === "report" ? "отчёт" : "системный ресурс"}: только GET.`,
          r.kind === "report" ? { useEndpoint: "/v1/documents" } : {},
        );
      return reportResponse(ctx, r, req, warnings);
    case "workflow":
      if (sub.length) throw notFound(`У ${resourcePath(r)} нет подресурсов.`);
      if (method !== "POST") throw notAllowed(["POST"], `${resourcePath(r)} — сценарий записи: только POST.`);
      return toolAction(ctx, req, r, undefined, warnings);
    case "accounting-entries":
      if (sub.length) throw notFound(`У ${resourcePath(r)} нет подресурсов.`);
      if (method !== "GET" && method !== "HEAD") throw methodNotAllowed(r, writeMethod(method));
      return entries(ctx, r, req, warnings);
    default:
      if (!ENTITY_KINDS.has(r.kind)) throw notFound(`${resourcePath(r)} не обслуживается REST.`);
      return entityRoute(ctx, req, method, r, sub, warnings);
  }
}

const isRead = (method: string): boolean => method === "GET" || method === "HEAD";

const movedPath = (from: string, r: ResourceDef): CallWarning => ({
  code: "autocorrected",
  level: "info",
  param: "resource",
  from,
  to: r.name,
  detail: `Путь /v1/${from} принят как ${resourcePath(r)}.`,
});

/**
 * Раздел, который точно узнан, но лежит в другой группе: /v1/documents/snt — это /v1/e-docs/snt. Только для чтения и
 * только объекты 1С: у отчёта другие параметры и другой ответ. «payroll-accruals» среди документов — сами документы
 * начисления, а не одноимённый отчёт.
 */
function otherGroup(group: GroupName, name: string): ResourceDef | undefined {
  const own = /^payroll-(.+)/.exec(name)?.[1];
  const payroll = own ? resolveResource(own, { allowFuzzy: false })?.resource : undefined;
  if (payroll?.group === "payroll" && (group === "documents" || group === "payroll")) return payroll;
  const known = resolveResource(name, { allowFuzzy: false })?.resource;
  return known && known.group !== group && ENTITY_KINDS.has(known.kind) ? known : undefined;
}

/**
 * Ресурс в группе: каноническое имя; алиас (чтение — ещё и нечёткий) — с предупреждением; из другой группы — на чтении
 * с предупреждением, на записи 404.
 */
function resourceInGroup(
  group: GroupName,
  name: string,
  method: string,
): { r: ResourceDef; warnings: CallWarning[] } {
  const direct = getResource(group === "workflows" && name === "kitting" ? "create-kitting" : name);
  if (direct?.group === group) return { r: direct, warnings: [] };
  const moved = isRead(method) ? otherGroup(group, name) : undefined;
  if (moved) return { r: moved, warnings: [movedPath(`${group}/${name}`, moved)] };
  let hit: { r: ResourceDef; warnings: CallWarning[] } | undefined;
  try {
    hit = requireResource(name, { write: method !== "GET" && method !== "HEAD" });
  } catch (e) {
    if (!(e instanceof ProblemError)) throw e;
    const object = method === "GET" || method === "HEAD" ? objectResource(name, group) : undefined;
    if (object?.group === group) return { r: object, warnings: [] };
    const p = e.problem;
    throw new ProblemError({
      ...p,
      what: `В /v1/${group} нет ресурса «${name}».`,
      hint: p.hint ?? `Ресурсы группы — GET /v1/${group}.`,
    });
  }
  if (hit.r.group !== group)
    throw notFound(`В /v1/${group} нет ресурса «${name}»: это ${resourcePath(hit.r)}.`, {
      param: "resource",
      suggestion: resourcePath(hit.r),
      details: { useEndpoint: resourcePath(hit.r) },
    });
  return hit;
}

const HTTP_TO_METHOD: Record<string, Method> = {
  POST: "create",
  PUT: "replace",
  PATCH: "patch",
  DELETE: "delete",
};
const writeMethod = (method: string): Method => HTTP_TO_METHOD[method] ?? "create";

/** Сценарий или действие на коллекции через MCP-инструмент (PLAN2 PR 3–5): тело — аргументы инструмента. */
async function toolAction(
  ctx: RestContext,
  req: RestRequest,
  r: ResourceDef,
  action: string | undefined,
  warnings: CallWarning[],
): Promise<RestResponse> {
  noParams(req);
  const body = req.body ?? (action ? {} : undefined);
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new ProblemError({ code: "malformed_request", what: "Ожидаются поля объекта.", status: 400 });
  const bound = { ...body } as Record<string, unknown>;
  if (action) {
    const key = itemActions[action === "patch" ? "patch:" + r.name : action]?.[1];
    if (key) bound[key] = segmentsOf(req.path).at(action === "patch" ? -1 : -3);
    if (["copy", "move", "create-folder"].includes(action)) {
      const available = await requireConn(ctx).available();
      bound.entitySet = r.onecNames.find((n) => available.has(n)) ?? r.onecNames[0];
    }
  }
  const res = await previewTool(opsCtx(ctx), {
    resource: r.name,
    ...(action ? { action } : {}),
    body: bound,
    idempotencyKey: req.headers?.idempotencyKey,
    method: req.method,
    path: req.path,
    warnings,
  });
  return withTrace(res, ctx);
}

const ITEM_PARAMS = ["fields", "expand"] as const;
/** Параметры списка, которые у одной карточки ничего не меняют: из-за них чтение не отклоняется. */
const CARD_IGNORED = ["limit", "organization"] as const;

/**
 * Контракт чтения для агента: вместе с карточкой счёта (GET …/customer-invoices/{id},
 * …/supplier-invoices/{id}) и с точечным списком по номеру (1 активное совпадение)
 * отдаются реальные связанные платежи всех опубликованных платёжных типов этого
 * направления плюс доказательство полноты (scope/complete) или ограничения.
 *
 * Бэкенд ради этих данных читает ровно: карточку счёта (уже прочитана), затем
 * bounded-выборки Document_ПлатежноеПоручениеВходящее +
 * Document_ПлатежныйОрдерПоступлениеДенежныхСредств для счёта покупателю либо
 * Document_ПлатежноеПоручениеИсходящее +
 * Document_ПлатежныйОрдерСписаниеДенежныхСредств для счёта поставщика — фильтр
 * Организация+Контрагент+DeletionMark=false, top 120 на вид, сортировка
 * Date desc, Ref_Key asc, без предикатов по сумме и собственному счёту, плюс
 * справочник Catalog_Валюты для кодов. Ничего поштучно по GUID, никаких широких
 * чтений на обычных списках. TOON: обычные JSON-примитивы, losslessly кодируются.
 */
const INVOICE_RESOURCES = new Set(["customer-invoices", "supplier-invoices"]);

const readApiRef = (value: unknown): string | undefined => {
  if (typeof value === "string") return guidValue(value) ?? undefined;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const id = (value as Record<string, unknown>).id;
    if (typeof id === "string") return guidValue(id) ?? undefined;
  }
  return undefined;
};

/** Точное обогащение счёта платежами: без чтений, если счёт не счёт, удалён или без стороны. */
async function invoicePayments(
  ctx: RestContext,
  r: ResourceDef,
  entitySet: string,
  data: Record<string, unknown>,
): Promise<{ linkedPayments: unknown[]; linkedPaymentCheck: unknown } | undefined> {
  if (!INVOICE_RESOURCES.has(r.name) || !isInvoiceEntitySet(entitySet)) return undefined;
  if (data.deleted !== false) return undefined;
  const id = readApiRef(data.id);
  const org = readApiRef(data.organization);
  const cp = readApiRef(data.counterparty);
  if (!id || !org || !cp) return undefined;
  const header = ctx.organizationHeader?.trim();
  if (header && header.length) {
    if (guidValue(header) !== org) {
      const selected = await requestOrganization(ctx.conn!, { header, required: true }).catch(
        () => undefined,
      );
      if (selected?.organization?.ref !== org) return undefined;
    }
  }
  const currency = readApiRef(data.currency);
  const found = await findPaymentsForInvoice(requireConn(ctx), entitySet, {
    id,
    organization: org,
    counterparty: cp,
    ...(currency ? { currency } : {}),
    ...(typeof data.number === "string" ? { number: data.number } : {}),
    ...(typeof data.date === "string" ? { date: data.date } : {}),
  }).catch(() => ({
    linkedPayments: [],
    linkedPaymentCheck: {
      status: "incomplete" as const,
      complete: false,
      needsChoice: false,
      settlementVerified: false,
      explanation: "Не удалось полностью проверить связанные платежи. Сверьте их в журнале 1С.",
    },
  }));
  return found ?? undefined;
}

async function entityRoute(
  ctx: RestContext,
  req: RestRequest,
  method: string,
  r: ResourceDef,
  sub: string[],
  warnings: CallWarning[],
): Promise<RestResponse> {
  const isGet = method === "GET" || method === "HEAD";
  // Прямой путь чтения банковских реквизитов (только GET): точный счёт по IBAN
  // или счета однозначного контрагента — без цепочек поиска и без N+1.
  // `lookup` не может быть Ref_Key (ссылки — GUID), коллизии с объектом нет.
  if (r.name === "bank-accounts" && sub.length === 1 && sub[0] === "lookup") {
    if (!isGet)
      throw notAllowed(["GET"], `${method} не поддерживается для ${resourcePath(r)}/lookup: только GET.`);
    return bankLookup(ctx, req, warnings);
  }
  // Коллекция: GET — список; POST — создание (предпросмотр операции).
  if (!sub.length) {
    if (isGet) return list(ctx, r, req, warnings);
    if (method === "POST" && r.methods.includes("create"))
      return writePreview(ctx, req, r, { kind: "create" }, warnings);
    throw methodNotAllowed(r, writeMethod(method));
  }
  // Похожие для массива документов: POST {ids: […]} или GET ?ids=a,b. Только чтение.
  if (sub[0] === "similar-docs" && sub.length === 1 && subresourcesOf(r).includes("similar-docs")) {
    if (!isGet && method !== "POST") throw notAllowed(["GET", "POST"], "similar-docs — только чтение.");
    return similarList(ctx, req, r, isGet, warnings);
  }
  // Дозаполнить черновики по проведённым документам: POST {items: [{key, draft}]}. Только чтение.
  if (sub[0] === "complete" && sub.length === 1 && r.kind === "document") {
    if (method !== "POST")
      throw notAllowed(["POST"], "complete — POST {items: [{key, draft}]}, только чтение.");
    return completeList(ctx, req, r, warnings);
  }
  // Действие на коллекции: POST /actions/{name}.
  if (sub[0] === "actions") {
    const action = r.actions.find((a) => a.collection && a.name === sub[1]);
    if (sub.length !== 2 || !action)
      throw new ProblemError({
        code: "action_unknown",
        what: `У ${resourcePath(r)} нет действия на коллекции «${sub[1] ?? ""}».`,
        allowedValues: r.actions.filter((a) => a.collection).map((a) => a.name),
        status: 404,
      });
    if (method !== "POST") throw notAllowed(["POST"], "Действия вызываются методом POST.");
    // Действие-инструмент (copy-import-item, PLAN2 PR 5) — механизм сценариев: предпросмотр → операция tool.
    if (workflowOf(r.name, action.name)) return toolAction(ctx, req, r, action.name, warnings);
    throw notFound("Неизвестное действие.");
  }
  const id = sub[0]!;
  if (sub.length === 1) {
    if (isGet) {
      noParams(req, [...ITEM_PARAMS, ...CARD_IGNORED]);
      const q = queryOf(req);
      const ignored = CARD_IGNORED.filter((k) => q[k] !== undefined);
      if (ignored.length)
        warnings.push({
          code: "ignored_param",
          ...(ignored.includes("organization") ? {} : { level: "info" as const }),
          param: ignored[0]!,
          detail: `Карточка по id одна: ${ignored.join(", ")} на неё не влияет.`,
        });
      const res = await getResourceItem(core(ctx), r.name, id, {
        context: method === "GET",
        names: method === "GET",
        fields: q.fields === undefined ? undefined : String(q.fields),
        expand: q.expand === undefined ? undefined : String(q.expand),
      });
      // Счёт по id: только полная карточка получает платежи; проекции fields и удалённые — без чтений.
      let invoice: { linkedPayments: unknown[]; linkedPaymentCheck: unknown } | undefined;
      if (method === "GET" && q.fields === undefined) {
        try {
          invoice = await invoicePayments(ctx, r, res.entitySet, res.data);
        } catch {
          invoice = {
            linkedPayments: [],
            linkedPaymentCheck: {
              status: "incomplete",
              complete: false,
              needsChoice: false,
              settlementVerified: false,
              explanation: "Не удалось полностью проверить связанные платежи. Сверьте их в журнале 1С.",
            },
          };
        }
      }
      return ok(
        {
          resource: res.resource,
          path: res.path,
          warnings: [...warnings, ...res.warnings],
          data: res.data,
          ...res.context,
          ...invoice,
        },
        res.etag ? { ETag: res.etag } : {},
      );
    }
    if (
      method === "PATCH" &&
      workflowOf(r.name, "patch") &&
      !req.headers?.ifMatch &&
      Object.keys(queryOf(req)).length === 0 &&
      Object.keys(req.body ?? {}).some(
        (k) => k !== "ref" && Object.hasOwn(workflowOf(r.name, "patch")!.input, k),
      )
    )
      return toolAction(ctx, req, r, "patch", warnings);
    const m = writeMethod(method);
    if (method !== "POST" && r.methods.includes(m))
      return writePreview(
        ctx,
        req,
        r,
        { kind: m === "delete" ? "delete" : m === "replace" ? "replace" : "patch", id },
        warnings,
      );
    throw methodNotAllowed(r, m);
  }
  const [, kind, ...more] = sub;
  if (kind === "actions") {
    const action = r.actions.find((a) => !a.collection && a.name === more[0]);
    if (more.length !== 1 || !action)
      throw new ProblemError({
        code: "action_unknown",
        what: `У ${resourcePath(r)} нет действия «${more[0] ?? ""}».`,
        allowedValues: r.actions.filter((a) => !a.collection).map((a) => a.name),
        status: 404,
      });
    if (method !== "POST") throw notAllowed(["POST"], "Действия вызываются методом POST.");
    if (action.via.startsWith("external:"))
      throw new ProblemError({
        code: "external_action",
        what: `«${action.title}» выполняется вне коннектора (${action.via.slice("external:".length)}): API не считает суммы зарплаты и налогов.`,
        hint: "Расчёт нажимает onec-calc в rag-buh; после него перечитайте документ (GET).",
        param: "action",
        status: 501,
      });
    if (workflowOf(r.name, action.name)) return toolAction(ctx, req, r, action.name, warnings);
    if (action.via === "connector")
      return writePreview(ctx, req, r, { kind: "action", id, action: action.name }, warnings);
    if (action.name === "create-based-on") {
      const route =
        r.name === "customer-invoices"
          ? ["quick-sale", "basis"]
          : r.name === "purchases"
            ? ["snt-import-draft", "basisRef"]
            : ["tax-invoice", "sale"];
      return toolAction(
        ctx,
        { ...req, body: { ...(req.body as Record<string, unknown>), [route[1]!]: id } },
        getResource(route[0]!)!,
        undefined,
        warnings,
      );
    }
    throw notFound("Неизвестное действие.");
  }
  const subs = subresourcesOf(r);
  if (isGet && kind === "tables") return subresource(ctx, req, r, id, "lines", more, warnings);
  if (!subs.includes(kind!))
    throw notFound(`У ${resourcePath(r)} нет подресурса «${kind}».`, {
      allowedValues: subs,
      param: "subresource",
    });
  if (!isGet) {
    if (kind === "lines") return linesWrite(ctx, req, method, r, id, more, warnings);
    if (kind === "attachments") return attachmentWrite(ctx, req, method, r, id, more, warnings);
    throw notAllowed(["GET"], `${resourcePath(r)}/{id}/${kind} — только чтение.`);
  }
  return subresource(ctx, req, r, id, kind!, more, warnings);
}

/**
 * Построчная правка (PLAN2 PR 2) — предпросмотр patch документа с этой частью целиком: POST …/lines/{table} —
 * строка в конец, PUT …/lines/{table} — часть целиком ({rows}), PATCH / DELETE …/lines/{table}/{n} — строка.
 */
function linesWrite(
  ctx: RestContext,
  req: RestRequest,
  method: string,
  r: ResourceDef,
  id: string,
  more: string[],
  warnings: CallWarning[],
): Promise<RestResponse> {
  if (!more.length)
    throw notAllowed(
      ["GET"],
      `${resourcePath(r)}/{id}/lines — перечень табличных частей, только GET. Строки — …/lines/{table}.`,
    );
  if (more.length > 2) throw notFound("Путь строки: …/lines/{table}/{lineNumber}.", { param: "lineNumber" });
  const [table, lineNumber] = more as [string, string | undefined];
  const op: LinesSpec["op"] | undefined =
    lineNumber === undefined
      ? method === "POST"
        ? "add"
        : method === "PUT"
          ? "replace"
          : undefined
      : method === "PATCH"
        ? "update"
        : method === "DELETE"
          ? "delete"
          : undefined;
  if (!op)
    throw notAllowed(
      lineNumber === undefined ? ["GET", "POST", "PUT"] : ["PATCH", "DELETE"],
      lineNumber === undefined
        ? `${method} …/lines/${table}: строка в конец — POST, часть целиком — PUT; строка по номеру — …/lines/${table}/{n}.`
        : `${method} …/lines/${table}/${lineNumber}: строку меняют PATCH и удаляют DELETE.`,
    );
  // Строки — правка объекта: у ресурса без PATCH (корректировка долга, DECISIONS #11; только чтение) — 405.
  if (!r.methods.includes("patch")) throw methodNotAllowed(r, "patch");
  return writePreview(ctx, req, r, { kind: "patch", id, lines: { table, op, lineNumber } }, warnings);
}

/**
 * Вложение (PLAN2 PR 9, DECISIONS2 #3): POST …/{id}/attachments с телом {name, contentBase64, description?} —
 * предпросмотр создания файла (202, operationId); записывает только confirm токеном бэкенда. Ресурсы — те, у кого
 * есть правка (PATCH), как у построчной правки; у остальных (только чтение, корректировка долга) — 405. Удаления и
 * замены файла через REST нет (PLAN2 §5): файл — только GET, пометка на удаление — в 1С.
 */
async function attachmentWrite(
  ctx: RestContext,
  req: RestRequest,
  method: string,
  r: ResourceDef,
  id: string,
  more: string[],
  warnings: CallWarning[],
): Promise<RestResponse> {
  if (more.length || method !== "POST")
    throw notAllowed(
      more.length ? ["GET"] : ["GET", "POST"],
      more.length
        ? `${method} …/attachments/${more.join("/")}: файл только читается (GET); удаление и замена вложений через REST не делаются — пометка на удаление в 1С.`
        : `${method} …/attachments: прикрепить файл — POST; список — GET.`,
    );
  if (!r.methods.includes("patch"))
    throw new ProblemError({
      code: "method_not_allowed",
      what: `${resourcePath(r)}/{id}/attachments — только чтение: у ресурса нет правки, файлы через REST к нему не прикрепляются.`,
      ...(r.readOnlyNote || r.useInstead ? { hint: r.readOnlyNote ?? `Используйте ${r.useInstead}.` } : {}),
      allowedValues: ["GET"],
      details: { allow: ["GET"] },
      status: 405,
    });
  noParams(req);
  const res = await previewAttachment(opsCtx(ctx), {
    resource: r.name,
    id,
    body: req.body,
    idempotencyKey: req.headers?.idempotencyKey,
    method: "POST",
    path: req.path,
    warnings,
  });
  return withTrace(res, ctx);
}

async function list(
  ctx: RestContext,
  r: ResourceDef,
  req: RestRequest,
  warnings: CallWarning[],
): Promise<RestResponse> {
  const query = queryOf(req);
  const res = await listResource(core(ctx), r.name, query);
  // Только точечный поиск по номеру получает справку к документу. Широкие списки, продолжения
  // и проекции полей не читают документы поштучно. Похожие — GET /{id}/similar-docs.
  let context: Record<string, unknown> | undefined;
  let invoice: { linkedPayments: unknown[]; linkedPaymentCheck: unknown } | undefined;
  const hit = res.data.length === 1 ? res.data[0] : undefined;
  if (
    req.method.toUpperCase() === "GET" &&
    r.kind === "document" &&
    (isPaymentHistorySet(res.entitySet) || isDocumentHistorySet(res.entitySet)) &&
    hit &&
    hit.deleted === false &&
    res.page.complete &&
    !res.page.hasMore &&
    !query.fields &&
    !query.cursor &&
    !Number(query.offset) &&
    (query.number || query.id) &&
    typeof hit.id === "string"
  ) {
    try {
      const item = await getResourceItem(core(ctx), r.name, hit.id, { context: true });
      if (hit.version === item.data.version && hit.id === item.data.id) {
        context = item.context;
        // Точечный список по номеру с 1 активным совпадением: то же обогащение, что у карточки.
        invoice = await invoicePayments(ctx, r, item.entitySet, item.data).catch(() => ({
          linkedPayments: [],
          linkedPaymentCheck: {
            status: "incomplete" as const,
            complete: false,
            needsChoice: false,
            settlementVerified: false,
            explanation: "Не удалось полностью проверить связанные платежи. Сверьте их в журнале 1С.",
          },
        }));
      }
    } catch {
      if (INVOICE_RESOURCES.has(r.name) && isInvoiceEntitySet(res.entitySet)) {
        invoice = {
          linkedPayments: [],
          linkedPaymentCheck: {
            status: "incomplete",
            complete: false,
            needsChoice: false,
            settlementVerified: false,
            explanation:
              "Не удалось прочитать карточку счёта для проверки платежей. Сверьте оплаты в журнале 1С.",
          },
        };
      }
    }
  }
  return ok({
    ...context,
    ...invoice,
    ...(res.totals ? { totals: res.totals } : {}),
    ...(res.sameMonths ? { sameMonths: res.sameMonths } : {}),
    page: res.page,
    resource: res.resource,
    path: res.path,
    appliedFilters: res.appliedFilters,
    sort: res.sort,
    asOf: res.asOf,
    warnings: [...warnings, ...res.warnings],
    traceId: ctx.traceId,
    data: res.data,
  });
}

/**
 * `POST …/{ресурс}/similar-docs` с телом {ids: […]} (или `GET ?ids=a,b`) — похожие документы для каждого id, по
 * порядку. Повторяющееся вынесено: образцы — в examples (у документа — id образца и причина сходства), оговорки — в
 * notes.
 */
async function similarList(
  ctx: RestContext,
  req: RestRequest,
  r: ResourceDef,
  isGet: boolean,
  warnings: CallWarning[],
): Promise<RestResponse> {
  noParams(req, isGet ? ["ids"] : []);
  const body = isPlainObject(req.body) ? req.body : {};
  const extra = isGet ? [] : Object.keys(body).filter((k) => k !== "ids");
  const raw = isGet ? queryOf(req).ids : body.ids;
  const ids = (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []).flatMap((v) =>
    typeof v === "string" ? v.split(",").map((s) => s.trim()) : [""],
  );
  if (extra.length || !ids.length)
    throw new ProblemError({
      code: extra.length ? "unknown_field" : "required",
      what: extra.length ? `Неизвестные поля: ${extra.join(", ")}.` : "Укажите ids — массив id документов.",
      hint: `POST ${resourcePath(r)}/similar-docs {"ids":["<id>","<id>"]}`,
      param: extra[0] ?? "ids",
      status: 422,
    });
  const res = await similarDocs(core(ctx), r.name, ids);
  const notes = new Set<string>();
  const examples = new Map<string, Record<string, unknown>>();
  // Пояснения одинаковы у всех документов — один раз в notes; пустые поля и служебный охват не повторяются.
  const brief = (value: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (v === null || v === undefined) continue;
      if (key === "limitations" || key === "explanation" || key === "note") {
        for (const text of Array.isArray(v) ? v : [v]) notes.add(String(text));
      } else if (key === "scope" && isPlainObject(v)) {
        const { examined, found, limited } = v;
        out.scope = { examined, found, limited };
      } else out[key] = v;
    }
    return out;
  };
  // Один образец подходит многим документам: сам документ — в examples, у источника — ссылка и причина сходства.
  const link = (rows: ReadonlyArray<object>): unknown[] =>
    rows.map((row) => {
      const { id, similarity, matchReasons, differences, incomplete, ...example } = row as Record<
        string,
        unknown
      >;
      examples.set(String(id), { id, ...brief(example) });
      const gaps = Array.isArray(incomplete) && incomplete.length ? { incomplete } : {};
      return { id, similarity, matchReasons, ...(differences ? { differences } : {}), ...gaps };
    });
  const data = res.items.map(({ similar, ...source }) => {
    if (!similar) return { ...source, error: { code: "object_not_found", detail: "Документа нет в базе." } };
    if ("paymentHistory" in similar)
      return {
        ...source,
        similarPayments: link(similar.similarPayments),
        paymentHistory: brief({ ...similar.paymentHistory }),
      };
    const { similarDocuments, relatedDrafts, documentHistory, counterpartyEvidence, ...rest } = similar;
    return {
      ...source,
      similarDocuments: link(similarDocuments),
      ...(relatedDrafts.length ? { relatedDrafts: link(relatedDrafts) } : {}),
      documentHistory: brief({ ...documentHistory }),
      ...(counterpartyEvidence ? { counterpartyEvidence: brief({ ...counterpartyEvidence }) } : {}),
      ...rest,
    };
  });
  return ok({
    resource: res.resource,
    path: res.path,
    warnings: [...warnings, ...res.warnings],
    traceId: ctx.traceId,
    notes: [...notes],
    data,
    examples: [...examples.values()],
  });
}

/** `POST …/{ресурс}/complete` — пустые реквизиты черновиков по проведённым документам тем же контрагентам. */
async function completeList(
  ctx: RestContext,
  req: RestRequest,
  r: ResourceDef,
  warnings: CallWarning[],
): Promise<RestResponse> {
  noParams(req);
  const body = isPlainObject(req.body) ? req.body : {};
  const items = Array.isArray(body.items) ? body.items : [];
  const extra = Object.keys(body).filter((k) => k !== "items");
  const keys = items.map((x) => (isPlainObject(x) ? String(x.key ?? "") : ""));
  if (extra.length || !items.length || keys.some((k) => !k) || new Set(keys).size !== keys.length)
    throw new ProblemError({
      code: extra.length ? "unknown_field" : "required",
      what: extra.length
        ? `Неизвестные поля: ${extra.join(", ")}.`
        : "Укажите items — массив {key, draft} с разными key.",
      hint: `POST ${resourcePath(r)}/complete {"items":[{"key":"1","draft":{…}}]}`,
      param: extra[0] ?? "items",
      status: 422,
    });
  const res = await completeDrafts(
    core(ctx),
    r.name,
    items.map((x, i) => ({ key: keys[i]!, draft: (x as Record<string, unknown>).draft })),
  );
  return ok({
    resource: res.resource,
    path: res.path,
    warnings: [...warnings, ...res.warnings],
    traceId: ctx.traceId,
    data: res.items,
    ...(res.ways.length ? { ways: res.ways } : {}),
  });
}

/** Привычные имена: owner — контрагент, number — IBAN или код счёта; limit не нужен — отдаются все счета. */
function bankLookupQuery(raw: RawQuery): { q: RawQuery; notes: CallWarning[] } {
  const q = { ...raw };
  const notes: CallWarning[] = [];
  const rename = (from: string, to: string) => {
    if (q[from] === undefined || q[to] !== undefined) return;
    q[to] = q[from];
    delete q[from];
    notes.push({
      code: "autocorrected",
      level: "info",
      param: from,
      from,
      to,
      detail: `Параметр «${from}» принят как «${to}».`,
    });
  };
  rename("owner", "counterparty");
  rename("number", typeof q.number === "string" && fullIban(q.number) ? "iban" : "code");
  if (q.limit !== undefined) {
    delete q.limit;
    notes.push({
      code: "ignored_param",
      level: "info",
      param: "limit",
      detail: "limit здесь не нужен: отданы все найденные счета.",
    });
  }
  return { q, notes };
}

/**
 * Прямое чтение банковских реквизитов (только чтение):
 * `GET /v1/catalogs/bank-accounts/lookup?iban=…` — точный счёт по IBAN (пробелы/регистр не важны)
 * с владельцем, кодом валюты, БИК и названием банка по активным ссылкам;
 * `GET /v1/catalogs/bank-accounts/lookup?counterparty=…` — активные счета однозначного контрагента
 * (GUID, БИН или точное название) с банками и отметкой основного. Ровно один из двух параметров;
 * лишние параметры — 422 (тихого расширения отбора нет). Только JSON-примитивы — TOON-кодируется без потерь.
 */
async function bankLookup(
  ctx: RestContext,
  req: RestRequest,
  warnings: CallWarning[],
): Promise<RestResponse> {
  const { q, notes } = bankLookupQuery(queryOf(req));
  noParams({ ...req, query: q }, BANK_LOOKUP_FILTERS);
  warnings = [...warnings, ...notes];
  const reject = (param: string, what: string, code = "invalid_value"): never => {
    throw new ProblemError({
      code,
      param,
      what,
      hint: BANK_LOOKUP_HINT,
      allowedValues: BANK_LOOKUP_FILTERS,
      status: 422,
    });
  };
  const value = (name: string): string | undefined => {
    if (!Object.hasOwn(q, name)) return;
    const raw = q[name];
    if (typeof raw !== "string" || !raw.trim())
      return reject(name, "Укажите параметр одной непустой строкой. " + BANK_LOOKUP_HINT);
    return raw.trim();
  };
  const code = value("code"),
    account = value("account"),
    rawIban = value("iban"),
    counterparty = value("counterparty");
  const organization = value("organization"),
    currency = value("currency"),
    date = value("date");
  const iban = rawIban ?? account;
  if ((rawIban && account) || (code && iban))
    reject("iban", "Код счёта в 1С и полный IBAN задаются раздельно.", "conflicting_params");
  if (iban && !fullIban(iban))
    reject(account ? "account" : "iban", "Для номера счёта нужен полный IBAN. " + BANK_LOOKUP_HINT);
  const conn = requireConn(ctx);
  if (code || organization || currency || date) {
    if ((!code && !iban) || !currency) return reject("currency", BANK_LOOKUP_HINT);
    const result = await lookupScopedBankAccount(conn, {
      selector: code ? { code } : { iban: iban! },
      organization,
      counterparty,
      currency,
      date,
      organizationHeader: ctx.organizationHeader,
    });
    return ok({ ...result, warnings, traceId: ctx.traceId });
  }
  if (!!iban === !!counterparty)
    reject(
      iban ? "counterparty" : "iban",
      "Для общего поиска укажите iban или counterparty. " + BANK_LOOKUP_HINT,
      iban ? "conflicting_params" : "invalid_value",
    );
  const result = iban
    ? await lookupBankAccountByIban(conn, iban, { organizationHeader: ctx.organizationHeader })
    : await lookupBankAccountsByCounterparty(conn, counterparty!, {
        organizationHeader: ctx.organizationHeader,
      });
  return ok({ ...result, warnings, traceId: ctx.traceId });
}

async function reportResponse(
  ctx: RestContext,
  r: ResourceDef,
  req: RestRequest,
  warnings: CallWarning[],
): Promise<RestResponse> {
  const conn = requireConn(ctx);
  const res = await runReport(
    { conn, organizationHeader: ctx.organizationHeader, callTool: requireCaller(ctx) },
    r.name,
    queryOf(req),
  );
  return ok({
    ...(res.totals ? { totals: res.totals } : {}),
    ...(res.page ? { page: res.page } : {}),
    resource: res.resource,
    path: res.path,
    title: res.title,
    appliedFilters: res.appliedFilters,
    asOf: res.asOf,
    warnings: [...warnings, ...res.warnings],
    source: res.source,
    // Журнал операций записи REST: где хранится и сколько живёт (PLAN2 PR 1).
    ...(r.name === "capabilities" ? { operations: (ctx.operations ?? defaultOperationStore()).info() } : {}),
    traceId: ctx.traceId,
    data: res.data,
  });
}

/** Ответ инструмента → конверт подресурса. */
function toolEnvelope(
  r: ResourceDef,
  id: string,
  sub: string,
  tool: string,
  data: unknown,
  warnings: CallWarning[],
  traceId: string | undefined,
): RestResponse {
  return ok({
    resource: r.name,
    path: `${resourcePath(r)}/${id}/${sub}`,
    warnings,
    source: { tool },
    traceId,
    data,
  });
}

/** Печатные формы → MCP-инструмент печати (PDF отдаётся как application/pdf). */
const PRINT: Readonly<
  Record<string, Readonly<Record<string, { tool: string; args?: Record<string, unknown> }>>>
> = {
  "customer-invoices": { invoice: { tool: "read.document.print_invoice" } },
  sales: {
    "invoice-waybill": { tool: "read.document.print_sale", args: { form: "waybill" } },
    "service-act": { tool: "read.document.print_sale", args: { form: "act" } },
  },
  "vat-invoices-issued": { "tax-invoice": { tool: "read.document.print_tax_invoice" } },
  "reconciliation-acts": { reconciliation: { tool: "read.document.print_reconciliation" } },
  "powers-of-attorney": { "power-of-attorney": { tool: "read.document.print_power_of_attorney" } },
};

/** Первый двоичный ресурс ответа инструмента (PDF, файл). */
function binaryOf(result: CallToolResult, fallbackName: string): RestResponse["binary"] {
  for (const item of result.content) {
    if (item.type !== "resource") continue;
    const res = item.resource as { uri?: string; mimeType?: string; blob?: string };
    if (!res.blob) continue;
    const name =
      decodeURIComponent(
        String(res.uri ?? "")
          .split("/")
          .pop() ?? "",
      ) || fallbackName;
    return {
      data: Buffer.from(res.blob, "base64"),
      contentType: res.mimeType ?? "application/octet-stream",
      fileName: name,
    };
  }
  return undefined;
}

async function subresource(
  ctx: RestContext,
  req: RestRequest,
  r: ResourceDef,
  rawId: string,
  kind: string,
  more: string[],
  warnings: CallWarning[],
): Promise<RestResponse> {
  const c = core(ctx);
  if (kind === "lines") {
    if (more.length > 1)
      throw notFound(
        "GET отдельной строки по номеру нет: строки части — GET …/lines/{table} (limit, cursor); строку меняют PATCH и удаляют DELETE по этому пути.",
        { param: "lineNumber" },
      );
    const res = await listLines(c, r.name, rawId, more[0], queryOf(req));
    // Keep parentDocument beside the raw table rows when the document read returned it.
    return ok({ ...res, warnings: [...warnings, ...("warnings" in res ? res.warnings : [])] });
  }
  if (kind === "contact-info") {
    if (more.length) throw notFound("У contact-info нет подресурсов.");
    const res = await listResource(c, "contact-info", { ...queryOf(req), object: rawId });
    return ok({
      page: res.page,
      resource: res.resource,
      path: `${resourcePath(r)}/${rawId}/contact-info`,
      appliedFilters: res.appliedFilters,
      asOf: res.asOf,
      warnings: [...warnings, ...res.warnings],
      traceId: ctx.traceId,
      data: res.data,
    });
  }
  if (kind === "similar-docs") {
    if (more.length) throw notFound("У similar-docs нет подресурсов.");
    noParams(req);
    const res = await similarDocs(c, r.name, [rawId]);
    const { id, similar } = res.items[0]!;
    return ok({
      resource: res.resource,
      path: `${resourcePath(r)}/${id}/similar-docs`,
      id,
      warnings: [...warnings, ...res.warnings],
      traceId: ctx.traceId,
      ...similar,
    });
  }
  const t = await resolveTarget(c, r.name, "get");
  const id = guidValue(rawId);
  if (!id)
    throw new ProblemError({
      code: "invalid_value",
      what: `id — GUID объекта, получено «${rawId}».`,
      param: "id",
      status: 422,
    });
  const callTool = requireCaller(ctx);
  switch (kind) {
    case "entries":
    case "movements":
    case "history": {
      if (more.length) throw notFound(`У ${kind} нет подресурсов.`);
      const tool =
        kind === "entries"
          ? "read.accounting.get_document_postings"
          : kind === "movements"
            ? "read.document.get_document_movements"
            : "read.audit.get_document_history";
      const allowed = kind === "movements" ? ["registers", "limit"] : [];
      noParams(req, allowed);
      const q = queryOf(req);
      const args: Record<string, unknown> = { documentEntity: t.entitySet, documentRef: id };
      if (kind === "movements" && q.registers !== undefined)
        args.registers = String(q.registers)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      if (kind === "movements" && q.limit !== undefined) args.limit = Number(q.limit);
      const { data, warnings: w } = await callToolData(callTool, tool, args);
      return toolEnvelope(r, id, kind, tool, data, [...warnings, ...t.warnings, ...w], ctx.traceId);
    }
    case "attachments": {
      if (!more.length) {
        noParams(req);
        const tool = "read.files.list_attachments";
        const { data, warnings: w } = await callToolData(callTool, tool, { entitySet: t.entitySet, ref: id });
        return toolEnvelope(r, id, kind, tool, data, [...warnings, ...w], ctx.traceId);
      }
      if (more.length !== 1) throw notFound("Путь вложения: /attachments/{fileId}.");
      noParams(req, ["filesCatalog"]);
      let filesCatalog = queryOf(req).filesCatalog as string | undefined;
      if (!filesCatalog) {
        const listed = await callToolData(callTool, "read.files.list_attachments", {
          entitySet: t.entitySet,
          ref: id,
        });
        filesCatalog = String(listed.data.filesCatalog ?? "");
      }
      const { result } = await callToolData(callTool, "read.files.get_attachment", {
        filesCatalog,
        ref: more[0],
      });
      const binary = binaryOf(result, more[0]!);
      if (!binary)
        throw new ProblemError({ code: "object_not_found", what: "У файла нет содержимого.", status: 404 });
      return { status: 200, headers: {}, binary };
    }
    case "print": {
      const forms = PRINT[r.name] ?? {};
      const form = more[0];
      if (!form || more.length > 1 || !forms[form])
        throw notFound(`Печатная форма «${form ?? ""}» у ${resourcePath(r)} не найдена.`, {
          allowedValues: Object.keys(forms),
          param: "form",
        });
      noParams(req);
      const spec = forms[form]!;
      const { result } = await callToolData(callTool, spec.tool, { ref: id, ...(spec.args ?? {}) });
      const binary = binaryOf(result, `${r.name}-${form}.pdf`);
      if (!binary)
        throw new ProblemError({
          code: "internal_error",
          what: "Инструмент печати не вернул PDF.",
          status: 502,
        });
      return { status: 200, headers: {}, binary };
    }
    default:
      throw notFound(`Подресурс «${kind}» не поддерживается.`);
  }
}

/**
 * /v1/accounting/entries (план §2.4): по документу (`document`, обязателен, если нет account+from+to) — проводки
 * регистратора; по счёту и периоду — карточка счёта. Неизвестный параметр — 422.
 */
async function entries(
  ctx: RestContext,
  r: ResourceDef,
  req: RestRequest,
  warnings: CallWarning[],
): Promise<RestResponse> {
  const conn = requireConn(ctx);
  const callTool = requireCaller(ctx);
  const parsed = parseParams(r, queryOf(req));
  const p = parsed.params;
  const all = [...warnings, ...parsed.warnings];
  const unsupported = ["sort", "fields", "offset", "cursor"].filter((k) => p[k] !== undefined);
  if (unsupported.length)
    throw new ProblemError({
      code: "unknown_filter",
      what: `Параметр ${unsupported.join(", ")} у проводок не поддерживается.`,
      param: unsupported[0]!,
      allowedValues: [
        "document",
        "documentType",
        "account",
        "from",
        "to",
        "organization",
        "counterparty",
        "limit",
      ],
      status: 422,
    });
  if (p.document) {
    const id = guidValue(p.document)!;
    let entitySet: string | undefined;
    if (p.documentType) {
      const target = await resolveTarget({ conn }, p.documentType, "get");
      entitySet = target.entitySet;
    } else entitySet = await locateRef(conn, id, "");
    if (!entitySet || !entitySet.startsWith("Document_"))
      throw new ProblemError({
        code: "invalid_value",
        what: `Не удалось определить вид документа ${id} среди частых документов.`,
        hint: "Передайте documentType (ресурс, напр. sales) или откройте /v1/documents/{resource}/{id}/entries.",
        param: "documentType",
        status: 422,
      });
    const tool = "read.accounting.get_document_postings";
    const { data, warnings: w } = await callToolData(callTool, tool, {
      documentEntity: entitySet,
      documentRef: id,
    });
    const doc = resourceForEntitySet(entitySet);
    // Отбор по счёту внутри проводок документа — на коннекторе, явно (в appliedFilters и filtered).
    type Side = { accountCode?: string } | null | undefined;
    const sideMatch = (side: Side, prefix: string | undefined) =>
      !prefix || String(side?.accountCode ?? "").startsWith(prefix);
    const postings = Array.isArray(data.postings)
      ? (data.postings as Array<{ debit?: Side; credit?: Side; amount?: number }>)
      : undefined;
    const accountFilter = p.account || p.debitAccount || p.creditAccount;
    const filtered =
      accountFilter && postings
        ? postings.filter(
            (x) =>
              (!p.account || sideMatch(x.debit, p.account) || sideMatch(x.credit, p.account)) &&
              sideMatch(x.debit, p.debitAccount) &&
              sideMatch(x.credit, p.creditAccount),
          )
        : undefined;
    return ok({
      resource: r.name,
      path: resourcePath(r),
      mode: "document",
      appliedFilters: {
        document: { id, ...(doc ? { type: resourcePath(doc).slice(4) } : {}), onecType: entitySet },
        ...(p.account ? { account: p.account } : {}),
        ...(p.debitAccount ? { debitAccount: p.debitAccount } : {}),
        ...(p.creditAccount ? { creditAccount: p.creditAccount } : {}),
      },
      warnings: [...all, ...w],
      source: { tool },
      traceId: ctx.traceId,
      data: filtered
        ? {
            ...data,
            postings: filtered,
            filtered: {
              count: filtered.length,
              amount: Math.round(filtered.reduce((s, x) => s + Math.round((x.amount ?? 0) * 100), 0)) / 100,
              note: "Отбор по счёту применён к проводкам документа; итоги debitTotal/creditTotal — по всем проводкам.",
            },
          }
        : data,
    });
  }
  if (p.debitAccount || p.creditAccount)
    throw new ProblemError({
      code: "unknown_filter",
      what: "debitAccount/creditAccount применяются только вместе с document (проводки документа).",
      hint: "По счёту за период — account, from, to (карточка счёта: обе стороны).",
      param: p.debitAccount ? "debitAccount" : "creditAccount",
      allowedValues: ["document", "account", "from", "to", "organization", "counterparty", "limit"],
      status: 422,
    });
  if (p.account && p.from && p.to) {
    const tool = "read.accounting.get_account_card";
    const org = p.organization ?? ctx.organizationHeader;
    const { data, warnings: w } = await callToolData(callTool, tool, {
      account: p.account,
      from: p.from,
      to: p.to,
      ...(org ? { organization: org } : {}),
      ...(p.counterparty ? { subconto: p.counterparty } : {}),
      ...(p.limit ? { limit: Number(p.limit) } : {}),
    });
    return ok({
      resource: r.name,
      path: resourcePath(r),
      mode: "account",
      appliedFilters: {
        ...p,
        ...(org && !p.organization ? { organization: { value: org, source: "X-Organization" } } : {}),
      },
      warnings: [...all, ...w],
      source: { tool },
      traceId: ctx.traceId,
      data,
    });
  }
  throw new ProblemError({
    code: "invalid_value",
    what: "Проводки читаются по документу (document=id) или по счёту за период (account, from, to).",
    hint: "Без отбора регистр бухгалтерии целиком не отдаётся. По документу удобнее /v1/documents/{resource}/{id}/entries.",
    param: p.debitAccount || p.creditAccount ? "account" : "document",
    allowedValues: ["document", "account"],
    status: 422,
  });
}

/**
 * /v1/operations (план §7): GET — недавние операции подключения, GET /{id} — статус, POST /{id}/cancel — отмена
 * предпросмотра, POST /{id}/confirm — запись. Confirm — только с токеном бэкенда ODATA_REST_CONFIRM_TOKEN (заголовок
 * X-Confirm-Token, сравнение в постоянное время); не задан — 403 confirm_disabled (запись идёт через
 * MCP-инструменты); MCP-шлюз агента — 403 всегда (DECISIONS #3). Тело confirm не принимается: пишется только план
 * предпросмотра.
 */
async function operations(
  ctx: RestContext,
  req: RestRequest,
  method: string,
  rest: string[],
): Promise<RestResponse> {
  const [id, action, ...extra] = rest;
  if (extra.length) throw notFound("Нет такого пути операций.");
  const isGet = method === "GET" || method === "HEAD";
  if (id === undefined && method === "POST") {
    noParams(req);
    // Организация, валюта, договор, счёт у документов одного списка общие: за список каждый читается из 1С один раз.
    const { value } = await withReadScope(
      requireConn(ctx).client,
      () => previewList(opsCtx(ctx), req.body, req.headers?.idempotencyKey, (item) => dispatch(ctx, item)),
      WRITE_READS,
    );
    return withTrace(value, ctx);
  }
  if (id === "confirm" && action === undefined) {
    if (method !== "POST") throw notAllowed(["POST"], "Подтверждение списка — POST /v1/operations/confirm.");
    requireConfirm(ctx);
    noParams(req);
    return withTrace(await confirmList(opsCtx(ctx), req.body), ctx);
  }
  if (id === undefined) {
    if (!isGet) throw notAllowed(["GET", "POST"], "Список операций — POST {items}, просмотр — GET.");
    return withTrace(await listOperations(opsCtx(ctx), queryOf(req)), ctx);
  }
  if (action === "confirm") {
    if (method !== "POST") throw notAllowed(["POST"], "Подтверждение — POST …/confirm без тела.");
    requireConfirm(ctx);
    noParams(req);
    if (req.body !== undefined && !(isPlainObject(req.body) && !Object.keys(req.body).length))
      throw new ProblemError({
        code: "malformed_request",
        what: "Confirm — без тела: записывается ровно то, что показано в предпросмотре.",
        hint: "Нужны другие данные — новый предпросмотр.",
        status: 400,
      });
    return withTrace(await confirmOperation(opsCtx(ctx), id), ctx);
  }
  if (action === "cancel") {
    if (method !== "POST") throw notAllowed(["POST"], "Отмена — POST …/cancel.");
    noParams(req);
    return withTrace(await cancelOperation(opsCtx(ctx), id), ctx);
  }
  if (action !== undefined)
    throw notFound(`У операции нет действия «${action}».`, { allowedValues: ["confirm", "cancel"] });
  if (!isGet) throw notAllowed(["GET"], "Операция читается GET; подтверждение — POST …/confirm.");
  noParams(req);
  return withTrace(await getOperation(opsCtx(ctx), id), ctx);
}

/**
 * `GET /v1/tools` — описания инструментов общего режима (имя, заголовок, схема входа) для бэкенда. Вызов —
 * `POST /v1/tools/{имя}` — только по HTTP (src/rest/http.ts), здесь его нет: модели он недоступен и через шлюз.
 */
async function toolSchemas(ctx: RestContext, req: RestRequest, tail: string[]): Promise<RestResponse> {
  if (ctx.channel === "gateway" || tail.length || !ctx.tools)
    throw notFound("Описания инструментов недоступны.", { useEndpoint: "/v1" });
  requireConn(ctx);
  noParams(req);
  return ok({ server: { version: serverVersion() }, tools: await ctx.tools() });
}

/** Записывает только бэкенд по нажатию пользователя: одна проверка для операции и списка. */
function requireConfirm(ctx: RestContext): void {
  if (ctx.channel === "gateway")
    throw new ProblemError({
      code: "forbidden_scope",
      what: "Агент не может подтвердить запись: подтверждение — только бэкенд по нажатию пользователя (DECISIONS #3).",
      hint: "Покажите пользователю карточку предпросмотра; подтверждает бэкенд rag-buh.",
      status: 403,
    });
  if (!ctx.confirm?.configured)
    throw new ProblemError({
      code: "confirm_disabled",
      what: "Подтверждение записи через REST выключено: ODATA_REST_CONFIRM_TOKEN не задан.",
      hint: "Переходный режим: запись — MCP-инструментами write.* с предпросмотром и согласием.",
      useTool: "write.operation.status",
      status: 403,
    });
  if (!ctx.confirm.authorized)
    throw new ProblemError({
      code: "forbidden_scope",
      what: "Подтверждение записи — только с токеном бэкенда (заголовок X-Confirm-Token).",
      status: 403,
    });
}

/** Ответ модуля операций → ответ REST (traceId в теле, как у списков). */
function withTrace(
  res: { status: number; headers: Record<string, string>; body: unknown },
  ctx: RestContext,
) {
  const body = res.body as Record<string, unknown>;
  return { ...res, body: { ...body, traceId: body.traceId ?? ctx.traceId } };
}
