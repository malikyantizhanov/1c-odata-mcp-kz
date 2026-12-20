import { CATALOGS } from "../../config/mapping.js";
import type { Connection } from "../../context.js";
import { EMPTY_GUID, guidValue, sameRef } from "../../odata/guid.js";
import { odataGuid } from "../../odata/query.js";
import { tengeRef } from "../../tools/write-kz.js";
import type { DocumentFields } from "./document-fields.js";
import { textOf } from "./lookups.js";
import {
  expectedInvoiceSets,
  expectedPaymentOperation,
  type BasisHint,
  type VerifiedInvoice,
} from "./payment-basis.js";

type Row = Record<string, unknown>;

const asRow = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};

const validRef = (value: unknown): string | undefined => {
  const id = guidValue(value);
  return id && id !== EMPTY_GUID ? id : undefined;
};

export interface BasisCurrencyRefs {
  /** The org bank account the accountant named (never a suggestion). */
  orgBankAccount?: string | undefined;
  /** The contract on the single allocation row the accountant named. */
  rowContract?: string | undefined;
}

export interface BasisCurrencyLookup {
  currencyRef?: string | undefined;
  tengeRef?: string | undefined;
  known: Record<string, string>;
}

export type BasisCurrencyResult =
  | { status: "applied"; hint: BasisHint; name: string }
  | { status: "mismatch"; text: string }
  | { status: "skipped" };

/**
 * Fill the payment currency missing from the draft with the currency the
 * single verified invoice proves in this base.
 *
 * The value is written as a changeable suggestion marked with its source
 * into both preview channels (`writeWith.args.fields`, `writeWith.rest.body`)
 * and into `resolvedFields`, with the lookup state aligned so follow-up
 * checks (settlements, VAT evidence, contract variants) see the same proof.
 *
 * Guards, in order:
 * - only for invoice-payment operations whose invoice direction matches;
 * - only when the currency field is published on the payment;
 * - never overwrites an explicit currency from any channel;
 * - only when the invoice card carries a currency confirmed by a live read
 *   of the currency catalogue (deleted cards are filtered);
 * - a proven mismatch with the named org account or row contract (compared
 *   by real reference type, never by name or code) is a subject question,
 *   not a silent value; anything unverifiable stays untouched.
 * Never invents a default from history, names or codes and never touches
 * conversion, other operations or explicit manual instructions.
 */
