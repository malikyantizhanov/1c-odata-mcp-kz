import { submittedGroups } from "./submitted-lines.js";
import { isPaymentHistorySet } from "../payment-context.js";
import { documentHistory } from "./document-history.js";
import { gid, obj, type DocumentFields, type Param, type Row } from "./document-fields.js";
import { display, type Lookups } from "./lookups.js";
import type { Connection } from "../../context.js";
import { contractCurrencyRef } from "../../tools/currency-kz.js";
import { activeDocument } from "../../odata/active-documents.js";

type Choice = { path: string; value: string; label: string; source: string };
const resolved = (record: Row) =>
  ["found", "default"].includes(String(record.status)) ? gid(record.guid) : undefined;

export function collectOptions(
  schema: DocumentFields,
  lookup: Lookups,
  fields: Row[],
  lines: Row[],
  draft: Row,
): Choice[] {
  const result: Choice[] = [];
  const seen = new Set<string>();
  function push(p: Param, path: string, key: string, now?: Row) {
    const add = (value: string, label: string, source: string) => {
      const id = path + "|" + value;
      if (!value || seen.has(id)) return;
      seen.add(id);
      result.push({ path, value, label, source });
    };
    if (p.kind === "enum") {
      for (const v of p.allowedValues ?? [])
        add(v, lookup.candidates[key]?.find((c) => c.guid === v)?.name ?? v, "schema");
      return;
    }
    if (p.kind !== "reference" && p.kind !== "composite") return;
    if (!p.target && p.edm === "Edm.Guid") return;
    // The legacy resolver emits per-line keys such as services[0].nomenclature.
    const hits = lookup.candidates[key] ?? [];
    const current = now && resolved(now);
    const ranked = current
      ? [...hits].sort((a, b) => Number(b.guid === current) - Number(a.guid === current))
      : hits;
    for (const hit of ranked) {
      const id = gid(hit.guid);
      if (!id) continue;
      add(id, display(hit), current === id ? "resolved" : "lookup");
    }
  }
  for (const b of schema.header) {
    const key = b.key;
    const field = fields.find((f) => f.field === key || f.field === b.param.input);
    push(b.param, b.param.path, key, field);
  }
  let offset = 0;
  for (const [table, submitted] of submittedGroups(schema, draft)) {
    const cols = schema.tables.get(table)!;
    const count = submitted.length;
    if (!count) continue;
    for (let i = 0; i < count; i++) {
      for (const b of cols) {
        const key = "lines[" + (offset + i) + "]." + b.key;
        push(
          b.param,
          b.param.path.replace("/*/", "/" + i + "/"),
          key,
          b.key === "nomenclature" ? lines[offset + i] : undefined,
        );
      }
    }
    offset += count;
  }
  return result;
}

function chooseBoundId(role: string, fields: Row[], lookup: Lookups) {
  const hit = fields.find((f) => f.field === role && resolved(f));
  return hit
    ? resolved(hit)
    : role === "counterparty"
      ? lookup.party
      : role === "organization"
        ? lookup.org
        : role === "currency"
          ? lookup.currencyRef
          : undefined;
}

/** Use resolved references, never names or an ambiguous first candidate, to select comparable records. */
export async function comparableDocuments(
  conn: Connection,
  schema: DocumentFields,
  lookup: Lookups,
  fields: Row[],
  lines: Row[],
  date: string,
  source: Row | undefined,
  resolvedFields: Row,
  write: Row | undefined,
) {
  const set = schema.entitySet;
  if (isPaymentHistorySet(set) || schema.unknown) return;
  const args = obj(write?.args);
  const target: Row = { ...source, ...resolvedFields, ...obj(args.fields), ...obj(args.tables) };
  const org = lookup.org;
  if (!org || fields.some((f) => f.field === "organization" && !resolved(f)))
    return documentHistory(conn, set, {}, lookup.limit);
  if (source && (!activeDocument(source) || gid(source.Организация_Key) !== org)) return;
  target.Организация_Key = org;
  if (schema.action !== "patch" || !target.Date) target.Date = date;
  const current = gid(source?.Ref_Key);
  if (current) target.Ref_Key = current;
  if (
    fields.some(
      (f) =>
        ["counterparty", "currency", "buyer", "supplier"].includes(String(f.field)) &&
        ["choose", "not_found", "blocked", "will_create", "probable"].includes(String(f.status)),
    )
  ) {
    return documentHistory(conn, set, {}, lookup.limit);
  }
  for (const [role, key] of [
    ["counterparty", "Контрагент_Key"],
    ["contract", "ДоговорКонтрагента_Key"],
    ["currency", "ВалютаДокумента_Key"],
  ] as const) {
    const id = chooseBoundId(role, fields, lookup);
    if (id) target[key] = id;
  }
  // A pending contract may be the very reason the user needs comparable documents.
  if (!gid(target.ВалютаДокумента_Key) && schema.workflow === "quick-sale") {
    const currency = await contractCurrencyRef(
      conn,
      lookup.available.has("Catalog_ДоговорыКонтрагентов") ? "Catalog_ДоговорыКонтрагентов" : undefined,
      gid(target.ДоговорКонтрагента_Key),
    );
    if (currency) target.ВалютаДокумента_Key = currency;
  }
  const allLines = Array.isArray(args.lines) ? args.lines : lines;
  if (schema.workflow && allLines.length) {
    for (const entry of allLines) {
      const item = obj(entry);
      const id = gid(item.ref ?? item.nomenclatureRef ?? item.nomenclature) ?? resolved(item);
      if (!id) continue;
      const name = item.kind === "goods" ? "Товары" : "Услуги";
      if (!Array.isArray(target[name])) target[name] = [];
      (target[name] as Row[]).push({ Номенклатура_Key: id });
    }
  }
  if (schema.workflow === "services-receipt" || schema.workflow === "quick-sale") {
    const goods = Array.isArray(target.Товары);
    const services = Array.isArray(target.Услуги);
    if (!target.ВидОперации && services && !goods) target.ВидОперации = "Услуги";
  }
  return documentHistory(conn, set, target, lookup.limit);
}

