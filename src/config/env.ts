import { z } from "zod";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { DEFAULT_PRINT_DIR } from "../print/save.js";
import { configPath, loadConfigFile } from "./file.js";
import { DEFAULT_CACHE_DIR, DEFAULT_METADATA_TTL_HOURS } from "../odata/metadata-cache.js";

/**
 * Конфигурация сервера. Поддерживает несколько баз 1С одновременно.
 *
 * Способы задать базы в .env:
 *  1) Одна база (обратная совместимость):
 *       ODATA_BASE_URL / ODATA_USERNAME / ODATA_PASSWORD  → база "default"
 *  2) Несколько баз — индексируются по <ИМЯ> в названии переменной:
 *       ODATA_DB_BUH_BASE_URL / ODATA_DB_BUH_USERNAME / ODATA_DB_BUH_PASSWORD
 *       ODATA_DB_BUH_LABEL   (необязательно — человекочитаемое название)
 *       ODATA_DB_TORG_BASE_URL / ...
 *       ODATA_DEFAULT_DB=buh (необязательно; иначе первая по алфавиту)
 *  3) Файл баз (JSON/YAML): ODATA_CONFIG=~/.1c-odata/databases.json; без ODATA_CONFIG — первый существующий из
 *     ~/.1c-odata/databases.{json,yaml,yml}. Формат и пароли (password / password_env) — в ./file.ts.
 *
 * Слияние: базы из файла + базы из переменных окружения. Одинаковое имя — переменные окружения переопределяют
 * базу из файла целиком (предупреждение в stderr). Одиночная база ODATA_BASE_URL (имя default или ODATA_DB_NAME)
 * учитывается, только если нет ODATA_DB_<ИМЯ>_BASE_URL — как раньше. База по умолчанию: ODATA_DEFAULT_DB, затем
 * "default" из файла, затем первая по алфавиту.
 */

export interface ConnectionConfig {
  name: string;
  label?: string;
  baseUrl: string;
  username: string;
  password: string;
  /** Разрешена ли запись в эту базу (POST/PATCH). По умолчанию false. */
  writable: boolean;
  /** Откуда взят writable — чтобы объяснить бухгалтеру, где и кто включает запись (write-status.ts). */
  writableSource?: WritableSource | undefined;
}

/**
 * Источник флага writable базы: файл баз (путь и имя базы), переменная окружения (её имя) или заголовок
 * X-OneC-Connection общего HTTP-режима (флаг задаёт бэкенд чата).
 */
export type WritableSource =
  | { kind: "file"; file: string; base: string; set: boolean }
  | { kind: "env"; variable: string; set: boolean }
  | { kind: "header" };

