import { AsyncLocalStorage } from "node:async_hooks";
import type { Connection } from "../context.js";
import { fetchByKeys } from "../odata/pagination.js";
import type { ODataEntity } from "../types/odata.js";

/** Только в рамках одного построения карточки. При подтверждении читаем ссылки заново. */
export interface PreviewReference {
  entitySet: string;
  ref: string;
  name?: string;
  accountNumber?: string;
  owner?: string;
  ownerType?: string;
  taxId?: string;
  deletionMark?: boolean;
}

type ReferenceMap = Map<string, PreviewReference | undefined>;
const references = new AsyncLocalStorage<ReferenceMap>();
export function withPreviewReferences<T>(work: () => Promise<T>) {
  return references.run(new Map(), work);
}

const text = (value: unknown) => String(value ?? "").trim();

export function referenceName(row: ODataEntity, set: string): string {
  if (set.startsWith("ChartOfAccounts_") && text(row.Code))
    return [text(row.Code), text(row.Description)].filter(Boolean).join(" ");
  const name = text(row.НаименованиеПолное) || text(row.Description);
  if (name) return name;
  const number = text(row.Number).replace(/^0+(?=\d)/, "");
  if (!number) return text(row.Code);
  const date = text(row.Date).slice(0, 10);
  return "№ " + number + (date && !date.startsWith("0001") ? " от " + date : "");
}

const partyIds = ["ИдентификационныйКодЛичности", "БИН", "ИИН", "ИНН"];
const bankFields = ["НомерСчета", "Owner", "Owner_Key", "Owner_Type", "Владелец_Key"];
const bank = "Catalog_БанковскиеСчета";
const parties = new Set(["Catalog_Контрагенты", "Catalog_Организации", "Catalog_ФизическиеЛица"]);

export async function readPreviewReferences(conn: Connection, wanted: Map<string, Set<string>>) {
  const result = references.getStore() ?? new Map<string, PreviewReference | undefined>();
  const meta = await conn.getMetadata?.().catch(() => undefined);
  for (const [target, refs] of wanted) {
    if (
      !/^(Catalog|Document|ChartOfAccounts|ChartOfCharacteristicTypes|ChartOfCalculationTypes)_[\p{L}\p{N}_]+$/u.test(
        target,
      )
    )
      continue;
    const keys = [...refs].filter((ref) => !result.has(target + "/" + ref));
    if (!keys.length) continue;
    for (const ref of keys) result.set(target + "/" + ref, undefined);
    const props = new Set(meta?.entities.get(target)?.properties.map((p) => p.name));
    const specific = target === bank ? bankFields : parties.has(target) ? partyIds : [];
    const select = [
      "Ref_Key",
      ...["НаименованиеПолное", "Description", "Code", "Number", "Date", "DeletionMark", ...specific].filter(
        (f) => props.has(f),
      ),
    ];
    try {
      const { rows } = await fetchByKeys(conn.client, target, keys, props.size ? { select } : {});
      for (const row of rows) {
        const ref = text(row.Ref_Key).toLowerCase();
        if (!refs.has(ref)) continue;
        const name = referenceName(row, target);
        const taxId = parties.has(target) && partyIds.map((k) => text(row[k])).find(Boolean);
        const owner = target === bank && text(row.Owner || row.Owner_Key || row.Владелец_Key).toLowerCase();
        const ownerType = target === bank && text(row.Owner_Type);
        const accountNumber = target === bank && text(row.НомерСчета);
        result.set(target + "/" + ref, {
          entitySet: target,
          ref,
          ...(name ? { name } : {}),
          ...(taxId ? { taxId } : {}),
          ...(owner ? { owner } : {}),
          ...(ownerType ? { ownerType } : {}),
          ...(accountNumber ? { accountNumber } : {}),
          ...(row.DeletionMark === true ? { deletionMark: true } : {}),
        });
      }
    } catch {
      // Если на показанной карточке были реквизиты, их отсутствие изменит отпечаток.
    }
  }
  return result;
}
