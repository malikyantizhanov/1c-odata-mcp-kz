import {
  missingSaleSettlement,
  SALE,
  SALE_SETTLEMENT_REQUIRED,
  salePostingFields,
} from "../tools/sale-settlement-accounts.js";
import { fillDocumentUnits } from "./document-units.js";
import {
  documentFields,
  documentHistories,
  isDocumentHistorySet,
  type DocumentHistoryResult,
} from "./prepare/document-history.js";
import {
  accountingWays,
  type AccountingWay,
  completeFromHistory,
  mergedRow,
  POSTED_WITH_ACCOUNTS,
  postingGaps,
  type Completion,
  type CompletionDraft,
} from "./prepare/complete-from-history.js";
import { linkedDocuments } from "./prepare/linked-documents.js";
import { sourcePayment } from "./source-payment.js";
import { applyStatementDate, docDate } from "../odata/kz-time.js";
import { activeDocument, documentDeletion, inactiveRefs } from "../odata/active-documents.js";
import { createHash } from "node:crypto";
import type { Connection } from "../context.js";
import { InputError, ProblemError } from "../errors.js";
import { DOC_FIELDS } from "../config/mapping.js";
import { checkNewCatalogName } from "../odata/catalog-names.js";
import { ODataError } from "../odata/errors.js";
import { documentAmounts } from "../odata/document-totals.js";
import { EMPTY_GUID, guidValue, isEmptyReferenceValue, sameRef } from "../odata/guid.js";
import { fetchAll, fetchByKeys, pageOrder } from "../odata/pagination.js";
import { refsByRows, ROW_FILTER_SCAN_ROWS, rowFilterTargets } from "./row-filter.js";
import { documentsByText, searchWords } from "./text-filter.js";
import { locateRef } from "../odata/locate-ref.js";
import { ownerFilter, sameOwner } from "../odata/owner.js";
import { publicationHelp } from "../odata/publication.js";
import { assertDocumentDimensions, touchesDimensions } from "../odata/document-dimensions.js";
import { WRITE_READS, withReadScope } from "../odata/read-scope.js";
import { assertContractExists, assertReferenceValues } from "../odata/ref-values.js";
import { nameKey } from "../odata/name-match.js";
import {
  and,
  buildQuery,
  cmp,
  contains,
  odataGuid,
  odataString,
  or,
  orTree,
  packTerms,
} from "../odata/query.js";
import { attachTables, cardRows, splitSelect } from "../odata/tabular.js";
import { COUNTERPARTY_KINDS, counterpartyRefsByKind, type CounterpartyKind } from "../odata/refilters.js";
import { TABLES_FROM } from "../odata/vocab.js";
import { byLineNumber, entityTag } from "../odata/write-verification.js";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import { collectWarnings, noteCallWarning, type CallWarning } from "../tools/call-log.js";
import { assertBankDocumentAmounts, isOwnCurrencyExchange } from "../odata/bank-document-amounts.js";
import { fillPoaSupplier, POA_DOCUMENT, POA_SUPPLIER_FIELDS } from "../tools/poa-supplier.js";
import { fillPoaTerm } from "../tools/poa-term.js";
import { kzNow } from "../odata/kz-time.js";
import { ensureHeaderCurrency } from "../tools/header-currency.js";
import { fillFromSample } from "../tools/kz-flow.js";
import { assertSample, documentAhead, sampleNotes } from "../tools/write-documents.js";
import { fillSettlementActiveLines, fillSettlementRates } from "../tools/settlement-rate.js";
import { codeFilterValues } from "../tools/catalog-read.js";
import { PAYROLL_SUM_SETS, payrollPostRefusal } from "../tools/payroll-sums.js";
import { sameDocNumber } from "../tools/print.js";
import { resolveNames } from "../tools/readable.js";
import { catalogCandidates } from "../tools/catalog-lookup.js";
import { costAnalyticsPlacer } from "../tools/line-analytics.js";
import { fillTaxAccounting, taxAccounting } from "../tools/tax-accounts.js";
import { keepRowColumns } from "../tools/keep-columns.js";
import { taxSource } from "../tools/tax-source.js";
import { placeCosts, type NamedCosts } from "../tools/readable-write.js";
import { changedSlotAccount, fillCompositeTypes } from "../tools/subconto.js";
import { onecFieldOf, SERVICE_WRITE, refTypeOf, toApi, toOnec, unknownField } from "./mapping.js";
import { requestOrganization } from "./organization.js";
import { isPaymentHistorySet, paymentContexts, type PaymentHistory } from "./payment-context.js";
import { paymentFields } from "./payment-history.js";
import { bankCreationResult, needsBankReadback } from "./bank-paid.js";
import { seenAfterWrite } from "../odata/written.js";
import { restorePosting } from "../odata/restore-posting.js";
import { postedTogether, postedTogetherNote, type PostedTogether } from "../odata/linked-tax-invoices.js";
import type { WriteCheck } from "./readback.js";
import { breakdownName, ownAccountFields, specialTables } from "./payment-history-similarity.js";
import {
  anyOf,
  COUNTERPARTY_TYPES,
  continuation,
  decodeCursor,
  encodeCursor,
  firstPresent,
  orderBy,
  parseListQuery,
  queryHash,
  type ParsedQuery,
  type RawQuery,
  listOf,
} from "./query.js";
import {
  getResource,
  objectResource,
  similarObjects,
  publishedEntitySet,
  resolveCandidates,
  resolveResource,
  resourceForEntitySet,
  resourcePath,
} from "./registry/index.js";
import type { ActionSpec, FieldSpec, FilterSpec, Method, ResourceDef } from "./registry/types.js";
import { additionalCostsRule, additionalCostsTouched, rowsMakeTotal } from "./write-rules.js";
import type { AttachmentPlan } from "./attachments.js";

/**
 * Ядро REST `/v1` (план §9): list / get / create / replace / patch / markDeleted / actions поверх существующего
 * OData-клиента. REST-маршрутизатор (этап 3) и MCP-шлюз `onec.request` (DECISIONS #2) — тонкие входы над ним.
 *
 * Запись разделена на подготовку (prepare*: проверки, маппинг полей, шаги — это и есть предпросмотр) и выполнение
 * (execute). Предпросмотр → подтверждение и журнал операций (этап 4) оборачивают execute: внутри контекста
 * операции записи client.create/patch/action сами ведут журнал и идемпотентность.
 *
 * Предметные правила: документ создаётся непроведённым; DELETE — только пометка на удаление; правка проведённого —
 * 409 document_posted, если не postedPolicy=repost (одна операция из трёх шагов, DECISIONS #6); суммы зарплаты и
 * налогов API не считает (calculate — onec-calc, DECISIONS #1); корректировка долга — только предпросмотр (#11).
 */

export interface CoreContext {
  conn: Connection;
  /** Заголовок X-Organization от бэкенда (DECISIONS #7): id, БИН/ИИН или наименование. */
  organizationHeader?: string | undefined;
}

/** Виды ресурсов, которые ядро читает и пишет общим движком поверх EntitySet. */
const ENTITY_KINDS = new Set([
  "catalog",
  "document",
  "accumulation-register",
  "information-register",
  "chart-of-accounts",
]);

const HTTP: Record<Method, string> = {
  list: "GET",
  get: "GET",
  create: "POST",
  replace: "PUT",
  patch: "PATCH",
  delete: "DELETE",
};

export interface Target {
  r: ResourceDef;
  path: string;
  entitySet: string;
  em: EntityMeta | undefined;
  props: ReadonlySet<string>;
  warnings: CallWarning[];
}

/** 405 с Allow и подсказкой, куда идти (план §3). */
export function methodNotAllowed(r: ResourceDef, method: Method | "action"): ProblemError {
  const allow = [...new Set(r.methods.map((m) => HTTP[m]))];
  const readOnly = r.methods.every((m) => m === "list" || m === "get");
  return new ProblemError({
    code: "method_not_allowed",
    what:
      method === "action"
        ? `У ${resourcePath(r)} нет действий.`
        : `${HTTP[method]} не поддерживается для ${resourcePath(r)}${readOnly ? " — ресурс только для чтения" : ""}.`,
    hint:
      [
        r.readOnlyNote,
        r.useInstead
          ? `Используйте ${r.useInstead}.`
          : r.kind.endsWith("register") || r.kind === "accounting-entries"
            ? "Регистры и проводки меняются проведением документов."
            : undefined,
      ]
        .filter(Boolean)
        .join(" ") || undefined,
    allowedValues: allow,
    details: { allow, ...(r.useInstead ? { useEndpoint: r.useInstead } : {}) },
    status: 405,
  });
}

/** Ресурс по имени (каноническое или алиас). Алиас — с предупреждением; нечёткое — только на чтении (план §5). */
export function requireResource(
  name: string,
  opts: { write: boolean },
): { r: ResourceDef; warnings: CallWarning[] } {
  const direct = getResource(name);
  if (direct) return { r: direct, warnings: [] };
  const hit = resolveResource(name, { allowFuzzy: true });
  if (hit && !(opts.write && hit.match === "fuzzy"))
    return {
      r: hit.resource,
      warnings: [
        {
          code: "autocorrected",
          // Похожее имя — догадка: могли взять не тот раздел. Известный синоним — тот же самый.
          ...(hit.match === "fuzzy" ? {} : { level: "info" as const }),
          param: "resource",
          from: name,
          to: hit.resource.name,
          detail: `Ресурс «${name}» принят как ${resourcePath(hit.resource)} (${hit.match}).`,
        },
      ],
    };
  const object = objectResource(name);
  if (object) return { r: object, warnings: [] };
  const candidates = hit ? [hit.resource] : resolveCandidates(name);
  throw new ProblemError({
    code: "resource_unknown",
    what: `Ресурса «${name}» нет в API.`,
    hint: candidates.length
      ? `Похожие: ${candidates.map(resourcePath).join(", ")}.`
      : "Список — GET /v1, поиск по имени 1С или по-русски — GET /v1/resolve?name=…",
    param: "resource",
    allowedValues: candidates.map((c) => c.name),
    ...(candidates.length === 1 ? { suggestion: resourcePath(candidates[0]!) } : {}),
    details: { useEndpoint: candidates.length === 1 ? resourcePath(candidates[0]!) : "/v1/resolve" },
    status: 404,
  });
}

async function target(ctx: CoreContext, name: string, method: Method | "action"): Promise<Target> {
  const write = method !== "list" && method !== "get";
  const { r, warnings } = requireResource(name, { write });
  if (r.wave === 2)
    throw new ProblemError({
      code: "resource_planned",
      what: `${resourcePath(r)} — ресурс второй волны: в индексе есть, но ещё не реализован (DECISIONS #9).`,
      hint: "Добавляется по запросу бухгалтеров. Пока — профильные MCP-инструменты или read.catalog.list_catalog / read.document.search_documents.",
      status: 501,
    });
  if (!ENTITY_KINDS.has(r.kind))
    throw new ProblemError({
      code: "not_implemented",
      what: `${resourcePath(r)} обслуживается MCP-инструментом${r.tools?.length ? ` ${r.tools.join(", ")}` : ""}; общий движок ядра его не читает.`,
      ...(r.tools?.[0] ? { useTool: r.tools[0] } : {}),
      status: 501,
    });
  if (method !== "action" && !r.methods.includes(method)) throw methodNotAllowed(r, method);
  if (method === "action" && !r.actions.length) throw methodNotAllowed(r, "action");
  const available = await ctx.conn.available();
  const published = publishedEntitySet(r, available);
  if (!published && !getResource(r.name)) {
    const similar = [...resolveCandidates(r.name).map(resourcePath), ...similarObjects(r.name, available)];
    throw new ProblemError({
      code: "resource_unknown",
      what: `Объекта «${r.name}» нет ни в API, ни в составе OData этой базы.`,
      hint: similar.length
        ? `Похожие: ${similar.join(", ")}.`
        : "Поиск по имени 1С или по-русски — GET /v1/resolve?name=…",
      param: "resource",
      allowedValues: similar,
      details: { useEndpoint: "/v1/resolve" },
      status: 404,
    });
  }
  if (!published) {
    const missing = [{ label: r.title, candidates: r.onecNames }];
    throw new ProblemError({
      code: "not_published",
      what: publicationHelp(missing),
      hint:
        "Объект нужно добавить в «Состав OData» этой базы (это делает администратор 1С)" +
        (r.oftenUnpublished ? " — на проде этот объект часто не опубликован." : "."),
      param: "resource",
      details: { onecNames: r.onecNames, publication: "/v1/system/publication" },
      status: 424,
    });
  }
  const { entities } = await ctx.conn.getMetadata();
  const readSet = recordsEntitySet(r, published, available, entities);
  const em = entities.get(readSet);
  return {
    r,
    path: resourcePath(r),
    entitySet: readSet,
    em,
    props: new Set((em?.properties ?? []).map((p) => p.name)),
    warnings,
  };
}

/**
 * Ресурс → опубликованный объект 1С для чтения (GET) или записи: 404 resource_unknown, 501 resource_planned /
 * not_implemented, 405 method_not_allowed, 424 not_published — как у list/get.
 */
export const resolveTarget = (ctx: CoreContext, name: string, method: Method | "action"): Promise<Target> =>
  target(ctx, name, method);

/**
 * Откуда читать записи регистра (PLAN2 PR 8). У регистра, подчинённого регистратору, объект 1С — наборы записей
 * (Recorder + коллекция RecordSet), а сами записи публикуются набором `<Регистр>_RecordType` (Period, Recorder,
 * LineNumber, RecordType, измерения, ресурсы) — список читает его. Независимый регистр сведений — сам объект.
 */
export function recordsEntitySet(
  r: ResourceDef,
  entitySet: string,
  available: ReadonlySet<string>,
  entities: ReadonlyMap<string, EntityMeta>,
): string {
  const records = `${entitySet}_RecordType`;
  if (!r.kind.endsWith("register") || !available.has(records)) return entitySet;
  const props = entities.get(entitySet)?.properties ?? [];
  return !props.length || props.some((p) => p.name === "RecordSet") ? records : entitySet;
}

const collectionProps = (em: EntityMeta | undefined): string[] =>
  (em?.properties ?? []).filter((p) => (p.type ?? "").startsWith("Collection(")).map((p) => p.name);

/** Перечисления 1С: серверный eq по ним ненадёжен — отбор на коннекторе (как в search_documents). */
const CLIENT_SIDE = new Set([
  "ВидОперации",
  "Направление",
  "Статус",
  "ВидДоговора",
  "ВидСклада",
  "ЮрФизЛицо",
  "Type",
]);

const NUMERIC = /^Edm\.(Decimal|Double|Int\d*|Single|Byte)$/;

function literal(field: string, value: string, em: EntityMeta | undefined): string {
  const type = em?.properties.find((p) => p.name === field)?.type ?? "";
  const guid = guidValue(value);
  if (field.endsWith("_Key") || type === "Edm.Guid") {
    if (!guid)
      throw new ProblemError({
        code: "invalid_value",
        what: `${field}: ожидается GUID, получено «${value}».`,
        param: field,
        status: 422,
      });
    return odataGuid(guid);
  }
  if (type === "Edm.Boolean" || /^(true|false)$/.test(value)) return value === "true" ? "true" : "false";
  if (NUMERIC.test(type)) return String(Number(value));
  if (type === "Edm.DateTime") return `datetime'${value.slice(0, 10)}T00:00:00'`;
  return odataString(value);
}

interface Built {
  filter: string;
  /** Отбор по ссылкам (ids, строки табличных частей): документы читаются по ним, остальные условия — в filter. */
  refs?: Set<string>;
  client: Array<(row: ODataEntity) => boolean>;
  select: Set<string>;
  applied: Record<string, unknown>;
}

