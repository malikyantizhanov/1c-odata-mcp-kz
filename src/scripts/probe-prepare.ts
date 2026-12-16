/**
 * Живая сверка read.document.prepare_document и разбора названий в *_Key на базе 1С — ТОЛЬКО ЧТЕНИЕ
 * (PLAN prepare, раздел 9). Процесс принудительно работает с READ_ONLY=true; каждый HTTP-запрос к 1С, кроме GET,
 * дополнительно отклоняется здесь же; число файлов журнала операций сверяется до и после. Вызовы write.* — только
 * предпросмотр (confirm=false) write.document.create_document; confirm=true не вызывается никогда.
 *
 * Печатает только имена полей, проценты, статусы, оценки, время и длину ответа — без названий, сумм и GUID.
 *
 * Запуск (оператор, из корня репозитория, после npm run build):
 *   node --env-file=.env dist/scripts/probe-prepare.js --database <имя базы> [--check-registry] [--docs 20]
 *     --check-registry  $metadata и заполненность полей реестра по последним проведённым документам каждого вида
 *     --docs N          сколько последних проведённых документов смотреть (по умолчанию 20)
 *     --skip-key        без шага 9 (предпросмотры create_document с названиями в *_Key)
 *     --fill            шаг 2б: заполненность полей реестра по последним N документам вида — проведённым и НЕ
 *                       проведённым (помеченные на удаление исключаются и считаются), доля проведённых, ссылки вне
 *                       реестра, заполненные в ≥ 80%; для счёта на оплату, акта и поступления услуг
 *     --fill-only       только шаг 2б и проверка «только чтение» (без вызовов prepare и предпросмотров)
 * Код возврата: 0 — гарантии «только чтение» соблюдены; 1 — запись была или журнал изменился; 2 — неверный запуск.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ServerContext } from "../context.js";
import { PREPARE_DOCUMENTS } from "../core/prepare/registry.js";
import { createServer } from "../mcp/server.js";
import { normalizeName, toLatin } from "../odata/fuzzy.js";
import { guidValue } from "../odata/guid.js";
import { fetchAll } from "../odata/pagination.js";
import { and, buildQuery, cmp } from "../odata/query.js";

type Json = Record<string, unknown>;
type Tool = {
  inputSchema: { safeParse: (v: unknown) => { success: boolean; data?: Json; error?: unknown } };
  handler: (
    args: Json,
    extra: Json,
  ) => Promise<{
    isError?: boolean;
    structuredContent?: Json;
    content?: Array<{ type: string; text?: string }>;
  }>;
};

const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : "—");
const EMPTY = "00000000-0000-0000-0000-000000000000";
const SERVICE_FIELDS = new Set([
  "Ref_Key",
  "DataVersion",
  "Number",
  "Date",
  "Posted",
  "DeletionMark",
  "LineNumber",
]);

/** Файлы журнала операций (рекурсивно); путь не печатается. */
function journalFiles(dir: string): number {
  try {
    return readdirSync(dir, { recursive: true }).filter((f) => {
      try {
        return statSync(join(dir, String(f))).isFile();
      } catch {
        return false;
      }
    }).length;
  } catch {
    return 0;
  }
}

const filled = (v: unknown): boolean =>
  v !== undefined &&
  v !== null &&
  v !== "" &&
  !(typeof v === "string" && (v === EMPTY || v.startsWith("0001-01-01")));

/** Опечатка: две соседние буквы самого длинного слова меняются местами. */
function typo(s: string): string {
  const words = s.split(" ");
  const i = words.reduce((best, w, k) => (w.length > words[best]!.length ? k : best), 0);
  const w = words[i]!;
  if (w.length < 4) return s;
  const m = Math.floor(w.length / 2);
  words[i] = w.slice(0, m - 1) + w[m] + w[m - 1] + w.slice(m + 1);
  return words.join(" ");
}

