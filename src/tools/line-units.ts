import type { Connection } from "../context.js";
import { buildQuery } from "../odata/query.js";
import type { EntityMeta } from "../types/odata.js";

const EMPTY_REF = "00000000-0000-0000-0000-000000000000";
const NOMENCLATURE = "Catalog_Номенклатура";
const BASE_UNIT = "БазоваяЕдиницаИзмерения_Key";

const ref = (v: unknown): string | undefined => {
  const s = typeof v === "string" ? v.replace(/[{}]/g, "").toLowerCase() : "";
  return s && s !== EMPTY_REF ? s : undefined;
};
const noRatio = (v: unknown): boolean => v === undefined || v === null || v === "" || Number(v) === 0;

/**
 * Единица и коэффициент строк товара по номенклатуре — как форма 1С при выборе номенклатуры. Прод 09.12.2026
 * (Probudget, поступление № 197, импорт): строки, записанные общим create_document/update_document, ушли без
 * единицы и с «К» = 0 — 1С не провела документ («Не заполнена колонка "К" в строке 1 списка "ТМЗ"»). Профильные
 * инструменты (поступление, реализация, счёт) ставят базовую единицу и коэффициент 1 сами.
 *
 * В табличных частях с колонками Номенклатура_Key, ЕдиницаИзмерения_Key и Коэффициент: строка с номенклатурой без
 * единицы — базовая единица номенклатуры и «К» = 1; единица — базовая, «К» пуст — 1. Другая единица без «К» —
 * коэффициент не угадываем (справочник единиц номенклатуры обычно не опубликован), только заметка.
 */
export async function fillLineUnits(
  conn: Connection,
  em: EntityMeta,
  payload: Record<string, unknown>,
): Promise<{ payload: Record<string, unknown>; notes: string[] }> {
  const meta = await conn.getMetadata();
  const units = new Map<string, string | undefined>();
  const baseUnit = async (nom: string, set: string): Promise<string | undefined> => {
    const key = `${set}|${nom}`;
    if (!units.has(key)) {
      try {
        const row = await conn.client.getEntity(
          `${set}(guid'${nom}')${buildQuery({ select: ["Ref_Key", BASE_UNIT] })}`,
        );
        units.set(key, ref(row[BASE_UNIT]));
      } catch {
        units.set(key, undefined); // номенклатура не прочиталась — строку не трогаем
      }
    }
    return units.get(key);
  };
  const filled: string[] = [];
  const unknown: string[] = [];
  let out = payload;
  for (const prop of em.properties) {
    const m = /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(prop.type ?? "");
    const rows = out[prop.name];
    if (!m || !Array.isArray(rows) || !rows.length) continue;
    const rm = meta.entities.get(m[1]!);
    const cols = new Set((rm?.properties ?? []).map((p) => p.name));
    if (!cols.has("Номенклатура_Key") || !cols.has("ЕдиницаИзмерения_Key") || !cols.has("Коэффициент"))
      continue;
    const set = (rm?.navigations?.find((n) => n.name === "Номенклатура")?.toType ?? NOMENCLATURE).replace(
      /^StandardODATA\./,
      "",
    );
    const next = (rows as Array<Record<string, unknown>>).map((r) => ({ ...r }));
    const lines: number[] = [];
    for (const [i, row] of next.entries()) {
      const nom = ref(row["Номенклатура_Key"]);
      if (!nom) continue;
      const unit = ref(row["ЕдиницаИзмерения_Key"]);
      if (unit && !noRatio(row["Коэффициент"])) continue;
      const base = await baseUnit(nom, set);
      if (!unit && base) {
        row["ЕдиницаИзмерения_Key"] = base;
        if (noRatio(row["Коэффициент"])) row["Коэффициент"] = 1;
        lines.push(i + 1);
      } else if (unit && base && unit === base) {
        row["Коэффициент"] = 1;
        lines.push(i + 1);
      } else if (noRatio(row["Коэффициент"])) {
        unknown.push(`${prop.name}, строка ${i + 1}`);
      }
    }
    if (lines.length) {
      out = { ...out, [prop.name]: next };
      filled.push(`${prop.name}: строки ${lines.join(", ")}`);
    }
  }
  const notes: string[] = [];
  if (filled.length)
    notes.push(
      `Единица измерения и коэффициент (К = 1) подставлены из базовой единицы номенклатуры: ${filled.join("; ")}.`,
    );
  if (unknown.length)
    notes.push(
      `Коэффициент единицы не заполнен (${unknown.join("; ")}): единица не базовая или у номенклатуры нет базовой ` +
        "единицы — передайте ЕдиницаИзмерения_Key и Коэффициент, иначе 1С не проведёт документ.",
    );
  return { payload: out, notes };
}