/** Фильтры запроса → $filter 1С и проверки на коннекторе. */
async function buildFilter(ctx: CoreContext, t: Target, q: ParsedQuery): Promise<Built> {
  const { r, props, em, entitySet } = t;
  const { conn } = ctx;
  const parts: Array<string | undefined> = [];
  const client: Built["client"] = [];
  const select = new Set<string>();
  const applied: Record<string, unknown> = {};
  let refs: Set<string> | undefined;
  const only = (found: Set<string>) => {
    refs = refs ? new Set([...refs].filter((ref) => found.has(ref))) : found;
  };
  const has = (f: string) => props.size === 0 || props.has(f);
  const dateField = r.kind === "document" ? "Date" : "Period";
  const f = q.filters;

  if (f.from && has(dateField)) parts.push(cmp(dateField, "ge", `datetime'${f.from}T00:00:00'`));
  if (f.to && has(dateField)) parts.push(cmp(dateField, "le", `datetime'${f.to}T23:59:59'`));
  for (const k of ["from", "to"]) if (f[k]) applied[k] = f[k];

  // Номер: сервер — кандидаты по подстроке, точное совпадение с префиксами и нулями — на коннекторе.
  const numbers = [
    ...(f.number ? anyOf(f.number) : []),
    ...(f.numbers ? f.numbers.split(",").map((s) => s.trim()) : []),
  ];
  if (numbers.length) {
    parts.push(or(...numbers.map((n) => contains(DOC_FIELDS.number, n.replace(/^0+(?=\d+$)/, "")))));
    select.add(DOC_FIELDS.number);
    client.push((row) => numbers.some((n) => sameDocNumber(String(row[DOC_FIELDS.number] ?? ""), n)));
    applied[f.number ? "number" : "numbers"] = f.number ?? numbers;
  }

  // Организация (DECISIONS #7): параметр → X-Organization → единственная; для чтения без неё — все организации.
  const orgField = firstPresent(["Организация_Key"], props);
  if (orgField && (f.organization || ctx.organizationHeader) && r.name !== "organizations") {
    const org = await requestOrganization(conn, {
      explicit: f.organization,
      header: ctx.organizationHeader,
      required: false,
    });
    if (org.organization) {
      parts.push(cmp(orgField, "eq", odataGuid(org.organization.ref)));
      applied.organization = { id: org.organization.ref, name: org.organization.name, source: org.source };
    }
  }

  if (f.counterparty) {
    const field = firstPresent(["Контрагент_Key", "Контрагент"], props)!;
    const named = anyOf(f.counterparty);
    const found = await Promise.all(named.map((one) => resolveCounterpartyRef(ctx, one)));
    const cards = [...new Set(found.flatMap((p) => (p.absent ? [] : (p.twins?.map((c) => c.id) ?? [p.id]))))];
    if (!cards.length) parts.push(cmp(props.has("Ref_Key") ? "Ref_Key" : field, "eq", odataGuid(NO_CARD)));
    else if (field.endsWith("_Key")) parts.push(orTree(cards.map((id) => cmp(field, "eq", odataGuid(id)))));
    else {
      select.add(field);
      client.push((row) => cards.some((id) => sameRef(row[field], id)));
    }
    const told = found.map((p, i) => ({
      ...(p.absent ? { bin: named[i], found: false } : { id: p.id }),
      ...(p.name ? { name: p.name } : {}),
      ...(p.matchedBy ? { matchedBy: p.matchedBy } : {}),
      ...(p.twins ? { all: p.twins } : {}),
    }));
    applied.counterparty = told.length > 1 ? { any: told } : told[0];
  }
  if (f.counterpartyType) {
    const kind = COUNTERPARTY_TYPES[f.counterpartyType] as CounterpartyKind | undefined;
    if (!kind || !COUNTERPARTY_KINDS.includes(kind))
      throw new ProblemError({
        code: "invalid_value",
        what: `counterpartyType «${f.counterpartyType}» неизвестен.`,
        param: "counterpartyType",
        allowedValues: Object.keys(COUNTERPARTY_TYPES),
        status: 422,
      });
    const refs = await counterpartyRefsByKind(conn, kind);
    const field =
      r.name === "counterparties" ? "Ref_Key" : firstPresent(["Контрагент_Key", "Контрагент"], props);
    if (!field)
      throw new ProblemError({
        code: "unknown_filter",
        what: `Фильтр counterpartyType неприменим к ${t.path}: нет поля контрагента.`,
        param: "counterpartyType",
        status: 422,
      });
    select.add(field);
    client.push((row) => refs.has(String(guidValue(row[field]) ?? "")));
    applied.counterpartyType = f.counterpartyType;
  }

  if (r.kind === "document" || has("Posted")) {
    const posted = f.posted ?? (r.kind === "document" ? "any" : undefined);
    if (posted === "true" || posted === "false") parts.push(cmp("Posted", "eq", posted));
    if (posted) applied.posted = posted;
  }
  if (has("DeletionMark") && r.kind !== "information-register" && r.kind !== "accumulation-register") {
    const deleted = f.deleted ?? "exclude";
    if (deleted === "exclude") parts.push(cmp("DeletionMark", "eq", "false"));
    if (deleted === "only") parts.push(cmp("DeletionMark", "eq", "true"));
    applied.deleted = deleted;
    if (r.kind === "document" && props.has("DeletionMark") && deleted !== "include")
      select.add("DeletionMark");
  }
  if (r.kind === "catalog" && props.has("IsFolder")) {
    const folders = f.folders ?? "exclude";
    if (folders === "exclude") parts.push(cmp("IsFolder", "eq", "false"));
    if (folders === "only") parts.push(cmp("IsFolder", "eq", "true"));
    applied.folders = folders;
  }

  if (f.q) {
    const name = firstPresent(["Description"], props);
    const code = firstPresent(["Code"], props);
    const digits = /^\d+$/.test(f.q);
    // 12 цифр — БИН/ИИН: в названии и коде его нет, и 111 поисков людей по ИИН ответили «не найдено» (24.12.2026).
    const taxId = /^\d{12}$/.test(f.q)
      ? firstPresent(["ИдентификационныйКодЛичности", "ИдентификационныйНомер"], props)
      : undefined;
    parts.push(
      or(
        name ? contains(name, f.q) : undefined,
        taxId ? cmp(taxId, "eq", odataString(f.q)) : undefined,
        digits && code
          ? r.kind === "chart-of-accounts"
            ? `startswith(${code}, ${odataString(f.q)})`
            : or(...codeFilterValues(f.q).map((c) => cmp(code, "eq", odataString(c))))
          : undefined,
      ),
    );
    applied.q = f.q;
  }
  // «q=Скамья» у документов — это слово, а не часть номера: номер без единой цифры не бывает.
  const text = f.text ?? (f.numberContains && !/\d/.test(f.numberContains) ? f.numberContains : undefined);
  if (text) {
    const found = await documentsByText(conn, t, searchWords(text));
    if (found.size <= ROW_FILTER_KEYS) only(found);
    else client.push((row) => found.has(guidValue(row["Ref_Key"]) ?? ""));
    applied.text = text;
  }
  if (f.code && r.kind === "catalog") {
    const code = firstPresent(["Code"], props);
    if (!code)
      throw new ProblemError({
        code: "unknown_filter",
        what: `У ${t.path} нет кода — фильтр code неприменим.`,
        param: "code",
        status: 422,
      });
    parts.push(or(...codeFilterValues(f.code).map((c) => cmp(code, "eq", odataString(c)))));
    applied.code = f.code;
  }
  if (f.owner) {
    const owners = listOf(f.owner);
    const sel = await ownerFilter(conn, entitySet, owners[0]!);
    if (!sel)
      throw new ProblemError({
        code: "unknown_filter",
        what: `У ${t.path} нет владельца — фильтр owner неприменим.`,
        param: "owner",
        status: 422,
      });
    const field = sel.clientField;
    if (field) {
      select.add(field);
      client.push((row) => owners.some((id) => sameOwner(row[field], id)));
    } else {
      // Владельцы одного списка — карточки одного справочника: вид у остальных тот же, что у первого.
      const rest = await Promise.all(
        owners.slice(1).map((id) => ownerFilter(conn, entitySet, id, sel.ownerType)),
      );
      parts.push(orTree([sel, ...rest].flatMap((s) => s?.filter ?? [])));
    }
    applied.owner = {
      ...(owners.length > 1 ? { ids: owners } : { id: f.owner }),
      ...(sel.ownerType ? { onecType: sel.ownerType } : {}),
    };
  }
  if (f.recorder) {
    select.add("Recorder");
    client.push((row) => sameRef(row["Recorder"], f.recorder!));
    applied.recorder = { id: f.recorder };
  }
  if (f.status && r.name === "employees") {
    const today = new Date().toISOString().slice(0, 10);
    const dismissed = (row: ODataEntity) => {
      const d = String(row["ДатаУвольнения"] ?? "").slice(0, 10);
      return !!d && !d.startsWith("0001") && d <= today;
    };
    select.add("ДатаУвольнения");
    if (f.status === "active") client.push((row) => !dismissed(row));
    if (f.status === "dismissed") client.push(dismissed);
    applied.status = f.status;
  } else if (r.name === "employees" && f.q && props.has("ДатаУвольнения")) {
    // Человека назвали по имени: уволенный тоже ответ, дата увольнения — в строке. Пустой список читали как «нет в 1С».
    select.add("ДатаУвольнения");
    applied.status = "all";
  } else if (r.name === "employees" && props.has("ДатаУвольнения")) {
    select.add("ДатаУвольнения");
    const today = new Date().toISOString().slice(0, 10);
    client.push((row) => {
      const d = String(row["ДатаУвольнения"] ?? "").slice(0, 10);
      return !d || d.startsWith("0001") || d > today;
    });
    applied.status = "active";
  }

  // Прочие фильтры ресурса — по реквизиту 1С из реестра.
  // status у сотрудников — special (active|dismissed|all); у ЭСФ/СНТ/ЭАВР — реквизит «Статус» (не в SPECIAL).
  const SPECIAL = new Set<string>([
    "from",
    "to",
    "number",
    "numbers",
    "text",
    ...(text ? (["numberContains"] as const) : []),
    "organization",
    "counterparty",
    "counterpartyType",
    "posted",
    "deleted",
    "folders",
    "q",
    "code",
    "owner",
    "recorder",
    ...(r.name === "employees" ? (["status"] as const) : []),
  ]);
  for (const [name, given] of Object.entries(f)) {
    if (SPECIAL.has(name)) continue;
    const spec = r.filters.find((s) => s.name === name);
    const named =
      spec?.type === "ref" && spec.ref && !guidValue(given)
        ? await resolveNamedRef(ctx, spec, given)
        : undefined;
    const value = named?.id ?? given;
    // Колонка табличной части (PLAN2 PR 6): в шапке её нет — документы по строкам части.
    if (spec?.rows && !(props.size && firstPresent(spec.onec, props))) {
      const found = await documentsByRows(
        ctx,
        t,
        spec,
        spec.ref === "employees" ? await employeeKeys(ctx, value) : () => [value],
      );
      if (found.size <= ROW_FILTER_KEYS) only(found);
      else client.push((row) => found.has(guidValue(row["Ref_Key"]) ?? ""));
      applied[name] = value;
      continue;
    }
    const field = spec && firstPresent(spec.onec, props);
    // Фильтр объявлен в реестре, но реквизита у объекта нет — 422, а не тихий пропуск (как у status без «Статус»).
    if (spec?.onec?.length && !spec.rows && !field) {
      throw new ProblemError({
        code: "unknown_filter",
        what: `Фильтр «${name}» неприменим к ${t.path}: в объекте 1С нет поля ${spec.onec.join(" / ")}.`,
        hint: `Допустимые параметры: ${r.filters.map((s) => s.name).join(", ")}.`,
        param: name,
        allowedValues: r.filters.map((s) => s.name),
        status: 422,
      });
    }
    if (!spec || !field) continue;
    applied[name] = value;
    switch (spec.op) {
      case "contains":
        parts.push(contains(field, value));
        break;
      case "ge":
      case "le":
        parts.push(
          cmp(field, spec.op, spec.type === "date" ? `datetime'${value}T00:00:00'` : String(Number(value))),
        );
        break;
      case "startswith":
        parts.push(`startswith(${field}, ${odataString(value)})`);
        break;
      default:
        if (CLIENT_SIDE.has(field)) {
          select.add(field);
          // Перечисления 1С: сравнение без регистра/ё (как при разборе enum в query).
          const want = nameKey(value);
          client.push((row) => nameKey(String(row[field] ?? "")) === want);
        } else if (spec.type === "month") parts.push(cmp(field, "eq", `datetime'${value}-01T00:00:00'`));
        else if (spec.type === "date")
          parts.push(
            and(
              cmp(field, "ge", `datetime'${value}T00:00:00'`),
              cmp(field, "le", `datetime'${value}T23:59:59'`),
            ),
          );
        else {
          const values = spec.many ? listOf(value) : spec.anyOf ? anyOf(value) : [value];
          if (values.length > 1) applied[name] = values;
          parts.push(
            or(
              ...values.map((v) =>
                cmp(field, "eq", spec.type === "number" ? String(Number(v)) : literal(field, v, em)),
              ),
            ),
          );
        }
    }
  }
  for (const [field, value] of Object.entries(q.attributeFilters)) {
    parts.push(cmp(field, "eq", literal(field, value, em)));
    applied[field] = value;
  }
  if (q.ids.length) {
    only(new Set(q.ids));
    applied.ids = q.ids;
  }
  return { filter: and(...parts), client, select, applied, ...(refs ? { refs } : {}) };
}

/** Сколько документов отбора по строкам читается по ссылкам; больше — страницами с проверкой на коннекторе. */
const ROW_FILTER_KEYS = 1_000;

/** Ref_Key документов, в строках частей которых есть значение фильтра (наборы строк `<Объект>_<Часть>`). */
async function documentsByRows(
  ctx: CoreContext,
  t: Target,
  spec: FilterSpec,
  /** Значения для колонки: сотрудник в одних строках — карточкой сотрудника, в других — физлицом. */
  values: (column: string) => readonly string[],
): Promise<Set<string>> {
  const { entities } = await ctx.conn.getMetadata();
  const targets = rowFilterTargets(entities, t.entitySet, t.em, spec);
  if (!targets.length)
    throw new ProblemError({
      code: "unknown_filter",
      what:
        `Фильтр «${spec.name}» неприменим к ${t.path}: в объекте 1С нет ${(spec.onec ?? []).join(" / ")} ни в шапке, ` +
        `ни в табличной части ${(spec.rows ?? []).join(" / ")}.`,
      hint: `Фильтры и табличные части — GET /v1/schema/${t.r.name}.`,
      param: spec.name,
      details: { useEndpoint: `/v1/schema/${t.r.name}` },
      status: 422,
    });
  const { refs, tooMany } = await refsByRows(
    ctx.conn.client,
    targets.filter((x) => values(x.column).length),
    (x) =>
      or(
        ...values(x.column).map((v) =>
          // Составная ссылка строк расчёта («ФизЛицо») сравнивается только вместе с видом справочника.
          x.column === "ФизЛицо"
            ? cmp(x.column, "eq", `cast(${odataGuid(v)}, 'Catalog_ФизическиеЛица')`)
            : cmp(x.column, "eq", literal(x.column, v, entities.get(x.rowSet))),
        ),
      )!,
  );
  if (tooMany)
    throw new ProblemError({
      code: "invalid_value",
      what:
        `Фильтр «${spec.name}»: значение есть больше чем в ${ROW_FILTER_SCAN_ROWS} строках «${tooMany}» — ` +
        "отбор не выполнен, чтобы не отдать неполный список.",
      hint:
        "Отберите документы другими фильтрами (from, to, warehouse…) и смотрите строки — GET …/{id}/lines/" +
        tooMany,
      param: spec.name,
      status: 422,
    });
  return refs;
}

/** Сотрудник отбора: все его карточки и физлицо. На входе — id карточки сотрудника или самого физлица. */
async function employeeKeys(ctx: CoreContext, id: string): Promise<(column: string) => readonly string[]> {
  const set = publishedEntitySet(getResource("employees")!, await ctx.conn.available());
  if (!set) return () => [id];
  const read = async (field: string, ref: string) =>
    (
      await ctx.conn.client.getCollection<ODataEntity>(
        set +
          buildQuery({
            select: ["Ref_Key", "Физлицо_Key"],
            filter: cmp(field, "eq", odataGuid(ref)),
            top: 100,
          }),
      )
    ).value ?? [];
  const person = guidValue((await read("Ref_Key", id))[0]?.["Физлицо_Key"]) ?? id;
  const cards = (await read("Физлицо_Key", person)).map((row) => guidValue(row.Ref_Key) ?? "");
  const employees = [...new Set([id, ...cards])].filter((ref) => ref && ref !== person);
  return (column) => (column.startsWith("Сотрудник") ? employees : [person]);
}

/** Сколько документов тех же месяцев назвать; больше — сказать об остатке. */
const SAME_MONTHS = 20;

/**
 * Зарплатный документ датируют и позже месяца, за который он сделан: ведомость за август бывает от декабря. Список за
 * период по дате такие документы не показывает — называем их отдельно, чтобы «ведомости нет» не было ложным выводом.
 */
async function sameMonths(ctx: CoreContext, t: Target, q: ParsedQuery): Promise<SameMonths | undefined> {
  const spec = t.r.fields.find((f) => f.name === "accrualMonth");
  const month = spec && firstPresent(spec.onec, t.props);
  const { from, to, ...filters } = q.filters;
  if (!month || (!from && !to) || filters.accrualMonth || q.offset || q.ids.length) return undefined;
  const built = await buildFilter(ctx, t, { ...q, filters });
  const select = listSelect(t, q, built.select, []);
  const { value = [] } = await ctx.conn.client.getCollection<ODataEntity>(
    t.entitySet +
      buildQuery({
        filter: and(
          built.filter,
          from ? cmp(month, "ge", `datetime'${from.slice(0, 7)}-01T00:00:00'`) : undefined,
          to ? cmp(month, "le", `datetime'${to}T23:59:59'`) : undefined,
          or(
            from ? cmp("Date", "lt", `datetime'${from}T00:00:00'`) : undefined,
            to ? cmp("Date", "gt", `datetime'${to}T23:59:59'`) : undefined,
          ),
        ),
        ...(select ? { select } : {}),
        orderby: "Date desc",
        top: ctx.conn.behavior.pageSize,
      }),
  );
  const rows = value.filter(
    (row) =>
      visibleDocument(t, built, row) &&
      built.client.every((fn) => fn(row)) &&
      (!built.refs || built.refs.has(guidValue(row.Ref_Key) ?? "")),
  );
  if (!rows.length) return undefined;
  return {
    note: "Документы за эти же месяцы зарплаты, но с датой вне отбора from/to.",
    count: rows.length,
    data: rows.slice(0, SAME_MONTHS).map((row) => toApi(t.r, row, t.props)),
  };
}

/** Строки выборки по условию $orderby: «Поле desc,Поле». Пачки по ссылкам приходят каждая в своём порядке. */
function sorted(rows: ODataEntity[], orderby: string): ODataEntity[] {
  const terms = orderby.split(",").map((term) => {
    const [field, dir] = term.trim().split(" ");
    return { field: field!, sign: dir === "desc" ? -1 : 1 };
  });
  return [...rows].sort((a, b) => {
    for (const { field, sign } of terms) {
      if (!field) continue;
      const x = a[field] ?? "";
      const y = b[field] ?? "";
      const by = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      if (by) return by * sign;
    }
    return 0;
  });
}

interface ResolvedCounterparty {
  id: string;
  /** Один БИН у нескольких карточек (дубли справочника): документы есть у каждой — отбор по всем. */
  twins?: Array<{ id: string; name?: string }>;
  name?: string;
  matchedBy?: "bin" | "name";
  /** Карточки с таким БИН/ИИН в базе нет — значит, нет и её документов. */
  absent?: boolean;
}

/** Ссылка, которой нет ни у одного объекта: отбор по ней пуст в любой базе. */
const NO_CARD = "ffffffff-ffff-4fff-8fff-ffffffffffff";

/** Контрагент из фильтра: GUID как есть; 12 цифр — по БИН/ИИН; иначе — по названию (ровно одно вхождение). */
async function resolveCounterpartyRef(ctx: CoreContext, raw: string): Promise<ResolvedCounterparty> {
  const guid = guidValue(raw);
  if (guid && !/^\d{12}$/.test(raw)) return { id: guid };
  if (/^\d{12}$/.test(raw)) {
    const rows = await counterpartyLookup(ctx, {
      filter: cmp("ИдентификационныйКодЛичности", "eq", odataString(raw)),
      top: 20,
    });
    const cards = rows.map((row) => ({
      id: String(guidValue(row.Ref_Key) ?? row.Ref_Key),
      name: String(row.Description ?? "") || undefined,
    }));
    if (cards.length) {
      if (cards.length > 1)
        noteCallWarning({
          code: "several_counterparties",
          param: "counterparty",
          detail:
            `БИН/ИИН ${raw} у ${cards.length} карточек контрагента: ` +
            cards.map((c) => `«${c.name ?? c.id}» (${c.id})`).join("; ") +
            ". Отобраны документы всех.",
        });
      return { ...cards[0]!, matchedBy: "bin", ...(cards.length > 1 ? { twins: cards } : {}) };
    }
    // Номер точный: нет карточки — нет и документов. Отказ здесь обрывал проверку всего списка людей на одном новом.
    noteCallWarning({
      code: "counterparty_not_found",
      param: "counterparty",
      detail:
        `Контрагента с БИН/ИИН ${raw} в этой базе нет, поэтому список пуст. ` +
        "Если он должен быть, проверьте номер: GET /v1/catalogs/counterparties?q=…",
    });
    return { id: NO_CARD, absent: true };
  }
  const q = raw.trim();
  const rows = await counterpartyLookup(ctx, {
    filter: or(contains("Description", q), contains("НаименованиеПолное", q)),
    top: 20,
  });
  // Точное совпадение названия (без ОПФ/регистра) важнее подстроки — иначе «ТОО» даёт десятки вариантов.
  const exact = rows.filter((r) => {
    const name = String(r.Description ?? "");
    const full = String(r.НаименованиеПолное ?? "");
    return nameKey(name) === nameKey(q) || nameKey(full) === nameKey(q);
  });
  const hits = exact.length ? exact : rows;
  if (hits.length === 1) {
    const id = String(guidValue(hits[0]!.Ref_Key) ?? hits[0]!.Ref_Key);
    return { id, name: String(hits[0]!.Description ?? "") || undefined, matchedBy: "name" };
  }
  // Похожие по написанию — сразу в отказе: иначе следующий шаг агента — искать их отдельным чтением.
  const set = hits.length
    ? undefined
    : publishedEntitySet(getResource("counterparties")!, await ctx.conn.available());
  const near = set
    ? await catalogCandidates(ctx.conn, set, q, { limit: 5 })
        .then((found) => found.candidates)
        .catch(() => [])
    : [];
  throw new ProblemError({
    code: hits.length ? "ambiguous_reference" : "ref_not_found",
    what: hits.length
      ? `По названию «${q}» найдено несколько контрагентов (${hits.length}).`
      : `Контрагента «${q}» нет (ни по id, ни по БИН/ИИН, ни по названию).` +
        (near.length ? ` Похожие: ${near.map((h) => `${h.name} (${h.ref})`).join("; ")}.` : ""),
    hint: hits.length
      ? "Уточните название или передайте id / БИН из списка candidates."
      : "Проверьте написание или найдите контрагента: GET /v1/catalogs/counterparties?q=…",
    param: "counterparty",
    allowedValues: hits.length ? hits.slice(0, 20).map((r) => String(r.Description ?? r.Ref_Key)) : undefined,
    details: {
      candidates: hits.length
        ? hits.slice(0, 20).map((r) => ({
            id: r.Ref_Key,
            name: r.Description,
            ...(r.ИдентификационныйКодЛичности ? { bin: r.ИдентификационныйКодЛичности } : {}),
          }))
        : near.map((h) => ({ id: h.ref, name: h.name, score: h.score })),
    },
    status: 422,
  });
}

/** Ссылка отбора кодом или названием: «USD», «840», «Основной склад» — ровно одна карточка справочника. */
async function resolveNamedRef(
  ctx: CoreContext,
  spec: FilterSpec,
  value: string,
): Promise<{ id: string; name: string }> {
  const r = getResource(spec.ref!)!;
  const { entities } = await ctx.conn.getMetadata();
  const set = publishedEntitySet(r, await ctx.conn.available());
  const props = new Set((set ? entities.get(set)?.properties : undefined)?.map((p) => p.name) ?? []);
  const has = (name: string) => !props.size || props.has(name);
  const rows = set
    ? ((
        await ctx.conn.client.getCollection<ODataEntity>(
          set +
            buildQuery({
              select: ["Ref_Key", "Description", "Code"].filter(has),
              filter: and(
                or(
                  contains("Description", value),
                  has("Code") ? cmp("Code", "eq", odataString(value)) : undefined,
                ),
                has("DeletionMark") ? cmp("DeletionMark", "eq", "false") : undefined,
              ),
              top: 20,
            }),
        )
      ).value ?? [])
    : [];
  const same = rows.filter(
    (row) => nameKey(String(row.Description ?? "")) === nameKey(value) || row.Code === value,
  );
  const hits = same.length ? same : rows;
  const card = (row: ODataEntity) => ({
    id: String(guidValue(row.Ref_Key) ?? row.Ref_Key),
    name: String(row.Description ?? ""),
  });
  if (hits.length === 1) return card(hits[0]!);
  throw new ProblemError({
    code: hits.length ? "ambiguous_reference" : "ref_not_found",
    what: hits.length
      ? `${spec.name} «${value}»: подходит несколько карточек (${hits.length}).`
      : `${spec.name} «${value}»: карточки с таким кодом или названием нет.`,
    hint: hits.length ? "Передайте id из candidates." : `Список — GET ${resourcePath(r)}?q=…`,
    param: spec.name,
    details: { candidates: hits.map(card) },
    status: 422,
  });
}

