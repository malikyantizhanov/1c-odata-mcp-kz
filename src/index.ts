#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, startupSummary } from "./config/env.js";
import { ServerContext } from "./context.js";
import { createServer } from "./mcp/server.js";
import { logger } from "./logger.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  // Предупреждения конфигурации (права файла баз, переопределения) — в stderr: stdout занят JSON-RPC.
  for (const w of cfg.warnings ?? []) process.stderr.write(`1c-odata-mcp: предупреждение: ${w}\n`);
  const ctx = new ServerContext(cfg);
  await Promise.all(cfg.connections.map((c) => ctx.db(c.name).client.checkJournalOnStartup()));
  const server = createServer(ctx);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Логи только в stderr — stdout занят JSON-RPC.
  logger.info(startupSummary(cfg), "1c-odata-mcp запущен (stdio)");
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  logger.error({ err: message }, "Фатальная ошибка старта");
  // Под MCP-клиентом лог идёт в файл — причину отказа дублируем в stderr: клиент показывает её
  // пользователю (процесс всё равно завершается, «чистый stderr» здесь уже не нужен).
  process.stderr.write(`1c-odata-mcp: ${message}\n`);
  process.exit(1);
});
