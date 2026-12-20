import { isPaymentHistorySet } from "../payment-context.js";
import { bindingFor, obj, pointer, type DocumentFields, type Issue, type Row } from "./document-fields.js";
import { textOf } from "./lookups.js";
import { keyOf } from "../normalize-workflow.js";
import { minorUnits } from "../../odata/document-totals.js";

const section = "РасшифровкаПлатежа";
const contract = "ДоговорКонтрагента_Key";

/** Some configurations expose the contract on the allocation and nowhere in the header.
 * The shorthand is lossless only when one unambiguous allocation covers the whole payment. */
export function allocateContract(schema: DocumentFields, draft: Row): { draft: Row; issues: Issue[] } {
  const ok = { draft, issues: [] as Issue[] };
  if (
    schema.action !== "create" ||
    !isPaymentHistorySet(schema.entitySet) ||
    bindingFor(schema.header, "contract")
  )
    return ok;
  const cols = schema.tables.get(section);
  const field = cols?.find((b) => b.param.onec === contract);
  if (!cols || !field || field.param.target !== "Catalog_ДоговорыКонтрагентов") return ok;
  const aliases = new Set(["contract", "contractRef", "Договор", "ДоговорКонтрагента_Key"].map(keyOf));
  const entries = ["", "header", "fields", "attributes"].flatMap((container) => {
    const scope = container ? obj(draft[container]) : draft;
    return Object.entries(scope)
      .filter(([name]) => aliases.has(keyOf(name)))
      .map(([name, value]) => ({
        name,
        container,
        value,
        path: "/draft/" + (container ? container + "/" : "") + pointer(name),
      }));
  });
  const first = entries[0];
  if (!first) return ok;
  const reject = (message: string, code = "allocation_required") => ({
    draft,
    issues: [{ path: first.path, code, message, expected: field.param.path }],
  });
  const value = textOf(first.value);
  if (!value || entries.some((v) => textOf(v.value) !== value))
    return reject("Уточните один договор или задайте договор в каждой строке расшифровки.", "conflict");
  const tables = obj(draft.tables);
  const list = tables[section] ?? draft[section];
  if (
    (tables[section] !== undefined && draft[section] !== undefined) ||
    (list !== undefined &&
      (!Array.isArray(list) ||
        list.length !== 1 ||
        !list[0] ||
        typeof list[0] !== "object" ||
        Array.isArray(list[0]))) ||
    Object.entries({ ...tables, ...draft }).some(
      ([k, v]) => k !== section && schema.tables.has(k) && Array.isArray(v) && v.length,
    )
  )
    return reject(
      "Уточните, к какой строке относится договор. Для разделённого платежа укажите договор и сумму в каждой строке.",
    );
  const raw: Row = { ...obj(draft.header), ...obj(draft.attributes), ...obj(draft.fields), ...draft };
  const amount = Object.entries(raw).find(
    ([k]) => bindingFor(schema.header, k)?.param.onec === "СуммаДокумента",
  )?.[1];
  const line = { ...obj(Array.isArray(list) ? list[0] : null) };
  const existing = Object.entries(line).find(([k]) => bindingFor(cols, k)?.param.onec === contract);
  if (existing && textOf(existing[1]) !== value)
    return reject("Договор в строке отличается от указанного для платежа.", "conflict");
  const lineAmount = cols.find((b) => b.param.onec === "СуммаПлатежа");
  if (!list && (!lineAmount || amount === undefined || amount === null || amount === ""))
    return reject("Сначала укажите сумму платежа либо добавьте договор в строку расшифровки.");
  const given = Object.entries(line).find(([k]) => bindingFor(cols, k)?.param.onec === "СуммаПлатежа")?.[1];
  const cents = (v: unknown) =>
    minorUnits(
      String(v)
        .replace(/[ \u00a0\u202f]/g, "")
        .replace(",", "."),
    );
  if (given !== undefined && amount !== undefined && cents(given) !== cents(amount))
    return reject(
      "Сумма единственной строки не совпадает с платежом. Проверьте распределение.",
      "allocation_mismatch",
    );
  if (!existing) line[contract] = first.value;
  if (lineAmount && amount !== undefined && given === undefined) line.СуммаПлатежа = amount;
  const next = { ...draft, tables: { ...tables, [section]: [line] } };
  const result: Row = next;
  delete result[section];
  for (const { container, name } of entries) {
    if (!container) delete result[name];
    else {
      const nested = { ...obj(result[container]) };
      delete nested[name];
      result[container] = nested;
    }
  }
  return { draft: result, issues: [] };
}

/** Normalize natural references before checking the actual allocation columns.
 * Never allow aliases to overwrite a different explicit document. */
export function paymentDraft(schema: DocumentFields, raw: Row): { draft: Row; issues: Issue[] } {
  if (schema.action !== "create" || !isPaymentHistorySet(schema.entitySet)) return { draft: raw, issues: [] };
  const draft = { ...raw };
  const aliasNames = new Set(
    ["basisDocument", "basisDocumentRef", "basisId", "invoiceRef", "Основание"].map(keyOf),
  );
  let basis: unknown = draft.basis ?? draft.basisRef;
  for (const container of ["", "header", "fields", "attributes"]) {
    const input = container ? obj(raw[container]) : raw;
    for (const [key, value] of Object.entries(input)) {
      if (!aliasNames.has(keyOf(key)) || bindingFor(schema.header, key)) continue;
      const object = obj(value);
      const id = textOf(value) || textOf(object.Ref_Key ?? object.documentRef);
      const type = textOf(object.entitySet ?? object.type ?? object.onecType).replace(/^StandardODATA\./, "");
      const priorType = textOf(obj(basis).entitySet ?? obj(basis).type).replace(/^StandardODATA\./, "");
      if (!id || (basis !== undefined && (textOf(basis) !== id || (priorType && type && priorType !== type))))
        return {
          draft: raw,
          issues: [
            {
              path: "/draft/" + (container ? container + "/" : "") + pointer(key),
              code: "conflict",
              message: "Уточните ссылку и тип документа-основания.",
            },
          ],
        };
      basis = type || priorType ? { id, entitySet: type || priorType } : id;
      if (container) {
        const fields = { ...obj(draft[container]) };
        delete fields[key];
        draft[container] = fields;
      } else delete draft[key];
      draft.basis = basis;
    }
  }
  return allocateContract(schema, draft);
}