export async function applyBasisCurrency(opts: {
  conn: Connection;
  schema: DocumentFields;
  paymentSet: string;
  invoice: VerifiedInvoice;
  operation: unknown;
  invoiceNumber?: string | undefined;
  refs: BasisCurrencyRefs;
  knownCurrencyRef?: string | undefined;
  lookup: BasisCurrencyLookup;
  writeWith: { args: Row; rest: { body: Row } };
  resolvedFields: Row;
}): Promise<BasisCurrencyResult> {
  const skipped: BasisCurrencyResult = { status: "skipped" };
  const expectedOp = expectedPaymentOperation(opts.paymentSet);
  if (!expectedOp) return skipped;
  if (!expectedInvoiceSets(opts.paymentSet).includes(opts.invoice.entitySet)) return skipped;
  const op = textOf(opts.operation);
  if (op && op !== expectedOp) return skipped;
  const binding = opts.schema.header.find((b) => b.param.onec === "ВалютаДокумента_Key");
  if (!binding) return skipped;
  const onec = binding.param.onec;
  const argsFields = asRow(opts.writeWith.args.fields);
  const bodyFields = asRow(opts.writeWith.rest.body);
  if (
    validRef(opts.resolvedFields[onec]) ||
    validRef(argsFields[onec]) ||
    validRef(bodyFields[onec]) ||
    validRef(opts.knownCurrencyRef)
  )
    return skipped;
  const invoiceCurrency = validRef(opts.invoice.document["ВалютаДокумента_Key"]);
  if (!invoiceCurrency) return skipped;
  let meta: Awaited<ReturnType<Connection["getMetadata"]>>;
  let available: ReadonlySet<string>;
  try {
    meta = await opts.conn.getMetadata();
    available = await opts.conn.available();
  } catch {
    return skipped;
  }
  if (!meta || !available) return skipped;
  const currencySet =
    (binding.param.target && available.has(binding.param.target) ? binding.param.target : undefined) ??
    CATALOGS.currencies.find((s) => available.has(s));
  if (!currencySet) return skipped;
  let card: Row | undefined;
  try {
    card = (await opts.conn.client.getEntity(`${currencySet}(${odataGuid(invoiceCurrency)})`)) as
      Row | undefined;
  } catch {
    return skipped;
  }
  if (!card || validRef(card.Ref_Key) !== invoiceCurrency) return skipped;
  const publishedIn = (set: string, name: string): boolean =>
    meta.entities.get(set)?.properties?.some((p) => p.name === name) ?? false;
  const active = (set: string, value: Row) =>
    value.IsFolder !== true &&
    value.DeletionMark !== true &&
    (!publishedIn(set, "DeletionMark") || value.DeletionMark === false);
  if (!active(currencySet, card)) return skipped;

  // Compatibility with what the accountant named, by real reference type.
  // Unreadable cards or unpublished currency columns prove nothing either
  // way: only a proven different currency vetoes the suggestion.
  const provenCurrency = async (
    set: string | undefined,
    id: string | undefined,
    key: string,
  ): Promise<string | undefined> => {
    if (!set || !id || !publishedIn(set, key)) return undefined;
    let item: Row | undefined;
    try {
      item = (await opts.conn.client.getEntity(`${set}(${odataGuid(id)})`)) as Row | undefined;
    } catch {
      return undefined;
    }
    if (!item || validRef(item.Ref_Key) !== id || !active(set, item)) return undefined;
    return validRef(item[key]);
  };
  const accountNav = meta.entities
    .get(opts.paymentSet)
    ?.navigations?.find((n) => n.name === "СчетОрганизации")
    ?.toType?.replace(/^StandardODATA\./, "");
  const bankSet =
    (accountNav && available.has(accountNav) ? accountNav : undefined) ??
    CATALOGS.bankAccounts.find((s) => available.has(s));
  const contractSet = CATALOGS.contracts.find((s) => available.has(s));
  const [bankCurrency, contractCurrency] = await Promise.all([
    provenCurrency(bankSet, opts.refs.orgBankAccount, "ВалютаДенежныхСредств_Key"),
    provenCurrency(contractSet, opts.refs.rowContract, "ВалютаВзаиморасчетов_Key"),
  ]);
  const clash =
    (bankCurrency && !sameRef(bankCurrency, invoiceCurrency) ? "счёта организации" : undefined) ??
    (contractCurrency && !sameRef(contractCurrency, invoiceCurrency) ? "договора" : undefined);
  if (clash)
    return {
      status: "mismatch",
      text:
        "Валюта " +
        clash +
        " отличается от валюты счёта-основания. Уточните валюту платежа и условия пересчёта.",
    };

  if (argsFields !== opts.writeWith.args.fields) opts.writeWith.args.fields = argsFields;
  argsFields[onec] = invoiceCurrency;
  bodyFields[onec] = invoiceCurrency;
  opts.resolvedFields[onec] = invoiceCurrency;
  const typeField = binding.param.compositeType;
  if (typeField) {
    const type = "StandardODATA." + currencySet;
    argsFields[typeField] = type;
    opts.writeWith.rest.body[typeField] = type;
    opts.resolvedFields[typeField] = type;
  }
  opts.lookup.currencyRef = invoiceCurrency;
  if (!opts.lookup.tengeRef) {
    try {
      opts.lookup.tengeRef = await tengeRef(opts.conn);
    } catch {
      // The tenge reference only refines follow-up checks; keep going without it.
    }
  }
  const name = [textOf(card.Description), textOf(card.Code)].filter(Boolean).join(" ") || invoiceCurrency;
  const basis = opts.invoiceNumber ? " № " + opts.invoiceNumber : "";
  return {
    status: "applied",
    name,
    hint: {
      path: binding.param.path,
      value: invoiceCurrency,
      label: "Валюта из проверенного счёта-основания" + basis + ". Уточните другую валюту при необходимости.",
      source: "verified_basis",
    },
  };
}
