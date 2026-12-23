import { externalDate } from "./bank-dates.js";
import { DOCUMENTS } from "../config/mapping.js";
import type { Connection } from "../context.js";
import { minorUnits } from "../odata/document-totals.js";
import { ODataError } from "../odata/errors.js";
import { EMPTY_GUID, guidValue } from "../odata/guid.js";
import { fetchByKeys } from "../odata/pagination.js";
import { and, cmp, odataGuid } from "../odata/query.js";
import { AUXILIARY_READ, getWithTables } from "../odata/tabular.js";
import type { MetadataMap } from "../types/odata.js";
import { activeDocuments } from "../odata/active-documents.js";

type Row = Record<string, unknown>;
const section = "РасшифровкаПлатежа";
const rowBasis = "СчетНаОплату_Key";
const headerBasis = "ДокументОснование";
const headerType = "ДокументОснование_Type";
const scopeLimit = 120;

const asRow = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
const ref = (value: unknown) => {
  const valueRef = guidValue(value);
  return valueRef === EMPTY_GUID ? undefined : valueRef;
};
const kindOf = (value: unknown) =>
  typeof value === "string" ? value.trim().replace(/^StandardODATA\./, "") : undefined;

type Payment = {
  id: string;
  entitySet: string;
  number: string;
  date: string;
  amount: number;
  currencyRef: string;
  currency?: string;
  currencyLabel?: string;
  posted: boolean;
  deleted: false;
  /** Счёт, к которому привязан платёж: точная ссылка и вид из основания. */
  basisRef: string;
  basisType: string;
  /** Вид операции 1С (ВидОперации), когда опубликован и заполнен. */
  operation?: string;
  /** Номер входящего документа банка, когда опубликован и заполнен. */
  incomingNumber?: string;
  /** Дата входящего документа банка (ДатаВходящегоДокумента), когда опубликована и корректна. Не смешивать с date. */
  incomingDate?: string;
  matchReasons: string[];
  matchedRowCount: number;
  matchedAmount?: number;
};

export type InvoicePayment = Payment;
export interface InvoicePaymentCheck {
  status: "found" | "none" | "incomplete";
  complete: boolean;
  needsChoice: boolean;
  settlementVerified: false;
  explanation: string;
  basis: Basis;
  scope: SearchScope;
}
export interface InvoicePaymentsResult {
  linkedPayments: InvoicePayment[];
  linkedPaymentCheck: InvoicePaymentCheck;
}
type Basis = { id: string; entitySet: string; number: string; date: string };
type Status = "found" | "none" | "incomplete" | "unverified_basis";
type SearchScope = { searchedEntitySets: string[]; maxCandidatesPerSet: number; examined: number };

function result(
  status: Status,
  complete: boolean,
  explanation: string,
  payments: Payment[] = [],
  basis?: Basis,
  scope?: SearchScope,
) {
  return {
    linkedPayments: payments,
    linkedPaymentCheck: {
      status,
      complete,
      needsChoice: status !== "none",
      settlementVerified: false,
      explanation,
      ...(basis ? { basis } : {}),
      ...(scope ? { scope } : {}),
    },
  };
}

function readBasisInput(input: Row) {
  const datum = asRow(input.basis);
  const inputs = [
    input.basisRef,
    input[headerBasis],
    input.ДокументОснование_Key,
    typeof input.basis === "object" ? (datum.ref ?? datum.id ?? datum.guid) : input.basis,
  ].filter((value) => value != null && value !== "");
  const types = [input[headerType], datum.entitySet ?? datum.type].filter(
    (value) => value != null && value !== "",
  );
  const ids = new Set(inputs.map(ref));
  const invoiceTypes = new Set(types.map(kindOf));
  const noBasis =
    inputs.length === 1 &&
    !types.length &&
    typeof inputs[0] === "string" &&
    /^(?:none|без (?:документа[- ])?основания)$/i.test(inputs[0].trim());
  return {
    present: !noBasis && (inputs.length > 0 || types.length > 0 || input.basis != null),
    id: ids.size === 1 ? [...ids][0] : undefined,
    entity: invoiceTypes.size === 1 ? [...invoiceTypes][0] : undefined,
    invalid: ids.size !== 1 || ids.has(undefined) || invoiceTypes.size > 1 || invoiceTypes.has(undefined),
  };
}

