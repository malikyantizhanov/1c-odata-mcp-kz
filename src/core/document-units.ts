import type { Connection } from "../context.js";
import { guidValue, isEmptyReferenceValue, sameRef } from "../odata/guid.js";
import { buildQuery, odataGuid } from "../odata/query.js";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import type { OnecBody } from "./mapping.js";

const unitKey = "ЕдиницаИзмерения_Key";
const skuKey = "Номенклатура_Key";
const baseKey = "БазоваяЕдиницаИзмерения_Key";
const sourceKey = "ДокументОснование_Key";
const factor = "Коэффициент";
const nav = (m: EntityMeta | undefined, name: string) =>
  m?.navigations?.find((n) => n.name === name && !n.collection)?.toType.replace(/^StandardODATA\./, "");
const active = (d: ODataEntity | undefined, id: string) =>
  !!d && d.DeletionMark === false && !d.IsFolder && sameRef(d.Ref_Key, id);
const present = (value: unknown) => !isEmptyReferenceValue(value) && value !== undefined;
const validRef = (value: unknown) => (present(value) ? guidValue(value) : undefined);
const numeric = /^Edm\.(?:Double|Single|Decimal|Int16|Int32|Int64)$/;
const rowsSet = (m: EntityMeta | undefined, field: string) =>
  /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(
    m?.properties.find((p) => p.name === field)?.type ?? "",
  )?.[1];

/**
 * Только при создании. Единица документа-основания может отличаться от базовой.
 * Если в основании неоднозначность или различие справочников, оставляем выбор пользователю.
 * В существующих строках явное очищение значения не отменяется.
 */
export async function fillDocumentUnits(
  conn: Connection,
  set: string,
  mapped: OnecBody,
  organization?: unknown,
): Promise<string[]> {
  const notes: string[] = [];
  if (!set.startsWith("Document_") || !Object.values(mapped.tables).some((rows) => rows.length)) return notes;
  const meta = (await conn.getMetadata()).entities;
  const doc = meta.get(set);
  const cache = new Map<string, Promise<ODataEntity | undefined>>();
  const read = (target: string, id: string, cols: string[]) => {
    const m = meta.get(target);
    if (!m?.properties?.some((p) => p.name === "DeletionMark")) return;
    const select = ["Ref_Key", "DeletionMark", "IsFolder", ...cols].filter((f) =>
      m.properties.some((p) => p.name === f),
    );
    const path = target + "(" + odataGuid(id) + ")" + buildQuery({ select });
    if (!cache.has(path))
      cache.set(
        path,
        conn.client.getEntity(path).catch(() => undefined),
      );
    return cache.get(path);
  };
  const org = validRef(mapped.fields.Организация_Key ?? organization);
  for (const [table, rows] of Object.entries(mapped.tables)) {
    const part = meta.get(rowsSet(doc, table) ?? "");
    const typed = (name: string) => part?.properties.find((p) => p.name === name)?.type;
    if (typed(unitKey) !== "Edm.Guid" || typed(skuKey) !== "Edm.Guid" || !numeric.test(typed(factor) ?? ""))
      continue;
    const units = nav(part, "ЕдиницаИзмерения"),
      items = nav(part, "Номенклатура");
    if (!units?.startsWith("Catalog_") || !items?.startsWith("Catalog_")) continue;
    const fresh: ODataEntity[] = [];
    for (const [i, r] of rows.entries()) {
      const row = { ...r };
      fresh.push(row);
      const article = validRef(row[skuKey]);
      // Отдельно переданное пустое значение — решение пользователя.
      if (
        !article ||
        (Object.hasOwn(row, unitKey) && !validRef(row[unitKey])) ||
        (Object.hasOwn(row, unitKey) && Object.hasOwn(row, factor))
      )
        continue;
      const sku = await read(items, article, ["Услуга", baseKey]);
      if (!active(sku, article) || sku?.Услуга === true) continue;
      const basis = validRef(row[sourceKey] ?? mapped.fields[sourceKey]);
      let unit: string | undefined;
      let ratio: number | undefined;
      if (basis) {
        const parent = nav(part, "ДокументОснование") ?? nav(doc, "ДокументОснование");
        if (!org || !parent?.startsWith("Document_")) continue;
        const parentPart = meta.get(rowsSet(meta.get(parent), table) ?? "");
        if (nav(parentPart, "Номенклатура") !== items || nav(parentPart, "ЕдиницаИзмерения") !== units)
          continue;
        const src = await read(parent, basis, ["Организация_Key", "Контрагент_Key", table]);
        if (!src || !active(src, basis) || !sameRef(src.Организация_Key, org) || !Array.isArray(src[table]))
          continue;
        const party = validRef(mapped.fields.Контрагент_Key);
        if (party && !sameRef(src.Контрагент_Key, party)) continue;
        const matches = src[table].filter((s: ODataEntity) => sameRef(s[skuKey], article));
        if (!matches.length) continue;
        unit = validRef(matches[0][unitKey]);
        ratio = Number(matches[0][factor]);
        if (
          !unit ||
          !Number.isFinite(ratio) ||
          ratio <= 0 ||
          matches.some((s: ODataEntity) => !sameRef(s[unitKey], unit) || Number(s[factor]) !== ratio)
        ) {
          notes.push(
            table +
              ", строка " +
              (i + 1) +
              ". Проверьте единицу и коэффициент по строкам документа-основания.",
          );
          continue;
        }
      } else {
        if (nav(meta.get(items), "БазоваяЕдиницаИзмерения") !== units) continue;
        unit = validRef(sku?.[baseKey]);
        ratio = 1;
      }
      if (!unit || !ratio || !Number.isFinite(ratio) || ratio <= 0) continue;
      if (typed(factor)?.startsWith("Edm.Int") && !Number.isSafeInteger(ratio)) continue;
      if (Object.hasOwn(row, unitKey) && !sameRef(row[unitKey], unit)) continue;
      if (Object.hasOwn(row, factor) && Number(row[factor]) !== ratio) continue;
      const measure = await read(units, unit, ["Description", "Owner_Key"]);
      if (
        !measure ||
        !active(measure, unit) ||
        (validRef(measure.Owner_Key) && !sameRef(measure.Owner_Key, article))
      )
        continue;
      row[unitKey] ??= unit;
      row[factor] ??= ratio;
      notes.push(
        table +
          ", строка " +
          (i + 1) +
          ". Единица " +
          String(measure.Description ?? "из 1С") +
          " и коэффициент " +
          ratio +
          (basis ? " по документу-основанию." : " по карточке номенклатуры."),
      );
    }
    mapped.tables[table] = fresh;
  }
  return notes;
}
