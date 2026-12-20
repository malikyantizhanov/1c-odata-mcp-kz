import { aliasFor } from "../normalize-workflow.js";
import { obj, type Row, type DocumentFields, type Issue } from "./document-fields.js";

/** The resolver appends hits in submission order, not in the order of the XML schema. */
export function submittedGroups(schema: DocumentFields, draft: Row) {
  const groups = new Map<string, unknown[]>();
  for (const [name, arr] of Object.entries({ ...obj(draft.tables), ...draft })) {
    if (!Array.isArray(arr)) continue;
    const native = name === "services" ? "Услуги" : name === "goods" ? "Товары" : name;
    const key = schema.tables.has(native)
      ? native
      : schema.workflow
        ? aliasFor(name, [...schema.tables.keys()])
        : undefined;
    if (key) groups.set(key, arr);
  }
  return groups;
}

/** Workflows accept one array of typed lines. Coalesce separate sections without losing their kinds. */
export function combineSections(draft: Row, workflow?: string): { draft: Row; issues: Issue[] } {
  const ok = { draft, issues: [] as Issue[] };
  if (!workflow || !["quick-invoice", "quick-sale", "supplier-invoice"].includes(workflow)) return ok;
  const names = new Map([
    ["goods", "goods"],
    ["Товары", "goods"],
    ["services", "service"],
    ["Услуги", "service"],
  ]);
  const groups = Object.entries({ ...obj(draft.tables), ...draft }).filter(
    ([k, v]) => names.has(k) && Array.isArray(v),
  );
  if (groups.length === 0) return ok;
  const problem = (path: string) => ({
    draft,
    issues: [
      {
        path,
        code: "conflict",
        message:
          "Передайте товары и услуги отдельными разделами или общим списком со свойством kind. Проверьте повторяющиеся строки.",
      },
    ],
  });
  if (
    ["lines", "items", "rows"].some((k) => draft[k] !== undefined) ||
    new Set(groups.map(([k]) => names.get(k))).size !== groups.length
  )
    return problem("/draft/lines");
  const out = { ...draft };
  const tables = { ...obj(draft.tables) };
  const lines: unknown[] = [];
  for (const [k, arr] of groups) {
    if (Object.hasOwn(tables, k) && Object.hasOwn(draft, k)) return problem("/draft/" + k);
    const expected = names.get(k);
    const kind = expected === "service" && workflow === "supplier-invoice" ? "services" : expected;
    for (const [i, value] of (arr as unknown[]).entries()) {
      const entry: Row = typeof value === "string" ? { name: value } : obj(value);
      if (entry.kind !== undefined && entry.kind !== kind) return problem("/draft/" + k + "/" + i + "/kind");
      if (!value || (typeof value !== "object" && typeof value !== "string") || Array.isArray(value))
        return {
          draft,
          issues: [
            {
              path: "/draft/" + k + "/" + i,
              code: "invalid_row",
              message: "Строка должна содержать реквизиты позиции.",
            },
          ],
        };
      lines.push({ ...entry, kind });
    }
    delete tables[k];
    delete out[k];
  }
  if (Object.keys(tables).length) out.tables = tables;
  else delete out.tables;
  out.lines = lines;
  return { draft: out, issues: [] };
}
