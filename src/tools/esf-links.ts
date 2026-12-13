import type { Connection } from "../context.js";
import { ODataError } from "../odata/errors.js";
import { guidOf } from "../odata/guid.js";
import { fetchByKeys, IncompleteDuplicateCheck } from "../odata/pagination.js";
import { cmp } from "../odata/query.js";

/**
 * Ищем по самой ссылке независимо от даты и владельца связанного документа.
 * Для составного реквизита 1С требует cast к конкретному виду документа.
 * Лимит применяется только к совпадениям, включая записи регистров.
 */
export async function linkedRows(
  conn: Connection,
  set: string,
  field: string,
  target: string,
  refs: string[],
  select: string[] = [],
) {
  if (!refs.length) return [];
  if (!(await conn.available()).has(set))
    throw new ODataError({ kind: "not_found", message: set + " не опубликован" });
  const typeField = field + "_Type";
  const document = set.startsWith("Document_");
  // В регистре по первичным документам встречается и простая ссылка на СФ.
  const composite =
    set !== "InformationRegister_АктуальныеЭСФПоПервичнымДокументам" ||
    (await conn.getMetadata()).entities.get(set)?.properties.some((p) => p.name === typeField);
  const keys = new Set(refs.map(guidOf));
  const { rows, truncated } = await fetchByKeys(conn.client, set, keys, {
    field,
    ...(composite ? { referenceType: target } : {}),
    filter: document ? cmp("DeletionMark", "eq", "false") : undefined,
    select: [...select, field, ...(composite ? [typeField] : [])],
    pageSize: conn.behavior.pageSize,
    maxRows: conn.behavior.maxRows,
  }).catch((e: unknown) => {
    // Даже для необязательного регистра отказ 1С в отборе не означает, что ссылка свободна.
    if (e instanceof ODataError && (e.kind === "bad_request" || e.kind === "server"))
      throw new IncompleteDuplicateCheck(set);
    throw e;
  });
  if (truncated) throw new IncompleteDuplicateCheck(set);
  return rows.filter(
    (r) =>
      keys.has(guidOf(String(r[field]))) &&
      (!composite || String(r[typeField]).replace(/^StandardODATA\./, "") === target),
  );
}
