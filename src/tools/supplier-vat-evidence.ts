import type { Connection } from "../context.js";
import { EMPTY_GUID, guidValue, sameRef } from "../odata/guid.js";
import { and, cmp, odataGuid } from "../odata/query.js";
import { fetchAll } from "../odata/pagination.js";
import { organizationPolicy } from "../core/prepare/organization-policy.js";
import type { EntityMeta } from "../types/odata.js";

type Row = Record<string, unknown>;

/**
 * Контекст для вопроса significantZeroVat в счёте поставщика (услуга с явным
 * vatAmount=0 без ставки на значимой сумме): политика организации и прежние
 * документы того же поставщика. Только чтение, только справка в текст вопроса.
 *
 * Правила, которые модуль соблюдает сам:
 * - читает политику через существующий organizationPolicy (не меняет его);
 * - ищет только прошлое: Date строго ранее начала дня документа, только свои
 *   организация и поставщик; чужие организации/контрагенты, непроведённые
 *   поступления, документы с неизвестным или истинным DeletionMark, текущую
 *   ссылку и будущее не берёт; документы в чужой валюте не смешивает;
 * - виды: ПоступлениеТоваровУслуг, СчетФактураПолученный, по возможности
 *   счета поставщика (у них корректно отсутствие проведения — проводок нет);
 * - ставку называет только по совпавшей строке вопроса в её виде (Товары /
 *   Услуги): по подтверждённой номенклатуре либо по точному непустому
 *   содержанию; ставку всего документа по большинству разных ставок не
 *   называет — только единогласную; смешанные совпадения и противоречие
 *   строки с шапкой «без НДС» — неуспех, без выдуманной ставки;
 * - свежих документов давно нет — говорит это прямо, старые (хоть прошлый
 *   год) показывает с датой, без жёсткого cut-off; при неполном доступе
 *   (часть наборов не прочиталась) давности «не было» не утверждает;
 * - приоритет — точное совпадение договора и валюты, упоминает максимум
 *   пару последних документов и только одну строку (услугу/товар вопроса);
 * - одно основание и счёт-фактура к нему — одно подтверждение, а не два;
 * - ставку никогда не называет рекомендуемой и ничего не подставляет:
 *   итог — максимум одно-два коротких предложения в текст вопроса, без guid
 *   и технических имён; совместимые варианты вопроса не трогает;
 * - ставка по организации или по истории не выводится: только наблюдаемые
 *   названия из строк документов («без НДС»), плюс оговорка, что политика
 *   сама по себе ставку не определяет; чужой договор помечается явно;
 * - при ошибке сети, недоступном регистре или без доказательств — результата
 *   нет (sentence undefined), вызывающий код оставляет прежний вопрос.
 *
 * Кэш операции: политика и прошлые документы читаются максимум один раз на
 * подготовку счёта — вызывающий код создаёт кэш через
 * createSupplierVatEvidenceCache и передаёт его в каждый вызов в рамках одной
 * подготовки. Кэш живёт только внутри операции (не смешивает пользователей и
 * базы: чужое соединение кэш не читает и не пишет), повторные вызовы только
 * разбирают строки локально.
 */

const RECEIPT = "Document_ПоступлениеТоваровУслуг";
const RECEIVED_INVOICE = "Document_СчетФактураПолученный";
const SUPPLIER_BILL = "Document_СчетНаОплатуПоставщика";

const ORG_KEY = "Организация_Key";
const PARTY_KEY = "Контрагент_Key";
const CONTRACT_KEY = "ДоговорКонтрагента_Key";
const CURRENCY_KEY = "ВалютаДокумента_Key";
const ACCOUNT_VAT = "УчитыватьНДС";

const TABLES = ["Товары", "Услуги"] as const;

/** Сколько строк читать с каждого вида (после сортировки берём 3). */
const perSetLimit = 10;
/** Сколько документов упоминать максимум. */
const keptDocs = 3;
/** «За последние полгода документов нет» — 180 дней от даты документа. */
const halfYearDays = 180;
const dayMs = 86_400_000;

export interface SupplierVatLineIdentity {
  kind: "goods" | "services";
  /** GUID номенклатуры строки вопроса (если разрешилась). */
  itemRef?: string | undefined;
  /** Содержание услуги / название (для строк без номенклатуры). */
  content?: string | undefined;
}

export interface SupplierVatEvidenceRequest {
  organization: unknown;
  supplier: unknown;
  contract?: unknown;
  currency?: unknown;
  /** Дата документа YYYY-MM-DD. */
  date: unknown;
  line: SupplierVatLineIdentity;
  /** Ставки из уже загруженного справочника: ref → название и процент. */
  rates: Array<{ ref: string; name: string; percent: number }>;
  /** Ссылки текущего документа — не брать (защита на будущее). */
  excludeRefs?: Iterable<string | null | undefined> | undefined;
}

