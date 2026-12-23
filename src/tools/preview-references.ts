import { guidOf, sameRef } from "../odata/guid.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { InputError } from "../errors.js";
import { withPreviewReads } from "../odata/preview-reads.js";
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
interface PreviewReads {
  resolved: ReferenceMap;
  observed: Map<string, { fields: ODataEntity; full: boolean }>;
}
const references = new AsyncLocalStorage<PreviewReads>();

export async function withPreviewReferences<T>(conn: Connection, work: () => Promise<T>) {
  const state: PreviewReads = { resolved: new Map(), observed: new Map() };
  let changed = false;
  const observe = (set: string, row: ODataEntity, full: boolean) => {
    if (!supported.test(set)) return;
    const key = set + "/" + guidOf(text(row.Ref_Key));
    const record = state.observed.get(key) ?? { fields: {}, full: false };
    for (const field of projection(set)) {
      if (!(field in row)) continue;
      if (field in record.fields) {
        const previous = text(record.fields[field]);
        const current = text(row[field]);
        if (field.endsWith("_Key") || field === "Owner" ? !sameRef(previous, current) : previous !== current)
          changed = true;
      }
      record.fields[field] = row[field];
    }
    record.full ||= full;
    state.observed.set(key, record);
  };
  const result = await references.run(state, () => withPreviewReads(conn.client, observe, work));
  // Ошибка из необязательной загрузки подписей могла бы потеряться в catch.
  if (changed) throw new InputError("Реквизиты изменились во время проверки. Нужен новый предпросмотр.");
  return result;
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

const partyIds = [
  "ИдентификационныйКодЛичности",
  "ИдентификационныйНомер",
  "БИН",
  "ИИН",
  "НомерНалоговойРегистрацииВСтранеРезидентства",
];
const bankFields = ["НомерСчета", "Owner", "Owner_Key", "Owner_Type", "Владелец_Key"];
const bank = "Catalog_БанковскиеСчета";
const parties = new Set(["Catalog_Контрагенты", "Catalog_Организации", "Catalog_ФизическиеЛица"]);

const supported =
  /^(Catalog|Document|ChartOfAccounts|ChartOfCharacteristicTypes|ChartOfCalculationTypes)_[\p{L}\p{N}_]+$/u;
const common = [
  "Ref_Key",
  "НаименованиеПолное",
  "Description",
  "Code",
  "Number",
  "Date",
  "DeletionMark",
  "DataVersion",
];
function projection(target: string) {
  return target === bank ? common.concat(bankFields) : parties.has(target) ? common.concat(partyIds) : common;
}

/** Реквизиты названия, которые есть у этого объекта в базе. */
export const labelFields = (target: string, props: ReadonlySet<string>): string[] =>
  supported.test(target) ? projection(target).filter((f) => f === "Ref_Key" || props.has(f)) : [];

export async function readPreviewReferences(conn: Connection, wanted: Map<string, Set<string>>) {
  const scope = references.getStore();
  const result = scope?.resolved ?? new Map<string, PreviewReference | undefined>();
  const meta = await conn.getMetadata?.().catch(() => undefined);
  // Объекты читаются одновременно: ответы независимы, а по очереди это секунды на каждую карточку.
  const load = async ([target, refs]: [string, Set<string>]) => {
    if (!supported.test(target)) return;
    const keys = [...refs].filter((ref) => !result.has(target + "/" + ref));
    if (!keys.length) return;
    for (const ref of keys) result.set(target + "/" + ref, undefined);
    const props = new Set(meta?.entities.get(target)?.properties.map((p) => p.name));
    const select = labelFields(target, props);
    const rows: ODataEntity[] = [];
    const remaining = keys.filter((ref) => {
      const seen = scope?.observed.get(target + "/" + ref);
      if (!seen || (!seen.full && (select.length === 1 || !select.every((f) => f in seen.fields))))
        return true;
      rows.push(seen.fields);
      return false;
    });
    if (remaining.length) {
      try {
        rows.push(...(await fetchByKeys(conn.client, target, remaining, props.size ? { select } : {})).rows);
      } catch {
        // Если на показанной карточке были реквизиты, их отсутствие изменит отпечаток.
      }
    }
    for (const row of rows) {
      const ref = guidOf(text(row.Ref_Key));
      if (!refs.has(ref)) continue;
      const name = referenceName(row, target);
      const taxId = parties.has(target) && partyIds.map((k) => text(row[k])).find(Boolean);
      const owner = target === bank && guidOf(text(row.Owner || row.Owner_Key || row.Владелец_Key));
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
  };
  await Promise.all([...wanted].map(load));
  return result;
}
