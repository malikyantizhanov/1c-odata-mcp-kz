import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { decode, encode } from "@toon-format/toon";
import type { ConnectionConfig } from "../config/env.js";
import { MAX_ATTACHMENT_BYTES, maxUploadBytesFrom, uploadBodyLimit } from "../core/attachments.js";
import type { OperationStore } from "../core/operation-store.js";
import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { parseConnectionHeader, type ConnectionPool } from "../http/pool.js";
import { logger } from "../logger.js";
import { serverVersion } from "../version.js";
import { dispatch, problemResponse, type RestResponse } from "./router.js";
import { connectionToolCaller, sharedToolCaller, sharedToolSchemas, toolWriteCaller } from "./tool-caller.js";

/**
 * REST `/v1` в общем HTTP-режиме (src/http.ts): тот же процесс, пул подключений и Bearer-ключ, что у /mcp
 * (проверяется до вызова). Включается ODATA_REST_ENABLED=true; нового публичного доступа нет.
 *
 * Заголовки: X-OneC-Connection — база (как у /mcp; без него доступны только индекс, схема, resolve, OpenAPI),
 * X-Organization (или X-OneC-Organization) — организация по умолчанию (DECISIONS #7), X-Confirm-Token — токен
 * бэкенда для подтверждения записи (ODATA_REST_CONFIRM_TOKEN, DECISIONS #3), If-Match и Idempotency-Key — запись
 * (этап 4). Ни заголовки, ни тело в лог не пишутся. Запись — только предпросмотр + confirm бэкендом; права записи —
 * как у MCP-инструментов (READ_ONLY, writable базы, белый список ODATA_HTTP_WRITE_TOOLS).
 */

export interface RestOptions {
  enabled: boolean;
  /** ODATA_REST_CONFIRM_TOKEN: без него confirm через REST — 403 (переходный режим). */
  confirmToken?: string | undefined;
  /** ODATA_REST_MAX_UPLOAD_BYTES: потолок файла вложения (по умолчанию и не больше 10 МБ — DECISIONS2 #3). */
  maxUploadBytes?: number | undefined;
  /** ODATA_REST_SETTLE_DELAYS_MS: паузы сверки по GUID, если 1С не ответила на запись (через запятую). */
  settleDelaysMs?: readonly number[] | undefined;
}

/** 1С нередко дописывает документ уже после обрыва ответа: две короткие паузы снимают большинство таких случаев. */
const SETTLE_DELAYS_MS: readonly number[] = [2_000, 5_000];

