import type { Connection } from "../context.js";
import { buildQuery, cmp, odataGuid } from "./query.js";

/**
 * Где на самом деле лежит Ref_Key, не найденный в запрошенном объекте (план §5: 84 «404» на проде — агент угадывал
 * справочник или вид документа по GUID). Проверяются частые справочники и документы флоу, опубликованные в базе:
 * одна строка $select=Ref_Key на объект, по 5 запросов параллельно, до первого найденного. Только после 404.
 */
const PROBE_SETS = [
  "Catalog_Контрагенты",
  "Catalog_ДоговорыКонтрагентов",
  "Catalog_Номенклатура",
  "Catalog_Организации",
  "Catalog_БанковскиеСчета",
  "Catalog_ФизическиеЛица",
  "Catalog_СотрудникиОрганизаций",
  "Document_РеализацияТоваровУслуг",
  "Document_ПоступлениеТоваровУслуг",
  "Document_СчетНаОплатуПокупателю",
  "Document_СчетНаОплатуПоставщика",
  "Document_ПлатежноеПоручениеИсходящее",
  "Document_ПлатежноеПоручениеВходящее",
  "Document_ПлатежныйОрдерПоступлениеДенежныхСредств",
  "Document_ПлатежныйОрдерСписаниеДенежныхСредств",
  "Document_ПриходныйКассовыйОрдер",
  "Document_РасходныйКассовыйОрдер",
  "Document_ОперацияБух",
  "Document_СчетФактураВыданный",
  "Document_СчетФактураПолученный",
];

export async function locateRef(conn: Connection, ref: string, exclude: string): Promise<string | undefined> {
  let available: ReadonlySet<string>;
  try {
    available = await conn.available();
  } catch {
    return undefined;
  }
  const sets = PROBE_SETS.filter((s) => s !== exclude && available.has(s));
  const query = buildQuery({ filter: cmp("Ref_Key", "eq", odataGuid(ref)), select: ["Ref_Key"], top: 1 });
  for (let i = 0; i < sets.length; i += 5) {
    const batch = sets.slice(i, i + 5);
    const hits = await Promise.all(
      batch.map((s) =>
        conn.client
          .getCollection(s + query)
          .then((page) => ((page.value ?? []).length ? s : undefined))
          .catch(() => undefined),
      ),
    );
    const hit = hits.find(Boolean);
    if (hit) return hit;
  }
  return undefined;
}
