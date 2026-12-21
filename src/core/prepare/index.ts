import { lineRatePicks, type RateOptions } from "./vat-options.js";
import type { Connection } from "../../context.js";
import { ProblemError } from "../../errors.js";
import { catalogNameKey } from "../../odata/catalog-names.js";
import { contractKindText } from "../../odata/contracts.js";
import { EMPTY_GUID, guidValue, sameRef } from "../../odata/guid.js";
import { kzNow } from "../../odata/kz-time.js";
import { fetchAll, fetchByKeys } from "../../odata/pagination.js";
import { and, cmp, odataGuid } from "../../odata/query.js";
import { withReadOnlyCall } from "../../odata/read-only-scope.js";
import { withReadScope } from "../../odata/read-scope.js";
import { plural } from "../../print/amount-words.js";
import { orgBankAccountsWithCurrency } from "../../tools/currency-kz.js";
import { tengeRef } from "../../tools/write-kz.js";
import type { ODataEntity } from "../../types/odata.js";
import { activeDocument, activeDocuments } from "../../odata/active-documents.js";
import {
  bankAccountPick,
  catalogPick,
  contractCandidates,
  counterpartyCandidates,
  currencyPick,
  nomenclatureBatch,
  organizationCandidates,
  organizationCard,
  vatRatePick,
  type FieldPick,
  type Hit,
  type PrepareStatus,
} from "./candidates.js";
import {
  PREPARE_DOCUMENTS,
  prepareDocSpec,
  type PrepareDocSpec,
  type PrepareKind,
  type ResolvedDraft,
} from "./registry.js";

/**
 * Ядро read.document.prepare_document (MCP; REST позже отдаст тот же объект): по виду документа и черновику из
 * запроса бухгалтера — обязательные поля, варианты из базы на каждое поле-ссылку и следующий шаг (спросить,
 * завести недостающее, вызвать предпросмотр записи с готовыми аргументами). Только читает: весь разбор идёт внутри
 * withReadOnlyCall — клиент 1С и журнал операций отказывают в любой записи.
 */

export const PREPARE_TOOL = "read.document.prepare_document";
/** Вариантов на поле по умолчанию и не больше; строк вариантов на весь ответ. */
export const PREPARE_LIMIT = { default: 7, max: 10, rows: 60 } as const;

export interface PrepareInput {
  /** The REST adapter only offers options valid for the requested transaction. */
  verifyContractScope?: boolean;
  vatOptions?: RateOptions | undefined;
  documentType: string;
  draft: Record<string, unknown>;
  organization?: string | undefined;
  date?: string | undefined;
  limit?: number | undefined;
}

export interface PreparedField {
  field: string;
  label: string;
  required: boolean;
  status: PrepareStatus;
  guid?: string | undefined;
  name?: string | undefined;
  value?: number | string | undefined;
  note?: string | undefined;
}

/**
 * Строка «Услуги» в ответе: номенклатура (статус, guid, название), количество, цена, ставка НДС (плательщику),
 * статья затрат (поступление) и примечание — только когда есть что сказать (не найдено, повтор, нет цены).
 */
export interface PreparedLine {
  line: number;
  status: PrepareStatus;
  guid?: string | undefined;
  name?: string | undefined;
  quantity: number;
  price?: number | undefined;
  vatRate?: string | undefined;
  vatRateRef?: string | undefined;
  costArticle?: string | undefined;
  note?: string | undefined;
}

/**
 * Действие «завести недостающее»: инструмент и аргументы как есть; line — строка lines, для которой заводится
 * услуга; note — что важно именно для этого действия. Порядок согласия — один на все действия (consent ответа).
 */
export interface PrepareAction {
  tool: string;
  args: Record<string, unknown>;
  line?: number | undefined;
  note?: string | undefined;
}

export interface DocumentPreparation {
  ready: boolean;
  nextStep: "ask_user" | "create_missing" | "write_preview";
  documentType: PrepareKind;
  entitySet: string;
  title: string;
  date: string;
  organization?: { guid: string; name: string; vatPayer: boolean } | undefined;
  /** Поля шапки (и «services», если строк нет). */
  fields: PreparedField[];
  lines: PreparedLine[];
  candidates: Record<string, Hit[]>;
  questions: Array<{ field: string; text: string }>;
  actions?: PrepareAction[] | undefined;
  /** Порядок согласия для всех actions — один раз на ответ (есть, когда есть actions). */
  consent?: string | undefined;
  writeWith?: { tool: string; args: Record<string, unknown> } | undefined;
  notes: string[];
  elapsedMs: number;
  /** Сколько запросов к 1С сделал вызов (одинаковые чтения — один раз). */
  requests?: number;
}

const CONSENT =
  "Каждое действие из actions: сначала предпросмотр (confirm=false), покажите карточку бухгалтеру; confirm=true с " +
  `operationId — только после его явного «да». Затем снова вызовите ${PREPARE_TOOL} с точным названием или guid.`;

/** Номера строк диапазонами: 1, 2, 3, 5 → «1–3, 5». */
function lineRanges(lines: readonly number[]): string {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let j = i;
    while (j + 1 < lines.length && lines[j + 1] === lines[j]! + 1) j++;
    out.push(j > i + 1 ? `${lines[i]}–${lines[j]}` : j > i ? `${lines[i]}, ${lines[j]}` : `${lines[i]}`);
    i = j;
  }
  return out.join(", ");
}

// ─── Черновик ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Понятные имена шапки и их синонимы (в т.ч. реквизиты 1С и параметры инструментов записи). */
const HEADER_KEYS: Readonly<Record<string, readonly string[]>> = {
  organization: ["organization", "organizationref", "организация", "организация_key"],
  counterparty: [
    "counterparty",
    "counterpartyref",
    "buyer",
    "buyerref",
    "buyer_ref",
    "supplier",
    "supplierref",
    "supplier_ref",
    "контрагент",
    "контрагент_key",
    "покупатель",
    "поставщик",
  ],
  contract: [
    "contract",
    "contractref",
    "contract_ref",
    "договор",
    "договорконтрагента",
    "договорконтрагента_key",
  ],
  currency: ["currency", "currencyref", "валюта", "валютадокумента", "валютадокумента_key"],
  bank_account: ["bank_account", "bankaccount", "структурнаяединица", "банковскийсчет"],
  knp: ["knp", "paymentcode", "кнп", "кодназначенияплатежа"],
  incoming_number: ["incoming_number", "incomingnumber", "номервходящегодокумента"],
  incoming_date: ["incoming_date", "incomingdate", "датавходящегодокумента"],
};
const ROWS_KEYS = ["services", "lines", "rows", "items", "услуги"];
const ROW_KEYS: Readonly<Record<string, readonly string[]>> = {
  nomenclature: [
    "nomenclature",
    "nomenclatureref",
    "name",
    "service",
    "item",
    "product",
    "ref",
    "номенклатура",
    "номенклатура_key",
  ],
  description: ["description", "content", "содержание"],
  quantity: ["quantity", "qty", "count", "количество"],
  price: ["price", "unit_price", "unitprice", "цена"],
  sum: ["sum", "amount", "total", "сумма"],
  vat_rate: ["vat_rate", "vatrate", "ставкандс"],
  vat_ref: ["vatrateref", "ставкандс_key"],
  cost_article: ["cost_article", "costarticle", "статьязатрат"],
};

const lowerKey = (k: string) => k.trim().toLowerCase().replace(/ё/g, "е");