/** Сравнение секретов в постоянное время (длина сравнивается отдельно — её утечка безопасна). */
export function secretEquals(given: string | undefined, expected: string): boolean {
  const got = Buffer.from(given ?? "");
  const want = Buffer.from(expected);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * ODATA_REST_ENABLED / ODATA_REST_CONFIRM_TOKEN / ODATA_REST_MAX_UPLOAD_BYTES из окружения; токен подтверждения — не
 * короче 24 и не равен ключу /mcp; потолок файла — 1…10 000 000 байт (иначе ошибка старта).
 */
export function restOptionsFrom(env: Record<string, string | undefined>, mcpToken: string): RestOptions {
  const enabled = /^(1|true|yes|on)$/i.test(env.ODATA_REST_ENABLED?.trim() ?? "");
  const confirmToken = env.ODATA_REST_CONFIRM_TOKEN?.trim() || undefined;
  if (confirmToken && confirmToken.length < 24)
    throw new Error("ODATA_REST_CONFIRM_TOKEN короче 24 символов");
  if (confirmToken && confirmToken === mcpToken)
    throw new Error(
      "ODATA_REST_CONFIRM_TOKEN совпадает с MCP_HTTP_TOKEN: токен подтверждения должен быть отдельным",
    );
  return {
    enabled,
    ...(confirmToken ? { confirmToken } : {}),
    ...(env.ODATA_REST_MAX_UPLOAD_BYTES?.trim() ? { maxUploadBytes: maxUploadBytesFrom(env, true) } : {}),
    ...(env.ODATA_REST_SETTLE_DELAYS_MS !== undefined
      ? {
          settleDelaysMs: env.ODATA_REST_SETTLE_DELAYS_MS.split(",")
            .map((v) => Number(v.trim()))
            .filter((v) => Number.isInteger(v) && v > 0 && v <= 30_000),
        }
      : {}),
  };
}

function queryObject(params: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of new Set(params.keys())) {
    const all = params.getAll(key);
    out[key] = all.length > 1 ? all : all[0];
  }
  return out;
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

const TOON = "text/toon";
const JSON_TYPE = "application/json";

function prefersToon(accept: string | undefined): boolean {
  let toon = -1;
  let json = -1;
  let jsonSpecificity = -1;
  for (const range of (accept ?? "").split(",")) {
    const [type, ...params] = range
      .toLowerCase()
      .split(";")
      .map((part) => part.trim());
    const specificity = type === JSON_TYPE ? 2 : type === "application/*" ? 1 : type === "*/*" ? 0 : -1;
    if (type !== TOON && specificity < 0) continue;
    const weights = params.filter((param) => /^q\s*=/.test(param));
    if (
      weights.length > 1 ||
      params.some((param) => !/^(?:q\s*=|charset\s*=\s*(?:utf-8|"utf-8")$)/.test(param))
    )
      return false;
    const weight = weights[0]?.replace(/^q\s*=\s*/, "") ?? "1";
    if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(weight)) return false;
    const quality = Number(weight);
    if (type === TOON) toon = toon < 0 ? quality : Math.min(toon, quality);
    else if (specificity > jsonSpecificity) {
      jsonSpecificity = specificity;
      json = quality;
    } else if (specificity === jsonSpecificity) json = Math.min(json, quality);
  }
  return toon > 0 && toon >= json;
}

function losslessToon(json: string): string | undefined {
  try {
    // Compare with what the JSON client receives, including its normal serialization rules.
    const value: unknown = JSON.parse(json);
    const toon = encode(value);
    return isDeepStrictEqual(value, decode(Buffer.from(toon).toString("utf8"), { strict: true }))
      ? toon
      : undefined;
  } catch {
    return undefined;
  }
}

function send(
  res: ServerResponse,
  out: RestResponse,
  head: boolean,
  negotiate?: { accept: string | undefined; prepare?: boolean },
): void {
  if (res.headersSent) return;
  if (out.binary) {
    const name = out.binary.fileName ?? "file";
    res.writeHead(out.status, {
      ...out.headers,
      "Content-Type": out.binary.contentType,
      "Content-Length": String(out.binary.data.length),
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
    res.end(head ? undefined : out.binary.data);
    return;
  }
  let body = out.body === undefined ? "" : JSON.stringify(out.body);
  const headers = { ...out.headers };
  const contentType = Object.keys(headers).find((key) => key.toLowerCase() === "content-type");
  if (
    negotiate &&
    out.status >= 200 &&
    out.status < 300 &&
    body &&
    contentType &&
    headers[contentType]?.split(";")[0]?.trim().toLowerCase() === JSON_TYPE
  ) {
    const varyKey = Object.keys(headers).find((key) => key.toLowerCase() === "vary") ?? "Vary";
    const vary = headers[varyKey];
    if (!vary?.split(",").some((value) => ["accept", "*"].includes(value.trim().toLowerCase())))
      headers[varyKey] = vary ? `${vary}, Accept` : "Accept";
    if (prefersToon(negotiate.accept)) {
      const toon = losslessToon(body);
      if (toon !== undefined) {
        // A second codec reads the prepared command in Python. Compare the reconstructed
        // JSON bytes there before accepting numbers, ids and values for the next preview.
        if (negotiate.prepare)
          headers["X-OneC-Json-Sha256"] = createHash("sha256").update(body).digest("hex");
        body = toon;
        headers[contentType] = `${TOON}; charset=utf-8`;
      }
    }
  }
  res.writeHead(out.status, { ...headers, "Content-Length": String(Buffer.byteLength(body)) });
  res.end(head ? undefined : body);
}

/** Потолок тела запроса записи (JSON документа с табличными частями). */
export const MAX_BODY_BYTES = 1024 * 1024;

/** POST …/{id}/attachments — единственный маршрут с большим телом (файл в base64, PLAN2 PR 9). */
export const isAttachmentUpload = (method: string, path: string) =>
  method === "POST" && /^\/v1\/.+\/attachments\/?$/.test(path);

/**
 * Тело POST/PUT/PATCH/DELETE: JSON (пусто — undefined). Больше limit (MAX_BODY_BYTES; у вложения — файл в base64) —
 * 413, не JSON — 400. Тело в лог не пишется. У GET/HEAD тело не читается.
 */
function readBody(req: IncomingMessage, method: string, limit = MAX_BODY_BYTES): Promise<unknown> {
  if (method === "GET" || method === "HEAD") {
    req.resume();
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        reject(
          new ProblemError({
            code: "payload_too_large",
            what:
              limit === MAX_BODY_BYTES
                ? `Тело запроса больше ${MAX_BODY_BYTES / 1024 / 1024} МБ.`
                : `Тело запроса больше ${limit} байт: файл вложения больше потолка.`,
            status: 413,
          }),
        );
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (e) => {
      if (!failed) reject(e);
      failed = true;
    });
    req.on("end", () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve(undefined);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(
          new ProblemError({
            code: "malformed_request",
            what: "Тело запроса — не JSON.",
            hint: "Content-Type: application/json, тело — объект с полями.",
            status: 400,
          }),
        );
      }
    });
  });
}