async function counterpartyLookup(
  ctx: CoreContext,
  opts: { filter?: string; top: number },
): Promise<ODataEntity[]> {
  const set = publishedEntitySet(getResource("counterparties")!, await ctx.conn.available());
  if (!set) return [];
  return (
    (
      await ctx.conn.client.getCollection(
        set +
          buildQuery({
            select: ["Ref_Key", "Description", "НаименованиеПолное", "ИдентификационныйКодЛичности"],
            ...(opts.filter ? { filter: opts.filter } : {}),
            top: opts.top,
          }),
      )
    ).value ?? []
  );
}

export interface ListTotals {
  /** Документов во всём отборе (не на странице). */
  count?: number;
  /** Сколько из них проведено и сколько черновиков — по всему отбору, а не по странице. */
  posted?: number;
  drafts?: number;
  /** Суммы по валютам документа по всему отбору. */
  byCurrency?: Array<{ currency: { id: string; name?: string } | null; amount: number; count: number }>;
  /** false — отбор больше потолка сканирования: итогов нет (выдуманных сумм не бывает). */
  complete: boolean;
}

/** Документы тех же месяцев зарплаты с датой вне отбора from/to. */
export interface SameMonths {
  note: string;
  count: number;
  data: Array<Record<string, unknown>>;
}

export interface ListResult {
  resource: string;
  path: string;
  entitySet: string;
  /** Итоги по всему отбору — у документов (план §4: «итоги первыми»). */
  totals?: ListTotals;
  sameMonths?: SameMonths;
  page: { limit: number; hasMore: boolean; complete: boolean; nextCursor?: string };
  appliedFilters: Record<string, unknown>;
  sort: string;
  asOf: string;
  warnings: CallWarning[];
  data: Array<Record<string, unknown>>;
}

/**
 * Проекция `fields` в списке и карточке: единые имена реестра (`number`, `amount`, …) и их однозначные
 * синонимы (алиасы реестра и имена 1С без учёта регистра и «ё») — по реальным метаданным объекта. Только для
 * уже поддерживаемых полей: неизвестное, отсутствующее у этого объекта или спорное (два поля на одно имя) —
 * unknown_field, а не тихий пропуск. Вызов 1С — только опубликованными именами из $metadata.
 */
export type HeaderResolution =
  { kind: "ok"; onec: string } | { kind: "unknown" } | { kind: "ambiguous"; specs: string[] };

export function resolveHeaderField(t: Pick<Target, "r" | "props" | "em">, raw: string): HeaderResolution {
  const collections = new Set(collectionProps(t.em));
  const key = nameKey(raw);
  // Таблица вместо шапки — не поле шапки, даже если имя опубликовано (табличные части — через expand/lines).
  if (collections.has(raw) || [...collections].some((c) => nameKey(c) === key)) return { kind: "unknown" };
  // Точное опубликованное имя 1С (включая нестандартные реквизиты шапки) — как есть.
  if (t.props.has(raw)) return { kind: "ok", onec: raw };
  const matches = t.r.fields.filter(
    (spec: FieldSpec) =>
      nameKey(spec.name) === key ||
      spec.aliases.some((a) => nameKey(a) === key) ||
      spec.onec.some((o) => nameKey(o) === key),
  );
  if (matches.length > 1) return { kind: "ambiguous", specs: matches.map((m) => m.name) };
  if (matches.length === 1) {
    const onec = onecFieldOf(matches[0]!, t.props);
    if (!onec || collections.has(onec)) return { kind: "unknown" };
    return { kind: "ok", onec };
  }
  // Совместимость: fields=purpose|paymentCode у платёжных документов — реквизит шапки из фильтра.
  if (key === "purpose" || key === "paymentcode") {
    const filter = t.r.filters.find((spec) => nameKey(spec.name) === key);
    const onec = firstPresent(filter?.onec, t.props);
    if (onec && !collections.has(onec) && (t.props.has(onec) || !t.props.size)) return { kind: "ok", onec };
    return { kind: "unknown" };
  }
  return { kind: "unknown" };
}

/** Канонические имена полей, реально есть у этого объекта (для подсказки 422 по этому документу). */
function availableCanonicalFields(t: Pick<Target, "r" | "props">): string[] {
  return t.r.fields.filter((spec) => onecFieldOf(spec, t.props)).map((spec) => spec.name);
}

/**
 * Лишнее имя в fields: остальные поля отдаём, а про это говорим прямо — в warnings, с настоящими именами. Когда ни
 * одного из запрошенных полей нет, отвечать нечем — 422.
 */
function unknownHeaderFields(t: Target, bad: string[], asked: number): void {
  if (!bad.length) return;
  const collections = new Set(collectionProps(t.em));
  const available = availableCanonicalFields(t);
  const tables = bad.filter((name) => [...collections].some((c) => nameKey(c) === nameKey(name)));
  const what = `fields: у ${t.entitySet} нет полей шапки ${bad.join(", ")}.`;
  const hint =
    (tables.length ? `Табличная часть — expand=${tables.join(",")} в списке или у /{id}. ` : "") +
    `Поля — GET /v1/schema/${t.r.name}; табличные части — expand=…` +
    (available.length ? ` Доступно: ${available.join(", ")}.` : "");
  if (bad.length === asked)
    throw new ProblemError({
      code: "unknown_field",
      what,
      hint,
      param: "fields",
      allowedValues: [...t.props].filter((p) => !collections.has(p) && !p.endsWith("_Type")),
      status: 422,
    });
  noteCallWarning({
    code: "unknown_field",
    param: "fields",
    detail: `${what} Остальные поля отданы. ${hint}`,
  });
}

/** Компактный набор полей списка: общие поля ресурса (не табличные части) — никогда не документ целиком. */
function listSelect(
  t: Target,
  q: ParsedQuery,
  extra: Set<string>,
  tables: readonly string[],
): string[] | undefined {
  if (!t.props.size || t.r.kind.endsWith("register")) return undefined;
  const collections = new Set(collectionProps(t.em));
  const base = t.r.fields.flatMap((spec) => {
    const f = onecFieldOf(spec, t.props);
    return f ? [f, ...(f.endsWith("_Key") || !t.props.has(`${f}_Type`) ? [] : [`${f}_Type`])] : [];
  });
  // Принимаем те же имена, что отдаёт GET. Несуществующее поле не пропадает молча: оно названо в warnings.
  const resolved = q.fields.map((name) => ({ name, hit: resolveHeaderField(t, name) }));
  const bad = resolved.filter((x) => x.hit.kind !== "ok").map((x) => x.name);
  unknownHeaderFields(t, bad, q.fields.length);
  const projected = resolved.flatMap((x) => (x.hit.kind === "ok" ? [x.hit.onec] : []));
  // Typed references are part of a document's identity across turns. Keep both
  // halves together. A publication may expose only one half of a composite.
  const links: string[] = [];
  const typedLink = (field: string) => {
    if (t.props.has(field) && t.props.has(field + "_Type")) links.push(field, field + "_Type");
  };
  if (t.r.name === "e-invoices") {
    typedLink("СчетФактура");
    links.push("Направление", "Статус", "РегистрационныйНомер");
  } else if (t.r.name === "vat-invoices-received" || t.r.name === "vat-invoices-issued") {
    typedLink("ДокументОснование");
  }
  // Один номер встречается в разных годах. Для выбора образца нужны операция, назначение
  // и оба счёта (у перевода между своими счетами второй хранится в «СчетКонтрагента»).
  // В массовых списках и при явном fields сохраняем прежний состав и объём выдачи.
  if (
    !q.fields.length &&
    (q.filters.number || q.filters.numbers || q.filters.incomingNumber) &&
    isPaymentHistorySet(t.entitySet)
  ) {
    links.push(
      "ВидОперации",
      "НазначениеПлатежа",
      ...ownAccountFields,
      "СчетКонтрагента_Key",
      "БанковскийСчетКонтрагента_Key",
    );
  }
  const scalarLinks = links.filter((field) => !collections.has(field));
  return [...new Set(["Ref_Key", ...base, ...projected, ...extra, ...scalarLinks, ...tables])].filter((f) =>
    t.props.has(f),
  );
}

/** Чтение шапок вместе со строками: одна попытка — дольше строки быстрее взять отдельными наборами. */
const ROWS_TOGETHER = { attempts: 1, timeoutMs: 8_000 } as const;
/** Документов со строками за одно чтение: примерно столько и помещается в ответ (замер 25.12.2026 на пяти базах). */
const ROWS_CHUNK = 100;

/** Табличные части из expand: tables (all, *) — все, иначе названные; незнакомое имя — 422 со списком. */
function expandedTables(t: Target, asked: readonly string[]): string[] {
  const collections = collectionProps(t.em);
  if (asked.some((name) => /^(tables|all|\*)$/i.test(name))) return collections;
  const unknown = asked.filter((name) => !collections.includes(name));
  if (unknown.length && t.props.size)
    throw new ProblemError({
      code: "unknown_field",
      what: `expand: у ${t.entitySet} нет табличных частей ${unknown.join(", ")}.`,
      param: "expand",
      allowedValues: collections,
      status: 422,
    });
  return [...asked];
}

function visibleDocument(t: Target, built: Built, row: ODataEntity) {
  if (t.r.kind !== "document") return true;
  if (built.applied.deleted === "only") return row.DeletionMark === true;
  if (built.applied.deleted === "include") return true;
  if (t.props.has("DeletionMark") || Object.hasOwn(row, "DeletionMark")) return activeDocument(row);
  return row.deleted !== true && row.deletionMark !== true;
}

/** Чем список внутри поиска по всем видам отличается от обычного. */
export interface ListExtras {
  /** Документы вне отбора поиску не нужны: это второе чтение на каждый зарплатный вид. */
  sameMonths: boolean;
  /** Откуда продолжать после каждой отданной строки и после всей страницы: поиск берёт из страницы только начало. */
  onPage?: (after: number[], next: number) => void;
}

/** GET коллекции (план §3–§4): 200 и [] при пустом результате, курсор продолжения, appliedFilters, warnings. */
export async function listResource(
  ctx: CoreContext,
  name: string,
  raw: RawQuery,
  extras: ListExtras = { sameMonths: true },
): Promise<ListResult> {
  const { value, warnings } = await collectWarnings(async () => {
    const t = await target(ctx, name, "list");
    const q = parseListQuery(t.r, raw, t.props);
    const built = await buildFilter(ctx, t, q);
    const order = orderBy(t.r, q.sort, t.props);
    const tables = expandedTables(t, q.expand);
    const asked = listSelect(t, q, built.select, tables);
    const parts =
      tables.length && asked ? splitSelect(await ctx.conn.getMetadata(), t.entitySet, asked) : undefined;
    // Строки берём вместе с шапками; не успела 1С (она соединяет таблицы между собой) — отдельными наборами.
    // Отбор на стороне коннектора просматривает много шапок ради немногих документов — строки нужны только найденным.
    let separate = !!parts?.tables.size && (!!built.refs || !!built.client.length);
    const select = separate ? parts!.header : asked;
    const maxRows = ctx.conn.behavior.maxRows;
    const scanLimit = built.client.length ? maxRows : q.limit;
    const rows: ODataEntity[] = [];
    // Отбор по ссылкам: сколько помещается в адрес — одним запросом, остальное пачками; порядок и страница — здесь.
    const pageBy = order.orderby || pageOrder(t.entitySet);
    const orderFields = (order.orderby ?? "").split(",").map((x) => x.trim().split(" ")[0]!);
    const byRefs = built.refs
      ? sorted(
          (
            await fetchByKeys(ctx.conn.client, t.entitySet, built.refs, {
              ...(built.filter ? { filter: built.filter } : {}),
              ...(select ? { select: [...new Set([...select, ...orderFields.filter(Boolean)])] } : {}),
            })
          ).rows,
          order.orderby ?? "",
        )
      : undefined;
    const blockedRefs = new Set<string | undefined>();
    const onlyActive =
      t.r.kind === "document" && built.applied.deleted === "exclude" && t.props.has("DeletionMark");
    // Позиция каждой отданной строки в выборке 1С — чтобы продолжение после обрезки по размеру не теряло строк.
    const positions: number[] = [];
    let consumed = 0;
    let hasMore = false;
    // Ответ режется по размеру (ODATA_MAX_RESPONSE_CHARS): строки читаем порциями, пока он не наполнится, — иначе
    // лишние документы выбрасывались и читались из 1С заново на каждой следующей странице.
    const maxChars = ctx.conn.behavior.maxResponseChars ?? DEFAULT_MAX_RESPONSE_CHARS;
    let filled = 0;
    for (;;) {
      const inChunks = !!parts?.tables.size && !separate;
      const top = Math.min(
        ctx.conn.behavior.pageSize,
        scanLimit - consumed + 1,
        inChunks ? ROWS_CHUNK : Number.POSITIVE_INFINITY,
      );
      const read = async (columns: string[] | undefined, limits?: typeof ROWS_TOGETHER) => {
        const query = buildQuery({
          ...(built.filter ? { filter: built.filter } : {}),
          ...(columns ? { select: columns } : {}),
          ...(pageBy ? { orderby: pageBy } : {}),
          skip: q.offset + consumed,
          top,
        });
        return (await ctx.conn.client.getCollection<ODataEntity>(t.entitySet + query, limits)).value ?? [];
      };
      let batch = byRefs?.slice(q.offset + consumed, q.offset + consumed + top);
      if (!batch && parts?.tables.size && !separate)
        try {
          batch = await read(asked, ROWS_TOGETHER);
        } catch (e) {
          if (!(e instanceof ODataError && e.retryable)) throw e;
          separate = true;
        }
      batch ??= await read(separate ? parts!.header : asked);
      if (onlyActive) {
        const blocked = inactiveRefs(batch);
        for (const id of blocked) if (id) blockedRefs.add(id);
        if (blocked.size) {
          for (let i = rows.length - 1; i >= 0; i--) {
            if (blockedRefs.has(guidValue(rows[i]?.Ref_Key))) {
              rows.splice(i, 1);
              positions.splice(i, 1);
            }
          }
        }
      }
      for (const row of batch) {
        const match =
          !blockedRefs.has(guidValue(row.Ref_Key)) &&
          visibleDocument(t, built, row) &&
          built.client.every((fn) => fn(row));
        if (consumed === scanLimit || (match && rows.length === q.limit)) {
          hasMore = true;
          break;
        }
        if (match) {
          rows.push(row);
          positions.push(consumed);
          if (inChunks) filled += JSON.stringify(row).length;
        }
        consumed++;
      }
      if (hasMore || batch.length < top) break;
      if (filled > maxChars) {
        hasMore = true;
        break;
      }
    }
    if (separate) await attachTables(ctx.conn, parts!.tables, rows);
    const hash = queryHash(t.r, q);
    const extraWarnings: CallWarning[] = [];
    let data = rows.map((row) => toApi(t.r, tables.length ? cardRows(row) : row, t.props));
    // Размер ответа: режем по символам JSON, остаток — продолжением, не молча.
    let next = q.offset + consumed;
    let size = 2;
    const fit = data.findIndex((item) => (size += JSON.stringify(item).length + 1) > maxChars);
    if (fit >= 0) {
      const keep = Math.max(1, fit);
      if (keep < data.length) {
        next = q.offset + positions[keep - 1]! + 1;
        data = data.slice(0, keep);
        hasMore = true;
        extraWarnings.push({
          code: "response_truncated",
          detail: `Ответ ограничен ${maxChars} символами (ODATA_MAX_RESPONSE_CHARS): отдано ${keep} строк, остальное — по page.nextCursor.`,
        });
      }
    }
    extras.onPage?.(
      data.map((_, i) => q.offset + positions[i]! + 1),
      next,
    );
    // Отбор прочитан до конца — считаем итоги по нему: клиентские фильтры (номер, status) к строкам уже применены.
    // Иначе отдельный проход: 25.12.2026 поиск номера читал каждый вид документов дважды.
    const linkedCards = data.map((row) => attributeRefs(t, row));
    const [totals, others, names] = await Promise.all([
      t.r.kind === "document" && q.totals
        ? documentTotals(ctx, t, built, !hasMore && q.offset === 0 ? rows : undefined, byRefs)
        : undefined,
      (extras.sameMonths ? sameMonths(ctx, t, q) : Promise.resolve(undefined)).then(async (found) => {
        await attachRefNames(ctx.conn, [...data, ...(found?.data ?? []), ...linkedCards.filter((x) => !!x)]);
        return found;
      }),
      tables.length
        ? rowNames(
            ctx.conn,
            t.entitySet,
            data.map((row) => row.tables),
          ).catch(() => [])
        : [],
    ]);
    if (totals && !totals.complete)
      extraWarnings.push({
        code: "totals_incomplete",
        detail:
          built.client.length > 0
            ? `Итоги неполные: после серверного отбора просмотрено больше ${TOTALS_SCAN_ROWS} строк, а фильтры ` +
              `(${
                Object.keys(built.applied)
                  .filter((k) => !["from", "to", "posted", "deleted", "folders", "organization"].includes(k))
                  .join(", ") || "перечисления"
              }) применяются на коннекторе. Сузьте период или уточните фильтры.`
            : `Итоги не посчитаны: в отборе больше ${TOTALS_SCAN_ROWS} документов. Сузьте период или фильтры.`,
      });
    data = data.map((row, i) => ({
      ...row,
      ...(linkedCards[i] ? { attributeRefs: linkedCards[i] } : {}),
      ...(Object.keys(names[i] ?? {}).length ? { rowNames: names[i] } : {}),
    }));
    return {
      resource: t.r.name,
      path: t.path,
      entitySet: t.entitySet,
      ...(totals ? { totals } : {}),
      ...(others ? { sameMonths: others } : {}),
      page: {
        limit: q.limit,
        hasMore,
        complete: !hasMore,
        ...(hasMore ? { nextCursor: encodeCursor(next, hash, continuation(q)) } : {}),
      },
      appliedFilters: built.applied,
      sort: order.applied,
      asOf: new Date().toISOString(),
      warnings: [...t.warnings, ...q.warnings, ...extraWarnings],
      data,
    };
  });
  return { ...value, warnings: [...value.warnings, ...warnings] };
}

/** Размер данных ответа списка по умолчанию (символов JSON), если ODATA_MAX_RESPONSE_CHARS не задан. */
export const DEFAULT_MAX_RESPONSE_CHARS = 200_000;
/** Потолок строк для итогов списка документов: больше — totals.complete=false без сумм. */
export const TOTALS_SCAN_ROWS = 5_000;

/**
 * Итоги по всему отбору документов: число и суммы по валютам (в тиынах, без float-дрейфа). Страница уже вся в
 * памяти (отбор уместился) — считаем по ней, без второго запроса; иначе — отдельный проход по 1С только с полями
 * суммы и валюты (до TOTALS_SCAN_ROWS строк). Больше потолка — complete=false и ни одной выдуманной суммы.
 */
async function documentTotals(
  ctx: CoreContext,
  t: Target,
  built: Built,
  pageRows: ODataEntity[] | undefined,
  allRows?: ODataEntity[],
): Promise<ListTotals> {
  const amountField = firstPresent(["СуммаДокумента", "СуммаОперации"], t.props);
  const currencyField = firstPresent(["ВалютаДокумента_Key"], t.props);
  let rows = pageRows;
  if (!rows) {
    const select = [
      ...new Set(
        ["Ref_Key", "Posted", amountField, currencyField, ...built.select].filter((f): f is string => !!f),
      ),
    ].filter((f) => !t.props.size || t.props.has(f));
    const scanned = allRows
      ? { rows: allRows }
      : await fetchAll(
          ctx.conn.client,
          t.entitySet,
          { ...(built.filter ? { filter: built.filter } : {}), select },
          Math.min(1000, TOTALS_SCAN_ROWS),
          TOTALS_SCAN_ROWS + 1,
        );
    if (scanned.rows.length > TOTALS_SCAN_ROWS) return { complete: false };
    const blocked =
      built.applied.deleted === "exclude" && t.props.has("DeletionMark")
        ? inactiveRefs(scanned.rows)
        : new Set<string | undefined>();
    rows = scanned.rows.filter(
      (row) =>
        !blocked.has(guidValue(row.Ref_Key)) &&
        visibleDocument(t, built, row) &&
        built.client.every((fn) => fn(row)),
    );
  }
  const posted = rows.filter((row) => row.Posted === true).length;
  const drafts = rows.filter((row) => row.Posted === false).length;
  // Признака нет хотя бы у одной строки — счёт был бы неполным, не отдаём его вовсе.
  const states = posted + drafts === rows.length ? { posted, drafts } : {};
  if (!amountField) return { count: rows.length, ...states, complete: true };
  const byCurrency = new Map<string, { cents: number; count: number }>();
  for (const row of rows) {
    const cur = currencyField ? (guidValue(row[currencyField]) ?? "") : "";
    const key = cur === EMPTY_GUID ? "" : cur;
    const acc = byCurrency.get(key) ?? { cents: 0, count: 0 };
    acc.cents += Math.round((Number(row[amountField]) || 0) * 100);
    acc.count += 1;
    byCurrency.set(key, acc);
  }
  const currencySet = publishedEntitySet(getResource("currencies")!, await ctx.conn.available());
  const names = currencySet
    ? await cachedNames(ctx.conn, currencySet, [...byCurrency.keys()].filter(Boolean)).catch(
        () => new Map<string, string>(),
      )
    : new Map<string, string>();
  return {
    count: rows.length,
    ...states,
    byCurrency: [...byCurrency.entries()]
      .sort((a, b) => b[1].cents - a[1].cents)
      .map(([id, v]) => ({
        currency: id ? { id, ...(names.get(id) ? { name: names.get(id)! } : {}) } : null,
        amount: Math.round(v.cents) / 100,
        count: v.count,
      })),
    complete: true,
  };
}

