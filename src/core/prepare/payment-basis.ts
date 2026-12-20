import { CATALOGS, DOCUMENTS } from "../../config/mapping.js";
import type { Connection } from "../../context.js";
import { contractActiveOn } from "../../odata/contracts.js";
import { decimalAmount } from "../../odata/decimal-input.js";
import { minorUnits } from "../../odata/document-totals.js";
import { EMPTY_GUID, guidValue, sameRef } from "../../odata/guid.js";
import { odataGuid } from "../../odata/query.js";
import type { MetadataMap } from "../../types/odata.js";
import type { DocumentFields } from "./document-fields.js";
import { textOf } from "./lookups.js";

type Row = Record<string, unknown>;

/** Allocation table shared by outgoing and incoming bank payments. */
export const BREAKDOWN = "РасшифровкаПлатежа";
/** Invoice link column inside the allocation table. */
export const ROW_INVOICE = "СчетНаОплату_Key";
/** Contract column inside the allocation table. */
export const ROW_CONTRACT = "ДоговорКонтрагента_Key";
/** Payment amount column inside the allocation table. */
export const ROW_AMOUNT = "СуммаПлатежа";

const asRow = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};

const validRef = (value: unknown): string | undefined => {
  const id = guidValue(value);
  return id && id !== EMPTY_GUID ? id : undefined;
};

/** Operation that pays an invoice for a bank payment set. Other operations (tax, advance lists) are not invoice payments. */
export function expectedPaymentOperation(paymentSet: string): string | undefined {
  if ((DOCUMENTS.bankOut as readonly string[]).includes(paymentSet)) return "ОплатаПоставщику";
  if ((DOCUMENTS.bankIn as readonly string[]).includes(paymentSet)) return "ОплатаПокупателя";
  return undefined;
}

/** Invoice sets that may prove a payment of the given payment set. */
export function expectedInvoiceSets(paymentSet: string): readonly string[] {
  if ((DOCUMENTS.bankOut as readonly string[]).includes(paymentSet)) return DOCUMENTS.supplierInvoice;
  if ((DOCUMENTS.bankIn as readonly string[]).includes(paymentSet)) return DOCUMENTS.customerInvoice;
  return [];
}

export interface VerifiedInvoice {
  entitySet: string;
  document: Row;
}

export interface InvoiceBasis {
  id: string;
  entitySet: string;
}

export interface BasisHint {
  path: string;
  value: string;
  label: string;
  source: "verified_basis";
}

export interface BasisBlock {
  field: string;
  label: string;
  text: string;
}

/**
 * Deep cause of the header-only link: the prepare flow used to copy only
 * `ДокументОснование`/`ДокументОснование_Type` into the payment preview.
 * The invoice card proves more — counterparty, currency, contract and the total —
 * but none of it reached the `РасшифровкаПлатежа` rows, so 1C kept the link in
 * the header while the contract, the row link/amounts, the currency and the
 * analytics stayed empty or accidental.
 *
 * This helper synthesizes the single allocation row that the verified invoice
 * proves, directly in the real preview payload (`writeWith.args` and
 * `writeWith.rest.body`). Everything else stays untouched:
 * - an explicitly set row, contract or partial amount of the accountant wins;
 *   a conflicting explicit value blocks with a question instead of an overwrite;
 * - without a single proven invoice, for another operation kind, with several
 *   allocation rows, with incomplete metadata or a non-Decimal-safe amount
 *   nothing is invented: the caller must ask or offer a typed alternative.
 */
export interface VerifiedBasisRefs {
  /** Contract from the invoice card, proven in this base (exists, active, same org and counterparty). Absent means: do not copy. */
  contractId?: string | undefined;
  /** The invoice names a contract, but it failed verification (deleted, missing, foreign scope or closed). */
  contractBroken: boolean;
  /** Org bank account from the invoice structural unit, proven in this base. Absent means: no suggestion. */
  bankAccountId?: string | undefined;
  /** Published bank-accounts catalog the suggested account was read from. */
  bankAccountSet?: string | undefined;
  /** Display name of the suggested account for user-facing messages. */
  bankAccountName?: string | undefined;
}

/** Structural-unit field on an invoice card: a composite link whose target may be a bank account, a cash desk or other. */
const STRUCT_UNIT = "СтруктурнаяЕдиница";
const STRUCT_UNIT_TYPE = "СтруктурнаяЕдиница_Type";
const BANK_SUFFIX = "БанковскиеСчета";

const kindOf = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const name = value.trim().replace(/^StandardODATA\./, "");
  return name || undefined;
};

const navTarget = (meta: MetadataMap, entityKey: string, navName: string): string | undefined => {
  const toType = meta.entities.get(entityKey)?.navigations?.find((n) => n.name === navName)?.toType;
  return kindOf(toType);
};