type Meta = { properties: Array<{ name: string; type?: string }> };
const ROW_TYPE = /^Collection\(StandardODATA\.(.+)_RowType\)$/;

/** Реквизиты-ссылки объекта: Edm.Guid (…_Key) и составные (есть «…_Type»), без служебных. */
function refProps(em: Meta | undefined): string[] {
  const names = new Set(em?.properties.map((p) => p.name) ?? []);
  return (em?.properties ?? [])
    .filter(
      (p) =>
        !SERVICE_FIELDS.has(p.name) &&
        ((p.name.endsWith("_Key") && (p.type === undefined || p.type === "Edm.Guid")) ||
          (!p.name.endsWith("_Type") && names.has(`${p.name}_Type`))),
    )
    .map((p) => p.name);
}

/**
 * Шаг 2б: последние docs документов вида БЕЗ отбора по проведению (на тестовой базе проведённых счетов может не быть);
 * помеченные на удаление исключаются и считаются. Доля заполненности полей реестра (шапка и строки «Услуги») и
 * реквизиты-ссылки вне реестра, заполненные в ≥ 80% документов/строк. Печатает только имена реквизитов и доли.
 */
async function fillRates(
  conn: ReturnType<ServerContext["db"]>,
  entities: Map<string, Meta>,
  d: (typeof PREPARE_DOCUMENTS)[number],
  docsLimit: number,
  line: (s: string) => void,
): Promise<{ docs: number; posted: number; weak: string[]; extra: string[] }> {
  const em = entities.get(d.entitySet);
  const tableType = em?.properties.find((p) => p.name === d.rows.table)?.type ?? "";
  const rm = entities.get(ROW_TYPE.exec(tableType)?.[1] ?? `${d.entitySet}_${d.rows.table}`);
  const { rows: all } = await fetchAll(
    conn.client,
    d.entitySet,
    { orderby: "Date desc" },
    50,
    // с запасом: помеченные на удаление, другой вид операции и документы без услуг отбрасываются здесь
    docsLimit * 3,
  ).catch(() => ({ rows: [] as Json[] }));
  const live = all.filter((r) => r["DeletionMark"] !== true);
  const ofKind = live.filter((r) => Object.entries(d.fixed ?? {}).every(([k, v]) => r[k] === v));
  const hasRows = (r: Json) => Array.isArray(r[d.rows.table]) && (r[d.rows.table] as unknown[]).length > 0;
  const docs = ofKind.filter(hasRows).slice(0, docsLimit);
  const rows = docs.flatMap((r) => (r[d.rows.table] as Json[]) ?? []);
  const posted = docs.filter((r) => r["Posted"] === true).length;
  const rate = (list: Json[], f: string) => list.filter((r) => filled(r[f])).length;
  line(
    `  ${d.kind}: прочитано ${all.length}, помечено на удаление ${all.length - live.length} (исключены)` +
      (d.fixed ? `, другого вида операции ${live.length - ofKind.length}` : "") +
      `, без строк «${d.rows.table}» ${ofKind.filter((r) => !hasRows(r)).length}` +
      `; в выборке ${docs.length} (проведено ${posted}, не проведено ${docs.length - posted}), строк ${rows.length}`,
  );
  const weak: string[] = [];
  for (const f of d.header) {
    const n = rate(docs, f.onec);
    line(`    шапка ${f.onec}${f.required === true ? " (обяз.)" : ""}: ${pct(n, docs.length)}`);
    if (f.required === true && docs.length && n / docs.length < 0.95) weak.push(f.onec);
  }
  for (const f of d.rows.fields) {
    const n = rate(rows, f.onec);
    line(`    строки ${f.onec}${f.required === true ? " (обяз.)" : ""}: ${pct(n, rows.length)}`);
    if (f.required === true && rows.length && n / rows.length < 0.95) weak.push(`${d.rows.table}.${f.onec}`);
  }
  // Ссылки, которые бухгалтер в базе заполняет регулярно, а реестра prepare нет.
  const known = new Set([...d.header.map((f) => f.onec), ...Object.keys(d.fixed ?? {})]);
  const knownRows = new Set(d.rows.fields.map((f) => f.onec));
  const often = (list: Json[], props: string[], skip: Set<string>, where: string) =>
    list.length
      ? props
          .filter((p) => !skip.has(p))
          .map((p) => ({ p, share: rate(list, p) / list.length }))
          .filter((x) => x.share >= 0.8)
          .map((x) => `${where}${x.p} ${pct(x.share * list.length, list.length)}`)
      : [];
  const extra = [
    ...often(docs, refProps(em), known, ""),
    ...often(rows, refProps(rm), knownRows, `${d.rows.table}.`),
  ];
  line(`    ссылки вне реестра, заполнены ≥ 80%: ${extra.length ? extra.join(", ") : "нет"}`);
  return { docs: docs.length, posted, weak, extra };
}

