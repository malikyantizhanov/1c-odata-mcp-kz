import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import { COUNTERPARTY_FIELDS } from "../config/mapping.js";

/** Catalog fields of this base: Kazakhstan configurations keep the tax id in ИдентификационныйКодЛичности (counterparties) or ИдентификационныйНомер (organizations). */
export async function catalogFields(conn: Connection, set: string) {
  if (typeof conn.getMetadata !== "function")
    return {
      ...COUNTERPARTY_FIELDS,
      inn: set === "Catalog_Организации" ? "ИдентификационныйНомер" : COUNTERPARTY_FIELDS.inn,
    };
  const entity = (await conn.getMetadata()).entities.get(set);
  const published = new Set(entity?.properties.map((p) => p.name) ?? []);
  const choose = (...names: string[]) => names.find((name) => published.has(name)) ?? "";
  const fields = {
    ref: choose("Ref_Key"),
    name: choose("Description"),
    code: choose("Code"),
    inn: choose(
      set === "Catalog_Организации" ? "ИдентификационныйНомер" : "ИдентификационныйКодЛичности",
      "БИН",
      "ИИН",
    ),
    fullName: choose("НаименованиеПолное"),
    isFolder: choose("IsFolder"),
  };
  if (!fields.ref || !fields.name)
    throw new InputError("В справочнике отсутствуют поля Ref_Key/Description.");
  return fields;
}