export interface Behavior {
  timeoutMs: number;
  /**
   * Таймаут записи (POST/PATCH/действия). Запись не повторяется, и истёкший таймаут даёт «исход неизвестен»,
   * хотя холодная 1cfresh часто дописывает документ позже. Акт сверки на тестовой базе создался, а 25 с
   * не хватило (11.12.2026). Не меньше timeoutMs.
   */
  writeTimeoutMs?: number;
  /** Через сколько мс тишины послать запасной запрос на чтение (hedge.ts). 0 или нет — не посылать. */
  hedgeMs?: number;
  retries: number;
  pageSize: number;
  maxRows: number;
  /** Потолок строк для агрегаторов (они только суммируют, строки наружу не отдают). */
  analyticsMaxRows: number;
  readOnly: boolean;
  /** Durable local state for idempotent confirmed document creates. */
  writeJournalDir: string;
  /** Корень для PDF печатных форм (read.document.print_invoice): ODATA_PRINT_DIR или /workspace/library/счета. */
  printDir: string;
  /**
   * Дописывать «[op:<operationId>]» в «Комментарий» создаваемых документов. По умолчанию выключено:
   * сверка идёт по назначенному Ref_Key; метка — только для тех, кому нужна видимая в 1С привязка.
   */
  writeOperationMarker: boolean;
  /** Временная поддержка старого подтверждения правок без operationId. */
  legacyEditConfirm?: boolean;
  /**
   * Дисковый кеш $metadata: каталог (ODATA_CACHE_DIR, по умолчанию ~/.cache/1c-odata-mcp-kz) и срок жизни
   * (ODATA_METADATA_CACHE_TTL_HOURS, по умолчанию 24; 0 — кеш выключен). Не задан — кеша нет.
   */
  metadataCache?: { dir: string; ttlMs: number } | undefined;
  /**
   * Общий HTTP-режим (src/http.ts): адрес базы присылает пользователь — запросы к 1С идут с проверкой адреса
   * (не во внутреннюю сеть) и без перенаправлений. В stdio-режиме выключено.
   */
  safeNetwork?: boolean | undefined;
  /**
   * Печатать PDF сразу при создании документа быстрыми инструментами (quick_invoice, quick_sale,
   * quick_reconciliation): PDF отдаётся ресурсом MCP в ответе записи. В общем HTTP-режиме включено.
   */
  printOnCreate?: boolean | undefined;
  /**
   * Писать PDF печатных форм на диск коннектора (каталог печати). В общем HTTP-режиме выключено: файл остался бы
   * на диске коннектора, пользователю его оттуда не отдать — PDF идёт только ресурсом MCP, поля path в ответе нет.
   */
  printToDisk?: boolean | undefined;
  /**
   * Потолок размера данных одного ответа списка REST `/v1` в символах JSON (ODATA_MAX_RESPONSE_CHARS, по умолчанию
   * 200 000): страница режется по размеру, а не по числу строк вслепую — остаток идёт продолжением (nextCursor).
   */
  maxResponseChars?: number | undefined;
}

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface RuntimeConfig {
  connections: ConnectionConfig[];
  defaultName: string;
  behavior: Behavior;
  logLevel: LogLevel;
  /** Файл баз, если он прочитан. */
  configFile?: string | undefined;
  /** Предупреждения конфигурации (без секретов) — сервер пишет их в stderr при старте. */
  warnings?: string[] | undefined;
}

const normalizeUrl = (u: string): string => (u.endsWith("/") ? u : `${u}/`);

/**
 * В адресе базы нет логина и пароля (https://user:pass@host/…): учётка — только отдельными полями. Иначе пароль
 * уезжает в логи вместе с URL запроса (идея upstream, план §8). Текст без значений.
 */
export function noUrlCredentials(u: string): boolean {
  try {
    const url = new URL(u);
    return !url.username && !url.password;
  } catch {
    return true; // формат проверяет .url()
  }
}
export const URL_CREDENTIALS_MESSAGE =
  "логин и пароль в адресе базы запрещены — укажите их отдельно (username / password)";

const BehaviorSchema = z.object({
  ODATA_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  ODATA_WRITE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  ODATA_HEDGE_MS: z.coerce.number().int().min(0).default(6_000),
  ODATA_RETRIES: z.coerce.number().int().min(0).max(10).default(3),
  ODATA_PAGE_SIZE: z.coerce.number().int().positive().max(5_000).default(100),
  ODATA_MAX_ROWS: z.coerce.number().int().positive().max(100_000).default(1_000),
  ODATA_ANALYTICS_MAX_ROWS: z.coerce.number().int().positive().max(1_000_000).default(200_000),
  ODATA_MAX_RESPONSE_CHARS: z.coerce.number().int().min(1_000).max(50_000_000).optional(),
  ODATA_WRITE_JOURNAL_DIR: z.string().min(1).optional(),
  ODATA_PRINT_DIR: z.string().min(1).optional(),
  ODATA_PRINT_TO_DISK: z.enum(["true", "false"]).default("true"),
  ODATA_LEGACY_EDIT_CONFIRM: z.enum(["true", "false"]).default("true"),
  ODATA_WRITE_OPERATION_MARKER: z.enum(["true", "false"]).default("false"),
  ODATA_CACHE_DIR: z.string().min(1).optional(),
  ODATA_METADATA_CACHE_TTL_HOURS: z.coerce
    .number()
    .min(0)
    .max(24 * 365)
    .default(DEFAULT_METADATA_TTL_HOURS),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  READ_ONLY: z.enum(["true", "false"]).default("false"),
});

const ConnSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1).optional(),
  baseUrl: z
    .string()
    .url("должен быть валидным URL")
    .refine(noUrlCredentials, URL_CREDENTIALS_MESSAGE)
    .transform(normalizeUrl),
  username: z.string().min(1, "обязателен"),
  password: z.string().min(1, "обязателен"),
  writable: z.preprocess((v) => v === true || v === "true", z.boolean()).default(false),
});

type Env = Record<string, string | undefined>;

/** Собирает «сырые» описания баз из переменных окружения. */
function collectRawConnections(env: Env): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];

  // Индексированные базы: ODATA_DB_<ИМЯ>_BASE_URL
  for (const key of Object.keys(env)) {
    const m = /^ODATA_DB_(.+)_BASE_URL$/.exec(key);
    if (!m) continue;
    const tag = m[1] as string;
    out.push({
      name: tag.toLowerCase(),
      label: env[`ODATA_DB_${tag}_LABEL`],
      baseUrl: env[key],
      username: env[`ODATA_DB_${tag}_USERNAME`],
      password: env[`ODATA_DB_${tag}_PASSWORD`],
      writable: env[`ODATA_DB_${tag}_WRITABLE`],
      writableSource: {
        kind: "env",
        variable: `ODATA_DB_${tag}_WRITABLE`,
        set: env[`ODATA_DB_${tag}_WRITABLE`] !== undefined,
      },
    });
  }

  // Обратная совместимость: одиночная база.
  if (out.length === 0 && env.ODATA_BASE_URL) {
    out.push({
      name: (env.ODATA_DB_NAME ?? "default").toLowerCase(),
      label: env.ODATA_DB_LABEL,
      baseUrl: env.ODATA_BASE_URL,
      username: env.ODATA_USERNAME,
      password: env.ODATA_PASSWORD,
      writable: env.ODATA_WRITABLE,
      writableSource: { kind: "env", variable: "ODATA_WRITABLE", set: env.ODATA_WRITABLE !== undefined },
    });
  }

  return out;
}

/** Сводка конфигурации для лога старта — только имена, адреса и флаги, без логинов и паролей. */
export function startupSummary(cfg: RuntimeConfig): Record<string, unknown> {
  return {
    databases: cfg.connections.map((c) => c.name),
    default: cfg.defaultName,
    readOnly: cfg.behavior.readOnly,
    writable: cfg.connections.filter((c) => c.writable).map((c) => c.name),
    configFile: cfg.configFile,
  };
}

let cached: RuntimeConfig | undefined;

export function loadConfig(): RuntimeConfig {
  if (cached) return cached;
  cached = parseConfig(process.env as Env, { home: homedir() });
  return cached;
}

/**
 * Разбор конфигурации из объекта env (без кеша) — удобно для тестов. home — домашний каталог для пути файла баз
 * по умолчанию (~/.1c-odata/databases.*); не задан — файл читается только по ODATA_CONFIG.
 */
