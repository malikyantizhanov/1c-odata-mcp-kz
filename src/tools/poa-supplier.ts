import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import { EMPTY_GUID, guidValue } from "../odata/guid.js";
import { buildQuery } from "../odata/query.js";

export const POA_DOCUMENT = "Document_Доверенность";
const CATALOG = "Catalog_Контрагенты";
const SUPPLIER = "Контрагент_Key";
const RECEIVE_FROM = "НаПолучениеОт";
const FULL_NAME = "НаименованиеПолное";
export const POA_SUPPLIER_FIELDS = [SUPPLIER, RECEIVE_FROM] as const;
const SOURCE =
  "Поле «На получение от» заполнено по полному наименованию поставщика из справочника «Контрагенты».";
const MANUAL =
  "Поставщик изменён. В поле «На получение от» сохранён прежний текст. Проверьте его перед записью.";
const UNKNOWN = "Не удалось подтвердить полное наименование поставщика. Укажите «На получение от» вручную.";
type Row = Record<string, unknown>;

/** The owner may explicitly clear the optional printed name. */
export function isPoaText(entitySet: string, field: string): boolean {
  return entitySet === POA_DOCUMENT && (field === "receiveFrom" || field === RECEIVE_FROM);
}

interface Supplier {
  name?: string;
  inactive?: boolean;
}

/** Read the specified supplier by its own key. Missing flags never prove activity. */
export async function poaSupplier(conn: Connection, ref: unknown): Promise<Supplier> {
  const key = guidValue(ref);
  if (!key || key === EMPTY_GUID) return {};
  try {
    const meta = (await conn.getMetadata()).entities.get(CATALOG);
    const select = ["Ref_Key", "DeletionMark", "IsFolder", FULL_NAME];
    if (!meta || !select.every((name) => meta.properties.some((p) => p.name === name))) return {};
    const supplier = await conn.client.getEntity(CATALOG + "(guid'" + key + "')" + buildQuery({ select }));
    if (guidValue(supplier.Ref_Key) !== key) return {};
    if (supplier.DeletionMark === true || supplier.IsFolder === true) return { inactive: true };
    if (supplier.DeletionMark !== false || supplier.IsFolder !== false) return {};
    const name = supplier[FULL_NAME];
    return typeof name === "string" && name.trim() ? { name } : {};
  } catch {
    return {};
  }
}

/** Only fill an omitted value. A previous nonempty value follows its supplier
 * only when it exactly matches the old verified full name. */
export async function fillPoaSupplier(
  conn: Connection,
  entitySet: string,
  fields: Row,
  current?: Row,
): Promise<string[]> {
  if (entitySet !== POA_DOCUMENT || Object.hasOwn(fields, RECEIVE_FROM)) return [];
  const key = guidValue(fields[SUPPLIER]);
  if (!key || key === EMPTY_GUID || (current && guidValue(current[SUPPLIER]) === key)) return [];
  const target = (await conn.getMetadata()).entities
    .get(entitySet)
    ?.properties.find((p) => p.name === RECEIVE_FROM);
  if (target?.type !== "Edm.String") return [];
  const next = await poaSupplier(conn, key);
  if (next.inactive)
    throw new InputError(
      "Для доверенности выберите действующего поставщика без пометки удаления, не группу.",
    );
  const existing = current?.[RECEIVE_FROM];
  if (typeof existing === "string" && existing.trim()) {
    const old = await poaSupplier(conn, current?.[SUPPLIER]);
    if (old.name !== existing) return [MANUAL];
  }
  if (!next.name || (target.maxLength !== undefined && next.name.length > target.maxLength)) {
    const reason = next.name
      ? "Полное наименование поставщика не помещается в поле «На получение от». Укажите текст вручную."
      : UNKNOWN;
    if (existing) throw new InputError(reason);
    return [reason];
  }
  fields[RECEIVE_FROM] = next.name;
  return [SOURCE];
}

/** /prepare shows the source and suggestion. The writer must read it again for
 * its own preview, so it must not become an explicit user-supplied string. */
export async function suggestPoaSupplier(
  conn: Connection,
  action: string,
  writeWith: Row,
  fields: Row[],
  notes: string[],
  current?: Row,
) {
  if (action !== "create" && action !== "patch") return;
  if (action === "patch" && !current) return;
  const args = writeWith.args as Row;
  if (!args || typeof args !== "object") return;
  const header: Row = { [SUPPLIER]: args.counterpartyRef, ...(args.fields as Row) };
  if (Object.hasOwn(args, "receiveFrom") || Object.hasOwn(header, RECEIVE_FROM)) return;
  const info = await fillPoaSupplier(conn, POA_DOCUMENT, header, action === "patch" ? current : undefined);
  notes.push(...info);
  if (typeof header[RECEIVE_FROM] !== "string") return;
  const key =
    writeWith.tool === "write.document.create_document" || writeWith.tool === "write.document.update_document"
      ? RECEIVE_FROM
      : "receiveFrom";
  const item = fields.find((f) => f.field === key);
  const suggestion = {
    field: key,
    label: "На получение от",
    type: "string",
    status: "default",
    required: false,
    source: "verified_counterparty",
    value: header[RECEIVE_FROM],
    note: SOURCE,
  };
  if (item) Object.assign(item, suggestion);
  else fields.push(suggestion);
}