function paymentProjection(
  row: Row,
  set: string,
  basis: Basis,
  organization: string,
  counterparty: string,
  breakdownPublished: boolean,
): Payment | undefined {
  const id = ref(row.Ref_Key);
  if (
    !id ||
    ref(row.Организация_Key) !== organization ||
    ref(row.Контрагент_Key) !== counterparty ||
    row.DeletionMark !== false ||
    typeof row.Posted !== "boolean"
  )
    return;
  const header = ref(row[headerBasis]) === basis.id && kindOf(row[headerType]) === basis.entitySet;
  const rows = row[section];
  const matching =
    breakdownPublished && Array.isArray(rows)
      ? rows.map(asRow).filter((item) => ref(item[rowBasis]) === basis.id)
      : [];
  if (!header && !matching.length) return;
  const amount = minorUnits(row.СуммаДокумента);
  const currencyRef = ref(row.ВалютаДокумента_Key);
  if (
    amount === undefined ||
    amount < 0n ||
    !Number.isSafeInteger(Number(amount)) ||
    !currencyRef ||
    typeof row.Number !== "string" ||
    typeof row.Date !== "string"
  )
    return;
  const parts = matching.map((item) => minorUnits(item.СуммаПлатежа));
  const knownParts =
    parts.length && parts.every((part) => part !== undefined && part >= 0n)
      ? parts.reduce<bigint>((sum, part) => sum + (part ?? 0n), 0n)
      : undefined;
  const operation = typeof row.ВидОперации === "string" ? row.ВидОперации.trim() : "";
  const incomingDate = externalDate(row.ДатаВходящегоДокумента);
  const incomingNumber =
    typeof row.НомерВходящегоДокумента === "string" ? row.НомерВходящегоДокумента.trim() : "";
  return {
    id,
    entitySet: set,
    number: row.Number,
    date: row.Date,
    amount: Number(amount) / 100,
    currencyRef,
    ...(typeof row.ВалютаДокументаКод === "string" ? { currency: row.ВалютаДокументаКод } : {}),
    posted: row.Posted,
    deleted: false,
    basisRef: basis.id,
    basisType: basis.entitySet,
    ...(operation ? { operation } : {}),
    ...(incomingNumber ? { incomingNumber } : {}),
    ...(incomingDate ? { incomingDate } : {}),
    matchReasons: [
      ...(header ? ["Основание в шапке совпадает по ссылке и виду"] : []),
      ...(matching.length ? ["Ссылка на счёт совпадает в расшифровке платежа"] : []),
    ],
    matchedRowCount: matching.length,
    ...(knownParts !== undefined && matching.length && knownParts <= amount
      ? { matchedAmount: Number(knownParts) / 100 }
      : {}),
  };
}

