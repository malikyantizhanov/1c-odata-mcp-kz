import type { Connection } from "../../context.js";
import { activeDocuments, documentDeletion } from "../../odata/active-documents.js";
import { minorUnits } from "../../odata/document-totals.js";
import { EMPTY_GUID, guidValue, isReferenceType } from "../../odata/guid.js";
import { and, buildQuery, cmp, odataGuid, or } from "../../odata/query.js";
import { getResource, resourceForEntitySet, resourcePath } from "../registry/index.js";
import type { MetadataMap } from "../../types/odata.js";

/**
 * Обогащение одиночной карточки доказанным основанием в 1С. Только чтение, без рекурсии.
 *
 * Тип счёта из строк РасшифровкаПлатежа никогда не угадывается: он берётся ТОЛЬКО
 * из навигации `СчетНаОплату` отдельного типа `{set}_РасшифровкаПлатежа`
 * (`meta.entities.get(set + "_" + table)?.navigations`), где в toType указан точный
 * тип счёта этой базы. Явный `_Type` заголовка обязательно сверяется с навигацией
 * `ДокументОснование` (противоречие исключает подбор); без навигации заголовок
 * допустим, если публикация и тип из registry подтверждены.
 * Чтение — один getCollection на группу одного типа, одиночных GET по GUID нет.
 */

type Row = Record<string, unknown>;

const HEADER_REF = "ДокументОснование";
const HEADER_KEY = "ДокументОснование_Key";
const HEADER_TYPE = "ДокументОснование_Type";
const HEADER_NAV = "ДокументОснование";
const BREAKDOWN = "РасшифровкаПлатежа";
const BREAKDOWN_KEY = "СчетНаОплату_Key";
/** Имя навигации с точным типом счёта в типе `{set}_РасшифровкаПлатежа`. */
const BREAKDOWN_NAV = "СчетНаОплату";
/** Не больше трёх ссылок за вызов: меньше чтений, меньше шансов на ошибку. */
const MAX_LINKS = 3;
const CLOSED_STATUS = /аннул|отклон|отозв|закрыт|void|cancel|reject|closed/i;

/** Коммерческие документы, разрешённые к чтению. Зарплата и сведения персонала исключены. */
const ALLOWED = new Set([
  "sales",
  "purchases",
  "customer-invoices",
  "supplier-invoices",
  "customer-returns",
  "supplier-returns",
  "goods-transfers",
  "material-requisitions",
  "write-offs",
  "vat-invoices-issued",
  "vat-invoices-received",
]);

export interface BasisDocument {
  id: string;
  entitySet: string;
  resource: string;
  /** Точный путь чтения из registry. */
  path: string;
  title: string;
  number: string;
  date: string;
  incomingNumber?: string | undefined;
  incomingDate?: string | undefined;
  amount?: number | undefined;
  /** Только реальный реквизит или надёжный подсчёт по полному набору строк; иначе отсутствует. */
  vat?: number | undefined;
  vatComplete: boolean;
  /** Организация источника, подтверждённая карточкой основания. */
  organizationRef: string;
  currencyRef?: string | undefined;
  counterpartyRef?: string | undefined;
  contractRef?: string | undefined;
  posted: boolean | null;
  deleted: false;
  /** Из каких полей источника взята ссылка. */
  sourceFields: string[];
  /** Тип явно указан в источнике (header), а не доказан навигацией (строки без типа). */
  sourceTyped: boolean;
  /** Непроведённый счёт — только справка, не доказательство оплаты. */
  asReference: boolean;
  lineCount: number | null;
  tablesRead: string[];
}

export interface BasisCheck {
  status: "found" | "partial" | "none" | "unverified" | "incomplete";
  complete: boolean;
  needsChoice: boolean;
  explanation: string;
  scope?: { organization: string; counterparty: string; currency: string } | undefined;
  examined: number;
}

const asRow = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};

const validId = (value: unknown): string | undefined => {
  const id = guidValue(value);
  return id && id !== EMPTY_GUID ? id : undefined;
};

const kindOf = (value: unknown): string | undefined => {
  if (typeof value !== "string") return;
  const name = value.trim().replace(/^StandardODATA\./, "");
  return name || undefined;
};

