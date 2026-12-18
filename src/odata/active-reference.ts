import { CATALOGS, COUNTERPARTY_FIELDS, resolveEntity } from "../config/mapping.js";
import type { Connection } from "../context.js";
import { normalizeName } from "./fuzzy.js";
import { EMPTY_GUID, guidValue } from "./guid.js";
import { fetchMatches } from "./pagination.js";
import { and, cmp, contains, odataGuid, or } from "./query.js";

export interface ActiveReference {
  id: string;
  name: string;
  bin?: string;
}

// Только варианты казахской кириллицы. Полная транслитерация объединяла бы и разные имена (ы/и/й).
const letters: Record<string, string> = {
  ә: "а",
  ғ: "г",
  қ: "к",
  ң: "н",
  ө: "о",
  ұ: "у",
  ү: "у",
  һ: "х",
  і: "и",
};
const variants = new RegExp(`[${Object.keys(letters).join("")}]`, "gu");
const separators = new RegExp(`[ е${Object.values(letters).join("")}]+`, "u");
const legalForm =
  /(^| )(жауапкершілігі шектеулі серіктестік|жеке кәсіпкер|акционерлік қоғам|жшс|жк|ақ)(?= |$)/gu;

function keyOf(text: string): string {
  const base = normalizeName(text);
  const company = base.replace(legalForm, " ").replace(/ +/g, " ").trim();
  return (company || base).replace(variants, (c) => letters[c]!);
}

/** Сравнение целых названий после нормализации. На сервер отправляем лишь неизменный фрагмент,
 * иначе substringof по исходному запросу потеряет варианты кавычек, ОПФ и казахских букв. */
export async function activeReferences(
  conn: Connection,
  set: string,
  raw: string,
): Promise<ActiveReference[]> {
  const props = new Set((await conn.getMetadata()).entities.get(set)?.properties.map((p) => p.name));
  const names = ["Description", "НаименованиеПолное"].filter((f) => props.has(f));
  const ids = [COUNTERPARTY_FIELDS.inn, "ИдентификационныйНомер", "БИН", "ИИН"].filter((f) => props.has(f));
  const flags = ["DeletionMark", "IsFolder"].filter((f) => props.has(f));
  const text = raw.trim();
  const guid = guidValue(text);
  const bin = /^\d{12}$/.test(text) ? text : undefined;
  const key = guid || bin ? "" : keyOf(text);
  if (!props.has("Ref_Key") || guid === EMPTY_GUID || (!guid && !bin && !key)) return [];

  let filter: string | undefined;
  if (guid) filter = cmp("Ref_Key", "eq", odataGuid(guid));
  else if (bin) {
    if (ids.length) filter = or(...ids.map((f) => contains(f, bin)));
    else {
      // В справочнике сотрудников ИИН часто хранится только у связанного физлица.
      const person = [...props].find((f) => /^Физ(?:ическое)?Лицо_Key$/iu.test(f));
      const people = resolveEntity(CATALOGS.physicalPersons, await conn.available());
      if (!person || !people || people === set) return [];
      const matches = await activeReferences(conn, people, bin);
      if (!matches.length) return [];
      filter = or(...matches.map((p) => cmp(person, "eq", odataGuid(p.id))));
    }
  } else {
    if (!names.length) return [];
    const part = key.split(separators).sort((a, b) => b.length - a.length)[0];
    if (part) filter = or(...names.map((f) => contains(f, part.slice(0, 32))));
  }

  const rows = await fetchMatches(
    conn.client,
    set,
    {
      filter: and(filter, ...flags.map((f) => cmp(f, "eq", "false"))),
      select: ["Ref_Key", ...names, ...ids, ...flags],
      required: ["Ref_Key"],
    },
    conn.behavior.pageSize,
    (row) => {
      if (flags.some((f) => row[f] === true)) return false;
      if (guid) return guidValue(row.Ref_Key) === guid;
      if (bin) return !ids.length || ids.some((f) => String(row[f] ?? "").trim() === bin);
      return names.some((f) => keyOf(String(row[f] ?? "")) === key);
    },
  );
  const hits = new Map<string, ActiveReference>();
  for (const row of rows) {
    const id = guidValue(row.Ref_Key);
    if (!id || id === EMPTY_GUID) continue;
    const name = String(row.Description || row.НаименованиеПолное || id);
    const taxId = bin ?? ids.map((f) => String(row[f] ?? "").trim()).find(Boolean);
    hits.set(id, { id, name, ...(taxId ? { bin: taxId } : {}) });
  }
  return [...hits.values()];
}