/** Кеш наименований по подключению: справочники меняются редко, повторные списки не ходят в 1С за именами. */
const NAME_TTL_MS = 10 * 60_000;
const nameCache = new WeakMap<Connection, Map<string, { name: string; at: number }>>();

async function cachedNames(conn: Connection, entitySet: string, ids: string[]): Promise<Map<string, string>> {
  const cache = nameCache.get(conn) ?? new Map<string, { name: string; at: number }>();
  nameCache.set(conn, cache);
  const now = Date.now();
  const out = new Map<string, string>();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const hit = cache.get(`${entitySet}/${id}`);
    if (hit && now - hit.at < NAME_TTL_MS) out.set(id, hit.name);
    else missing.push(id);
  }
  if (missing.length) {
    const { rows } = await fetchByKeys(conn.client, entitySet, missing, {
      select: ["Ref_Key", "Description"],
    });
    for (const row of rows) {
      const id = guidValue(row.Ref_Key);
      if (!id) continue;
      const name = String(row.Description ?? "");
      out.set(id, name);
      cache.set(`${entitySet}/${id}`, { name, at: now });
    }
    if (cache.size > 20_000) cache.clear();
  }
  return out;
}

/**
 * Наименования ссылок общих полей (`{id, type}` → `{id, name, type}`, план §4): пачками по объекту 1С, с кешем.
 * Сбой чтения имён ответ не ломает — ссылка остаётся без name.
 */
export async function attachRefNames(conn: Connection, items: Array<Record<string, unknown>>): Promise<void> {
  const refs: Array<{ ref: Record<string, unknown>; set: string }> = [];
  let available: ReadonlySet<string>;
  try {
    available = await conn.available();
  } catch {
    return;
  }
  for (const item of items)
    for (const value of Object.values(item)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const ref = value as Record<string, unknown>;
      if (typeof ref.id !== "string" || ref.name !== undefined) continue;
      const onecType = typeof ref.onecType === "string" ? ref.onecType : undefined;
      const target =
        onecType ??
        (typeof ref.type === "string"
          ? (() => {
              const r = getResource(ref.type.split("/").pop() ?? "");
              return r ? publishedEntitySet(r, available) : undefined;
            })()
          : undefined);
      if (target && available.has(target)) refs.push({ ref, set: target });
    }
  const bySet = new Map<string, string[]>();
  for (const { ref, set } of refs) bySet.set(set, [...(bySet.get(set) ?? []), String(ref.id)]);
  const names = new Map<string, Map<string, string>>();
  await Promise.all(
    [...bySet].map(async ([set, ids]) => {
      try {
        names.set(set, await cachedNames(conn, set, ids));
      } catch {
        // имена — удобство: без них ответ остаётся верным
      }
    }),
  );
  for (const { ref, set } of refs) {
    const name = names.get(set)?.get(String(ref.id));
    if (name !== undefined) {
      const { id, ...rest } = ref;
      for (const k of Object.keys(ref)) delete ref[k];
      Object.assign(ref, { id, name, ...rest });
    }
  }
}

/**
 * Чьи ссылки лежат в attributes: `{реквизит: {id, name, type}}`. Сами реквизиты остаются как в 1С. По одному id не видно,
 * сотрудник это, физлицо или контрагент: агент угадывал справочник и получал 404 (24.12.2026).
 */
function attributeRefs(t: Target, data: Record<string, unknown>): Record<string, unknown> | undefined {
  const own = (data.attributes ?? {}) as Record<string, unknown>;
  const refs: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(own)) {
    const id = guidValue(value);
    if (!id || id === EMPTY_GUID) continue;
    const base = field.replace(/_Key$/, "");
    const typed = own[`${base}_Type`];
    const onecType = (
      typeof typed === "string" ? typed : t.em?.navigations?.find((n) => n.name === base)?.toType
    )?.replace(/^StandardODATA\./, "");
    if (!onecType?.startsWith("Catalog_")) continue;
    const type = refTypeOf(onecType);
    refs[field] = { id, ...(type ? { type } : {}), onecType };
  }
  return Object.keys(refs).length ? refs : undefined;
}

/**
 * Имена карточек, на которые ссылаются строки развёрнутых таблиц: `{guid: имя}`. Сами строки остаются как в 1С —
 * их возвращают в правку. Без словаря каждого сотрудника ведомости и каждый товар читали отдельным запросом.
 * У списка документов словарь у каждого свой, а читаются названия вместе.
 */
async function rowNames(
  conn: Connection,
  set: string,
  documents: readonly unknown[],
): Promise<Array<Record<string, string>>> {
  const meta = await conn.getMetadata();
  const wanted = new Map<string, Set<string>>();
  const linksOf = new Map<string, NonNullable<EntityMeta["navigations"]>>();
  const linksIn = (table: string) => {
    let links = linksOf.get(table);
    if (!links) {
      const type = meta.entities.get(set)?.properties.find((p) => p.name === table)?.type ?? "";
      const rowSet = /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(type)?.[1] ?? `${set}_${table}`;
      linksOf.set(table, (links = meta.entities.get(rowSet)?.navigations ?? []));
    }
    return links;
  };
  const used = documents.map((tables) => {
    const own = new Set<string>();
    for (const [table, rows] of Object.entries((tables ?? {}) as Record<string, ODataEntity[]>))
      for (const row of rows)
        for (const [field, value] of Object.entries(row)) {
          const guid = field === "Ref_Key" ? undefined : guidValue(value);
          if (!guid || guid === EMPTY_GUID) continue;
          const base = field.replace(/_Key$/, "");
          const typed = row[`${base}_Type`];
          const target = (
            typeof typed === "string" ? typed : linksIn(table).find((n) => n.name === base)?.toType
          )?.replace(/^StandardODATA\./, "");
          if (!target?.startsWith("Catalog_") || !meta.entities.has(target)) continue;
          wanted.set(target, (wanted.get(target) ?? new Set()).add(guid));
          own.add(guid);
        }
    return own;
  });
  const names = wanted.size ? await resolveNames(conn, wanted) : new Map<string, string>();
  return used.map((own) =>
    Object.fromEntries(
      [...own].flatMap((guid) => {
        const name = names.get(guid);
        return name === undefined ? [] : [[guid, name] as const];
      }),
    ),
  );
}

export interface GetResult {
  /** Справка к самому документу: исходный платёж, основания, правила правки. Похожие — отдельно, similarDocs. */
  context?: Record<string, unknown>;
  resource: string;
  path: string;
  entitySet: string;
  /** ETag W/"DataVersion" (план §3: If-Match на запись). */
  etag?: string;
  warnings: CallWarning[];
  data: Record<string, unknown>;
}

/** Строк табличной части в GET /{id}?expand=… (остальное — lines с курсором, этап 3). */
export const EXPAND_ROWS = 100;

const notFound = async (ctx: CoreContext, t: Target, id: string): Promise<ProblemError> => {
  // 404 по GUID: дешёвая проверка, не лежит ли ссылка в другом объекте (84 случая угадывания на проде).
  const other = await locateRef(ctx.conn, id, t.entitySet);
  const otherResource = other ? resourceForEntitySet(other) : undefined;
  return new ProblemError({
    code: "object_not_found",
    what: `В ${t.path} нет объекта ${id}.`,
    ...(other
      ? {
          hint: `Этот id найден в ${otherResource ? resourcePath(otherResource) : other}.`,
          suggestion: otherResource ? `${resourcePath(otherResource)}/${id}` : other,
          details: { useEndpoint: otherResource ? `${resourcePath(otherResource)}/${id}` : undefined },
        }
      : {}),
    param: "id",
    status: 404,
  });
};

function requireGuid(id: string): string {
  const guid = guidValue(id);
  if (!guid)
    throw new ProblemError({
      code: "invalid_value",
      what: `id — GUID объекта, получено «${id}».`,
      param: "id",
      status: 422,
    });
  return guid;
}

/** Объект по id. У планов счетов id — ещё и код счёта («1210»). */
async function readEntity(ctx: CoreContext, t: Target, id: string, select?: string[]): Promise<ODataEntity> {
  if (t.r.kind === "chart-of-accounts" && !guidValue(id)) {
    const rows =
      (
        await ctx.conn.client.getCollection(
          t.entitySet +
            buildQuery({
              filter: cmp("Code", "eq", odataString(id.trim())),
              ...(select ? { select } : {}),
              top: 2,
            }),
        )
      ).value ?? [];
    if (rows.length !== 1)
      throw new ProblemError({
        code: "object_not_found",
        what: `Счёта с кодом «${id}» в ${t.path} нет.`,
        hint: `Субсчета — GET ${t.path}?codePrefix=${id.trim().slice(0, 2)}.`,
        param: "id",
        status: 404,
      });
    return rows[0]!;
  }
  const guid = requireGuid(id);
  try {
    return await ctx.conn.client.getEntity(
      `${t.entitySet}(guid'${guid}')${buildQuery(select ? { select } : {})}`,
    );
  } catch (e) {
    if (e instanceof ODataError && e.kind === "not_found") throw await notFound(ctx, t, guid);
    throw e;
  }
}

/** Вид, для которого коннектор умеет подбирать похожие документы. */
const comparable = (t: Target): boolean =>
  t.r.kind === "document" && (isPaymentHistorySet(t.entitySet) || isDocumentHistorySet(t.entitySet));

const comparisonTables = (t: Target): string[] =>
  isPaymentHistorySet(t.entitySet)
    ? [breakdownName, ...specialTables]
    : ["Товары", "Услуги", "ДокументыОснования"];

/** Документ чужой организации (X-Organization) справку и похожие не раскрывает. */
async function organizationScope(ctx: CoreContext): Promise<(row: ODataEntity) => boolean> {
  if (!ctx.organizationHeader?.trim()) return () => true;
  const selected = await requestOrganization(ctx.conn, {
    header: ctx.organizationHeader,
    required: true,
  }).catch(() => undefined);
  const ref = selected?.organization?.ref;
  return (row) => Boolean(ref && sameRef(ref, row.Организация_Key));
}

type Similar = PaymentHistory | DocumentHistoryResult;

export interface SimilarDocsResult {
  resource: string;
  path: string;
  warnings: CallWarning[];
  /** По порядку запроса; similar нет — документа с таким id нет (или он другой организации). */
  items: Array<{ id: string; number?: unknown; date?: unknown; similar?: Similar }>;
}

/** Документов в одном запросе similar-docs. */
export const SIMILAR_DOCS_MAX = 100;
/** Черновики одного поручения идут вместе: у нового контрагента учёт берётся как у остальных в списке. */
export const COMPLETE_MAX = 1_000;

/**
 * Прошлые похожие документы для выбора образца — для одного документа или массива. Запросы к 1С не умножаются на
 * число документов: источники, прошлые документы, строки таблиц и названия читаются общими запросами
 * (history-samples). Обычное чтение документа похожие не ищет.
 */
export async function similarDocs(
  ctx: CoreContext,
  name: string,
  ids: readonly string[],
): Promise<SimilarDocsResult> {
  const { value, warnings } = await collectWarnings(async () => {
    const t = await target(ctx, name, "get");
    if (!comparable(t))
      throw new ProblemError({
        code: "not_supported",
        what: `Для ${t.path} похожие документы не подбираются.`,
        hint: `Прошлые документы — GET ${t.path} с отборами counterparty, from, to.`,
        status: 404,
      });
    const refs = [...new Set(ids.map(requireGuid))];
    if (!refs.length || refs.length > SIMILAR_DOCS_MAX)
      throw new ProblemError({
        code: "invalid_value",
        what: `ids — от 1 до ${SIMILAR_DOCS_MAX} документов, получено ${refs.length}.`,
        param: "ids",
        status: 422,
      });
    const bank = isPaymentHistorySet(t.entitySet);
    const meta = await ctx.conn.getMetadata();
    const collections = collectionProps(t.em);
    const compared = (bank ? paymentFields : documentFields)(meta, t.entitySet) ?? [...t.props];
    const { header, tables } = splitSelect(
      meta,
      t.entitySet,
      [...new Set(["Ref_Key", "Number", "Date", "DeletionMark", ...compared])].filter(
        (f) => t.props.has(f) && (!collections.includes(f) || comparisonTables(t).includes(f)),
      ),
    );
    const select = header.length ? { select: header } : {};
    const [own, pages] = await Promise.all([
      organizationScope(ctx),
      Promise.all(
        packTerms(
          refs.map((ref) => cmp("Ref_Key", "eq", odataGuid(ref))),
          t.entitySet + buildQuery(select),
        ).map((pack) =>
          ctx.conn.client.getCollection<ODataEntity>(
            t.entitySet + buildQuery({ ...select, filter: orTree(pack) }),
          ),
        ),
      ),
    ]);
    const byRef = new Map(
      pages
        .flatMap((page) => (page.value ?? []).filter(own))
        .map((row) => [guidValue(row.Ref_Key), row] as const),
    );
    const found = refs.map((ref) => byRef.get(ref)).filter((row): row is ODataEntity => row !== undefined);
    if (refs.length === 1 && !found.length) throw await notFound(ctx, t, refs[0]!);
    await attachTables(ctx.conn, tables, found);
    const similar: Similar[] = await (bank ? paymentContexts : documentHistories)(
      ctx.conn,
      t.entitySet,
      found,
    );
    const results = new Map(found.map((row, i) => [guidValue(row.Ref_Key), similar[i]!]));
    return {
      resource: t.r.name,
      path: `${t.path}/similar-docs`,
      warnings: t.warnings,
      items: refs.map((ref) => {
        const row = byRef.get(ref);
        return row
          ? { id: ref, number: row.Number, date: row.Date, similar: results.get(ref)! }
          : { id: ref };
      }),
    };
  });
  return { ...value, warnings: [...value.warnings, ...warnings] };
}

export interface CompletedDraft extends Partial<Completion> {
  key: string;
  /** Контрагент черновика, найденный в справочнике: в черновике он может быть назван текстом. */
  party?: string;
  /** Черновик не разобран: остальные дозаполнены. */
  error?: { code: string; detail: string; param?: string };
  /**
   * Статья затрат, подразделение и номенклатурная группа, названные по смыслу, уже стоят в tables на месте по счёту
   * строки: таблица → по строкам поля черновика, которые больше не нужны.
   */
  placed?: Record<string, string[][]>;
  /** Названное, чему нет места у счёта затрат строки: в документ не попадёт. */
  skipped?: Array<{ table: string; line: number; what: string; account: string }>;
}

/** Неверно названное в одном черновике (в том числе ссылка, которой в 1С нет) — ошибка его одного; сбой связи — общий. */
const draftError = (e: unknown): NonNullable<CompletedDraft["error"]> => {
  if (e instanceof ProblemError)
    return {
      code: e.problem.code,
      detail: e.problem.what,
      ...(e.problem.param ? { param: e.problem.param } : {}),
    };
  if (e instanceof InputError) return { code: "invalid_input", detail: e.message };
  if (e instanceof ODataError && e.kind === "not_found") return { code: "ref_not_found", detail: e.message };
  throw e;
};

/** Строковый набор таблицы документа. */
const rowSetName = (t: Target, table: string): string => {
  const type = t.em?.properties.find((p) => p.name === table)?.type ?? "";
  return /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(type)?.[1] ?? `${t.entitySet}_${table}`;
};

/** Раскладка аналитики затрат по таблицам документа: счета и справочники — один раз на весь запрос. */
async function costPlacers(conn: Connection, t: Target) {
  const { entities } = await conn.getMetadata();
  const made = new Map<string, ReturnType<typeof costAnalyticsPlacer>>();
  return (table: string) => {
    const place = made.get(table) ?? costAnalyticsPlacer(conn, entities.get(rowSetName(t, table)));
    made.set(table, place);
    return place;
  };
}

/** Аналитика, названная по смыслу, — в строки создаваемого документа. */
async function placeAllCosts(
  conn: Connection,
  t: Target,
  tables: Record<string, Row[]>,
  costs: NamedCosts,
  counterparty: string | undefined,
): Promise<void> {
  const placers = await costPlacers(conn, t);
  for (const [table, rows] of Object.entries(costs))
    for (const [n, cost] of rows.entries())
      if (cost)
        await placeCosts(
          placers(table),
          tables[table]![n]!,
          cost.values,
          `${table}, строка ${n + 1}`,
          counterparty,
        );
}

interface ParsedDraft {
  key: string;
  draft?: CompletionDraft;
  costs?: NamedCosts;
  error?: NonNullable<CompletedDraft["error"]>;
}

/**
 * То же для дозаполняемых черновиков: счёт строки назван или найден в прошлом документе. Названное важнее найденного.
 * Без счёта поля остаются в черновике, а счёт — в missing.
 */
async function placeDraftCosts(
  conn: Connection,
  t: Target,
  parsed: readonly ParsedDraft[],
  results: ReadonlyMap<CompletionDraft, Completion>,
): Promise<Map<string, Pick<CompletedDraft, "placed" | "skipped" | "error">>> {
  const placers = await costPlacers(conn, t);
  const out = new Map<string, Pick<CompletedDraft, "placed" | "skipped" | "error">>();
  for (const { key, draft, costs } of parsed) {
    if (!draft || !costs) continue;
    const result = results.get(draft)!;
    const party = guidValue(draft.fields.Контрагент_Key ?? result.fields.Контрагент_Key);
    const placed: Record<string, string[][]> = {};
    const skipped: NonNullable<CompletedDraft["skipped"]> = [];
    try {
      for (const [table, rows] of Object.entries(costs)) {
        const found = (result.tables[table] ??= draft.tables[table]!.map(() => ({})));
        for (const [n, cost] of rows.entries()) {
          if (!cost) continue;
          const row = mergedRow(draft.tables[table]![n]!, found[n]);
          const account = row.СчетЗатратБУ_Key;
          if (account === undefined || account === "" || isEmptyReferenceValue(account)) continue;
          const before = { ...row };
          const where = `${table}, строка ${n + 1}`;
          const options = {
            account: "СчетЗатратБУ_Key",
            counterparty: party ?? undefined,
            keepFilled: true,
          };
          const done = await placers(table)(row, cost.values, where, options);
          skipped.push(...done.skipped.map((x) => ({ table, line: n + 1, ...x })));
          found[n] = {
            ...found[n],
            ...Object.fromEntries(Object.entries(row).filter(([k, v]) => before[k] !== v)),
          };
          (placed[table] ??= draft.tables[table]!.map(() => []))[n] = cost.keys;
        }
      }
      if (Object.keys(placed).length) out.set(key, { placed, ...(skipped.length ? { skipped } : {}) });
    } catch (e) {
      out.set(key, { error: draftError(e) });
    }
  }
  return out;
}

/** Аналитика НУ — по аналитике БУ, когда вся она уже на местах: из прошлого документа и названная в черновике. */
async function placeTaxAnalytics(
  conn: Connection,
  t: Target,
  results: ReadonlyMap<CompletionDraft, Completion>,
): Promise<void> {
  const { entities } = await conn.getMetadata();
  const tax = taxAccounting(conn);
  for (const [draft, result] of results)
    for (const [table, lines] of Object.entries(draft.tables))
      for (const [n, line] of lines.entries()) {
        const row = mergedRow(line, result.tables[table]?.[n]);
        const more = await tax.analytics(row, entities.get(rowSetName(t, table)));
        if (Object.keys(more).length)
          (result.tables[table] ??= lines.map(() => ({})))[n] = { ...result.tables[table]![n], ...more };
      }
}

/**
 * Дозаполнить черновики документов по проведённым: договор, счета, номенклатура, аналитика (complete-from-history).
 * Тело черновика — как у создания. Только чтение, ошибка одного черновика не останавливает остальные.
 */
export async function completeDrafts(
  ctx: CoreContext,
  name: string,
  items: ReadonlyArray<{ key: string; draft: unknown }>,
): Promise<CompletedDrafts> {
  // Черновики списка называют одну и ту же статью, счёт и подразделение: каждое название ищется один раз.
  const { value } = await withReadScope(ctx.conn.client, () => complete(ctx, name, items), WRITE_READS);
  return value;
}

