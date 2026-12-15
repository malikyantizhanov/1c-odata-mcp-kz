import type { Connection } from "../context.js";
import { fetchAll } from "./pagination.js";
import { and, cmp, contains, odataString } from "./query.js";
import { InputError } from "../errors.js";
import { CATALOGS } from "../config/mapping.js";
import { requireEntity } from "./publication.js";
import { fetchAllForAggregation } from "./aggregate.js";

/**
 * Хелперы для аналитики: поднимают «срезы» справочников (контрагенты по типу,
 * статьи ДДС по имени) в Set/Map, чтобы тяжёлые вопросы вроде «сколько заплатили
 * ИП в прошлом году» или «приход по статье ДДС "Аренда"» решались одним проходом
 * по документам с клиентским фильтром.
 */

export const COUNTERPARTY_KINDS = ["ИП", "ЮрЛицо", "ФизЛицо", "Нерезидент", "Госорган"] as const;
export type CounterpartyKind = (typeof COUNTERPARTY_KINDS)[number];
export const COUNTERPARTY_KIND_HINT =
  "Категория контрагента в 1С РК. ИП — общий признак предпринимателя, адвоката или частного нотариуса в карточке физлица. ФизЛицо — без этого признака. Нерезидент — указана страна резидентства за пределами РК. Госорган — государственное учреждение.";

/** Без подтверждённой страны пустая ссылка не означает нерезидентство. */
async function foreignCountries(conn: Connection): Promise<Set<string>> {
  const set = await requireEntity(conn, ["Catalog_КлассификаторСтранМира"], "Классификатор стран мира");
  const props = new Set((await conn.getMetadata()).entities.get(set)?.properties.map((p) => p.name));
  const codes = ["КодАльфа2", "Code"].filter((k) => props.has(k));
  if (!codes.length)
    throw new InputError("В классификаторе стран нет поля кода страны для проверки резидентства.");
  const { rows } = await fetchAllForAggregation(conn, set, {
    select: ["Ref_Key", ...codes],
    filter: props.has("DeletionMark") ? cmp("DeletionMark", "eq", "false") : undefined,
    orderby: "Ref_Key",
  });
  const foreign = new Set<string>();
  for (const country of rows) {
    const alpha = String(country.КодАльфа2 ?? "")
      .trim()
      .toUpperCase();
    const numeric = String(country.Code ?? "").trim();
    if (alpha === "KZ" || numeric === "398") continue;
    if (/^[A-Z]{2}$/.test(alpha) || (numeric !== "000" && /^\d{3}$/.test(numeric)))
      foreign.add(String(country.Ref_Key).toLowerCase());
  }
  return foreign;
}

/** Все три отчёта используют одни и те же реквизиты профиля РК. */
export async function counterpartyRefsByKind(conn: Connection, kind: CounterpartyKind): Promise<Set<string>> {
  const set = await requireEntity(conn, CATALOGS.counterparties, "Справочник «Контрагенты»");
  const columns = new Set((await conn.getMetadata()).entities.get(set)?.properties.map((p) => p.name));
  const required = (field: string) => {
    if (!columns.has(field))
      throw new InputError(
        "Нельзя определить категорию «" +
          kind +
          "». В справочнике контрагентов не опубликован реквизит «" +
          field +
          "».",
      );
    return field;
  };
  const criteria = [
    cmp(required("DeletionMark"), "eq", "false"),
    ...(columns.has("IsFolder") ? [cmp("IsFolder", "eq", "false")] : []),
  ];
  const select = ["Ref_Key"];
  let foreign: Set<string> | undefined;
  switch (kind) {
    case "ИП":
    case "ФизЛицо":
      criteria.push(
        cmp(required("ЮрФизЛицо"), "eq", odataString("ФизЛицо")),
        cmp(
          required("ИндивидуальныйПредпринимательАдвокатЧастныйНотариус"),
          "eq",
          kind === "ИП" ? "true" : "false",
        ),
      );
      break;
    case "ЮрЛицо":
      criteria.push(cmp(required("ЮрФизЛицо"), "eq", odataString("ЮрЛицо")));
      break;
    case "Госорган":
      criteria.push(cmp(required("ГосударственноеУчреждение"), "eq", "true"));
      break;
    case "Нерезидент":
      select.push(required("СтранаРезидентства_Key"));
      foreign = await foreignCountries(conn);
      break;
    default:
      throw new InputError("Укажите категорию контрагента из списка " + COUNTERPARTY_KINDS.join(", "));
  }
  const { rows } = await fetchAllForAggregation(
    conn,
    set,
    { filter: and(...criteria), select, orderby: "Ref_Key" },
    "справочник " + kind,
  );
  const refs = new Set<string>();
  for (const row of rows) {
    if (foreign && !foreign.has(String(row.СтранаРезидентства_Key ?? "").toLowerCase())) continue;
    if (row.Ref_Key) refs.add(String(row.Ref_Key).toLowerCase());
  }
  return refs;
}

/**
 * Резолвит статью ДДС: по Ref_Key (GUID), коду (Code) или подстроке наименования.
 * Возвращает массив подходящих — один точный или несколько по подстроке.
 */
export async function resolveCashflowItems(
  conn: Connection,
  query: string,
): Promise<Array<{ ref: string; code?: string; name?: string }>> {
  const set = await requireEntity(conn, CATALOGS.cashflowItems, "Справочник «Статьи ДДС»");
  const trimmed = query.trim();
  const isGuid = /^\{?[0-9a-fA-F-]{32,38}\}?$/.test(trimmed);
  const filter = isGuid
    ? cmp("Ref_Key", "eq", `guid'${trimmed.replace(/[{}]/g, "")}'`)
    : and(
        cmp("IsFolder", "eq", "false"),
        `(${cmp("Code", "eq", odataString(trimmed))} or ${contains("Description", trimmed)})`,
      );
  const { rows } = await fetchAll(
    conn.client,
    set,
    { filter, select: ["Ref_Key", "Code", "Description"] },
    20,
    20,
  );
  return rows.map((r) => ({
    ref: String(r["Ref_Key"]),
    code: r["Code"] ? String(r["Code"]) : undefined,
    name: r["Description"] ? String(r["Description"]) : undefined,
  }));
}
