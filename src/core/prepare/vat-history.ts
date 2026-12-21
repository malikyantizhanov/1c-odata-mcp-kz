import { DOCUMENTS } from "../../config/mapping.js";
import type { Connection } from "../../context.js";
import { activeDocuments } from "../../odata/active-documents.js";
import { EMPTY_GUID, guidValue } from "../../odata/guid.js";
import { KZ_UTC_OFFSET_MINUTES } from "../../odata/kz-time.js";
import { and, buildQuery, cmp, odataGuid } from "../../odata/query.js";
import type { EntityMeta, MetadataMap } from "../../types/odata.js";

type Row = Record<string, unknown>;

const SALES = "Document_РеализацияТоваровУслуг";
const GOODS_TABLE = "Товары";
const SERVICE_TABLE = "Услуги";
/** Один целевой запрос: лимит в коридоре 30–50 документов. */
const historyLimit = 40;
const lookbackDays = 370;
const dayMs = 86_400_000;
const kzOffsetMs = KZ_UTC_OFFSET_MINUTES * 60_000;

const asRow = (value: unknown): Row | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;

/** Проверенная ссылка: GUID без пустого значения. */
const cleanGuid = (value: unknown): string | undefined => {
  const guid = guidValue(value);
  return guid && guid !== EMPTY_GUID ? guid : undefined;
};

function moment(value: unknown): number | undefined {
  if (typeof value !== "string") return;
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2}))?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
    value.trim(),
  );
  if (!m) return;
  const [, day, hm = "00:00", seconds = "00", fraction = "", zone] = m;
  const calendar = new Date(`${day}T00:00:00Z`);
  if (
    !Number.isFinite(calendar.getTime()) ||
    calendar.toISOString().slice(0, 10) !== day ||
    day! < "1900-01-01"
  )
    return;
  const time = Date.parse(`${day}T${hm}:${seconds}${fraction}${zone ?? "+05:00"}`);
  return Number.isFinite(time) ? time : undefined;
}

const stamp = (time: number): string => new Date(time + kzOffsetMs).toISOString().slice(0, 19);

function dateLiteral(time: number, type: string): string {
  return type === "Edm.DateTimeOffset"
    ? `datetimeoffset'${new Date(time).toISOString()}'`
    : `datetime'${stamp(time)}'`;
}

interface SalesPub {
  dateType: string;
}

/** Только опубликованные поля шапки: без них область ненадёжна — запросов нет. */
function publishedSales(entity: EntityMeta | undefined): SalesPub | undefined {
  if (!entity) return undefined;
  const props = new Map(entity.properties.map((p) => [p.name, p.type]));
  const dateType = props.get("Date");
  if (
    props.get("Ref_Key") !== "Edm.Guid" ||
    (dateType !== "Edm.DateTime" && dateType !== "Edm.DateTimeOffset") ||
    props.get("Posted") !== "Edm.Boolean" ||
    props.get("DeletionMark") !== "Edm.Boolean" ||
    props.get("Организация_Key") !== "Edm.Guid" ||
    props.get("Контрагент_Key") !== "Edm.Guid" ||
    props.get("ВалютаДокумента_Key") !== "Edm.Guid"
  )
    return undefined;
  return { dateType: dateType! };
}

const normType = (s: string): string => s.replace(/^StandardODATA\./, "");

/** A line can support a recommendation only if both reference columns are published. */
function tablePublished(meta: MetadataMap, entity: EntityMeta, table: string): boolean {
  const prop = entity.properties.find((p) => p.name === table);
  const col = prop ? /^Collection\((.+)\)$/.exec(prop.type)?.[1] : undefined;
  if (!col) return false;
  const columns = meta.rowTypes?.get(normType(col)) ?? meta.entities.get(SALES + "_" + table)?.properties;
  return ["Номенклатура_Key", "СтавкаНДС_Key"].every((name) =>
    columns?.some((p) => p.name === name && p.type === "Edm.Guid"),
  );
}