interface CompletedDrafts {
  resource: string;
  path: string;
  warnings: CallWarning[];
  /** Чьим-то строкам не хватило счёта: как такие строки учитывала эта организация, частые первыми. */
  ways: AccountingWay[];
  items: CompletedDraft[];
}

async function complete(
  ctx: CoreContext,
  name: string,
  items: ReadonlyArray<{ key: string; draft: unknown }>,
): Promise<CompletedDrafts> {
  const { value, warnings } = await collectWarnings(async () => {
    const t = await target(ctx, name, "get");
    if (t.r.kind !== "document" || !isDocumentHistorySet(t.entitySet) || !t.em)
      throw new ProblemError({
        code: "not_supported",
        what: `Для ${t.path} дозаполнение по прошлым документам не поддерживается.`,
        status: 404,
      });
    if (!items.length || items.length > COMPLETE_MAX)
      throw new ProblemError({
        code: "invalid_value",
        what: `items — от 1 до ${COMPLETE_MAX} черновиков, получено ${items.length}.`,
        param: "items",
        status: 422,
      });
    const chosen = await requestOrganization(ctx.conn, { header: ctx.organizationHeader, required: true });
    const org = chosen.organization!.ref;
    // Один образец на весь список читается один раз. Не прочитан или другого вида — его проверит предпросмотр.
    const samples = new Map<string, Promise<Row | undefined>>();
    const namedSample = (source: { ref: string; set: string } | undefined): Promise<Row | undefined> => {
      if (!source || source.set !== t.entitySet) return Promise.resolve(undefined);
      const reading =
        samples.get(source.ref) ?? documentAhead(ctx.conn, source.set, source.ref)().catch(() => undefined);
      samples.set(source.ref, reading);
      return reading;
    };
    const parsed = await Promise.all(
      items.map(async ({ key, draft }): Promise<ParsedDraft> => {
        try {
          const { organization: _own, sampleRef, sampleEntitySet, ...input } = plainBody(draft);
          const reading = namedSample(sampleSource(t, sampleRef, sampleEntitySet));
          const { costs, ...mapped } = await toOnec(ctx.conn, t.r, t.entitySet, input, {
            editing: false,
            costs: "return",
          });
          mapped.fields.Date ??= kzNow().date;
          const named = await reading;
          return { key, draft: { ...mapped, ...(named ? { named } : {}) }, ...(costs ? { costs } : {}) };
        } catch (e) {
          return { key, error: draftError(e) };
        }
      }),
    );
    const partyOf = (draft: CompletionDraft): { party?: string } => {
      const party = guidValue(draft.fields.Контрагент_Key);
      return party && !isEmptyReferenceValue(party) ? { party } : {};
    };
    const ready = parsed.flatMap((p) => (p.draft ? [p.draft] : []));
    const done = await completeFromHistory(ctx.conn, t.entitySet, t.em, org, ready);
    const results = new Map(ready.map((draft, i) => [draft, done[i]!]));
    const [placed, ways] = await Promise.all([
      placeDraftCosts(ctx.conn, t, parsed, results),
      // Подсказка для вопроса: не прочиталась — ответ и без неё полный.
      accountingWays(ctx.conn, t.entitySet, t.em, org, ready, done).catch((): AccountingWay[] => []),
    ]);
    await placeTaxAnalytics(ctx.conn, t, results);
    return {
      ways,
      resource: t.r.name,
      path: `${t.path}/complete`,
      warnings: t.warnings,
      items: parsed.map((p): CompletedDraft =>
        p.draft
          ? { key: p.key, ...partyOf(p.draft), ...results.get(p.draft)!, ...placed.get(p.key) }
          : { key: p.key, error: p.error! },
      ),
    };
  });
  return { ...value, warnings: [...value.warnings, ...warnings] };
}

/**
 * GET /{id}: шапка (компактно, без табличных частей) и ссылки на части; expand=tables|Товары,Услуги — строки
 * (до EXPAND_ROWS на часть); fields — только эти реквизиты шапки.
 */
export async function getResourceItem(
  ctx: CoreContext,
  name: string,
  id: string,
  opts: {
    fields?: readonly string[] | string | undefined;
    expand?: string | undefined;
    context?: boolean;
    /** Имена ссылок строк — `data.rowNames`. */
    names?: boolean;
  } = {},
): Promise<GetResult> {
  const { value, warnings } = await collectWarnings(async () => {
    const t = await target(ctx, name, "get");
    const collections = collectionProps(t.em);
    const fields =
      typeof opts.fields === "string"
        ? opts.fields
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [...(opts.fields ?? [])];
    const expand = expandedTables(t, listOf(opts.expand));
    const resolvedFields = fields.map((name) => ({ name, hit: resolveHeaderField(t, name) }));
    const badFields = resolvedFields.filter((x) => x.hit.kind !== "ok").map((x) => x.name);
    if (t.props.size) unknownHeaderFields(t, badFields, fields.length);
    const projectedFields = resolvedFields.map((x) => (x.hit as { onec: string }).onec);
    const header = (t.em?.properties ?? []).filter((p) => !collections.includes(p.name)).map((p) => p.name);
    const select = !t.props.size
      ? undefined
      : fields.length
        ? [...new Set(["Ref_Key", ...projectedFields, ...expand].filter((f) => t.props.has(f)))]
        : [...header, ...expand];
    const bank = isPaymentHistorySet(t.entitySet);
    const withContext = opts.context && !fields.length && comparable(t);
    const comparisonFields = comparisonTables(t);
    // Read any matching keys in table rows with the original GET. Unrequested
    // tables stay out of data and never become edits to the document.
    const extra =
      withContext && select
        ? comparisonFields.filter((k) => collections.includes(k) && !select.includes(k))
        : [];
    const row = await readEntity(ctx, t, id, extra.length && select ? [...select, ...extra] : select);
    const visible = extra.length
      ? Object.fromEntries(Object.entries(row).filter(([k]) => !extra.includes(k)))
      : row;
    const data = toApi(t.r, visible, t.props, { limitRows: EXPAND_ROWS });
    let context: Record<string, unknown> | undefined;
    if (withContext && t.props.has("DeletionMark") && sameRef(row.Ref_Key, id) && activeDocument(row)) {
      if ((await organizationScope(ctx))(row)) {
        const current = bank ? sourcePayment(t.entitySet, row) : undefined;
        // The preparation schema imports the workflow registry, which itself uses this reader.
        const { editableDocument } = await import("./prepare/editable-document.js");
        const [linked, edits] = await Promise.all([
          linkedDocuments(ctx.conn, t.entitySet, row),
          editableDocument(ctx.conn, t.entitySet, row).catch(() => undefined),
        ]);
        context = { ...(current ? { sourcePayment: current } : {}), ...linked, ...edits };
      }
    }
    const notExpanded = collections.filter((c) => !expand.includes(c));
    const rowId = String(guidValue(row.Ref_Key) ?? id);
    if (notExpanded.length && !fields.length)
      data.tableLinks = Object.fromEntries(notExpanded.map((c) => [c, `${t.path}/${rowId}/lines/${c}`]));
    const linkedCards = opts.names ? attributeRefs(t, data) : undefined;
    const [names] = await Promise.all([
      opts.names && expand.length ? rowNames(ctx.conn, t.entitySet, [data.tables]).catch(() => []) : [],
      attachRefNames(ctx.conn, linkedCards ? [data, linkedCards] : [data]),
    ]);
    if (linkedCards) data.attributeRefs = linkedCards;
    if (Object.keys(names[0] ?? {}).length) data.rowNames = names[0];
    const etag = entityTag(row);
    return {
      resource: t.r.name,
      path: t.path,
      entitySet: t.entitySet,
      ...(etag ? { etag } : {}),
      ...(context ? { context } : {}),
      warnings: t.warnings,
      data,
    };
  });
  return { ...value, warnings: [...value.warnings, ...warnings] };
}

export interface LinesResult {
  resource: string;
  path: string;
  id: string;
  table: string;
  parentDocument?: { id: string; deleted: boolean | null };
  page: { limit: number; hasMore: boolean; complete: boolean; nextCursor?: string; total: number };
  warnings: CallWarning[];
  data: unknown[];
}

function parentDocumentForLines(
  row: ODataEntity,
  requestedId: string,
  markPublished: boolean,
): LinesResult["parentDocument"] {
  const id = guidValue(row.Ref_Key);
  if (!id || id === EMPTY_GUID || id !== requestedId) return undefined;

  const deleted = documentDeletion(row);
  return { id, deleted: deleted === false && !markPublished ? null : deleted };
}

/**
 * `GET /{id}/lines` — табличные части объекта (имена и пути); `GET /{id}/lines/{table}` — строки части постранично
 * (limit до 500, по умолчанию EXPAND_ROWS; продолжение — cursor). Строки — реквизитами 1С как есть (DECISIONS #5).
 */
export async function listLines(
  ctx: CoreContext,
  name: string,
  id: string,
  table: string | undefined,
  raw: RawQuery,
): Promise<
  LinesResult | { resource: string; path: string; id: string; tables: Array<Record<string, string>> }
> {
  const t = await target(ctx, name, "get");
  const collections = collectionProps(t.em);
  const guid = requireGuid(id);
  if (!table)
    return {
      resource: t.r.name,
      path: t.path,
      id: guid,
      tables: collections.map((c) => ({ name: c, path: `${t.path}/${guid}/lines/${c}` })),
    };
  if (t.props.size && !collections.includes(table))
    throw new ProblemError({
      code: "resource_unknown",
      what: `У ${t.entitySet} нет табличной части «${table}».`,
      param: "table",
      allowedValues: collections,
      status: 404,
    });
  const unknown = Object.keys(raw).filter((k) => !["limit", "cursor"].includes(k) && raw[k] !== undefined);
  if (unknown.length)
    throw new ProblemError({
      code: "unknown_filter",
      what: `Параметры ${unknown.join(", ")} не поддерживаются для строк табличной части.`,
      param: unknown[0]!,
      allowedValues: ["limit", "cursor"],
      status: 422,
    });
  const limit = raw.limit === undefined ? EXPAND_ROWS : Number(raw.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500)
    throw new ProblemError({
      code: "invalid_value",
      what: `limit — целое от 1 до 500, получено ${String(raw.limit)}.`,
      param: "limit",
      status: 422,
    });
  const hash = createHash("sha256")
    .update(JSON.stringify([t.r.name, guid, table]))
    .digest("hex")
    .slice(0, 16);
  const offset = typeof raw.cursor === "string" && raw.cursor ? decodeCursor(raw.cursor, hash) : 0;
  const withParent = t.r.group === "documents";
  const parentFields = withParent
    ? ["Ref_Key", "DeletionMark"].filter((key) => t.props.has(key))
    : ["Ref_Key"];
  const select = t.props.size ? [...parentFields, table] : undefined;
  const row = await readEntity(ctx, t, guid, select);
  const parentDocument = withParent
    ? parentDocumentForLines(row, guid, t.props.has("DeletionMark"))
    : undefined;
  const lines = Array.isArray(row[table]) ? (row[table] as unknown[]) : [];
  const hasMore = offset + limit < lines.length;
  return {
    resource: t.r.name,
    path: t.path,
    id: guid,
    table,
    ...(parentDocument ? { parentDocument } : {}),
    page: {
      limit,
      hasMore,
      complete: !hasMore,
      total: lines.length,
      ...(hasMore ? { nextCursor: encodeCursor(offset + limit, hash) } : {}),
    },
    warnings: t.warnings,
    data: lines.slice(offset, offset + limit),
  };
}

// ─── Запись ────────────────────────────────────────────────────────────────────────────────────────────────────

export type WriteOp = "create" | "patch" | "unpost" | "post" | "mark-deleted" | "restore";

export interface WriteStep {
  op: WriteOp;
  method: string;
  path: string;
  title: string;
}

/** Подготовленная запись — содержимое предпросмотра (этап 4 фиксирует его в журнале операций). */
/**
 * Операция через проверенный MCP-инструмент (сценарий /v1/workflows/*, PLAN2 PR 3): что вызвать при confirm. Аргументы и
 * operationId предпросмотра инструмента — только в зашифрованной части журнала, в ответах их нет.
 */
export interface ToolCallPlan {
  /** Пишущий MCP-инструмент (`write.sales.quick_invoice`). */
  name: string;
  /** Аргументы предпросмотра как есть (без confirm, operationId, database). */
  args: Record<string, unknown>;
  /** Правки без собственного журнала MCP сверяют повторный снимок перед единственной отправкой. */
  previewHash?: string;
  /** operationId предпросмотра инструмента: confirm идёт с ним, повтор досверяется по нему. */
  operationId: string;
  /** Шаги групповой записи инструмента по порядку: имя шага и назначенный в предпросмотре Ref_Key. */
  steps: Array<{ name?: string | undefined; plannedId?: string | undefined }>;
}

export interface WritePlan {
  /**
   * tool — сценарий через MCP-инструмент: исполнение и досверка — у инструмента и его журнала (src/core/workflows.ts);
   * attachment — файл к объекту (PLAN2 PR 9, src/core/attachments.ts): создание элемента справочника файлов.
   */
  kind: "create" | "replace" | "patch" | "delete" | "action" | "tool" | "attachment";
  resource: string;
  path: string;
  entitySet: string;
  id?: string;
  action?: string;
  /** Реквизиты 1С (шапка и табличные части), которые уйдут в 1С. */
  payload?: Record<string, unknown>;
  steps: WriteStep[];
  /** Версия объекта на момент предпросмотра (W/"DataVersion"): подтверждение сверяет её (412 при расхождении). */
  basisVersion?: string;
  /** If-Match клиента. */
  ifMatch?: string;
  posted?: boolean;
  /** База допускает запись (READ_ONLY / writable). Предпросмотр показывается и без неё (план §8). */
  writable: boolean;
  /** Создание только предпросмотром (DECISIONS #11). */
  previewOnly?: boolean;
  /** Уже в нужном состоянии (повторная пометка, проведение проведённого): выполнять нечего. */
  alreadyApplied?: boolean;
  /**
   * Построчная правка (PLAN2 PR 2): часть, операция, номер строки и построчные изменения для карточки. Сам план —
   * обычный patch с этой частью целиком, исполнение и досверка — общие.
   */
  lines?: {
    table: string;
    op: LinesOp;
    lineNumber?: number;
    changes: Array<Record<string, unknown>>;
  };
  /** Вид tool: вызов MCP-инструмента при confirm. */
  tool?: ToolCallPlan;
  /** Вид attachment: файл (без байтов — они в журнале операций отдельно), владелец — объект plan.id ресурса. */
  attachment?: AttachmentPlan;
  warnings: CallWarning[];
  notes: string[];
  /** Счета-фактуры, которые 1С проведёт или снимет с проведения вместе с документом. */
  postedTogether?: PostedTogether[];
}

export interface WriteResult {
  outcome: "applied" | "already_applied" | "incomplete" | "applied_with_conflict";
  resource: string;
  id?: string;
  posted?: boolean;
  deleted?: boolean;
  steps: Array<{ op: WriteOp; status: "done" | "failed" | "skipped"; error?: string }>;
  instruction?: string;
  data?: Record<string, unknown>;
  /** Путь результата, если это не `{ресурс}/{id}` (вложение — …/{id}/attachments/{fileId}). */
  location?: string;
  /** Записанные объекты, перечитанные коннектором по GUID после последнего шага (src/core/readback.ts). */
  verification?: WriteCheck;
}

const writableDb = (ctx: CoreContext) => !ctx.conn.behavior.readOnly && ctx.conn.cfg.writable === true;
const objectPath = (t: Target, id: string) => `${t.path}/${id}`;
const tagOf = (v: string | undefined) => v?.replace(/^W\//, "").replace(/^"|"$/g, "");

/** Текущее состояние объекта для проверок записи (extra — ещё реквизиты, если они есть у объекта этой базы). */
export async function currentState(
  ctx: CoreContext,
  t: Target,
  id: string,
  extra: readonly string[] = [],
): Promise<ODataEntity> {
  const fields = ["Ref_Key", "DataVersion", "Posted", "DeletionMark", "IsFolder", ...extra].filter(
    (f) => !t.props.size || t.props.has(f),
  );
  return readEntity(ctx, t, id, t.props.size ? fields : undefined);
}

function checkVersion(current: ODataEntity, ifMatch: string | undefined): void {
  if (!ifMatch) return;
  const tag = entityTag(current);
  if (tag && tagOf(tag) !== tagOf(ifMatch))
    throw new ProblemError({
      code: "version_mismatch",
      what: "Объект изменился после того, как вы его прочитали (If-Match не совпадает с текущей версией).",
      hint: "Перечитайте объект (GET) и повторите с новым ETag.",
      param: "If-Match",
      details: { currentVersion: tag },
      status: 412,
    });
}

/** Правка проведённого (100 ошибок на проде): 409 со шагами REST и альтернативой postedPolicy=repost (DECISIONS #6). */
export function postedConflict(
  t: { path: string },
  id: string,
  method: "PATCH" | "PUT" | "DELETE" | "POST",
  /** Подпуть правки строк («/lines/Услуги/2»): любой метод — правка документа, repost разрешён. */
  sub?: string,
): ProblemError {
  const obj = `${t.path}/${id}`;
  const markOnly = method === "DELETE" && !sub;
  return new ProblemError({
    code: "document_posted",
    what: "Документ проведён. Правка возможна после отмены проведения.",
    hint: markOnly
      ? "Сначала POST …/actions/unpost (отдельное согласие), затем DELETE."
      : "Шаги: unpost → изменение → post (каждый — своё согласие) или одна операция с ?postedPolicy=repost.",
    param: "id",
    details: {
      restSteps: [
        { method: "POST", path: `${obj}/actions/unpost` },
        { method, path: `${obj}${sub ?? ""}` },
        ...(markOnly ? [] : [{ method: "POST", path: `${obj}/actions/post` }]),
      ],
      ...(markOnly ? {} : { alternative: { query: "postedPolicy=repost" } }),
    },
    status: 409,
  });
}

function postedPolicyOf(raw: string | undefined): PostedPolicy {
  const policy = (raw ?? "reject").trim().toLowerCase();
  if (policy !== "reject" && policy !== "repost")
    throw new ProblemError({
      code: "invalid_value",
      what: `postedPolicy «${raw}» неизвестна.`,
      param: "postedPolicy",
      allowedValues: ["reject", "repost"],
      status: 422,
    });
  return policy;
}

/** Шаги правки: одна правка или (проведённый документ, postedPolicy=repost) отменить проведение → правка → провести. */
function editSteps(obj: string, change: WriteStep, repost: boolean): WriteStep[] {
  return repost
    ? [
        { op: "unpost", method: "POST", path: `${obj}/actions/unpost`, title: "Отменить проведение" },
        change,
        { op: "post", method: "POST", path: `${obj}/actions/post`, title: "Провести снова" },
      ]
    : [change];
}

const REPOST_NOTE =
  "Документ проведён: одна операция из трёх шагов (отменить проведение → изменить → провести). Документ временно будет непроведён.";

/**
 * Колонки-суммы расчётных частей зарплаты: их заполняет только 1С («Рассчитать», план §11 п.1). С учётом регистра:
 * без него «СО» ловил «Сотрудник_Key», и строку расчётной части нельзя было поправить даже без сумм.
 */
const CALCULATED_COLUMN =
  /^(Результат|Сумма|Налог|ИПН|ОПВ|ОППВ|ОПВР|СО|СН|ВОСМС|ООСМС|ЕП|Вычет|База|Начислено|Удержано|КВыплате)/;

function checkCalculated(t: Target, tables: Record<string, Array<Record<string, unknown>>>): void {
  for (const table of t.r.calculatedTables ?? []) {
    const rows = tables[table];
    if (!rows) continue;
    const cols = [
      ...new Set(rows.flatMap((row) => Object.keys(row).filter((c) => CALCULATED_COLUMN.test(c)))),
    ];
    if (cols.length)
      throw new ProblemError({
        code: "calculated_by_1c",
        what: `${table}: колонки ${cols.join(", ")} рассчитывает 1С — API суммы зарплаты и налогов не записывает и не считает.`,
        hint: "Передайте строки без сумм и выполните расчёт в 1С (действие calculate — onec-calc).",
        param: `tables.${table}`,
        allowedValues: cols,
        details: { useEndpoint: `${t.path}/{id}/actions/calculate` },
        status: 422,
      });
  }
}

/** Ресурсы, где запись может зачесть аванс в счёт долга (план §11 п.2). */
const OFFSET_RESOURCES = new Set(["debt-adjustments", "manual-entries"]);
const OFFSET_KIND = /зач[её]т\S*аванс|аванс\S*зач[её]т/i;
const DEBIT_KEY = /^(сч[её]тдт|сч[её]тдебета|дт|debit|debitaccount|accountdr)(_key)?$/i;
const CREDIT_KEY = /^(сч[её]ткт|сч[её]ткредита|кт|credit|creditaccount|accountcr)(_key)?$/i;

/** Признак зачёта аванса в теле записи: вид операции «зачёт аванса» или строка Дт 3510 Кт 1210 (коды счетов). */
function looksLikeAdvanceOffset(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(looksLikeAdvanceOffset);
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  const code = (re: RegExp) => {
    const key = Object.keys(row).find((k) => re.test(k));
    const v = key === undefined ? undefined : row[key];
    return typeof v === "string" || typeof v === "number" ? String(v) : "";
  };
  if (code(DEBIT_KEY).startsWith("3510") && code(CREDIT_KEY).startsWith("1210")) return true;
  for (const [k, v] of Object.entries(row)) {
    if (/^(видоперации|operationkind)$/i.test(k) && typeof v === "string" && OFFSET_KIND.test(v)) return true;
    if (v && typeof v === "object" && looksLikeAdvanceOffset(v)) return true;
  }
  return false;
}

/**
 * Зачёт аванса (Дт 3510 Кт 1210) — только по явному решению (план §11 п.2): без offsetAdvance: true — 422, с ним —
 * предупреждение в предпросмотре. Автозачёта API не делает. Флаг из тела убирается до маппинга полей.
 */
function advanceOffset(r: ResourceDef, input: Record<string, unknown>): CallWarning[] {
  if (!OFFSET_RESOURCES.has(r.name)) return [];
  const flag = input.offsetAdvance;
  delete input.offsetAdvance;
  if (!looksLikeAdvanceOffset(input)) return [];
  if (flag !== true)
    throw new ProblemError({
      code: "offset_requires_consent",
      what: "Похоже на зачёт аванса (Дт 3510 Кт 1210): автозачёта нет, долг 1210 и аванс 3510 учитываются раздельно.",
      hint: "Если зачёт действительно нужен, передайте в теле offsetAdvance: true — предпросмотр покажет отдельное предупреждение.",
      param: "offsetAdvance",
      status: 422,
    });
  return [
    {
      code: "advance_offset",
      param: "offsetAdvance",
      detail:
        "Запись зачитывает аванс полученный (3510) в счёт долга покупателя (1210) — по явному решению (offsetAdvance: true). Проверьте суммы перед подтверждением.",
    },
  ];
}

/**
 * Номера строк табличных частей. 1С на строку без LineNumber отвечает 500 «внутренняя ошибка OData» (живой прогон на
 * Aru Market, 16.12.2026: тот же POST со строкой «Услуги» без номера — 500, с "1" — 201). Номера — "1", "2", … по
 * порядку массива, как normalizeTables у write.document.create_document; табличная часть записывается целиком, поэтому
 * присланный номер порядок не задаёт: расхождение перенумеровывается с предупреждением lines_renumbered.
 */
function numberLines(tables: Record<string, Array<Record<string, unknown>>>): CallWarning[] {
  const warnings: CallWarning[] = [];
  for (const [name, rows] of Object.entries(tables)) {
    const renumbered = rows.some(
      (row, i) => row.LineNumber != null && String(row.LineNumber) !== String(i + 1),
    );
    tables[name] = rows.map((row, i) => ({ ...row, LineNumber: String(i + 1) }));
    if (renumbered)
      warnings.push({
        code: "lines_renumbered",
        param: `tables.${name}`,
        detail: `${name}: номера строк проставлены по порядку строк (1…${rows.length}); присланные LineNumber с ним не совпадали.`,
      });
  }
  return warnings;
}

function payloadOf(body: { fields: Record<string, unknown>; tables: Record<string, unknown[]> }) {
  return { ...body.fields, ...body.tables };
}

function plainBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new ProblemError({
      code: "malformed_request",
      what: "Тело запроса — JSON-объект с полями.",
      status: 400,
    });
  return body as Record<string, unknown>;
}

