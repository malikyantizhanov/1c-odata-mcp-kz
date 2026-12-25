import { BULK_READS_MAX } from "../core/bulk-read.js";
import { COMPLETE_MAX, SIMILAR_DOCS_MAX } from "../core/engine.js";
import { ONE_KIND_FILTERS } from "../core/document-search.js";
import { DOCUMENT_FILTERS } from "../core/registry/common.js";
import { z } from "zod";
import { prepareRequest } from "../core/prepare/rest.js";
import {
  GROUPS,
  RESOURCES,
  resourcePath,
  subresourcesOf,
  type FilterSpec,
  type GroupName,
  type ResourceDef,
} from "../core/registry/index.js";
import { workflowBodySchema, workflowOf, type WorkflowDef } from "../core/workflows.js";
import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENT_BYTES } from "../core/attachments.js";

/**
 * OpenAPI 3.1 из реестра (план §10, DECISIONS #8): контракт /v1 генерируется, а не пишется руками. Файл
 * docs/openapi.json — снимок этого вывода (npm run openapi); тест сверяет его с реестром и проверяет валидность.
 *
 * В контракт попадают ресурсы первой волны и только реализованные операции: чтение (этап 3), запись — предпросмотр
 * (202, operationId) и /v1/operations с confirm только токеном бэкенда (этап 4). Полный набор полей
 * объекта зависит от базы — его отдаёт GET /v1/schema/{resource}; здесь — общий конверт, параметры, ключевые поля.
 * Подресурсы объекта (lines, entries, movements…) описаны на группу с перечнем ресурсов ({resource}), общие
 * параметры и ответы — в components. Версия документа — версия контракта (не пакета): ломающие изменения — /v2.
 */

export const OPENAPI_VERSION = "1.0.0";

type Json = Record<string, unknown>;

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const problem = (description: string): Json => ({
  description,
  content: { "application/problem+json": { schema: ref("Problem") } },
});
const json = (schema: Json, description = "OK"): Json => ({
  description,
  content: { "application/json": { schema } },
});

function paramSchema(f: FilterSpec): Json {
  switch (f.type) {
    case "date":
      return { type: "string", format: "date" };
    case "month":
      return { type: "string", pattern: "^\\d{4}-\\d{2}$" };
    case "boolean":
      return { type: "boolean", ...(f.default ? { default: f.default === "true" } : {}) };
    case "number":
      return { type: "number" };
    case "ref":
      return { type: "string", description: "GUID" };
    case "enum":
      return {
        type: "string",
        ...(f.values?.length && !f.onec?.length ? { enum: [...f.values] } : {}),
        ...(f.default ? { default: f.default } : {}),
      };
    case "guid-list":
    case "list":
      return { type: "string", description: "Значения через запятую" };
    default:
      return { type: "string", ...(f.default ? { default: f.default } : {}) };
  }
}

/**
 * Параметры запросов — в components.parameters (одинаковые фильтры разных ресурсов — один компонент): документ
 * остаётся компактным. Имя компонента — имя фильтра + короткий хеш определения.
 */
class ParamRegistry {
  readonly components: Record<string, Json> = {};
  ref(f: FilterSpec): Json {
    const body: Json = {
      name: f.name,
      in: "query",
      required: f.required === true,
      description:
        f.description +
        (f.aliases.length ? `. Синонимы (принимаются с предупреждением): ${f.aliases.join(", ")}` : ""),
      schema: paramSchema(f),
    };
    const text = JSON.stringify(body);
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    const key = `q_${f.name.replace(/[^A-Za-z0-9]/g, "_")}_${hash.toString(36)}`;
    this.components[key] = body;
    return { $ref: `#/components/parameters/${key}` };
  }
}

const queryParams = (params: ParamRegistry, r: ResourceDef, skip: readonly string[] = []): Json[] =>
  r.filters.filter((f) => !skip.includes(f.name)).map((f) => params.ref(f));

/** Отборы поиска по всем видам документов: общие отборы документов без тех, что относятся к списку одного вида. */
const searchParams = (params: ParamRegistry): Json[] => [
  query("kinds", "Только эти виды: имена ресурсов через запятую (sales,purchases)"),
  query("limit", "Сколько документов вернуть (1–200, по умолчанию 50)", "integer"),
  ...DOCUMENT_FILTERS.filter((f) => f.name !== "limit" && !ONE_KIND_FILTERS.has(f.name)).map((f) =>
    params.ref(f),
  ),
];

const query = (name: string, description: string, type = "string"): Json => ({
  name,
  in: "query",
  required: false,
  description,
  schema: { type },
});
const pathParam = (name: string, description: string, schema: Json = { type: "string" }): Json => ({
  name,
  in: "path",
  required: true,
  description,
  schema,
});

const HEADERS: Json[] = [
  { $ref: "#/components/parameters/XOneCConnection" },
  { $ref: "#/components/parameters/XOrganization" },
];

const RESPONSES: Record<string, Json> = {
  OperationAccepted: {
    description:
      "Предпросмотр записи (в 1С ничего не записано): операция в статусе preview, карточка, изменения, шаги. Записывает только POST /v1/operations/{operationId}/confirm с токеном бэкенда.",
    headers: { Location: { description: "/v1/operations/{operationId}", schema: { type: "string" } } },
    content: { "application/json": { schema: ref("Operation") } },
  },
  AlreadyApplied: json(
    ref("AlreadyApplied"),
    "Объект уже в нужном состоянии (повторный DELETE — alreadyMarked, проведение проведённого): операция не нужна",
  ),
  Conflict: problem(
    "Состояние объекта: document_posted (restSteps + alternative postedPolicy=repost), deletion_marked, folder_not_empty, operation_conflict",
  ),
  PreconditionFailed: problem("If-Match не совпал с текущей версией (version_mismatch)"),
  PreconditionRequired: problem("PUT без If-Match (precondition_required)"),
  Forbidden: problem(
    "Запись невозможна: database_read_only, write_not_allowed (ODATA_HTTP_WRITE_TOOLS), write_disabled (DECISIONS #11), confirm_disabled, forbidden_scope",
  ),
  BadRequest: problem("Некорректный запрос (malformed_request)"),
  Unauthorized: problem("Нет или неверный Bearer-токен (unauthorized)"),
  NotFound: problem(
    "Ресурс или объект не найден (resource_unknown, object_not_found) — с подсказкой useEndpoint",
  ),
  MethodNotAllowed: problem("Метод не поддерживается (method_not_allowed, заголовок Allow)"),
  Unprocessable: problem("Неизвестный фильтр, неверное значение (unknown_filter, invalid_value, …)"),
  NotPublished: problem("Объект не опубликован в OData этой базы (not_published)"),
  PayloadTooLarge: problem("Тело или файл больше потолка (payload_too_large)"),
  UnsupportedMediaType: problem(
    "Тип файла не из разрешённых или содержимое не того типа, что в имени (unsupported_media_type)",
  ),
  BadGateway: problem("1С вернула ошибку или мусор (onec_error, onec_bad_response)"),
  Unavailable: problem("1С недоступна (onec_unavailable)"),
  Timeout: problem("1С не ответила вовремя (onec_timeout)"),
};
const resp = (name: string): Json => ({ $ref: `#/components/responses/${name}` });

const ERRORS: Json = {
  "400": resp("BadRequest"),
  "401": resp("Unauthorized"),
  "404": resp("NotFound"),
  "422": resp("Unprocessable"),
  "424": resp("NotPublished"),
  "502": resp("BadGateway"),
  "503": resp("Unavailable"),
  "504": resp("Timeout"),
};

const opId = (...parts: string[]) => parts.join("_").replace(/[^A-Za-z0-9_]+/g, "_");

const ID_DESCRIPTION = "Ref_Key (GUID)";

const WRITE_HEADERS: Json[] = [...HEADERS, { $ref: "#/components/parameters/IdempotencyKey" }];
const WRITE_ERRORS: Json = {
  ...ERRORS,
  "403": resp("Forbidden"),
  "405": resp("MethodNotAllowed"),
  "409": resp("Conflict"),
  "412": resp("PreconditionFailed"),
};
const writeBody = (description: string): Json => ({
  required: true,
  description,
  content: { "application/json": { schema: ref("WriteBody") } },
});

