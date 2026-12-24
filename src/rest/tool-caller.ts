import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext, type Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { createServer, type ServerOptions } from "../mcp/server.js";
import { withTaxReport, type ToolCaller } from "../core/reports.js";
import { REST_TOOL_WRITES } from "../core/workflows.js";
import { sharedToolFilter } from "../mcp/shared-tools.js";

/**
 * Инструменты чтения для REST (отчёты, проводки, движения, печать, вложения): тот же MCP-сервер, что у /mcp, в
 * памяти процесса, — с той же валидацией входа, журналом вызовов и единым форматом ошибки. Зарегистрированы ТОЛЬКО
 * read.*: через маршруты чтения запись невозможна даже по ошибке маршрутизации. Один сервер на подключение пула.
 *
 * Пишущий вызывающий сценариев (PLAN2 PR 3) — отдельный сервер с явным коротким списком REST_TOOL_WRITES
 * (src/core/workflows.ts: инструменты сценариев и write.operation.status). Его получают только сценарии
 * /v1/workflows/* (предпросмотр и confirm); маршрутам чтения и отчётам он не передаётся.
 */
const readers = new WeakMap<Connection, Promise<Client>>();
const writers = new WeakMap<Connection, Promise<Client>>();

/** Отчёты по большим периодам считаются долго (агрегация с разбиением по месяцам) — запас к таймауту SDK. */
const CALL_TIMEOUT_MS = 10 * 60_000;

async function connect(
  conn: Connection,
  opts: ServerOptions,
  context?: Parameters<typeof ServerContext.forConnection>[1],
): Promise<Client> {
  const server = createServer(ServerContext.forConnection(conn, context), opts);
  const client = new Client({ name: "rest-v1", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

function caller(
  cache: WeakMap<Connection, Promise<Client>>,
  conn: Connection,
  opts: ServerOptions,
  context?: Parameters<typeof ServerContext.forConnection>[1],
): ToolCaller {
  return async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    let client = cache.get(conn);
    if (!client) {
      client = connect(conn, opts, context);
      cache.set(conn, client);
      client.catch(() => cache.delete(conn));
    }
    return (await (
      await client
    ).callTool({ name, arguments: args }, undefined, {
      timeout: CALL_TIMEOUT_MS,
    })) as CallToolResult;
  };
}

export function connectionToolCaller(conn: Connection): ToolCaller {
  return withTaxReport(conn, caller(readers, conn, { toolFilter: (name) => name.startsWith("read.") }));
}

const schemas = new WeakMap<Connection, Map<string, Promise<unknown[]>>>();

/** Описания инструментов общего режима: тот же отфильтрованный реестр, что у /mcp. */
export function sharedToolSchemas(
  conn: Connection,
  writeTools: ReadonlySet<string>,
): () => Promise<unknown[]> {
  const writes = [...writeTools].sort();
  const key = writes.join(",");
  return () => {
    const known = schemas.get(conn) ?? new Map<string, Promise<unknown[]>>();
    schemas.set(conn, known);
    let listed = known.get(key);
    if (!listed) {
      listed = (async () => {
        const client = await connect(
          conn,
          { toolFilter: (name) => sharedToolFilter(name, writeTools) },
          { writeTools: writes },
        );
        try {
          const tools: unknown[] = [];
          let cursor: string | undefined;
          do {
            const page = await client.listTools(cursor ? { cursor } : undefined);
            tools.push(...page.tools);
            cursor = page.nextCursor;
          } while (cursor);
          return tools;
        } finally {
          await client.close();
        }
      })();
      known.set(key, listed);
      listed.catch(() => known.delete(key));
    }
    return listed;
  };
}

const shared = new Map<string, WeakMap<Connection, Promise<Client>>>();

/**
 * Любой инструмент общего режима одним REST-запросом (POST /v1/tools/{имя}): тот же отфильтрованный реестр, что был у
 * /mcp, — без сессии и рукопожатия протокола MCP. Один сервер на подключение пула и набор пишущих инструментов.
 */
export function sharedToolCaller(conn: Connection, writeTools: ReadonlySet<string>): ToolCaller {
  const writes = [...writeTools].sort();
  const key = writes.join(",");
  let cache = shared.get(key);
  if (!cache) shared.set(key, (cache = new WeakMap()));
  const call = caller(
    cache,
    conn,
    { toolFilter: (name) => sharedToolFilter(name, writeTools) },
    { writeTools: writes },
  );
  return async (name, args) => {
    await conn.client.checkJournalOnStartup();
    return call(name, args);
  };
}

const WRITES: ReadonlySet<string> = new Set(REST_TOOL_WRITES);

/** Пишущий вызывающий сценариев: только REST_TOOL_WRITES (и на сервере, и здесь — до вызова). */
export function toolWriteCaller(conn: Connection): ToolCaller {
  const call = caller(writers, conn, { toolFilter: (name) => WRITES.has(name), restWorkflow: true });
  return async (name, args) => {
    if (!WRITES.has(name))
      throw new ProblemError({
        code: "internal_error",
        what: `Инструмент ${name} недоступен сценариям REST (разрешены: ${[...WRITES].join(", ")}).`,
        status: 500,
      });
    // Как /mcp перед первым вызовом: проверка ключа журнала записи подключения (только предупреждение в лог).
    await conn.client.checkJournalOnStartup();
    return call(name, args);
  };
}