/** Системное булево Posted в $metadata (живые базы КЗ: Edm.Boolean у всех видов документов). */
function booleanPosted(em: EntityMeta | undefined): boolean {
  return em?.properties.some((p) => p.name === "Posted" && p.type === "Edm.Boolean") ?? false;
}

/** У REST и MCP одна проверка сумм. У перепроведения проверяем результат правки до отмены проведения. */
function assertPayrollPosting(entitySet: string, current: ODataEntity, patch?: Row): void {
  if (!PAYROLL_SUM_SETS.has(entitySet)) return;
  const refusal = payrollPostRefusal(entitySet, patch ? { ...current, ...patch } : current);
  if (refusal)
    throw new ProblemError({
      code: "payroll_amounts_missing",
      what: refusal,
      status: 422,
    });
}

/** Для пустого расчётного документа не полагаемся на настройку проведения по умолчанию в базе. */
function assertUnpostedPayrollDraft(entitySet: string, payload: Row): void {
  if (payload.Posted !== false && PAYROLL_SUM_SETS.has(entitySet) && payrollPostRefusal(entitySet, payload))
    throw new ProblemError({
      code: "unposted_draft_unavailable",
      what: "Не удалось подтвердить создание непроведённого черновика. Проверьте поле проведения в схеме документа.",
      status: 422,
    });
}

/** Образец создания: id документа и его вид (по умолчанию — вид создаваемого). */
function sampleSource(t: Target, ref: unknown, set: unknown): { ref: string; set: string } | undefined {
  if (ref === undefined || ref === null || ref === "") return undefined;
  const wrong = (param: string, what: string): ProblemError =>
    new ProblemError({ code: "invalid_value", what, param, status: 422 });
  const id = guidValue(ref);
  const kind = set === undefined || set === null || set === "" ? t.entitySet : String(set);
  if (t.r.kind !== "document") throw wrong("sampleRef", "Образец применим только к документам.");
  if (!id) throw wrong("sampleRef", "sampleRef — GUID документа-образца.");
  if (!/^Document_[\p{L}\p{N}_]+$/u.test(kind))
    throw wrong("sampleEntitySet", `sampleEntitySet должен быть документом (Document_…), получено: ${kind}.`);
  return { ref: id, set: kind };
}

async function applySample(
  conn: Connection,
  t: Target,
  mapped: { fields: Record<string, unknown>; tables: Record<string, Array<Record<string, unknown>>> },
  source: { ref: string; set: string },
): Promise<{ notes: string[]; docs: Row[] }> {
  if (!t.em) return { notes: [], docs: [] };
  const sample = await documentAhead(conn, source.set, source.ref)();
  assertSample(sample);
  const filled = fillFromSample(await conn.getMetadata(), t.em, payloadOf(mapped), sample);
  assignPayload(mapped, filled.payload);
  return { notes: sampleNotes(sample, filled), docs: [sample as Row] };
}

/** Дополненные реквизиты — обратно в шапку и таблицы. */
function assignPayload(
  mapped: { fields: Record<string, unknown>; tables: Record<string, Array<Record<string, unknown>>> },
  payload: Row,
): void {
  for (const [key, value] of Object.entries(payload))
    if (Object.hasOwn(mapped.tables, key)) mapped.tables[key] = value as Array<Record<string, unknown>>;
    else mapped.fields[key] = value;
}

/**
 * Учёт, который форма 1С ставит сама, а запись через OData — нет: счёт и аналитика НУ по бухгалтерским, тип аналитики
 * по счёту. Заполненное не меняется. docs — документы, чья учётная политика важнее общего соответствия счетов. before —
 * документ до правки: правка чужого поля налоговый учёт не дополняет.
 */
async function fillAccounting(
  conn: Connection,
  t: Target,
  mapped: { fields: Record<string, unknown>; tables: Record<string, Array<Record<string, unknown>>> },
  docs: readonly Row[] = [],
  before?: () => Promise<Row>,
): Promise<string[]> {
  if (!t.em || t.r.kind !== "document") return [];
  const tax = await fillTaxAccounting(conn, t.em, payloadOf(mapped), docs, before);
  const typed = await fillCompositeTypes(conn, t.em, tax.payload);
  assignPayload(mapped, typed.payload);
  return [...tax.notes, ...typed.unresolved];
}

/** POST коллекции: черновик (документ никогда не проводится при создании). */
export async function prepareCreate(ctx: CoreContext, name: string, body: unknown): Promise<WritePlan> {
  const { value, warnings } = await collectWarnings(async () => {
    const t = await target(ctx, name, "create");
    const { sampleRef, sampleEntitySet, ...input } = plainBody(body);
    const sampleOf = sampleSource(t, sampleRef, sampleEntitySet);
    const offset = advanceOffset(t.r, input);
    const orgField = firstPresent(["Организация_Key"], t.props);
    const hasOrg = Object.keys(input).some((k) =>
      ["organization", "организация", "организация_key", "organizationref"].includes(k.toLowerCase()),
    );
    let orgNote: string | undefined;
    if (orgField && t.props.size && !hasOrg && t.r.name !== "organizations") {
      const org = await requestOrganization(ctx.conn, { header: ctx.organizationHeader, required: true });
      input.organization = org.organization!.ref;
      orgNote = `Организация: ${org.organization!.name} (${org.source === "header" ? "X-Organization" : "единственная в базе"}).`;
    }
    const mapped = await toOnec(ctx.conn, t.r, t.entitySet, input, { editing: false, costs: "return" });
    // Текст в реквизите-ссылке (ДоговорКонтрагента_Key: "б/н") и id договора не из этой базы — 422 с вариантами,
    // в 1С не уходят; договор сам не подбирается.
    await assertReferenceValues(ctx.conn, t.entitySet, payloadOf(mapped));
    await assertContractExists(ctx.conn, t.entitySet, mapped.fields);
    // Образец — то же правило, что у write.document.create_document: пустые счета, субконто, виды НДС.
    const sampled = sampleOf ? await applySample(ctx.conn, t, mapped, sampleOf) : { notes: [], docs: [] };
    // Статья затрат и подразделение по смыслу — после образца: счёт строки мог прийти из него.
    if (mapped.costs)
      await placeAllCosts(
        ctx.conn,
        t,
        mapped.tables,
        mapped.costs,
        guidValue(mapped.fields.Контрагент_Key) ?? undefined,
      );
    const accountingNotes = await fillAccounting(ctx.conn, t, mapped, sampled.docs);
    // Шапка с курсом взаиморасчётов: валюта из проверенного договора (не дефолт базы) — до плана и подписи.
    const unitNotes = await fillDocumentUnits(ctx.conn, t.entitySet, mapped);
    const supplierNotes = await fillPoaSupplier(ctx.conn, t.entitySet, mapped.fields);
    supplierNotes.push(...(await fillPoaTerm(ctx.conn, t.entitySet, mapped.fields)));
    const purchaseCurrency = await ensureHeaderCurrency(ctx.conn, t.entitySet, mapped.fields);
    mapped.fields = purchaseCurrency.payload;
    checkCalculated(t, mapped.tables);
    const rules = additionalCostsRule({
      r: t.r,
      props: t.props,
      create: true,
      header: mapped.fields,
      rows: (mapped.tables.Товары as Row[] | undefined) ?? [],
    });
    const similar = t.r.uniqueName ? await checkUniqueName(ctx, t, mapped.fields) : [];
    let settlementNotes: string[] = [];
    if (t.em && Object.keys(mapped.tables).length) {
      const rates = await fillSettlementRates(ctx.conn, t.em, { ...mapped.fields, ...mapped.tables });
      for (const tbl of Object.keys(mapped.tables)) {
        const rows = rates.payload[tbl];
        if (Array.isArray(rows)) mapped.tables[tbl] = rows;
      }
      settlementNotes = rates.notes;
    }
    const lines = numberLines(mapped.tables);
    const payload = payloadOf(mapped);
    // Время документа задаём независимо от точности отдельного поля выписки.
    if (t.r.kind === "document") {
      const present = payload.Date;
      if (typeof present === "string" && present.trim()) payload.Date = docDate(present);
      const attrs = isPlainRow(input.attributes) ? input.attributes : {};
      applyStatementDate(t.entitySet, payload, {
        date: present,
        statement: input.ДатаВыписки ?? attrs.ДатаВыписки,
      });
    }
    // Черновик по умолчанию: клиентский Posted отклоняется в toOnec, а сервер явно несёт false — и в плане,
    // и в POST. Без него проведение зависело бы от настроек 1С. Только документы с системным булевым Posted
    // в $metadata; справочники, регистры и правки не трогаем.
    if (t.r.kind === "document" && booleanPosted(t.em)) payload.Posted = false;
    assertUnpostedPayrollDraft(t.entitySet, payload);
    // Банковская сверка — до подписания готового плана (как в старом write.ts и
    // OData-клиенте): конфликт сумм — штатный 422 уже на предпросмотре (зелёной
    // карточки 202 не будет, confirm подтверждать нечего, в 1С — ноль POST),
    // с указанием строки из assert (РасшифровкаПлатежа[N].СуммаВзаиморасчетов).
    await assertBankDocumentAmounts(t.entitySet, payload, (path) => ctx.conn.client.getEntity(path));
    const notes = [
      ...rules,
      ...sampled.notes,
      ...accountingNotes,
      ...settlementNotes,
      ...unitNotes,
      ...purchaseCurrency.notes,
      ...supplierNotes,
      ...(purchaseCurrency.mismatch ? [purchaseCurrency.mismatch] : []),
      ...(purchaseCurrency.rateMismatch ? [purchaseCurrency.rateMismatch] : []),
      ...(orgNote ? [orgNote] : []),
      ...(t.r.kind === "document"
        ? ["Документ создаётся непроведённым; проведение — отдельное действие post."]
        : []),
      ...(t.r.createPreviewOnly
        ? [
            `Создание отключено до диагностики ошибок (DECISIONS #11): только предпросмотр. Используйте ${t.r.useInstead}.`,
          ]
        : []),
    ];
    return {
      kind: "create" as const,
      resource: t.r.name,
      path: t.path,
      entitySet: t.entitySet,
      payload,
      steps: [{ op: "create" as const, method: "POST", path: t.path, title: `Создать: ${t.r.title}` }],
      writable: writableDb(ctx),
      ...(t.r.createPreviewOnly ? { previewOnly: true } : {}),
      warnings: [
        ...t.warnings,
        ...offset,
        ...mapped.warnings,
        ...lines,
        ...similar,
        ...(purchaseCurrency.mismatch
          ? [{ code: "currency_differs", param: "ВалютаДокумента_Key", detail: purchaseCurrency.mismatch }]
          : []),
        ...(purchaseCurrency.rateMismatch
          ? [{ code: "rate_differs", param: "КурсВзаиморасчетов", detail: purchaseCurrency.rateMismatch }]
          : []),
      ],
      notes,
    };
  });
  return { ...value, warnings: [...value.warnings, ...warnings] };
}

/**
 * Дубль по наименованию и коду при создании (ресурс с `uniqueName`, PLAN2 PR 7) — та же проверка, что у профильного
 * MCP-инструмента (write.catalog.create_security): найден — 422 invalid_input с Ref_Key существующего, похожие —
 * предупреждение similar_names.
 */
async function checkUniqueName(ctx: CoreContext, t: Target, fields: Row): Promise<CallWarning[]> {
  const name = typeof fields.Description === "string" ? fields.Description.trim() : "";
  if (!name)
    throw new ProblemError({
      code: "missing_fields",
      what: `${t.r.title}: нужно наименование (name) — по нему проверяется дубль.`,
      param: "name",
      allowedValues: ["Description"],
      details: { missing: ["Description"] },
      status: 422,
    });
  const code = typeof fields.Code === "string" && fields.Code.trim() ? fields.Code.trim() : undefined;
  try {
    const similar = await checkNewCatalogName(ctx.conn, t.entitySet, [name], {
      fullName: t.props.has("НаименованиеПолное"),
      code,
      select: ["Code", "DeletionMark"],
    });
    return similar.length
      ? [
          {
            code: "similar_names",
            param: "name",
            detail: `Похожие элементы: ${similar
              .slice(0, 10)
              .map((r) => String(r.Description))
              .join(", ")} — проверьте, что нужен новый.`,
          },
        ]
      : [];
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    throw new ProblemError({
      code: "invalid_input",
      what: e.message,
      hint: `Используйте существующий элемент (GET ${t.path}/{id}) или другое наименование.`,
      param: "name",
      status: 422,
    });
  }
}

export type PostedPolicy = "reject" | "repost";

/**
 * PUT (replace — все записываемые поля и табличные части, иначе 422 missing_fields; If-Match обязателен — 428)
 * и PATCH (merge по шапке; указанная табличная часть — новый список строк, а колонки, не названные в строке документа,
 * остаются прежними). Проведённый документ — 409
 * document_posted, если не postedPolicy=repost: тогда одна операция из трёх шагов (unpost → изменение → post).
 */
export async function prepareUpdate(
  ctx: CoreContext,
  name: string,
  id: string,
  body: unknown,
  opts: { mode: "replace" | "patch"; ifMatch?: string | undefined; postedPolicy?: string | undefined },
): Promise<WritePlan> {
  const { value, warnings } = await collectWarnings(async () => {
    const t = await target(ctx, name, opts.mode);
    const input = { ...plainBody(body) };
    const offset = advanceOffset(t.r, input);
    const policy = postedPolicyOf(opts.postedPolicy);
    if (opts.mode === "replace" && !opts.ifMatch)
      throw new ProblemError({
        code: "precondition_required",
        what: "PUT заменяет объект целиком — нужен заголовок If-Match с ETag из GET.",
        hint: "Для частичной правки — PATCH (If-Match необязателен).",
        param: "If-Match",
        status: 428,
      });
    // Строки правки дополняются прежними: шапка, строки и версия — из одного чтения.
    const withRows =
      opts.mode === "patch" &&
      t.r.kind === "document" &&
      [input, input.tables].some((v) => isPlainRow(v) && Object.values(v).some(Array.isArray));
    const complete = withRows || (policy === "repost" && PAYROLL_SUM_SETS.has(t.entitySet));
    const current = complete
      ? await readEntity(ctx, t, id)
      : await currentState(ctx, t, id, t.entitySet === POA_DOCUMENT ? POA_SUPPLIER_FIELDS : []);
    const guid = String(guidValue(current.Ref_Key) ?? requireGuid(id));
    checkVersion(current, opts.ifMatch);
    const posted = current.Posted === true;
    if (posted && policy !== "repost")
      throw postedConflict(t, guid, opts.mode === "replace" ? "PUT" : "PATCH");
    const mapped = await toOnec(ctx.conn, t.r, t.entitySet, input, { editing: true });
    await assertReferenceValues(ctx.conn, t.entitySet, payloadOf(mapped), current);
    await assertContractExists(ctx.conn, t.entitySet, mapped.fields, current);
    if (opts.mode === "replace" && t.props.size) {
      const given = new Set([...Object.keys(mapped.fields), ...Object.keys(mapped.tables)]);
      const collections = collectionProps(t.em);
      const missing = [...t.props].filter(
        (p) =>
          !p.endsWith("_Type") &&
          !SERVICE_WRITE.has(p) &&
          !given.has(p) &&
          !(p.endsWith("_Key") && given.has(p.slice(0, -4))) &&
          !given.has(`${p}_Key`),
      );
      const missingTables = missing.filter((p) => collections.includes(p));
      if (missing.length)
        throw new ProblemError({
          code: "missing_fields",
          what: `PUT передаёт объект целиком: не хватает ${missing.length} полей${missingTables.length ? ` (в т.ч. табличных частей ${missingTables.join(", ")})` : ""}.`,
          hint: "Пустую табличную часть передайте явно как []. Для частичной правки — PATCH.",
          param: "body",
          allowedValues: missing,
          details: { missing },
          status: 422,
        });
    }
    if (!Object.keys(mapped.fields).length && !Object.keys(mapped.tables).length)
      throw new ProblemError({
        code: "invalid_value",
        what: "Нет полей для изменения.",
        param: "body",
        status: 422,
      });
    checkCalculated(t, mapped.tables);
    const supplierNotes = await fillPoaSupplier(ctx.conn, t.entitySet, mapped.fields, current);
    const wholeDocument = async (): Promise<Row> => (complete ? current : readEntity(ctx, t, guid));
    const keptNotes = withRows ? keepRowColumns(mapped.tables, current) : [];
    const accountingNotes = await fillAccounting(ctx.conn, t, mapped, [], wholeDocument);
    // Доп. расходы (PLAN2 PR 7): сумма шапки и распределение строк — после правки, с текущим документом.
    let rules: string[] = [];
    const given = { ...mapped.fields, ...mapped.tables };
    if (additionalCostsTouched(t.r, given)) {
      const whole = await wholeDocument();
      const rows = mapped.tables.Товары ?? whole.Товары;
      rules = additionalCostsRule({
        r: t.r,
        props: t.props,
        create: false,
        header: { ...whole, ...mapped.fields },
        rows: Array.isArray(rows) ? (rows as Row[]) : undefined,
      });
    }
    // Расшифровка (KZT/KZT 1/1): только изменяемые строки присланных частей с курсом,
    // отсутствующие части, другие таблицы, пустые техстроки и обмен не трогаем.
    const settlementNotes: string[] = [];
    if (t.em && Object.keys(mapped.tables).length && opts.mode === "patch") {
      const candidates: string[] = [];
      for (const table of Object.keys(mapped.tables)) {
        if (await settlementTableHasRate(ctx, t.entitySet, table)) candidates.push(table);
      }
      if (candidates.length) {
        const whole = await wholeDocument();
        const headerBase = headerOnly({ ...whole, ...mapped.fields });
        if (!isOwnCurrencyExchange(headerBase["ВидОперации"])) {
          for (const table of candidates) {
            const newRows = (mapped.tables[table] ?? []) as Row[];
            if (!newRows.length) continue;
            const oldRows = (Array.isArray(whole[table]) ? (whole[table] as unknown[]) : []).filter(
              isPlainRow,
            ) as Row[];
            const indices = changedRowIndices(oldRows, newRows);
            if (!indices.length) continue;
            if (!indices.some((i) => settlementAmountOf(newRows[i]!) > 0)) continue;
            // Авто-сумма — только внутри общего метода при доказанной паре KZT/KZT:
            // прежние строки тех же номеров уходят контекстом, чужие номера не трогаем.
            const filled = await fillSettlementActiveLines(
              ctx.conn,
              t.em,
              headerBase,
              table,
              indices.map((i) => ({ ...newRows[i]! })),
              indices.map((i) => i + 1),
              { prevRows: indices.map((i) => oldRows[i]), prevHeader: headerOnly(whole) },
            );
            for (let k = 0; k < indices.length; k++) newRows[indices[k]!] = filled.rows[k]!;
            mapped.tables[table] = newRows;
            settlementNotes.push(...filled.notes);
          }
        }
      }
    }
    const lines = numberLines(mapped.tables);
    const obj = objectPath(t, guid);
    const change: WriteStep = { op: "patch", method: "PATCH", path: obj, title: "Изменить поля" };
    const repost = posted && policy === "repost";
    if (repost) assertPayrollPosting(t.entitySet, current, payloadOf(mapped));
    return {
      kind: opts.mode,
      resource: t.r.name,
      path: t.path,
      entitySet: t.entitySet,
      id: guid,
      payload: payloadOf(mapped),
      steps: editSteps(obj, change, repost),
      ...(entityTag(current) ? { basisVersion: entityTag(current)! } : {}),
      ...(opts.ifMatch ? { ifMatch: opts.ifMatch } : {}),
      posted,
      writable: writableDb(ctx),
      warnings: [...t.warnings, ...offset, ...mapped.warnings, ...lines],
      notes: [
        ...rules,
        ...keptNotes,
        ...accountingNotes,
        ...settlementNotes,
        ...supplierNotes,
        ...(repost ? [REPOST_NOTE] : []),
      ],
    };
  });
  return { ...value, warnings: [...value.warnings, ...warnings] };
}