export async function vatHistory(
  conn: Connection,
  source: {
    organization: string;
    counterparty: string;
    currency: string;
    date: string;
    lines: { item: string; kind: "service" | "goods"; candidates: string[] }[];
  },
): Promise<Array<{ confirmed?: string | undefined; counts: Record<string, number>; complete: boolean }>> {
  type Entry = { confirmed?: string | undefined; counts: Record<string, number>; complete: boolean };
  const lines = Array.isArray(source?.lines) ? source.lines : [];
  const org = cleanGuid(source?.organization);
  const party = cleanGuid(source?.counterparty);
  const currency = cleanGuid(source?.currency);
  const before = moment(source?.date);
  const since = before === undefined ? undefined : before - lookbackDays * dayMs;

  const prepared = lines.map((line) => {
    const item = cleanGuid(line?.item);
    const table = line?.kind === "goods" ? GOODS_TABLE : line?.kind === "service" ? SERVICE_TABLE : undefined;
    const seen = new Set<string>();
    const candidates: string[] = [];
    if (Array.isArray(line?.candidates)) {
      for (const candidate of line.candidates) {
        const ref = cleanGuid(candidate);
        if (ref && !seen.has(ref)) {
          seen.add(ref);
          candidates.push(ref);
        }
      }
    }
    return { item, table, candidates };
  });
  const blank = (candidates: string[]): Record<string, number> =>
    Object.fromEntries(candidates.map((c) => [c, 0]));
  const needsQuery = (p: (typeof prepared)[number]): boolean =>
    !!p.item && !!p.table && p.candidates.length >= 2;

  // Нечего различать (пустые строки, один кандидат, пустой GUID) — запросов нет.
  if (!prepared.some(needsQuery))
    return prepared.map((p) => ({ counts: blank(p.candidates), complete: true }));
  const unavailable = (): Entry[] =>
    prepared.map((p) => ({ counts: blank(p.candidates), complete: !needsQuery(p) }));
  // Пустая область — запросов нет.
  if (!org || !party || !currency || before === undefined || since === undefined) return unavailable();

  let meta: MetadataMap;
  try {
    meta = await conn.getMetadata();
  } catch {
    return unavailable();
  }
  const entity = meta.entities.get(SALES);
  const pub = publishedSales(entity);
  if (!entity || !pub) return unavailable();
  const queryable = new Set(
    [...new Set(prepared.filter(needsQuery).map((p) => p.table as string))].filter((t) =>
      tablePublished(meta, entity, t),
    ),
  );
  const wanted = prepared.map((p) => needsQuery(p) && !!p.table && queryable.has(p.table as string));
  // Нужные таблицы не опубликованы — запросов нет, недостающие поля не додумываем.
  if (!wanted.some(Boolean)) return unavailable();

  const pubDateType = pub.dateType;
  const select = [
    "Ref_Key",
    "Date",
    "Posted",
    "DeletionMark",
    "Организация_Key",
    "Контрагент_Key",
    "ВалютаДокумента_Key",
    ...queryable,
  ];
  const path =
    SALES +
    buildQuery({
      select,
      filter: and(
        cmp("Организация_Key", "eq", odataGuid(org)),
        cmp("Контрагент_Key", "eq", odataGuid(party)),
        cmp("ВалютаДокумента_Key", "eq", odataGuid(currency)),
        cmp("Posted", "eq", "true"),
        cmp("DeletionMark", "eq", "false"),
        cmp("Date", "lt", dateLiteral(before, pubDateType)),
        cmp("Date", "ge", dateLiteral(since, pubDateType)),
      ),
      orderby: "Date desc",
      top: historyLimit,
    });

  let values: unknown[];
  let truncated = false;
  try {
    const page = await conn.client.getCollection<Row>(path);
    if (!page || !Array.isArray(page.value)) throw new Error("История ставок не является коллекцией.");
    values = page.value;
    truncated = Boolean(page["odata.nextLink"] ?? page["@odata.nextLink"]) || values.length >= historyLimit;
  } catch {
    return unavailable();
  }

  // Перепроверка по id: только подтверждённо активные, свои, прошлые, проведённые.
  const rows = values
    .slice(0, historyLimit)
    .map(asRow)
    .filter((r): r is Row => !!r);
  const activeIds = new Set(
    activeDocuments(rows)
      .map((r) => cleanGuid(r["Ref_Key"]))
      .filter((id): id is string => !!id),
  );
  const kept: Row[] = [];
  const seenIds = new Set<string>();
  for (const doc of rows) {
    const id = cleanGuid(doc["Ref_Key"]);
    const when = moment(doc["Date"]);
    if (!id || when === undefined) {
      truncated = true;
      continue;
    }
    if (seenIds.has(id)) {
      truncated = true;
      continue;
    }
    if (when >= before || when < since) continue;
    if (
      cleanGuid(doc["Организация_Key"]) !== org ||
      cleanGuid(doc["Контрагент_Key"]) !== party ||
      cleanGuid(doc["ВалютаДокумента_Key"]) !== currency
    )
      continue;
    if (doc["Posted"] !== true || !activeIds.has(id)) continue;
    seenIds.add(id);
    kept.push(doc);
  }

  return prepared.map((p, index) => {
    const counts = blank(p.candidates);
    if (!wanted[index] || !p.item || !p.table) return { counts, complete: !needsQuery(p) };
    const allowed = new Set(p.candidates);
    let blocked = false;
    let gaps = false;
    for (const doc of kept) {
      const raw = doc[p.table];
      if (!Array.isArray(raw)) {
        gaps = true;
        continue;
      }
      const rates = new Set<string>();
      let censored = false;
      for (const value of raw) {
        const row = asRow(value);
        if (!row || cleanGuid(row["Номенклатура_Key"]) !== p.item) continue;
        const rate = cleanGuid(row["СтавкаНДС_Key"]);
        // Строка по позиции есть, а ставка скрыта — выборка неполна.
        if (!rate) {
          censored = true;
          break;
        }
        rates.add(rate);
      }
      if (censored) {
        blocked = true;
        gaps = true;
        continue;
      }
      if (!rates.size) continue;
      // Разные ставки по одной позиции в одном документе — неоднозначность.
      if (rates.size > 1) {
        blocked = true;
        continue;
      }
      const only = [...rates][0]!;
      // Отличающийся ref, даже вне списка дублей, блокирует автовыбор.
      if (!allowed.has(only)) {
        blocked = true;
        continue;
      }
      counts[only] = (counts[only] ?? 0) + 1;
    }
    const complete = !truncated && !gaps;
    const hit = p.candidates.filter((c) => (counts[c] ?? 0) > 0);
    const single = hit.length === 1 ? hit[0]! : undefined;
    const confirmed =
      complete && !blocked && single !== undefined && (counts[single] ?? 0) >= 2 ? single : undefined;
    return confirmed === undefined ? { counts, complete } : { confirmed, counts, complete };
  });
}

