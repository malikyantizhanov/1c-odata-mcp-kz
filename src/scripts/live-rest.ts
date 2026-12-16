/**
 * Стенд живых проверок REST /v1 (PLAN2 PR 1) на тестовой базе Aru Market: настоящий процесс коннектора в HTTP-режиме
 * (dist/http.js) с журналом операций на диске, запросы — как у бэкенда rag-buh (Bearer, X-OneC-Connection,
 * X-Organization, X-Confirm-Token), перезапуск процесса между шагами.
 *
 * Пишет в базу 1С, поэтому запускается только явно:
 *   npm run test:live:rest -- --db <имя базы> --yes [--organization <id|БИН>] [--counterparty <id>] [--keep]
 * База берётся из обычной конфигурации (ODATA_CONFIG / ~/.1c-odata/databases.* / ODATA_*). Защиты зашиты в код:
 *  - адрес базы обязан содержать /a/ea20/267624 (Aru Market) — иначе выход без единого запроса;
 *  - создаются только объекты с «ZZ-TEST» в комментарии или наименовании;
 *  - перед любой правкой, проведением, отменой проведения или пометкой объект перечитывается: нет «ZZ-TEST» или номер
 *    оканчивается на 16 (документ № 16) — отказ;
 *  - в конце всё созданное непроводится и помечается на удаление (физически не удаляется);
 *  - документы с номером 16 читаются до и после прогона: версия (ETag) должна совпасть;
 *  - журнал записи MCP и журнал операций REST — во временном каталоге (рабочие не трогаются).
 * Сценарии — список SCENARIOS (по разделу на PR плана; следующие PR дописывают свои). Код возврата 1 — если хоть
 * одна проверка не прошла или что-то не удалось убрать.
 *
 * Ограничение бокса разработчика: DNS отдаёт 1cfresh.kz из 198.18/15, и safe-fetch HTTP-режима это блокирует — стенд
 * запускается на сборке с локальной правкой (в коде репозитория защита не меняется).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Публикация стенда Aru Market — единственная база, в которую стенд пишет. */
export const ARU_PATH = "/a/ea20/267624";
export const ZZ = "ZZ-TEST";

type Json = Record<string, unknown>;

/** Отказ работать с базой: undefined — можно. */
export function guardBase(baseUrl: string): string | undefined {
  let path: string;
  try {
    path = new URL(baseUrl).pathname;
  } catch {
    return `адрес базы «${baseUrl}» не разбирается`;
  }
  return path.includes(ARU_PATH)
    ? undefined
    : `стенд пишет только в тестовую базу Aru Market (${ARU_PATH}); у этой базы другой адрес — выход`;
}

/** Тело создания: «ZZ-TEST» в комментарии или наименовании обязателен. */
export function guardCreateBody(body: Json): string | undefined {
  const marks = [body.comment, body.name, body.Комментарий, body.Description];
  return marks.some((v) => typeof v === "string" && v.includes(ZZ))
    ? undefined
    : `создаём только объекты с «${ZZ}» в комментарии или наименовании`;
}

/** Номер документа № 16 (в т.ч. с префиксом и нулями: «0000-000016») — не трогаем никогда. */
export function isDocument16(number: unknown): boolean {
  return typeof number === "string" && /16$/.test(number.trim());
}

/** Объект из GET /v1/…/{id} (поле data): правка разрешена только у «ZZ-TEST» и не у № 16. */
export function guardObject(data: Json | undefined): string | undefined {
  if (!data) return "объект не прочитан";
  if (isDocument16(data.number))
    return `номер ${String(data.number)} оканчивается на 16 — документ № 16 не трогаем`;
  const attrs = (data.attributes ?? {}) as Json;
  const marks = [data.comment, data.name, attrs.Комментарий, attrs.Description];
  return marks.some((v) => typeof v === "string" && v.includes(ZZ))
    ? undefined
    : `в объекте нет «${ZZ}» (комментарий/наименование) — не трогаем`;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);