async function paymentsIn(
  conn: Connection,
  meta: MetadataMap,
  set: string,
  basis: Basis,
  organization: string,
  counterparty: string,
) {
  const props = new Map(meta.entities.get(set)?.properties.map((p) => [p.name, p.type]));
  if (!props.size) return { payments: [], complete: false, examined: 0 };
  const common = [
    "Ref_Key",
    "Number",
    "Date",
    "Posted",
    "DeletionMark",
    "Организация_Key",
    "Контрагент_Key",
    "СуммаДокумента",
    "ВалютаДокумента_Key",
  ];
  if (!common.every((name) => props.has(name))) return { payments: [], complete: false, examined: 0 };
  const header = props.has(headerBasis) && props.has(headerType);
  const rowType =
    /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(props.get(section) ?? "")?.[1] ?? `${set}_${section}`;
  const rowMeta = meta.entities.get(rowType);
  const breakdown = props.has(section) && (!rowMeta || rowMeta.properties.some((p) => p.name === rowBasis));
  if (!header && !breakdown) return { payments: [], complete: false, examined: 0 };
  const scope = and(
    cmp("Организация_Key", "eq", odataGuid(organization)),
    cmp("Контрагент_Key", "eq", odataGuid(counterparty)),
    cmp("DeletionMark", "eq", "false"),
  );
  const select = [
    ...common,
    ...(header ? [headerBasis, headerType] : []),
    ...(breakdown ? [section] : []),
    ...(props.has("ВалютаДокументаКод") ? ["ВалютаДокументаКод"] : []),
    ...(props.has("ВидОперации") ? ["ВидОперации"] : []),
    ...(props.has("НомерВходящегоДокумента") ? ["НомерВходящегоДокумента"] : []),
    ...(props.has("ДатаВходящегоДокумента") ? ["ДатаВходящегоДокумента"] : []),
  ];
  // Typical 1С publications reject composite casts and collection predicates on these resources.
  const page = await getWithTables(
    conn,
    meta,
    set,
    { filter: scope, select, orderby: "Date desc, Ref_Key asc", top: scopeLimit },
    AUXILIARY_READ,
  ).catch(() => undefined);
  if (!Array.isArray(page?.value)) return { payments: [], complete: false, examined: 0 };
  const rows = page.value.slice(0, scopeLimit).map(asRow);
  const active = new Set(activeDocuments(rows));
  const payments = new Map<string, Payment>();
  let incomplete = false;
  for (const row of rows) {
    const payment =
      active.has(row) && paymentProjection(row, set, basis, organization, counterparty, breakdown);
    if (payment) payments.set(payment.id, payment);
    else if (
      row.DeletionMark !== true &&
      ref(row.Организация_Key) === organization &&
      ref(row.Контрагент_Key) === counterparty &&
      ((breakdown && !Array.isArray(row[section])) ||
        (ref(row[headerBasis]) === basis.id && kindOf(row[headerType]) === basis.entitySet) ||
        (Array.isArray(row[section]) && row[section].some((line) => ref(asRow(line)[rowBasis]) === basis.id)))
    )
      incomplete = true;
  }
  return {
    payments: [...payments.values()],
    complete:
      !incomplete && page.value.length < scopeLimit && !page["odata.nextLink"] && !page["@odata.nextLink"],
    examined: rows.length,
  };
}

async function addCurrencyCodes(conn: Connection, meta: MetadataMap, payments: Payment[]) {
  const set = "Catalog_Валюты";
  const props = new Set(meta.entities.get(set)?.properties.map((p) => p.name));
  // Code in a 1C currency catalogue can be numeric. Preserve it and
  // expose an independently resolved alphabetic label for human answers.
  const missing = [
    ...new Set(payments.filter((p) => !p.currency || /^\d+$/.test(p.currency)).map((p) => p.currencyRef)),
  ];
  if (!missing.length || !props.has("Ref_Key") || !props.has("Code")) return;
  const select = [
    "Ref_Key",
    "Code",
    ...["DeletionMark", "БуквенныйКод", "Description"].filter((k) => props.has(k)),
  ];
  const loaded = await fetchByKeys(conn.client, set, missing, { select }).catch(() => undefined);
  if (!loaded || loaded.truncated) return;
  for (const payment of payments) {
    const matches = loaded.rows.filter((row) => ref(row.Ref_Key) === payment.currencyRef);
    const row = matches[0];
    if (matches.length !== 1 || !row || row.DeletionMark !== false || typeof row.Code !== "string") continue;
    if (payment.currency && payment.currency !== row.Code.trim()) continue;
    if (!payment.currency) payment.currency = row.Code.trim();
    const labels = new Set(
      [row.БуквенныйКод, row.Description, row.Code]
        .filter((label): label is string => typeof label === "string" && /^[A-Za-z]{3}$/.test(label.trim()))
        .map((label) => label.trim().toUpperCase()),
    );
    if (labels.size === 1) payment.currencyLabel = [...labels][0];
  }
}