/** Запись ресурса (этап 4): каждый метод — только предпросмотр (202 + operationId). */
function writeOps(r: ResourceDef): { collection: Json; item: Json } {
  const collection: Json = {};
  const item: Json = {};
  const id = pathParam("id", ID_DESCRIPTION);
  const note =
    (r.createPreviewOnly
      ? " Подтверждение создания отключено (DECISIONS #11): только предпросмотр, confirm — 403 write_disabled."
      : "") +
    (r.uniqueName ? " Дубль по наименованию или коду — 422 invalid_input." : "") +
    (r.writeNotes?.length ? ` ${r.writeNotes.join(" ")}` : "");
  if (r.methods.includes("create"))
    collection.post = {
      operationId: opId("create", r.group, r.name),
      tags: [r.group],
      summary: `${r.title}: создать (предпросмотр)`,
      description:
        (r.kind === "document" ? "Документ создаётся непроведённым (черновик). " : "") +
        "Ответ — операция preview; Ref_Key назначается заранее (plannedId)." +
        note,
      parameters: WRITE_HEADERS,
      requestBody: writeBody("Поля объекта: общие по-английски, реквизиты 1С, tables.{ИмяТЧ}"),
      responses: { "202": resp("OperationAccepted"), ...WRITE_ERRORS },
    };
  const update = (mode: "replace" | "patch"): Json => ({
    operationId: opId(mode, r.group, r.name),
    tags: [r.group],
    summary: `${r.title}: ${mode === "replace" ? "заменить целиком" : "изменить"} (предпросмотр)`,
    description:
      mode === "replace"
        ? "Все записываемые поля и табличные части (иначе 422 missing_fields), If-Match обязателен (428)."
        : "JSON Merge Patch по шапке; указанная табличная часть — новый список строк. If-Match необязателен — версия фиксируется в предпросмотре." +
          (r.kind === "document"
            ? " Колонки, не названные в строке, остаются прежними (строка с тем же LineNumber, без него — по порядку); очистить — null." +
              " Проведённый документ — 409 document_posted или ?postedPolicy=repost (одна операция из трёх шагов)."
            : ""),
    parameters: [
      ...WRITE_HEADERS,
      id,
      {
        $ref:
          mode === "replace" ? "#/components/parameters/IfMatchRequired" : "#/components/parameters/IfMatch",
      },
      ...(r.kind === "document" ? [{ $ref: "#/components/parameters/PostedPolicy" }] : []),
    ],
    requestBody: writeBody(mode === "replace" ? "Полное представление объекта" : "Изменяемые поля"),
    responses: {
      "202": resp("OperationAccepted"),
      ...WRITE_ERRORS,
      ...(mode === "replace" ? { "428": resp("PreconditionRequired") } : {}),
    },
  });
  if (r.methods.includes("replace")) item.put = update("replace");
  if (r.methods.includes("patch")) item.patch = update("patch");
  if (r.methods.includes("delete"))
    item.delete = {
      operationId: opId("delete", r.group, r.name),
      tags: [r.group],
      summary: `${r.title}: пометить на удаление (предпросмотр)`,
      description:
        "Только пометка на удаление (DeletionMark), физического удаления нет. Повтор — 200 alreadyMarked. Снять — actions/restore.",
      parameters: [...WRITE_HEADERS, id, { $ref: "#/components/parameters/IfMatch" }],
      responses: { "200": resp("AlreadyApplied"), "202": resp("OperationAccepted"), ...WRITE_ERRORS },
    };
  return { collection, item };
}

/** Действия объекта, которые выполняет ядро (post, unpost, restore), — на группу. */
function actionPaths(group: GroupName): Record<string, Json> {
  const resources = RESOURCES.filter(
    (r) => r.group === group && r.wave === 1 && r.actions.some((a) => a.via === "connector" && !a.collection),
  );
  if (!resources.length || group === "operations") return {};
  const actions = [
    ...new Set(resources.flatMap((r) => r.actions.filter((a) => a.via === "connector").map((a) => a.name))),
  ].sort();
  return {
    [`/v1/${group}/{resource}/{id}/actions/{action}`]: {
      post: {
        operationId: opId("action", group, "resource"),
        tags: [group],
        summary:
          "Действие объекта (предпросмотр): post — провести, unpost — отменить проведение, restore — снять пометку",
        description:
          "Проведение проверяется перечитыванием Posted. Уже в нужном состоянии — 200 already_applied. Расчёт зарплаты (calculate) — вне коннектора (501 external_action), API суммы не считает.",
        parameters: [
          ...WRITE_HEADERS,
          pathParam("resource", "Ресурс группы", { type: "string", enum: resources.map((r) => r.name) }),
          pathParam("id", ID_DESCRIPTION),
          pathParam("action", "Действие", { type: "string", enum: actions }),
          { $ref: "#/components/parameters/IfMatch" },
        ],
        responses: { "200": resp("AlreadyApplied"), "202": resp("OperationAccepted"), ...WRITE_ERRORS },
      },
    },
  };
}

/**
 * Сценарий через MCP-инструмент (PLAN2 PR 3): тело — JSON Schema из входной схемы инструмента (zod → JSON Schema),
 * ответы — 202 операция или 200 needs_input. Ещё не подключённые сценарии в документе не описываются (501).
 */
function workflowPath(r: ResourceDef): Record<string, Json> {
  const def = workflowOf(r.name);
  if (!def) return {};
  return { [resourcePath(r)]: { post: toolOperation(def, opId("workflow", r.name), [r.group], r.title) } };
}

/** Действия на коллекции через MCP-инструмент (copy-import-item, PLAN2 PR 5): тот же механизм, что у сценария. */
function toolActionPaths(r: ResourceDef): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const a of r.actions) {
    const def = workflowOf(r.name, a.name);
    if (def)
      out[`${resourcePath(r)}${a.collection ? "" : "/{id}"}/actions/${a.name}`] = {
        post: {
          ...toolOperation(def, opId("action", r.group, r.name, a.name), [r.group], `${r.title}: ${a.title}`),
          parameters: a.collection ? WRITE_HEADERS : [...WRITE_HEADERS, pathParam("id", ID_DESCRIPTION)],
        },
      };
  }
  return out;
}

/** Сценарий с нормализацией тела (def.normalize): синонимы полей принимаются, лишние — предупреждением. */
const NORMALIZE_TEXT =
  "Синонимы полей (английские и имена реквизитов 1С, обёртка fields/tables, объект {name} вместо значения) " +
  "приводятся к этим именам, неизвестные поля пропускаются с предупреждением в warnings карточки — не 422. ";

function toolOperation(def: WorkflowDef, operationId: string, tags: string[], title: string): Json {
  return {
    operationId,
    tags,
    summary: `${title} (предпросмотр через ${def.tool})`,
    description:
      (def.prepare
        ? `Тело — аргументы ${def.prepare.tool} (подготовка): пока план не готов — 200 needs_input (вопросы, склад, ` +
          `пересмотр карточки); готов — предпросмотр ${def.tool} с планом подготовки. `
        : `Тело — аргументы ${def.tool} (имена — как у инструмента). `) +
      (def.normalize ? NORMALIZE_TEXT : "") +
      (def.organizationArg ? "Организация — из X-Organization, если в теле её нет. " : "") +
      `Не принимаются (422 unknown_field): ${Object.keys(def.forbidden).join(", ")} — batchKey (пакеты) через REST запрещён. ` +
      "Ответ — операция вида tool (202): карточка с шагами (договор / номенклатура / документ, plannedId), " +
      "possibleDuplicates, пометками; в 1С ничего не записано. Не хватает данных (варианты, вопросы) — 200 needs_input " +
      "без операции; объект уже есть — 200 already_applied. Записывает только POST /v1/operations/{operationId}/confirm " +
      "с токеном бэкенда: 201, Location документа, ids шагов, ссылки на печать; данные в 1С изменились после " +
      "предпросмотра — 412 version_mismatch." +
      (def.noToolReplay
        ? " Повтор confirm после неизвестного исхода инструмент не вызывает: исход — по его журналу, неясно — 409 operation_conflict без повторной отправки."
        : ""),
    parameters: WRITE_HEADERS,
    requestBody: {
      required: true,
      content: { "application/json": { schema: workflowBodySchema(def) } },
    },
    responses: {
      "200": json(
        { oneOf: [ref("NeedsInput"), ref("AlreadyApplied")] },
        "Не хватает данных (needs_input: варианты и вопросы) или объект уже есть (already_applied): операции нет",
      ),
      "202": resp("OperationAccepted"),
      ...WRITE_ERRORS,
    },
  };
}