const line = (s = "") => process.stdout.write(`${s}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

/** Процесс коннектора (dist/http.js): start / restart / stop; лог — в памяти для проверок. */
class Connector {
  private child?: ChildProcess | undefined;
  readonly logs: string[] = [];
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    readonly port: number,
  ) {}

  async start(): Promise<void> {
    const http = join(dirname(fileURLToPath(import.meta.url)), "..", "http.js");
    const child = spawn(process.execPath, [http], { env: this.env, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    const collect = (chunk: Buffer) => this.logs.push(...chunk.toString("utf8").split("\n").filter(Boolean));
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null)
        throw new Error(`коннектор не стартовал: ${this.logs.slice(-5).join(" | ")}`);
      try {
        const res = await fetch(`http://127.0.0.1:${this.port}/healthz`);
        if (res.ok) return;
      } catch {
        // ещё не слушает
      }
      await sleep(150);
    }
    throw new Error("коннектор не ответил на /healthz за 15 с");
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(70_000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
    this.child = undefined;
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }
}

interface Reply {
  status: number;
  headers: Headers;
  body: Json;
}

/** Всё, что нужно сценарию: запросы, защищённая запись, перезапуск, учёт созданного, проверки. */
export interface Stand {
  tag: string;
  rest(
    method: string,
    path: string,
    opts?: { query?: Record<string, string>; body?: Json; headers?: Record<string, string> },
  ): Promise<Reply>;
  /** Предпросмотр записи с защитами (создание — «ZZ-TEST» в теле; правка/действие — перечитать объект). */
  preview(method: string, path: string, body?: Json, query?: Record<string, string>): Promise<Reply>;
  /** Подтверждение бэкендом (X-Confirm-Token). */
  confirm(operationId: string): Promise<Reply>;
  restart(): Promise<void>;
  /** Запомнить созданный объект — в конце он будет непроведён и помечен на удаление. */
  track(path: string): void;
  check(name: string, ok: boolean, detail?: string): void;
  logs(): string[];
}

interface Scenario {
  pr: string;
  name: string;
  run(t: Stand, ctx: { counterparty: string }): Promise<void>;
}

/** Сценарии по PR плана волны 2. */
export const SCENARIOS: Scenario[] = [
  {
    pr: "PR 1",
    name: "журнал операций переживает перезапуск, повторный confirm без дубля",
    async run(t, { counterparty }) {
      const caps = await t.rest("GET", "/v1/system/capabilities");
      t.check(
        "capabilities: журнал операций на диске",
        (caps.body.operations as Json | undefined)?.store === "file",
        JSON.stringify(caps.body.operations ?? null),
      );
      const comment = `${t.tag} PR1 журнал`;
      const created = await t.preview("POST", "/v1/documents/sales", { counterparty, comment });
      const op = String(created.body.operationId ?? "");
      const plannedId = String(created.body.plannedId ?? "");
      t.check("POST /v1/documents/sales → 202", created.status === 202 && !!op, `${created.status} ${op}`);
      if (created.status !== 202) return;

      await t.restart();
      const restored = await t.rest("GET", `/v1/operations/${op}`);
      t.check(
        "после перезапуска предпросмотр на месте",
        restored.status === 200 && restored.body.status === "preview",
        `${restored.status} ${String(restored.body.status)}`,
      );
      const done = await t.confirm(op);
      if (done.status === 201) t.track(`/v1/documents/sales/${plannedId}`);
      t.check(
        "confirm после перезапуска → 201",
        done.status === 201 &&
          done.body.id === plannedId &&
          done.headers.get("location") === `/v1/documents/sales/${plannedId}`,
        `${done.status} ${String(done.body.outcome ?? done.body.code)}`,
      );

      await t.restart();
      const replay = await t.confirm(op);
      const same = await t.rest("GET", "/v1/documents/sales", {
        query: { comment, deleted: "include", posted: "any", limit: "10" },
      });
      const found = Array.isArray(same.body.data) ? (same.body.data as Json[]) : [];
      t.check(
        "повторный confirm после перезапуска — replayed, дубля нет",
        replay.body.replayed === true && found.length === 1 && found[0]?.id === plannedId,
        `replayed=${String(replay.body.replayed)}, документов с комментарием: ${found.length}`,
      );
      const restoredLog = t.logs().some((l) => l.includes("rest operations restored"));
      t.check("лог старта: rest operations restored", restoredLog);
      const unknown = await t.rest("GET", "/v1/operations", { query: { status: "outcome_unknown" } });
      t.check("GET /v1/operations?status=outcome_unknown → 200", unknown.status === 200, `${unknown.status}`);
    },
  },
];

