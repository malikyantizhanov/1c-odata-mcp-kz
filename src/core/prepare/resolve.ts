import type { Connection } from "../../context.js";
import { ProblemError } from "../../errors.js";
import { catalogFields } from "../../odata/catalog-fields.js";
import { ODataError } from "../../odata/errors.js";
import { EMPTY_GUID, guidValue } from "../../odata/guid.js";
import { requireEntity } from "../../odata/publication.js";
import { fetchAll } from "../../odata/pagination.js";
import { and, buildQuery, cmp, odataString } from "../../odata/query.js";
import type { ODataEntity } from "../../types/odata.js";
import { catalogCandidates } from "../../tools/catalog-lookup.js";
import { CATALOGS } from "../../config/mapping.js";

type Candidate = { id: string; name: string; bin?: string; score?: number };
type Resolution =
  | { status: "resolved"; entity: Candidate }
  | { status: "choose" | "not_found" | "incomplete"; candidates: Candidate[] };

const result = (resolution: Resolution) => ({ resolution });

/** Read-only discovery. A possible match is an option for the accountant, without a resolved entity. */
export async function findCounterparty(conn: Connection, query: string, limit: number) {
  const set = await requireEntity(conn, CATALOGS.counterparties, "Справочник «Контрагенты»");
  const fields = await catalogFields(conn, set);
  const props = (await conn.getMetadata()).entities.get(set)?.properties ?? [];
  const active = props.some((p) => p.name === "DeletionMark");
  // Without the deletion field, an authoritative active link cannot be established.
  if (!active) return result({ status: "incomplete", candidates: [] });
  const select = [fields.ref, fields.name, fields.inn, fields.isFolder, "DeletionMark"].filter(Boolean);
  const candidate = (row: ODataEntity, score?: number): Candidate | undefined => {
    const id = guidValue(row[fields.ref]);
    if (!id || id === EMPTY_GUID || row.DeletionMark !== false || row[fields.isFolder] === true) return;
    const name = String(row[fields.name] ?? "");
    if (!name) return;
    const bin = String(row[fields.inn] ?? "");
    return { id, name, ...(bin ? { bin } : {}), ...(score === undefined ? {} : { score }) };
  };
  const ref = guidValue(query);
  if (ref) {
    if (ref === EMPTY_GUID) return result({ status: "not_found", candidates: [] });
    const row = await conn.client
      .getEntity(`${set}(guid'${ref}')${buildQuery({ select })}`)
      .catch((error: unknown) => {
        if (error instanceof ODataError && error.kind === "not_found") return undefined;
        throw error;
      });
    if (row && typeof row.DeletionMark !== "boolean") return result({ status: "incomplete", candidates: [] });
    const entity = row && candidate(row);
    return result(
      entity?.id === ref ? { status: "resolved", entity } : { status: "not_found", candidates: [] },
    );
  }
  const compact = query.replace(/\s+/g, "");
  const taxIds = [...new Set(Array.from(query.matchAll(/(?<![\d-])\d{12}(?![\d-])/g), (m) => m[0]))];
  if (taxIds.length > 1)
    throw new ProblemError({
      code: "invalid_value",
      status: 422,
      param: "findEntity",
      what: "Для одного поиска укажите один БИН или ИИН.",
    });
  const bin = /^\d{12}$/.test(compact) ? compact : taxIds[0];
  if (bin) {
    if (!fields.inn)
      throw new ProblemError({
        code: "filter_not_supported",
        status: 422,
        param: "findEntity",
        what: "В справочнике этой базы отсутствует поле БИН/ИИН.",
      });
    const { rows, truncated } = await fetchAll(
      conn.client,
      set,
      {
        select,
        filter: and(
          cmp(fields.inn, "eq", odataString(bin)),
          cmp("DeletionMark", "eq", "false"),
          fields.isFolder ? cmp(fields.isFolder, "eq", "false") : undefined,
        ),
        orderby: fields.ref,
      },
      21,
      21,
    );
    const byId = new Map<string, Candidate>();
    for (const row of rows) {
      const entity = candidate(row);
      if (entity?.bin === bin) byId.set(entity.id, entity);
    }
    const candidates = [...byId.values()].slice(0, limit);
    if (
      truncated ||
      rows.some((row) => typeof row.DeletionMark !== "boolean" || typeof row[fields.inn] !== "string")
    )
      return result({ status: "incomplete", candidates });
    if (byId.size === 1) return result({ status: "resolved", entity: candidates[0]! });
    return result({ status: byId.size ? "choose" : "not_found", candidates });
  }
  const matches = await catalogCandidates(conn, set, query, {
    select: [...select, fields.fullName].filter(Boolean),
    variants: true,
    taxId: true,
    code: false,
    propagateLookupErrors: true,
    limit,
  });
  const byId = new Map<string, Candidate>();
  for (const hit of matches.candidates) {
    const option = candidate(hit.row, Math.round(hit.score * 100) / 100);
    if (option) byId.set(option.id, option);
  }
  const candidates = [...byId.values()];
  if (matches.candidates.some((hit) => typeof hit.row.DeletionMark !== "boolean"))
    return result({ status: "incomplete", candidates });
  if (matches.status === "found" && matches.how === "exact" && matches.total === 1 && candidates.length === 1)
    return result({ status: "resolved", entity: candidates[0]! });
  return result({ status: candidates.length ? "choose" : "not_found", candidates });
}