export type SupplierVatEvidenceStatus = "found" | "none" | "unavailable" | "insufficient_context";

export interface SupplierVatEvidence {
  status: SupplierVatEvidenceStatus;
  /** Готовое дополнение к тексту вопроса (без точки слияния — вызывающий добавляет сам). */
  sentence?: string | undefined;
  /** Сколько прошлых документов разобрано. */
  examined?: number | undefined;
}

/** Сырые строки одного набора прошлых документов (undefined — набор не прочитался). */
interface CachedPriors {
  sets: string[];
  columns: Array<Set<string>>;
  rows: Array<Row[] | undefined>;
}

export interface SupplierVatEvidenceCache {
  /**
   * Локальный кэш одной подготовки счёта: политика и прошлые документы.
   * Создавать через createSupplierVatEvidenceCache на каждую подготовку,
   * между операциями не переиспользовать. Первое соединение становится
   * владельцем: вызовы с чужим соединением кэш не читают и не пишут, а
   * читают напрямую (безопасная деградация вместо смешивания баз).
   */
  owner?: Connection | undefined;
  meta?: { entities: Map<string, EntityMeta> } | { unavailable: true } | undefined;
  policy?: Map<string, { vatPayer: boolean | null } | { unavailable: true }> | undefined;
  priors?: Map<string, CachedPriors | { unavailable: true }> | undefined;
}

/** Новый пустой кэш на одну подготовку счёта. */
export function createSupplierVatEvidenceCache(): SupplierVatEvidenceCache {
  return {};
}

const asRow = (value: unknown): Row | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;

const cleanGuid = (value: unknown): string | undefined => {
  const guid = guidValue(value);
  return guid && guid !== EMPTY_GUID ? guid : undefined;
};

const cleanDate = (value: unknown): string | undefined =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;

const cleanDay = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length < 10) return undefined;
  const day = value.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined;
};

const ruDate = (day: string): string => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

/** Для сравнения содержания: регистр, ё/е, знаки и пробелы не важны. */
const textKey = (s: string): string =>
  s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const columnsOf = (entity: EntityMeta | undefined): Set<string> =>
  new Set(entity?.properties.map((p) => p.name) ?? []);

interface PriorDoc {
  set: string;
  ref: string;
  day: string;
  posted: boolean | null;
  contractRef?: string | undefined;
  currencyRef?: string | undefined;
  /**
   * Ставка, доказанная совпавшими строками вопроса (null — строка вопроса
   * здесь не нашлась либо совпадения смешанные/противоречивые).
   */
  lineRate: string | null;
  /**
   * Итоговая ставка документа для цитирования: ставка совпавших строк, иначе
   * единогласная ставка всего документа (null — не доказано).
   */
  effective: string | null;
  /** Строка вопроса нашлась в этом документе со своей ставкой. */
  lineMatch: boolean;
}