async function main(): Promise<number> {
  const db = arg("db");
  if (!db || !has("yes")) {
    line(
      "Стенд пишет в базу 1С. Запуск: npm run test:live:rest -- --db <имя базы> --yes [--organization <id|БИН>] [--counterparty <id>] [--keep]",
    );
    return 2;
  }
  const { loadConfig } = await import("../config/env.js");
  const cfg = loadConfig();
  const conn = cfg.connections.find((c) => c.name === db.toLowerCase());
  if (!conn) {
    line(`База "${db}" не найдена в конфигурации.`);
    return 2;
  }
  const refused = guardBase(conn.baseUrl);
  if (refused) {
    line(`Отказ: ${refused}.`);
    return 2;
  }
  if (cfg.behavior.readOnly || !conn.writable) {
    line(`База "${db}" недоступна для записи: нужен writable у базы и READ_ONLY не true.`);
    return 2;
  }

  const root = mkdtempSync(join(tmpdir(), "1c-odata-live-rest-"));
  const bearer = randomBytes(24).toString("hex");
  const confirmToken = randomBytes(24).toString("hex");
  const port = await freePort();
  const connector = new Connector(
    {
      PATH: process.env.PATH,
      HOME: root,
      NODE_ENV: "production",
      PORT: String(port),
      LOG_LEVEL: "info",
      MCP_HTTP_TOKEN: bearer,
      ODATA_REST_ENABLED: "true",
      ODATA_REST_CONFIRM_TOKEN: confirmToken,
      ODATA_REST_OPERATIONS_STORE: "file",
      ODATA_REST_OPERATIONS_DIR: join(root, "rest-operations"),
      ODATA_WRITE_JOURNAL_DIR: join(root, "write-journal"),
      ODATA_CACHE_DIR: join(root, "cache"),
      READ_ONLY: "false",
      ODATA_HTTP_WRITE_TOOLS: [
        "write.document.create_document",
        "write.document.update_document",
        "write.document.post_document",
        "write.entity.mark_for_deletion",
        "write.counterparty.create_counterparty",
      ].join(","),
    },
    port,
  );
  const connection = Buffer.from(
    JSON.stringify({
      id: "live_rest",
      baseUrl: conn.baseUrl,
      username: conn.username,
      password: conn.password,
      writable: true,
      label: "live-rest",
    }),
  ).toString("base64url");
  let organization = arg("organization");
  const tag = `${ZZ} live-rest ${new Date().toISOString().slice(0, 16)} (удалить)`;
  const rows: Array<[string, boolean, string]> = [];
  const made: string[] = [];

  const rest: Stand["rest"] = async (method, path, opts = {}) => {
    const url = new URL(path, `http://127.0.0.1:${port}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        "X-OneC-Connection": connection,
        ...(organization ? { "X-Organization": organization } : {}),
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
        ...(opts.headers ?? {}),
      },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
      signal: AbortSignal.timeout(180_000),
    });
    const text = await res.text();
    let body: Json;
    try {
      body = text ? (JSON.parse(text) as Json) : {};
    } catch {
      body = { raw: text.slice(0, 200) };
    }
    return { status: res.status, headers: res.headers, body };
  };

  /** Перечитать объект и проверить защиты перед правкой/действием/пометкой. */
  const guardPath = async (path: string): Promise<string | undefined> => {
    const target = path.replace(/\/actions\/[^/]+$/, "");
    const got = await rest("GET", target);
    if (got.status !== 200) return `объект ${target} не прочитан (${got.status})`;
    return guardObject(got.body.data as Json | undefined);
  };

  const stand: Stand = {
    tag,
    rest,
    async preview(method, path, body, query) {
      const isCreate = method === "POST" && !/\/actions\//.test(path) && path.split("/").length <= 4;
      const refusal = isCreate ? guardCreateBody(body ?? {}) : await guardPath(path);
      if (refusal) throw new Error(`защита стенда: ${refusal}`);
      let res = await rest(method, path, { ...(body ? { body } : {}), ...(query ? { query } : {}) });
      if (res.status === 422 && res.body.code === "organization_required" && !organization) {
        const first = (res.body.candidates as Json[] | undefined)?.[0];
        if (first?.id) {
          organization = String(first.id);
          line(`  организация не задана — берём первую: ${String(first.name ?? first.id)}`);
          res = await rest(method, path, { ...(body ? { body } : {}), ...(query ? { query } : {}) });
        }
      }
      return res;
    },
    confirm: (operationId) =>
      rest("POST", `/v1/operations/${operationId}/confirm`, { headers: { "X-Confirm-Token": confirmToken } }),
    restart: () => connector.restart(),
    track: (path) => void made.push(path),
    check: (name, ok, detail = "") => void rows.push([name, ok, detail]),
    logs: () => connector.logs,
  };

  /** Документы № 16 (реализации и счета): ETag до и после прогона должен совпасть. */
  const document16 = async (): Promise<Map<string, string>> => {
    const out = new Map<string, string>();
    for (const resource of ["/v1/documents/sales", "/v1/documents/customer-invoices"]) {
      const list = await rest("GET", resource, {
        query: { number: "16", deleted: "include", posted: "any", limit: "20" },
      });
      for (const row of (list.body.data as Json[] | undefined) ?? []) {
        const got = await rest("GET", `${resource}/${String(row.id)}`);
        out.set(`${resource}/${String(row.id)}`, got.headers.get("etag") ?? "");
      }
    }
    return out;
  };

  line(`Стенд REST: база "${db}", метка «${tag}», журнал — ${root}`);
  let cleaned = 0;
  let before = new Map<string, string>();
  try {
    await connector.start();
    before = await document16();
    let counterparty = arg("counterparty");
    if (!counterparty) {
      const found = await rest("GET", "/v1/catalogs/counterparties", { query: { q: ZZ, limit: "1" } });
      counterparty = (found.body.data as Json[] | undefined)?.[0]?.id as string | undefined;
    }
    if (!counterparty) {
      const p = await stand.preview("POST", "/v1/catalogs/counterparties", { name: `${tag} контрагент` });
      const c = p.status === 202 ? await stand.confirm(String(p.body.operationId)) : p;
      if (c.status === 201 && typeof c.body.id === "string") {
        counterparty = c.body.id;
        made.push(`/v1/catalogs/counterparties/${counterparty}`);
      }
    }
    if (!counterparty)
      stand.check("контрагент ZZ-TEST", false, "не найден и не создан — передайте --counterparty");
    else
      for (const s of SCENARIOS) {
        line(`— ${s.pr}: ${s.name}`);
        try {
          await s.run(stand, { counterparty });
        } catch (e) {
          stand.check(`${s.pr}: ${s.name}`, false, (e as Error).message);
        }
      }
  } finally {
    // Уборка: документы — отменить проведение и пометить, справочники — пометить. Каждый шаг — с защитами.
    made.sort((a, b) => Number(b.includes("/documents/")) - Number(a.includes("/documents/")));
    for (const path of made) {
      try {
        const got = await rest("GET", path);
        const data = got.body.data as Json | undefined;
        if (data?.posted === true) {
          const un = await stand.preview("POST", `${path}/actions/unpost`);
          if (un.status === 202) await stand.confirm(String(un.body.operationId));
        }
        const del = await stand.preview("DELETE", path);
        const ok =
          del.status === 200 && del.body.status === "already_applied"
            ? true
            : del.status === 202 && (await stand.confirm(String(del.body.operationId))).status === 200;
        if (ok) cleaned++;
        else line(`  не удалось пометить ${path}: ${del.status} ${String(del.body.code ?? "")}`);
      } catch (e) {
        line(`  не удалось убрать ${path}: ${(e as Error).message}`);
      }
    }
    try {
      const after = await document16();
      const changed = [...before].filter(([k, v]) => after.get(k) !== v).map(([k]) => k);
      stand.check(
        "документ № 16 не тронут (ETag до и после)",
        changed.length === 0,
        `${before.size} док.${changed.length ? `, изменились: ${changed.join(", ")}` : ""}`,
      );
    } catch (e) {
      stand.check("документ № 16 не тронут (ETag до и после)", false, (e as Error).message);
    }
    await connector.stop();
    if (!has("keep")) rmSync(root, { recursive: true, force: true });
  }

  line();
  for (const [name, ok, detail] of rows) line(`${ok ? "✓" : "✗"} ${name.padEnd(60)} ${detail}`);
  const failed = rows.filter(([, ok]) => !ok).length;
  line();
  line(
    `Итог: ${rows.length - failed} из ${rows.length} прошли; помечено на удаление ${cleaned} из ${made.length}.`,
  );
  return failed === 0 && cleaned === made.length ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main()
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      process.exit(1);
    });