const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Проверка registry: известный коммерческий документ с правом чтения. */
function allowedSet(entitySet: string): { resource: string; title: string } | undefined {
  const r = resourceForEntitySet(entitySet);
  if (!r || r.group !== "documents" || r.kind !== "document") return;
  if (r.wave !== 1 || !r.methods.includes("get")) return;
  if (!ALLOWED.has(r.name)) return;
  return { resource: r.name, title: r.title };
}

function readPath(resource: string, id: string): string {
  const r = getResource(resource);
  return r ? `${resourcePath(r)}/${id}` : `/v1/documents/${resource}/${id}`;
}

/** Точный тип связи из метаданных: только именованная навигация, без догадок. */
function navTarget(meta: MetadataMap, entityKey: string, navName: string): string | undefined {
  const nav = meta.entities.get(entityKey)?.navigations?.find((n) => n.name === navName);
  return kindOf(nav?.toType);
}

function headerLink(source: Row): {
  id?: string | undefined;
  type?: string | undefined;
  refPresent: boolean;
  typePresent: boolean;
} {
  const rawComposite = source[HEADER_REF];
  const rawKey = source[HEADER_KEY];
  const rawType = source[HEADER_TYPE];
  const supplied = (v: unknown) => v != null && v !== "" && guidValue(v) !== EMPTY_GUID;
  const refPresent = supplied(rawComposite) || supplied(rawKey);
  const typePresent = rawType != null && rawType !== "" && rawType !== "StandardODATA.Undefined";
  return {
    id:
      supplied(rawComposite) && supplied(rawKey) && validId(rawComposite) !== validId(rawKey)
        ? undefined
        : (validId(rawComposite) ?? validId(rawKey)),
    type: typePresent ? kindOf(rawType) : undefined,
    refPresent,
    typePresent,
  };
}

function breakdownIds(source: Row): { ids: string[]; broken: boolean } {
  const table = source[BREAKDOWN];
  if (table == null) return { ids: [], broken: false };
  if (!Array.isArray(table)) return { ids: [], broken: true };
  const ids: string[] = [];
  let broken = false;
  for (const line of table) {
    const id = validId(asRow(line)[BREAKDOWN_KEY]);
    if (id) {
      if (!ids.includes(id)) ids.push(id);
      if (ids.length > MAX_LINKS) break;
    } else if (
      asRow(line)[BREAKDOWN_KEY] != null &&
      asRow(line)[BREAKDOWN_KEY] !== "" &&
      guidValue(asRow(line)[BREAKDOWN_KEY]) !== EMPTY_GUID
    )
      broken = true;
  }
  return { ids, broken };
}

function vatOf(row: Row, tables: string[]): { vat?: number | undefined; complete: boolean } {
  for (const key of ["СуммаНДС", "СуммаНДСДокумента"]) {
    const value = row[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      const units = minorUnits(value);
      if (units !== undefined) return { vat: Number(units) / 100, complete: true };
    }
  }
  const present = tables.filter((t) => Array.isArray(row[t]));
  if (
    !present.length ||
    present.length !== tables.length ||
    !present.some((t) => (row[t] as unknown[]).length)
  )
    return { complete: false };
  // Надёжно только когда все ожидаемые части прочитаны целиком и у каждой строки есть СуммаНДС.
  let total = 0n;
  for (const table of present) {
    for (const item of row[table] as unknown[]) {
      const sum = asRow(item)["СуммаНДС"];
      if (typeof sum !== "number" || !Number.isFinite(sum) || sum < 0) return { complete: false };
      const units = minorUnits(sum);
      if (units === undefined) return { complete: false };
      total += units;
    }
  }
  const vat = Number(total) / 100;
  if (!Number.isSafeInteger(Number(total)) || minorUnits(vat) !== total) return { complete: false };
  return { vat, complete: true };
}

