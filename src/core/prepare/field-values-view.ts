import { submittedGroups } from "./submitted-lines.js";
import { bindingFor, gid, obj, type DocumentFields, type Param, type Row } from "./document-fields.js";
import type { Lookups } from "./lookups.js";
import { textOf } from "./lookups.js";

type Bound = DocumentFields["header"][number];
type Value = {
  path: string;
  label: string;
  kind: string;
  edm: string | null;
  display: string;
  source: "user" | "resolved" | "default" | "derived";
};

const decimalPlaces = (p: Param) =>
  p.scale ?? (/^(?:Сумма|Цена)/.test(p.onec) || ["price", "amount", "total"].includes(p.input) ? 2 : 1);

/** Present an exact number, including the fractional part of integral-valued amounts.
 * Display text never travels to the writer. Do not round quantities, prices or exchange rates. */
export function describeScalar(p: Param, value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return;
  if (p.kind === "decimal" || p.kind === "double" || p.kind === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    const raw = String(value);
    if (/[eE]/.test(raw)) return raw;
    const [whole, fraction = ""] = raw.split(".");
    const digits = fraction.padEnd(Math.min(decimalPlaces(p), 32), "0");
    return digits.length ? whole + "." + digits : whole;
  }
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string")
    return String(value);
  return;
}

/** Bind both the API spelling and 1C field names to the same model-visible draft path. */
export function fieldValuesView(
  schema: DocumentFields,
  lookup: Lookups,
  fields: Row[],
  lines: Row[],
  draft: Row,
  date: string,
  explicitDate: boolean,
) {
  const values: Value[] = [];
  function add(b: Bound, path: string, input: unknown, field?: Row) {
    const { param: p } = b;
    const ref = p.kind === "reference" || p.kind === "composite";
    const bound = field && ["found", "default"].includes(String(field.status));
    const guid = bound && ref ? gid(field?.guid) : undefined;
    const raw = guid ?? (bound ? field?.value : undefined) ?? input;
    if (raw === null || raw === undefined || raw === "") return;
    const label = guid ? (lookup.known[guid] ?? textOf(field?.name)) : "";
    const display = guid && label ? label + " (" + guid + ")" : ref ? textOf(raw) : describeScalar(p, raw);
    if (!display) return;
    const source =
      field?.status === "default" || (p.path === "/date" && !explicitDate)
        ? "default"
        : guid
          ? "resolved"
          : input !== undefined
            ? "user"
            : "derived";
    values.push({ path, label: p.label, kind: p.kind, edm: p.edm, display, source });
  }
  const header = {
    ...obj(draft.header),
    ...obj(draft.fields),
    ...obj(draft.attributes),
    ...obj(draft.changes),
    ...draft,
  };
  const inputs = new Map<Bound, unknown>();
  for (const [key, value] of Object.entries(header)) {
    const b = bindingFor(schema.header, key);
    if (b) inputs.set(b, value);
  }
  for (const b of schema.header) {
    const current = fields.find((f) => f.field === b.key || f.field === b.param.input);
    const org = b.key === "organization" && lookup.org ? { guid: lookup.org, status: "found" } : undefined;
    add(b, b.param.path, b.param.path === "/date" ? date : inputs.get(b), current ?? org);
  }
  let offset = 0;
  for (const [name, submitted] of submittedGroups(schema, draft)) {
    const cols = schema.tables.get(name)!;
    for (const [i, row] of submitted.entries()) {
      const line = lines[offset + i];
      const valuesByColumn = new Map<Bound, unknown>();
      for (const [key, value] of Object.entries(obj(row))) {
        const col = bindingFor(cols, key);
        if (col) valuesByColumn.set(col, value);
      }
      for (const b of cols) {
        const value = valuesByColumn.get(b);
        const chosen = b.key === "nomenclature" && line?.guid ? line : undefined;
        const calculated = line?.[b.param.input] ?? (b.param.onec ? line?.[b.param.onec] : undefined);
        const record =
          chosen ??
          (calculated !== undefined && value === undefined
            ? { status: "found", value: calculated }
            : undefined);
        add(b, b.param.path.replace("/*/", "/" + i + "/"), value, record);
      }
    }
    offset += submitted.length;
  }
  if (
    schema.workflow === "payroll" &&
    typeof draft.period === "string" &&
    /^\d{4}-\d{2}$/.test(draft.period)
  ) {
    values.push({
      path: "/date",
      label: "Дата начисления по расчётному месяцу",
      kind: "date",
      edm: "Edm.DateTime",
      display: date,
      source: "derived",
    });
  }
  return values;
}