const closedOn = (row: Row, date: string): boolean => {
  const raw = String(row["ДатаЗакрытия"] ?? "").slice(0, 10);
  return !!raw && !raw.startsWith("0001") && raw <= date;
};

/**
 * Prove the references an invoice card carries for a payment built on it.
 * Reads at most two small cards (the named contract, the named structural unit),
 * never a history scan: the payment-side proof stays a single prepare request.
 * Returns undefined when the proof itself cannot run (no metadata or access);
 * the caller then keeps the previous behaviour instead of inventing a block.
 */
export async function verifyInvoiceBasisRefs(
  conn: Connection,
  opts: {
    invoice: VerifiedInvoice;
    paymentSet: string;
    org: string;
    counterparty?: string | undefined;
    currencyRef?: string | undefined;
    tengeRef?: string | undefined;
    date: string;
  },
): Promise<VerifiedBasisRefs | undefined> {
  const { invoice, paymentSet, org } = opts;
  if (!expectedPaymentOperation(paymentSet)) return undefined;
  if (!expectedInvoiceSets(paymentSet).includes(invoice.entitySet)) return undefined;
  let meta: MetadataMap;
  try {
    meta = await conn.getMetadata();
  } catch {
    return undefined;
  }
  if (!meta) return undefined;
  let available: ReadonlySet<string>;
  try {
    available = await conn.available();
  } catch {
    return undefined;
  }

  const out: VerifiedBasisRefs = { contractBroken: false };

  const rawContract = validRef(invoice.document["ДоговорКонтрагента_Key"]);
  const contractSet = CATALOGS.contracts.find((s) => available.has(s));
  const contractJob = (async (): Promise<void> => {
    if (!rawContract || !contractSet) return;
    const card = await conn.client
      .getEntity(`${contractSet}(${odataGuid(rawContract)})`)
      .catch(() => undefined);
    if (!card || validRef(card.Ref_Key) !== rawContract) {
      out.contractBroken = true;
      return;
    }
    const row = card as Row;
    if (
      row.DeletionMark === true ||
      row.IsFolder === true ||
      row["ЭтоГруппа"] === true ||
      !contractActiveOn(row, opts.date)
    ) {
      out.contractBroken = true;
      return;
    }
    const cardOrg = validRef(row["Организация_Key"]);
    if (cardOrg && cardOrg !== org) {
      out.contractBroken = true;
      return;
    }
    const cardOwner = validRef(row.Owner_Key ?? row["Владелец"] ?? row.Owner);
    if (opts.counterparty && cardOwner && cardOwner !== opts.counterparty) {
      out.contractBroken = true;
      return;
    }
    out.contractId = rawContract;
  })();

  const rawUnit = validRef(invoice.document[STRUCT_UNIT]);
  const rawType = kindOf(invoice.document[STRUCT_UNIT_TYPE]);
  let bankSet: string | undefined;
  let nonBank = false;
  if (rawType) {
    if (rawType.endsWith(BANK_SUFFIX) && available.has(rawType)) bankSet = rawType;
    else if (rawUnit) nonBank = true;
  } else if (rawUnit) {
    const nav = navTarget(meta, invoice.entitySet, STRUCT_UNIT);
    if (nav && nav.endsWith(BANK_SUFFIX) && available.has(nav)) bankSet = nav;
  }
  const bankJob = (async (): Promise<void> => {
    if (nonBank || !rawUnit || !bankSet) return;
    const card = await conn.client
      .getEntity(`${bankSet}(${odataGuid(rawUnit)})`)
      .catch(() => undefined);
    if (!card || validRef(card.Ref_Key) !== rawUnit) return;
    const row = card as Row;
    if (
      row.DeletionMark === true ||
      row.IsFolder === true ||
      row["ЭтоГруппа"] === true ||
      row["ЗапретитьИспользоватьВПроводках"] === true ||
      closedOn(row, opts.date)
    )
      return;
    const owner = validRef(row.Owner ?? row["Владелец"] ?? row.Owner_Key ?? row["Организация_Key"]);
    if (!owner || owner !== org) return;
    const ownerType = kindOf(row.Owner_Type ?? row["Владелец_Type"]);
    if (ownerType && !ownerType.endsWith("Организации")) return;
    if ("ВалютаДенежныхСредств_Key" in row) {
      const currency = validRef(row["ВалютаДенежныхСредств_Key"]);
      if (currency) {
        if (opts.currencyRef && currency !== opts.currencyRef) return;
      } else if (opts.currencyRef && !(opts.tengeRef && sameRef(opts.currencyRef, opts.tengeRef)))
        return;
    }
    out.bankAccountId = rawUnit;
    out.bankAccountSet = bankSet;
    const name = [textOf(row.Description), textOf(row["НомерСчета"])]
      .filter(Boolean)
      .join(" · ");
    if (name) out.bankAccountName = name;
  })();

  await Promise.all([contractJob, bankJob]);
  return out;
}