/** /v1/operations: список, статус, confirm (только бэкенд), cancel. */
function operationPaths(): Record<string, Json> {
  const opParam = pathParam("operationId", "operationId предпросмотра (op_…)");
  return {
    "/v1/operations": {
      get: {
        operationId: "operations_list",
        tags: ["operations"],
        summary: "Недавние операции записи этого подключения (новые первыми)",
        parameters: [
          { $ref: "#/components/parameters/XOneCConnection" },
          query("status", "Статусы через запятую: preview, applied, outcome_unknown, …"),
          query("limit", "1–100, по умолчанию 20", "integer"),
        ],
        responses: { "200": json(ref("Envelope")), ...ERRORS },
      },
      post: {
        operationId: "operations_preview_list",
        tags: ["operations"],
        summary: "Предпросмотр списка: до 100 документов одним запросом",
        description:
          "Каждый элемент — обычный запрос записи /v1 и отдельная операция: свой operationId и GUID (plannedId), назначенный до записи. " +
          "Ссылка на ещё не записанный элемент выше по списку — значение «@ключ» в теле. В 1С ничего не пишется. " +
          "Основание подготовлено прежним списком — его operationId в dependsOn, а в теле его plannedId: карточки контрагента " +
          "и договора, которых ещё нет в 1С, проверки берут из этих операций. " +
          "Ошибка одного элемента остальным не мешает: у него status failed и причина.",
        parameters: [{ $ref: "#/components/parameters/XOneCConnection" }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: ref("OperationListRequest") } },
        },
        responses: { "200": json(ref("OperationList")), ...ERRORS },
      },
    },
    "/v1/read": {
      post: {
        operationId: "read_lists",
        tags: ["operations"],
        summary: "Много списков 1С целиком за один вызов (бэкенд)",
        description:
          "Списки читаются одновременно, каждый — целиком, без страниц. Имена полей и значения — как в 1С. " +
          "complete: false — список неполный; error — этот список не прочитан, остальные действительны.",
        parameters: [{ $ref: "#/components/parameters/XOneCConnection" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["reads"],
                additionalProperties: false,
                properties: {
                  reads: {
                    type: "array",
                    minItems: 1,
                    maxItems: BULK_READS_MAX,
                    items: {
                      type: "object",
                      required: ["key", "entity"],
                      additionalProperties: false,
                      properties: {
                        key: { type: "string", description: "Имя списка в ответе" },
                        entity: { type: "string", description: "Набор 1С: Catalog_Контрагенты" },
                        select: {
                          type: "array",
                          items: { type: "string" },
                          description: "Поля; нет в этой базе — в missingFields. Без select — все",
                        },
                        where: {
                          type: "object",
                          additionalProperties: true,
                          description: "Поле = значение или массив значений (массив — у одного поля)",
                        },
                        from: { type: "string", format: "date" },
                        to: { type: "string", format: "date" },
                        includeDeleted: { type: "boolean", default: false },
                        sort: { type: "string", description: "Date или -Date; только вместе с top" },
                        top: { type: "integer", minimum: 1 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": json({
            type: "object",
            required: ["data"],
            properties: { data: { type: "object", additionalProperties: { type: "object" } } },
          }),
          ...ERRORS,
        },
      },
    },
    "/v1/tools": {
      get: {
        operationId: "tools_list",
        tags: ["operations"],
        summary: "Описания инструментов общего режима (бэкенд)",
        description: "Имя, заголовок и схема входа. Вызова нет: чтение и запись — ресурсы /v1.",
        parameters: [{ $ref: "#/components/parameters/XOneCConnection" }],
        responses: {
          "200": json({
            type: "object",
            required: ["server", "tools"],
            properties: {
              server: { type: "object", properties: { version: { type: "string" } } },
              tools: { type: "array", items: { type: "object" } },
            },
          }),
          ...ERRORS,
        },
      },
    },
    "/v1/operations/confirm": {
      post: {
        operationId: "operations_confirm_list",
        tags: ["operations"],
        summary: "Подтвердить список операций (только бэкенд)",
        description:
          "Токен бэкенда — в X-Confirm-Token. Основание пишется раньше зависимого; не записалось — зависимый не отправляется (skipped), остальные продолжаются. " +
          "По каждому GUID — свой статус и verification. status in_progress — повторите тот же запрос: записанное второй раз не отправляется.",
        parameters: [
          { $ref: "#/components/parameters/XOneCConnection" },
          { name: "X-Confirm-Token", in: "header", required: true, schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["operations"],
                properties: {
                  operations: { type: "array", minItems: 1, maxItems: 100, items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
          },
        },
        responses: { "200": json(ref("OperationList")), ...ERRORS, "403": resp("Forbidden") },
      },
    },
    "/v1/operations/{operationId}": {
      get: {
        operationId: "operations_get",
        tags: ["operations"],
        summary: "Статус операции: предпросмотр, результат или исход",
        parameters: [{ $ref: "#/components/parameters/XOneCConnection" }, opParam],
        responses: { "200": json(ref("Operation")), ...ERRORS },
      },
    },
    "/v1/operations/{operationId}/confirm": {
      post: {
        operationId: "operations_confirm",
        tags: ["operations"],
        summary: "Подтвердить запись (только бэкенд)",
        description:
          "Только с токеном бэкенда ODATA_REST_CONFIRM_TOKEN в заголовке X-Confirm-Token (DECISIONS #3). Не задан — 403 confirm_disabled; MCP-шлюз агента — 403 всегда. Без тела: пишется план предпросмотра. Повтор не пишет второй раз — тот же результат с replayed:true; после outcome_unknown — досверка по назначенной ссылке / версии.",
        parameters: [
          { $ref: "#/components/parameters/XOneCConnection" },
          opParam,
          { name: "X-Confirm-Token", in: "header", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": json(
            ref("OperationResult"),
            "Изменено / уже было / incomplete / outcome_unknown (с инструкцией)",
          ),
          "201": {
            ...json(ref("OperationResult"), "Создано"),
            headers: { Location: { description: "Путь созданного объекта", schema: { type: "string" } } },
          },
          ...ERRORS,
          "403": resp("Forbidden"),
          "409": resp("Conflict"),
          "410": problem("Срок предпросмотра истёк (operation_expired)"),
          "412": resp("PreconditionFailed"),
        },
      },
    },
    "/v1/operations/{operationId}/cancel": {
      post: {
        operationId: "operations_cancel",
        tags: ["operations"],
        summary: "Отменить предпросмотр (выполненную операцию — нельзя, 409)",
        parameters: [{ $ref: "#/components/parameters/XOneCConnection" }, opParam],
        responses: { "200": json(ref("Operation")), ...ERRORS, "409": resp("Conflict") },
      },
    },
  };
}

function entityPaths(params: ParamRegistry, r: ResourceDef): Record<string, Json> {
  const base = resourcePath(r);
  const out: Record<string, Json> = {};
  if (r.methods.includes("list"))
    out[base] = {
      get: {
        operationId: opId("list", r.group, r.name),
        tags: [r.group],
        summary: `${r.title}: список`,
        description: [
          r.description,
          r.readOnlyNote,
          `Объект 1С: ${r.onecNames.join(" | ")}.`,
          r.kind.endsWith("register")
            ? "Записи регистра (у подчинённого регистратору — набор <Объект>_RecordType); остатки и обороты не считаются."
            : undefined,
        ]
          .filter(Boolean)
          .join(" "),
        parameters: [...HEADERS, ...queryParams(params, r)],
        responses: { "200": json(ref("ListEnvelope")), ...ERRORS },
      },
    };
  if (r.methods.includes("get"))
    out[`${base}/{id}`] = {
      get: {
        operationId: opId("get", r.group, r.name),
        tags: [r.group],
        summary: `${r.title}: объект`,
        parameters: [
          ...HEADERS,
          pathParam("id", r.kind === "chart-of-accounts" ? "Ref_Key или код счёта («1210»)" : ID_DESCRIPTION),
          { $ref: "#/components/parameters/Fields" },
          { $ref: "#/components/parameters/Expand" },
        ],
        responses: {
          "200": {
            ...json(ref("ItemEnvelope")),
            headers: { ETag: { description: 'W/"DataVersion"', schema: { type: "string" } } },
          },
          ...ERRORS,
        },
      },
    };
  Object.assign(out, toolActionPaths(r));
  const writes = writeOps(r);
  if (Object.keys(writes.collection).length) out[base] = { ...(out[base] ?? {}), ...writes.collection };
  if (Object.keys(writes.item).length)
    out[`${base}/{id}`] = { ...(out[`${base}/{id}`] ?? {}), ...writes.item };
  if (subresourcesOf(r).includes("contact-info"))
    out[`${base}/{id}/contact-info`] = {
      get: {
        operationId: opId("get", r.group, r.name, "contact_info"),
        tags: [r.group],
        summary: `${r.title}: контактная информация`,
        parameters: [...HEADERS, pathParam("id", ID_DESCRIPTION)],
        responses: { "200": json(ref("ListEnvelope")), ...ERRORS },
      },
    };
  return out;
}

/**
 * Прямой путь чтения банковских реквизитов: GET /v1/catalogs/bank-accounts/lookup.
 * По полному IBAN, по контрагенту или по точному коду/номеру в области владельца и валюты.
 */
function bankLookupPath(): Record<string, Json> {
  const owner = {
    type: "object",
    properties: {
      id: { type: "string" },
      type: { type: "string" },
      name: { type: "string" },
      bin: { type: "string" },
    },
    required: ["id", "type"],
  };
  const bank = {
    type: "object",
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      bik: { type: ["string", "null"] },
    },
    required: ["id", "name", "bik"],
  };
  const currency = {
    type: "object",
    properties: {
      id: { type: "string" },
      code: { type: ["string", "null"] },
      name: { type: ["string", "null"] },
    },
    required: ["id", "code", "name"],
  };
  const account = {
    type: "object",
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      iban: { type: "string" },
      code: { type: "string" },
      active: { type: "boolean" },
      deleted: { type: "boolean" },
      primary: { type: ["boolean", "null"] },
      closed: { type: ["string", "null"] },
      currency: { ...currency, nullable: true },
      bank: { ...bank, nullable: true },
    },
    required: ["id", "name", "iban", "primary", "closed", "currency", "bank"],
  };
  return {
    "/v1/catalogs/bank-accounts/lookup": {
      get: {
        operationId: "get_catalogs_bank_accounts_lookup",
        tags: ["catalogs"],
        summary: "Банковские счета по точному коду 1С, полному IBAN или контрагенту",
        description:
          "Общий поиск по полному iban или контрагенту. Точный поиск по code или iban в области организации либо контрагента требует currency. " +
          "Сохраняйте ведущие нули. Окончание номера и БИК не заменяют код. При неполноте, нескольких совпадениях и недействующих счетах выбор не подтверждается.",
        parameters: [
          ...HEADERS,
          query("iban", "Полный IBAN, без учёта регистра и пробелов. Не передавайте вместе с code."),
          query("account", "Синоним iban только для полного номера счёта."),
          query("code", "Точный Code банковского счёта в 1С, строкой с ведущими нулями."),
          query(
            "organization",
            "GUID организации-владельца, альтернативно X-Organization. Для точного поиска с currency.",
          ),
          query(
            "counterparty",
            "Отдельный поиск по GUID, БИН или точному названию. Для точного поиска счёта в валюте нужен GUID владельца.",
          ),
          query("currency", "GUID валюты для точного поиска code или iban у выбранного владельца."),
          query("date", "Дата действия счёта в формате YYYY-MM-DD. По умолчанию текущий день Алматы."),
        ],
        responses: {
          "200": json(
            {
              type: "object",
              properties: {
                resource: { type: "string" },
                path: { type: "string" },
                mode: { type: "string", enum: ["iban", "counterparty", "code"] },
                code: { type: "string" },
                date: { type: "string", format: "date" },
                status: { type: "string", enum: ["found", "not_found", "ambiguous", "incomplete"] },
                iban: { type: "string" },
                account: { ...account, nullable: true },
                owner: { ...owner, nullable: true },
                counterparty: { ...owner, nullable: true },
                accounts: { type: "array", items: account },
                candidates: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      name: { type: "string" },
                      bin: { type: "string" },
                    },
                    required: ["id", "name"],
                  },
                },
                complete: { type: "boolean" },
                limitations: { type: "array", items: { type: "string" } },
                warnings: { type: "array", items: { type: "object" } },
                traceId: { type: "string" },
              },
              required: ["resource", "path", "mode", "status", "complete", "limitations"],
            },
            "Прямое чтение банковских реквизитов",
          ),
          ...ERRORS,
        },
      },
    },
  };
}