/** Аргументы инструмента крупнее тела обычного запроса: план с табличными частями целиком. */
const MAX_TOOL_BODY_BYTES = 4 * MAX_BODY_BYTES;

/** POST /v1/tools/{имя} — служебный вход backend вместо протокола MCP: агенту (шлюз, OpenAPI) он не показывается. */
export const toolCallName = (method: string, path: string): string | undefined =>
  method === "POST" ? /^\/v1\/tools\/([A-Za-z0-9_.-]+)\/?$/.exec(path)?.[1] : undefined;

/**
 * Инструмент отвечает тем же, что по MCP: содержимое, structuredContent, isError. Отказ инструмента — тоже 200: статус
 * HTTP говорит только о доставке. Пишущий инструмент — как подтверждение REST: только с токеном подтверждения backend.
 */
async function callTool(
  conn: Connection | undefined,
  name: string,
  body: unknown,
  writeTools: ReadonlySet<string>,
  confirm: { configured: boolean; authorized: boolean },
): Promise<RestResponse> {
  if (!conn)
    throw new ProblemError({
      code: "malformed_request",
      what: "Нужен заголовок X-OneC-Connection с подключением к базе 1С.",
      status: 400,
    });
  if (body !== undefined && (typeof body !== "object" || body === null || Array.isArray(body)))
    throw new ProblemError({
      code: "malformed_request",
      what: "Тело запроса — объект с аргументами инструмента.",
      status: 400,
    });
  if (name.startsWith("write.") && confirm.configured && !confirm.authorized)
    throw new ProblemError({
      code: "forbidden_scope",
      what: "Пишущий инструмент вызывает только backend с токеном подтверждения (X-Confirm-Token).",
      status: 403,
    });
  return {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "X-Connector-Version": serverVersion() },
    body: await sharedToolCaller(conn, writeTools)(name, (body ?? {}) as Record<string, unknown>),
  };
}