/**
 * Suggest the verified org bank account for the payment header.
 * Never overwrites an explicit value and never touches the counterparty side:
 * only the schema's own bank_account binding is written, as a changeable value.
 */
export function applyBasisBankAccount(opts: {
  schema: DocumentFields;
  paymentSet: string;
  bank: { id: string; entitySet: string };
  invoiceNumber?: string | undefined;
  writeWith: { args: Row; rest: { body: Row } };
  resolvedFields: Row;
}): BasisHint | undefined {
  if (!expectedPaymentOperation(opts.paymentSet)) return undefined;
  const binding = opts.schema.header.find((b) => b.key === "bank_account");
  if (!binding) return undefined;
  const onec = binding.param.onec;
  if (!onec || onec === "СчетКонтрагента_Key") return undefined;
  const id = validRef(opts.bank.id);
  if (!id) return undefined;
  const argsFields = asRow(opts.writeWith.args.fields);
  const bodyFields = asRow(opts.writeWith.rest.body);
  if (validRef(opts.resolvedFields[onec]) || validRef(argsFields[onec]) || validRef(bodyFields[onec]))
    return undefined;
  const typeField = binding.param.compositeType;
  if (argsFields !== opts.writeWith.args.fields) opts.writeWith.args.fields = argsFields;
  argsFields[onec] = id;
  bodyFields[onec] = id;
  opts.resolvedFields[onec] = id;
  if (typeField) {
    const type = "StandardODATA." + opts.bank.entitySet;
    argsFields[typeField] = type;
    opts.writeWith.rest.body[typeField] = type;
    opts.resolvedFields[typeField] = type;
  }
  const basis = opts.invoiceNumber ? " № " + opts.invoiceNumber : "";
  return {
    path: binding.param.path,
    value: id,
    label: "Счёт организации из проверенного счёта-основания" + basis + ". Уточните другой счёт при необходимости.",
    source: "verified_basis",
  };
}

