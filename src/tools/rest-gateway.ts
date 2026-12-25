import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { maxUploadBytesFrom } from "../core/attachments.js";
import { apiIndex, describeResource, groupIndex } from "../core/describe.js";
import { withTaxReport } from "../core/reports.js";
import { GROUPS } from "../core/registry/index.js";
import { dispatch, problemResponse, type RestResponse } from "../rest/router.js";
import { databaseField, READ_HINTS } from "./_shared.js";
import { noteCallError } from "./call-log.js";
import { callRegisteredTool } from "./gateway.js";

/**
 * MCP-шлюз к REST /v1 (DECISIONS #2): агент зовёт тот же маршрутизатор, что HTTP-режим, тремя инструментами —
 * onec.request(method, path, query, body) , onec.schema(path) и onec.prepare(target, draft). Подключение — параметр database (как у остальных
 * инструментов), организация по умолчанию — organization (как заголовок X-Organization).
 *
 * Подтвердить запись через шлюз нельзя никогда (DECISIONS #3): POST /v1/operations/{id}/confirm отсюда — 403.
 * Мутирующие методы дают только предпросмотр (202, operationId) — в 1С шлюз ничего не пишет; подтверждает бэкенд
 * по нажатию пользователя. Белый список записи командного режима (ODATA_HTTP_WRITE_TOOLS) действует и здесь.
 */

import { prepareRequest } from "../core/prepare/rest.js";
import { listGuide, OBJECT_PATHS } from "../core/registry/guide.js";
export const ONEC_PREPARE = "onec.prepare";
export const ONEC_REQUEST = "onec.request";
export const ONEC_SCHEMA = "onec.schema";

type Register = (
  name: string,
  config: Record<string, unknown>,
  cb: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>,
) => unknown;

function connOf(ctx: ServerContext, database: unknown): Connection | undefined {
  try {
    return ctx.db(typeof database === "string" && database ? database : undefined);
  } catch {
    return undefined;
  }
}

/** Ответ REST → результат инструмента: статус и тело (JSON как есть), PDF/файл — ресурсом MCP. */
function toToolResult(out: RestResponse): CallToolResult {
  if (out.binary) {
    const meta = {
      status: out.status,
      contentType: out.binary.contentType,
      fileName: out.binary.fileName,
      size: out.binary.data.length,
    };
    return {
      content: [
        {
          type: "text",
          text: `HTTP ${out.status} ${out.binary.contentType} ${out.binary.fileName ?? ""}`.trim(),
        },
        {
          type: "resource",
          resource: {
            uri: `onec-rest:///${encodeURIComponent(out.binary.fileName ?? "file")}`,
            mimeType: out.binary.contentType,
            blob: out.binary.data.toString("base64"),
          },
        },
      ],
      structuredContent: meta,
    };
  }
  // Текст — «HTTP <статус>» и тело JSON как есть (это уже нормализованный ответ API, без пересказа).
  const text = `HTTP ${out.status}\n${JSON.stringify(out.body)}`;
  if (out.status < 400)
    return { content: [{ type: "text", text }], structuredContent: { status: out.status, body: out.body } };
  const p = out.body as Record<string, unknown>;
  noteCallError({ code: String(p.code ?? "rest_error"), kind: "rest", message: String(p.detail ?? "") });
  return {
    isError: true,
    content: [{ type: "text", text }],
    structuredContent: {
      status: out.status,
      body: out.body,
      error: {
        code: p.code,
        what: p.userMessage ?? p.detail,
        status: out.status,
        ...(Array.isArray(p.allowedValues) ? { allowedValues: p.allowedValues } : {}),
        ...(p.useTool ? { useTool: p.useTool } : {}),
        ...(p.field ? { param: p.field } : {}),
        kind: "input",
        retryable: p.retryable === true,
      },
    },
  };
}

const queryValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]);

