import type { Connection } from "../context.js";
import { fetchAll } from "./pagination.js";
import { and, cmp, contains, odataGuid, odataString } from "./query.js";
import { resolveEntity } from "../config/mapping.js";
import { requireEntity } from "./publication.js";
import { InputError } from "../errors.js";

/**
 * Резолверы справочных данных, нужных для записи «богатой» карточки контрагента:
 * виды контактной информации, банк по БИК, доп.реквизиты.
 */

export const KI_KINDS = ["Catalog_ВидыКонтактнойИнформации"] as const;
const BANKS = ["Catalog_Банки"] as const;
const ADD_PROPS = ["ChartOfCharacteristicTypes_ДополнительныеРеквизитыИСведения"] as const;

export interface ContactKind {
  key: string;
  тип: string;
}
export interface ContactKinds {
  phone?: ContactKind;
  email?: ContactKind;
  address?: ContactKind;
}

/** Виды КИ для контрагентов: телефон / email / (юридический) адрес. */
export async function contactKindsForCounterparties(conn: Connection): Promise<ContactKinds> {
  const set = resolveEntity(KI_KINDS, await conn.available());
  if (!set) return {};
  const props = new Set(((await conn.getMetadata()).entities.get(set)?.properties ?? []).map((p) => p.name));
  // Казахстанская БП: справочник плоский (нет групп и IsFolder), вид привязан к объекту реквизитом
  // ВидОбъектаКонтактнойИнформации, у видов контрагента — предопределённые имена (ЮрАдресКонтрагента, …).
  // Запрос с IsFolder там — 400 «Сегмент пути IsFolder не найден» (прод 26.11.2026).
  if (props.size && !props.has("IsFolder")) return flatContactKinds(conn, set, props);
  const { rows: folders } = await fetchAll(
    conn.client,
    set,
    {
      filter: and(contains("Description", "Контрагенты"), cmp("IsFolder", "eq", "true")),
      select: ["Ref_Key"],
    },
    1,
    1,
  );
  const folder = folders[0];
  if (!folder) return {};
  const { rows } = await fetchAll(
    conn.client,
    set,
    {
      filter: and(
        cmp("Parent_Key", "eq", odataGuid(String(folder["Ref_Key"]))),
        cmp("IsFolder", "eq", "false"),
      ),
      select: ["Ref_Key", "Description", "Тип"],
    },
    50,
    50,
  );
  const out: ContactKinds = {};
  for (const r of rows) {
    const t = String(r["Тип"]);
    const d = String(r["Description"]);
    const kind = { key: String(r["Ref_Key"]), тип: t };
    if (t === "Телефон" && !out.phone) out.phone = kind;
    else if (t === "АдресЭлектроннойПочты" && !out.email) out.email = kind;
    else if (t === "Адрес" && d.toLowerCase().includes("юридическ")) out.address = kind;
  }
  if (!out.address) {
    const a = rows.find((r) => String(r["Тип"]) === "Адрес");
    if (a) out.address = { key: String(a["Ref_Key"]), тип: "Адрес" };
  }
  return out;
}

/** Виды КИ контрагента в плоском справочнике (казахстанская БП): юр. адрес, телефон, email. */
async function flatContactKinds(conn: Connection, set: string, props: Set<string>): Promise<ContactKinds> {
  const select = [
    "Ref_Key",
    "Description",
    "Тип",
    "ВидОбъектаКонтактнойИнформации",
    "PredefinedDataName",
    "DeletionMark",
  ].filter((f) => props.has(f));
  const { rows } = await fetchAll(conn.client, set, { select }, 200, 200);
  const live = rows.filter(
    (r) =>
      r["DeletionMark"] !== true &&
      (!props.has("ВидОбъектаКонтактнойИнформации") ||
        String(r["ВидОбъектаКонтактнойИнформации"]) === "Контрагенты"),
  );
  const pick = (predefined: string, type: string, word?: string): ContactKind | undefined => {
    const hit =
      live.find((r) => String(r["PredefinedDataName"] ?? "") === predefined) ??
      live.find(
        (r) =>
          String(r["Тип"]) === type &&
          (!word ||
            String(r["Description"] ?? "")
              .toLowerCase()
              .includes(word)),
      );
    return hit ? { key: String(hit["Ref_Key"]), тип: String(hit["Тип"] ?? type) } : undefined;
  };
  const out: ContactKinds = {};
  const phone = pick("ТелефонКонтрагента", "Телефон");
  const email = pick("АдресЭлектроннойПочтыКонтрагента", "АдресЭлектроннойПочты");
  const address = pick("ЮрАдресКонтрагента", "Адрес", "юридическ");
  if (phone) out.phone = phone;
  if (email) out.email = email;
  if (address) out.address = address;
  return out;
}

/**
 * Банк по БИК. В РФ БИК обычно в Code; в казахстанской базе — в реквизите «БИК»
 * (Code тогда порядковый). Ищем по Code, при отсутствии — по «БИК», если поле есть в $metadata.
 */
export async function resolveBankByBik(
  conn: Connection,
  bik: string,
): Promise<{ ref: string; name: string }> {
  const set = await requireEntity(conn, BANKS, "Справочник «Банки»");
  const notFolder = cmp("IsFolder", "eq", "false");
  const byCode = await fetchAll(
    conn.client,
    set,
    {
      filter: and(cmp("Code", "eq", odataString(bik)), notFolder),
      select: ["Ref_Key", "Description"],
    },
    3,
    3,
  );
  let first = byCode.rows[0];
  if (!first) {
    const meta = await conn.getMetadata();
    const hasBik = !!meta.entities.get(set)?.properties.some((p) => p.name === "БИК");
    if (hasBik) {
      const byBik = await fetchAll(
        conn.client,
        set,
        {
          filter: and(cmp("БИК", "eq", odataString(bik)), notFolder),
          select: ["Ref_Key", "Description"],
        },
        3,
        3,
      );
      first = byBik.rows[0];
    }
  }
  if (!first)
    throw new InputError(
      `Банк с БИК ${bik} не найден в справочнике «Банки». Подготовьте его создание через write.catalog.create_bank с проверенными наименованием и БИК, затем повторите создание счёта.`,
    );
  return { ref: String(first["Ref_Key"]), name: String(first["Description"] ?? "") };
}

/** Ref доп.реквизита по точному наименованию (напр. «ОГРН»), либо undefined если не настроен. */
export async function resolveAdditionalProperty(conn: Connection, name: string): Promise<string | undefined> {
  const set = resolveEntity(ADD_PROPS, await conn.available());
  if (!set) return undefined;
  const { rows } = await fetchAll(
    conn.client,
    set,
    { filter: cmp("Description", "eq", odataString(name)), select: ["Ref_Key"] },
    1,
    1,
  );
  return rows[0] ? String(rows[0]["Ref_Key"]) : undefined;
}