/** Обработать запрос /v1/* (ключ /mcp уже проверен вызывающим). */
export async function handleRest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    pool: ConnectionPool;
    rest: RestOptions;
    writeTools?: ReadonlySet<string> | undefined;
    /** Журнал операций записи (по умолчанию — общий для процесса, его же видит шлюз onec.request). */
    operations?: OperationStore | undefined;
  },
): Promise<void> {
  const started = Date.now();
  const traceId = randomUUID();
  const url = new URL(req.url ?? "/", "http://rest.invalid");
  const method = (req.method ?? "GET").toUpperCase();
  const tool = toolCallName(method, url.pathname);
  // Тело читается до места в пуле: медленный клиент не держит подключение к 1С.
  const maxUploadBytes = opts.rest.maxUploadBytes ?? MAX_ATTACHMENT_BYTES;
  const body = readBody(
    req,
    method,
    isAttachmentUpload(method, url.pathname)
      ? uploadBodyLimit(maxUploadBytes)
      : tool
        ? MAX_TOOL_BODY_BYTES
        : MAX_BODY_BYTES,
  );
  body.catch(() => undefined); // ошибку тела отдаёт await ниже; ранний отказ (заголовок) не должен ронять процесс
  let cfg: ConnectionConfig | undefined;
  let release: (() => void) | undefined;
  let status = 500;
  res.on("close", () => {
    release?.();
    logger.info(
      { method, path: url.pathname, status, ms: Date.now() - started, base: cfg?.name, traceId },
      "rest request",
    );
  });
  try {
    const raw = header(req, "x-onec-connection");
    if (raw) {
      try {
        cfg = parseConnectionHeader(raw);
      } catch (e) {
        throw new ProblemError({ code: "malformed_request", what: (e as Error).message, status: 400 });
      }
    }
    const payload = await body;
    const lease = cfg ? await opts.pool.acquire(cfg) : undefined;
    // клиент ушёл, пока запрос ждал место в пуле, — место освобождаем сразу (release идемпотентен)
    if (res.destroyed) return lease?.release();
    release = lease?.release;
    const confirmToken = opts.rest.confirmToken;
    const confirm = {
      configured: !!confirmToken,
      authorized: !!confirmToken && secretEquals(header(req, "x-confirm-token"), confirmToken),
    };
    if (tool) {
      const out = await callTool(lease?.conn, tool, payload, opts.writeTools ?? new Set(), confirm);
      status = out.status;
      return send(res, out, false);
    }
    const out = await dispatch(
      {
        conn: lease?.conn,
        organizationHeader: header(req, "x-organization") ?? header(req, "x-onec-organization"),
        callTool: lease ? connectionToolCaller(lease.conn) : undefined,
        callWriteTool: lease ? toolWriteCaller(lease.conn) : undefined,
        tools: lease ? sharedToolSchemas(lease.conn, opts.writeTools ?? new Set()) : undefined,
        channel: "http",
        confirm,
        writeTools: opts.writeTools,
        ...(opts.operations ? { operations: opts.operations } : {}),
        maxUploadBytes,
        settleDelaysMs: opts.rest.settleDelaysMs ?? SETTLE_DELAYS_MS,
        traceId,
      },
      {
        method,
        path: url.pathname,
        query: queryObject(url.searchParams),
        ...(payload !== undefined ? { body: payload } : {}),
        headers: { ifMatch: header(req, "if-match"), idempotencyKey: header(req, "idempotency-key") },
      },
    );
    status = out.status;
    // Operation journals and the explicitly named OpenAPI JSON file keep their formats.
    const resource =
      out.status < 300 && method === "GET"
        ? decodeURIComponent(url.pathname.split("/").filter(Boolean)[1] ?? "")
        : "";
    // POST /v1/prepare — тоже только подготовка (метод чтения тел не пишет): его 2xx JSON-ответ
    // negotiates text/toon по Accept, как у GET. Путь — ровно /v1/prepare (trailing slash режет segmentsOf
    // роутера, query он отвергает 422 — ошибка всегда остаётся problem+json). Остальные POST (запись,
    // confirm, действия, вложения), бинарные ответы и ошибки — всегда в старом формате.
    const prepareParts = url.pathname.split("/").filter(Boolean);
    let isPrepare = method === "POST" && prepareParts.length === 2 && prepareParts[0] === "v1";
    if (isPrepare) {
      try {
        isPrepare = decodeURIComponent(prepareParts[1]!) === "prepare";
      } catch {
        isPrepare = false;
      }
    }
    send(
      res,
      out,
      method === "HEAD",
      (method === "GET" && resource !== "operations" && resource !== "openapi.json") ||
        (method === "POST" && isPrepare)
        ? { accept: header(req, "accept"), prepare: isPrepare }
        : undefined,
    );
  } catch (e) {
    const out = problemResponse(e, traceId);
    status = out.status;
    send(res, out, method === "HEAD");
  }
}