/** A separate read-only check for exact links. Own bank account and amount are never matching criteria. */
export async function findLinkedPayments(
  conn: Connection,
  entitySet: string,
  organization: string | undefined,
  input: Row,
  knownCounterparty?: string,
  retainBasis?: (entitySet: string, document: Row) => void,
) {
  const requested = readBasisInput(input);
  if (!requested.present) return;
  const org = ref(organization);
  const outgoing = DOCUMENTS.bankOut.some((set) => set === entitySet);
  const invoiceSets: readonly string[] = outgoing ? DOCUMENTS.supplierInvoice : DOCUMENTS.customerInvoice;
  // Receipts and sales can be payment bases too. The invoice-specific
  // duplicate check cannot substitute one object type for another.
  const deliveries: readonly string[] = outgoing ? DOCUMENTS.purchases : DOCUMENTS.sales;
  if (!requested.invalid && requested.id && requested.entity && deliveries.includes(requested.entity)) return;
  if (
    requested.invalid ||
    !requested.id ||
    !org ||
    (requested.entity && !invoiceSets.includes(requested.entity))
  )
    return result("unverified_basis", false, "Уточните ссылку, вид счёта и организацию платежа.");
  const meta = await conn.getMetadata().catch(() => undefined);
  if (!meta)
    return result("unverified_basis", false, "Не удалось прочитать описание счёта в выбранной базе.");
  const locations = await Promise.allSettled(
    invoiceSets
      .filter((set) => meta.entities.has(set) && (!requested.entity || set === requested.entity))
      .map(async (set) => ({
        set,
        row: await conn.client.getEntity(`${set}(${odataGuid(requested.id!)})`).catch((error: unknown) => {
          if (error instanceof ODataError && error.kind === "not_found") return undefined;
          throw error;
        }),
      })),
  );
  if (locations.some((location) => location.status === "rejected"))
    return result("unverified_basis", false, "Не удалось проверить карточку счёта в выбранной базе.");
  const hits = locations.flatMap((location) =>
    location.status === "fulfilled" && ref(location.value.row?.Ref_Key) === requested.id
      ? [location.value]
      : [],
  );
  const hit = hits.length === 1 ? hits[0] : undefined;
  const cp = ref(hit?.row?.Контрагент_Key);
  const requestedParties = [
    input.counterparty,
    input.Контрагент_Key,
    input.counterpartyRef,
    input.buyer,
    input.supplier,
  ].filter((value) => value != null && value !== "");
  if (
    !hit?.row ||
    ref(hit.row.Организация_Key) !== org ||
    !activeDocuments([hit.row]).length ||
    !cp ||
    (knownCounterparty && cp !== ref(knownCounterparty)) ||
    requestedParties.some((party) => (ref(party) ?? ref(knownCounterparty)) !== cp)
  )
    return result(
      "unverified_basis",
      false,
      "Не удалось подтвердить точный счёт и контрагента в выбранной организации.",
    );
  const basis = {
    id: requested.id,
    entitySet: hit.set,
    number: String(hit.row.Number ?? ""),
    date: String(hit.row.Date ?? ""),
  };
  // Reuse this verified read for the document projection within the same prepare request.
  retainBasis?.(hit.set, hit.row);
  const sets = (outgoing ? DOCUMENTS.bankOut : DOCUMENTS.bankIn).filter((set) => meta.entities.has(set));
  const scans = await Promise.all(sets.map((set) => paymentsIn(conn, meta, set, basis, org, cp)));
  const scope = {
    searchedEntitySets: sets,
    maxCandidatesPerSet: scopeLimit,
    examined: scans.reduce((total, scan) => total + scan.examined, 0),
  };
  const payments = scans.flatMap((scan) => scan.payments).sort((a, b) => b.date.localeCompare(a.date));
  await addCurrencyCodes(conn, meta, payments);
  const complete = scans.length > 0 && scans.every((scan) => scan.complete);
  if (payments.length)
    return result(
      "found",
      complete,
      "По этому счёту найдены связанные документы. Укажите их номер, сумму и статус. Проведение поручения не подтверждает поступление или списание денег и полную оплату счёта.",
      payments,
      basis,
      scope,
    );
  return complete
    ? result("none", true, "Точные ссылки на этот счёт в проверенных платежах не найдены.", [], basis, scope)
    : result(
        "incomplete",
        false,
        "Не удалось полностью проверить связанные платежи. Сверьте их в журнале 1С.",
        [],
        basis,
        scope,
      );
}

const invoiceSetsAll: readonly string[] = [...DOCUMENTS.customerInvoice, ...DOCUMENTS.supplierInvoice];

function directionOfInvoice(invoiceEntitySet: string): readonly string[] | undefined {
  if ((DOCUMENTS.customerInvoice as readonly string[]).includes(invoiceEntitySet)) return DOCUMENTS.bankIn;
  if ((DOCUMENTS.supplierInvoice as readonly string[]).includes(invoiceEntitySet)) return DOCUMENTS.bankOut;
  return undefined;
}

