import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext, type Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { createServer, type ServerOptions } from "../mcp/server.js";
import { withTaxReport, type ToolCaller } from "../core/reports.js";
import { REST_TOOL_WRITES } from "../core/workflows.js";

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

async function connect(conn: Connection, opts: ServerOptions): Promise<Client> {
  const server = createServer(ServerContext.forConnection(conn), opts);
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
): ToolCaller {
  return async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    let client = cache.get(conn);
    if (!client) {
      client = connect(conn, opts);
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