function pickKeys(
  obj: Record<string, unknown>,
  dict: Readonly<Record<string, readonly string[]>>,
  where: string,
  notes: Set<string>,
  skip: readonly string[] = [],
) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const lk = lowerKey(k);
    if (skip.includes(lk)) continue;
    const name = Object.keys(dict).find((n) => dict[n]!.includes(lk));
    if (!name) {
      notes.add(`${where}: поле «${k}» prepare не разбирает — оно не учтено.`);
      continue;
    }
    if (v !== undefined && v !== null && v !== "") out[name] ??= v;
  }
  return out;
}

/** Текст ссылки: guid, {guid|id|ref}, {name}, {code}, название; число — строкой. */
function refText(v: unknown): string | undefined {
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number") return String(v);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["guid", "id", "ref", "name", "code"])
      if (typeof o[k] === "string" && (o[k] as string).trim()) return (o[k] as string).trim();
  }
  return undefined;
}

const num = (v: unknown): number | undefined => {
  const n =
    typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/\s+/g, "").replace(",", ".")) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

interface DraftRow {
  nomenclature?: string | undefined;
  description?: string | undefined;
  quantity: number;
  quantityGiven: boolean;
  /** Сырое значение количества/цены было указано, но не разобралось или вне допусков — дефолт не подменяет. */
  quantityInvalid?: string | undefined;
  price?: number | undefined;
  priceInvalid?: string | undefined;
  vatRate?: string | undefined;
  vatRateRef?: string | undefined;
  costArticle?: string | undefined;
}

function readDraft(draft: Record<string, unknown>, notes: Set<string>) {
  const rowsKey = Object.keys(draft).find((k) => ROWS_KEYS.includes(lowerKey(k)));
  const header = pickKeys(draft, HEADER_KEYS, "draft", notes, ROWS_KEYS);
  const rawRows = rowsKey && Array.isArray(draft[rowsKey]) ? (draft[rowsKey] as unknown[]) : [];
  const rows: DraftRow[] = rawRows.map((raw, i) => {
    const r =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? pickKeys(raw as Record<string, unknown>, ROW_KEYS, `services[${i}]`, notes)
        : { nomenclature: raw };
    const rawQuantityGiven =
      r.quantity !== undefined && r.quantity !== null && String(r.quantity).trim() !== "";
    const rawPriceGiven = r.price !== undefined && r.price !== null && String(r.price).trim() !== "";
    const quantityNum = num(r.quantity);
    const sum = num(r.sum);
    // Ошибочное количество/цена — не 1 и не вывод из суммы: фиксируем текст для вопроса.
    const rawQuantityText = rawQuantityGiven ? String(r.quantity).trim().slice(0, 60) : undefined;
    const rawPriceText = rawPriceGiven ? String(r.price).trim().slice(0, 60) : undefined;
    const quantityInvalid =
      rawQuantityGiven && (quantityNum === undefined || !Number.isFinite(quantityNum) || quantityNum <= 0)
        ? (rawQuantityText ?? "не указано")
        : undefined;
    let price: number | undefined;
    let priceInvalid: string | undefined;
    if (rawPriceGiven) {
      const p = num(r.price);
      if (p === undefined || !Number.isFinite(p) || p < 0) priceInvalid = rawPriceText ?? "не указана";
      else price = p;
    } else if (sum !== undefined && Number.isFinite(sum) && sum >= 0) {
      const q = quantityNum !== undefined && quantityNum > 0 ? quantityNum : 1;
      price = Math.round((sum / q) * 100) / 100;
    }
    return {
      nomenclature: refText(r.nomenclature),
      description: typeof r.description === "string" ? r.description : undefined,
      quantity: quantityNum !== undefined && quantityNum > 0 ? quantityNum : 1,
      quantityGiven: rawQuantityGiven,
      ...(quantityInvalid ? { quantityInvalid } : {}),
      ...(price !== undefined ? { price } : {}),
      ...(priceInvalid ? { priceInvalid } : {}),
      vatRate: refText(r.vat_rate),
      vatRateRef: refText(r.vat_ref),
      costArticle: refText(r.cost_article),
    };
  });
  const text = (k: string) => refText(header[k]);
  return {
    organization: text("organization"),
    counterparty: text("counterparty"),
    contract: text("contract"),
    currency: text("currency"),
    bankAccount: text("bank_account"),
    knp: text("knp"),
    incomingNumber: text("incoming_number"),
    incomingDate: text("incoming_date"),
    rows,
  };
}

// ─── Образцы ────────────────────────────────────────────────────────────────────────────────────────────────────

