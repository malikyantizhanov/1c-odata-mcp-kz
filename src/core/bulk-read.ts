import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { ODataError } from "../odata/errors.js";
import { and, buildQuery, cmp, odataGuid, odataString, orTree, packTerms } from "../odata/query.js";
import type { ODataEntity } from "../types/odata.js";

/**
 * Много списков 1С одним вызовом: POST /v1/read {reads: […]}.
 *
 * $batch стандартный интерфейс 1С не поддерживает, а список страницами по 500 строк — это сортировка всей таблицы на
 * каждую страницу. Замер 24.12.2026 на базе 1cfresh: 2 182 контрагента одним запросом без $orderby/$skip — 0,29 с,
 * пятью страницами подряд — 7,6 с. Поэтому каждый список читается целиком одним запросом (длинный список ссылок —
 * столькими, сколько помещается в адрес), а списки — одновременно. Имена и значения — как в 1С; неполный список всегда
 * помечен, сбой одного списка не отменяет остальные.
 */

type Scalar = string | number | boolean;

export interface BulkRead {
  /** Имя списка в ответе. */
  key: string;
  /** Набор 1С: Catalog_…, Document_…, ChartOfAccounts_…, InformationRegister_…, строки <Документ>_<Таблица>. */
  entity: string;
  /** Поля; которых нет в этой базе — в missingFields. Без select — всё, у документов вместе с табличными частями. */
  select?: string[];
  /** Поле = значение или одно из значений. */
  where?: Record<string, Scalar | Scalar[]>;
  /** Период по Date (у регистров — Period), включительно, ГГГГ-ММ-ДД. */
  from?: string;
  to?: string;
  includeDeleted?: boolean;
  /** «Date» или «-Date». Нужна только вместе с top: сортировка всего списка стоит времени. */
  sort?: string;
  top?: number;
}

export type BulkResult =
  | { rows: ODataEntity[]; count: number; complete: boolean; missingFields?: string[] }
  | { error: { code: string; detail: string } };

export const BULK_READS_MAX = 40;
/** Предел строк одного списка: больше — complete: false. */
const ROWS_MAX = 50_000;
/** Одновременных запросов к одной базе. */
const PARALLEL = 8;
const LIMITS = { attempts: 2, timeoutMs: 25_000 } as const;
const KEYS = new Set(["key", "entity", "select", "where", "from", "to", "includeDeleted", "sort", "top"]);
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const bad = (param: string, what: string, hint?: string): never => {
  throw new ProblemError({ code: "invalid_value", param, what, ...(hint ? { hint } : {}), status: 422 });
};

function literal(type: string, value: unknown, param: string): string {
  if (type === "Edm.Boolean" && typeof value === "boolean") return String(value);
  if (type === "Edm.Guid" && typeof value === "string") {
    try {
      return odataGuid(value);
    } catch {
      return bad(param, `${param}: нужна ссылка (GUID).`);
    }
  }
  if (type === "Edm.String" && typeof value === "string") return odataString(value);
  if (/^Edm\.(Double|Decimal|Int\d+)$/.test(type) && typeof value === "number" && Number.isFinite(value))
    return String(value);
  return bad(param, `${param}: значение не подходит к типу поля (${type || "поле с таблицей"}).`);
}

/** Служебные ссылки навигации и повтор ссылки документа в его строках не нужны никому. */
function plain(row: ODataEntity): ODataEntity {
  const out: ODataEntity = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.includes("@") || key.startsWith("odata.")) continue;
    out[key] = Array.isArray(value)
      ? value.map((line: unknown) => {
          if (!line || typeof line !== "object") return line;
          const { Ref_Key: owner, ...rest } = plain(line as ODataEntity);
          return owner === undefined || owner === row.Ref_Key ? rest : { Ref_Key: owner, ...rest };
        })
      : value;
  }
  return out;
}

/** Разобранные запросы одного списка: все условия проверены по описанию базы до первого обращения за данными. */
interface Planned {
  paths: string[];
  limit: number;
  missingFields: string[];
}

async function plan(conn: Connection, read: BulkRead): Promise<Planned> {
  const at = `reads.${read.key}`;
  const meta = (await conn.getMetadata()).entities.get(read.entity);
  if (!meta)
    throw new ProblemError({
      code: "object_not_published",
      param: `${at}.entity`,
      what: `Набор ${read.entity} не опубликован в OData.`,
      status: 422,
    });
  const types = new Map(meta.properties.map((p) => [p.name, p.type ?? ""]));
  const field = (name: string, param: string): string =>
    types.get(name) ?? bad(`${at}.${param}`, `В ${read.entity} нет поля ${name}.`);
  const select = read.select?.filter((name) => types.has(name));
  const missingFields = read.select?.filter((name) => !types.has(name)) ?? [];
  if (read.select && !select?.length) bad(`${at}.select`, `В ${read.entity} нет ни одного из полей select.`);

  const fixed: string[] = [];
  let many: string[] | undefined;
  for (const [name, wanted] of Object.entries(read.where ?? {})) {
    const type = field(name, "where");
    const terms = [...new Set(Array.isArray(wanted) ? wanted : [wanted])].map((v) =>
      cmp(name, "eq", literal(type, v, `${at}.where.${name}`)),
    );
    if (terms.length === 1) fixed.push(terms[0]!);
    else if (many) bad(`${at}.where`, "Список значений можно задать только одному полю.");
    else many = terms;
  }
  if (read.from || read.to) {
    const date = types.has("Date")
      ? "Date"
      : types.has("Period")
        ? "Period"
        : bad(`${at}.from`, `В ${read.entity} нет даты.`);
    if (read.from) fixed.push(cmp(date, "ge", `datetime'${read.from}T00:00:00'`));
    if (read.to) fixed.push(cmp(date, "le", `datetime'${read.to}T23:59:59'`));
  }
  if (!read.includeDeleted && types.has("DeletionMark")) fixed.push(cmp("DeletionMark", "eq", "false"));
  const limit = Math.min(read.top ?? ROWS_MAX, ROWS_MAX);
  const sort = read.sort?.replace(/^-/, "");
  if (sort) field(sort, "sort");
  if (read.top && !sort) bad(`${at}.sort`, "Вместе с top нужна sort: иначе неизвестно, какие строки первые.");
  if (many && !many.length) return { paths: [], limit, missingFields };
  if (many && read.top) bad(`${at}.top`, "top не сочетается со списком значений.");
  const query = (filter: string): string =>
    read.entity +
    buildQuery({
      ...(select ? { select } : {}),
      ...(filter ? { filter } : {}),
      ...(sort ? { orderby: `${sort} ${read.sort!.startsWith("-") ? "desc" : "asc"}` } : {}),
      top: read.top ? limit : limit + 1,
    });
  const rest = and(...fixed);
  const paths = many
    ? packTerms(many, query(rest)).map((pack) => query(and(orTree(pack), rest)))
    : [query(rest)];
  return { paths, limit, missingFields };
}