function isPositiveAmount(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

async function readPriorSet(
  conn: Connection,
  entity: EntityMeta | undefined,
  set: string,
  org: string,
  party: string,
  date: string,
): Promise<Row[] | undefined> {
  const cols = columnsOf(entity);
  if (!entity || !cols.has("Ref_Key") || !cols.has("Date") || !cols.has(ORG_KEY) || !cols.has(PARTY_KEY))
    return [];
  const select = [
    "Ref_Key",
    "Date",
    "Number",
    "DeletionMark",
    "Posted",
    ORG_KEY,
    PARTY_KEY,
    CONTRACT_KEY,
    CURRENCY_KEY,
    ACCOUNT_VAT,
    ...TABLES.filter((t) => cols.has(t)),
  ].filter(
    (c) => c === "Ref_Key" || c === "Date" || cols.has(c) || TABLES.includes(c as (typeof TABLES)[number]),
  );
  const filter = and(
    cmp(ORG_KEY, "eq", odataGuid(org)),
    cmp(PARTY_KEY, "eq", odataGuid(party)),
    cmp("Date", "lt", `datetime'${date}T00:00:00'`),
    cols.has("DeletionMark") ? cmp("DeletionMark", "eq", "false") : undefined,
  );
  try {
    const { rows } = await fetchAll(
      conn.client,
      set,
      { select, filter, orderby: "Date desc" },
      10,
      perSetLimit,
    );
    return rows.map(asRow).filter((r): r is Row => !!r);
  } catch {
    return undefined;
  }
}

const sameName = (names: string[]): boolean => names.length > 0 && names.every((n) => n === names[0]);

/**
 * Совпавшие строки вопроса в заданной табличной части и их ставки.
 * Совпадение — только в своём виде (Товары/Услуги): по подтверждённой
 * номенклатуре либо по точному непустому содержанию. Несовпавшие строки
 * документа игнорируются: чужие ставки на строку вопроса не переносятся.
 */
function collectMatches(
  row: Row,
  matchTable: string | undefined,
  line: SupplierVatLineIdentity,
  byRef: Map<string, { name: string; percent: number }>,
): { names: string[]; unknown: boolean; positive: boolean; count: number } {
  const out = { names: [] as string[], unknown: false, positive: false, count: 0 };
  const item = cleanGuid(line.itemRef);
  const text = line.content?.trim() ? textKey(line.content) : undefined;
  if ((!item && !text) || !matchTable) return out;
  const lines = row[matchTable];
  if (!Array.isArray(lines)) return out;
  for (const value of lines) {
    const l = asRow(value);
    if (!l) continue;
    const hit = item
      ? !!cleanGuid(l["Номенклатура_Key"]) && sameRef(l["Номенклатура_Key"], item)
      : (() => {
          const s = typeof l["Содержание"] === "string" ? textKey(l["Содержание"]) : "";
          return !!s && s === text;
        })();
    if (!hit) continue;
    out.count += 1;
    const ref = cleanGuid(l["СтавкаНДС_Key"]);
    const known = ref ? byRef.get(ref) : undefined;
    if (!known) {
      out.unknown = true;
      continue;
    }
    if (known.percent > 0 || isPositiveAmount(l["СуммаНДС"])) out.positive = true;
    out.names.push(known.name);
  }
  return out;
}

/**
 * Ставка, доказанная совпавшими строками вопроса (null — не доказано).
 * Смешанные совпадения (разные ставки) и противоречие позитивной строки
 * с шапкой «без НДС» — неуспех: ставку не выдумываем.
 */
function matchedLineRate(
  row: Row,
  matchTable: string | undefined,
  line: SupplierVatLineIdentity,
  byRef: Map<string, { name: string; percent: number }>,
): string | null {
  const m = collectMatches(row, matchTable, line, byRef);
  if (!m.count || m.unknown) return null;
  if (row[ACCOUNT_VAT] === false && m.positive) return null;
  if (!sameName(m.names)) return null;
  return m.names[0] ?? null;
}

/**
 * Единогласная ставка всего документа (null — не доказано).
 * Большинство разных ставок ставкой документа не называется: смешанные и
 * неизвестные ставки — неуспех. Шапка «без НДС» доказывает нулевой режим,
 * но не перекрывает позитивные строки (противоречие — неуспех).
 */
function unanimousDocRate(
  row: Row,
  tables: string[],
  byRef: Map<string, { name: string; percent: number }>,
): string | null {
  const headerNoVat = row[ACCOUNT_VAT] === false;
  const names: string[] = [];
  let unknown = false;
  let positive = false;
  for (const t of tables) {
    const lines = row[t];
    if (!Array.isArray(lines)) continue;
    for (const value of lines) {
      const line = asRow(value);
      if (!line) {
        unknown = true;
        continue;
      }
      const ref = cleanGuid(line["СтавкаНДС_Key"]);
      const known = ref ? byRef.get(ref) : undefined;
      if (!known) {
        unknown = true;
        continue;
      }
      if (known.percent > 0 || isPositiveAmount(line["СуммаНДС"])) positive = true;
      names.push(known.name);
    }
  }
  if (headerNoVat && positive) return null;
  if (!names.length) return headerNoVat ? "без НДС" : null;
  if (unknown || !sameName(names)) return null;
  return names[0] ?? null;
}

/** Политика — только флаг плательщика НДС; ошибка чтения гасит контекст целиком. */
async function readVatPayer(
  conn: Connection,
  org: string,
  date: string,
): Promise<{ vatPayer: boolean | null } | { unavailable: true }> {
  try {
    const policy = await organizationPolicy(conn, { organization: org, date });
    return { vatPayer: policy && typeof policy.vatPayer === "boolean" ? policy.vatPayer : null };
  } catch {
    return { unavailable: true };
  }
}

const kindName = (set: string): string =>
  set === RECEIPT ? "поступление" : set === RECEIVED_INVOICE ? "счёт-фактура" : "счёт поставщика";

export async function supplierVatContext(
  conn: Connection,
  req: SupplierVatEvidenceRequest,
  cache?: SupplierVatEvidenceCache,
): Promise<SupplierVatEvidence> {
  const org = cleanGuid(req?.organization);
  const party = cleanGuid(req?.supplier);
  const date = cleanDate(req?.date);
  const line = req?.line;
  if (!org || !party || !date || !line || (line.kind !== "goods" && line.kind !== "services"))
    return { status: "insufficient_context" };
  const contract = cleanGuid(req?.contract);
  const currency = cleanGuid(req?.currency);
  const excluded = new Set<string>();
  if (req?.excludeRefs)
    for (const r of req.excludeRefs) {
      const g = cleanGuid(r);
      if (g) excluded.add(g);
    }
  const byRef = new Map<string, { name: string; percent: number }>();
  if (Array.isArray(req?.rates))
    for (const r of req.rates) {
      const g = cleanGuid(r?.ref);
      if (g && typeof r?.name === "string" && r.name.trim() !== "" && typeof r?.percent === "number")
        byRef.set(g, { name: r.name, percent: r.percent });
    }

  // Кэш локален внутри операции: чужое соединение его не читает и не пишет.
  const liveCache = cache && (!cache.owner || cache.owner === conn) ? cache : undefined;
  if (cache && !cache.owner) cache.owner = conn;

  let meta: { entities: Map<string, EntityMeta> };
  if (liveCache?.meta) {
    if ("unavailable" in liveCache.meta) return { status: "unavailable" };
    meta = liveCache.meta;
  } else {
    try {
      meta = await conn.getMetadata();
    } catch {
      if (liveCache) liveCache.meta = { unavailable: true };
      return { status: "unavailable" };
    }
    if (liveCache) liveCache.meta = meta;
  }

  // Политика — только справка, ошибки чтения гасят контекст целиком в «нет доказательств».
  const policyKey = `${org}|${date}`;
  let vatPayer: boolean | null;
  const cachedPolicy = liveCache?.policy?.get(policyKey);
  if (cachedPolicy) {
    if ("unavailable" in cachedPolicy) return { status: "unavailable" };
    vatPayer = cachedPolicy.vatPayer;
  } else {
    const policy = await readVatPayer(conn, org, date);
    if ("unavailable" in policy) {
      if (liveCache) {
        if (!liveCache.policy) liveCache.policy = new Map();
        liveCache.policy.set(policyKey, policy);
      }
      return { status: "unavailable" };
    }
    vatPayer = policy.vatPayer;
    if (liveCache) {
      if (!liveCache.policy) liveCache.policy = new Map();
      liveCache.policy.set(policyKey, policy);
    }
  }

  const priorsKey = `${org}|${party}|${date}`;
  const cachedPriors = liveCache?.priors?.get(priorsKey);
  if (cachedPriors && "unavailable" in cachedPriors) return { status: "unavailable" };
  let sets: string[];
  let columns: Array<Set<string>>;
  let reads: Array<Row[] | undefined>;
  if (cachedPriors) {
    ({ sets, columns, rows: reads } = cachedPriors);
  } else {
    const found = [RECEIPT, RECEIVED_INVOICE, SUPPLIER_BILL].filter((s) => meta.entities.has(s));
    if (!found.length) {
      if (liveCache) {
        if (!liveCache.priors) liveCache.priors = new Map();
        liveCache.priors.set(priorsKey, { unavailable: true });
      }
      return { status: "unavailable" };
    }
    const fetched = await Promise.all(
      found.map((s) => readPriorSet(conn, meta.entities.get(s), s, org, party, date)),
    );
    if (fetched.every((r) => r === undefined)) {
      if (liveCache) {
        if (!liveCache.priors) liveCache.priors = new Map();
        liveCache.priors.set(priorsKey, { unavailable: true });
      }
      return { status: "unavailable" };
    }
    sets = found;
    columns = found.map((s) => columnsOf(meta.entities.get(s)));
    reads = fetched;
    if (liveCache) {
      if (!liveCache.priors) liveCache.priors = new Map();
      liveCache.priors.set(priorsKey, { sets, columns, rows: reads });
    }
  }
  // Часть наборов не прочиталась — доступ неполный: давности «не было» не утверждаем.
  const partial = reads.some((r) => r === undefined);

  const wantTable = line.kind === "goods" ? "Товары" : "Услуги";
  const docs: PriorDoc[] = [];
  for (const [i, rows] of reads.entries()) {
    if (!rows) continue;
    const set = sets[i]!;
    const cols = columns[i] ?? new Set<string>();
    const tables = TABLES.filter((t) => cols.has(t));
    const matchTable = cols.has(wantTable) ? wantTable : undefined;
    for (const row of rows) {
      const ref = cleanGuid(row["Ref_Key"]);
      const day = cleanDay(row["Date"]);
      if (!ref || !day || excluded.has(ref)) continue;
      // Точный фильтр уже в запросе — ответ перепроверяем локально.
      if (cleanGuid(row[ORG_KEY]) !== org || cleanGuid(row[PARTY_KEY]) !== party) continue;
      if (day >= date) continue;
      // Неизвестный DeletionMark — не доказательство: берём только явно неудалённые.
      if (row["DeletionMark"] !== false) continue;
      // Непроведённые поступления — не доказательства; счета поставщика и
      // полученные счета-фактуры проводок не требуют — берём как есть.
      if (set === RECEIPT && row["Posted"] === false) continue;
      // Валюты не смешиваем: документ в чужой валюте — не подтверждение для текущей.
      const currencyRef = cleanGuid(row[CURRENCY_KEY]);
      if (currency && currencyRef && !sameRef(currencyRef, currency)) continue;
      const lineRate = matchedLineRate(row, matchTable, line, byRef);
      const effective = lineRate ?? unanimousDocRate(row, tables, byRef);
      // Черновой счёт поставщика без проверяемого НДС-сигнала — шум, а не
      // доказательство: он затенял бы настоящие документы. С сигналом — слабое
      // подтверждение (ранжируется ниже проведённых).
      if (set === SUPPLIER_BILL && row["Posted"] !== true && effective === null) continue;
      docs.push({
        set,
        ref,
        day,
        posted: typeof row["Posted"] === "boolean" ? row["Posted"] : null,
        contractRef: cleanGuid(row[CONTRACT_KEY]),
        currencyRef,
        lineRate,
        effective,
        lineMatch: lineRate !== null,
      });
    }
  }
  if (!docs.length) return { status: "none", examined: 0 };

  // Приоритет — точное совпадение договора и валюты, проведённые — выше черновых
  // счетов, внутри — свежее первым.
  const rank = (d: PriorDoc): number =>
    (contract && d.contractRef && sameRef(d.contractRef, contract) ? 0 : 2) +
    (currency && d.currencyRef && sameRef(d.currencyRef, currency) ? 0 : 1) +
    (d.set === SUPPLIER_BILL && d.posted !== true ? 4 : 0);
  docs.sort((a, b) => rank(a) - rank(b) || (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  const kept = docs.slice(0, keptDocs);

  // Одно основание и счёт-фактура к нему — одно подтверждение: группируем по
  // договору и дню, противоречивые ставки в группе — неоднозначность. Группы
  // без доказанной ставки пропускаем: показать нечего, давность при этом
  // считается по всем документам, а дата в подсказке — явная оговорка.
  const newest = kept.find((d) => d.effective);
  if (!newest) return { status: "none", examined: docs.length };
  const group = kept.filter(
    (d) => d.day === newest.day && (d.contractRef ?? "") === (newest.contractRef ?? ""),
  );
  const known = group.filter((d) => d.effective);
  if (!known.length) return { status: "none", examined: docs.length };
  const labels = new Set(known.map((d) => d.effective as string));
  if (labels.size > 1) return { status: "none", examined: docs.length };
  const rateName = [...labels][0]!;
  const kinds = [...new Set(group.map((d) => kindName(d.set)))].join(" и ");
  const postedReceipt = group.some((d) => d.set === RECEIPT);
  const kindText = postedReceipt ? kinds.replace("поступление", "проведённое поступление") : kinds;
  let contractText = "";
  if (contract && newest.contractRef)
    contractText = sameRef(newest.contractRef, contract) ? "по тому же договору" : "по другому договору";
  const lineText = group.some((d) => d.lineMatch && d.lineRate === rateName)
    ? `с ${line.kind === "services" ? "той же услугой" : "тем же товаром"} `
    : "";

  const sinceDay = new Date(`${date}T00:00:00Z`).getTime() - halfYearDays * dayMs;
  const since = new Date(sinceDay).toISOString().slice(0, 10);
  const gap =
    !partial && docs.every((d) => d.day < since)
      ? "За последние полгода у этого поставщика таких документов не было; "
      : "";
  const policyText =
    vatPayer === true
      ? "Организация — плательщик НДС, но само по себе это ставку не определяет. "
      : vatPayer === false
        ? "Организация не является плательщиком НДС, но ставку всё равно сверьте со счётом поставщика. "
        : "";
  const sentence =
    `${policyText}${gap}${ruDate(newest.day)} было ${kindText} ${lineText}«${rateName}»` +
    (contractText ? ` ${contractText}` : "") +
    " — сверьте ставку со счётом поставщика.";
  return { status: "found", sentence, examined: docs.length };
}