export function sourceDocument(row: Row, set: string) {
  if (!activeDocument(row) || !gid(row.Ref_Key)) return;
  const header = Object.fromEntries(
    Object.entries(row).filter(
      ([name, v]) =>
        /^(?:ВидОперации|СуммаДокумента|СуммаОперации|СуммаНДС|СуммаВключаетНДС|ДоговорКонтрагента_Key|ДокументОснование(?:_Type)?|ВалютаДокумента_Key|Организация_Key|Контрагент_Key|НомерВходящегоДокумента|ДатаВходящегоДокумента|Склад_Key)$/.test(
          name,
        ) &&
        (v === null || ["string", "number", "boolean"].includes(typeof v)),
    ),
  );
  const tables = Object.keys(row)
    .filter((k) => Array.isArray(row[k]))
    .map((name) => ({ name, rows: (row[name] as unknown[]).length }));
  return {
    id: gid(row.Ref_Key),
    number: row.Number,
    date: row.Date,
    deleted: false,
    posted: row.Posted,
    entitySet: set,
    header,
    tables,
  };
}

/** History ranks an already checked candidate. Never turn a historical document into a write command. */
export function evidenceOptions(
  schema: DocumentFields,
  lookup: Lookups,
  base: Choice[],
  payments: Row[],
  documents: Row[],
  resolvedFields: Row,
): Choice[] {
  const candidates = [...base];
  const seen = new Set(base.map((c) => c.path + "|" + c.value));
  const selected = new Set<string>();
  const add = (field: Param, value: string, label: string) => {
    const key = field.path + "|" + value;
    if (!seen.has(key)) {
      candidates.push({ path: field.path, value, label, source: "history" });
      seen.add(key);
    }
    selected.add(key);
  };
  if (!lookup.org) return base;
  const party = lookup.party;
  const currency = lookup.currencyRef ?? gid(resolvedFields.ВалютаДокумента_Key);
  const set = schema.entitySet;
  const active = [...payments, ...documents].filter(
    (doc) =>
      doc.entitySet === set &&
      doc.posted === true &&
      doc.deleted === false &&
      gid(doc.organizationRef) === lookup.org &&
      (!currency || gid(doc.currencyRef) === currency) &&
      (!party || gid(doc.counterpartyRef) === party) &&
      (!schema.operation || doc.operation === schema.operation),
  );
  for (const doc of active) {
    const contract = gid(doc.contractRef);
    for (const b of schema.header) {
      const p = b.param;
      if (b.key === "contract" && contract && party) {
        const match = base.find((c) => c.path === p.path && c.value === contract);
        if (match) selected.add(p.path + "|" + contract);
      }
    }
  }
  if (isPaymentHistorySet(set) && currency && schema.operation) {
    for (const item of active) {
      if (!party || item.unverifiedFields || !gid(item.id)) continue;
      const own = gid(resolvedFields.СчетОрганизации_Key);
      if (own && gid(item.ownAccountRef) !== own) continue;
      const tax = gid(resolvedFields.ВидНалога_Key);
      if ((tax || gid(item.taxRef)) && gid(item.taxRef) !== tax) continue;
      const contract = gid(resolvedFields.ДоговорКонтрагента_Key);
      if (contract && gid(item.contractRef) !== contract) continue;
      for (const { param: p } of schema.header) {
        if (
          p.onec === "КодНазначенияПлатежа" &&
          p.kind === "string" &&
          typeof item.paymentCode === "string" &&
          /^\d{3}$/.test(item.paymentCode)
        ) {
          if (p.maxLength === undefined || p.maxLength >= 3)
            add(p, item.paymentCode, "КНП " + item.paymentCode);
        }
        if (
          p.onec === "СтатьяДвиженияДенежныхСредств_Key" &&
          p.target === "Catalog_СтатьиДвиженияДенежныхСредств" &&
          gid(item.cashFlowRef) &&
          typeof item.cashFlowName === "string" &&
          item.cashFlowName
        )
          add(p, gid(item.cashFlowRef)!, item.cashFlowName);
      }
    }
  }
  const priority = (c: Choice) =>
    c.source === "resolved" ? 0 : selected.has(c.path + "|" + c.value) ? 1 : c.source === "lookup" ? 2 : 3;
  return candidates
    .map((c) =>
      c.source === "lookup" && selected.has(c.path + "|" + c.value) ? { ...c, source: "lookup+history" } : c,
    )
    .sort((a, b) => priority(a) - priority(b));
}