interface ReceiptSample {
  ref: string;
  number: string;
  date: string;
  expenseAccount?: string | undefined;
  article?: { guid: string; name: string } | undefined;
  /** У счёта затрат образца есть субконто «Статьи затрат». */
  costSubconto: boolean;
  /** Опознанные услуги черновика, которые образец покрывает (все — иначе образца нет). */
  covers: string[];
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const refOf = (v: unknown): string | undefined => {
  const g = guidValue(v);
  return g && g !== EMPTY_GUID ? g : undefined;
};

/** Последние проведённые документы организации: только нужные поля (select) — перечисление и табличную часть
 * на сервере не отбираем (как образцы quick_sale), вид операции и строки проверяются здесь. */
async function recentPosted(
  conn: Connection,
  set: string,
  org: string,
  top: number,
  select: string[],
): Promise<ODataEntity[]> {
  const { rows } = await fetchAll(
    conn.client,
    set,
    {
      filter: and(
        cmp("Организация_Key", "eq", odataGuid(org)),
        cmp("Posted", "eq", "true"),
        cmp("DeletionMark", "eq", "false"),
      ),
      orderby: "Date desc",
      select: [...new Set([...select, "DeletionMark", "Posted", "Организация_Key"])],
    },
    top,
    top,
  ).catch(() => ({ rows: [] as ODataEntity[] }));
  return activeDocuments(rows).filter(
    (row) => row.Posted === true && guidValue(row.Организация_Key) === guidValue(org),
  );
}

const hasServices = (r: ODataEntity) => Array.isArray(r["Услуги"]) && (r["Услуги"] as unknown[]).length > 0;

/** Требования к образцу: только проведённый этой организации, не позже даты, тот же контрагент/договор/валюта. */
interface SampleNeed {
  date: string;
  counterparty?: string | undefined;
  contract?: string | undefined;
  currency?: string | undefined;
  serviceRefs?: readonly string[] | undefined;
}

interface SampleOutcome {
  sample?: ReceiptSample | undefined;
  /** Образцы есть, но ни один не подошёл (чужой контрагент/договор/валюта, будущее, нет полей) — автопереноса нет. */
  conflict?: string | undefined;
  checked: number;
}

const docDay = (r: ODataEntity): string => str(r["Date"]).slice(0, 10);
const hasField = (r: ODataEntity, name: string): boolean => Object.hasOwn(r, name);

/** Причина, почему документ не подошёл образцом (для конфликта без скрытия сомнения). */
function sampleMismatch(
  doc: ODataEntity,
  need: SampleNeed,
):
  { kind: "future" | "counterparty" | "contract" | "currency" | "unverifiable"; detail: string } | undefined {
  const day = docDay(doc);
  if (!day) return { kind: "unverifiable", detail: "нет даты у образца — наследования нет" };
  if (day > need.date) return { kind: "future", detail: `будущий период (${day} позже ${need.date})` };
  // Нет ключевых полей шапки в строке — синтетика без данных: проверять не по чему.
  if (!hasField(doc, "Контрагент_Key") || !hasField(doc, "ДоговорКонтрагента_Key"))
    return { kind: "unverifiable", detail: "нет данных о контрагенте и договоре" };
  const docCp = refOf(doc["Контрагент_Key"]);
  const docContract = refOf(doc["ДоговорКонтрагента_Key"]);
  if (!need.counterparty) return { kind: "counterparty", detail: "контрагент черновика не определён" };
  if (!docCp) return { kind: "unverifiable", detail: "нет данных о контрагенте у образца" };
  if (docCp !== need.counterparty) return { kind: "counterparty", detail: "другой контрагент у образца" };
  if (!need.contract) return { kind: "contract", detail: "договор черновика не определён" };
  if (!docContract) return { kind: "unverifiable", detail: "нет данных о договоре у образца" };
  if (docContract !== need.contract) return { kind: "contract", detail: "другой договор у образца" };
  if (need.currency) {
    if (!hasField(doc, "ВалютаДокумента_Key"))
      return { kind: "unverifiable", detail: "нет данных о валюте у образца" };
    const docCur = refOf(doc["ВалютаДокумента_Key"]);
    if (docCur && docCur !== need.currency) return { kind: "currency", detail: "другая валюта у образца" };
    if (!docCur) return { kind: "unverifiable", detail: "нет данных о валюте у образца" };
  } else if (!hasField(doc, "ВалютаДокумента_Key")) {
    return { kind: "unverifiable", detail: "нет данных о валюте у образца" };
  }
  return undefined;
}

function sampleServiceHit(doc: ODataEntity, serviceRefs: readonly string[] | undefined): boolean {
  if (!serviceRefs?.length) return true;
  const lines = (doc["Услуги"] as ODataEntity[] | undefined) ?? [];
  return lines.some((l) => serviceRefs.includes(refOf(l?.["Номенклатура_Key"]) ?? ""));
}

/** Учётная аналитика одной строки «Услуги» образца: счёт затрат и статья в слоте со статьями затрат. */
interface SampleLineAccounting {
  account?: string | undefined;
  articleRef?: string | undefined;
  hasSlot: boolean;
}

function sampleLineAccounting(line: ODataEntity | undefined): SampleLineAccounting {
  const account = refOf(line?.["СчетЗатратБУ_Key"]);
  const slot = [1, 2, 3].find((n) =>
    str(line?.[`СубконтоЗатратБУ${n}_Type`]).endsWith("Catalog_СтатьиЗатрат"),
  );
  const articleRef = slot ? refOf(line?.[`СубконтоЗатратБУ${slot}`]) : undefined;
  return {
    ...(account ? { account } : {}),
    ...(articleRef ? { articleRef } : {}),
    hasSlot: !!slot,
  };
}

/**
 * Строгое последнее поступление услуг: подходит к дате/контрагенту/договору/валюте, чужое не переносим.
 * Каждую услугу черновика сверяем со строками образца: переносим только общий счёт и статью совпадающих строк.
 * При сомнении (нет услуги в образце, разные счета/статьи, удалённая статья или группа, счёт недоступен) —
 * ничего не переносим, причину объясняем в конфликте. Первый GUID и первая строка сами ничего не решают.
 */
async function receiptSample(
  conn: Connection,
  set: string,
  org: string,
  need: SampleNeed,
): Promise<SampleOutcome> {
  const recent = await recentPosted(conn, set, org, 20, [
    "Ref_Key",
    "Number",
    "Date",
    "ВидОперации",
    "Контрагент_Key",
    "ДоговорКонтрагента_Key",
    "ВалютаДокумента_Key",
    "Услуги",
  ]);
  const docs = recent.filter((r) => r["ВидОперации"] === "Услуги" && hasServices(r));
  if (!docs.length) return { checked: 0 };
  const label = (d: ODataEntity) =>
    `образец${d["Number"] ? ` № ${str(d["Number"]).replace(/^0+(?=\d)/, "")}` : ""}` +
    `${docDay(d) ? ` от ${docDay(d)}` : ""}`;
  // Сначала — подходящие по всему, среди них предпочтительно с той же услугой.
  const fitting = docs.filter((d) => !sampleMismatch(d, need));
  const ordered = [
    ...fitting.filter((d) => sampleServiceHit(d, need.serviceRefs)),
    ...fitting.filter((d) => !sampleServiceHit(d, need.serviceRefs)),
  ];
  if (!ordered.length) {
    const first = docs[0]!;
    const why = sampleMismatch(first, need);
    return {
      checked: docs.length,
      conflict:
        `${label(first)} не переносим: ${why?.detail ?? "не подходит"} — ` +
        "счёт затрат и статью затрат укажите явно",
    };
  }
  // Без опознанных услуг черновика совпадение проверить не по чему — сомневаемся, не переносим.
  if (!need.serviceRefs?.length) {
    return {
      checked: docs.length,
      conflict:
        `${label(ordered[0]!)} не переносим: услуги черновика не опознаны — ` +
        "счёт затрат и статью затрат укажите явно",
    };
  }
  // Локальный отбор без адресных чтений: совпадение, покрытие ВСЕХ опознанных услуг черновика
  // (одна совпавшая из двух — не образец) и согласованность счетов/статей совпадающих строк.
  interface Candidate {
    doc: ODataEntity;
    account: string;
    articleRef?: string | undefined;
    hasSlot: boolean;
  }
  const candidates: Candidate[] = [];
  let doubt: string | undefined;
  for (const doc of ordered) {
    const lines = ((doc["Услуги"] as ODataEntity[] | undefined) ?? []) as ODataEntity[];
    const matched = lines.filter((l) => need.serviceRefs!.includes(refOf(l?.["Номенклатура_Key"]) ?? ""));
    if (!matched.length) {
      doubt ??=
        `${label(doc)} не переносим: в образце нет услуги черновика — ` +
        "счёт затрат и статью затрат укажите явно";
      continue;
    }
    const keys = new Set(matched.map((l) => refOf(l?.["Номенклатура_Key"]) ?? ""));
    if (!need.serviceRefs!.every((r) => keys.has(r))) {
      doubt ??=
        `${label(doc)} не переносим: в образце нет всех услуг черновика — ` +
        "счёт затрат и статью затрат укажите явно";
      continue;
    }
    const acc = matched.map((l) => sampleLineAccounting(l));
    if (acc.some((a) => !a.account) || new Set(acc.map((a) => a.account ?? "")).size > 1) {
      doubt ??=
        `${label(doc)} не переносим: у совпадающих строк разные счета затрат — ` +
        "счёт затрат и статью затрат укажите явно";
      continue;
    }
    const slotted = acc.filter((a) => a.hasSlot);
    if (
      (slotted.length > 0 && slotted.length !== acc.length) ||
      new Set(acc.map((a) => a.articleRef ?? "")).size > 1
    ) {
      doubt ??=
        `${label(doc)} не переносим: у совпадающих строк разные статьи затрат — ` +
        "статью затрат укажите явно";
      continue;
    }
    candidates.push({
      doc,
      account: acc[0]!.account!,
      ...(acc[0]!.articleRef ? { articleRef: acc[0]!.articleRef! } : {}),
      hasSlot: acc[0]!.hasSlot,
    });
  }
  if (!candidates.length)
    return {
      checked: docs.length,
      conflict:
        doubt ??
        `${label(ordered[0]!)} не переносим: подходящих строк нет — ` +
          "счёт затрат и статью затрат укажите явно",
    };
  // Адресная проверка — одной пачкой на всех кандидатов, а не 2 GET на документ: счёт и статью
  // проверяем вживую (удаление, группа, запрет проводок не подсказываем). Исчезновение признака
  // удаления в этих объектах — тоже невозможность использовать.
  const meta = await conn.getMetadata().catch(() => undefined);
  const chartProps = new Set(
    meta?.entities.get("ChartOfAccounts_Типовой")?.properties.map((p) => p.name) ?? [],
  );
  const banPublished = chartProps.has("ЗапретитьИспользоватьВПроводках");
  const accSelect = [
    "Ref_Key",
    "Code",
    "DeletionMark",
    ...(banPublished ? ["ЗапретитьИспользоватьВПроводках"] : []),
  ];
  const [accRows, artRows] = await Promise.all([
    fetchByKeys(
      conn.client,
      "ChartOfAccounts_Типовой",
      candidates.map((c) => c.account),
      {
        select: accSelect,
      },
    ).catch(() => ({ rows: [] as ODataEntity[], truncated: false })),
    fetchByKeys(
      conn.client,
      "Catalog_СтатьиЗатрат",
      candidates.map((c) => c.articleRef).filter((r): r is string => !!r),
      { select: ["Ref_Key", "Description", "DeletionMark", "IsFolder"] },
    ).catch(() => ({ rows: [] as ODataEntity[], truncated: false })),
  ]);
  const accByRef = new Map(accRows.rows.map((r) => [guidValue(r["Ref_Key"]) ?? "", r]));
  const artByRef = new Map(artRows.rows.map((r) => [guidValue(r["Ref_Key"]) ?? "", r]));
  /** Счёт образца пригоден: тот же ref, явно не удалён (признак обязателен), не группа, код есть. */
  const accountCode = (row: ODataEntity | undefined, sought: string): string | undefined => {
    if (!row || !sameRef(row["Ref_Key"], sought)) return undefined;
    if (!activeDocument(row)) return undefined;
    if (row["IsFolder"] === true) return undefined;
    return str(row["Code"]) || undefined;
  };
  for (const c of candidates) {
    const accountRow = accByRef.get(c.account);
    if (
      banPublished &&
      accountRow &&
      sameRef(accountRow["Ref_Key"], c.account) &&
      activeDocument(accountRow) &&
      accountRow["ЗапретитьИспользоватьВПроводках"] === true
    ) {
      doubt ??=
        `${label(c.doc)} не переносим: счёт затрат образца запрещён для использования в проводках — ` +
        "счёт затрат и статью затрат укажите явно";
      continue;
    }
    const code = accountCode(accountRow, c.account);
    if (!code) {
      doubt ??=
        `${label(c.doc)} не переносим: счёт затрат образца недоступен (удалён или нет в плане счетов) — ` +
        "счёт затрат и статью затрат укажите явно";
      continue;
    }
    if (c.articleRef) {
      const articleRow = artByRef.get(c.articleRef);
      if (!articleRow || !sameRef(articleRow["Ref_Key"], c.articleRef) || !activeDocument(articleRow)) {
        doubt ??=
          `${label(c.doc)} не переносим: статья затрат образца удалена или недоступна — ` +
          "укажите действующую статью явно";
        continue;
      }
      if (articleRow["IsFolder"] === true) {
        doubt ??=
          `${label(c.doc)} не переносим: статья затрат образца — группа, а не элемент — ` +
          "укажите действующую статью явно";
        continue;
      }
    }
    return {
      checked: docs.length,
      sample: {
        ref: String(guidValue(c.doc.Ref_Key) ?? c.doc.Ref_Key),
        number: str(c.doc["Number"]).replace(/^0+(?=\d)/, ""),
        date: docDay(c.doc),
        expenseAccount: code,
        ...(c.articleRef
          ? {
              article: {
                guid: c.articleRef,
                name: str(artByRef.get(c.articleRef)?.["Description"]) || c.articleRef,
              },
            }
          : {}),
        costSubconto: c.hasSlot,
        covers: [...need.serviceRefs!],
      },
    };
  }
  return {
    checked: docs.length,
    conflict:
      doubt ??
      `${label(ordered[0]!)} не переносим: подходящих строк нет — ` +
        "счёт затрат и статью затрат укажите явно",
  };
}

/** Строгая проверка образца реализации: тот же контрагент/договор/валюта, не будущее. */
async function hasSaleSample(
  conn: Connection,
  set: string,
  org: string,
  need: SampleNeed,
): Promise<SampleOutcome> {
  const recent = await recentPosted(conn, set, org, 20, [
    "Ref_Key",
    "Date",
    "ВидОперации",
    "Контрагент_Key",
    "ДоговорКонтрагента_Key",
    "ВалютаДокумента_Key",
    "Услуги",
  ]);
  const docs = recent.filter((r) => (r["ВидОперации"] ?? "Услуги") === "Услуги" && hasServices(r));
  if (!docs.length) return { checked: 0 };
  const fitting = docs.filter((d) => !sampleMismatch(d, need));
  if (fitting.length) return { checked: docs.length };
  const first = docs[0]!;
  const why = sampleMismatch(first, need);
  return {
    checked: docs.length,
    conflict: `проведённые реализации этой организации есть, но образец не подходит: ${why?.detail ?? "не подходит"} — счета строк проверьте в предпросмотре`,
  };
}

// ─── Разбор ─────────────────────────────────────────────────────────────────────────────────────────────────────

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Вариант для вопроса; у договора — номер и дата, вид, если он не тот, что нужен документу (contractKind), и «основной». */
const optionText = (h: Hit, contractKind?: string) => {
  const contract = contractKind
    ? [
        ...(h.number ? [`№ ${h.number}${h.date ? ` от ${h.date}` : ""}`] : []),
        ...(h.kind && h.kind !== contractKind ? [contractKindText(h.kind)] : []),
        ...(h.main ? ["основной"] : []),
      ].join(", ")
    : "";
  return (
    `«${h.name}»` +
    (h.bin
      ? ` (БИН ${h.bin})`
      : contract
        ? ` (${contract})`
        : h.number
          ? ` (№ ${h.number}${h.date ? ` от ${h.date}` : ""})`
          : h.code
            ? ` (код ${h.code})`
            : "")
  );
};
const listText = (hits: Hit[], contractKind?: string) =>
  hits
    .slice(0, 3)
    .map((h) => optionText(h, contractKind))
    .join(", ") + (hits.length > 3 ? " или другой из вариантов" : "");

/**
 * Подготовить черновик документа: только чтение, без записи и без журнала операций. Чтения вызова — с кэшем и не
 * больше 5 одновременно; requests — сколько запросов ушло в 1С.
 */
export function prepareDocumentDraft(conn: Connection, input: PrepareInput): Promise<DocumentPreparation> {
  return withReadOnlyCall(PREPARE_TOOL, async () => {
    const { value, requests } = await withReadScope(conn.client, () => prepare(conn, input));
    return { ...value, requests };
  });
}

async function prepare(conn: Connection, input: PrepareInput): Promise<DocumentPreparation> {
  const started = performance.now();
  const spec = prepareDocSpec(input.documentType);
  if (!spec)
    throw new ProblemError({
      code: "invalid_value",
      what: `Вид документа «${input.documentType}» prepare не знает.`,
      hint: "Поддерживаются: invoice (счёт на оплату покупателю), services_sale (акт / реализация услуг), services_receipt (поступление услуг).",
      param: "documentType",
      allowedValues: PREPARE_DOCUMENTS.map((d) => d.kind),
      status: 422,
    });
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? PREPARE_LIMIT.default), 1), PREPARE_LIMIT.max);
  const date = input.date ?? kzNow().date;
  const ignored = new Set<string>();
  const draft = readDraft(input.draft ?? {}, ignored);
  const notes: string[] = [...ignored];
  const available = await conn.available();
  if (!available.has(spec.entitySet))
    notes.push(`${spec.entitySet} не опубликован в OData — запись не пройдёт.`);

  const fields: PreparedField[] = [];
  const candidates: Record<string, Hit[]> = {};
  const questions: Array<{ field: string; text: string }> = [];
  const actions: PrepareAction[] = [];
  const headerSpec = (key: string) => spec.header.find((f) => f.key === key);
  const cpSpec = headerSpec("counterparty")!;
  const cpLabel = cpSpec.label;
  const cpGenitive = cpSpec.labelGenitive ?? "Контрагента";

  const add = (
    field: string,
    label: string,
    required: boolean,
    pick: FieldPick | { status: PrepareStatus; value?: number | string; note?: string },
  ) => {
    const p = pick as FieldPick & { value?: number | string };
    fields.push({
      field,
      label,
      required,
      status: p.status,
      ...(p.guid ? { guid: p.guid } : {}),
      ...(p.name ? { name: p.name } : {}),
      ...(p.value !== undefined ? { value: p.value } : {}),
      ...(p.note ? { note: p.note } : {}),
    });
    if (
      p.candidates?.length &&
      (["probable", "choose", "not_found"].includes(p.status) ||
        (field.endsWith(".vat_rate") && p.candidates.length > 1))
    )
      candidates[field] = p.candidates;
  };

  // Запросы к 1С — по готовности того, от чего зависят (не волнами): карточка организации, образец и счета
  // банка — сразу после организации; договор — после организации и контрагента; валюта из черновика — сразу,
  // иначе после договора; банковский счёт — после валюты. Номенклатура строк — пакетом, параллельно со всем.
  // Одинаковые чтения в вызове — один раз, одновременно — не больше 5 (odata/read-scope.ts).
  const nomTexts = [...new Set(draft.rows.map((r) => r.nomenclature).filter((t): t is string => !!t))];
  const nomKey = (t: string) => catalogNameKey(t);
  const articleTexts = [...new Set(draft.rows.map((r) => r.costArticle).filter((t): t is string => !!t))];
  const ok = (p: FieldPick | undefined) =>
    p && (p.status === "found" || p.status === "probable") ? p.guid : undefined;
  const orgP = organizationCandidates(conn, input.organization ?? draft.organization);
  const orgRefP = orgP.then(ok);
  const cpP = draft.counterparty
    ? counterpartyCandidates(conn, draft.counterparty, limit)
    : Promise.resolve(undefined);
  const nomP = nomTexts.length
    ? nomenclatureBatch(conn, [...new Map(nomTexts.map((t) => [nomKey(t), t])).values()], {
        service: true,
        limit,
      }).then((m) => new Map([...m].map(([t, pick]) => [nomKey(t), pick])))
    : Promise.resolve(new Map<string, FieldPick>());
  const articleP =
    spec.kind === "services_receipt"
      ? Promise.all(
          articleTexts.map(
            async (t) => [t, await catalogPick(conn, "Catalog_СтатьиЗатрат", t, limit)] as const,
          ),
        ).then((x) => new Map(x))
      : Promise.resolve(new Map<string, FieldPick>());
  const cardP = orgRefP.then((o) => (o ? organizationCard(conn, o, date) : undefined));
  const contractSpec = headerSpec("contract")!;
  const givenCurrency =
    input.verifyContractScope && draft.currency
      ? currencyPick(conn, { text: draft.currency }).catch(() => undefined)
      : Promise.resolve(undefined);
  const contractP = Promise.all([orgRefP, cpP, givenCurrency]).then(([o, cp, pickedCurrency]) => {
    const c = ok(cp);
    return c && o
      ? contractCandidates(conn, {
          counterparty: c,
          organization: o,
          kind: contractSpec.contractKind!,
          date,
          text: draft.contract,
          ...(input.verifyContractScope ? { strict: true, currency: pickedCurrency?.guid } : {}),
          mainContract: cp?.mainContract,
          limit,
        })
      : undefined;
  });
  const rates = [...new Set(draft.rows.map((r) => r.vatRate ?? "16%"))];
  const ratesP = cardP.then((card) =>
    card?.vatPayer && !input.vatOptions
      ? Promise.all(rates.map(async (r) => [r, await vatRatePick(conn, r)] as const)).then((x) => new Map(x))
      : new Map<string, FieldPick>(),
  );
  const currencyP = headerSpec("currency")
    ? draft.currency
      ? currencyPick(conn, { text: draft.currency })
      : contractP.then((c) => currencyPick(conn, { contract: c?.guid }))
    : Promise.resolve(undefined);
  const bankP = headerSpec("bank_account")
    ? Promise.all([orgRefP, cardP, currencyP]).then(([o, card, currency]) =>
        o
          ? bankAccountPick(conn, {
              organization: o,
              currency: currency?.currency,
              mainBank: card?.mainBank,
              text: draft.bankAccount,
            })
          : undefined,
      )
    : Promise.resolve(undefined);
  // Счета организации и тенге нужны выбору счёта и валюты — читаем заранее, пока ждём договор (кэш вызова).
  if (headerSpec("bank_account"))
    void orgRefP.then((o) => (o ? orgBankAccountsWithCurrency(conn, o) : undefined)).catch(() => undefined);
  if (headerSpec("currency") && !draft.currency) void tengeRef(conn).catch(() => undefined);
  const [orgPick, cpPick, noms, articles, card, contractPick, ratePicks, currency, bank] = await Promise.all([
    orgP,
    cpP,
    nomP,
    articleP,
    cardP,
    contractP,
    ratesP,
    currencyP,
    bankP,
  ]);
  const orgRef = ok(orgPick);
  const cpRef = ok(cpPick);
  const vatPayer = card?.vatPayer ?? false;
  // Образец — только после контрагента/договора/валюты/услуг: чужой не переносим. Только чтение.
  const serviceRefs = [...noms.values()].flatMap((p) =>
    p.guid && (p.status === "found" || p.status === "probable") ? [p.guid] : [],
  );
  const contractRef = contractPick?.guid;
  let sample: ReceiptSample | undefined;
  let sampleConflict: string | undefined;
  let saleSampleOk = true;
  let saleSampleConflict: string | undefined;
  // Валюта поступления: явная из черновика, иначе валюта взаиморасчётов договора, иначе тенге по умолчанию
  // (currencyPick документирует источник в note). То же значение — строгая область образца и поле currency
  // в ответе (нужно сравнению в MCP REST).
  let receiptCurrency: Awaited<ReturnType<typeof currencyPick>> | undefined;
  if (spec.kind === "services_receipt" && orgRef) {
    if (draft.currency) {
      receiptCurrency = await currencyPick(conn, { text: draft.currency }).catch(() => undefined);
    } else if (contractRef) {
      receiptCurrency = await currencyPick(conn, { contract: contractRef }).catch(() => undefined);
    } else {
      receiptCurrency = await currencyPick(conn, {}).catch(() => undefined);
    }
    const needCurrency = draft.currency
      ? (receiptCurrency?.guid ?? `invalid:${draft.currency}`)
      : receiptCurrency?.guid;
    const out = await receiptSample(conn, spec.entitySet, orgRef, {
      date,
      counterparty: cpRef,
      contract: contractRef,
      currency: needCurrency,
      serviceRefs,
    });
    sample = out.sample;
    sampleConflict = out.conflict;
  }
  if (spec.kind === "services_sale" && orgRef) {
    const out = await hasSaleSample(conn, spec.entitySet, orgRef, {
      date,
      counterparty: cpRef,
      contract: contractRef,
      currency: currency?.guid,
      serviceRefs,
    });
    // checked===0 — образцов нет; без конфликта — подходящий есть; конфликт — чужой, не используем.
    saleSampleOk = out.checked > 0 && !out.conflict;
    saleSampleConflict = out.conflict;
  }

  // ── Шапка ──
  add("organization", "Организация", true, orgPick);
  if (orgPick.status === "choose" || orgPick.status === "not_found")
    questions.push({
      field: "organization",
      text: `От какой организации документ? ${listText(orgPick.candidates)}.`,
    });
  else if (orgPick.status === "probable")
    questions.push({ field: "organization", text: `Организация — «${orgPick.name}»?` });

  if (!cpPick) {
    add("counterparty", cpLabel, true, { status: "missing", note: "не указан в черновике" });
    questions.push({ field: "counterparty", text: `Кто ${cpLabel.toLowerCase()}? Название или БИН/ИИН.` });
  } else {
    add("counterparty", cpLabel, true, cpPick);
    const sameName = cpPick.candidates.filter((c) => c.score >= 0.98);
    if (cpPick.status === "choose")
      questions.push({
        field: "counterparty",
        text:
          sameName.length > 1 && sameName.every((c) => c.bin)
            ? `Какое «${sameName[0]!.name}» — БИН ${sameName.map((c) => c.bin).join(" или ")}?`
            : `«${draft.counterparty}» — это ${listText(cpPick.candidates)}? Ответ — БИН/ИИН или точное название.`,
      });
    else if (cpPick.status === "probable") {
      const c = cpPick.candidates.find((h) => h.guid === cpPick.guid);
      questions.push({
        field: "counterparty",
        text: `${cpLabel} — «${cpPick.name}»${c?.bin ? ` (БИН ${c.bin})` : ""}? Подтвердите или назовите точнее.`,
      });
    } else if (cpPick.status === "not_found") {
      const name = capitalize(draft.counterparty!);
      questions.push({
        field: "counterparty",
        text: `${cpGenitive} «${name}» в базе нет. Завести нового контрагента? Нужен БИН/ИИН (12 цифр).`,
      });
      actions.push({ tool: "write.counterparty.create_counterparty", args: { name } });
    }
  }

  if (!contractPick)
    add("contract", "Договор", true, {
      status: "blocked",
      note: orgRef ? `ждёт выбора: ${cpLabel.toLowerCase()}` : "ждёт выбора организации",
    });
  else {
    add("contract", "Договор", true, contractPick);
    if (contractPick.status === "found" && contractPick.candidates.length > 1)
      candidates.contract = contractPick.candidates;
    if (contractPick.status === "probable")
      questions.push({ field: "contract", text: `Договор — «${contractPick.name}»? (${contractPick.note})` });
    // Договор неоднозначен — сами не выбираем: вопрос с вариантами (candidates.contract), ready:false. Подходящих
    // документу нет — среди вариантов и новый «Договор б/н» (ответ «б/н»).
    if (contractPick.status === "choose")
      questions.push({
        field: "contract",
        text:
          `Какой договор: ${listText(contractPick.candidates, contractSpec.contractKind)}` +
          (contractPick.createOption
            ? ` — или создать «Договор б/н» (${contractKindText(contractSpec.contractKind!)}; ответ «б/н»)`
            : "") +
          `? (${contractPick.note})`,
      });
    if (contractPick.status === "missing")
      questions.push({
        field: "contract",
        text: "Справочник договоров не опубликован — укажите договор (guid).",
      });
    if (contractPick.status === "not_found") {
      questions.push({
        field: "contract",
        text:
          `Договора «${contractSpec.contractKind === "СПокупателем" ? "С покупателем" : "С поставщиком"}» с ` +
          `«${cpPick?.name ?? draft.counterparty}» нет. Создать договор? Уточните вид договора и номер/дату, если есть.` +
          (contractPick.candidates.length
            ? ` Другие договоры: ${listText(contractPick.candidates, contractSpec.contractKind)} — если нужен один ` +
              "из них, назовите его."
            : ""),
      });
      actions.push({
        tool: "write.catalog.create_contract",
        args: { counterpartyRef: cpRef, ...(orgRef ? { organization: orgRef } : {}) },
        note: "Вид договора (kind) спросите у бухгалтера, сами не выбирайте.",
      });
    }
  }

  if (currency) {
    add("currency", "Валюта", true, currency);
    if (currency.status === "not_found" || currency.status === "missing")
      questions.push({
        field: "currency",
        text: `Валюта: ${currency.note ?? "укажите код (398, 840) или KZT/USD"}`,
      });
  }
  // Поступление услуг тоже показывает валюту (явная/договор/тенге): образец сверяется строго по ней.
  if (spec.kind === "services_receipt" && receiptCurrency) {
    add("currency", "Валюта", true, receiptCurrency);
    if (receiptCurrency.status === "not_found" || receiptCurrency.status === "missing")
      questions.push({
        field: "currency",
        text: `Валюта: ${receiptCurrency.note ?? "укажите код (398, 840) или KZT/USD"}`,
      });
  }
  if (bank) {
    add("bank_account", "Банковский счёт", false, bank);
    if (bank.status === "choose" || bank.status === "not_found")
      questions.push({
        field: "bank_account",
        text: `Банковский счёт организации: ${listText(bank.candidates)}?`,
      });
  }
  if (draft.knp) add("knp", "КНП", false, { status: "found", value: draft.knp, note: "из запроса" });
  if (spec.kind === "services_receipt") {
    if (draft.incomingNumber)
      add("incoming_number", "Входящий номер", false, { status: "found", value: draft.incomingNumber });
    if (draft.incomingDate)
      add("incoming_date", "Входящая дата", false, { status: "found", value: draft.incomingDate });
  }

  // ── Строки «Услуги» ──
  // В ответе строки — одной таблицей lines (услуга, количество, цена, ставка, статья, примечание); поля строк для
  // проверки готовности (services[i].nomenclature и т.д.) остаются внутри, вопросы и варианты — под теми же ключами.
  if (!draft.rows.length) {
    add("services", "Услуги", true, { status: "missing", note: "в черновике нет строк services" });
    questions.push({ field: "services", text: "Какие услуги, в каком количестве и по какой цене?" });
  }
  const shared = new Map<string, number>(); // ключ запроса → номер строки, где уже лежат варианты
  // Образец переносит счёт/статью только на покрытые им услуги; остальным строкам — ничего.
  const sampleCovers = new Set(sample?.covers ?? []);
  const lines: ResolvedDraft["lines"] = [];
  const lineRows: PreparedLine[] = [];
  let articleRef: string | undefined;
  let missingQ: { field: string; text: string } | undefined; // вопрос о не найденных услугах
  let missingNames = 0; // разных не найденных названий (= действий create_nomenclature с not_found)
  const missingLines: number[] = []; // строки с не найденной услугой, с повторами
  const byLine =
    (vatPayer || draft.rows.some((r) => r.vatRate || r.vatRateRef)) && input.vatOptions
      ? await lineRatePicks(
          conn,
          {
            invoice: spec.kind === "invoice",
            organization: orgPick.status === "found" ? orgRef : undefined,
            counterparty: cpPick?.status === "found" ? cpRef : undefined,
            currency: currency?.guid,
            date,
          },
          draft.rows.map((line) => {
            const found = line.nomenclature ? noms.get(nomKey(line.nomenclature)) : undefined;
            return {
              rate: line.vatRate,
              selected: line.vatRateRef,
              kind: "service" as const,
              item: found?.status === "found" ? found.guid : undefined,
            };
          }),
          input.vatOptions,
        )
      : undefined;
  for (const [i, row] of draft.rows.entries()) {
    const at = `services[${i}]`;
    const nomField = `${at}.nomenclature`;
    const out: PreparedLine = { line: i + 1, status: "missing", quantity: row.quantity };
    const lineNotes: string[] = [];
    lineRows.push(out);
    let ref: string | undefined;
    if (!row.nomenclature) {
      add(nomField, "Услуга", true, { status: "missing", note: "не указана" });
      lineNotes.push("услуга не указана");
      questions.push({ field: nomField, text: `Строка ${i + 1}: какая услуга?` });
    } else {
      const key = nomKey(row.nomenclature);
      const pick = noms.get(key)!;
      const first = shared.get(key);
      add(nomField, "Услуга", true, first ? { ...pick, candidates: [] } : pick);
      Object.assign(out, {
        status: pick.status,
        ...(pick.guid ? { guid: pick.guid } : {}),
        ...(pick.name ? { name: pick.name } : {}),
      });
      // Найдено точно — без примечания; повтор запроса — ссылка на строку с вариантами и вопросом. Не найдено —
      // название уже в действии create_nomenclature этой строки, ««…» в справочнике нет» не повторяем.
      if (first) lineNotes.push(`как строка ${first}`);
      else if (
        pick.note &&
        pick.status !== "found" &&
        !(pick.status === "not_found" && pick.note.startsWith("«"))
      )
        lineNotes.push(pick.note);
      if (!first) shared.set(key, i + 1);
      ref = pick.status === "found" || pick.status === "probable" ? pick.guid : undefined;
      if (!first) {
        const name = capitalize(row.nomenclature);
        const weak = pick.status === "choose" && pick.candidates.every((c) => c.score < 0.9);
        if (pick.status === "probable")
          questions.push({
            field: nomField,
            text: `«${pick.name}» подходит для «${row.nomenclature}»? Если нужна другая услуга — назовите точное название.`,
          });
        else if (pick.status === "choose")
          questions.push({
            field: nomField,
            text: pick.candidates.length
              ? `«${row.nomenclature}»: ${listText(pick.candidates)} подходит? Если нужна другая услуга — назовите точное название${weak ? " или заведите новую" : ""}.`
              : `«${row.nomenclature}»: ${pick.note ?? "уточните услугу"}.`,
          });
        else if (pick.status === "not_found") {
          // Один вопрос на все не найденные услуги: у первой — на её месте, со второй — общий (ниже).
          if (!missingQ) {
            missingQ = {
              field: nomField,
              text: `Услуги «${name}» в базе нет. Завести новую услугу с этим названием?`,
            };
            questions.push(missingQ);
          }
          missingNames++;
        }
        if (pick.status === "not_found" || weak)
          actions.push({
            tool: "write.catalog.create_nomenclature",
            args: { name, isService: true },
            line: i + 1,
          });
      }
      if (pick.status === "not_found") missingLines.push(i + 1);
    }
    const quantityField = `${at}.quantity`;
    if (row.quantityInvalid) {
      add(quantityField, "Количество", true, {
        status: "not_found",
        note: `«${row.quantityInvalid}» — не количество: укажите число больше 0`,
      });
      lineNotes.push(`количество «${row.quantityInvalid}» — не число больше 0`);
      questions.push({
        field: quantityField,
        text: `Строка ${i + 1}: какое количество${row.nomenclature ? ` «${row.nomenclature}»` : ""}? Указано «${row.quantityInvalid}» — нужно число больше 0.`,
      });
    }
    const priceField = `${at}.price`;
    if (row.priceInvalid) {
      add(priceField, "Цена", true, {
        status: "not_found",
        note: `«${row.priceInvalid}» — не цена: укажите число 0 или больше`,
      });
      lineNotes.push(`цена «${row.priceInvalid}» — не число`);
      questions.push({
        field: priceField,
        text: `Строка ${i + 1}: какая цена${row.nomenclature ? ` «${row.nomenclature}»` : ""}? Указано «${row.priceInvalid}» — нужно число 0 или больше.`,
      });
    } else if (row.price === undefined) {
      add(priceField, "Цена", true, { status: "missing", note: `количество ${row.quantity}` });
      lineNotes.push("цена не указана");
      questions.push({
        field: priceField,
        text: `Строка ${i + 1}: какая цена${row.nomenclature ? ` «${row.nomenclature}»` : ""}?`,
      });
    } else {
      add(priceField, "Цена", true, { status: "found", value: row.price });
      out.price = row.price;
    }
    let vatRate: string | undefined;
    let vatRateRef: string | undefined;
    if (vatPayer || (byLine && (row.vatRate || row.vatRateRef))) {
      const rate = row.vatRate ?? "16%";
      const rp = byLine?.[i] ?? ratePicks.get(rate)!;
      add(`${at}.vat_rate`, "Ставка НДС", true, {
        ...rp,
        status: rp.status === "found" && !row.vatRate ? "default" : rp.status,
      });
      out.vatRate = rate;
      if (rp.status !== "found") {
        lineNotes.push(rp.note ?? "ставка НДС не найдена");
        questions.push({
          field: `${at}.vat_rate`,
          text: `Строка ${i + 1}: ставка НДС? ${rp.note ?? ""}`.trim(),
        });
      }
      vatRate = rate;
      if (spec.kind === "services_receipt" || row.vatRateRef || (byLine && rp.candidates.length > 1)) {
        vatRateRef = rp.guid;
        if (rp.guid) out.vatRateRef = rp.guid;
        if (rp.note && rp.status === "found") lineNotes.push(rp.note);
      }
    }
    if (spec.kind === "services_receipt") {
      const field = `${at}.cost_article`;
      const given = row.costArticle ? articles.get(row.costArticle) : undefined;
      if (given) {
        // Явно введённая статья приоритетнее образца: образец её не перетирает.
        add(field, "Статья затрат", true, given);
        if (given.status === "found" || given.status === "probable") {
          articleRef ??= given.guid;
          out.costArticle = given.name;
        }
        if (given.status !== "found") {
          lineNotes.push(`статья затрат: ${given.note ?? given.status}`);
          questions.push({
            field,
            text: given.candidates.length
              ? `Статья затрат «${row.costArticle}»: ${listText(given.candidates)}?`
              : `Статьи затрат «${row.costArticle}» нет — назовите существующую.`,
          });
        }
      } else if (sample?.article && ref && sampleCovers.has(ref)) {
        add(field, "Статья затрат", true, {
          status: "default",
          guid: sample.article.guid,
          name: sample.article.name,
          candidates: [],
        });
        out.costArticle = sample.article.name;
        articleRef ??= sample.article.guid;
      } else if (sample && ref && !sampleCovers.has(ref)) {
        // Образец покрывает другие услуги черновика — на эту строку ничего не переносим.
        add(field, "Статья затрат", true, {
          status: "missing",
          note: "образец эту услугу не содержит — укажите статью затрат явно",
        });
        lineNotes.push("статья затрат не указана, в образце нет этой услуги");
        questions.push({
          field,
          text: `Строка ${i + 1}: какая статья затрат? (образец эту услугу не содержит)`,
        });
      } else if (sample?.costSubconto && (!ref || sampleCovers.has(ref))) {
        add(field, "Статья затрат", true, { status: "missing" });
        lineNotes.push("нужна статья затрат (у счёта затрат есть субконто «Статьи затрат»)");
        questions.push({ field, text: `Строка ${i + 1}: какая статья затрат?` });
      } else if (sampleConflict) {
        // Подходящего образца нет (чужой/будущий/без полей) — без автопереноса, требуем явную статью.
        add(field, "Статья затрат", true, {
          status: "missing",
          note: "подходящего образца нет — укажите статью затрат явно",
        });
        lineNotes.push("статья затрат не указана, образец не подошёл");
        questions.push({ field, text: `Строка ${i + 1}: какая статья затрат? (${sampleConflict})` });
      }
    }
    if (lineNotes.length) out.note = lineNotes.join("; ");
    if (ref && row.price !== undefined && !row.quantityInvalid && !row.priceInvalid)
      lines.push({
        ref,
        quantity: row.quantity,
        price: row.price,
        ...(row.description ? { content: row.description } : {}),
        ...(vatRate ? { vatRate } : {}),
        ...(vatRateRef ? { vatRateRef } : {}),
      });
  }

  if (missingQ && missingNames > 1)
    Object.assign(missingQ, {
      field: "services",
      text:
        `В базе нет ${missingNames} ${plural(missingNames, ["услуги", "услуг", "услуг"])} (строки ` +
        `${lineRanges(missingLines)}): названия — в actions create_nomenclature (line — строка). Завести новые ` +
        "услуги с этими названиями?",
    });

  // ── Заметки ──
  notes.push(
    vatPayer
      ? "НДС: организация — плательщик НДС (по карточке); ставка строки по умолчанию 16%" +
          (draft.rows.some((r) => !r.vatRate) ? " — уточните, если иная." : ".")
      : card
        ? "НДС не начисляется: организация не плательщик НДС (по карточке)."
        : "Статус НДС определится после выбора организации.",
  );
  const noQuantity = lineRows.filter((_, i) => !draft.rows[i]!.quantityGiven).map((l) => l.line);
  if (noQuantity.length)
    notes.push(
      noQuantity.length === draft.rows.length
        ? "Количество не указано — 1."
        : `Количество не указано в строках ${noQuantity.join(", ")} — 1.`,
    );
  if (!vatPayer && card && draft.rows.some((r) => r.vatRate))
    notes.push("Ставка НДС в строках задана, но организация не плательщик НДС — проверьте статус в 1С.");
  if (spec.kind === "services_sale" && !saleSampleOk)
    notes.push(
      saleSampleConflict ??
        "Образца проведённой реализации услуг этой организации нет — счета строк инструмент записи не подставит; проверьте их в предпросмотре.",
    );
  if (spec.kind === "services_receipt")
    notes.push(
      sample
        ? `Счёт затрат${sample.expenseAccount ? ` ${sample.expenseAccount}` : ""}` +
            (sample.article && draft.rows.some((r) => !r.costArticle)
              ? `, статья затрат «${sample.article.name}»`
              : "") +
            ` и настройки учёта — по образцу: поступление № ${sample.number} от ${sample.date}.`
        : (sampleConflict ??
            "Проведённого поступления услуг этой организации нет — счёт затрат (expenseAccount) и статью затрат уточните у бухгалтера."),
    );
  notes.push("Суммы и НДС API не считает — их покажет предпросмотр записи.");

  // Не больше 60 строк вариантов: длинные списки укорачиваются.
  const total = () => Object.values(candidates).reduce((n, l) => n + l.length, 0);
  if (total() > PREPARE_LIMIT.rows) {
    while (total() > PREPARE_LIMIT.rows) {
      const longest = Object.entries(candidates).sort(([, a], [, b]) => b.length - a.length)[0]!;
      if (longest[1].length <= 3) break;
      candidates[longest[0]] = longest[1].slice(0, -1);
    }
    notes.push(`Вариантов много — показано не больше ${PREPARE_LIMIT.rows}; уточните строки.`);
  }

  // ── Итог ──
  // probable — значение подставлено, но вопрос задан: не готово, пока бухгалтер не подтвердит.
  const settled = (f: PreparedField) => !f.required || ["found", "default", "will_create"].includes(f.status);
  const ready =
    !questions.length && !actions.length && fields.every(settled) && lines.length === draft.rows.length;
  const covered = new Set(actions.map((a) => a.tool));
  const onlyMissing =
    actions.length > 0 &&
    questions.every((q) => {
      const f = fields.find((x) => x.field === q.field);
      return (
        q === missingQ ||
        f?.status === "not_found" ||
        (q.field.endsWith(".nomenclature") &&
          covered.has("write.catalog.create_nomenclature") &&
          f?.status === "choose")
      );
    });
  if (actions.length) notes.push("Ничего не создано.");
  let writeWith: DocumentPreparation["writeWith"];
  if (ready) {
    const resolved: ResolvedDraft = {
      organization: orgRef!,
      counterparty: cpRef!,
      // will_create при договорах другого вида — «б/н»: без contract инструмент записи снова спросит.
      contract:
        contractPick?.status === "found" || contractPick?.status === "probable"
          ? contractPick.guid
          : contractPick?.status === "will_create"
            ? contractPick.contractArg
            : undefined,
      date,
      currency: draft.currency ? currency?.guid : undefined,
      bankAccount: draft.bankAccount ? bank?.guid : undefined,
      knp: draft.knp,
      incomingNumber: draft.incomingNumber,
      incomingDate: draft.incomingDate,
      sampleRef: sample?.ref,
      expenseAccount: sample?.expenseAccount,
      costArticle: articleRef,
      lines,
    };
    writeWith = { tool: spec.writeWith.tool, args: spec.writeWith.toArgs(resolved) };
    notes.push(
      "Дальше — предпросмотр записи (confirm=false), согласие бухгалтера, confirm=true с operationId.",
    );
  }
  return {
    ready,
    nextStep: ready ? "write_preview" : onlyMissing ? "create_missing" : "ask_user",
    documentType: spec.kind,
    entitySet: spec.entitySet,
    title: spec.title,
    date,
    ...(orgRef ? { organization: { guid: orgRef, name: orgPick.name ?? "", vatPayer } } : {}),
    // шапка; строки — таблицей lines
    fields: fields.filter((f) => !f.field.startsWith("services[")),
    // один порядок колонок: строка, статус, услуга, количество, цена, ставка, статья, примечание
    lines: lineRows.map((l) => ({
      line: l.line,
      status: l.status,
      ...(l.guid ? { guid: l.guid } : {}),
      ...(l.name ? { name: l.name } : {}),
      quantity: l.quantity,
      ...(l.price !== undefined ? { price: l.price } : {}),
      ...(l.vatRate ? { vatRate: l.vatRate } : {}),
      ...(l.costArticle ? { costArticle: l.costArticle } : {}),
      ...(l.note ? { note: l.note } : {}),
    })),
    candidates,
    questions,
    ...(actions.length ? { consent: CONSENT, actions } : {}),
    ...(writeWith ? { writeWith } : {}),
    notes: [...new Set(notes)],
    elapsedMs: Math.round(performance.now() - started),
  };
}

export type { PrepareDocSpec, PrepareKind };
export { PREPARE_DOCUMENTS, prepareDocSpec } from "./registry.js";
