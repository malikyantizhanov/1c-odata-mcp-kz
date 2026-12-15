import type { Connection } from "../context.js";
import { fetchAll } from "./pagination.js";
import { and, cmp, odataString } from "./query.js";
import { resolveEntity } from "../config/mapping.js";
import { requireEntity } from "./publication.js";
import { InputError } from "../errors.js";

/**
 * Резолверы справочных данных, нужных для записи «богатой» карточки контрагента:
 * виды контактной информации, банк по БИК.
 */

export const KI_KINDS = ["Catalog_ВидыКонтактнойИнформации"] as const;
const BANKS = ["Catalog_Банки"] as const;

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

/** В БК Казахстана БИК хранится отдельно от внутреннего кода банка. */
export async function resolveBankByBik(
  conn: Connection,
  bik: string,
): Promise<{ ref: string; name: string }> {
  const set = await requireEntity(conn, BANKS, "Справочник «Банки»");
  const props = new Set((await conn.getMetadata()).entities.get(set)?.properties.map((p) => p.name));
  if (!props.has("БИК")) throw new InputError("В справочнике «Банки» не опубликован реквизит БИК.");
  const { rows } = await fetchAll(
    conn.client,
    set,
    {
      filter: and(
        cmp("БИК", "eq", odataString(bik.trim().toUpperCase())),
        props.has("IsFolder") ? cmp("IsFolder", "eq", "false") : undefined,
        props.has("DeletionMark") ? cmp("DeletionMark", "eq", "false") : undefined,
      ),
      select: ["Ref_Key", "Description"],
    },
    2,
    2,
  );
  if (rows.length > 1)
    throw new InputError(
      "Найдено несколько действующих банков с БИК " + bik + ". Уточните карточку банка в 1С.",
    );
  const first = rows[0];
  if (!first)
    throw new InputError(
      `Банк с БИК ${bik} не найден в справочнике «Банки». Подготовьте его создание через write.catalog.create_bank с проверенными наименованием и БИК, затем повторите создание счёта.`,
    );
  return { ref: String(first["Ref_Key"]), name: String(first["Description"] ?? "") };
}