export function applyInvoiceBreakdown(opts: {
  schema: DocumentFields;
  paymentSet: string;
  basis: InvoiceBasis;
  invoice: VerifiedInvoice;
  operation: unknown;
  docAmount: unknown;
  writeWith: { args: Row; rest: { body: Row } };
  resolvedFields: Row;
  verified?: VerifiedBasisRefs | undefined;
}): { hints: BasisHint[]; blocked?: BasisBlock } {
  const { schema, paymentSet, basis, invoice } = opts;
  const expectedOp = expectedPaymentOperation(paymentSet);
  if (!expectedOp) return { hints: [] };
  if (!expectedInvoiceSets(paymentSet).includes(basis.entitySet)) {
    return {
      hints: [],
      blocked: {
        field: "basis",
        label: "Основание",
        text:
          "Счёт " +
          basis.entitySet +
          " не подходит для этого платежа. Уточните счёт-основание того же направления.",
      },
    };
  }
  const op = textOf(opts.operation);
  if (op && op !== expectedOp) {
    return {
      hints: [],
      blocked: {
        field: "operation",
        label: "Вид операции",
        text:
          "Для вида операции «" +
          op +
          "» основание-счёт не применяется. Уточните вид операции или основание платежа.",
      },
    };
  }
  if (!op) {
    return {
      hints: [
        {
          path: "/draft/operation",
          value: expectedOp,
          label: "Вид операции. Оплата по счёту.",
          source: "verified_basis",
        },
      ],
      blocked: {
        field: "operation",
        label: "Вид операции",
        text: "Уточните вид операции для оплаты по счёту.",
      },
    };
  }
  const cols = schema.tables.get(BREAKDOWN);
  if (!cols || !cols.length) {
    return {
      hints: [],
      blocked: {
        field: "tables",
        label: "Расшифровка платежа",
        text: "В этой базе нет описания строк расшифровки. Уточните табличную часть.",
      },
    };
  }
  const hasColumn = (onec: string) => cols.some((b) => b.param.onec === onec);
  if (!hasColumn(ROW_INVOICE) || !hasColumn(ROW_AMOUNT)) {
    return {
      hints: [],
      blocked: {
        field: "tables",
        label: "Расшифровка платежа",
        text: "В этой базе нет подтверждённых колонок счёта и суммы в расшифровке. Уточните строки.",
      },
    };
  }
  // A verified contract won the check in this base; a broken one (deleted, missing,
  // foreign scope, closed) must never reach the row. Without verification data the
  // previous behaviour stays: the link the invoice names is copied, never invented.
  const rawContract = validRef(invoice.document["ДоговорКонтрагента_Key"]);
  const invoiceContract = opts.verified ? opts.verified.contractId : rawContract;
  const contractBroken = opts.verified ? opts.verified.contractBroken : false;
  const tablesOf = (container: Row): Row | undefined => {
    const tables = asRow(container.tables);
    return BREAKDOWN in tables ? tables : undefined;
  };
  const argsTables = tablesOf(opts.writeWith.args);
  const bodyTables = tablesOf(opts.writeWith.rest.body);
  const existing = [argsTables?.[BREAKDOWN], bodyTables?.[BREAKDOWN]]
    .filter(Array.isArray)
    .map((list) => (list as unknown[]).map(asRow));
  const primary = existing[0];
  if (primary && primary.length > 1) {
    const linked = primary.map((line) => validRef(line[ROW_INVOICE]));
    if (linked.every((id) => id === basis.id)) return { hints: [] };
    return {
      hints: [],
      blocked: {
        field: "tables",
        label: "Расшифровка платежа",
        text: "В строках несколько оснований. Уточните, какая строка относится к этому счёту.",
      },
    };
  }
  const amountOf = (value: unknown): number | undefined => {
    if (typeof value !== "number" && typeof value !== "string") return undefined;
    const text = String(value).replace(/[ \u00a0\u202f]/g, "").replace(",", ".");
    if (!text || !/^[+-]?\d+(\.\d{1,2})?$/.test(text)) return undefined;
    const cents = minorUnits(text);
    if (cents === undefined || cents < 0n || !Number.isSafeInteger(Number(cents))) return undefined;
    return decimalAmount(cents);
  };
  // The accountant's explicit document amount wins; never copy previous
  // payments. A missing amount is asked for by the generic flow before this
  // runs; a non-Decimal-safe one blocks below instead of being replaced.
  const docAmount = amountOf(opts.docAmount);
  const amount = docAmount;
  const row = { ...(primary?.[0] ?? {}) };
  const rowInvoice = validRef(row[ROW_INVOICE]);
  if (rowInvoice && rowInvoice !== basis.id) {
    return {
      hints: [],
      blocked: {
        field: "tables",
        label: "Расшифровка платежа",
        text: "Строка уже относится к другому счёту. Уточните основание этой строки.",
      },
    };
  }
  const rowContract = validRef(row[ROW_CONTRACT]);
  if (rowContract && invoiceContract && rowContract !== invoiceContract) {
    return {
      hints: [],
      blocked: {
        field: "contract",
        label: "Договор",
        text: "Договор в строке отличается от договора счёта. Уточните договор строки.",
      },
    };
  }
  if (contractBroken && !rowContract && hasColumn(ROW_CONTRACT)) {
    return {
      hints: [],
      blocked: {
        field: "contract",
        label: "Договор",
        text: "Договор из счёта-основания не подтверждён в этой базе (удалён, не найден или относится к другой организации либо контрагенту). Уточните договор строки.",
      },
    };
  }
  if (!rowInvoice) row[ROW_INVOICE] = basis.id;
  if (!rowContract && invoiceContract && hasColumn(ROW_CONTRACT)) row[ROW_CONTRACT] = invoiceContract;
  const rowAmount = amountOf(row[ROW_AMOUNT]);
  if (rowAmount === undefined) {
    if (amount === undefined) {
      return {
        hints: [],
        blocked: {
          field: "amount",
          label: "Сумма",
          text: "Уточните сумму платежа: остаток к оплате требует сверки.",
        },
      };
    }
    row[ROW_AMOUNT] = amount;
  }
  const hints: BasisHint[] = [];
  if (!rowInvoice)
    hints.push({
      path: "/draft/tables/" + BREAKDOWN + "/0/" + ROW_INVOICE,
      value: basis.id,
      label: "Счёт-основание в строке расшифровки.",
      source: "verified_basis",
    });
  if (!rowContract && invoiceContract && hasColumn(ROW_CONTRACT))
    hints.push({
      path: "/draft/tables/" + BREAKDOWN + "/0/" + ROW_CONTRACT,
      value: invoiceContract,
      label: "Договор из проверенного счёта.",
      source: "verified_basis",
    });
  const rows = [row];
  const put = (container: Row) => {
    const tables = { ...asRow(container.tables) };
    if (Array.isArray(container[BREAKDOWN]) && tables[BREAKDOWN] === undefined) {
      container[BREAKDOWN] = rows;
      return;
    }
    tables[BREAKDOWN] = rows;
    container.tables = tables;
    if (BREAKDOWN in container) container[BREAKDOWN] = rows;
  };
  put(opts.writeWith.args);
  put(opts.writeWith.rest.body);
  opts.resolvedFields[BREAKDOWN] = rows;
  return { hints };
}