export function registerRestGatewayTools(server: McpServer, ctx: ServerContext, register: Register): void {
  register(
    ONEC_PREPARE,
    {
      title: "Подготовить документ или элемент справочника",
      description:
        "Подбор значений из базы без записи. Укажите target (например invoice, sales, payroll, items) и draft. Уточните questions у бухгалтера. Если ready, передайте writeWith.rest в onec.request для предпросмотра.",
      inputSchema: { ...prepareRequest.shape, database: databaseField },
      outputSchema: z.object({ status: z.number() }).passthrough(),
      annotations: { ...READ_HINTS, title: "Подготовить документ" },
    },
    async ({ database, ...body }) =>
      toToolResult(
        await dispatch(
          { channel: "gateway", conn: connOf(ctx, database) },
          { method: "POST", path: "/v1/prepare", body },
        ),
      ),
  );
  register(
    ONEC_REQUEST,
    {
      title: "Запрос к REST API /v1",
      description:
        "Нормализованный REST над 1С (тот же, что HTTP /v1): один инструмент на все ресурсы. Пути — /v1 (группы), " +
        "/v1/{группа}/{ресурс} (список), /v1/{группа}/{ресурс}/{id} (объект), /v1/reports/{отчёт}, /v1/resolve?name=…, " +
        '/v1/schema/{ресурс}. Пример: {"method":"GET","path":"/v1/documents/sales","query":{"from":"2026-11-01",' +
        '"to":"2026-11-30","counterparty":"<id или БИН>"}}. Ответ — HTTP-статус и JSON: список — totals, page ' +
        "(complete, nextCursor), appliedFilters, warnings, data; ошибка — problem+json (code, detail, allowedValues). " +
        "Неизвестный фильтр — 422, пусто — 200 и []. Запись (POST коллекции, PATCH/PUT/DELETE объекта, " +
        "POST …/{id}/actions/post|unpost|restore, сценарии POST /v1/workflows/quick-invoice|quick-sale|reconciliation|" +
        "services-receipt|import-receipt|kitting-edvs и POST /v1/catalogs/items/actions/copy-import-item — тело как " +
        "аргументы их MCP-инструмента (поля — GET /v1/schema/{сценарий}); не хватает данных — 200 needs_input с " +
        "вариантами, объект уже есть — 200 already_applied; файл к объекту — POST …/{id}/attachments с телом " +
        '{"name":"Счёт.pdf","contentBase64":"…","description":"…"}: pdf, jpg, png, xls/xlsx, doc/docx, xml, zip, txt до ' +
        "10 МБ) — только предпросмотр: 202 и operationId с карточкой (шаги, " +
        "изменения). Покажите карточку пользователю: подтверждает бэкенд по его нажатию, этот инструмент " +
        "подтвердить запись не может (confirm — 403). Проведённый документ: 409 document_posted или ?postedPolicy=repost.",
      inputSchema: {
        method: z
          .string()
          .trim()
          .default("GET")
          .describe("HTTP-метод: GET; POST/PUT/PATCH/DELETE — только предпросмотр записи"),
        path: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe(
            `Путь: /v1/documents/sales, /v1/reports/debtors… /v1/documents с отбором — поиск по всем видам документов. ${OBJECT_PATHS}`,
          ),
        query: z.record(z.string(), queryValue).optional().describe(listGuide()),
        body: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Тело записи: общие поля (counterparty, date, comment…), реквизиты 1С, tables"),
        ifMatch: z
          .string()
          .trim()
          .max(200)
          .optional()
          .describe("Как заголовок If-Match: ETag из GET объекта"),
        idempotencyKey: z
          .string()
          .trim()
          .max(200)
          .optional()
          .describe("Как заголовок Idempotency-Key: повтор с тем же ключом вернёт тот же предпросмотр"),
        database: databaseField,
        organization: z
          .string()
          .trim()
          .optional()
          .describe("Организация по умолчанию (как заголовок X-Organization): название, БИН или id"),
      },
      outputSchema: z.object({ status: z.number() }).passthrough(),
      annotations: { ...READ_HINTS, title: "REST /v1" },
    },
    async (args, extra) => {
      const conn = connOf(ctx, args.database);
      const database = typeof args.database === "string" && args.database ? args.database : undefined;
      const query: Record<string, unknown> = Object.fromEntries(
        Object.entries((args.query as Record<string, unknown> | undefined) ?? {}).map(([k, v]) => [
          k,
          k === "code" && /(?:^|\/)bank-accounts\/lookup\/?(?:\?|$)/.test(String(args.path))
            ? v
            : Array.isArray(v)
              ? v.map(String)
              : typeof v === "string"
                ? v
                : String(v),
        ]),
      );
      // Агент часто пишет фильтры прямо в путь (…/sales?from=…): они не теряются — добавляются к query
      // (тот же параметр и там, и там с разными значениями — 422 conflicting_params от грамматики ядра).
      const [rawPath, inline] = String(args.path).split("?", 2) as [string, string | undefined];
      for (const [k, v] of new URLSearchParams(inline ?? "")) {
        const prev = query[k];
        query[k] = prev === undefined ? v : [...(Array.isArray(prev) ? prev : [prev]), v];
      }
      const path = `/v1/${rawPath.replace(/^\/+/, "").replace(/^v1(\/|$)/, "")}`.replace(/\/$/, "");
      const out = await dispatch(
        {
          conn,
          organizationHeader: typeof args.organization === "string" ? args.organization : undefined,
          callTool: conn
            ? withTaxReport(conn, (name, toolArgs) =>
                callRegisteredTool(server, name, { ...toolArgs, ...(database ? { database } : {}) }, extra),
              )
            : undefined,
          // Сценарии (PLAN2 PR 3): через шлюз — только предпросмотр (confirm шлюзу запрещён маршрутизатором).
          // Отдельный пишущий вызывающий (только REST_TOOL_WRITES); импорт ленивый — tool-caller сам создаёт MCP-сервер.
          callWriteTool: conn
            ? async (name, toolArgs) =>
                (await import("../rest/tool-caller.js")).toolWriteCaller(conn)(name, toolArgs)
            : undefined,
          channel: "gateway",
          ...(ctx.shared ? { writeTools: new Set(ctx.shared.writeTools) } : {}),
          maxUploadBytes: maxUploadBytesFrom(process.env),
        },
        {
          method: String(args.method ?? "GET"),
          path,
          query,
          body: args.body,
          headers: {
            ifMatch: typeof args.ifMatch === "string" && args.ifMatch ? args.ifMatch : undefined,
            idempotencyKey:
              typeof args.idempotencyKey === "string" && args.idempotencyKey
                ? args.idempotencyKey
                : undefined,
          },
        },
      );
      return toToolResult(out);
    },
  );

  register(
    ONEC_SCHEMA,
    {
      title: "Самоописание REST API /v1",
      description:
        "Что есть в REST /v1: без path — индекс групп; группа (documents, catalogs, reports…) — её ресурсы с " +
        "published/planned для этой базы; ресурс (sales, /v1/documents/sales, «Реализация», Document_…) — поля, " +
        "фильтры, сортировки, действия, печатные формы. Затем — onec.request.",
      inputSchema: {
        path: z.string().trim().max(300).optional().describe("Группа, ресурс или путь; пусто — индекс"),
        database: databaseField,
      },
      outputSchema: z.object({ status: z.number() }).passthrough(),
      annotations: { ...READ_HINTS, openWorldHint: false, title: "REST /v1: схема" },
    },
    async (args) => {
      const conn = connOf(ctx, args.database);
      const raw = String(args.path ?? "")
        .trim()
        .replace(/^\/?v1\/?/, "")
        .replace(/^schema\//, "")
        .replace(/\/+$/, "");
      try {
        const body = !raw
          ? apiIndex()
          : GROUPS.some((g) => g.name === raw)
            ? await groupIndex(raw, conn)
            : await describeResource(
                /^(?:catalogs\/)?bank-accounts\/lookup$/.test(raw) ? "bank-accounts" : raw.split("/").pop()!,
                conn,
              );
        return toToolResult({ status: 200, headers: {}, body });
      } catch (e) {
        return toToolResult(problemResponse(e, ""));
      }
    },
  );
}