// ─── Построчная правка табличных частей (PLAN2 PR 2) ─────────────────────────────────────────────────────────────

/** add — POST …/lines/{table}; update — PATCH …/{n}; delete — DELETE …/{n}; replace — PUT …/lines/{table}. */
export type LinesOp = "add" | "update" | "delete" | "replace";

export interface LinesSpec {
  table: string;
  op: LinesOp;
  /** Номер строки из пути (1…n) — у update и delete. */
  lineNumber?: string | undefined;
}

type Row = Record<string, unknown>;

/** Равенство значений для карточки и досверки: пустые — равны, числа — по значению, ссылки — без регистра и скобок. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === undefined || a === null || a === "") && (b === undefined || b === null || b === "")) return true;
  const ga = guidValue(a);
  const gb = guidValue(b);
  if (ga && gb) return ga === gb;
  const na = Number(a);
  const nb = Number(b);
  if (typeof a !== "boolean" && typeof b !== "boolean" && a !== "" && b !== "" && !isNaN(na) && !isNaN(nb))
    return na === nb;
  return String(a) === String(b);
}

/** Колонки, от которых зависят суммы строки: их правка без присланных сумм — 422 (DECISIONS2 #4, как keepRowColumns). */
const AMOUNT_INPUT = /^(Цена|Количество|СтавкаНДС|Скидк|Наценк|Коэффициент|Номенклатура|Сумма)/;
/** Суммы строки, которые присылает клиент: коннектор их не считает. СуммаСНДС — если такая колонка у части есть. */
const ROW_AMOUNTS = ["Сумма", "СуммаНДС", "СуммаСНДС"];
/** Части, из строк которых складывается СуммаДокумента (как odata/document-totals.ts). */
const DETAIL_TABLES = ["Товары", "Услуги", "ОсновныеСредства", "НематериальныеАктивы"];
/** Служебные колонки строки из ответа 1С: в запись не идут (номер проставляется заново, Ref_Key — ссылка документа). */
const serviceColumn = (k: string) => k === "LineNumber" || k === "Ref_Key" || k.includes("@");
const LINE_NUMBER_KEYS = new Set(["LineNumber", "lineNumber", "line_number"]);

const cleanRow = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).filter(([k]) => !serviceColumn(k)));
const baseColumn = (k: string) => k.replace(/_(Key|Type)$/, "");

/** Курс взаиморасчётов в строках расшифровки: общий метод — только изменённые активные строки. */
const SETTLEMENT_RATE = "КурсВзаиморасчетов";

const settlementAmountOf = (row: Row): number => Number(row["СуммаПлатежа"] ?? row["Сумма"] ?? 0);

const headerOnly = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).filter(([, v]) => !Array.isArray(v)));

/** У части есть колонка курса взаиморасчётов — только такие части доводит общий метод. */
async function settlementTableHasRate(ctx: CoreContext, entitySet: string, table: string): Promise<boolean> {
  const meta = await ctx.conn.getMetadata();
  const em = meta.entities.get(entitySet);
  const type = em?.properties.find((p) => p.name === table)?.type ?? "";
  const rowSet = /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(type)?.[1] ?? `${entitySet}_${table}`;
  return (meta.entities.get(rowSet)?.properties ?? []).some((p) => p.name === SETTLEMENT_RATE);
}

/** Индексы строк новой части, отличающихся от старых (без служебных колонок). */
function changedRowIndices(oldRows: Row[], newRows: Row[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < newRows.length; i++) {
    const prev = oldRows[i];
    const next = newRows[i]!;
    if (!prev || !isPlainRow(next)) {
      out.push(i);
      continue;
    }
    const a = cleanRow(prev);
    const b = cleanRow(next);
    let diff = false;
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (k.endsWith("_Type")) continue;
      if (!sameValue(a[k], b[k])) {
        diff = true;
        break;
      }
    }
    if (diff) out.push(i);
  }
  return out;
}

/** Имя табличной части из пути: имя 1С; английское (services, goods) и регистр — с предупреждением. */
function tableOf(t: Target, given: string): { table: string; warnings: CallWarning[] } {
  const collections = collectionProps(t.em);
  if (!t.props.size || collections.includes(given)) return { table: given, warnings: [] };
  const fixed =
    (TABLES_FROM[given] && collections.includes(TABLES_FROM[given]) ? TABLES_FROM[given] : undefined) ??
    collections.find((c) => c.toLowerCase() === given.toLowerCase());
  if (fixed)
    return {
      table: fixed,
      warnings: [
        {
          code: "autocorrected",
          level: "info",
          param: "table",
          from: given,
          to: fixed,
          detail: `Табличная часть «${given}» принята как «${fixed}».`,
        },
      ],
    };
  throw new ProblemError({
    code: "resource_unknown",
    what: `У ${t.entitySet} нет табличной части «${given}».`,
    hint: `Части объекта — GET ${t.path}/{id}/lines.`,
    param: "table",
    allowedValues: collections,
    status: 404,
  });
}

/** Колонки строки части по $metadata (тип строки Collection(StandardODATA.X_RowType)); нет метаданных — пусто. */
async function rowColumns(ctx: CoreContext, t: Target, table: string): Promise<Set<string>> {
  const rm = (await ctx.conn.getMetadata()).entities.get(rowSetName(t, table));
  return new Set((rm?.properties ?? []).map((p) => p.name));
}

/** Номер строки из пути: целое ≥ 1, иначе 422. */
function lineNumberOf(raw: string | undefined): number {
  const n = Number(raw);
  if (!raw || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(n))
    throw new ProblemError({
      code: "invalid_value",
      what: `Номер строки — целое от 1, получено «${raw ?? ""}».`,
      param: "lineNumber",
      status: 422,
    });
  return n;
}

/** Номер строки в теле: допускается только совпадающий с позицией (номер задаёт путь, не тело). */
function dropLineNumber(row: Row, expected: number | undefined, table: string): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (!LINE_NUMBER_KEYS.has(k)) {
      out[k] = v;
      continue;
    }
    if (expected === undefined || String(v) !== String(expected))
      throw new ProblemError({
        code: "invalid_value",
        what: `${table}: номер строки задаёт путь${expected === undefined ? "" : ` (строка ${expected})`}, а в теле — «${String(v)}».`,
        hint: "Уберите LineNumber из тела: добавление — POST …/lines/{table}, правка — PATCH …/lines/{table}/{n}.",
        param: k,
        status: 422,
      });
  }
  return out;
}

/**
 * Правка строки (merge-patch): присланные колонки поверх прежних; субконто сменённого счёта и тип заменённого составного
 * поля не переносятся. Налоговый учёт следует за бухгалтерским: сменили счёт БУ — прежний счёт НУ и его аналитика не
 * остаются, сменили статью — в НУ она же.
 */
function mergeRow(prev: Row, patch: Row): Row {
  const kept: Row = {};
  for (const k of Object.keys(prev)) {
    const field = k.replace(/_Type$/, "");
    if (
      serviceColumn(k) ||
      Object.hasOwn(patch, k) ||
      (field !== k && Object.hasOwn(patch, field)) ||
      changedSlotAccount(k, prev as ODataEntity, patch as ODataEntity)
    )
      continue;
    const source = taxSource(prev, patch, field);
    if (source) kept[k] = source[k];
  }
  return { ...kept, ...patch };
}

const shown = (v: unknown): string => (v === undefined || v === null || v === "" ? "—" : String(v));

/** Изменённые ячейки строки: [{table, line, field, from, to, text}]. Типы составных полей — вместе со значением. */
function cellChanges(table: string, line: number, from: Row | undefined, to: Row): Row[] {
  const fields = [...new Set([...Object.keys(from ?? {}), ...Object.keys(to)])].filter(
    (k) => !serviceColumn(k) && !k.endsWith("_Type"),
  );
  return fields
    .filter((k) => !sameValue(from?.[k], to[k]))
    .map((k) => ({
      table,
      line,
      field: k,
      from: from?.[k] ?? null,
      to: to[k] ?? null,
      text: `${table}, строка ${line}: ${k} ${shown(from?.[k])} → ${shown(to[k])}`,
    }));
}

/** Чем новый список строк отличается от прежнего: изменённые ячейки, новые и удаляемые строки. */
export function rowChanges(table: string, old: Row[], rows: Row[]): Row[] {
  const changes = rows.flatMap((row, i) =>
    i < old.length
      ? cellChanges(table, i + 1, cleanRow(old[i]!), cleanRow(row))
      : [
          {
            table,
            line: i + 1,
            added: true,
            row: cleanRow(row),
            text: `${table}: строка ${i + 1} новая`,
          },
        ],
  );
  for (let i = rows.length; i < old.length; i++)
    changes.push({
      table,
      line: i + 1,
      deleted: true,
      row: cleanRow(old[i]!),
      text: `${table}: строки ${i + 1} больше не будет`,
    });
  return changes;
}

/**
 * Суммы строки (DECISIONS2 #4): меняются цена, количество, ставка, скидка, номенклатура или сама сумма — клиент
 * присылает Сумма и СуммаНДС (и СуммаСНДС, если она у части есть) в той же строке, иначе 422 missing_fields.
 * Коннектор суммы и НДС не считает и прежние не переносит.
 */
function requireAmounts(
  table: string,
  line: number,
  row: Row,
  prev: Row | undefined,
  columns: string[],
): void {
  if (!columns.length) return;
  const changed = Object.keys(row).filter(
    (k) =>
      !k.endsWith("_Type") &&
      AMOUNT_INPUT.test(baseColumn(k)) &&
      (prev ? !sameValue(prev[k], row[k]) : !sameValue(row[k], undefined)),
  );
  if (!changed.length) return;
  const missing = columns.filter((c) => !Object.hasOwn(row, c));
  if (missing.length)
    throw new ProblemError({
      code: "missing_fields",
      what: `${table}, строка ${line}: ${prev ? "меняются" : "заданы"} ${changed.map(baseColumn).join(", ")} — нужны и суммы строки: ${missing.join(", ")}. Коннектор суммы и НДС строки не считает.`,
      hint: "Передайте в той же строке Сумма и СуммаНДС, рассчитанные как в форме 1С (по ставке НДС строки), и повторите предпросмотр.",
      param: `lines.${table}`,
      allowedValues: missing,
      details: { missing },
      status: 422,
    });
}

/**
 * СуммаДокумента после правки строк — сумма присланных сумм строк (+ НДС, если он не включён в сумму), как
 * odata/document-totals.ts. Ставку и НДС коннектор не считает; режим неизвестен или сумма строки не число — не трогаем.
 */
function documentTotalAfter(current: Row, table: string, rows: Row[]): number | undefined {
  if (!DETAIL_TABLES.includes(table) || !Object.hasOwn(current, "СуммаДокумента")) return undefined;
  if (typeof current.СуммаВключаетНДС !== "boolean") return undefined;
  const command: Row = { СуммаВключаетНДС: current.СуммаВключаетНДС };
  for (const name of DETAIL_TABLES) {
    const value = name === table ? rows : current[name];
    if (Array.isArray(value)) command[name] = value;
  }
  // У пустых частей итог — 0 (documentAmounts без строк итога не даёт).
  if (DETAIL_TABLES.every((n) => !Array.isArray(command[n]) || !(command[n] as unknown[]).length)) return 0;
  return documentAmounts(command as ODataEntity).totals?.total;
}

/**
 * Построчная правка табличной части (PLAN2 PR 2): POST …/lines/{table} — строка в конец, PATCH …/{n} — merge-patch
 * строки, DELETE …/{n} — удалить (остальные перенумеровываются), PUT …/lines/{table} — заменить часть ({rows: […]}).
 * Под капотом — чтение части целиком, изменение и обычный план patch с этой частью (номера 1…n): confirm, журнал,
 * досверка, 409/412/repost — общие. Суммы строк присылает клиент (DECISIONS2 #4).
 */
