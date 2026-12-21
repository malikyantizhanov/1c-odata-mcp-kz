import type { Connection } from "../context.js";
import { ODataError } from "./errors.js";
import { fetchMatches } from "./pagination.js";

/** Вид субконто: наименование и допустимые типы значений в нотации OData (Catalog_X, Document_X, перечисление X). */
export interface SubcontoKind {
  ref: string;
  name: string;
  /** Имена сущностей OData: Catalog_Контрагенты, Document_ГТДИмпорт, ВидыПлатежейВБюджетИФонды (перечисление). */
  types: string[];
  /** Сырые имена типов 1С из ValueType (CatalogRef.Контрагенты, EnumRef.…, String…). */
  rawTypes: string[];
}

/** CatalogRef.X → Catalog_X; DocumentRef.X → Document_X; EnumRef.X → X (перечисление); примитивы — как есть. */
export function odataTypeOf(raw: string): {
  entity: string;
  kind: "catalog" | "document" | "enum" | "other";
} {
  const m = /^(\w+)Ref\.(.+)$/.exec(raw);
  if (!m) return { entity: raw, kind: "other" };
  const [, prefix, name] = m;
  if (prefix === "Catalog") return { entity: `Catalog_${name}`, kind: "catalog" };
  if (prefix === "Document") return { entity: `Document_${name}`, kind: "document" };
  if (prefix === "Enum") return { entity: name!, kind: "enum" };
  return { entity: `${prefix}_${name}`, kind: "other" };
}

const kindsCache = new WeakMap<object, Promise<Map<string, SubcontoKind>>>();

/** Все виды субконто базы (планы видов характеристик «ВидыСубконто…»), Ref_Key в нижнем регистре → вид. */
export function subcontoKinds(conn: Connection): Promise<Map<string, SubcontoKind>> {
  const cached = kindsCache.get(conn);
  if (cached) return cached;
  const p = (async () => {
    const out = new Map<string, SubcontoKind>();
    const sets = [...(await conn.available())].filter(
      (s) => s.startsWith("ChartOfCharacteristicTypes_") && s.includes("Субконто"),
    );
    for (const set of sets) {
      const props = new Set((await conn.getMetadata()).entities.get(set)?.properties.map((p) => p.name));
      const fields = ["Ref_Key", "Description", "PredefinedDataName", "DeletionMark", "IsFolder"];
      const select = fields.filter((f) => props.has(f) || f === "Ref_Key");
      const read = (columns: string[]) =>
        fetchMatches(
          conn.client,
          set,
          { select: columns, filter: "", required: ["Ref_Key"] },
          conn.behavior.pageSize,
        );
      const rows = props.has("ValueType")
        ? await read([...select, "ValueType"]).catch((error: unknown) => {
            if (!(error instanceof ODataError) || !(error.kind === "bad_request" || error.deterministic))
              throw error;
            return read(select);
          })
        : await read(select);
      for (const r of rows) {
        if (r.DeletionMark === true || r.IsFolder === true) continue;
        const vt = r["ValueType"] as { Types?: unknown } | undefined;
        const rawTypes = Array.isArray(vt?.Types) ? vt!.Types.map(String) : [];
        out.set(String(r["Ref_Key"]).toLowerCase(), {
          ref: String(r["Ref_Key"]),
          name: String(r["Description"] || r["PredefinedDataName"] || ""),
          rawTypes,
          types: rawTypes.map((t) => odataTypeOf(t).entity),
        });
      }
    }
    return out;
  })();
  kindsCache.set(conn, p);
  void p.catch(() => {
    if (kindsCache.get(conn) === p) kindsCache.delete(conn);
  });
  return p;
}

export function invalidateSubcontoKinds(conn: Connection): void {
  kindsCache.delete(conn);
}
