import type { Connection } from "../context.js";
import { fetchByKeys } from "../odata/pagination.js";
import { isPaymentHistorySet, paymentHistories, type PaymentHistory } from "./payment-history.js";
import { ref, text } from "./payment-history-similarity.js";

export { isPaymentHistorySet, type PaymentHistory };

type Row = Record<string, unknown>;
type Column = readonly [string, string, "Code" | "Description"];

// Keep the bookkeeping and tax charts separate, even when their references look identical.
const labels = new Map<string, Column[]>([
  [
    "ChartOfAccounts_Типовой",
    [
      ["ledgerRef", "ledgerCode", "Code"],
      ["advanceLedgerRef", "advanceLedgerCode", "Code"],
      ["bankLedgerRef", "bankLedgerCode", "Code"],
    ],
  ],
  [
    "ChartOfAccounts_Налоговый",
    [
      ["taxLedgerRef", "taxLedgerCode", "Code"],
      ["bankTaxLedgerRef", "bankTaxLedgerCode", "Code"],
    ],
  ],
  ["Catalog_Контрагенты", [["counterpartyRef", "counterpartyName", "Description"]]],
  ["Catalog_ДоговорыКонтрагентов", [["contractRef", "contractName", "Description"]]],
  ["Catalog_СтатьиДвиженияДенежныхСредств", [["cashFlowRef", "cashFlowName", "Description"]]],
  ["Catalog_Валюты", [["currencyRef", "currencyCode", "Code"]]],
  ["Catalog_НалогиСборыОтчисления", [["taxRef", "taxName", "Description"]]],
]);

function ids(row: Row, field: string): string[] {
  const others = row[field + "s"];
  const values = Array.isArray(others) ? [row[field], ...others] : [row[field]];
  return [...new Set(values.map(ref).filter((id): id is string => id !== null))];
}

async function activeReferences(
  conn: Connection,
  set: string,
  keys: string[],
  value: string,
): Promise<Map<string, Row>> {
  const out = new Map<string, Row>();
  const meta = (await conn.getMetadata()).entities.get(set);
  if (!meta) return out;
  const props = new Set(meta.properties.map((p) => p.name));
  const required = ["Ref_Key", value, "DeletionMark"];
  if (!required.every((k) => props.has(k))) return out;
  const optional = [
    "Description",
    "ЭтоГруппа",
    "IsFolder",
    "ЗапретитьИспользоватьВПроводках",
    "Организация_Key",
  ];
  if (set === "Catalog_ДоговорыКонтрагентов") optional.push("Owner_Key", "Owner", "Владелец_Key", "Владелец");
  const select = [...new Set([...required, ...optional.filter((f) => props.has(f))])];
  const loaded = await fetchByKeys(conn.client, set, keys, { select });
  if (loaded.truncated) return out;
  const wanted = new Set(keys);
  const seen = new Set<string>();
  for (const item of loaded.rows) {
    const id = ref(item.Ref_Key);
    if (!id || !wanted.has(id)) continue;
    if (seen.has(id)) {
      out.delete(id);
      continue;
    }
    seen.add(id);
    if (
      item.DeletionMark !== false ||
      item.ЭтоГруппа === true ||
      item.IsFolder === true ||
      item.ЗапретитьИспользоватьВПроводках === true ||
      (select.includes("ЗапретитьИспользоватьВПроводках") && item.ЗапретитьИспользоватьВПроводках !== false)
    )
      continue;
    out.set(id, item);
  }
  return out;
}

function readLabel(record: Row | undefined, payment: Row, field: string): string | null {
  if (!record) return null;
  const org = ref(record.Организация_Key);
  if (org && org !== ref(payment.organizationRef)) return null;
  const owner = ref(record.Owner_Key ?? record.Owner ?? record.Владелец_Key ?? record.Владелец);
  if (owner && owner !== ref(payment.counterpartyRef)) return null;
  return text(record[field]);
}

type Labels = ReadonlyMap<string, ReadonlyMap<string, Row>>;

/** One lookup per catalog for every result together, never one per payment. */
async function readLabels(conn: Connection, results: readonly PaymentHistory[]): Promise<Labels> {
  const rows = results.flatMap((r) => r.similarPayments);
  return new Map(
    await Promise.all(
      [...labels].map(async ([set, columns]): Promise<[string, Map<string, Row>]> => {
        const keys = [...new Set(rows.flatMap((row) => columns.flatMap(([field]) => ids(row, field))))];
        const found = keys.length
          ? await activeReferences(conn, set, keys, columns[0]![2]).catch(() => new Map<string, Row>())
          : new Map<string, Row>();
        return [set, found];
      }),
    ),
  );
}

