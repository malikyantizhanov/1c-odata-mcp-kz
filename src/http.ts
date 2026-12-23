#!/usr/bin/env node
import {
  createServer as createNodeServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { pathToFileURL } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { parseBehavior } from "./config/env.js";
import { ServerContext } from "./context.js";
import { createServer } from "./mcp/server.js";
import { ConnectionPool, parseConnectionHeader } from "./http/pool.js";
import { logger } from "./logger.js";
import { serverVersion } from "./version.js";
import { PROBLEM_TYPE_BASE } from "./core/problem-details.js";
import { handleRest, restOptionsFrom, type RestOptions } from "./rest/http.js";
import { openOperationStore, restOperationsConfigFrom, type OperationStore } from "./core/operation-store.js";
import { setDefaultOperationStore } from "./core/operations.js";
import { knownWrites, sharedToolFilter } from "./mcp/shared-tools.js";

export { sharedToolFilter };

/**
 * Общий HTTP-режим: один коннектор на много пользователей. Учётка базы приходит с каждым запросом в заголовке
 * X-OneC-Connection (её присылает бэкенд чата), доступ к самому коннектору — по общему ключу Authorization: Bearer.
 * Streamable HTTP без сессий: на каждый POST /mcp — свой McpServer поверх подключения из пула.
 *
 * Шлюз meta.list_tools / meta.call_tool опубликован и здесь: клиенты чата тоже запоминают список инструментов, а
 * шлюз работает только с инструментами этого же отфильтрованного реестра — неопубликованный пишущий инструмент через
 * него не вызвать (ответ объясняет, что его нет в ODATA_HTTP_WRITE_TOOLS). Печатные формы
 * read.document.print_* и вложения read.files.* разрешены: PDF и файлы отдаются ресурсом MCP, на диск коннектора
 * при printToDisk=false ничего не пишется. Пишущие инструменты — только из белого списка
 * ODATA_HTTP_WRITE_TOOLS (пусто — ни одного); write.operation.status — вместе с ними, для сверки после сбоя.
 *
 * REST /v1 (ODATA_REST_ENABLED=true, src/rest): тот же ключ, пул и X-OneC-Connection; запись — предпросмотр и
 * confirm только токеном бэкенда (ODATA_REST_CONFIRM_TOKEN), с тем же белым списком ODATA_HTTP_WRITE_TOOLS.
 */
/** ODATA_HTTP_WRITE_TOOLS: имена пишущих инструментов через запятую. */
export function writeToolsFrom(env: Record<string, string | undefined>): Set<string> {
  return new Set(
    (env.ODATA_HTTP_WRITE_TOOLS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => knownWrites.has(s)),
  );
}

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const got = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

export interface HttpServerOptions {
  token: string;
  pool: ConnectionPool;
  /** пишущие инструменты общего режима (по умолчанию — ни одного) */
  writeTools?: ReadonlySet<string>;
  /** REST /v1 (ODATA_REST_ENABLED): по умолчанию выключен — /v1 отдаёт 404, как любой неизвестный путь. */
  rest?: RestOptions;
  /** Журнал операций записи REST (по умолчанию — общий для процесса). */
  operations?: OperationStore;
  /** POST /mcp. false (ODATA_MCP_ENABLED=false) — вход закрыт, работает только REST /v1. */
  mcp?: boolean;
}

/** HTTP-сервер коннектора (без listen): /healthz, POST /mcp и — если включён — REST /v1. */
export function buildHttpServer(opts: HttpServerOptions): Server & { inflight: () => number } {
  const ver = serverVersion();
  const writes = new Set([...(opts.writeTools ?? [])].filter((name) => knownWrites.has(name)));
  let inflight = 0;
  const server = createNodeServer((req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/healthz") return json(res, 200, { ok: true, version: ver });
    const rest = opts.rest?.enabled && (path === "/v1" || path?.startsWith("/v1/"));
    const mcpOpen = path === "/mcp" && opts.mcp !== false;
    if (!mcpOpen && !rest) return json(res, 404, { error: "not found" });
    if (!tokenMatches(req.headers.authorization, opts.token))
      return rest
        ? json(
            res,
            401,
            {
              type: `${PROBLEM_TYPE_BASE}unauthorized`,
              status: 401,
              code: "unauthorized",
              title: "Нужна авторизация",
              detail: "Нужен заголовок Authorization: Bearer <MCP_HTTP_TOKEN> — тот же ключ, что у /mcp.",
              retryable: false,
            },
            { "Content-Type": "application/problem+json; charset=utf-8", "WWW-Authenticate": "Bearer" },
          )
        : json(res, 401, { error: "unauthorized" });
    if (rest) {
      inflight += 1;
      res.on("close", () => (inflight -= 1));
      void handleRest(req, res, {
        pool: opts.pool,
        rest: opts.rest!,
        writeTools: writes,
        operations: opts.operations,
      });
      return;
    }
    // без сессий: потока сервер → клиент (GET) и закрытия сессии (DELETE) нет
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" }, { Allow: "POST" });

    let cfg;
    try {
      cfg = parseConnectionHeader(req.headers["x-onec-connection"] as string | undefined);
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }

    inflight += 1;
    let release: (() => void) | undefined;
    let cleanup: (() => void) | undefined;
    let closed = false;
    // клиент может уйти, пока запрос ждёт место в пуле, — место и счётчик освобождаются в любом случае
    res.on("close", () => {
      closed = true;
      release?.();
      cleanup?.();
      inflight -= 1;
      logger.info({ path, status: res.statusCode, ms: Date.now() - started, base: cfg.name }, "mcp request");
    });
    void (async () => {
      const lease = await opts.pool.acquire(cfg);
      release = lease.release;
      if (closed) return release();
      await lease.conn.client.checkJournalOnStartup();
      if (closed) return;
      const mcp = createServer(ServerContext.forConnection(lease.conn, { writeTools: [...writes].sort() }), {
        toolFilter: (name) => sharedToolFilter(name, writes),
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      cleanup = () => {
        void transport.close();
        void mcp.close();
      };
      try {
        await mcp.connect(transport);
        await transport.handleRequest(req, res);
      } catch (e) {
        logger.error({ err: (e as Error).message, base: cfg.name }, "mcp request failed");
        json(res, 500, { error: "internal error" });
      }
    })();
  }) as Server & { inflight: () => number };
  server.inflight = () => inflight;
  return server;
}

/**
 * Журнал операций REST при старте (PLAN2 PR 1, DECISIONS2 #9, #10): по умолчанию — каталог на томе
 * (`/data/rest-operations`); недоступен — при ODATA_REST_CONFIRM_TOKEN (или явном `file`) старт с ошибкой, иначе
 * предупреждение и память. Строка `rest operations restored` — сколько загружено, сколько `executing` стало
 * `outcome_unknown`, сколько нечитаемых; операции с неизвестным исходом — отдельной строкой (id и plannedId, без тел).
 * Хранилище становится общим для процесса: предпросмотр через шлюз onec.request подтверждается по HTTP.
 */
export async function startRestOperations(
  env: Record<string, string | undefined>,
  writeJournalDir: string,
  confirmConfigured: boolean,
): Promise<OperationStore> {
  const cfg = restOperationsConfigFrom(env, writeJournalDir);
  const { store, report, warning } = await openOperationStore(cfg, { confirmConfigured });
  setDefaultOperationStore(store);
  if (warning) logger.warn({ store: store.kind }, warning);
  if (report) {
    logger.info(
      {
        dir: report.dir,
        loaded: report.loaded,
        recovered: report.recovered,
        unreadable: report.unreadable.length,
        outcomeUnknown: report.outcomeUnknown.length,
        ...store.info(),
      },
      "rest operations restored",
    );
    if (report.unreadable.length)
      logger.warn(
        { operationIds: report.unreadable.slice(0, 50) },
        "rest operations unreadable: confirm blocked, files kept",
      );
    if (report.outcomeUnknown.length)
      logger.warn(
        { operations: report.outcomeUnknown.slice(0, 50) },
        "rest operations outcome unknown: reconcile via GET /v1/operations?status=outcome_unknown",
      );
  } else if (!warning) logger.info({ ...store.info() }, "rest operations in memory");
  return store;
}

async function main(): Promise<void> {
  const token = process.env.MCP_HTTP_TOKEN?.trim();
  if (!token || token.length < 24) throw new Error("задайте MCP_HTTP_TOKEN (не короче 24 символов)");
  const { behavior } = parseBehavior(process.env);
  const pool = new ConnectionPool(behavior);
  const writeTools = writeToolsFrom(process.env);
  const rest = restOptionsFrom(process.env, token);
  const operations = rest.enabled
    ? await startRestOperations(process.env, behavior.writeJournalDir, !!rest.confirmToken)
    : undefined;
  const mcp = !/^(0|false|no|off)$/i.test(process.env.ODATA_MCP_ENABLED?.trim() ?? "");
  if (!mcp && !rest.enabled) throw new Error("ODATA_MCP_ENABLED=false требует ODATA_REST_ENABLED=true");
  const server = buildHttpServer({
    token,
    pool,
    writeTools,
    rest,
    mcp,
    ...(operations ? { operations } : {}),
  });
  const port = Number(process.env.PORT ?? 8080);
  server.listen(port, "0.0.0.0", () =>
    logger.info(
      {
        port,
        readOnly: behavior.readOnly,
        writeTools: [...writeTools],
        mcp,
        rest: rest.enabled,
        restConfirm: rest.confirmToken ? "configured" : "off",
      },
      "1c-odata-mcp запущен (общий HTTP-режим)",
    ),
  );

  // Остановка: новых запросов не берём, текущие (запись в 1С!) дорабатывают — до 60 с.
  const stop = () => {
    server.close();
    const deadline = Date.now() + 60_000;
    const wait = setInterval(() => {
      if (server.inflight() === 0 || Date.now() > deadline) {
        clearInterval(wait);
        process.exit(0);
      }
    }, 200);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`1c-odata-mcp: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