export function parseConfig(env: Env, opts: { home?: string | undefined } = {}): RuntimeConfig {
  const issues: string[] = [];
  const warnings: string[] = [];

  const behaviorParsed = BehaviorSchema.safeParse(env);
  if (!behaviorParsed.success) {
    for (const i of behaviorParsed.error.issues) issues.push(`${i.path.join(".")}: ${i.message}`);
  }

  const fromEnv = collectRawConnections(env);
  const path = configPath(env, opts.home);
  const file = path ? loadConfigFile(path, env, issues, !!env.ODATA_CONFIG?.trim()) : undefined;
  if (file) warnings.push(...file.warnings);
  const envNames = new Set(fromEnv.map((r) => String(r.name)));
  const raw: Array<Record<string, unknown>> = [];
  for (const b of file?.bases ?? []) {
    if (envNames.has(b.name)) {
      warnings.push(`база "${b.name}" из файла ${file!.path} переопределена переменными окружения`);
      continue;
    }
    const { writableSet, ...base } = b;
    raw.push({
      ...base,
      writableSource: { kind: "file", file: file!.path, base: b.name, set: writableSet },
    });
  }
  raw.push(...fromEnv);
  if (raw.length === 0 && !issues.length) {
    issues.push(
      "не задана ни одна база: укажите ODATA_CONFIG (файл со списком баз), ODATA_BASE_URL (одна база) или " +
        "ODATA_DB_<ИМЯ>_BASE_URL (несколько)",
    );
  }

  const connections: ConnectionConfig[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const parsed = ConnSchema.safeParse(r);
    if (!parsed.success) {
      const who = typeof r.name === "string" ? r.name : "?";
      for (const i of parsed.error.issues) issues.push(`база "${who}": ${i.path.join(".")} ${i.message}`);
      continue;
    }
    if (seen.has(parsed.data.name)) {
      issues.push(`дублирующееся имя базы: "${parsed.data.name}"`);
      continue;
    }
    seen.add(parsed.data.name);
    connections.push({
      ...parsed.data,
      ...(r.writableSource ? { writableSource: r.writableSource as WritableSource } : {}),
    });
  }

  if (issues.length > 0) {
    throw new Error(`Некорректная конфигурация баз 1С:\n${issues.map((s) => `  • ${s}`).join("\n")}`);
  }

  const b = behaviorParsed.success ? behaviorParsed.data : BehaviorSchema.parse({});
  const wantDefault = env.ODATA_DEFAULT_DB?.toLowerCase() ?? file?.defaultName;
  if (wantDefault && !seen.has(wantDefault))
    warnings.push(`база по умолчанию "${wantDefault}" не найдена среди баз — выбрана первая по алфавиту`);
  const sortedNames = connections.map((c) => c.name).sort();
  const defaultName = wantDefault && seen.has(wantDefault) ? wantDefault : (sortedNames[0] as string);

  return {
    connections,
    defaultName,
    configFile: file?.path,
    warnings,
    logLevel: b.LOG_LEVEL,
    behavior: behaviorOf(b),
  };
}

function behaviorOf(b: z.infer<typeof BehaviorSchema>): Behavior {
  return {
    timeoutMs: b.ODATA_TIMEOUT_MS,
    writeTimeoutMs: b.ODATA_WRITE_TIMEOUT_MS,
    hedgeMs: b.ODATA_HEDGE_MS,
    retries: b.ODATA_RETRIES,
    pageSize: b.ODATA_PAGE_SIZE,
    maxRows: b.ODATA_MAX_ROWS,
    analyticsMaxRows: b.ODATA_ANALYTICS_MAX_ROWS,
    readOnly: b.READ_ONLY === "true",
    legacyEditConfirm: b.ODATA_LEGACY_EDIT_CONFIRM === "true",
    writeOperationMarker: b.ODATA_WRITE_OPERATION_MARKER === "true",
    writeJournalDir: resolve(b.ODATA_WRITE_JOURNAL_DIR ?? join(homedir(), ".1c-odata-mcp", "write-journal")),
    printDir: resolve(b.ODATA_PRINT_DIR ?? DEFAULT_PRINT_DIR),
    printToDisk: b.ODATA_PRINT_TO_DISK === "true",
    ...(b.ODATA_MAX_RESPONSE_CHARS ? { maxResponseChars: b.ODATA_MAX_RESPONSE_CHARS } : {}),
    metadataCache:
      b.ODATA_METADATA_CACHE_TTL_HOURS > 0
        ? {
            dir: resolve(b.ODATA_CACHE_DIR ?? DEFAULT_CACHE_DIR),
            ttlMs: Math.round(b.ODATA_METADATA_CACHE_TTL_HOURS * 3_600_000),
          }
        : undefined,
  };
}

/**
 * Только поведение клиента — для общего HTTP-режима: базы там приходят с каждым запросом, а не из конфига.
 * Некорректные переменные — ошибка с перечнем, как у parseConfig.
 */
export function parseBehavior(env: Env): { behavior: Behavior; logLevel: LogLevel } {
  const parsed = BehaviorSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  • ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Некорректная конфигурация коннектора:\n${issues}`);
  }
  return {
    behavior: { ...behaviorOf(parsed.data), safeNetwork: true, printOnCreate: true, printToDisk: false },
    logLevel: parsed.data.LOG_LEVEL,
  };
}