/** Подресурсы объекта на группу: /v1/{group}/{resource}/{id}/{sub}, resource — перечень ресурсов группы. */
function subresourcePaths(group: GroupName): Record<string, Json> {
  const resources = RESOURCES.filter((r) => r.group === group && r.wave === 1 && r.methods.includes("get"));
  const out: Record<string, Json> = {};
  const withSub = (sub: string) =>
    resources.filter((r) => subresourcesOf(r).includes(sub)).map((r) => r.name);
  const op = (sub: string, path: string, summary: string, extra: Json[], response: Json, name = sub) => {
    const names = withSub(sub);
    if (!names.length) return;
    out[`/v1/${group}/{resource}/{id}${path}`] = {
      get: {
        operationId: opId("get", group, "resource", name),
        tags: [group],
        summary,
        parameters: [
          ...HEADERS,
          pathParam("resource", "Ресурс группы", { type: "string", enum: names }),
          pathParam("id", ID_DESCRIPTION),
          ...extra,
        ],
        responses: { "200": response, ...ERRORS },
      },
    };
  };
  const envelope = json(ref("Envelope"));
  op("lines", "/lines", "Табличные части объекта", [], envelope);
  op(
    "lines",
    "/lines/{table}",
    "Строки табличной части постранично",
    [
      pathParam("table", "Имя табличной части 1С"),
      query("limit", "Строк на страницу (1–500, по умолчанию 100)", "integer"),
      query("cursor", "Продолжение из page.nextCursor"),
    ],
    envelope,
    "lines_table",
  );
  // Построчная правка (PLAN2 PR 2): предпросмотр patch объекта с этой частью целиком; ресурсы с PATCH.
  const editable = resources
    .filter((r) => subresourcesOf(r).includes("lines") && r.methods.includes("patch"))
    .map((r) => r.name);
  if (editable.length) {
    const linesParams = (withNumber: boolean): Json[] => [
      ...WRITE_HEADERS,
      pathParam("resource", "Ресурс группы", { type: "string", enum: editable }),
      pathParam("id", ID_DESCRIPTION),
      pathParam("table", "Имя табличной части 1С (Товары, Услуги…)"),
      ...(withNumber ? [pathParam("lineNumber", "Номер строки (1…n)", { type: "integer", minimum: 1 })] : []),
      { $ref: "#/components/parameters/IfMatch" },
      ...(resources.some((r) => editable.includes(r.name) && r.kind === "document")
        ? [{ $ref: "#/components/parameters/PostedPolicy" }]
        : []),
    ];
    const amounts =
      " Меняются цена, количество, ставка, скидка, номенклатура или сумма — в той же строке нужны Сумма и СуммаНДС (коннектор их не считает), иначе 422 missing_fields.";
    const linesOp = (
      name: string,
      summary: string,
      description: string,
      withNumber: boolean,
      body?: Json,
    ) => ({
      operationId: opId(name, group, "resource", "lines"),
      tags: [group],
      summary,
      description:
        description +
        " Часть уходит в 1С целиком с номерами 1…n; проведённый документ — 409 document_posted или ?postedPolicy=repost.",
      parameters: linesParams(withNumber),
      ...(body ? { requestBody: body } : {}),
      responses: { "202": resp("OperationAccepted"), ...WRITE_ERRORS },
    });
    const rowBody = (description: string): Json => ({
      required: true,
      description,
      content: { "application/json": { schema: ref("LineBody") } },
    });
    const tablePath = `/v1/${group}/{resource}/{id}/lines/{table}`;
    out[tablePath] = {
      ...(out[tablePath] ?? {}),
      post: linesOp(
        "add",
        "Добавить строку в конец части (предпросмотр)",
        "Тело — строка: колонки 1С или английские синонимы, ссылки — GUID или {id,type}." + amounts,
        false,
        rowBody("Новая строка"),
      ),
      put: linesOp(
        "replace",
        "Заменить часть целиком (предпросмотр)",
        'Тело — {"rows": [строки]}; то же, что PATCH объекта с tables.{table}.' + amounts,
        false,
        {
          required: true,
          description: "Все строки части",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["rows"],
                additionalProperties: false,
                properties: { rows: { type: "array", items: ref("LineBody") } },
              },
            },
          },
        },
      ),
    };
    out[`${tablePath}/{lineNumber}`] = {
      patch: linesOp(
        "update",
        "Изменить строку (merge-patch, предпросмотр)",
        "Присланные колонки — поверх прежних, остальные колонки строки сохраняются; changes — «строка N: поле было → стало»." +
          amounts,
        true,
        rowBody("Изменяемые колонки строки"),
      ),
      delete: linesOp(
        "delete",
        "Удалить строку (предпросмотр)",
        "Остальные строки перенумеровываются; удалить последнюю строку можно. Тело пустое.",
        true,
      ),
    };
  }
  op("entries", "/entries", "Проводки документа (регистр «Типовой»)", [], envelope);
  op(
    "movements",
    "/movements",
    "Движения документа по регистрам",
    [query("registers", "Имена регистров через запятую"), query("limit", "Строк на регистр", "integer")],
    envelope,
  );
  op("history", "/history", "История документа (что доказуемо по OData)", [], envelope);
  op(
    "similar-docs",
    "/similar-docs",
    "Похожие прошлые документы — образец для заполнения (обычное чтение документа их не ищет)",
    [],
    json({ type: "object", additionalProperties: true }),
  );
  const similar = withSub("similar-docs");
  if (similar.length) {
    const operation = {
      tags: [group],
      summary: "Похожие прошлые документы для массива документов",
      description:
        `Только чтение, до ${SIMILAR_DOCS_MAX} документов. Ответ data — по порядку ids: similarPayments или ` +
        "similarDocuments и охват поиска; документа нет — error. Запросы к 1С общие для всего массива.",
      responses: { "200": json({ type: "object", additionalProperties: true }), ...ERRORS },
    };
    const parameters = [
      ...HEADERS,
      pathParam("resource", "Ресурс группы", { type: "string", enum: similar }),
    ];
    const ids = { type: "array", minItems: 1, maxItems: SIMILAR_DOCS_MAX, items: { type: "string" } };
    out[`/v1/${group}/{resource}/similar-docs`] = {
      get: {
        operationId: opId("list", group, "resource", "similar-docs"),
        ...operation,
        parameters: [...parameters, { ...query("ids", "id документов через запятую"), required: true }],
      },
      post: {
        operationId: opId("query", group, "resource", "similar-docs"),
        ...operation,
        parameters,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["ids"], additionalProperties: false, properties: { ids } },
            },
          },
        },
      },
    };
  }
  if (similar.length)
    out[`/v1/${group}/{resource}/complete`] = {
      post: {
        operationId: opId("query", group, "resource", "complete"),
        tags: [group],
        summary: "Дозаполнить черновики по проведённым документам",
        description:
          `Только чтение, до ${COMPLETE_MAX} черновиков; тело draft — как у создания. Ответ data — по порядку items: ` +
          "fields и tables — чего не хватало (договор, счета, номенклатура, аналитика), sample — проведённый документ, " +
          "по которому заполнено, party — контрагент, найденный по названию или БИН/ИИН черновика, missing — чего не хватает для проведения. Названное в черновике не меняется. sampleRef " +
          "в черновике — образец учёта: его счета и аналитика важнее прошлых документов контрагента, namedSample в ответе " +
          "значит, что они уже перенесены. existing — такие же документы этого дня уже есть в 1С (контрагент, операция, " +
          "сумма), posted — проведён ли. Статью затрат, подразделение и номенклатурную группу строки можно назвать по " +
          "смыслу (СтатьяЗатрат, Подразделение, НоменклатурнаяГруппа): они встанут в субконто по счёту строки, placed — " +
          "такие поля черновика, которые больше не нужны, skipped — чему нет места у счёта. Чьей-то строке не хватило счёта — " +
          "рядом с data приходит ways: как такие строки учитывала организация в последних документах (names — счёт и " +
          "аналитика, documents — сколько раз, sample.id — образец для sampleRef).",
        parameters: [...HEADERS, pathParam("resource", "Ресурс группы", { type: "string", enum: similar })],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["items"],
                additionalProperties: false,
                properties: {
                  items: {
                    type: "array",
                    minItems: 1,
                    maxItems: COMPLETE_MAX,
                    items: {
                      type: "object",
                      required: ["key", "draft"],
                      properties: {
                        key: { type: "string" },
                        draft: { type: "object", additionalProperties: true },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: { "200": json({ type: "object", additionalProperties: true }), ...ERRORS },
      },
    };
  op("attachments", "/attachments", "Присоединённые файлы", [], envelope);
  // Вложение (PLAN2 PR 9): предпросмотр создания файла; ресурсы с правкой (PATCH), как у построчной правки.
  const attachable = resources
    .filter((r) => subresourcesOf(r).includes("attachments") && r.methods.includes("patch"))
    .map((r) => r.name);
  const attachmentsPath = `/v1/${group}/{resource}/{id}/attachments`;
  if (attachable.length && out[attachmentsPath])
    out[attachmentsPath] = {
      ...out[attachmentsPath],
      post: {
        operationId: opId("attach", group, "resource"),
        tags: [group],
        summary: "Прикрепить файл (предпросмотр)",
        description:
          `Файл — новый элемент справочника «<Объект>ПрисоединенныеФайлы» (владелец — этот объект), содержимое — в информационной базе. ` +
          `Типы — ${ATTACHMENT_EXTENSIONS.join(", ")}: проверяются по расширению и по сигнатуре содержимого (иначе 415 unsupported_media_type); ` +
          `не больше ${MAX_ATTACHMENT_BYTES} байт (ODATA_REST_MAX_UPLOAD_BYTES; больше — 413). Ответ — операция вида attachment: имя, размер, sha256, ` +
          "тип, владелец, plannedId файла; записывает POST /v1/operations/{operationId}/confirm с токеном бэкенда — 201, Location …/attachments/{fileId}, " +
          "data.contentCheck (содержимое перечитано из 1С). Справочник файлов не опубликован — 424. Удаления и замены файла через REST нет.",
        parameters: [
          ...WRITE_HEADERS,
          pathParam("resource", "Ресурс группы", { type: "string", enum: attachable }),
          pathParam("id", ID_DESCRIPTION),
        ],
        requestBody: {
          required: true,
          content: { "application/json": { schema: ref("AttachmentBody") } },
        },
        responses: {
          "202": resp("OperationAccepted"),
          ...WRITE_ERRORS,
          "413": resp("PayloadTooLarge"),
          "415": resp("UnsupportedMediaType"),
        },
      },
    };
  op(
    "attachments",
    "/attachments/{fileId}",
    "Файл вложения",
    [
      pathParam("fileId", "Ref_Key файла"),
      query("filesCatalog", "Справочник файлов из списка вложений (иначе определяется сам)"),
    ],
    {
      description: "Файл",
      content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
    },
    "attachment",
  );
  const forms = [
    ...new Set(resources.flatMap((r) => (subresourcesOf(r).includes("print") ? (r.printForms ?? []) : []))),
  ];
  op(
    "print",
    "/print/{form}",
    "Печатная форма (PDF)",
    [
      pathParam("form", "Печатная форма ресурса (см. /v1/schema/{resource} → printForms)", {
        type: "string",
        enum: forms,
      }),
    ],
    { description: "PDF", content: { "application/pdf": { schema: { type: "string", format: "binary" } } } },
  );
  return out;
}

function reportPath(params: ParamRegistry, r: ResourceDef): Record<string, Json> {
  return {
    [resourcePath(r)]: {
      get: {
        operationId: opId("get", r.group, r.name),
        tags: [r.group],
        summary: r.title,
        description: [
          r.description,
          r.tools?.length ? `Источник — MCP-инструмент ${r.tools[0]} (тот же расчёт).` : undefined,
          "Только GET: прочие методы — 405.",
        ]
          .filter(Boolean)
          .join(" "),
        parameters: [...HEADERS, ...queryParams(params, r)],
        responses: { "200": json(ref("ReportEnvelope")), ...ERRORS, "405": resp("MethodNotAllowed") },
      },
    },
  };
}

function entriesPath(params: ParamRegistry, r: ResourceDef): Record<string, Json> {
  return {
    [resourcePath(r)]: {
      get: {
        operationId: opId("list", r.group, r.name),
        tags: [r.group],
        summary: r.title,
        description:
          "По документу (document) или по счёту за период (account, from, to). Только чтение: прочие методы — 405.",
        parameters: [...HEADERS, ...queryParams(params, r, ["sort", "fields", "offset", "cursor"])],
        responses: { "200": json(ref("Envelope")), ...ERRORS, "405": resp("MethodNotAllowed") },
      },
    },
  };
}

const SCHEMAS: Json = {
  PrepareRequest: {
    ...z.toJSONSchema(prepareRequest, { io: "input" }),
    anyOf: [{ required: ["target"] }, { required: ["documentType"] }],
  },
  PrepareParameter: {
    type: "object",
    required: ["path", "input", "onec", "label", "kind", "edm", "required", "target", "dependsOn", "source"],
    properties: {
      path: { type: "string", description: "Путь в запросе подготовки. Звёздочка обозначает индекс строки." },
      input: { type: "string" },
      onec: { type: "string" },
      label: { type: "string" },
      kind: { type: "string" },
      edm: { type: ["string", "null"] },
      required: { type: "boolean" },
      target: { type: ["string", "null"] },
      source: { enum: ["metadata", "workflow"] },
      dependsOn: { type: "array", items: { type: "string" } },
      allowedValues: { type: "array", items: { type: "string" } },
      hint: { type: "string" },
      compositeType: { type: "string" },
      precision: { type: "integer" },
      scale: { type: "integer" },
      maxLength: { type: "integer" },
      minLength: { type: "integer" },
      minimum: { type: "number" },
      maximum: { type: "number" },
      exclusiveMinimum: { type: "number" },
    },
  },
  PrepareResponse: {
    type: "object",
    required: [
      "ready",
      "nextStep",
      "target",
      "fields",
      "lines",
      "candidates",
      "known",
      "questions",
      "actions",
      "notes",
      "elapsedMs",
      "organization",
      "date",
    ],
    properties: {
      ready: {
        type: "boolean",
        description: "Можно запросить предпросмотр. Подготовка ничего не записывает.",
      },
      nextStep: { enum: ["write_preview", "ask_user", "create_missing"] },
      fieldGuide: {
        type: "object",
        required: ["entitySet", "action", "source", "header", "tables"],
        properties: {
          entitySet: { type: "string" },
          action: { type: "string" },
          source: { enum: ["metadata", "unavailable"] },
          workflow: { type: "string" },
          header: { type: "array", items: ref("PrepareParameter") },
          tables: {
            type: "array",
            items: {
              type: "object",
              required: ["name", "columns"],
              properties: {
                name: { type: "string" },
                columns: { type: "array", items: ref("PrepareParameter") },
              },
            },
          },
        },
      },
      fieldValues: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "label", "kind", "edm", "display", "source"],
          properties: {
            path: { type: "string" },
            label: { type: "string" },
            kind: { type: "string" },
            edm: { type: ["string", "null"] },
            display: { type: "string" },
            source: { enum: ["user", "resolved", "default", "derived"] },
          },
        },
      },
      fieldOptions: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "value", "label", "source"],
          properties: {
            path: { type: "string" },
            value: { type: "string" },
            label: { type: "string" },
            source: { type: "string" },
          },
        },
      },
      validationIssues: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "code", "message"],
          properties: {
            path: { type: "string" },
            code: { type: "string" },
            message: { type: "string" },
            expected: { type: "string" },
          },
        },
      },
      sourceDocument: { type: "object" },
      sourcePayment: { type: "object" },
      paymentAllocationPreview: { type: "object" },
      similarDocuments: {
        type: "array",
        items: { type: "object", required: ["id", "entitySet", "deleted"] },
      },
      relatedDrafts: {
        type: "array",
        items: { type: "object", required: ["id", "entitySet", "deleted", "posted"] },
        description: "Непроведённые счета для сравнения.",
      },
      similarPayments: { type: "array", items: { type: "object" } },
      documentHistory: { type: "object" },
      paymentHistory: { type: "object" },
      linkedPayments: { type: "array", items: { type: "object" } },
      linkedPaymentCheck: { type: "object" },
      basisCheck: {
        type: "object",
        required: ["status", "complete", "examined"],
        properties: {
          status: { enum: ["found", "partial", "unverified", "incomplete", "none"] },
          complete: { type: "boolean" },
          examined: { type: "integer" },
        },
      },
      basisDocuments: {
        type: "array",
        items: {
          type: "object",
          required: [
            "id",
            "entitySet",
            "path",
            "organizationRef",
            "deleted",
            "posted",
            "vatComplete",
            "asReference",
          ],
        },
      },
      possibleDuplicates: { type: "array", items: { type: "object" } },
      target: {
        type: "object",
        required: ["kind", "resource", "group", "path", "entitySet", "title", "action"],
      },
      organization: { type: ["object", "null"] },
      date: { type: "string", format: "date" },
      fields: {
        type: "array",
        items: { type: "object", required: ["field", "type", "label", "required", "status"] },
      },
      lines: { type: "array", items: { type: "object" } },
      known: { type: "object", additionalProperties: { type: "string" } },
      candidates: { type: "object", additionalProperties: { type: "array", items: { type: "object" } } },
      questions: { type: "array", items: { type: "object", required: ["field", "label", "text"] } },
      actions: { type: "array", items: { type: "object" } },
      notes: { type: "array", items: { type: "string" } },
      elapsedMs: { type: "number" },
      writeWith: {
        type: "object",
        required: ["tool", "rest", "args"],
        properties: {
          tool: { type: "string" },
          args: { type: "object" },
          rest: { type: "object", required: ["method", "path", "body"] },
        },
      },
    },
  },
  Problem: {
    type: "object",
    description: "RFC 9457 problem+json с расширениями (план §5).",
    required: ["type", "status", "code", "title", "detail", "userMessage"],
    properties: {
      type: { type: "string" },
      status: { type: "integer" },
      code: { type: "string" },
      title: { type: "string" },
      userMessage: { type: "string" },
      detail: { type: "string" },
      field: { type: "string" },
      allowedValues: { type: "array", items: { type: "string" } },
      suggestion: {},
      useEndpoint: { type: "string" },
      useTool: { type: "string" },
      allow: { type: "array", items: { type: "string" } },
      restSteps: { type: "array", items: { type: "object" } },
      retryable: { type: "boolean" },
      traceId: { type: "string" },
      onec: { type: "object", properties: { status: { type: "integer" }, message: { type: "string" } } },
    },
  },
  Warning: {
    type: "object",
    required: ["code"],
    properties: {
      code: { type: "string", description: "autocorrected, response_truncated, totals_incomplete, …" },
      level: {
        type: "string",
        enum: ["info"],
        description:
          "info — справка: исправлено имя или пропущен лишний параметр, ответ от этого не меняется",
      },
      param: { type: "string" },
      from: {},
      to: {},
      detail: { type: "string" },
    },
  },
  Ref: {
    type: ["object", "null"],
    required: ["id"],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      type: { type: "string", description: "Путь ресурса без /v1 (catalogs/counterparties)" },
      onecType: { type: "string" },
    },
  },
  Page: {
    type: "object",
    required: ["hasMore", "complete"],
    properties: {
      limit: { type: "integer" },
      hasMore: { type: "boolean" },
      complete: { type: "boolean", description: "true — продолжения нет (пусто = data:[] и complete:true)" },
      nextCursor: { type: "string" },
    },
  },
  Totals: {
    type: "object",
    required: ["complete"],
    properties: {
      count: { type: "integer" },
      posted: { type: "integer", description: "Сколько документов всего отбора проведено" },
      drafts: { type: "integer", description: "Сколько документов всего отбора не проведено" },
      byCurrency: {
        type: "array",
        items: {
          type: "object",
          properties: { currency: ref("Ref"), amount: { type: "number" }, count: { type: "integer" } },
        },
      },
      complete: {
        type: "boolean",
        description: "false — итогов нет (отбор больше потолка), сумм не выдумываем",
      },
    },
  },
  Item: {
    type: "object",
    description:
      "Общие поля по-английски (id, number, date, organization, counterparty, contract, amount, currency, vat, posted, deleted…), прочие реквизиты — именами 1С в attributes, табличные части — tables (DECISIONS #5).",
    properties: {
      id: { type: "string" },
      number: { type: "string" },
      date: { type: "string" },
      posted: { type: "boolean" },
      deleted: { type: "boolean" },
      organization: ref("Ref"),
      counterparty: ref("Ref"),
      contract: ref("Ref"),
      amount: { type: "number" },
      currency: ref("Ref"),
      vat: { type: "number" },
      attributes: { type: "object" },
      tables: { type: "object" },
      tableLinks: { type: "object" },
      attributeRefs: {
        type: "object",
        description:
          "Карточки, на которые ссылаются реквизиты attributes: {реквизит: {id, name, type, onecType}}",
      },
      rowNames: {
        type: "object",
        description: "Имена карточек справочников из строк tables: {id: имя}. Сами строки — реквизитами 1С",
      },
    },
    additionalProperties: true,
  },
  ListEnvelope: {
    type: "object",
    required: ["page", "appliedFilters", "warnings", "data"],
    properties: {
      totals: ref("Totals"),
      sameMonths: {
        type: "object",
        description:
          "Зарплатные документы тех же месяцев (accrualMonth), но с датой вне отбора from/to; нет таких — поля нет",
        properties: {
          note: { type: "string" },
          count: { type: "integer" },
          data: { type: "array", items: ref("Item") },
        },
      },
      page: ref("Page"),
      resource: { type: "string" },
      path: { type: "string" },
      appliedFilters: { type: "object" },
      sort: { type: "string" },
      asOf: { type: "string", format: "date-time" },
      warnings: { type: "array", items: ref("Warning") },
      traceId: { type: "string" },
      data: { type: "array", items: ref("Item") },
    },
  },
  ItemEnvelope: {
    type: "object",
    required: ["data"],
    properties: {
      resource: { type: "string" },
      path: { type: "string" },
      warnings: { type: "array", items: ref("Warning") },
      data: ref("Item"),
    },
  },
  ReportEnvelope: {
    type: "object",
    required: ["appliedFilters", "warnings", "data"],
    properties: {
      totals: { type: "object" },
      page: ref("Page"),
      resource: { type: "string" },
      path: { type: "string" },
      title: { type: "string" },
      appliedFilters: { type: "object" },
      asOf: { type: "string" },
      warnings: { type: "array", items: ref("Warning") },
      source: { type: "object", properties: { tool: { type: "string" }, native: { type: "string" } } },
      traceId: { type: "string" },
      data: {},
    },
  },
  Envelope: {
    type: "object",
    properties: {
      resource: { type: "string" },
      path: { type: "string" },
      warnings: { type: "array", items: ref("Warning") },
      data: {},
    },
    additionalProperties: true,
  },
  ApiIndex: {
    type: "object",
    required: ["version", "groups"],
    properties: {
      version: { type: "string" },
      groups: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            title: { type: "string" },
            path: { type: "string" },
            resources: { type: "integer" },
            planned: { type: "integer" },
            hint: { type: "string" },
          },
        },
      },
      start: { type: "string" },
    },
  },
  DocumentSearch: {
    type: "object",
    description: "Документы всех видов по одному отбору, новые первыми.",
    required: [
      "totals",
      "page",
      "appliedFilters",
      "kinds",
      "checked",
      "skipped",
      "failed",
      "warnings",
      "data",
    ],
    properties: {
      resource: { const: "documents" },
      path: { const: "/v1/documents" },
      totals: {
        type: "object",
        description: "Число документов по всем проверенным видам; суммы — в kinds[].totals.",
        properties: {
          count: { type: "integer" },
          posted: { type: "integer" },
          drafts: { type: "integer" },
          complete: { type: "boolean" },
        },
      },
      page: {
        type: "object",
        description: "hasMore — есть ещё документы: тот же путь с cursor=nextCursor.",
        properties: {
          limit: { type: "integer" },
          hasMore: { type: "boolean" },
          complete: { type: "boolean" },
          nextCursor: { type: "string" },
        },
      },
      appliedFilters: { type: "object" },
      kinds: {
        type: "array",
        description: "Виды, в которых что-то нашлось.",
        items: {
          type: "object",
          properties: {
            resource: { type: "string" },
            title: { type: "string" },
            path: { type: "string" },
            totals: ref("Totals"),
            shown: { type: "integer" },
          },
        },
      },
      checked: {
        type: "integer",
        description:
          "Сколько видов проверено — вместе с теми, где ничего нет. С cursor — сколько видов дочитывается.",
      },
      skipped: {
        type: "array",
        description: "Виды, у которых такого отбора нет: они не проверены.",
        items: {
          type: "object",
          properties: {
            filter: { type: "string" },
            resources: { type: "array", items: { type: "string" } },
          },
        },
      },
      failed: {
        type: "array",
        description: "Виды, которые не прочитались: page.complete=false.",
        items: {
          type: "object",
          properties: {
            resource: { type: "string" },
            code: { type: "string" },
            detail: { type: "string" },
          },
        },
      },
      asOf: { type: "string", format: "date-time" },
      warnings: { type: "array", items: { type: "object" } },
      data: { type: "array", items: { type: "object" } },
    },
  },
  GroupIndex: {
    type: "object",
    required: ["group", "resources"],
    properties: {
      group: { type: "string" },
      title: { type: "string" },
      path: { type: "string" },
      resources: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            path: { type: "string" },
            title: { type: "string" },
            onecName: { type: "string" },
            methods: { type: "array", items: { type: "string" } },
            actions: { type: "array", items: { type: "string" } },
            wave: { type: "integer", enum: [1, 2] },
            status: { type: "string", enum: ["published", "not_published", "planned", "service"] },
            published: { type: "boolean" },
          },
        },
      },
    },
  },
  ResourceSchema: { type: "object", additionalProperties: true },
  WriteBody: {
    type: "object",
    description:
      "Поля записи: общие по-английски (counterparty, contract, date, comment…), реквизиты 1С (Комментарий, Склад_Key…), табличные части — tables.{ИмяТЧ} или под своим именем 1С. Ссылки — GUID, {id, type} или наименование. Неизвестное поле — 422 unknown_field.",
    additionalProperties: true,
  },
  LineBody: {
    type: "object",
    description:
      "Строка табличной части: колонки 1С (Номенклатура_Key, Количество, Цена, Сумма, СуммаНДС…) или английские синонимы (nomenclature, quantity, price, amount, vat…). Номер строки задаёт путь (LineNumber в теле — только совпадающий). Неизвестная колонка — 422 unknown_field.",
    additionalProperties: true,
  },
  AttachmentBody: {
    type: "object",
    required: ["name", "contentBase64"],
    additionalProperties: false,
    description:
      "Файл вложения. Лишнее поле — 422 unknown_field; имя, base64, пустой файл — 422 invalid_value; больше потолка — 413; тип не разрешён — 415.",
    properties: {
      name: {
        type: "string",
        maxLength: 150,
        description:
          "Имя файла с расширением (без пути): «Счёт 12.pdf» — Description = «Счёт 12», Расширение = pdf",
      },
      contentBase64: { type: "string", contentEncoding: "base64", description: "Содержимое файла в base64" },
      description: { type: "string", maxLength: 1000, description: "Описание файла (реквизит «Описание»)" },
    },
  },
  Operation: {
    type: "object",
    required: ["operationId", "status"],
    description: "Операция записи (план §7): предпросмотр, затем результат confirm.",
    properties: {
      operationId: { type: "string" },
      status: {
        type: "string",
        enum: [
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
        ],
      },
      replayed: { type: "boolean" },
      expiresAt: { type: "string", format: "date-time" },
      resource: { type: "string" },
      kind: {
        type: "string",
        enum: ["create", "replace", "patch", "delete", "action", "tool", "attachment"],
        description:
          "tool — сценарий через MCP-инструмент (/v1/workflows/*); attachment — файл к объекту (…/{id}/attachments)",
      },
      id: { type: "string" },
      lines: {
        type: "object",
        description: "Построчная правка: часть, операция (add, update, delete, replace), номер строки",
        properties: {
          table: { type: "string" },
          op: { type: "string", enum: ["add", "update", "delete", "replace"] },
          lineNumber: { type: "integer" },
        },
      },
      plannedId: { type: "string", description: "Ref_Key, назначенный создаваемому объекту" },
      card: {
        type: "object",
        properties: {
          title: { type: "string" },
          steps: { type: "array", items: { type: "object" } },
          notes: { type: "array", items: { type: "string" } },
          warnings: { type: "array", items: ref("Warning") },
        },
      },
      changes: { type: "array", items: { type: "object" } },
      payload: { type: "object" },
      basisVersion: { type: "string" },
      writable: { type: "boolean" },
      writeBlocked: { type: "object", properties: { code: { type: "string" }, reason: { type: "string" } } },
      confirm: { type: "object" },
      cancel: { type: "object" },
      result: ref("OperationResult"),
      problem: ref("Problem"),
    },
    additionalProperties: true,
  },
  OperationResult: {
    type: "object",
    properties: {
      operationId: { type: "string" },
      status: { type: "string" },
      outcome: {
        type: "string",
        enum: ["applied", "already_applied", "applied_with_conflict", "incomplete", "outcome_unknown"],
      },
      replayed: { type: "boolean" },
      id: { type: "string" },
      location: { type: "string" },
      posted: { type: "boolean" },
      deleted: { type: "boolean" },
      steps: { type: "array", items: { type: "object" } },
      instruction: { type: "string" },
      data: ref("Item"),
      verification: ref("WriteCheck"),
    },
    additionalProperties: true,
  },
  WriteCheck: {
    type: "object",
    required: ["status", "objects"],
    description:
      "Записанные объекты, перечитанные коннектором по GUID после последнего шага. Отдельное чтение для проверки не нужно.",
    properties: {
      status: {
        type: "string",
        enum: ["matched", "different", "unread"],
        description:
          "matched — отправленные поля совпали; different — см. differences; unread — 1С не дала прочитать",
      },
      objects: {
        type: "array",
        items: {
          type: "object",
          properties: {
            entitySet: { type: "string" },
            ref: { type: "string" },
            status: { type: "string", enum: ["matched", "different", "missing", "unread"] },
            number: { type: "string" },
            date: { type: "string" },
            total: { type: "number" },
            posted: { type: "boolean" },
            deletionMark: { type: "boolean" },
            differences: {
              type: "array",
              items: {
                type: "object",
                properties: { field: { type: "string" }, expected: {}, actual: {} },
              },
            },
            document: { type: "object", description: "Только в живом ответе confirm" },
            postings: { type: "object", description: "Проводки проведённого документа (живой ответ)" },
            movements: { type: "object", description: "Движения проведённого документа (живой ответ)" },
            error: { type: "string" },
          },
          additionalProperties: true,
        },
      },
    },
  },
  OperationListRequest: {
    type: "object",
    required: ["items"],
    properties: {
      items: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: {
          type: "object",
          required: ["path"],
          properties: {
            key: { type: "string", description: "Имя элемента для ссылок «@ключ»; по умолчанию — номер" },
            method: { type: "string", enum: ["POST", "PUT", "PATCH", "DELETE"], default: "POST" },
            path: { type: "string", example: "/v1/documents/invoices" },
            body: { type: "object" },
            ifMatch: { type: "string" },
            dependsOn: {
              type: "array",
              maxItems: 100,
              items: { type: "string" },
              description:
                "operationId оснований, подготовленных раньше: пока они не записаны, этот элемент не подтверждается",
            },
          },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  },
  OperationList: {
    type: "object",
    required: ["status", "total", "items"],
    properties: {
      status: {
        type: "string",
        enum: ["preview", "applied", "partial", "in_progress", "outcome_unknown", "failed"],
      },
      total: { type: "integer" },
      ready: { type: "integer" },
      applied: { type: "integer" },
      failed: { type: "integer" },
      skipped: { type: "integer" },
      unknown: { type: "integer" },
      pending: { type: "integer" },
      operations: { type: "array", items: { type: "string" } },
      created: { type: "array", items: { type: "string" }, description: "GUID записанных объектов" },
      items: { type: "array", items: { type: "object", additionalProperties: true } },
      instruction: { type: "string" },
    },
    additionalProperties: true,
  },
  NeedsInput: {
    type: "object",
    required: ["status", "choices", "questions"],
    description:
      "Сценарию не хватает данных (DECISIONS2 #5): операции нет, подтверждать нечего. Уточните тело по choices/questions и повторите POST.",
    properties: {
      status: { type: "string", enum: ["needs_input"] },
      resource: { type: "string" },
      path: { type: "string" },
      choices: {
        type: "array",
        items: {
          type: "object",
          properties: {
            field: { type: "string" },
            reason: { type: "string" },
            options: { type: "array", items: { type: "object" } },
            howTo: { type: "string" },
          },
        },
      },
      questions: { type: "array", items: { type: "object" } },
      possibleDuplicates: { type: "array", items: { type: "object" } },
      summary: { type: "object" },
      notes: { type: "array", items: { type: "string" } },
      hint: { type: "string" },
    },
    additionalProperties: true,
  },
  AlreadyApplied: {
    type: "object",
    required: ["status"],
    properties: {
      status: { type: "string", enum: ["already_applied"] },
      outcome: { type: "string" },
      id: { type: "string" },
      alreadyMarked: { type: "boolean" },
      notes: { type: "array", items: { type: "string" } },
    },
    additionalProperties: true,
  },
  Resolved: {
    type: "object",
    required: ["resource", "path", "match"],
    properties: {
      resource: { type: "string" },
      path: { type: "string" },
      onecName: { type: "string" },
      match: { type: "string", enum: ["name", "path", "onec", "alias", "title", "fuzzy"] },
      score: { type: "number" },
      wave: { type: "integer" },
    },
  },
};

const ENTITY = new Set([
  "catalog",
  "document",
  "information-register",
  "accumulation-register",
  "chart-of-accounts",
]);

/** Документ OpenAPI 3.1 по реестру. Детерминирован: один и тот же реестр — один и тот же JSON. */
export function buildOpenApi(): Json {
  const params = new ParamRegistry();
  const paths: Record<string, Json> = {
    "/v1": {
      get: {
        operationId: "api_index",
        tags: ["meta"],
        summary: "Индекс групп",
        responses: { "200": json(ref("ApiIndex")), "401": resp("Unauthorized") },
      },
    },
    "/v1/openapi.json": {
      get: {
        operationId: "openapi",
        tags: ["meta"],
        summary: "Этот документ OpenAPI 3.1",
        responses: { "200": json({ type: "object" }) },
      },
    },
    "/v1/prepare": {
      post: {
        operationId: "prepare",
        tags: ["meta"],
        summary: "Подготовить данные без записи",
        parameters: HEADERS,
        requestBody: { required: true, content: { "application/json": { schema: ref("PrepareRequest") } } },
        description:
          "Передайте известные реквизиты и строки. Коннектор читает схему выбранной базы, варианты заполнения и подходящие документы. При ошибке исправьте только указанные поля и повторите подготовку.",
        responses: {
          "200": {
            description:
              "Данные для предпросмотра или уточнения. Сервер поддерживает Accept text/toon с возвратом к JSON при потере точности.",
            headers: {
              "X-OneC-Json-Sha256": {
                description: "Для TOON контрольная сумма исходного JSON в UTF-8.",
                schema: { type: "string", pattern: "^[a-f0-9]{64}$" },
              },
            },
            content: {
              "application/json": { schema: ref("PrepareResponse") },
              "text/toon": { schema: { type: "string" } },
            },
          },
          ...ERRORS,
        },
      },
    },
    "/v1/resolve": {
      get: {
        operationId: "resolve",
        tags: ["meta"],
        summary: "Имя 1С, русское название или алиас → канонический ресурс",
        parameters: [{ name: "name", in: "query", required: true, schema: { type: "string" } }],
        responses: { "200": json(ref("Resolved")), "404": resp("NotFound"), "422": resp("Unprocessable") },
      },
    },
    "/v1/schema/{resource}": {
      get: {
        operationId: "schema",
        tags: ["meta"],
        summary: "Поля, фильтры, сортировки, действия ресурса (поля — для этой базы)",
        parameters: [
          { $ref: "#/components/parameters/XOneCConnection" },
          pathParam("resource", "Ресурс, путь или имя 1С"),
        ],
        responses: { "200": json(ref("ResourceSchema")), "404": resp("NotFound") },
      },
    },
    "/v1/registers": {
      get: {
        operationId: "group_registers",
        tags: ["meta"],
        summary: "Группы регистров",
        responses: { "200": json({ type: "object" }) },
      },
    },
  };
  for (const g of GROUPS) {
    if (g.name === "operations") continue;
    paths[`/v1/${g.name}`] = {
      get: {
        operationId: opId("group", g.name),
        tags: ["meta"],
        summary: `${g.title}: ресурсы (published/planned)`,
        ...(g.name === "documents"
          ? {
              description:
                "Без отборов — перечень ресурсов. С отборами — поиск сразу по всем видам документов (documents, e-docs, payroll).",
              parameters: [...HEADERS, ...searchParams(params)],
              responses: {
                "200": json({ anyOf: [ref("GroupIndex"), ref("DocumentSearch")] }),
                "404": resp("NotFound"),
                "422": resp("Unprocessable"),
              },
            }
          : {
              parameters: [{ $ref: "#/components/parameters/XOneCConnection" }],
              responses: { "200": json(ref("GroupIndex")), "404": resp("NotFound") },
            }),
      },
    };
    Object.assign(paths, subresourcePaths(g.name), actionPaths(g.name));
  }
  for (const r of RESOURCES) {
    if (r.wave !== 1) continue;
    if (r.kind === "report" || r.kind === "system") Object.assign(paths, reportPath(params, r));
    else if (r.kind === "accounting-entries") Object.assign(paths, entriesPath(params, r));
    else if (ENTITY.has(r.kind)) Object.assign(paths, entityPaths(params, r));
    else if (r.kind === "workflow") Object.assign(paths, workflowPath(r));
  }
  Object.assign(paths, bankLookupPath());
  Object.assign(paths, operationPaths());
  return {
    openapi: "3.1.0",
    info: {
      title: "1c-odata-mcp-kz REST /v1",
      version: OPENAPI_VERSION,
      description:
        "Нормализованный REST над 1С:Бухгалтерией для Казахстана (OData). Только внутренняя сеть, та же аутентификация, что /mcp. " +
        "Пустой список — 200 и []; неизвестный фильтр — 422; ошибки — application/problem+json. " +
        "Запись — только предпросмотр (202, operationId); записывает POST /v1/operations/{id}/confirm с токеном бэкенда. " +
        "DELETE — только пометка на удаление. Правка проведённого — 409 document_posted или postedPolicy=repost. " +
        "Суммы зарплаты и налогов считает только 1С; дебиторка: долг 1210 и авансы 3510 раздельно, без автозачёта.",
    },
    servers: [{ url: "/" }],
    security: [{ bearer: [] }],
    tags: [
      { name: "meta", description: "Индекс, группы, схема, resolve" },
      ...GROUPS.map((g) => ({ name: g.name, description: g.title })),
    ],
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "MCP_HTTP_TOKEN — тот же ключ, что у /mcp" },
      },
      parameters: {
        XOneCConnection: {
          name: "X-OneC-Connection",
          in: "header",
          required: false,
          description:
            "Подключение к базе: base64url от JSON {id, baseUrl, username, password, writable, label} (как у /mcp). Обязателен для данных.",
          schema: { type: "string" },
        },
        XOrganization: {
          name: "X-Organization",
          in: "header",
          required: false,
          description: "Организация по умолчанию: id, БИН/ИИН или наименование (DECISIONS #7)",
          schema: { type: "string" },
        },
        IdempotencyKey: {
          name: "Idempotency-Key",
          in: "header",
          required: false,
          description:
            "Повтор с тем же ключом и тем же запросом — тот же предпросмотр/результат (replayed:true); с другим запросом — 422 idempotency_key_reused. Без ключа тот же запрос в течение 10 минут возвращает прежний предпросмотр.",
          schema: { type: "string", maxLength: 200 },
        },
        IfMatch: {
          name: "If-Match",
          in: "header",
          required: false,
          description: 'ETag объекта из GET (W/"DataVersion"); не совпал — 412 version_mismatch',
          schema: { type: "string" },
        },
        IfMatchRequired: {
          name: "If-Match",
          in: "header",
          required: true,
          description: 'ETag объекта из GET (W/"DataVersion"): PUT без него — 428',
          schema: { type: "string" },
        },
        PostedPolicy: {
          name: "postedPolicy",
          in: "query",
          required: false,
          description:
            "Проведённый документ: reject (по умолчанию) — 409 document_posted; repost — одна операция из трёх шагов (unpost → изменение → post), при сбое проведения — incomplete с инструкцией",
          schema: { type: "string", enum: ["reject", "repost"], default: "reject" },
        },
        Fields: query("fields", "Только эти реквизиты шапки (имена 1С через запятую)"),
        Expand: query(
          "expand",
          "tables — все табличные части или их имена через запятую (до 100 строк на часть)",
        ),
        ...Object.fromEntries(Object.entries(params.components).sort(([a], [b]) => a.localeCompare(b))),
      },
      responses: RESPONSES,
      schemas: SCHEMAS,
    },
  };
}
