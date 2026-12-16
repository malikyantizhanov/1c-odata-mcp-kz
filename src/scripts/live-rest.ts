/**
 * Стенд живых проверок REST /v1 (PLAN2 PR 1) на тестовой базе Aru Market: настоящий процесс коннектора в HTTP-режиме
 * (dist/http.js) с журналом операций на диске, запросы — как у бэкенда rag-buh (Bearer, X-OneC-Connection,
 * X-Organization, X-Confirm-Token), перезапуск процесса между шагами.
 *
 * Пишет в базу 1С, поэтому запускается только явно:
 *   npm run test:live:rest -- --db <имя базы> --yes [--organization <id|БИН>] [--counterparty <id>] [--keep]
 * База берётся из обычной конфигурации (ODATA_CONFIG / ~/.1c-odata/databases.* / ODATA_*). Защиты зашиты в код:
 *  - адрес базы обязан содержать /a/ea20/267624 (Aru Market) — иначе выход без единого запроса;
 *  - создаются только объекты с «ZZ-TEST» в комментарии или наименовании (сценарий — в каждой строке);
 *  - перед любой правкой, проведением, отменой проведения или пометкой объект перечитывается: нет «ZZ-TEST» или номер
 *    оканчивается на 16 (документ № 16) — отказ; счёт сценария PR 3 и реализация по нему PR 4 (без комментария) —
 *    «ZZ-TEST» во всех строках, договор «б/н» и акт сверки — только у контрагента ZZ-TEST;
 *  - сценарий без метки в теле (PR 4): quick-sale — основание только Ref_Key счёта ZZ-TEST, акт сверки — только для
 *    контрагента ZZ-TEST (оба перечитываются до предпросмотра);
 *  - PR 5: новая номенклатура (copy-import-item) — только «ZZ-TEST …» в наименовании (DECISIONS2 #11), поступление
 *    импорта — ТОРГ-12 «ZZ-TEST-…» со строкой этого товара; ЭДВС по комплектации — только предпросмотр (confirm стенд
 *    не отправит, create_kitting_edvs нет в ODATA_HTTP_WRITE_TOOLS стенда); нет данных импорта на базе — тоже только
 *    предпросмотр;
 *  - PR 6: ресурсы уровня A второй волны — только чтение (200 или 424 not_published; неопубликованное не публикуется,
 *    DECISIONS2 #8б);
 *  - PR 7: запись уровня A — только документы с «ZZ-TEST» в комментарии и ценная бумага «ZZ-TEST …» (DECISIONS2 #11):
 *    перемещение и инвентаризация проводятся и распроводятся, цены — только услуги ZZ-TEST из PR 3, доп. расходы и
 *    принятие ОС (только для ОС «ZZ-TEST» базы) — черновики; строка перемещения — копия строки проведённого
 *    перемещения базы (сам образец только читается);
 *  - PR 8: ресурсы уровня B второй волны — только чтение (200 или 424 not_published) и проверка, что запись — 405
 *    (до 1С не доходит, предпросмотра нет);
 *  - PR 9: вложение — только файл с «ZZ-TEST» в имени и только к объекту ZZ-TEST (владелец перечитывается); файл в
 *    конце помечается на удаление MCP-инструментом write.entity.mark_for_deletion (удаления вложений через REST нет),
 *    перед пометкой — снова владелец ZZ-TEST и «ZZ-TEST» в имени файла;
 *  - в конце всё созданное непроводится и помечается на удаление (физически не удаляется);
 *  - документы с номером 16 читаются до и после прогона: версия (ETag) должна совпасть;
 *  - журнал записи MCP и журнал операций REST — во временном каталоге (рабочие не трогаются).
 * Сценарии — список SCENARIOS (по разделу на PR плана; следующие PR дописывают свои). Код возврата 1 — если хоть
 * одна проверка не прошла или что-то не удалось убрать. «Пропущено (нет данных на базе)» (нет образца, например
 * проведённого перемещения) — отдельный статус и счёт в итоге, код возврата он не портит.
 *
 * Ограничение бокса разработчика: DNS отдаёт 1cfresh.kz из 198.18/15, и safe-fetch HTTP-режима это блокирует — стенд
 * запускается на сборке с локальной правкой (в коде репозитория защита не меняется).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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

const marked = (v: unknown) => typeof v === "string" && v.includes(ZZ);

/**
 * Тело создания: «ZZ-TEST» в комментарии или наименовании обязателен. У сценария (/v1/workflows/*: комментария у
 * инструмента нет) — «ZZ-TEST» в наименовании или содержании каждой строки.
 */