/** Adds reference names to the examples. No source or write command is modified. */
export async function labelPaymentExamples(
  conn: Connection,
  result: PaymentHistory,
): Promise<PaymentHistory> {
  return applyLabels(await readLabels(conn, [result]), result);
}

function applyLabels(found: Labels, result: PaymentHistory): PaymentHistory {
  if (!result.similarPayments.length) return result;
  const rows: Row[] = result.similarPayments.map((v) => ({ ...v }));
  const missing = rows.map(() => new Set<string>());
  for (const [set, columns] of labels) {
    const records = found.get(set) ?? new Map<string, Row>();
    for (const [field, label, value] of columns) {
      const hasSplit = rows.some((entry) => ids(entry, field).length > 1);
      rows.forEach((entry, index) => {
        const names = ids(entry, field).map((key) => readLabel(records.get(key), entry, value));
        if (names.some((name) => name === null)) missing[index]!.add(field);
        entry[label] = names.length === 1 ? names[0] : null;
        if (hasSplit) entry[label + "s"] = names;
        if (value === "Code" && set.startsWith("ChartOfAccounts_")) {
          const key = label.slice(0, -4) + "Name";
          const descriptions = ids(entry, field).map((id) =>
            readLabel(records.get(id), entry, "Description"),
          );
          entry[key] = descriptions.length === 1 ? descriptions[0] : null;
          if (hasSplit) entry[key + "s"] = descriptions;
        }
      });
    }
  }
  const unresolved = missing.some((v) => v.size > 0);
  rows.forEach((entry, i) => {
    entry.unverifiedFields = missing[i]!.size ? [...missing[i]!].join(", ") : null;
    // Preserve each code's location. A bank ledger cannot stand in for
    // the missing settlement ledger of a multi-account payment.
    const places = Array.isArray(entry.ledgerSources) ? entry.ledgerSources : [];
    function locate(key: string, target: unknown): string | null {
      const id = ref(target);
      if (!id) return null;
      const codes = entry[key + "Codes"];
      const position = ids(entry, key + "Ref").indexOf(id);
      if (position < 0) return null;
      return text(Array.isArray(codes) ? codes[position] : entry[key + "Code"]);
    }
    const located = places.map((place) => ({
      ...place,
      ledgerCode: locate("ledger", place.ledgerRef),
      taxLedgerCode: locate("taxLedger", place.taxLedgerRef),
    }));
    entry.ledgerSources = located.length ? located : null;
    entry.ledgerExplanation = located.length
      ? "Единого счёта нет. " +
        located
          .map(({ location, ledgerCode, taxLedgerCode }) =>
            [location, ledgerCode ? "БУ " + ledgerCode : null, taxLedgerCode ? "НУ " + taxLedgerCode : null]
              .filter(Boolean)
              .join(" · "),
          )
          .join(". ")
      : null;
  });
  return {
    similarPayments: rows,
    paymentHistory: {
      ...result.paymentHistory,
      needsChoice: result.paymentHistory.needsChoice || unresolved,
      referencesVerified: !unresolved,
      explanation:
        "Это предыдущие документы для сравнения. Не включайте их суммы в итог текущего платежа. " +
        "Счета и аналитика взяты из документов. Движения регистра проверяются отдельно. " +
        "При расхождении способов учёта уточните выбор у бухгалтера. Непроверенные ссылки не переносите.",
    },
  };
}

export async function paymentContext(
  conn: Connection,
  entitySet: string,
  source: Row,
): Promise<PaymentHistory | undefined> {
  if (!isPaymentHistorySet(entitySet)) return undefined;
  return (await paymentContexts(conn, entitySet, [source]))[0];
}

/** Similar payments for many documents: shared history reads, then shared name lookups. */
export async function paymentContexts(
  conn: Connection,
  entitySet: string,
  sources: readonly Row[],
): Promise<PaymentHistory[]> {
  try {
    const results = await paymentHistories(conn, entitySet, sources);
    const found = await readLabels(conn, results);
    return results.map((result) => applyLabels(found, result));
  } catch {
    return sources.map(() => ({
      similarPayments: [],
      paymentHistory: { status: "unavailable", needsChoice: true },
    }));
  }
}