/** Ordinary 16% only. Invoices can be issued without posting. */
export async function latestInvoiceVat(
  conn: Connection,
  organization: string,
  date: string,
  candidates: string[],
): Promise<string | undefined> {
  const org = cleanGuid(organization);
  const day = moment(date.slice(0, 10));
  if (!org || day === undefined || candidates.length < 2) return;
  const until = day + dayMs;
  const meta = await conn.getMetadata();
  const name = DOCUMENTS.customerInvoice.find((key) => meta.entities.has(key));
  if (!name) return;
  const entity = meta.entities.get(name)!;
  const fields = new Map(entity.properties.map((p) => [p.name, p.type]));
  const type = fields.get("Date");
  if (!type || !fields.has("DeletionMark") || !fields.has("Организация_Key")) return;
  const tables = [SERVICE_TABLE, GOODS_TABLE].filter((key) => fields.has(key));
  if (!tables.length) return;
  const allowed = new Set(candidates.map(cleanGuid).filter(Boolean));
  for (let skip = 0; skip < (conn.behavior?.maxRows ?? historyLimit); skip += historyLimit) {
    const query = buildQuery({
      filter: and(
        cmp("Организация_Key", "eq", odataGuid(org)),
        cmp("DeletionMark", "eq", "false"),
        cmp("Date", "lt", dateLiteral(until, type)),
      ),
      select: ["Date", "Ref_Key", "DeletionMark", "Организация_Key", ...tables],
      orderby: "Date desc,Ref_Key desc",
      top: historyLimit,
      skip,
    });
    const page = await conn.client.getCollection<Row>(name + query);
    const rows = page.value ?? [];
    const active = rows.filter(
      (r) =>
        cleanGuid(r.Ref_Key) &&
        r.DeletionMark === false &&
        cleanGuid(r.Организация_Key) === org &&
        (moment(r.Date) ?? Infinity) < until,
    );
    active.sort((a, b) => moment(b.Date)! - moment(a.Date)!);
    for (const row of active) {
      for (const table of tables) {
        const lines = row[table];
        if (!Array.isArray(lines)) continue;
        for (const line of lines) {
          const ref = cleanGuid(asRow(line)?.СтавкаНДС_Key);
          if (ref && allowed.has(ref)) return ref;
        }
      }
    }
    if (rows.length < historyLimit) break;
  }
}