export function guardCreateBody(body: Json): string | undefined {
  const marks = [body.comment, body.name, body.Комментарий, body.Description];
  if (marks.some(marked)) return undefined;
  const lines = Array.isArray(body.lines) ? (body.lines as Json[]) : [];
  if (lines.length && lines.every((l) => marked(l?.name) || marked(l?.content))) return undefined;
  return `создаём только объекты с «${ZZ}» в комментарии или наименовании (у сценария — в каждой строке)`;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Сценарий, у которого метка не в теле, а в объекте 1С (PR 4): quick-sale по счёту — сам счёт ZZ-TEST (основание —
 * только Ref_Key); акт сверки — только для контрагента ZZ-TEST (Ref_Key). Ответ — объект, который стенд перечитает и
 * проверит до предпросмотра, или отказ; undefined — обычная проверка тела (guardCreateBody).
 *
 * ЭДВС по комплектации (PR 5) — только предпросмотр (previewOnly): основание — комплектация базы, а не ZZ-TEST, запись
 * меняла бы номенклатуру и справочник источников, а ЭДВС (ресурс второй волны) через REST не пометить на удаление.
 * Подтвердить такую операцию стенд откажется.
 */
export function workflowGuard(
  path: string,
  body: Json,
): { path: string } | { refusal: string } | { previewOnly: string } | undefined {
  if (path === "/v1/workflows/quick-sale" && body.basis !== undefined)
    return GUID.test(String(body.basis))
      ? { path: `/v1/documents/customer-invoices/${String(body.basis)}` }
      : { refusal: `основание quick-sale — только Ref_Key счёта ${ZZ}` };
  if (path === "/v1/workflows/reconciliation")
    return GUID.test(String(body.counterparty ?? ""))
      ? { path: `/v1/catalogs/counterparties/${String(body.counterparty)}` }
      : { refusal: `акт сверки — только для контрагента ${ZZ} по Ref_Key` };
  if (path === "/v1/workflows/kitting-edvs")
    return { previewOnly: "ЭДВС по комплектации на стенде — только предпросмотр (confirm запрещён)" };
  return undefined;
}

/**
 * Запрос создаёт новый объект (защита — «ZZ-TEST» в теле): POST коллекции или сценария и действие на коллекции,
 * которое создаёт карточку (copy-import-item, PR 5: наименование товара — «ZZ-TEST …», DECISIONS2 #11).
 */
export function isCreatePath(method: string, path: string): boolean {
  if (method !== "POST") return false;
  if (/^\/v1\/catalogs\/items\/actions\/copy-import-item$/.test(path)) return true;
  return !/\/actions\//.test(path) && path.split("/").length <= 4;
}

/** Строки документа (GET …/lines/{table} → data): все с «ZZ-TEST» в содержании — документ создан стендом. */
export function guardRows(rows: Json[] | undefined): string | undefined {
  return rows?.length && rows.every((r) => marked(r.Содержание))
    ? undefined
    : `в строках документа нет «${ZZ}» — не трогаем`;
}

/**
 * Владелец договора (у contracts — поле counterparty, у прочих справочников — owner; ссылка {id} или GUID): договор,
 * созданный сценарием у контрагента ZZ-TEST.
 */
export function ownerIdOf(data: Json | undefined): string | undefined {
  const owner = data?.counterparty ?? data?.owner;
  if (typeof owner === "string" && owner) return owner;
  const id = (owner as Json | null | undefined)?.id;
  return typeof id === "string" && id ? id : undefined;
}

/** Ресурсы уровня A второй волны (PLAN2 PR 6, DECISIONS2 #7): стенд их только читает. */
export const LEVEL_A_READS: readonly string[] = [
  "/v1/documents/goods-transfers",
  "/v1/documents/goods-surplus",
  "/v1/documents/inventory-counts",
  "/v1/documents/supplier-returns",
  "/v1/documents/additional-costs",
  "/v1/documents/fixed-asset-acceptance",
  "/v1/documents/fixed-asset-disposal",
  "/v1/documents/intangible-receipts",
  "/v1/documents/intangible-acceptance",
  "/v1/documents/price-settings",
  "/v1/catalogs/intangible-assets",
  "/v1/catalogs/countries",
  "/v1/catalogs/customs-numbers",
  "/v1/catalogs/packages",
  "/v1/catalogs/item-gsvs",
  "/v1/catalogs/securities",
];

const pathsOf = (group: string, names: string) => names.split(" ").map((n) => `/v1/${group}/${n}`);

/**
 * Ресурсы уровня B второй волны (PLAN2 PR 8): только чтение — справочники, налоговые и регламентные документы, ЭДВС,
 * 17 регистров (только записи), зарплатные документы и справочники. Стенд их только читает.
 */
export const LEVEL_B_READS: readonly string[] = [
  ...pathsOf(
    "catalogs",
    "activity-kinds biological-assets construction-objects virtual-warehouses tax-accounting-kinds " +
      "contact-info-kinds origin-sources excise-rates deferred-income cash-movements storage-places",
  ),
  ...pathsOf(
    "documents",
    "processing-services-sales nonresident-vat routine-operations tax-reporting-entries",
  ),
  "/v1/e-docs/virtual-warehouse-docs",
  ...pathsOf("registers/information", "item-accounts item-gsvs-details"),
  ...pathsOf(
    "registers/accumulation",
    "stock stock-by-organization virtual-stock vat vat-refundable employee-settlements ipn opv opvr oppv so " +
      "vosms oosms ep ep-income",
  ),
  ...pathsOf(
    "payroll",
    "payroll-opening-balances planned-deductions-input planned-accruals-input salary-returns one-time-deductions " +
      "ipn-opv-tax-deductions salary-deposits writs writ-transfers ipn-deduction-applications ipn-deduction-requests " +
      "ipn-deduction-terminations other-payment-statements other-payment-returns other-payments " +
      "single-payment-calculations penalty-calculations single-payment-refunds pension-refunds social-refunds " +
      "other-payment-kinds ipn-deductions",
  ),
];

/**
 * Ответ чтения ресурса уровня A (и B, PR 8): 200 — опубликован, 424 not_published — не опубликован на базе (публикует только
 * владелец, DECISIONS2 #8б); всё прочее (501 resource_planned, 5xx) — ошибка этапа.
 */
export function levelAVerdict(status: number, code: unknown): "published" | "not_published" | undefined {
  if (status === 200) return "published";
  if (status === 424 && code === "not_published") return "not_published";
  return undefined;
}

/**
 * Белый список пишущих инструментов процесса стенда (ODATA_HTTP_WRITE_TOOLS). PR 7: ценные бумаги — по
 * write.catalog.create_security, правка справочника — write.entity.update_entity. create_kitting_edvs в нём нет
 * (ЭДВС — только предпросмотр, PR 5).
 */
export const STAND_WRITE_TOOLS: readonly string[] = [
  "write.document.create_document",
  "write.document.update_document",
  "write.document.post_document",
  "write.entity.mark_for_deletion",
  "write.entity.update_entity",
  "write.counterparty.create_counterparty",
  "write.catalog.create_security",
  "write.sales.quick_invoice",
  "write.sales.quick_sale",
  "write.counterparty.quick_reconciliation",
  "write.purchase.create_services_receipt",
  "write.purchase.create_import_receipt",
  "write.catalog.copy_import_item",
];

/**
 * Отказ 1С провести документ ZZ-TEST по данным базы (нет остатков на складе, не заполнены счета у образца) — это
 * данные тестовой базы, а не путь API (PR 7): confirm ответил problem+json onec_rejected или post_not_applied.
 */
export function postRefusedByData(status: number, code: unknown): boolean {
  return (status === 422 && code === "onec_rejected") || (status === 409 && code === "post_not_applied");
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

/**
 * Объект, который защищают перед записью: путь без действия, подпути строк и вложений (…/actions/post,
 * …/lines/Услуги/2, …/attachments) — владелец.
 */
export function guardedObjectPath(path: string): string {
  return path.replace(/\/(actions|lines|attachments)(\/.*)?$/, "");
}

/** Вложение (PR 9): POST …/{id}/attachments. */
export const isAttachmentPath = (method: string, path: string) =>
  method === "POST" && /^\/v1\/.+\/[^/]+\/attachments$/.test(path);

/** Файл вложения стенда: «ZZ-TEST» в имени файла обязателен (владелец — объект ZZ-TEST, его проверяет guardPath). */
export function guardAttachmentBody(body: Json): string | undefined {
  return marked(body.name) ? undefined : `прикрепляем только файлы с «${ZZ}» в имени`;
}

/** Файл, созданный стендом: путь …/{id}/attachments/{fileId} → владелец и id файла. */
export function attachmentOf(path: string): { owner: string; fileId: string } | undefined {
  const m = /^(\/v1\/.+\/[^/]+)\/attachments\/([0-9a-f-]{36})$/i.exec(path);
  return m ? { owner: m[1]!, fileId: m[2]! } : undefined;
}

/** Маленький настоящий PDF с меткой стенда (PR 9): «ZZ-TEST» и в тексте страницы. */
export function zzTestPdf(tag: string): Buffer {
  const text = `${ZZ} ${tag.replace(/[^\x20-\x7e]/g, "?").replace(/[()\\]/g, " ")}`;
  const stream = `BT /F1 12 Tf 40 780 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

/** Шапка образца (GET …/{id} → data) → тело создания: ссылки — id, реквизиты 1С — attributes без служебных и связей. */
export function headerFromTemplate(data: Json): Json {
  const skip = new Set(["id", "number", "date", "posted", "deleted", "version", "comment", "amount", "vat"]);
  const out: Json = {};
  for (const [k, v] of Object.entries(data)) {
    if (skip.has(k) || ["attributes", "tables", "tableLinks", "tablesTruncated"].includes(k)) continue;
    if (v && typeof v === "object" && typeof (v as Json).id === "string") out[k] = (v as Json).id;
    else if (v === null || typeof v !== "object") out[k] = v;
  }
  const attributes = Object.fromEntries(
    Object.entries((data.attributes ?? {}) as Json).filter(
      ([k]) =>
        !/^(Ref_Key|DataVersion|Number|Date|Posted|DeletionMark|Комментарий)$/.test(k) &&
        !/Основание|@|^odata/.test(k),
    ),
  );
  return { ...out, attributes };
}

/** Строка образца (GET …/lines/{table} → data[i]) → строка записи: без номера, ссылки документа и аннотаций. */
export function rowFromTemplate(row: Json): Json {
  return Object.fromEntries(
    Object.entries(row).filter(([k]) => k !== "LineNumber" && k !== "Ref_Key" && !k.includes("@")),
  );
}

/**
 * Окружение процесса коннектора стенда — как у Docker-образа HTTP-режима: журнал операций на диске (временный
 * каталог), REST и confirm токеном бэкенда. MCP_LOG_STDERR=1 — как в Dockerfile: stdin процесса — ignore (не TTY), и
 * без неё логгер пишет в <tmpdir>/1c-odata-mcp/server.log, а стенд не видит строк старта (живой прогон 16.12.2026).
 */
export function connectorEnv(o: {
  root: string;
  port: number;
  bearer: string;
  confirmToken: string;
  path?: string | undefined;
}): NodeJS.ProcessEnv {
  return {
    PATH: o.path,
    HOME: o.root,
    NODE_ENV: "production",
    PORT: String(o.port),
    LOG_LEVEL: "info",
    MCP_LOG_STDERR: "1",
    MCP_HTTP_TOKEN: o.bearer,
    ODATA_REST_ENABLED: "true",
    ODATA_REST_CONFIRM_TOKEN: o.confirmToken,
    ODATA_REST_OPERATIONS_STORE: "file",
    ODATA_REST_OPERATIONS_DIR: join(o.root, "rest-operations"),
    ODATA_WRITE_JOURNAL_DIR: join(o.root, "write-journal"),
    ODATA_CACHE_DIR: join(o.root, "cache"),
    READ_ONLY: "false",
    ODATA_HTTP_WRITE_TOOLS: STAND_WRITE_TOOLS.join(","),
  };
}

/**
 * Строки лога старта `rest operations restored` (pino JSON) → сколько операций загружено при каждом старте. Стенд
 * проверяет, что после перезапуска журнал на диске действительно прочитан (loaded ≥ 1), а не просто строка есть.
 */
export function restoredFromLogs(logs: readonly string[]): number[] {
  const out: number[] = [];
  for (const l of logs) {
    if (!l.includes("rest operations restored")) continue;
    try {
      const row = JSON.parse(l) as Json;
      if (row.msg === "rest operations restored") out.push(Number(row.loaded ?? 0));
    } catch {
      // не JSON (вывод не pino) — не считаем
    }
  }
  return out;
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
    // Строки целиком: кусок трубы может оборвать JSON-строку pino (и букву UTF-8) посередине.
    const collector = () => {
      let tail = "";
      return (chunk: string) => {
        const parts = (tail + chunk).split("\n");
        tail = parts.pop() ?? "";
        this.logs.push(...parts.filter(Boolean));
      };
    };
    child.stdout?.setEncoding("utf8").on("data", collector());
    child.stderr?.setEncoding("utf8").on("data", collector());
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
  /** Двоичный ответ (файл вложения, PDF). */
  download(path: string): Promise<{ status: number; contentType: string; bytes: Buffer }>;
  restart(): Promise<void>;
  /** Запомнить созданный объект — в конце он будет непроведён и помечен на удаление. */
  track(path: string): void;
  check(name: string, ok: boolean, detail?: string): void;
  /**
   * Проверку нечем выполнить: на базе нет данных для образца (не ошибка коннектора). Отдельный статус — не «✓» и не
   * «✗»: выводится и считается отдельно, код возврата не портит.
   */
  skip(name: string, reason: string): void;
  logs(): string[];
}

/** Строка итога стенда: проверка прошла, не прошла или пропущена — на базе нет данных. */
export type CheckRow = [name: string, status: "ok" | "fail" | "skip", detail: string];

export const SKIPPED_NO_DATA = "пропущено (нет данных на базе)";

/**
 * Итог прогона: строки проверок и код возврата. «Пропущено (нет данных на базе)» — отдельный счёт, в «прошли» не
 * входит и код возврата не делает 1; 1 — хоть одна проверка не прошла или что-то не удалось убрать.
 */
export function standSummary(
  rows: readonly CheckRow[],
  cleaned: number,
  made: number,
): { lines: string[]; code: 0 | 1 } {
  const mark = { ok: "✓", fail: "✗", skip: "○" } as const;
  const lines = rows.map(([name, status, detail]) =>
    `${mark[status]} ${name.padEnd(60)} ${status === "skip" ? `${SKIPPED_NO_DATA}: ${detail}` : detail}`.trimEnd(),
  );
  const count = (s: CheckRow[1]) => rows.filter(([, status]) => status === s).length;
  const [ok, failed, skipped] = [count("ok"), count("fail"), count("skip")];
  lines.push(
    "",
    `Итог: ${ok} из ${ok + failed} прошли; ${SKIPPED_NO_DATA}: ${skipped}; помечено на удаление ${cleaned} из ${made}.`,
  );
  return { lines, code: failed === 0 && cleaned === made ? 0 : 1 };
}

/** Ответ 200 needs_input сценария → вопросы текстом (чего не хватило): строки или {field, text}. */
export function needsInputQuestions(body: Json): string[] {
  const asked = Array.isArray(body.questions) ? (body.questions as unknown[]) : [];
  return asked
    .map((q) =>
      typeof q === "string"
        ? q
        : [(q as Json | null)?.field, (q as Json | null)?.text]
            .filter((s) => typeof s === "string" && s)
            .join(": "),
    )
    .filter(Boolean);
}

/**
 * services-receipt (PR 4): на что из needs_input стенд умеет ответить сам. Статья затрат — субконто счёта затрат
 * (7210 на Aru: write.purchase.create_services_receipt без costArticle спрашивает её, договор только отмечает
 * заметкой) — ответ costArticle; остальное стенд не угадывает, а печатает.
 */
export function servicesReceiptMissing(questions: readonly string[]): {
  costArticle: boolean;
  other: string[];
} {
  const article = (q: string) => /стать\S* затрат/i.test(q);
  return { costArticle: questions.some(article), other: questions.filter((q) => !article(q)) };
}

interface Scenario {
  pr: string;
  name: string;
  /** shared — что сценарий оставляет следующим (счёт и услуга PR 3 → реализация и поступление PR 4). */
  run(t: Stand, ctx: { counterparty: string; shared: Json }): Promise<void>;
}

/** Первый и последний день прошлого месяца (YYYY-MM-DD) — период акта сверки PR 4. */
export function previousMonth(now = new Date()): { from: string; to: string } {
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
  return { from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
}

/** Дата и время по Казахстану (UTC+5) без зоны — формат даты ЭДВС (YYYY-MM-DDTHH:MM:SS). */
export function kzLocalNow(now = new Date()): string {
  return new Date(now.getTime() + 5 * 3_600_000).toISOString().slice(0, 19);
}

/**
 * Тело import-receipt PR 5: ТОРГ-12 «ZZ-TEST-…» на 1 RUB с одним новым артикулом «ZZ-TEST …» (артикул — явно: в
 * метке стенда есть свои скобки), образец товара — из проведённого импорта базы (только чтение).
 */
export function importReceiptBody(o: {
  tag: string;
  stamp: string;
  date: string;
  organization?: string | undefined;
  supplier: string;
  contractNumber: string;
  sampleRef?: string | undefined;
}): Json {
  const article = `ZZT${o.stamp}`;
  return {
    ...(o.organization ? { organizationRef: o.organization } : {}),
    supplierRef: o.supplier,
    contractNumber: o.contractNumber,
    invoiceNumber: `${ZZ}-${o.stamp}`,
    invoiceDate: o.date,
    date: o.date,
    lines: [
      {
        name: `${o.tag} PR5 товар (${article})`,
        article,
        quantity: 1,
        price: 1,
        amount: 1,
        grossKg: 1,
        ...(o.sampleRef ? { sampleRef: o.sampleRef } : {}),
      },
    ],
    total: 1,
  };
}

/** Ссылка из ответа GET ({id, name} или GUID) → id. */
const refId = (v: unknown): string | undefined =>
  typeof v === "string" && v
    ? v
    : typeof (v as Json | null)?.id === "string"
      ? String((v as Json).id)
      : undefined;

/**
 * Образец импорта PR 5 (только чтение): проведённое поступление «Импорт» базы (не № 16) — организация, поставщик,
 * номер договора и товар с ТН ВЭД из его строк. Нет — undefined (тогда сценарий только предпросматривает).
 */
async function importSample(
  t: Stand,
): Promise<
  { organization: string; supplier: string; contractNumber: string; sampleRef: string } | undefined
> {
  const list = await t.rest("GET", "/v1/documents/purchases", { query: { posted: "true", limit: "50" } });
  for (const d of ((list.body.data as Json[] | undefined) ?? []).slice(0, 30)) {
    if (isDocument16(d.number)) continue;
    const got = await t.rest("GET", `/v1/documents/purchases/${String(d.id)}`);
    const doc = (got.body.data ?? {}) as Json;
    if ((doc.attributes as Json | undefined)?.ВидОперации !== "Импорт") continue;
    const [organization, supplier, contract] = [doc.organization, doc.counterparty, doc.contract].map(refId);
    if (!organization || !supplier || !contract) continue;
    const c = await t.rest("GET", `/v1/catalogs/contracts/${contract}`);
    const terms = (c.body.data as Json | undefined)?.attributes as Json | undefined;
    const number = String(terms?.НомерДоговора ?? "").trim();
    if (!number) continue;
    const rows = await t.rest("GET", `/v1/documents/purchases/${String(d.id)}/lines/Товары`, {
      query: { limit: "20" },
    });
    for (const row of (rows.body.data as Json[] | undefined) ?? []) {
      const item = refId(row.Номенклатура_Key);
      if (!item) continue;
      const card = await t.rest("GET", `/v1/catalogs/items/${item}`);
      const attrs = ((card.body.data as Json | undefined)?.attributes ?? {}) as Json;
      if (/^\d{10}$/.test(String(attrs.КодТНВЭД ?? "")) && attrs.Услуга !== true)
        return { organization, supplier, contractNumber: number, sampleRef: item };
    }
  }
  return undefined;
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
      // Строка старта на каждый запуск; после перезапуска журнал на диске не пуст — loaded ≥ 1.
      const restoredLog = restoredFromLogs(t.logs());
      t.check(
        "лог старта: rest operations restored (после перезапуска loaded ≥ 1)",
        restoredLog.length >= 3 && restoredLog.slice(1).every((n) => n >= 1),
        `стартов в логе: ${restoredLog.length}, loaded: ${restoredLog.join(", ") || "—"}`,
      );
      const unknown = await t.rest("GET", "/v1/operations", { query: { status: "outcome_unknown" } });
      t.check("GET /v1/operations?status=outcome_unknown → 200", unknown.status === 200, `${unknown.status}`);
    },
  },
  {
    pr: "PR 2",
    name: "построчная правка /lines: PATCH, POST, DELETE, суммы клиента, repost",
    async run(t) {
      // Образец — проведённая реализация базы с услугами (только чтение): шапка и строка со счетами и субконто, чтобы
      // документ ZZ-TEST проводился. Суммы строк считает стенд (он здесь клиент), коннектор их не считает.
      const sales = await t.rest("GET", "/v1/documents/sales", { query: { posted: "true", limit: "30" } });
      let template: { header: Json; row: Json } | undefined;
      for (const s of (sales.body.data as Json[] | undefined) ?? []) {
        if (isDocument16(s.number)) continue;
        const rows = await t.rest("GET", `/v1/documents/sales/${String(s.id)}/lines/Услуги`, {
          query: { limit: "1" },
        });
        const row = (rows.body.data as Json[] | undefined)?.[0];
        if (!row || !(Number(row.Сумма) > 0)) continue;
        const got = await t.rest("GET", `/v1/documents/sales/${String(s.id)}`);
        if (got.status === 200) template = { header: got.body.data as Json, row };
        if (template) break;
      }
      if (!template) {
        t.check("образец: проведённая реализация с услугами", false, "не найдена — сценарий пропущен");
        return;
      }
      const ratio = Number(template.row.СуммаНДС ?? 0) / Number(template.row.Сумма);
      const money = (x: number) => Math.round(x * 100) / 100;
      const line = (qty: number, text: string): Json => ({
        ...rowFromTemplate(template.row),
        Содержание: `${t.tag} ${text}`,
        Количество: qty,
        Цена: 100,
        Сумма: 100 * qty,
        СуммаНДС: money(100 * qty * ratio),
      });
      const vatIncluded = (template.header.attributes as Json | undefined)?.СуммаВключаетНДС !== false;
      const created = await t.preview("POST", "/v1/documents/sales", {
        ...headerFromTemplate(template.header),
        comment: `${t.tag} PR2 строки`,
        amount: vatIncluded ? 200 : money(200 + 2 * money(100 * ratio)),
        tables: { Услуги: [line(1, "строка 1"), line(1, "строка 2")] },
      });
      const done = created.status === 202 ? await t.confirm(String(created.body.operationId)) : created;
      const id = String(done.body.id ?? "");
      if (done.status === 201) t.track(`/v1/documents/sales/${id}`);
      t.check(
        "реализация ZZ-TEST с двумя строками услуг → 201",
        done.status === 201,
        `${done.status} ${String(done.body.code ?? "")}`,
      );
      if (done.status !== 201) return;
      const lines = `/v1/documents/sales/${id}/lines/Услуги`;
      const apply = async (
        name: string,
        method: string,
        path: string,
        body?: Json,
        query?: Record<string, string>,
      ) => {
        const p = await t.preview(method, path, body, query);
        const c = p.status === 202 ? await t.confirm(String(p.body.operationId)) : p;
        t.check(
          name,
          p.status === 202 && c.status === 200,
          `${p.status} → ${c.status} ${String(c.body.outcome ?? c.body.code ?? "")}`,
        );
        return { preview: p, confirmed: c };
      };

      const noSums = await t.preview("PATCH", `${lines}/2`, { Количество: 3 });
      t.check(
        "PATCH строки без Сумма/СуммаНДС → 422 missing_fields (коннектор не считает)",
        noSums.status === 422 && noSums.body.code === "missing_fields",
        `${noSums.status} ${String(noSums.body.code ?? "")}`,
      );
      const patched = await apply(
        "PATCH lines/Услуги/2 (количество + суммы) → confirm",
        "PATCH",
        `${lines}/2`,
        {
          Количество: 3,
          Сумма: 300,
          СуммаНДС: money(300 * ratio),
        },
      );
      const changes = (patched.preview.body.changes as Json[] | undefined) ?? [];
      t.check(
        "предпросмотр: «строка 2: Количество 1 → 3»",
        changes.some((c) => String(c.text ?? "").includes("строка 2: Количество 1 → 3")),
        changes.map((c) => String(c.text)).join("; "),
      );
      await apply("POST lines/Услуги (строка в конец) → confirm", "POST", lines, line(1, "строка 3"));
      await apply("DELETE lines/Услуги/1 → confirm", "DELETE", `${lines}/1`);

      const after = await t.rest("GET", lines);
      const rows = (after.body.data as Json[] | undefined) ?? [];
      t.check(
        "строки после правок: [3 шт × 100, 1 шт × 100], номера 1, 2",
        rows.length === 2 &&
          rows.map((r) => String(r.LineNumber)).join(",") === "1,2" &&
          Number(rows[0]?.Количество) === 3 &&
          Number(rows[0]?.Сумма) === 300 &&
          Number(rows[1]?.Сумма) === 100,
        rows
          .map(
            (r) =>
              `${String(r.LineNumber)}: ${String(r.Количество)} × ${String(r.Цена)} = ${String(r.Сумма)}`,
          )
          .join("; "),
      );
      const docNow = await t.rest("GET", `/v1/documents/sales/${id}`);
      const data = (docNow.body.data ?? {}) as Json;
      const included = (data.attributes as Json | undefined)?.СуммаВключаетНДС !== false;
      const expected = money(400 + (included ? 0 : rows.reduce((n, r) => n + Number(r.СуммаНДС ?? 0), 0)));
      t.check(
        "СуммаДокумента в 1С = сумма строк, присланных клиентом",
        Number(data.amount) === expected,
        `amount ${String(data.amount)}, ожидали ${expected}`,
      );

      await apply("провести (actions/post) → confirm", "POST", `/v1/documents/sales/${id}/actions/post`);
      const edit = { Количество: 2, Сумма: 200, СуммаНДС: money(200 * ratio) };
      const rejected = await t.preview("PATCH", `${lines}/2`, edit);
      t.check(
        "PATCH строки проведённого → 409 document_posted",
        rejected.status === 409 && rejected.body.code === "document_posted",
        `${rejected.status} ${String(rejected.body.code ?? "")}`,
      );
      const repost = await apply("PATCH lines ?postedPolicy=repost → confirm", "PATCH", `${lines}/2`, edit, {
        postedPolicy: "repost",
      });
      t.check(
        "repost: три шага, документ снова проведён",
        ((repost.preview.body.card as Json | undefined)?.steps as unknown[] | undefined)?.length === 3 &&
          repost.confirmed.body.posted === true,
        `posted=${String(repost.confirmed.body.posted)}`,
      );
    },
  },
  {
    pr: "PR 3",
    name: "сценарий quick-invoice через MCP-инструмент: предпросмотр → confirm → GET и печать, повтор без дубля",
    async run(t, { counterparty, shared }) {
      // Покупатель — контрагент ZZ-TEST стенда; услуга — новая номенклатура «ZZ-TEST …» (DECISIONS2 #11). Комментария у
      // инструмента нет: метка — в наименовании и содержании строки (по ней же стенд защищает счёт при уборке).
      const path = "/v1/workflows/quick-invoice";
      const service = `${t.tag} PR3 услуга`;
      const body: Json = {
        buyer: counterparty,
        lines: [
          { name: service, content: service, quantity: 1, price: 1000, kind: "service", createNew: true },
        ],
      };
      const batch = await t.preview("POST", path, { ...body, batchKey: "zz-test" });
      t.check(
        "batchKey в теле → 422 unknown_field (DECISIONS2 #6)",
        batch.status === 422 && batch.body.code === "unknown_field" && batch.body.field === "batchKey",
        `${batch.status} ${String(batch.body.code ?? "")}`,
      );
      const p = await t.preview("POST", path, body);
      const op = String(p.body.operationId ?? "");
      t.check(
        "POST /v1/workflows/quick-invoice → 202, операция вида tool",
        p.status === 202 && p.body.kind === "tool" && !!op,
        `${p.status} ${String(p.body.kind ?? p.body.code ?? "")} ${String(p.body.detail ?? "")}`,
      );
      if (p.status !== 202) return;
      const card = (p.body.card ?? {}) as Json;
      const steps = (card.steps as Json[] | undefined) ?? [];
      t.check(
        "карточка: шаги с plannedId (номенклатура, счёт), пометка про НДС строки",
        steps.length >= 2 &&
          steps.every((s) => typeof s.plannedId === "string") &&
          ((card.notes as string[] | undefined) ?? []).some((n) => n.includes("НДС строки рассчитан")),
        steps.map((s) => String(s.title)).join("; "),
      );
      const done = await t.confirm(op);
      const id = String(done.body.id ?? "");
      const ids = (((done.body.data as Json | undefined)?.ids as Json[] | undefined) ?? []).filter(
        (x) => typeof x.location === "string",
      );
      // Сначала документ (уборка отменяет проведение и помечает документы раньше справочников).
      for (const x of ids) t.track(String(x.location));
      t.check(
        "confirm → 201, Location счёта, ids шагов",
        done.status === 201 &&
          done.headers.get("location") === `/v1/documents/customer-invoices/${id}` &&
          id === p.body.plannedId &&
          ids.length === steps.length,
        `${done.status} ${String(done.body.outcome ?? done.body.code ?? "")} ids=${ids.length}`,
      );
      if (done.status !== 201) return;
      shared.invoice = id;
      const item = ids.find((x) => x.resource === "items");
      if (item) shared.service = item.id;
      const inv = await t.rest("GET", `/v1/documents/customer-invoices/${id}`);
      const data = (inv.body.data ?? {}) as Json;
      t.check(
        "GET счёта: непроведён, сумма 1000",
        inv.status === 200 && data.posted === false && Number(data.amount) === 1000,
        `${inv.status} posted=${String(data.posted)} amount=${String(data.amount)}`,
      );
      const pdf = await t.rest("GET", `/v1/documents/customer-invoices/${id}/print/invoice`);
      t.check(
        "печать счёта (ссылка из результата) → PDF",
        pdf.status === 200 && (pdf.headers.get("content-type") ?? "").includes("application/pdf"),
        `${pdf.status} ${pdf.headers.get("content-type") ?? ""}`,
      );
      const replay = await t.confirm(op);
      const same = await t.rest("GET", "/v1/documents/customer-invoices", {
        query: { counterparty, deleted: "include", posted: "any", limit: "50" },
      });
      const found = ((same.body.data as Json[] | undefined) ?? []).filter((d) => d.id === id);
      t.check(
        "повторный confirm → replayed, второго счёта нет",
        replay.body.replayed === true && replay.body.id === id && found.length === 1,
        `replayed=${String(replay.body.replayed)}, найдено ${found.length}`,
      );
    },
  },
  {
    pr: "PR 4",
    name: "сценарии quick-sale (по счёту PR 3), reconciliation (прошлый месяц), services-receipt (ZZ-TEST)",
    async run(t, { counterparty, shared }) {
      /** Предпросмотр → confirm → Location и печать по ссылке → повтор confirm без дубля; созданное — в уборку. */
      const flow = async (
        name: string,
        body: Json,
        target: string,
        expect: {
          print?: string;
          /** Ответ на 200 needs_input (DECISIONS2 #5): новое тело или undefined — ответить нечем. */
          answer?: (questions: string[]) => Promise<Json | undefined>;
        } = {},
      ): Promise<string | undefined> => {
        const path = `/v1/workflows/${name}`;
        let p = await t.preview("POST", path, body);
        if (p.status === 200 && p.body.status === "needs_input" && expect.answer) {
          const asked = needsInputQuestions(p.body);
          line(`  ${name}: needs_input — не хватило данных: ${asked.join(" | ") || "вопросов нет"}`);
          t.check(
            `${name}: needs_input — операции нет, вопросы перечислены`,
            typeof p.body.operationId !== "string" && asked.length > 0,
            asked.join(" | "),
          );
          const next = await expect.answer(asked);
          if (next) p = await t.preview("POST", path, next);
        }
        const op = String(p.body.operationId ?? "");
        const asked = p.body.status === "needs_input" ? needsInputQuestions(p.body).join(" | ") : "";
        t.check(
          `POST ${path} → 202, операция вида tool`,
          p.status === 202 && p.body.kind === "tool" && !!op,
          `${p.status} ${String(p.body.kind ?? p.body.status ?? p.body.code ?? "")} ${String(p.body.detail ?? asked)}`,
        );
        if (p.status !== 202) return undefined;
        const done = await t.confirm(op);
        const id = String(done.body.id ?? "");
        const data = (done.body.data ?? {}) as Json;
        for (const x of ((data.ids as Json[] | undefined) ?? []).filter(
          (i) => typeof i.location === "string",
        ))
          t.track(String(x.location));
        t.check(
          `${name}: confirm → 201, Location ${target}/{id}, не проведён`,
          done.status === 201 &&
            done.headers.get("location") === `${target}/${id}` &&
            id === p.body.plannedId &&
            done.body.posted === false,
          `${done.status} ${String(done.body.outcome ?? done.body.code ?? "")} ${String(done.body.detail ?? "")}`,
        );
        if (done.status !== 201) return undefined;
        const doc = await t.rest("GET", `${target}/${id}`);
        t.check(
          `${name}: GET документа — непроведён`,
          doc.status === 200 && (doc.body.data as Json | undefined)?.posted === false,
          `${doc.status} posted=${String((doc.body.data as Json | undefined)?.posted)}`,
        );
        const print = ((data.print as Json[] | undefined) ?? []).find((x) => x.form === expect.print);
        if (expect.print) {
          const pdf = print ? await t.rest("GET", String(print.path)) : undefined;
          t.check(
            `${name}: печать ${expect.print} по ссылке из результата → PDF`,
            pdf?.status === 200 && (pdf.headers.get("content-type") ?? "").includes("application/pdf"),
            `${pdf?.status ?? "нет ссылки"} ${pdf?.headers.get("content-type") ?? ""}`,
          );
        }
        const replay = await t.confirm(op);
        t.check(
          `${name}: повторный confirm → replayed`,
          replay.body.replayed === true && replay.body.id === id,
          `replayed=${String(replay.body.replayed)}`,
        );
        return id;
      };

      // 1. Реализация «на основании» счёта PR 3 (ZZ-TEST во всех строках — защита стенда перечитывает счёт).
      if (typeof shared.invoice !== "string")
        t.check("quick-sale: счёт PR 3", false, "счёта PR 3 нет — реализация пропущена");
      else {
        const sale = await flow(
          "quick-sale",
          { basis: shared.invoice, print: "none" },
          "/v1/documents/sales",
          {
            print: "service-act",
          },
        );
        if (sale) {
          const got = await t.rest("GET", `/v1/documents/sales/${sale}`);
          const attrs = ((got.body.data as Json | undefined)?.attributes ?? {}) as Json;
          t.check(
            "quick-sale: ДокументОснование — счёт PR 3; счёт не проведён сценарием",
            String(attrs.ДокументОснование ?? "") === shared.invoice &&
              ((await t.rest("GET", `/v1/documents/customer-invoices/${shared.invoice}`)).body.data as Json)
                ?.posted === false,
            String(attrs.ДокументОснование ?? ""),
          );
        }
      }

      // 2. Акт сверки за прошлый месяц для того же контрагента ZZ-TEST (цифры — из регистра 1С).
      const period = previousMonth();
      await flow(
        "reconciliation",
        { counterparty, from: period.from, to: period.to },
        "/v1/documents/reconciliation-acts",
        { print: "reconciliation" },
      );

      // 3. Поступление услуг от контрагента ZZ-TEST с комментарием ZZ-TEST; услуга — номенклатура ZZ-TEST из PR 3.
      // У 7210 на Aru есть субконто «Статьи затрат»: без costArticle инструмент отвечает needs_input (живой прогон
      // 16.12.2026) — стенд печатает, чего не хватило, и отвечает статьёй затрат базы: сначала «ZZ-TEST …», иначе
      // первой статьёй (справочник только читается, ссылка — в документе ZZ-TEST). Договор поступлению без
      // проведения не нужен (инструмент лишь предупреждает), стенд его не передаёт и не создаёт.
      if (typeof shared.service !== "string")
        t.check(
          "services-receipt: услуга ZZ-TEST из PR 3",
          false,
          "номенклатуры PR 3 нет — поступление пропущено",
        );
      else {
        const receipt: Json = {
          counterpartyRef: counterparty,
          comment: `${t.tag} PR4 поступление услуг`,
          expenseAccount: "7210",
          settlementAccount: "3310",
          lines: [{ nomenclatureRef: shared.service, content: `${t.tag} PR4 услуга`, price: 500 }],
        };
        await flow("services-receipt", receipt, "/v1/documents/purchases", {
          answer: async (asked) => {
            const missing = servicesReceiptMissing(asked);
            if (missing.other.length)
              line(`  services-receipt: на это стенд не отвечает: ${missing.other.join(" | ")}`);
            if (!missing.costArticle || missing.other.length) return undefined;
            const pick = async (query: Record<string, string>) =>
              (
                (await t.rest("GET", "/v1/catalogs/cost-items", { query: { limit: "1", ...query } })).body
                  .data as Json[] | undefined
              )?.[0];
            const article = (await pick({ q: ZZ })) ?? (await pick({}));
            if (!article) {
              line("  services-receipt: статей затрат на базе нет — ответить нечем");
              return undefined;
            }
            line(
              `  services-receipt: ответ — costArticle «${String(article.name ?? "")}» (${String(article.id)}), статья только читается`,
            );
            return { ...receipt, costArticle: String(article.id) };
          },
        });
      }
    },
  },
  {
    pr: "PR 5",
    name: "import-receipt (+ copy-import-item) и kitting-edvs: запись ZZ-TEST по данным Aru или только предпросмотр",
    async run(t, { counterparty }) {
      const IMPORT = "/v1/workflows/import-receipt";
      const COPY = "/v1/catalogs/items/actions/copy-import-item";
      const stamp = Date.now().toString(36).toUpperCase();
      const today = kzLocalNow().slice(0, 10);
      const noOperation = (r: Reply) => typeof r.body.operationId !== "string";
      const statusOf = (r: Reply) =>
        `${r.status} ${String(r.body.status ?? r.body.code ?? "")} ${String(r.body.detail ?? "")}`.trim();

      // ── 1. import-receipt. Образец — проведённое поступление «Импорт» базы (только чтение).
      const sample = await importSample(t);
      if (!sample) {
        // Данных импорта на Aru нет — только предпросмотр (форма вопросов answers): ни операции, ни записи.
        const p = await t.preview("POST", IMPORT, {
          ...importReceiptBody({
            tag: t.tag,
            stamp,
            date: today,
            supplier: counterparty,
            contractNumber: ZZ,
          }),
          answers: {},
        });
        t.check(
          "import-receipt без импорта на Aru: только предпросмотр — needs_input или 422, операции нет",
          ((p.status === 200 && p.body.status === "needs_input") || p.status === 422) && noOperation(p),
          statusOf(p),
        );
      } else {
        const body = importReceiptBody({ tag: t.tag, stamp, date: today, ...sample });
        const asked = await t.preview("POST", IMPORT, body);
        const action = ((asked.body.actions as Json[] | undefined) ?? [])[0];
        t.check(
          "import-receipt с новым артикулом ZZ-TEST → 200 needs_input с действием copy-import-item",
          asked.status === 200 &&
            asked.body.status === "needs_input" &&
            action?.path === COPY &&
            noOperation(asked),
          statusOf(asked),
        );
        if (action) {
          const copy = await t.preview("POST", COPY, action.body as Json);
          const copied = copy.status === 202 ? await t.confirm(String(copy.body.operationId)) : copy;
          const item = String(copied.body.id ?? "");
          if (copied.status === 201) t.track(`/v1/catalogs/items/${item}`);
          t.check(
            "copy-import-item (наименование ZZ-TEST) → 202 → confirm 201, Location карточки",
            copy.status === 202 &&
              copied.status === 201 &&
              copied.headers.get("location") === `/v1/catalogs/items/${item}`,
            `${copy.status} → ${statusOf(copied)}`,
          );
          const replay = copied.status === 201 ? await t.confirm(String(copy.body.operationId)) : undefined;
          t.check("copy-import-item: повторный confirm → replayed", replay?.body.replayed === true);
          if (copied.status === 201) {
            const p = await t.preview("POST", IMPORT, body);
            const done = p.status === 202 ? await t.confirm(String(p.body.operationId)) : p;
            const id = String(done.body.id ?? "");
            if (done.status === 201) t.track(`/v1/documents/purchases/${id}`);
            t.check(
              "import-receipt после создания товара → 202 → confirm 201, не проведено",
              p.status === 202 &&
                done.status === 201 &&
                done.body.posted === false &&
                id === p.body.plannedId,
              `${p.status} → ${statusOf(done)}`,
            );
            if (done.status === 201) {
              const rows = await t.rest("GET", `/v1/documents/purchases/${id}/lines/Товары`);
              const doc = await t.rest("GET", `/v1/documents/purchases/${id}`);
              const attrs = ((doc.body.data as Json | undefined)?.attributes ?? {}) as Json;
              const goods = (rows.body.data as Json[] | undefined) ?? [];
              t.check(
                "поступление: «Импорт», строка — созданный товар ZZ-TEST, комментарий с ТОРГ-12 ZZ-TEST",
                attrs.ВидОперации === "Импорт" &&
                  goods.length === 1 &&
                  refId(goods[0]?.Номенклатура_Key) === item &&
                  String(attrs.Комментарий ?? "").includes(ZZ),
                `${String(attrs.ВидОперации)}; строк ${goods.length}`,
              );
              const replayed = await t.confirm(String(p.body.operationId));
              const again = await t.preview("POST", IMPORT, body);
              t.check(
                "повтор confirm → replayed; та же ТОРГ-12 ещё раз → 200 already_applied, без операции",
                replayed.body.replayed === true &&
                  again.status === 200 &&
                  again.body.status === "already_applied" &&
                  again.body.id === id &&
                  noOperation(again),
                `replayed=${String(replayed.body.replayed)}; ${statusOf(again)}`,
              );
            }
          }
        }
      }

      // ── 2. kitting-edvs — только предпросмотр (основание — комплектация базы, не ZZ-TEST; confirm стенд не шлёт).
      const KITTING = "/v1/workflows/kitting-edvs";
      const kits = await t.rest("GET", "/v1/documents/kitting", { query: { posted: "true", limit: "20" } });
      const kit = ((kits.body.data as Json[] | undefined) ?? []).find((d) => !isDocument16(d.number));
      if (!kit) {
        const p = await t.preview("POST", KITTING, {
          basisRef: "7a3f0000-0000-4000-8000-000000000005",
          date: kzLocalNow(),
        });
        t.check(
          "kitting-edvs без комплектации на Aru: предпросмотр по несуществующему основанию — ошибка, операции нет",
          p.status >= 400 && noOperation(p),
          statusOf(p),
        );
        return;
      }
      const organization = refId(kit.organization);
      const p = await t.preview("POST", KITTING, {
        basisRef: String(kit.id),
        ...(organization ? { organizationRef: organization } : {}),
        date: kzLocalNow(),
      });
      const steps = ((p.body.card as Json | undefined)?.steps as Json[] | undefined) ?? [];
      t.check(
        "kitting-edvs по комплектации базы → 200 needs_input / already_applied или 202 (черновик + источник изделия)",
        (p.status === 200 && ["needs_input", "already_applied"].includes(String(p.body.status))) ||
          (p.status === 202 &&
            p.body.kind === "tool" &&
            steps[0]?.path === "/v1/e-docs/virtual-warehouse-docs" &&
            steps.some((s) => s.path === "/v1/catalogs/origin-sources")),
        statusOf(p),
      );
      if (p.status === 202) {
        const cancel = await t.rest("POST", `/v1/operations/${String(p.body.operationId)}/cancel`);
        t.check(
          "kitting-edvs: предпросмотр отменён (confirm на стенде запрещён)",
          cancel.status === 200 && cancel.body.status === "cancelled",
          statusOf(cancel),
        );
      }
    },
  },
  {
    pr: "PR 6",
    name: "чтение уровня A второй волны: 200 или 424 (не 501), объект, строки, проводки, фильтр по строкам",
    async run(t) {
      // Только чтение: ни предпросмотров, ни записи. Неопубликованное не публикуется (DECISIONS2 #8б).
      const table: string[] = [];
      for (const path of LEVEL_A_READS) {
        const name = path.split("/").pop()!;
        const list = await t.rest("GET", path, { query: { limit: "5" } });
        const verdict = levelAVerdict(list.status, list.body.code);
        t.check(
          `${name}: 200 или 424 not_published`,
          !!verdict,
          `${list.status} ${String(list.body.code ?? "")}`,
        );
        const rows = (list.body.data as Json[] | undefined) ?? [];
        table.push(`${name}=${verdict === "published" ? `да (${rows.length})` : (verdict ?? list.status)}`);
        const doc = path.startsWith("/v1/documents/");
        if (doc) {
          const schema = await t.rest("GET", `/v1/schema/${name}`);
          t.check(
            `${name}: /v1/schema — подсказка проводок из KZ_FLOW`,
            schema.status === 200 &&
              typeof (schema.body.postingHints as Json | undefined)?.postings === "string",
            `${schema.status}`,
          );
        }
        const first = rows.find((r) => !isDocument16(r.number));
        if (verdict !== "published" || !first) continue;
        const id = String(first.id);
        const one = await t.rest("GET", `${path}/${id}`);
        t.check(
          `${name}/{id} → 200`,
          one.status === 200 && (one.body.data as Json)?.id === id,
          `${one.status}`,
        );
        if (!doc) continue;
        const lines = await t.rest("GET", `${path}/${id}/lines`);
        const entries = await t.rest("GET", `${path}/${id}/entries`);
        t.check(
          `${name}/{id}/lines и /entries → 200`,
          lines.status === 200 && entries.status === 200,
          `${lines.status} ${entries.status}`,
        );
        // Фильтр по строкам: товар первой строки «Товары» → этот документ есть в выборке по item.
        const tables = ((lines.body.tables as Json[] | undefined) ?? []).map((x) => x.name);
        if (!tables.includes("Товары")) continue;
        const goods = await t.rest("GET", `${path}/${id}/lines/Товары`, { query: { limit: "1" } });
        const item = refId(((goods.body.data as Json[] | undefined) ?? [])[0]?.Номенклатура_Key);
        if (!item) continue;
        const byItem = await t.rest("GET", path, { query: { item, limit: "200" } });
        t.check(
          `${name}?item=<товар первой строки> — документ в выборке (набор строк части)`,
          byItem.status === 200 && ((byItem.body.data as Json[] | undefined) ?? []).some((d) => d.id === id),
          `${byItem.status} ${String(byItem.body.code ?? "")}`,
        );
      }
      const publication = await t.rest("GET", "/v1/system/publication");
      const planned = ((publication.body.data as Json | undefined)?.planned as string[] | undefined) ?? [];
      t.check(
        "publication: уровень A не в planned",
        publication.status === 200 && LEVEL_A_READS.every((p) => !planned.includes(p)),
        `${publication.status}`,
      );
      // Итог для описания PR: что из уровня A опубликовано на этой базе.
      t.check("уровень A на базе (опубликован — да, иначе not_published)", true, table.join(", "));
    },
  },
  {
    pr: "PR 7",
    name: "запись уровня A: черновики ZZ-TEST → confirm → post → 409 → repost → unpost; ценная бумага; доп. расходы без распределения",
    async run(t, { counterparty, shared }) {
      // Только объекты ZZ-TEST (DECISIONS2 #11): документы склада и ОС можно проводить, затем отменить проведение;
      // всё созданное уборка помечает на удаление. Неопубликованное на Aru — только юнит-тесты (DECISIONS2 #8б).
      const statusOf = (r: Reply) =>
        `${r.status} ${String(r.body.outcome ?? r.body.status ?? r.body.code ?? "")} ${String(r.body.detail ?? "")}`.trim();
      const published = async (path: string): Promise<boolean> => {
        const list = await t.rest("GET", path, { query: { limit: "1" } });
        const verdict = levelAVerdict(list.status, list.body.code);
        if (verdict !== "published")
          t.check(
            `${path}: не опубликован — запись только юнит-тестами (DECISIONS2 #8б)`,
            verdict === "not_published",
            statusOf(list),
          );
        return verdict === "published";
      };
      const first = async (path: string, query: Record<string, string> = {}): Promise<Json | undefined> => {
        const list = await t.rest("GET", path, { query: { limit: "30", ...query } });
        return ((list.body.data as Json[] | undefined) ?? []).find((d) => !isDocument16(d.number));
      };

      /**
       * Документ уровня A: предпросмотр (карточка — правила и ожидаемые проводки) → confirm 201 непроведённым →
       * повтор confirm без дубля → [провести → PATCH проведённого 409 → repost → отменить проведение].
       */
      const docFlow = async (resource: string, body: Json, opts: { post: boolean }) => {
        const path = `/v1/documents/${resource}`;
        const p = await t.preview("POST", path, body);
        const card = (p.body.card ?? {}) as Json;
        t.check(
          `${resource}: POST → 202, карточка — «что API не считает» и ожидаемые проводки KZ_FLOW`,
          p.status === 202 &&
            typeof (card.postingHints as Json | undefined)?.postings === "string" &&
            ((card.notes as string[] | undefined) ?? []).some((n) => n.includes("непроведённым")),
          statusOf(p),
        );
        if (p.status !== 202) return undefined;
        const done = await t.confirm(String(p.body.operationId));
        const id = String(done.body.id ?? "");
        if (done.status === 201) t.track(`${path}/${id}`);
        t.check(
          `${resource}: confirm → 201, черновик не проведён`,
          done.status === 201 && done.body.posted === false && id === p.body.plannedId,
          statusOf(done),
        );
        if (done.status !== 201) return undefined;
        const replay = await t.confirm(String(p.body.operationId));
        t.check(`${resource}: повторный confirm → replayed`, replay.body.replayed === true);
        if (!opts.post) return id;

        const obj = `${path}/${id}`;
        const post = await t.preview("POST", `${obj}/actions/post`);
        const posted = post.status === 202 ? await t.confirm(String(post.body.operationId)) : post;
        if (postRefusedByData(posted.status, posted.body.code)) {
          t.check(
            `${resource}: проведение — 1С отказала по данным базы (путь API проверен, repost пропущен)`,
            true,
            statusOf(posted),
          );
          return id;
        }
        t.check(
          `${resource}: провести (отдельное согласие) → posted`,
          posted.status === 200 && posted.body.posted === true,
          statusOf(posted),
        );
        if (posted.body.posted !== true) return id;
        const edit = { comment: `${String(body.comment)} (правка)` };
        const rejected = await t.preview("PATCH", obj, edit);
        t.check(
          `${resource}: PATCH проведённого → 409 document_posted`,
          rejected.status === 409 && rejected.body.code === "document_posted",
          statusOf(rejected),
        );
        const repost = await t.preview("PATCH", obj, edit, { postedPolicy: "repost" });
        const reposted = repost.status === 202 ? await t.confirm(String(repost.body.operationId)) : repost;
        t.check(
          `${resource}: ?postedPolicy=repost → три шага, снова проведён`,
          ((repost.body.card as Json | undefined)?.steps as unknown[] | undefined)?.length === 3 &&
            reposted.body.posted === true,
          statusOf(reposted),
        );
        const unpost = await t.preview("POST", `${obj}/actions/unpost`);
        const unposted = unpost.status === 202 ? await t.confirm(String(unpost.body.operationId)) : unpost;
        t.check(
          `${resource}: отменить проведение → не проведён`,
          unposted.status === 200 && unposted.body.posted === false,
          statusOf(unposted),
        );
        return id;
      };

      const comment = (what: string) => `${t.tag} PR7 ${what}`;

      // ── 1. Перемещение товаров: строка — из проведённого перемещения базы (только чтение), количество 1. Склада
      // два — проводим; один — только черновик (смена счёта на одном складе требует счетов образца).
      if (await published("/v1/documents/goods-transfers")) {
        const sample = await first("/v1/documents/goods-transfers", { posted: "true" });
        const rows = sample
          ? await t.rest("GET", `/v1/documents/goods-transfers/${String(sample.id)}/lines/Товары`, {
              query: { limit: "1" },
            })
          : undefined;
        const row = (rows?.body.data as Json[] | undefined)?.[0];
        const header = sample
          ? ((await t.rest("GET", `/v1/documents/goods-transfers/${String(sample.id)}`)).body.data as Json)
          : undefined;
        const attrs = (header?.attributes ?? {}) as Json;
        const from = refId(attrs.СкладОтправитель_Key);
        const to = refId(attrs.СкладПолучатель_Key);
        if (!row || !from || !to)
          // Нет образца на базе (на Aru проведённых перемещений нет) — это данные, а не ошибка коннектора: запись
          // перемещения покрыта юнит-тестами (test/rest-wave2-write.test.ts), здесь — отдельный статус.
          t.skip(
            "goods-transfers: образец — проведённое перемещение со строкой",
            sample
              ? `у перемещения ${String(sample.number ?? sample.id)} нет строки Товары или складов`
              : "проведённых перемещений на базе нет",
          );
        else
          await docFlow(
            "goods-transfers",
            {
              comment: comment("перемещение"),
              СкладОтправитель_Key: from,
              СкладПолучатель_Key: to,
              tables: { Товары: [{ ...rowFromTemplate(row), Количество: 1 }] },
            },
            { post: from !== to },
          );
      }

      // ── 2. Инвентаризация (проводок нет): склад — первый склад базы, без строк.
      if (await published("/v1/documents/inventory-counts")) {
        const warehouse = await first("/v1/catalogs/warehouses");
        if (!warehouse) t.skip("inventory-counts: склад базы", "складов на базе нет");
        else
          await docFlow(
            "inventory-counts",
            { comment: comment("инвентаризация"), Склад_Key: String(warehouse.id) },
            { post: true },
          );
      }

      // ── 3. Установка цен: цена 1 ₸ услуги ZZ-TEST из PR 3 (цены чужой номенклатуры не трогаем).
      if (await published("/v1/documents/price-settings")) {
        const priceType = await first("/v1/catalogs/price-types");
        const tenge = await first("/v1/catalogs/currencies", { code: "398" });
        if (typeof shared.service !== "string" || !priceType || !tenge)
          t.check(
            "price-settings: услуга ZZ-TEST (PR 3), тип цен, тенге",
            false,
            `услуга ${String(shared.service ?? "нет")}, тип цен ${priceType ? "есть" : "нет"}, тенге ${tenge ? "есть" : "нет"} — пропущено`,
          );
        else
          await docFlow(
            "price-settings",
            {
              comment: comment("цены"),
              ТипЦен_Key: String(priceType.id),
              tables: {
                Товары: [{ Номенклатура_Key: shared.service, Цена: 1, Валюта_Key: String(tenge.id) }],
              },
            },
            { post: true },
          );
      }

      // ── 4. Доп. расходы (DECISIONS2 #8а): без суммы — 422; с суммой — черновик без распределения (не проводим).
      if (await published("/v1/documents/additional-costs")) {
        const base = { comment: comment("доп. расходы"), counterparty };
        const missing = await t.preview("POST", "/v1/documents/additional-costs", base);
        t.check(
          "additional-costs: без суммы → 422 missing_fields (сумму задаёт клиент)",
          missing.status === 422 && missing.body.code === "missing_fields",
          statusOf(missing),
        );
        const p = await t.preview("POST", "/v1/documents/additional-costs", { ...base, amount: 1 });
        const notes = ((p.body.card as Json | undefined)?.notes as string[] | undefined) ?? [];
        t.check(
          "additional-costs: amount 1 → 202, заметка «без распределения»",
          p.status === 202 &&
            notes.some((n) => n.includes("DECISIONS2 #8а") || n.includes("не распределяет")),
          statusOf(p),
        );
        if (p.status === 202) {
          const done = await t.confirm(String(p.body.operationId));
          if (done.status === 201) t.track(`/v1/documents/additional-costs/${String(done.body.id)}`);
          t.check(
            "additional-costs: confirm → 201, черновик без распределения",
            done.status === 201,
            statusOf(done),
          );
        }
      }

      // ── 5. Принятие к учёту ОС — только если на базе есть ОС «ZZ-TEST» (план PR 7, вопрос 11): черновик без
      // проведения (проведение требует вложений на 2930 у этого ОС).
      if (await published("/v1/documents/fixed-asset-acceptance")) {
        const os = await first("/v1/catalogs/fixed-assets", { q: ZZ });
        if (!os || !marked(os.name))
          t.check("fixed-asset-acceptance: ОС ZZ-TEST на базе нет — только юнит-тесты", true);
        else
          await docFlow(
            "fixed-asset-acceptance",
            { comment: comment("принятие ОС"), tables: { ОС: [{ ОсновноеСредство_Key: String(os.id) }] } },
            { post: false },
          );
      }

      // ── 6. Ценная бумага ZZ-TEST: создание (write.catalog.create_security), дубль → 422, правка, пометка — уборкой.
      if (await published("/v1/catalogs/securities")) {
        const name = `${t.tag} PR7 ценная бумага`;
        const p = await t.preview("POST", "/v1/catalogs/securities", { name });
        const done = p.status === 202 ? await t.confirm(String(p.body.operationId)) : p;
        const id = String(done.body.id ?? "");
        if (done.status === 201) t.track(`/v1/catalogs/securities/${id}`);
        t.check(
          "securities: POST (ZZ-TEST) → 202 → confirm 201",
          p.status === 202 &&
            (p.body.equivalentTools as string[] | undefined)?.[0] === "write.catalog.create_security" &&
            done.status === 201,
          statusOf(done),
        );
        if (done.status === 201) {
          const dup = await t.preview("POST", "/v1/catalogs/securities", { name });
          t.check(
            "securities: то же наименование ещё раз → 422 invalid_input (дубль не создаём)",
            dup.status === 422 && dup.body.code === "invalid_input" && String(dup.body.detail).includes(id),
            statusOf(dup),
          );
          const edit = await t.preview("PATCH", `/v1/catalogs/securities/${id}`, {
            name: `${name} (правка)`,
          });
          const edited = edit.status === 202 ? await t.confirm(String(edit.body.operationId)) : edit;
          t.check("securities: PATCH наименования → confirm 200", edited.status === 200, statusOf(edited));
        }
      }
    },
  },
  {
    pr: "PR 8",
    name: "чтение уровня B второй волны: 200 или 424 (не 501), объект по id; запись — 405 (только чтение)",
    async run(t) {
      // Только чтение (DECISIONS2 #7, #13; расчёты 1С — DECISIONS #1). Неопубликованное не публикуется (#8б).
      const table: string[] = [];
      for (const path of LEVEL_B_READS) {
        const name = path.split("/").pop()!;
        const list = await t.rest("GET", path, { query: { limit: "1" } });
        const verdict = levelAVerdict(list.status, list.body.code);
        t.check(
          `${name}: 200 или 424 not_published`,
          !!verdict,
          `${list.status} ${String(list.body.code ?? "")}`,
        );
        const rows = (list.body.data as Json[] | undefined) ?? [];
        table.push(
          `${name}=${verdict === "published" ? (rows.length ? "да" : "да (пусто)") : (verdict ?? list.status)}`,
        );
        // У регистров объекта по id нет (только список записей).
        if (verdict !== "published" || path.startsWith("/v1/registers/")) continue;
        const first = rows.find((r) => !isDocument16(r.number));
        if (!first) continue;
        const one = await t.rest("GET", `${path}/${String(first.id)}`);
        t.check(`${name}/{id} → 200`, one.status === 200, `${one.status}`);
      }
      // Запись отвергается до обращения к 1С (405, без предпросмотра); метка ZZ-TEST — на случай ошибки маршрута.
      for (const path of [
        "/v1/payroll/single-payment-calculations",
        "/v1/payroll/salary-deposits",
        "/v1/documents/nonresident-vat",
        "/v1/e-docs/virtual-warehouse-docs",
      ]) {
        const res = await t.rest("POST", path, { body: { comment: `${ZZ} PR 8` } });
        t.check(
          `POST ${path} → 405 (только чтение)`,
          res.status === 405 && res.body.code === "method_not_allowed",
          `${res.status} ${String(res.body.code ?? "")}`,
        );
      }
      const publication = await t.rest("GET", "/v1/system/publication");
      const planned = ((publication.body.data as Json | undefined)?.planned as string[] | undefined) ?? [];
      t.check(
        "publication: planned пуст",
        publication.status === 200 && planned.length === 0,
        planned.join(", "),
      );
      // Итог для описания PR: что из уровня B опубликовано на этой базе.
      t.check("уровень B на базе (опубликован — да, иначе not_published)", true, table.join(", "));
    },
  },
  {
    pr: "PR 9",
    name: "вложение: PDF ZZ-TEST к реализации ZZ-TEST — 415/413, предпросмотр → перезапуск → confirm 201 → те же байты → повтор без дубля",
    async run(t, { counterparty }) {
      // Владелец — новая реализация ZZ-TEST (черновик); файл — «ZZ-TEST …pdf». В конце уборка помечает на удаление и
      // файл (MCP write.entity.mark_for_deletion — удаления вложений через REST нет), и документ.
      const created = await t.preview("POST", "/v1/documents/sales", {
        counterparty,
        comment: `${t.tag} PR9 вложение`,
      });
      const doc = created.status === 202 ? await t.confirm(String(created.body.operationId)) : created;
      const owner = `/v1/documents/sales/${String(doc.body.id ?? "")}`;
      if (doc.status === 201) t.track(owner);
      t.check("реализация ZZ-TEST — владелец вложения → 201", doc.status === 201, `${doc.status}`);
      if (doc.status !== 201) return;
      const path = `${owner}/attachments`;
      const statusOf = (r: Reply) => `${r.status} ${String(r.body.code ?? r.body.status ?? "")}`;

      // Тип и размер проверяются до 1С (в 1С ничего не уходит).
      const pdf = zzTestPdf(t.tag);
      const exe = await t.preview("POST", path, {
        name: `${ZZ} PR9.exe`,
        contentBase64: pdf.toString("base64"),
      });
      t.check("файл .exe → 415 unsupported_media_type", exe.status === 415, statusOf(exe));
      const disguised = await t.preview("POST", path, {
        name: `${ZZ} PR9.png`,
        contentBase64: pdf.toString("base64"),
      });
      t.check(
        "PDF под именем .png → 415 (тип по содержимому)",
        disguised.status === 415,
        statusOf(disguised),
      );
      const huge = Buffer.concat([pdf, Buffer.alloc(10_000_001 - pdf.length, 0x20)]);
      const big = await t.preview("POST", path, {
        name: `${ZZ} PR9 big.pdf`,
        contentBase64: huge.toString("base64"),
      });
      t.check("файл больше 10 МБ → 413 payload_too_large", big.status === 413, statusOf(big));

      const name = `${ZZ} PR9.pdf`;
      const sha256 = createHash("sha256").update(pdf).digest("hex");
      const p = await t.preview("POST", path, {
        name,
        contentBase64: pdf.toString("base64"),
        description: `${t.tag} PR9`,
      });
      if (p.status === 424) {
        // Справочник файлов реализаций не опубликован на базе: не публикуем (DECISIONS2 #8б) — только юнит-тесты.
        t.check("справочник файлов реализаций не опубликован — только юнит-тесты", true, statusOf(p));
        return;
      }
      const card = (p.body.card ?? {}) as Json;
      const att = (card.attachment ?? {}) as Json;
      const op = String(p.body.operationId ?? "");
      const plannedId = String(p.body.plannedId ?? "");
      t.check(
        "POST …/attachments → 202: вид attachment, имя, размер, sha256, plannedId",
        p.status === 202 &&
          p.body.kind === "attachment" &&
          att.name === name &&
          att.size === pdf.length &&
          att.sha256 === sha256 &&
          !!plannedId,
        statusOf(p),
      );
      if (p.status !== 202) return;

      // Байты лежат в журнале на диске отдельно — переживают перезапуск.
      await t.restart();
      const done = await t.confirm(op);
      const location = `${path}/${plannedId}`;
      if (done.status === 201) t.track(location);
      const check = ((done.body.data as Json | undefined)?.contentCheck ?? {}) as Json;
      t.check(
        "confirm после перезапуска → 201, Location файла",
        done.status === 201 && done.headers.get("location") === location,
        `${statusOf(done)} ${done.headers.get("location") ?? String(done.body.detail ?? "")}`,
      );
      t.check(
        "содержимое, перечитанное из 1С, совпало (contentCheck.verified)",
        check.verified === true,
        JSON.stringify(check),
      );
      if (done.status !== 201) return;
      const file = await t.download(location);
      const same = createHash("sha256").update(file.bytes).digest("hex") === sha256;
      t.check(
        "GET …/attachments/{fileId} — те же байты (PDF)",
        file.status === 200 && same,
        `${file.status} ${file.contentType} ${file.bytes.length} байт`,
      );
      const again = await t.confirm(op);
      const list = await t.rest("GET", path);
      const files = (((list.body.data as Json | undefined)?.files ?? []) as Json[]).filter(
        (f) => f.ref === plannedId || f.name === name.replace(/\.pdf$/, ""),
      );
      t.check(
        "повторный confirm — replayed, файл один",
        again.body.replayed === true && files.length === 1,
        `replayed=${String(again.body.replayed)}, файлов: ${files.length}`,
      );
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
    connectorEnv({ root, port, bearer, confirmToken, path: process.env.PATH }),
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
  const rows: CheckRow[] = [];
  const made: string[] = [];
  /** Операции «только предпросмотр» (ЭДВС PR 5): confirm стенд не отправит. */
  const previewOnly = new Set<string>();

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

  /**
   * Перечитать объект и проверить защиты перед правкой/действием/пометкой. Объекты сценариев PR 3–4 без комментария:
   * счёт на оплату и реализация по нему — «ZZ-TEST» во всех строках услуг; договор «б/н» и акт сверки — их
   * контрагент ZZ-TEST.
   */
  const guardPath = async (path: string): Promise<string | undefined> => {
    const target = guardedObjectPath(path);
    const got = await rest("GET", target);
    if (got.status !== 200) return `объект ${target} не прочитан (${got.status})`;
    const data = got.body.data as Json | undefined;
    const refusal = guardObject(data);
    if (!refusal || isDocument16(data?.number)) return refusal;
    if (/^\/v1\/documents\/(customer-invoices|sales)\//.test(target)) {
      const rows = await rest("GET", `${target}/lines/Услуги`, { query: { limit: "100" } });
      return rows.status === 200 ? guardRows(rows.body.data as Json[] | undefined) : refusal;
    }
    const owner = /^\/v1\/(catalogs\/contracts|documents\/reconciliation-acts)\//.test(target)
      ? ownerIdOf(data)
      : undefined;
    if (owner) {
      const cp = await rest("GET", `/v1/catalogs/counterparties/${owner}`);
      return cp.status === 200 && !guardObject(cp.body.data as Json | undefined) ? undefined : refusal;
    }
    return refusal;
  };

  const stand: Stand = {
    tag,
    rest,
    async preview(method, path, body, query) {
      const isCreate = isCreatePath(method, path);
      const wf = isCreate ? workflowGuard(path, body ?? {}) : undefined;
      const refusal = wf
        ? "refusal" in wf
          ? wf.refusal
          : "path" in wf
            ? await guardPath(wf.path)
            : undefined
        : isCreate
          ? guardCreateBody(body ?? {})
          : ((isAttachmentPath(method, path) ? guardAttachmentBody(body ?? {}) : undefined) ??
            (await guardPath(path)));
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
      if (wf && "previewOnly" in wf && typeof res.body.operationId === "string")
        previewOnly.add(res.body.operationId);
      return res;
    },
    confirm: (operationId) => {
      if (previewOnly.has(operationId))
        throw new Error(`защита стенда: операция ${operationId} — только предпросмотр, confirm запрещён`);
      return rest("POST", `/v1/operations/${operationId}/confirm`, {
        headers: { "X-Confirm-Token": confirmToken },
      });
    },
    async download(path) {
      const res = await fetch(new URL(path, `http://127.0.0.1:${port}`), {
        headers: { Authorization: `Bearer ${bearer}`, "X-OneC-Connection": connection },
        signal: AbortSignal.timeout(180_000),
      });
      return {
        status: res.status,
        contentType: res.headers.get("content-type") ?? "",
        bytes: Buffer.from(await res.arrayBuffer()),
      };
    },
    restart: () => connector.restart(),
    track: (path) => void made.push(path),
    check: (name, ok, detail = "") => void rows.push([name, ok ? "ok" : "fail", detail]),
    skip: (name, reason) => {
      rows.push([name, "skip", reason]);
      line(`  ${name}: ${SKIPPED_NO_DATA} — ${reason}`);
    },
    logs: () => connector.logs,
  };

  /** MCP-инструмент того же процесса (/mcp, общий HTTP-режим без сессий): JSON-RPC tools/call. */
  let rpc = 0;
  const mcp = async (name: string, args: Json): Promise<Json> => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "X-OneC-Connection": connection,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpc,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      signal: AbortSignal.timeout(180_000),
    });
    const reply = (await res.json()) as { result?: Json; error?: { message?: string } };
    if (!reply.result) throw new Error(`${name}: ${reply.error?.message ?? res.status}`);
    return reply.result;
  };

  /**
   * Пометка файла вложения (PR 9): удаления вложений через REST нет (PLAN2 §5) — MCP write.entity.mark_for_deletion с
   * предпросмотром и confirm. Защиты: владелец — объект ZZ-TEST (guardPath), в имени файла — «ZZ-TEST».
   */
  const markAttachment = async (owner: string, fileId: string): Promise<boolean> => {
    const refusal = await guardPath(owner);
    if (refusal) throw new Error(`защита стенда: ${refusal}`);
    const list = await rest("GET", `${owner}/attachments`);
    const data = (list.body.data ?? {}) as Json;
    const file = ((data.files ?? []) as Json[]).find((f) => f.ref === fileId);
    if (!file) return list.status === 200; // в списке нет — уже помечен
    if (!marked(file.name)) throw new Error(`защита стенда: в имени файла ${fileId} нет «${ZZ}»`);
    const args = { entitySet: String(data.filesCatalog), ref: fileId, mark: true };
    const preview = await mcp("write.entity.mark_for_deletion", args);
    const operationId = (preview.structuredContent as Json | undefined)?.operationId;
    if (preview.isError || typeof operationId !== "string") return false;
    const done = await mcp("write.entity.mark_for_deletion", { ...args, confirm: true, operationId });
    return !done.isError;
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
    else {
      const shared: Json = {};
      for (const s of SCENARIOS) {
        line(`— ${s.pr}: ${s.name}`);
        try {
          await s.run(stand, { counterparty, shared });
        } catch (e) {
          stand.check(`${s.pr}: ${s.name}`, false, (e as Error).message);
        }
      }
    }
  } finally {
    // Уборка: документы — отменить проведение и пометить, справочники — пометить. Каждый шаг — с защитами.
    made.sort((a, b) => Number(b.includes("/documents/")) - Number(a.includes("/documents/")));
    for (const path of made) {
      try {
        const file = attachmentOf(path);
        if (file) {
          if (await markAttachment(file.owner, file.fileId)) cleaned++;
          else line(`  не удалось пометить файл ${path}`);
          continue;
        }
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
  const summary = standSummary(rows, cleaned, made.length);
  for (const l of summary.lines) line(l);
  return summary.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main()
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      process.exit(1);
    });
