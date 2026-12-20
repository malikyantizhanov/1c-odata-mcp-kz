import type { Connection } from "../../context.js";
import { ProblemError } from "../../errors.js";
import { catalogFields } from "../../odata/catalog-fields.js";
import { ODataError } from "../../odata/errors.js";
import { EMPTY_GUID, guidValue } from "../../odata/guid.js";
import { requireEntity } from "../../odata/publication.js";
import { ownerFilter } from "../../odata/owner.js";
import { fetchAll } from "../../odata/pagination.js";
import { and, buildQuery, cmp, odataGuid, odataString } from "../../odata/query.js";
import type { ODataEntity } from "../../types/odata.js";
import { catalogCandidates } from "../../tools/catalog-lookup.js";
import { CATALOGS } from "../../config/mapping.js";

type Candidate = { id: string; name: string; bin?: string; score?: number; kind?: "goods" | "service" };
const catalogs = {
  counterparties: { names: CATALOGS.counterparties, label: "Контрагенты" },
  items: { names: CATALOGS.nomenclature, label: "Номенклатура" },
  contracts: { names: CATALOGS.contracts, label: "Договоры" },
};
type Resolution =
  | { status: "resolved"; entity: Candidate }
  | { status: "choose" | "not_found" | "incomplete"; candidates: Candidate[] };

const result = (resolution: Resolution) => ({ resolution });

const validRef = (value: unknown) => {
  const id = guidValue(value);
  return id === EMPTY_GUID ? undefined : id;
};
const readRef = (conn: Connection, set: string, ref: string, select: string[]) =>
  conn.client.getEntity(`${set}(${odataGuid(ref)})${buildQuery({ select })}`).catch((error: unknown) => {
    if (error instanceof ODataError && error.kind === "not_found") return undefined;
    throw error;
  });

async function activeScopeRef(conn: Connection, set: string, ref: string, field: string) {
  const props = (await conn.getMetadata()).entities.get(set)?.properties ?? [];
  if (!props.some((p) => p.name === "DeletionMark"))
    throw new ProblemError({
      code: "filter_not_supported",
      param: field,
      what: "В этой базе нельзя проверить состояние указанного объекта.",
    });
  const row = await readRef(conn, set, ref, ["Ref_Key", "DeletionMark"]);
  if (!row || guidValue(row.Ref_Key) !== ref || row.DeletionMark !== false)
    throw new ProblemError({
      code: "ref_not_found",
      param: field,
      what: "Укажите ссылку на действующий элемент нужного справочника.",
    });
}

async function contractScope(
  conn: Connection,
  set: string,
  owner: string | undefined,
  organization: string | undefined,
) {
  const ownerRef = validRef(owner);
  const organizationRef = validRef(organization);
  if (!ownerRef || !organizationRef)
    throw new ProblemError({
      code: "invalid_value",
      param: ownerRef ? "organization" : "owner",
      what: "Для поиска договора нужны ссылки на контрагента и организацию.",
    });
  const props = (await conn.getMetadata()).entities.get(set)?.properties ?? [];
  const ownerSet = await requireEntity(conn, CATALOGS.counterparties, "Контрагенты");
  const orgSet = await requireEntity(conn, CATALOGS.organizations, "Организации");
  const ownerGuard = await ownerFilter(conn, set, ownerRef, ownerSet);
  const orgField = "Организация_Key";
  if (!ownerGuard?.filter || !props.some((p) => p.name === orgField))
    throw new ProblemError({
      code: "filter_not_supported",
      param: ownerGuard?.filter ? "organization" : "owner",
      what: "В этой базе нельзя проверить принадлежность договора контрагенту и организации.",
    });
  const ownerField = ownerGuard.field.field;
  const ownerType = ownerGuard.field.kind === "composite" ? ownerField + "_Type" : undefined;
  if (ownerType && !props.some((p) => p.name === ownerType))
    throw new ProblemError({
      code: "filter_not_supported",
      param: "owner",
      what: "В этой базе нельзя проверить тип владельца договора.",
    });
  await Promise.all([
    activeScopeRef(conn, ownerSet, ownerRef, "owner"),
    activeScopeRef(conn, orgSet, organizationRef, "organization"),
  ]);
  return {
    filter: and(ownerGuard.filter, cmp(orgField, "eq", odataGuid(organizationRef))),
    fields: [ownerField, orgField, ...(ownerType ? [ownerType] : [])],
    matches: (row: ODataEntity) =>
      guidValue(row[ownerField]) === ownerRef &&
      guidValue(row[orgField]) === organizationRef &&
      (!ownerType || String(row[ownerType]).split(".").at(-1) === ownerSet),
  };
}

