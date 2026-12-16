import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";

/**
 * Логгер НИКОГДА не пишет в stdout — там JSON-RPC stdio-транспорт; любая запись
 * в stdout сломает протокол.
 *
 * Куда идёт вывод:
 *  - в терминале (stdin = tty) — в stderr, как обычно (удобно при отладке);
 *  - под MCP-клиентом (stdin = pipe) — в файл `<tmpdir>/1c-odata-mcp/server.log`.
 *
 * Причина файла: некоторые MCP-клиенты (Kilo Code, OpenCode и др.) трактуют ЛЮБОЙ
 * вывод в stderr как фатальную ошибку — оставляем их stderr чистым. Принудительно
 * вернуть вывод в stderr: переменная `MCP_LOG_STDERR=1` (так в Docker-образе HTTP-режима — иначе процесс без TTY,
 * в том числе запущенный стендом live-rest с stdin=ignore, пишет лог в файл, а не в `docker logs`/трубу родителя).
 */
export function logTarget(
  env: Record<string, string | undefined>,
  stdinIsTTY: boolean | undefined,
): "stderr" | "file" {
  const forceStderr = env.MCP_LOG_STDERR === "1" || env.MCP_LOG_STDERR === "true";
  return !forceStderr && !stdinIsTTY ? "file" : "stderr";
}

function makeDestination(): pino.DestinationStream {
  if (logTarget(process.env, process.stdin.isTTY) === "file") {
    try {
      // sync: файл открывается сразу. Асинхронный пишет только после открытия — ошибка старта,
      // записанная перед process.exit(1), терялась, а pino падал с «sonic boom is not ready yet».
      return pino.destination({
        dest: join(tmpdir(), "1c-odata-mcp", "server.log"),
        mkdir: true,
        sync: true,
      });
    } catch {
      // Не удалось открыть файл — падать из-за логов нельзя, откатываемся на stderr.
    }
  }
  return pino.destination(2);
}

/**
 * Логгер пишет в stderr (терминал) или в файл (под MCP-клиентом) — см. makeDestination.
 */
export const logger = pino(
  {
    level: process.env.LOG_LEVEL ?? "info",
    base: undefined,
    redact: {
      // Пароли и заголовки авторизации никогда не попадают в логи.
      // Основная защита аргументов вызовов — src/redact.ts (журнал вызовов); здесь — страховка по известным путям.
      paths: [
        "password",
        "token",
        "secret",
        "authorization",
        "headers.authorization",
        "headers.Authorization",
        "headers.cookie",
        "*.password",
        "*.authorization",
        "*.Authorization",
        "*.token",
        "*.secret",
        "*.apiKey",
        "args.*.password",
        "args.*.token",
        // общий HTTP-режим: учётка базы приходит в этом заголовке
        "headers['x-onec-connection']",
        "*['x-onec-connection']",
      ],
      censor: "[redacted]",
    },
  },
  makeDestination(),
);

export type Logger = typeof logger;