function invoiceExplanation(found: boolean): string {
  return found
    ? "Платёж связан со счётом только явной ссылкой: основание в шапке совпадает по ссылке и виду либо ссылка на счёт совпадает в расшифровке платежа. " +
        "Платёжное поручение — это распоряжение банку, оно не подтверждает зачисление или списание денег и полную оплату счёта; " +
        "факт движения денег подтверждает только ордер или выписка. Сверьте номер, сумму и статус каждого документа."
    : "Связь ищется только по явной ссылке на счёт (шапка или строка расшифровки). " +
        "Совпадение суммы без ссылки связью не считается. " +
        "Платёжное поручение не заявляет о банковском зачислении или списании.";
}

/**
 * Обратное направление findLinkedPayments: для карточки счёта вернуть реальные
 * связанные платежи всех опубликованных платёжных типов этого направления.
 * Только чтение, только точные ссылки (шапка ДокументОснование + вид либо
 * строка РасшифровкаПлатежа со счётом). Собственный счёт организации и сумма
 * критериями не являются. Удалённые, непроведённые без Posted, чужие
 * организации/контрагенты исключаются. Никогда не бросает исключение:
 * при недоступности возвращает incomplete.
 */
export async function findPaymentsForInvoice(
  conn: Connection,
  invoiceEntitySet: string,
  invoice: {
    id: string;
    organization: string;
    counterparty: string;
    currency?: string;
    number?: string;
    date?: string;
  },
): Promise<InvoicePaymentsResult | undefined> {
  const direction = directionOfInvoice(invoiceEntitySet);
  const id = ref(invoice.id);
  const org = ref(invoice.organization);
  const cp = ref(invoice.counterparty);
  if (!direction || !id || !org || !cp) return undefined;
  const basis: Basis = {
    id,
    entitySet: invoiceEntitySet,
    number: typeof invoice.number === "string" ? invoice.number : "",
    date: typeof invoice.date === "string" ? invoice.date : "",
  };
  const fail = (explanation: string, scope?: SearchScope): InvoicePaymentsResult => ({
    linkedPayments: [],
    linkedPaymentCheck: {
      status: "incomplete",
      complete: false,
      needsChoice: false,
      settlementVerified: false,
      explanation,
      basis,
      ...(scope ? { scope } : {}),
    } as InvoicePaymentCheck,
  });
  let meta;
  try {
    meta = await conn.getMetadata();
  } catch {
    return fail("Не удалось прочитать описание базы: связанные платежи не подтверждены.");
  }
  if (!meta) return fail("Не удалось прочитать описание базы: связанные платежи не подтверждены.");
  const sets = direction.filter((set) => meta.entities.has(set));
  const scope: SearchScope = { searchedEntitySets: sets, maxCandidatesPerSet: scopeLimit, examined: 0 };
  if (!sets.length)
    return fail("Платёжные документы этого направления не опубликованы в выбранной базе.", scope);
  let scans;
  try {
    scans = await Promise.all(sets.map((set) => paymentsIn(conn, meta, set, basis, org, cp)));
  } catch {
    return fail("Не удалось полностью проверить связанные платежи. Сверьте их в журнале 1С.", scope);
  }
  scope.examined = scans.reduce((total, scan) => total + scan.examined, 0);
  const payments = scans.flatMap((scan) => scan.payments).sort((a, b) => b.date.localeCompare(a.date));
  try {
    await addCurrencyCodes(conn, meta, payments);
  } catch {
    // Коды валют — удобство: скрывать платежи из-за них нельзя.
  }
  const complete = scans.length > 0 && scans.every((scan) => scan.complete);
  if (payments.length)
    return {
      linkedPayments: payments,
      linkedPaymentCheck: {
        status: "found",
        complete,
        needsChoice: false,
        settlementVerified: false,
        explanation: invoiceExplanation(true),
        basis,
        scope,
      },
    };
  return {
    linkedPayments: [],
    linkedPaymentCheck: {
      status: complete ? "none" : "incomplete",
      complete,
      needsChoice: false,
      settlementVerified: false,
      explanation: complete
        ? `${invoiceExplanation(false)} Точные ссылки на этот счёт в проверенных платежах не найдены.`
        : "Не удалось полностью проверить связанные платежи. Сверьте их в журнале 1С.",
      basis,
      scope,
    },
  };
}

export function isInvoiceEntitySet(entitySet: string): boolean {
  return invoiceSetsAll.some((set) => set === entitySet);
}