function parse(body: unknown): BulkRead[] {
  const reads = (body as { reads?: unknown } | undefined)?.reads;
  if (!Array.isArray(reads) || !reads.length || reads.length > BULK_READS_MAX)
    return bad(
      "reads",
      `Нужен массив reads: от 1 до ${BULK_READS_MAX} списков.`,
      'reads: [{"key":"parties","entity":"Catalog_Контрагенты"}]',
    );
  const seen = new Set<string>();
  return reads.map((raw: unknown, i) => {
    const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const at = `reads[${i}]`;
    const extra = Object.keys(r).find((k) => !KEYS.has(k));
    if (extra) bad(`${at}.${extra}`, `Неизвестное поле ${extra}.`);
    if (typeof r.key !== "string" || !r.key || seen.has(r.key))
      bad(`${at}.key`, "Нужен key — своё имя для каждого списка.");
    seen.add(r.key as string);
    if (typeof r.entity !== "string" || !/^[\p{L}\d_]+$/u.test(r.entity))
      bad(`${at}.entity`, "Нужен entity — имя набора 1С.");
    if (
      r.select !== undefined &&
      (!Array.isArray(r.select) || r.select.some((f) => typeof f !== "string" || !/^[\p{L}\d_]+$/u.test(f)))
    )
      bad(`${at}.select`, "select — массив имён полей.");
    if (r.where !== undefined && (!r.where || typeof r.where !== "object" || Array.isArray(r.where)))
      bad(`${at}.where`, "where — объект {поле: значение}.");
    for (const name of ["from", "to"])
      if (r[name] !== undefined && (typeof r[name] !== "string" || !DAY.test(r[name])))
        bad(`${at}.${name}`, `${name} — дата ГГГГ-ММ-ДД.`);
    if (r.top !== undefined && (!Number.isInteger(r.top) || (r.top as number) < 1))
      bad(`${at}.top`, "top — целое число от 1.");
    if (r.sort !== undefined && (typeof r.sort !== "string" || !/^-?[\p{L}\d_]+$/u.test(r.sort)))
      bad(`${at}.sort`, "sort — имя поля или -поле.");
    if (r.includeDeleted !== undefined && typeof r.includeDeleted !== "boolean")
      bad(`${at}.includeDeleted`, "includeDeleted — true или false.");
    return r as unknown as BulkRead;
  });
}

/** Очередь с ограничением одновременных запросов: общая для всех списков вызова. */
function gate(size: number): <T>(job: () => Promise<T>) => Promise<T> {
  let free = size;
  const waiting: Array<() => void> = [];
  return async (job) => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

export async function bulkRead(conn: Connection, body: unknown): Promise<Record<string, BulkResult>> {
  const reads = parse(body);
  const run = gate(PARALLEL);
  const one = async (read: BulkRead): Promise<BulkResult> => {
    try {
      const { paths, limit, missingFields } = await plan(conn, read);
      const pages = await Promise.all(
        paths.map((path) =>
          run(async () => {
            const page = await conn.client.getCollection(path, LIMITS);
            if (!Array.isArray(page?.value)) throw new Error("Ответ 1С не является списком.");
            return page.value;
          }),
        ),
      );
      const rows = pages.flat();
      const complete = pages.every((page) => page.length <= limit) && !(read.top && rows.length >= limit);
      return {
        rows: rows.slice(0, limit).map(plain),
        count: Math.min(rows.length, limit),
        complete,
        ...(missingFields.length ? { missingFields } : {}),
      };
    } catch (e) {
      // Ошибка в самом запросе — ошибка вызова; сбой чтения одного списка не отменяет остальные.
      if (e instanceof ProblemError && e.problem.code === "invalid_value") throw e;
      const code =
        e instanceof ProblemError ? e.problem.code : e instanceof ODataError ? e.kind : "unavailable";
      return { error: { code, detail: e instanceof Error ? e.message : String(e) } };
    }
  };
  const results = await Promise.all(reads.map(one));
  return Object.fromEntries(reads.map((r, i) => [r.key, results[i]!]));
}