export async function prepareLines(
  ctx: CoreContext,
  name: string,
  id: string,
  spec: LinesSpec,
  body: unknown,
  opts: { ifMatch?: string | undefined; postedPolicy?: string | undefined } = {},
): Promise<WritePlan> {
  const { value, warnings } = await collectWarnings(async () => {
    const t = await target(ctx, name, "patch");
    const policy = postedPolicyOf(opts.postedPolicy);
    const { table, warnings: tableWarnings } = tableOf(t, spec.table);
    const position = spec.op === "update" || spec.op === "delete" ? lineNumberOf(spec.lineNumber) : undefined;
    const input: Row = spec.op === "delete" ? {} : { ...plainBody(body) };
    const offset = advanceOffset(t.r, input);
    let given: Row[] = [];
    if (spec.op === "replace") {
      const extra = Object.keys(input).filter((k) => k !== "rows");
      if (extra.length || !Array.isArray(input.rows) || !input.rows.every(isPlainRow))
        throw new ProblemError({
          code: "invalid_value",
          what: `PUT …/lines/${table}: тело — {"rows": [строки]} (часть заменяется целиком)${extra.length ? `; лишние поля: ${extra.join(", ")}` : ""}.`,
          hint: 'Пустая часть — {"rows": []}. Одна строка — PATCH …/lines/{table}/{n} или POST …/lines/{table}.',
          param: "rows",
          status: 422,
        });
      given = input.rows;
    } else if (spec.op !== "delete") given = [input];

    // Документ целиком: часть, шапка (итог, режим НДС), состояние и версия — из одного чтения.
    const current = await readEntity(ctx, t, id);
    const guid = String(guidValue(current.Ref_Key) ?? requireGuid(id));
    checkVersion(current, opts.ifMatch);
    if (current.DeletionMark === true)
      throw new ProblemError({
        code: "deletion_marked",
        what: "Объект помечен на удаление — его строки не меняются.",
        hint: "Снимите пометку (POST …/actions/restore) или создайте новый документ.",
        param: "id",
        status: 409,
      });
    const posted = current.Posted === true;
    const sub = `/lines/${table}${position ? `/${position}` : ""}`;
    const method = { add: "POST", update: "PATCH", delete: "DELETE", replace: "PUT" }[spec.op] as
      "POST" | "PATCH" | "DELETE" | "PUT";
    if (posted && policy !== "repost") throw postedConflict(t, guid, method, sub);
    const old = byLineNumber(
      (Array.isArray(current[table]) ? (current[table] as unknown[]) : []).filter(isPlainRow),
    );
    const index =
      position === undefined ? -1 : old.findIndex((r) => String(r.LineNumber) === String(position));
    if (position !== undefined && index < 0)
      throw new ProblemError({
        code: "object_not_found",
        what: `В части «${table}» нет строки ${position}: строк ${old.length}.`,
        hint: `Строки — GET ${t.path}/${guid}/lines/${table}; добавить — POST …/lines/${table}.`,
        param: "lineNumber",
        status: 404,
      });

    // Колонки строки — входным маппингом (английские синонимы, ссылки по названию, _Type), затем проверка по $metadata.
    const columns = await rowColumns(ctx, t, table);
    const rows = given.map((row) =>
      Object.fromEntries(
        Object.entries(
          spec.op === "replace" ? row : dropLineNumber(row, position ?? old.length + 1, table),
        ).filter(([k]) => k !== "Ref_Key" && !k.includes("@")),
      ),
    );
    const mapped = rows.length
      ? await toOnec(ctx.conn, t.r, t.entitySet, { tables: { [table]: rows } }, { editing: false })
      : { tables: {} as Record<string, Row[]>, warnings: [] };
    const patchRows = (mapped.tables[table] ?? []) as Row[];
    await assertReferenceValues(ctx.conn, t.entitySet, { [table]: patchRows }, current);
    if (columns.size) {
      const allowed = [...columns].filter((c) => !c.endsWith("_Type") && !serviceColumn(c));
      for (const row of patchRows)
        for (const k of Object.keys(row))
          if (!columns.has(k) && k !== "LineNumber") throw unknownField(k, allowed, t.r, "columns");
    }
    checkCalculated(t, { [table]: patchRows });
    const calculated = (t.r.calculatedTables ?? []).includes(table);
    // Какие суммы нужны — по колонкам части ($metadata); без метаданных — по прежним строкам, пустая часть — Сумма и СуммаНДС.
    const amountColumns = calculated
      ? []
      : ROW_AMOUNTS.filter((c) =>
          columns.size
            ? columns.has(c)
            : old.length
              ? old.some((r) => Object.hasOwn(r, c))
              : c !== "СуммаСНДС",
        );

    let next = old.map(cleanRow);
    const changes: Row[] = [];
    const notes: string[] = [];
    // Счёт и аналитика НУ и тип аналитики — до сравнения строк: в карточке видно и их.
    const account = async (rows: Row[], line: (i: number) => number, prior?: Row[]): Promise<void> => {
      const mine = { fields: {}, tables: { [table]: rows } };
      const before = prior && (() => Promise.resolve<Row>({ [table]: prior }));
      const said = await fillAccounting(ctx.conn, t, mine, [], before);
      for (const [i, row] of mine.tables[table]!.entries()) {
        for (const k of Object.keys(rows[i]!)) if (!Object.hasOwn(row, k)) delete rows[i]![k];
        Object.assign(rows[i]!, row);
      }
      notes.push(...said.map((n) => n.replace(/строка (\d+)/, (_, i) => `строка ${line(Number(i) - 1)}`)));
    };
    let title = "";
    switch (spec.op) {
      case "add": {
        const row = patchRows[0]!;
        requireAmounts(table, old.length + 1, row, undefined, amountColumns);
        await account([row], () => old.length + 1);
        next.push(row);
        changes.push({
          table,
          line: next.length,
          added: true,
          row,
          text: `${table}: добавлена строка ${next.length}`,
        });
        title = `Добавить строку ${next.length} в «${table}»`;
        break;
      }
      case "update": {
        const prev = old[index]!;
        const patch = patchRows[0]!;
        if (!Object.keys(patch).length)
          throw new ProblemError({
            code: "invalid_value",
            what: "Нет колонок для изменения.",
            param: "body",
            status: 422,
          });
        requireAmounts(table, position!, patch, prev, amountColumns);
        const merged = mergeRow(prev, patch);
        // A cell edit often omits the account preserved on the existing line.
        if (touchesDimensions(patch))
          await assertDocumentDimensions(
            ctx.conn,
            (await ctx.conn.getMetadata()).entities,
            t.entitySet,
            { [table]: [merged] },
            current,
          );
        if (touchesDimensions(patch)) await account([merged], () => position!, [prev]);
        next[index] = merged;
        changes.push(...cellChanges(table, position!, cleanRow(prev), merged));
        const nom = Object.keys(patch).find((k) => baseColumn(k) === "Номенклатура");
        if (nom && !sameValue(prev[nom], patch[nom]))
          notes.push(
            `Номенклатура строки ${position} изменена: прочие колонки (счета, единица, субконто) перенесены из прежней строки — проверьте.`,
          );
        title = `Изменить строку ${position} в «${table}»`;
        break;
      }
      case "delete": {
        const removed = cleanRow(old[index]!);
        next.splice(index, 1);
        const shifted = old.length - index - 1;
        changes.push({
          table,
          line: position,
          deleted: true,
          row: removed,
          text:
            `${table}: удалена строка ${position}` +
            (shifted ? `; строки ${position! + 1}…${old.length} станут ${position}…${old.length - 1}` : ""),
        });
        title = `Удалить строку ${position} из «${table}»`;
        break;
      }
      case "replace": {
        for (const [i, row] of patchRows.entries())
          requireAmounts(
            table,
            i + 1,
            cleanRow(row),
            i < old.length ? cleanRow(old[i]!) : undefined,
            amountColumns,
          );
        notes.push(...keepRowColumns({ [table]: patchRows }, current));
        await account(patchRows, (i) => i + 1, old);
        next = patchRows;
        changes.push({
          table,
          rows: { from: old.length, to: next.length },
          text: `${table}: часть заменяется целиком — строк ${old.length} → ${next.length}`,
        });
        changes.push(...rowChanges(table, old, patchRows));
        title = `Заменить часть «${table}» целиком`;
        break;
      }
    }
    // Расшифровка (KZT/KZT 1/1): только изменяемые активные строки, другие таблицы не трогаем
    // (headerOnly — без них), отсутствующие части, пустые техстроки и обмен пропускаем.
    if (spec.op !== "delete" && t.em && (await settlementTableHasRate(ctx, t.entitySet, table))) {
      let indices: number[] = [];
      if (spec.op === "add") indices = next.length ? [next.length - 1] : [];
      else if (spec.op === "update" && index >= 0) indices = [index];
      else if (spec.op === "replace")
        indices = changedRowIndices(old.filter(isPlainRow) as Row[], next.filter(isPlainRow) as Row[]);
      const headerBase = headerOnly(current as Row);
      if (indices.length && !isOwnCurrencyExchange(headerBase["ВидОперации"])) {
        const active = indices.filter((i) => settlementAmountOf(next[i] as Row) > 0);
        if (active.length) {
          // Прежние строки тех же номеров — контекстом в общий метод; шапка строковых
          // правок не меняется, прежняя шапка равна текущей. Добавленная строка прежней
          // не имеет (undefined) — её доводит обычное заполнение.
          const oldPlain = old.filter(isPlainRow) as Row[];
          const filled = await fillSettlementActiveLines(
            ctx.conn,
            t.em,
            headerBase,
            table,
            active.map((i) => ({ ...(next[i] as Row) })),
            active.map((i) => i + 1),
            { prevRows: active.map((i) => oldPlain[i]), prevHeader: headerBase },
          );
          for (let k = 0; k < active.length; k++) next[active[k]!] = filled.rows[k]!;
          notes.push(...filled.notes);
        }
      }
    }
    const tables = { [table]: next };
    // Доп. расходы (PLAN2 PR 7): распределение строк после правки должно сходиться с шапкой документа.
    if (table === "Товары")
      notes.push(
        ...additionalCostsRule({ r: t.r, props: t.props, create: false, header: current, rows: next }),
      );
    const renumbered = numberLines(tables);
    const payload: Row = {};
    // У доп. расходов Сумма строки — база распределения (стоимость товара), а не расход: итог из строк не собирается.
    const totals = rowsMakeTotal(t.r);
    const total = totals ? documentTotalAfter(current, table, tables[table]!) : undefined;
    if (total !== undefined && !sameValue(current.СуммаДокумента, total)) {
      payload.СуммаДокумента = total;
      changes.push({
        field: "СуммаДокумента",
        from: current.СуммаДокумента ?? null,
        to: total,
        text: `СуммаДокумента ${shown(current.СуммаДокумента)} → ${total}`,
      });
      notes.push(
        `СуммаДокумента = ${total}: сумма сумм строк, присланных клиентом${current.СуммаВключаетНДС === false ? " плюс их НДС (НДС не включён в сумму)" : ""}. Ставку и НДС коннектор не считает.`,
      );
    } else if (
      totals &&
      DETAIL_TABLES.includes(table) &&
      Object.hasOwn(current, "СуммаДокумента") &&
      total === undefined
    )
      notes.push(
        "СуммаДокумента не пересчитана (режим НДС документа неизвестен или сумма строки не число) — проверьте итог.",
      );
    payload[table] = tables[table];
    notes.unshift(
      `Часть «${table}» уходит в 1С целиком: остальные строки — как сейчас в 1С, номера строк — 1…${tables[table]!.length} по порядку.`,
    );
    if (amountColumns.length && spec.op !== "delete")
      notes.push(
        "Суммы строк — как их прислал клиент: коннектор их не пересчитывает и НДС не считает. НДС строки должен быть рассчитан по ставке так же, как в форме 1С — проверьте.",
      );
    if (calculated)
      notes.push(
        `Расчётные колонки части «${table}» не меняются: пересчёт делает 1С (действие calculate, onec-calc).`,
      );
    const repost = posted && policy === "repost";
    if (repost) {
      assertPayrollPosting(t.entitySet, current, payload);
      notes.push(REPOST_NOTE);
    }
    const obj = objectPath(t, guid);
    return {
      kind: "patch" as const,
      resource: t.r.name,
      path: t.path,
      entitySet: t.entitySet,
      id: guid,
      payload,
      steps: editSteps(obj, { op: "patch", method: "PATCH", path: obj, title }, repost),
      ...(entityTag(current) ? { basisVersion: entityTag(current)! } : {}),
      ...(opts.ifMatch ? { ifMatch: opts.ifMatch } : {}),
      posted,
      writable: writableDb(ctx),
      lines: { table, op: spec.op, ...(position ? { lineNumber: position } : {}), changes },
      warnings: [...t.warnings, ...tableWarnings, ...offset, ...mapped.warnings, ...renumbered],
      notes,
    };
  });
  return { ...value, warnings: [...value.warnings, ...warnings] };
}

const isPlainRow = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);

/** DELETE — только пометка на удаление (физического удаления в API нет). Повтор — alreadyApplied. */
export async function prepareDelete(
  ctx: CoreContext,
  name: string,
  id: string,
  opts: { ifMatch?: string | undefined } = {},
): Promise<WritePlan> {
  const t = await target(ctx, name, "delete");
  const current = await currentState(ctx, t, id);
  const guid = String(guidValue(current.Ref_Key) ?? requireGuid(id));
  checkVersion(current, opts.ifMatch);
  const base = {
    kind: "delete" as const,
    resource: t.r.name,
    path: t.path,
    entitySet: t.entitySet,
    id: guid,
    ...(entityTag(current) ? { basisVersion: entityTag(current)! } : {}),
    ...(opts.ifMatch ? { ifMatch: opts.ifMatch } : {}),
    writable: writableDb(ctx),
    warnings: t.warnings,
  };
  if (current.DeletionMark === true)
    return { ...base, steps: [], alreadyApplied: true, notes: ["Объект уже помечен на удаление."] };
  if (current.Posted === true) throw postedConflict(t, guid, "DELETE");
  if (current.IsFolder === true && t.props.has("Parent_Key")) {
    const live =
      (
        await ctx.conn.client.getCollection(
          t.entitySet +
            buildQuery({
              filter: and(
                cmp("Parent_Key", "eq", odataGuid(guid)),
                t.props.has("DeletionMark") ? cmp("DeletionMark", "eq", "false") : undefined,
              ),
              select: ["Ref_Key"],
              top: 1,
            }),
        )
      ).value ?? [];
    if (live.length)
      throw new ProblemError({
        code: "folder_not_empty",
        what: "В папке есть непомеченные элементы — сначала пометьте их или перенесите.",
        param: "id",
        status: 409,
      });
  }
  return {
    ...base,
    steps: [
      { op: "mark-deleted", method: "PATCH", path: objectPath(t, guid), title: "Пометить на удаление" },
    ],
    notes: ["Пометка на удаление (как в 1С); физически объект не удаляется. Снять — actions/restore."],
  };
}

function assertSalePosting(fields: string[], current: ODataEntity): void {
  if (fields.length && missingSaleSettlement(current))
    throw new ProblemError({
      code: "missing_sale_settlement_account",
      what: SALE_SETTLEMENT_REQUIRED,
      hint: "Заполните счёт расчётов в черновике 1С и затем получите новый предпросмотр.",
      status: 409,
    });
}

/** Проведение без договора или счетов 1С отклоняет общей фразой про журнал проводок: называем пустые реквизиты до неё. */
function assertPostable(path: string, entitySet: string, current: ODataEntity): void {
  const gaps = postingGaps(entitySet, current);
  if (gaps)
    throw new ProblemError({
      code: "missing_posting_fields",
      what: `В документе не заполнены: ${gaps.text}. Без них 1С не запишет проводки.`,
      hint: `Значения из прошлого документа контрагента даёт POST ${path}/complete. Заполните документ и получите новый предпросмотр.`,
      details: { missing: gaps.fields },
      status: 409,
    });
}

/** POST /{id}/actions/{name}: post, unpost, restore — ядро; прочие — профильные инструменты или onec-calc. */
export async function prepareAction(
  ctx: CoreContext,
  name: string,
  id: string,
  actionName: string,
  opts: { ifMatch?: string | undefined } = {},
): Promise<WritePlan> {
  const t = await target(ctx, name, "action");
  const action: ActionSpec | undefined = t.r.actions.find((a) => a.name === actionName);
  if (!action)
    throw new ProblemError({
      code: "action_unknown",
      what: `У ${t.path} нет действия «${actionName}».`,
      param: "action",
      allowedValues: t.r.actions.map((a) => a.name),
      status: 404,
    });
  if (action.via.startsWith("external:"))
    throw new ProblemError({
      code: "external_action",
      what: `«${action.title}» выполняется вне коннектора (${action.via.slice("external:".length)}): API не считает суммы зарплаты и налогов и не вызывает rag-backend.`,
      hint: "Расчёт нажимает onec-calc в rag-buh; после него перечитайте документ (GET).",
      param: "action",
      status: 501,
    });
  if (action.via !== "connector")
    throw new ProblemError({
      code: "not_implemented",
      what: `Действие «${action.title}» в REST подключается на этапе 4; сейчас — MCP-инструмент.`,
      ...(action.via.startsWith("tool:") ? { useTool: action.via.slice("tool:".length) } : {}),
      param: "action",
      status: 501,
    });
  const saleFields =
    action.name === "post" && t.entitySet === SALE
      ? salePostingFields(await ctx.conn.getMetadata(), t.entitySet)
      : [];
  // Для расчётного документа версия и суммы должны относиться к одной записи, включая все строки.
  const current =
    action.name === "post" && (PAYROLL_SUM_SETS.has(t.entitySet) || POSTED_WITH_ACCOUNTS.has(t.entitySet))
      ? await readEntity(ctx, t, id)
      : await currentState(ctx, t, id, saleFields);
  const guid = String(guidValue(current.Ref_Key) ?? requireGuid(id));
  checkVersion(current, opts.ifMatch);
  const obj = objectPath(t, guid);
  const base = {
    kind: "action" as const,
    action: action.name,
    resource: t.r.name,
    path: t.path,
    entitySet: t.entitySet,
    id: guid,
    ...(entityTag(current) ? { basisVersion: entityTag(current)! } : {}),
    ...(opts.ifMatch ? { ifMatch: opts.ifMatch } : {}),
    posted: current.Posted === true,
    writable: writableDb(ctx),
    warnings: t.warnings,
  };
  const step = async (op: WriteOp, title: string): Promise<WritePlan> => {
    const together =
      op === "post" || op === "unpost"
        ? await postedTogether(ctx.conn, t.entitySet, guid, op === "post")
        : [];
    const note = postedTogetherNote(together, op === "post");
    return {
      ...base,
      steps: [
        { op, method: op === "restore" ? "PATCH" : "POST", path: `${obj}/actions/${action.name}`, title },
      ],
      notes: note ? [note] : [],
      ...(together.length ? { postedTogether: together } : {}),
    };
  };
  const done = (note: string): WritePlan => ({ ...base, steps: [], alreadyApplied: true, notes: [note] });
  switch (action.name) {
    case "post":
      if (current.DeletionMark === true)
        throw new ProblemError({
          code: "deletion_marked",
          what: "Документ помечен на удаление — его не проводят.",
          hint: "Снимите пометку: POST …/actions/restore.",
          status: 409,
        });
      if (current.Posted === true) return done("Документ уже проведён.");
      assertPayrollPosting(t.entitySet, current);
      assertSalePosting(saleFields, current);
      assertPostable(t.path, t.entitySet, current);
      return step("post", "Провести");
    case "unpost":
      return current.Posted === true ? step("unpost", "Отменить проведение") : done("Документ не проведён.");
    case "restore":
      return current.DeletionMark === true
        ? step("restore", "Снять пометку на удаление")
        : done("Пометки на удаление нет.");
    default:
      throw new ProblemError({
        code: "not_implemented",
        what: `Действие «${action.name}» ядром не выполняется.`,
        status: 501,
      });
  }
}

/**
 * Выполнение подготовленной записи через OData-клиент (внутри операции записи — с журналом и идемпотентностью).
 * Сбой шага после «отменить проведение» — outcome incomplete с инструкцией: документ остаётся непроведённым,
 * повторно автоматически не проводим (DECISIONS #6, план §3).
 */
export async function executePlan(ctx: CoreContext, plan: WritePlan): Promise<WriteResult> {
  if (plan.previewOnly)
    throw new ProblemError({
      code: "write_disabled",
      what: `Создание ${plan.path} отключено: доступны чтение и предпросмотр (DECISIONS #11).`,
      hint: `Используйте ${getResource(plan.resource)?.useInstead ?? "manual-entries"} с согласием.`,
      status: 403,
    });
  if (plan.alreadyApplied)
    return {
      outcome: "already_applied",
      resource: plan.resource,
      ...(plan.id ? { id: plan.id } : {}),
      steps: [],
    };
  const r = getResource(plan.resource)!;
  const { conn } = ctx;
  if (plan.kind === "create") {
    assertUnpostedPayrollDraft(plan.entitySet, plan.payload ?? {});
    const created = await conn.client.create<ODataEntity>(
      plan.entitySet,
      (plan.payload ?? {}) as ODataEntity,
    );
    const props = new Set(
      ((await conn.getMetadata()).entities.get(plan.entitySet)?.properties ?? []).map((p) => p.name),
    );
    const result: WriteResult = {
      outcome: "applied",
      resource: plan.resource,
      id: String(guidValue(created.Ref_Key) ?? created.Ref_Key),
      ...(r.kind === "document" ? { posted: false } : {}),
      steps: [{ op: "create", status: "done" }],
      data: toApi(r, created, props),
    };
    if (!needsBankReadback(plan)) return result;
    const assigned = guidValue(plan.payload?.Ref_Key);
    const row =
      assigned && sameRef(created.Ref_Key, assigned)
        ? ((seenAfterWrite(plan.entitySet, assigned) as ODataEntity | undefined) ??
          (await conn.client.readAssigned(plan.entitySet, assigned).catch(() => undefined)))
        : undefined;
    return bankCreationResult(plan, result, row);
  }
  const id = plan.id!;
  const entityPath = `${plan.entitySet}(guid'${id}')`;
  // Версия зафиксирована в предпросмотре: изменилась — 412, ничего не пишем.
  const payrollPost = PAYROLL_SUM_SETS.has(plan.entitySet) && plan.steps.some((s) => s.op === "post");
  const explicitSalePost = plan.kind === "action" && plan.action === "post" && plan.entitySet === SALE;
  const saleFields = explicitSalePost ? salePostingFields(await conn.getMetadata(), plan.entitySet) : [];
  // Единственный шаг без If-Match клиента: объект, чью версию проверили здесь, и есть снимок до записи.
  const single = plan.steps.length === 1 && !plan.ifMatch;
  let checked: ODataEntity | undefined;
  if (plan.basisVersion || payrollPost || saleFields.length) {
    const now = await conn.client.getEntity(
      entityPath +
        buildQuery(
          payrollPost || single
            ? {}
            : {
                select: saleFields.length
                  ? ["Ref_Key", "DataVersion", "Posted", ...saleFields].filter(
                      (name) => name !== "DataVersion" || plan.basisVersion !== undefined,
                    )
                  : ["Ref_Key", "DataVersion"],
              },
        ),
    );
    const tag = entityTag(now);
    if (plan.basisVersion && tag && tagOf(tag) !== tagOf(plan.basisVersion))
      throw new ProblemError({
        code: "version_mismatch",
        what: "Объект изменился после предпросмотра.",
        hint: "Получите новый предпросмотр.",
        details: { currentVersion: tag, basisVersion: plan.basisVersion },
        status: 412,
      });
    // Включая старые предпросмотры и публикации без DataVersion.
    if (payrollPost) assertPayrollPosting(plan.entitySet, now, plan.payload);
    assertSalePosting(saleFields, now);
    // Версия у части баз не меняется: пустые реквизиты сверяем по прочитанному сейчас.
    if (single && plan.kind === "action" && plan.action === "post")
      assertPostable(plan.path, plan.entitySet, now);
    if (single) checked = now;
  }
  const steps: WriteResult["steps"] = plan.steps.map((s) => ({ op: s.op, status: "skipped" }));
  let posted = plan.posted;
  let deleted: boolean | undefined;
  for (const [i, step] of plan.steps.entries()) {
    try {
      if (step.op === "unpost" || step.op === "post") {
        // После PATCH 1С могла изменить суммы. Не проводим пустой результат даже в составном плане.
        if (payrollPost && step.op === "post" && i > 0)
          assertPayrollPosting(plan.entitySet, await conn.client.getEntity(entityPath + buildQuery({})));
        // If-Match клиента — только у одиночного действия (в repost версия меняется между шагами).
        await conn.client.action(
          `${entityPath}/${step.op === "post" ? "Post" : "Unpost"}`,
          plan.steps.length === 1 ? (plan.ifMatch ?? checked) : undefined,
        );
        posted = step.op === "post";
      } else if (step.op === "patch") {
        // В repost версия после отмены проведения уже другая: If-Match клиента — только для одиночной правки.
        const tag = plan.steps.length === 1 ? (plan.ifMatch ?? checked) : undefined;
        await conn.client.patch(`${entityPath}?$format=json`, plan.payload ?? {}, tag);
      } else if (step.op === "mark-deleted" || step.op === "restore") {
        await conn.client.patch(
          `${entityPath}?$format=json`,
          { DeletionMark: step.op === "mark-deleted" },
          plan.ifMatch ?? checked,
        );
        deleted = step.op === "mark-deleted";
      }
      steps[i] = { op: step.op, status: "done" };
    } catch (e) {
      if (i === 0) throw e;
      if (step.op === "patch" && plan.steps[i - 1]!.op === "unpost") {
        const restored = await restorePosting(conn.client, entityPath, e);
        if (restored) throw restored;
      }
      steps[i] = { op: step.op, status: "failed", error: e instanceof Error ? e.message : String(e) };
      return {
        outcome: "incomplete",
        resource: plan.resource,
        id,
        posted: posted ?? false,
        steps,
        instruction:
          step.op === "post"
            ? "Изменения записаны, но документ не провёлся и остаётся непроведённым. Исправьте причину и проведите: POST …/actions/post. Повторно автоматически не проводим."
            : "Проведение отменено, но изменение не записано: документ непроведён. Повторите правку (PATCH) и проведите (actions/post).",
      };
    }
  }
  return {
    outcome: "applied",
    resource: plan.resource,
    id,
    ...(posted !== undefined ? { posted } : {}),
    ...(deleted !== undefined ? { deleted } : {}),
    steps,
  };
}

/** Пометка на удаление по EntitySet (общая для MCP write.entity.mark_for_deletion и ядра). */
export function setDeletionMark<T extends ODataEntity = ODataEntity>(
  conn: Connection,
  entitySet: string,
  ref: string,
  mark: boolean,
): Promise<T> {
  const guid = ref.replace(/[{}']/g, "");
  return conn.client.patch<T>(`${entitySet}(guid'${guid}')?$format=json`, { DeletionMark: mark });
}