export interface ProbeOptions {
  /** Имя базы (как в list_databases); нет — база по умолчанию. */
  database?: string | undefined;
  /** Шаг 2: $metadata и заполненность полей реестра. */
  checkRegistry?: boolean;
  /** Сколько последних проведённых документов смотреть (по умолчанию 20). */
  docs?: number;
  /** Без шага 9 (предпросмотры create_document с названиями в *_Key). */
  skipKey?: boolean;
  /** Шаг 2б: заполненность по последним документам вида, проведённым и нет (помеченные на удаление — исключены). */
  fill?: boolean;
  /** Только шаг 2б и гарантии «только чтение» (шаг 8), без вызовов prepare и предпросмотров. */
  fillOnly?: boolean;
  /** Куда печатать (по умолчанию stdout). */
  out?: (s: string) => void;
}

/**
 * Прогон сверки на подключении ctx (база должна быть с READ_ONLY=true — иначе код 2 без единого запроса).
 * 0 — гарантии «только чтение» соблюдены, 1 — был не-GET запрос или изменился журнал операций.
 */
export async function probePrepare(ctx: ServerContext, opts: ProbeOptions = {}): Promise<number> {
  const line = (s = "") => (opts.out ?? ((x: string) => void process.stdout.write(`${x}\n`)))(s);
  const has = (name: "check-registry" | "skip-key") =>
    name === "check-registry" ? !!opts.checkRegistry : !!opts.skipKey;
  const docsLimit = opts.docs ?? 20;
  const conn = ctx.db(opts.database);
  if (!conn.behavior.readOnly) {
    line("READ_ONLY не включён — прогон остановлен.");
    return 2;
  }
  const database = conn.cfg.name;
  const tools = (createServer(ctx) as unknown as { _registeredTools: Record<string, Tool> })._registeredTools;

  // Страховка: любой HTTP-метод, кроме GET, отклоняется до 1С; методы считаются.
  const methods = new Map<string, number>();
  const client = conn.client as unknown as {
    request: (path: string, method?: string, ...rest: unknown[]) => Promise<unknown>;
    send: (url: string, init: RequestInit) => Promise<Response>;
  };
  const origRequest = client.request.bind(conn.client);
  client.request = async (path, method = "GET", ...rest) => {
    methods.set(method, (methods.get(method) ?? 0) + 1);
    if (method !== "GET") throw new Error(`probe-prepare: ${method} запрещён (только чтение)`);
    return origRequest(path, method, ...rest);
  };
  const origSend = client.send.bind(conn.client);
  client.send = async (url, init) => {
    const method = String(init?.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      methods.set(method, (methods.get(method) ?? 0) + 1);
      throw new Error(`probe-prepare: ${method} запрещён (только чтение)`);
    }
    return origSend(url, init);
  };

  const call = async (name: string, a: Json) => {
    const tool = tools[name];
    if (!tool) return { err: true, sc: {} as Json, text: `нет инструмента ${name}` };
    const parsed = tool.inputSchema.safeParse({ database, ...a });
    if (!parsed.success) return { err: true, sc: {} as Json, text: "неверные аргументы" };
    const r = await tool.handler(parsed.data!, {});
    return { err: !!r.isError, sc: r.structuredContent ?? {}, text: r.content?.[0]?.text ?? "" };
  };

  const results: Array<{ step: string; expect: string; fact: string; ok: boolean | "warn" }> = [];
  const report = (step: string, expect: string, fact: string, ok: boolean | "warn") => {
    results.push({ step, expect, fact, ok });
    line(`${ok === true ? "✓" : ok === "warn" ? "⚠" : "✗"} ${step}: ${fact}`);
  };

  const journalDir = conn.behavior.writeJournalDir;
  const journalBefore = journalFiles(journalDir);
  line(
    `probe-prepare: база «${database}», READ_ONLY=true; журнал операций: ${journalBefore} файлов (путь не печатается)`,
  );
  const meta = await conn.getMetadata();

  // 2б. Заполненность по всем последним документам вида — и непроведённым (на тестовой базе проведённых счетов нет).
  if (opts.fill || opts.fillOnly) {
    line(
      "\n— 2б. Заполненность полей по последним документам (проведённые и нет; помеченные на удаление — исключены) —",
    );
    for (const d of PREPARE_DOCUMENTS) {
      const r = await fillRates(conn, meta.entities as Map<string, Meta>, d, docsLimit, line);
      report(
        `2б. ${d.kind}: заполненность (все документы)`,
        "обязательные ≥ 95%; ссылки вне реестра — список",
        r.docs
          ? `документов ${r.docs} (проведено ${r.posted})` +
              (r.weak.length ? `; меньше 95%: ${r.weak.join(", ")}` : "; обязательные ≥ 95%") +
              (r.extra.length ? `; ссылки вне реестра ≥ 80%: ${r.extra.join(", ")}` : "")
          : "документов вида со строками «Услуги» нет",
        r.docs && !r.weak.length ? true : "warn",
      );
    }
  }

  if (!opts.fillOnly) {
    // 1. Доступность и профиль.
    const health = await call("read.system.health_check", {});
    const caps = await call("read.system.capabilities", {});
    report(
      "1. health_check / capabilities",
      "база доступна, профиль КЗ",
      `health ${health.err ? "ошибка" : "ok"}, профиль ${String(caps.sc["profile"] ?? "?")}`,
      !health.err && !caps.err,
    );

    const docsOf = async (set: string, fixed: Record<string, string> | undefined) => {
      const { rows } = await fetchAll(
        conn.client,
        set,
        {
          filter: and(cmp("Posted", "eq", "true"), cmp("DeletionMark", "eq", "false")),
          orderby: "Date desc",
        },
        // Документы целиком (вид операции и строки отбираются здесь): со сверкой — с запасом на другие виды операций.
        50,
        has("check-registry") ? docsLimit * 3 : 10,
      ).catch(() => ({ rows: [] as Json[] }));
      return rows
        .filter((r) => Object.entries(fixed ?? {}).every(([k, v]) => r[k] === v))
        .filter((r) => Array.isArray(r["Услуги"]) && (r["Услуги"] as unknown[]).length > 0)
        .slice(0, docsLimit);
    };

    // 2. Реестр против $metadata и заполненности.
    const samples = new Map<string, Json[]>();
    for (const d of PREPARE_DOCUMENTS) samples.set(d.kind, await docsOf(d.entitySet, d.fixed));
    if (has("check-registry")) {
      line("\n— 2. Реестр: $metadata и заполненность полей (последние проведённые) —");
      for (const d of PREPARE_DOCUMENTS) {
        const em = meta.entities.get(d.entitySet);
        const rm = meta.entities.get(`${d.entitySet}_${d.rows.table}`);
        const header = new Set(em?.properties.map((p) => p.name) ?? []);
        const rowProps = new Set(rm?.properties.map((p) => p.name) ?? []);
        const missing = [
          ...d.header.filter((f) => !header.has(f.onec)).map((f) => f.onec),
          ...d.rows.fields.filter((f) => !rowProps.has(f.onec)).map((f) => `${d.rows.table}.${f.onec}`),
        ];
        report(
          `2. ${d.kind}: $metadata`,
          "все реквизиты реестра есть",
          missing.length
            ? `нет: ${missing.join(", ")}`
            : `все ${d.header.length + d.rows.fields.length} есть`,
          missing.length ? "warn" : true,
        );
        const docs = samples.get(d.kind)!;
        const rows = docs.flatMap((r) => (r["Услуги"] as Json[]) ?? []);
        const rate = (list: Json[], f: string) => list.filter((r) => filled(r[f])).length;
        line(`  ${d.kind}: документов ${docs.length}, строк «${d.rows.table}» ${rows.length}`);
        const weak: string[] = [];
        for (const f of d.header) {
          const n = rate(docs, f.onec);
          line(`    шапка ${f.onec}${f.required === true ? " (обяз.)" : ""}: ${pct(n, docs.length)}`);
          if (f.required === true && docs.length && n / docs.length < 0.95) weak.push(f.onec);
        }
        for (const f of d.rows.fields) {
          const n = rate(rows, f.onec);
          line(`    строки ${f.onec}${f.required === true ? " (обяз.)" : ""}: ${pct(n, rows.length)}`);
          if (f.required === true && rows.length && n / rows.length < 0.95)
            weak.push(`${d.rows.table}.${f.onec}`);
        }
        const known = new Set([...d.header.map((f) => f.onec), ...Object.keys(d.fixed ?? {})]);
        const always = docs.length
          ? [...header].filter(
              (p) =>
                !known.has(p) &&
                !SERVICE_FIELDS.has(p) &&
                !p.endsWith("_Type") &&
                !p.includes("@") &&
                !Array.isArray(docs[0]![p]) &&
                docs.every((r) => filled(r[p]) && r[p] !== false && r[p] !== 0),
            )
          : [];
        report(
          `2. ${d.kind}: заполненность`,
          "обязательные ≥ 95%",
          docs.length
            ? weak.length
              ? `меньше 95%: ${weak.join(", ")}`
              : "все обязательные ≥ 95%"
            : "проведённых документов нет",
          docs.length ? (weak.length ? "warn" : true) : "warn",
        );
        if (always.length) line(`    заполнены в 100%, нет в реестре (кандидаты): ${always.join(", ")}`);
      }
    }

    // Существующие контрагент и услуга — из последних проведённых документов (в вывод не попадают).
    const first = [...samples.values()].flat()[0];
    const read = async (path: string, select: string[]) =>
      conn.client.getEntity(`${path}${buildQuery({ select })}`).catch(() => undefined as Json | undefined);
    const cpRef = guidValue(first?.["Контрагент_Key"]);
    const cp = cpRef
      ? await read(`Catalog_Контрагенты(guid'${cpRef}')`, [
          "Ref_Key",
          "Description",
          "ИдентификационныйКодЛичности",
        ])
      : undefined;
    const nomRef = guidValue(((first?.["Услуги"] as Json[] | undefined) ?? [])[0]?.["Номенклатура_Key"]);
    const nom = nomRef
      ? await read(`Catalog_Номенклатура(guid'${nomRef}')`, ["Ref_Key", "Description"])
      : undefined;
    const cpName = typeof cp?.["Description"] === "string" ? cp["Description"] : undefined;
    const cpBin =
      typeof cp?.["ИдентификационныйКодЛичности"] === "string" ? cp["ИдентификационныйКодЛичности"] : "";
    const nomName = typeof nom?.["Description"] === "string" ? nom["Description"] : undefined;

    const timings: Array<{ ms: number; chars: number; requests: number }> = [];
    const prepare = async (label: string, documentType: string, draft: Json) => {
      const r = await call("read.document.prepare_document", { documentType, draft });
      if (r.err) {
        report(
          label,
          "ответ без ошибки",
          `ошибка (${String((r.sc["error"] as Json | undefined)?.["code"] ?? "?")})`,
          false,
        );
        return undefined;
      }
      const ms = Number(r.sc["elapsedMs"] ?? 0);
      timings.push({ ms, chars: r.text.length, requests: Number(r.sc["requests"] ?? 0) });
      return r.sc;
    };
    // Поле шапки — из fields, строка услуги (services[i].nomenclature) — из lines.
    const statusOf = (sc: Json | undefined, field: string) => {
      const row = /^services\[(\d+)\]\.nomenclature$/.exec(field);
      if (row) return ((sc?.["lines"] as Json[] | undefined) ?? [])[Number(row[1])];
      return ((sc?.["fields"] as Json[] | undefined) ?? []).find((f) => f["field"] === field);
    };
    const topScore = (sc: Json | undefined, field: string) =>
      ((sc?.["candidates"] as Record<string, Json[]> | undefined)?.[field] ?? [])[0]?.["score"];
    const brief = (sc: Json | undefined, field: string) => {
      const f = statusOf(sc, field);
      const score = topScore(sc, field);
      return `${String(f?.["status"] ?? "—")}${score !== undefined ? ` (лучшая оценка ${String(score)})` : ""}, ${String(sc?.["elapsedMs"] ?? "?")} мс`;
    };
    const service = nomName
      ? [{ nomenclature: nomName, quantity: 1, price: 1 }]
      : [{ nomenclature: "Услуга", price: 1 }];

    // 3. Контрагент: варианты написания и БИН.
    line("\n— 3. Контрагент: регистр, без ОПФ, опечатка, латиница, БИН —");
    if (!cpName)
      report(
        "3. контрагент",
        "есть в документах",
        "проведённых документов с контрагентом нет — шаг пропущен",
        "warn",
      );
    else {
      const variants: Array<[string, string]> = [
        ["нижний регистр", cpName.toLowerCase()],
        ["без ОПФ", normalizeName(cpName)],
        ["опечатка", typo(normalizeName(cpName))],
        ["латиница", toLatin(normalizeName(cpName))],
        ...(cpBin ? ([["БИН/ИИН", cpBin]] as Array<[string, string]>) : []),
      ];
      for (const [label, text] of variants) {
        const sc = await prepare(`3. ${label}`, "invoice", { counterparty: text, services: service });
        const st = String(statusOf(sc, "counterparty")?.["status"] ?? "");
        const good = label === "БИН/ИИН" ? st === "found" : ["found", "probable"].includes(st);
        if (sc)
          report(
            `3. ${label}`,
            label === "БИН/ИИН" ? "found" : "found или probable",
            brief(sc, "counterparty"),
            good || "warn",
          );
      }
    }

    // 4. Вымышленный контрагент.
    const fake = await prepare("4. вымышленный контрагент", "invoice", {
      counterparty: "тоо „пупки“",
      services: service,
    });
    if (fake) {
      const actions = ((fake["actions"] as Json[] | undefined) ?? []).map((a) => String(a["tool"]));
      report(
        "4. «тоо „пупки“»",
        "not_found + create_counterparty (не выполняется)",
        `${brief(fake, "counterparty")}; действия: ${actions.join(", ") || "нет"}`,
        statusOf(fake, "counterparty")?.["status"] === "not_found" &&
          actions.includes("write.counterparty.create_counterparty")
          ? true
          : "warn",
      );
    }

    // 5. Номенклатура: точно, опечатка, сокращение, вымышленная.
    line("\n— 5. Номенклатура —");
    const cpForLines = cpBin || cpName || "тоо „пупки“";
    if (nomName) {
      const abbreviated = nomName.replace(/программного обеспечения/i, "ПО");
      const variants: Array<[string, string, string[]]> = [
        ["точное", nomName, ["found"]],
        ["опечатка", typo(nomName), ["found", "probable", "choose"]],
        ...(abbreviated !== nomName
          ? ([["сокращение ПО", abbreviated, ["choose"]]] as Array<[string, string, string[]]>)
          : []),
      ];
      for (const [label, text, want] of variants) {
        const sc = await prepare(`5. ${label}`, "invoice", {
          counterparty: cpForLines,
          services: [{ nomenclature: text, price: 1 }],
        });
        if (sc)
          report(
            `5. услуга: ${label}`,
            want.join(" или "),
            brief(sc, "services[0].nomenclature"),
            want.includes(String(statusOf(sc, "services[0].nomenclature")?.["status"])) || "warn",
          );
      }
    } else report("5. услуга", "есть в документах", "строк с услугой нет — шаг пропущен", "warn");
    const none = await prepare("5. вымышленная", "invoice", {
      counterparty: cpForLines,
      services: [{ nomenclature: "Настройка квантового телепорта ZZ-TEST", price: 1 }],
    });
    if (none) {
      const actions = ((none["actions"] as Json[] | undefined) ?? []).map((a) => String(a["tool"]));
      report(
        "5. услуга: вымышленная",
        "not_found + create_nomenclature (не выполняется)",
        `${brief(none, "services[0].nomenclature")}; действия: ${actions.join(", ") || "нет"}`,
        actions.includes("write.catalog.create_nomenclature") || "warn",
      );
    }

    // 6. Акт и поступление с теми же контрагентом и услугой.
    line("\n— 6. Акт и поступление услуг —");
    for (const kind of ["services_sale", "services_receipt"]) {
      const sc = await prepare(`6. ${kind}`, kind, { counterparty: cpForLines, services: service });
      if (!sc) continue;
      const fields = ((sc["fields"] as Json[]) ?? []).map(
        (f) => `${String(f["field"])}=${String(f["status"])}`,
      );
      report(
        `6. ${kind}`,
        kind === "services_receipt"
          ? "договор found/not_found, статья затрат по образцу"
          : "договор found/will_create",
        `ready=${String(sc["ready"])}, next=${String(sc["nextStep"])}; ${fields.join(", ")}`,
        true,
      );
    }

    // 7. Время и объём ответа.
    if (timings.length) {
      const maxMs = Math.max(...timings.map((t) => t.ms));
      const maxChars = Math.max(...timings.map((t) => t.chars));
      const sorted = timings.map((t) => t.ms).sort((a, b) => a - b);
      const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
      const median = at(0.5);
      const maxRequests = Math.max(...timings.map((t) => t.requests));
      const avgRequests = Math.round(timings.reduce((s, t) => s + t.requests, 0) / timings.length);
      report(
        "7. время",
        "медиана < 3000 мс",
        `медиана ${median} мс, p90 ${at(0.9)} мс, максимум ${maxMs} мс (${timings.length} вызовов); ` +
          `запросов к 1С: в среднем ${avgRequests}, максимум ${maxRequests}`,
        median < 3000 || "warn",
      );
      report(
        "7. объём TOON",
        "< 6000 символов (одна строка)",
        `максимум ${maxChars} символов`,
        maxChars < 6000 || "warn",
      );
    }

    // 9. Название в *_Key: предпросмотр create_document (confirm=false) под READ_ONLY.
    if (!has("skip-key") && cpName && nomName) {
      line("\n— 9. *_Key: предпросмотр write.document.create_document (confirm=false) —");
      const preview = await call("write.document.create_document", {
        entitySet: "Document_СчетНаОплатуПокупателю",
        fields: { Контрагент_Key: cpName },
        tables: { Услуги: [{ Номенклатура_Key: nomName, Количество: 1, Цена: 1, Сумма: 1 }] },
        confirm: false,
      });
      if (preview.err) {
        const code = String((preview.sc["error"] as Json | undefined)?.["code"] ?? "без кода");
        report(
          "9. *_Key по названию",
          "GUID в payload, autocorrected",
          `предпросмотр недоступен (${code}) — проверяется тестами`,
          "warn",
        );
      } else {
        const payload = (preview.sc["payload"] as Json | undefined) ?? {};
        const row = ((payload["Услуги"] as Json[] | undefined) ?? [])[0] ?? {};
        const warnings = ((preview.sc["warnings"] as Json[] | undefined) ?? []).map((w) => String(w["code"]));
        const ok = !!guidValue(payload["Контрагент_Key"]) && !!guidValue(row["Номенклатура_Key"]);
        report(
          "9. *_Key по названию",
          "GUID в payload, autocorrected",
          `Контрагент_Key — ${guidValue(payload["Контрагент_Key"]) ? "GUID" : "не GUID"}, Номенклатура_Key — ${guidValue(row["Номенклатура_Key"]) ? "GUID" : "не GUID"}; warnings: ${[...new Set(warnings)].join(", ") || "нет"}`,
          ok && warnings.includes("autocorrected") ? true : "warn",
        );
      }
      const word = normalizeName(cpName).split(" ")[0] ?? "";
      const amb = await call("write.document.create_document", {
        entitySet: "Document_СчетНаОплатуПокупателю",
        fields: { Контрагент_Key: word.slice(0, 3) || "а" },
        confirm: false,
      });
      const code = String(
        (amb.sc["error"] as Json | undefined)?.["code"] ?? (amb.err ? "без кода" : "нет ошибки"),
      );
      report(
        "9. *_Key неоднозначно",
        "ambiguous_reference с кандидатами",
        code,
        code === "ambiguous_reference" ? true : "warn",
      );
    }
  }

  // 8. Гарантии «только чтение».
  const journalAfter = journalFiles(journalDir);
  const writes = [...methods].filter(([m]) => m !== "GET");
  line("");
  report(
    "8. журнал операций",
    "число файлов не изменилось",
    `${journalBefore} → ${journalAfter}`,
    journalBefore === journalAfter,
  );
  report(
    "8. запросы к 1С",
    "только GET",
    [...methods].map(([m, n]) => `${m} ${n}`).join(", ") || "нет",
    writes.length === 0,
  );

  line("\nшаг | ожидание | факт");
  for (const r of results)
    line(`${r.ok === true ? "✓" : r.ok === "warn" ? "⚠" : "✗"} ${r.step} | ${r.expect} | ${r.fact}`);
  return results.some((r) => r.ok === false && r.step.startsWith("8.")) ? 1 : 0;
}

async function cli(): Promise<number> {
  const arg = (name: string): string | undefined => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const docs = Number(arg("docs") ?? 20);
  if (!Number.isInteger(docs) || docs < 1 || docs > 200) {
    process.stdout.write("--docs — целое от 1 до 200.\n");
    return 2;
  }
  // До загрузки конфигурации: запись запрещена на уровне клиента 1С и журнала (assertWritable, prepareCreate).
  process.env["READ_ONLY"] = "true";
  const { loadConfig } = await import("../config/env.js");
  const { ServerContext } = await import("../context.js");
  const cfg = loadConfig();
  return probePrepare(new ServerContext(cfg), {
    database: arg("database") ?? arg("db"),
    checkRegistry: process.argv.includes("--check-registry"),
    docs,
    skipKey: process.argv.includes("--skip-key"),
    fill: process.argv.includes("--fill"),
    fillOnly: process.argv.includes("--fill-only"),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  cli()
    .then((code) => process.exit(code))
    .catch((e) => {
      process.stderr.write(`probe-prepare: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    });
