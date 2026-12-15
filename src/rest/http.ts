import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConnectionConfig } from "../config/env.js";
import { ProblemError } from "../errors.js";
import { parseConnectionHeader, type ConnectionPool } from "../http/pool.js";
import { logger } from "../logger.js";
import { dispatch, problemResponse, type RestResponse } from "./router.js";
import { connectionToolCaller } from "./tool-caller.js";

/**
 * REST `/v1` в общем HTTP-режиме (src/http.ts): тот же процесс, пул подключений и Bearer-ключ, что у /mcp
 * (проверяется до вызова). Включается ODATA_REST_ENABLED=true; нового публичного доступа нет.
 *
 * Заголовки: X-OneC-Connection — база (как у /mcp; без него доступны только индекс, схема, resolve, OpenAPI),
 * X-Organization (или X-OneC-Organization) — организация по умолчанию (DECISIONS #7), X-Confirm-Token — токен
 * бэкенда для подтверждения записи (ODATA_REST_CONFIRM_TOKEN, DECISIONS #3). Ни один заголовок в лог не пишется.
 */

export interface RestOptions {
  enabled: boolean;
  /** ODATA_REST_CONFIRM_TOKEN: без него confirm через REST — 403 (переходный режим). */
  confirmToken?: string | undefined;
}

/** Сравнение секретов в постоянное время (длина сравнивается отдельно — её утечка безопасна). */
export function secretEquals(given: string | undefined, expected: string): boolean {
  const got = Buffer.from(given ?? "");
  const want = Buffer.from(expected);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** ODATA_REST_ENABLED / ODATA_REST_CONFIRM_TOKEN из окружения; токен подтверждения — не короче 24 и не равен ключу /mcp. */
export function restOptionsFrom(env: Record<string, string | undefined>, mcpToken: string): RestOptions {
  const enabled = /^(1|true|yes|on)$/i.test(env.ODATA_REST_ENABLED?.trim() ?? "");
  const confirmToken = env.ODATA_REST_CONFIRM_TOKEN?.trim() || undefined;
  if (confirmToken && confirmToken.length < 24)
    throw new Error("ODATA_REST_CONFIRM_TOKEN короче 24 символов");
  if (confirmToken && confirmToken === mcpToken)
    throw new Error(
      "ODATA_REST_CONFIRM_TOKEN совпадает с MCP_HTTP_TOKEN: токен подтверждения должен быть отдельным",
    );
  return { enabled, ...(confirmToken ? { confirmToken } : {}) };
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

function send(res: ServerResponse, out: RestResponse, head: boolean): void {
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
  const body = out.body === undefined ? "" : JSON.stringify(out.body);
  res.writeHead(out.status, { ...out.headers, "Content-Length": String(Buffer.byteLength(body)) });
  res.end(head ? undefined : body);
}

/** Обработать запрос /v1/* (ключ /mcp уже проверен вызывающим). */
export async function handleRest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { pool: ConnectionPool; rest: RestOptions },
): Promise<void> {
  const started = Date.now();
  const traceId = randomUUID();
  const url = new URL(req.url ?? "/", "http://rest.invalid");
  const method = (req.method ?? "GET").toUpperCase();
  // Тело в этапе 3 не читается (запись — этап 4): освобождаем поток.
  req.resume();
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
    const lease = cfg ? await opts.pool.acquire(cfg) : undefined;
    // клиент ушёл, пока запрос ждал место в пуле, — место освобождаем сразу (release идемпотентен)
    if (res.destroyed) return lease?.release();
    release = lease?.release;
    const confirmToken = opts.rest.confirmToken;
    const out = await dispatch(
      {
        conn: lease?.conn,
        organizationHeader: header(req, "x-organization") ?? header(req, "x-onec-organization"),
        callTool: lease ? connectionToolCaller(lease.conn) : undefined,
        channel: "http",
        confirm: {
          configured: !!confirmToken,
          authorized: !!confirmToken && secretEquals(header(req, "x-confirm-token"), confirmToken),
        },
        traceId,
      },
      { method, path: url.pathname, query: queryObject(url.searchParams) },
    );
    status = out.status;
    send(res, out, method === "HEAD");
  } catch (e) {
    const out = problemResponse(e, traceId);
    status = out.status;
    send(res, out, method === "HEAD");
  }
}