function projection(
  row: Row,
  entitySet: string,
  resource: string,
  title: string,
  organizationRef: string,
  sourceFields: string[],
  sourceTyped: boolean,
  expectedTables: string[],
): BasisDocument | undefined {
  const id = validId(row.Ref_Key);
  if (!id || !activeDocuments([row]).length) return;
  if (typeof row["Статус"] === "string" && CLOSED_STATUS.test(row["Статус"] as string)) return;
  const tables = ["Товары", "Услуги"].filter((t) => Array.isArray(row[t]));
  if (Object.hasOwn(row, "Товары") && !Array.isArray(row["Товары"])) return;
  if (Object.hasOwn(row, "Услуги") && !Array.isArray(row["Услуги"])) return;
  const lineCount = tables.length ? tables.reduce((n, t) => n + (row[t] as unknown[]).length, 0) : null;
  const amount = row["СуммаДокумента"];
  const { vat, complete } = vatOf(row, expectedTables);
  const posted = typeof row.Posted === "boolean" ? row.Posted : null;
  const asReference = ["customer-invoices", "supplier-invoices"].includes(resource) && posted === false;
  if (posted !== true && !asReference) return;
  return {
    id,
    entitySet,
    resource,
    path: readPath(resource, id),
    title,
    number: textOf(row.Number),
    date: textOf(row.Date),
    ...(textOf(row["НомерВходящегоДокумента"])
      ? { incomingNumber: textOf(row["НомерВходящегоДокумента"]) }
      : {}),
    ...(textOf(row["ДатаВходящегоДокумента"]) && !textOf(row["ДатаВходящегоДокумента"]).startsWith("0001-")
      ? { incomingDate: textOf(row["ДатаВходящегоДокумента"]) }
      : {}),
    ...(typeof amount === "number" && Number.isFinite(amount) ? { amount } : {}),
    ...(vat !== undefined ? { vat } : {}),
    vatComplete: complete,
    organizationRef,
    ...(validId(row["ВалютаДокумента_Key"]) ? { currencyRef: validId(row["ВалютаДокумента_Key"]) } : {}),
    ...(validId(row["Контрагент_Key"]) ? { counterpartyRef: validId(row["Контрагент_Key"]) } : {}),
    ...(validId(row["ДоговорКонтрагента_Key"])
      ? { contractRef: validId(row["ДоговорКонтрагента_Key"]) }
      : {}),
    posted,
    deleted: false,
    sourceFields,
    sourceTyped,
    asReference,
    lineCount,
    tablesRead: tables,
  };
}

const unverified = (
  explanation: string,
  scope?: BasisCheck["scope"],
): { basisDocuments: []; basisCheck: BasisCheck } => ({
  basisDocuments: [],
  basisCheck: { status: "unverified", complete: false, needsChoice: false, explanation, scope, examined: 0 },
});

/**
 * Доказанное основание одиночной карточки: header ДокументОснование(+Type) и/или
 * СчетНаОплату_Key строк РасшифровкаПлатежа с точным типом из навигации метаданных.
 * Без ссылок — undefined и ни одного GET. Без явной пары и без навигации — unverified
 * без чтений по удаче. Одинаковый id на разные типы — ничего не подбираем.
 */
