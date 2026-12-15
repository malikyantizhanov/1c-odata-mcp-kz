import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ServerContext, type Connection } from "../context.js";
import { createServer } from "../mcp/server.js";
import type { ToolCaller } from "../core/reports.js";

/**
 * Инструменты чтения для REST (отчёты, проводки, движения, печать, вложения): тот же MCP-сервер, что у /mcp, в
 * памяти процесса, — с той же валидацией входа, журналом вызовов и единым форматом ошибки. Зарегистрированы ТОЛЬКО
 * read.*: через REST этапа 3 запись невозможна даже по ошибке маршрутизации. Один сервер на подключение пула.
 */
const clients = new WeakMap<Connection, Promise<Client>>();

/** Отчёты по большим периодам считаются долго (агрегация с разбиением по месяцам) — запас к таймауту SDK. */
const CALL_TIMEOUT_MS = 10 * 60_000;

async function connect(conn: Connection): Promise<Client> {
  const server = createServer(ServerContext.forConnection(conn), {
    toolFilter: (name) => name.startsWith("read."),
  });
  const client = new Client({ name: "rest-v1", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

export function connectionToolCaller(conn: Connection): ToolCaller {
  return async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    let client = clients.get(conn);
    if (!client) {
      client = connect(conn);
      clients.set(conn, client);
      client.catch(() => clients.delete(conn));
    }
    return (await (
      await client
    ).callTool({ name, arguments: args }, undefined, {
      timeout: CALL_TIMEOUT_MS,
    })) as CallToolResult;
  };
}