/** Read-only discovery. A possible match is an option for the accountant, without a resolved entity. */
export async function findCatalogEntity(
  conn: Connection,
  resource: keyof typeof catalogs,
  query: string,
  limit: number,
  owner?: string,
  organization?: string,
) {
  if (owner !== undefined && resource !== "contracts")
    throw new ProblemError({
      code: "invalid_value",
      param: "owner",
      what: "Владелец указывается только при поиске договора.",
    });
  const { names, label } = catalogs[resource];
  const set = await requireEntity(conn, names, label);
  const scope = resource === "contracts" ? await contractScope(conn, set, owner, organization) : undefined;
  const fields = await catalogFields(conn, set);
  const props = (await conn.getMetadata()).entities.get(set)?.properties ?? [];
  const active = props.some((p) => p.name === "DeletionMark");
  // Without the deletion field, an authoritative active link cannot be established.
  if (!active) return result({ status: "incomplete", candidates: [] });
  const kindField = resource === "items" && props.some((p) => p.name === "Услуга") ? "Услуга" : undefined;
  const select = [
    fields.ref,
    fields.name,
    fields.inn,
    fields.isFolder,
    "DeletionMark",
    kindField,
    ...(scope?.fields ?? []),
  ].filter((field): field is string => !!field);
  const candidate = (row: ODataEntity, score?: number): Candidate | undefined => {
    const id = guidValue(row[fields.ref]);
    if (
      !id ||
      id === EMPTY_GUID ||
      row.DeletionMark !== false ||
      row[fields.isFolder] === true ||
      (scope && !scope.matches(row))
    )
      return;
    const name = String(row[fields.name] ?? "");
    if (!name) return;
    const bin = String(row[fields.inn] ?? "");
    const kind =
      kindField && typeof row[kindField] === "boolean" ? (row[kindField] ? "service" : "goods") : undefined;
    return {
      id,
      name,
      ...(bin ? { bin } : {}),
      ...(kind ? { kind } : {}),
      ...(score === undefined ? {} : { score }),
    };
  };
  const ref = guidValue(query);
  if (ref) {
    if (ref === EMPTY_GUID) return result({ status: "not_found", candidates: [] });
    const row = await readRef(conn, set, ref, select);
    if (row && typeof row.DeletionMark !== "boolean") return result({ status: "incomplete", candidates: [] });
    const entity = row && candidate(row);
    return result(
      entity?.id === ref ? { status: "resolved", entity } : { status: "not_found", candidates: [] },
    );
  }
  const compact = query.replace(/\s+/g, "");
  const taxIds = [...new Set(Array.from(query.matchAll(/(?<![\d-])\d{12}(?![\d-])/g), (m) => m[0]))];
  if (resource === "counterparties" && taxIds.length > 1)
    throw new ProblemError({
      code: "invalid_value",
      status: 422,
      param: "findEntity",
      what: "Для одного поиска укажите один БИН или ИИН.",
    });
  const bin = /^\d{12}$/.test(compact) ? compact : taxIds[0];
  if (resource === "counterparties" && bin) {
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
    taxId: resource === "counterparties",
    code: false,
    filter: scope?.filter,
    propagateLookupErrors: true,
    limit,
  });
  const byId = new Map<string, Candidate>();
  for (const hit of matches.candidates) {
    const option = candidate(hit.row, Math.round(hit.score * 100) / 100);
    if (option) byId.set(option.id, option);
  }
  const candidates = [...byId.values()];
  // Усечённая выдача или строки без проверяемого состояния — недостоверный поиск:
  // вариант без resolved, чтобы не создать дубль.
  if (matches.total > matches.candidates.length) return result({ status: "incomplete", candidates });
  if (matches.candidates.some((hit) => typeof hit.row.DeletionMark !== "boolean"))
    return result({ status: "incomplete", candidates });
  if (matches.status === "found" && matches.how === "exact" && matches.total === 1 && candidates.length === 1)
    return result({ status: "resolved", entity: candidates[0]! });
  return result({ status: candidates.length ? "choose" : "not_found", candidates });
}
