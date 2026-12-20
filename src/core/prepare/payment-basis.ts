import { DOCUMENTS } from "../../config/mapping.js";
import { decimalAmount } from "../../odata/decimal-input.js";
import { minorUnits } from "../../odata/document-totals.js";
import { EMPTY_GUID, guidValue } from "../../odata/guid.js";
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
export function applyInvoiceBreakdown(opts: {
  schema: DocumentFields;
  paymentSet: string;
  basis: InvoiceBasis;
  invoice: VerifiedInvoice;
  operation: unknown;
  docAmount: unknown;
  writeWith: { args: Row; rest: { body: Row } };
  resolvedFields: Row;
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
  const invoiceContract = validRef(invoice.document["ДоговорКонтрагента_Key"]);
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