export async function linkedDocuments(
  conn: Connection,
  set: string,
  source: Row,
  invoice?: { entitySet: string; document: Row },
): Promise<{ basisDocuments: BasisDocument[]; basisCheck: BasisCheck } | undefined> {
  const header = headerLink(source);
  const breakdown = breakdownIds(source);
  const hasLinks = header.refPresent || header.typePresent || breakdown.ids.length > 0 || breakdown.broken;
  const deleted = documentDeletion(source);
  if (deleted === true) {
    // Удалённый источник: без ссылок блока нет вообще, иначе unverified без чтений.
    if (!hasLinks) return undefined;
    return unverified("Источник удалён: подбор основания исключён.");
  }
  // Записанная карточка (есть Ref_Key) без явного DeletionMark=false не подтверждает активность.
  if (validId(source.Ref_Key) && deleted !== false) {
    return unverified("В карточке нет явного признака активности: основание не подтверждается.");
  }
  if (!hasLinks) return undefined;
  const org = validId(source["Организация_Key"]);
  const cp = validId(source["Контрагент_Key"]);
  const currency = validId(source["ВалютаДокумента_Key"]);
  if (!org || !cp || !currency) {
    return unverified("Нет единой организации, контрагента и валюты источника: основание не подтверждается.");
  }
  const scope = { organization: org, counterparty: cp, currency };
  // Ссылка без типа, тип без ссылки, битая строка — весь подбор исключён.
  if (breakdown.broken || (header.refPresent && !header.id) || (header.typePresent && !header.id)) {
    return unverified("Ссылка основания неполная: уточните ссылку и вид документа-основания.", scope);
  }
  if (header.type && !isReferenceType(header.type)) {
    return unverified(`Вид «${header.type}» не является ссылочным типом 1С.`, scope);
  }

  let meta: MetadataMap;
  try {
    meta = await conn.getMetadata();
  } catch {
    return {
      basisDocuments: [],
      basisCheck: {
        status: "incomplete",
        complete: false,
        needsChoice: false,
        explanation: "Не удалось прочитать описание базы: основание не подтверждено.",
        scope,
        examined: 0,
      },
    };
  }
  const available = await conn.available().catch(() => new Set<string>());

  // Заголовок: явная пара + сверка с навигацией ДокументОснование при её наличии.
  type Link = { id: string; entitySet: string; fields: string[]; typed: boolean };
  let headerLink_: Link | undefined;
  if (header.id && !header.type && validId(source[HEADER_KEY])) {
    header.type = navTarget(meta, set, HEADER_NAV);
  }
  if (header.id && !header.type)
    return unverified("Для ссылки не подтверждён тип документа-основания.", scope);
  if (header.id && header.type) {
    const allowed = allowedSet(header.type);
    const published = allowed && available.has(header.type) ? header.type : undefined;
    if (!allowed || !published) {
      return unverified(`Вид «${header.type}» не входит в читаемые коммерческие документы этой базы.`, scope);
    }
    const navType = navTarget(meta, set, HEADER_NAV);
    if (navType && navType !== header.type) {
      return unverified(
        `Вид «${header.type}» противоречит связи «${HEADER_NAV}» (${navType}): основание не подтверждается.`,
        scope,
      );
    }
    headerLink_ = { id: header.id, entitySet: published, fields: [HEADER_REF], typed: true };
  }

  // Строки: тип ТОЛЬКО из навигации СчетНаОплату типа `{set}_РасшифровкаПлатежа`.
  let lineType: string | undefined;
  let droppedLines = 0;
  if (breakdown.ids.length) {
    const navType = navTarget(meta, `${set}_${BREAKDOWN}`, BREAKDOWN_NAV);
    const allowed = navType ? allowedSet(navType) : undefined;
    const published = navType && allowed && available.has(navType) ? navType : undefined;
    if (!published) {
      if (!headerLink_) {
        return unverified(
          "Связь строк с точным видом счёта не опубликована: ссылка из строк не подтверждается.",
          scope,
        );
      }
      droppedLines = breakdown.ids.filter((id) => id !== headerLink_?.id).length;
    } else {
      lineType = published;
    }
  }

  // Один id на два разных типа (header и строки) — ничего не подбираем.
  if (lineType && headerLink_) {
    const clash = breakdown.ids.some((id) => id === headerLink_?.id && lineType !== headerLink_?.entitySet);
    if (clash) {
      return unverified(
        "Одна ссылка указывает на разные виды документов: основание не подтверждается.",
        scope,
      );
    }
  }

  // Порядок: заголовок, затем строки; одинаковый id читается один раз.
  const wanted: Link[] = [];
  if (headerLink_) wanted.push(headerLink_);
  if (lineType) {
    for (const id of breakdown.ids) {
      if (wanted.some((t) => t.id === id)) continue;
      wanted.push({ id, entitySet: lineType, fields: [BREAKDOWN], typed: false });
    }
  }
  const truncated = wanted.length > MAX_LINKS;
  const links = wanted.slice(0, MAX_LINKS);
  const groups = new Map<string, Link[]>();
  for (const link of links) {
    const list = groups.get(link.entitySet) ?? [];
    list.push(link);
    groups.set(link.entitySet, list);
  }

  /** Только опубликованные реквизиты: предполагаемых имён не подставляем. */
  const selectFor = (entitySet: string): string[] | undefined => {
    const names = new Set(meta.entities.get(entitySet)?.properties.map((p) => p.name) ?? []);
    const want = [
      "Ref_Key",
      "Number",
      "Date",
      "DeletionMark",
      "Posted",
      "Организация_Key",
      "Контрагент_Key",
      "ДоговорКонтрагента_Key",
      "ВалютаДокумента_Key",
      "СуммаДокумента",
      "СуммаНДС",
      "СуммаНДСДокумента",
      "НомерВходящегоДокумента",
      "ДатаВходящегоДокумента",
      "Статус",
      "Товары",
      "Услуги",
    ];
    const select = want.filter((f) => names.has(f));
    return [
      "Ref_Key",
      "DeletionMark",
      "Организация_Key",
      "Контрагент_Key",
      "ВалютаДокумента_Key",
      "Posted",
    ].every((k) => names.has(k))
      ? select
      : undefined;
  };
  const sameScope = (row: Row): boolean =>
    validId(row["Организация_Key"]) === org &&
    validId(row["Контрагент_Key"]) === cp &&
    validId(row["ВалютаДокумента_Key"]) === currency;

  const basisDocuments: BasisDocument[] = [];
  let examined = 0;
  try {
    for (const [entitySet, list] of groups) {
      const select = selectFor(entitySet);
      if (!select) {
        examined += list.length;
        continue;
      }
      const filter = and(
        cmp("DeletionMark", "eq", "false"),
        cmp("Организация_Key", "eq", odataGuid(org)),
        or(...list.map((t) => cmp("Ref_Key", "eq", odataGuid(t.id)))),
      );
      const page =
        invoice &&
        invoice.entitySet === entitySet &&
        list.length === 1 &&
        validId(invoice.document.Ref_Key) === list[0]?.id
          ? { value: [invoice.document], "odata.nextLink": undefined, "@odata.nextLink": undefined }
          : await conn.client.getCollection<Row>(
              `${entitySet}${buildQuery({ select, filter, top: list.length + 1 })}`,
            );
      examined += list.length;
      if (page["odata.nextLink"] || page["@odata.nextLink"])
        return unverified("Не удалось прочитать однозначный набор оснований.", scope);
      const byId = new Map<string, Row[]>();
      for (const row of page.value ?? []) {
        const rid = validId(row.Ref_Key);
        if (!rid) continue;
        const bucket = byId.get(rid) ?? [];
        bucket.push(row);
        byId.set(rid, bucket);
      }
      for (const link of list) {
        const rows = byId.get(link.id) ?? [];
        if (!rows.length) continue;
        if (rows.length > 1) continue; // конфликтующие дубликаты: такой id не подтверждаем
        const row = rows[0]!;
        if (!activeDocuments([row]).length) continue;
        if (!sameScope(row)) continue;
        const allowed = allowedSet(entitySet);
        if (!allowed) continue;
        const doc = projection(
          row,
          entitySet,
          allowed.resource,
          allowed.title,
          org,
          link.fields,
          link.typed,
          select.filter((t) => ["Товары", "Услуги"].includes(t)),
        );
        if (doc) basisDocuments.push(doc);
      }
    }
  } catch {
    return {
      basisDocuments,
      basisCheck: {
        status: "incomplete",
        complete: false,
        needsChoice: basisDocuments.length > 0,
        explanation: "Чтение основания не завершено: проверьте карточку в 1С.",
        scope,
        examined,
      },
    };
  }

  if (!basisDocuments.length) {
    return {
      basisDocuments,
      basisCheck: {
        status: "unverified",
        complete: false,
        needsChoice: false,
        explanation: "Похожую карточку основанием не считаем: точная ссылка в этой базе не подтвердилась.",
        scope,
        examined,
      },
    };
  }
  const partial = truncated || droppedLines > 0 || basisDocuments.length < examined;
  const referenceOnly = basisDocuments.every((d) => d.asReference);
  return {
    basisDocuments,
    basisCheck: {
      status: partial ? "partial" : "found",
      complete: !partial,
      needsChoice: false,
      explanation: referenceOnly
        ? "Непроведённый счёт — только справка по вашей ссылке: проведение и оплата проверяются в 1С."
        : "Основание подтверждено точной ссылкой в этой организации. Проведение оплату не подтверждает.",
      scope,
      examined,
    },
  };
}

/** Путь точного чтения основания из registry без обращения к 1С. */
export function basisReadPath(entitySet: string, id: string): string | undefined {
  const allowed = allowedSet(entitySet);
  const guid = validId(id);
  if (!allowed || !guid) return;
  return readPath(allowed.resource, guid);
}
