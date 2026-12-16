import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import type { EntityMeta } from "../types/odata.js";
import { counterpartyContracts } from "./contracts.js";
import { guidValue } from "./guid.js";

/**
 * Страховка до обращения в 1С: реквизит-ссылка (Edm.Guid) в шапке или строке табличной части не может быть
 * текстом. Название в Контрагент_Key, не найденное раньше (update_entity, REST с договором текстом), уходило в 1С
 * как есть — 1С отвечала непонятной ошибкой, а в карточке предпросмотра значение пропадало. Здесь — 422 с полем и
 * подсказкой; у договора — с договорами контрагента в details.candidates.
 */

interface BadValue {
  field: string;
  param: string;
  value: unknown;
}

const ROW_TYPE = /^Collection\(StandardODATA\.(.+)_RowType\)$/;

/** Значение ссылки допустимо: guid (в любой записи), пусто, null. */
const refOk = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === "string" && (!v.trim() || guidValue(v) !== undefined));

function badValues(entities: Map<string, EntityMeta>, entitySet: string, payload: Record<string, unknown>) {
  const em = entities.get(entitySet);
  const refs = (e: EntityMeta | undefined) =>
    new Set((e?.properties ?? []).filter((p) => p.type === "Edm.Guid").map((p) => p.name));
  const header = refs(em);
  const bad: BadValue[] = [];
  for (const [k, v] of Object.entries(payload)) {
    if (Array.isArray(v)) {
      const type = em?.properties.find((p) => p.name === k)?.type ?? "";
      const rowSet = ROW_TYPE.exec(type)?.[1] ?? `${entitySet}_${k}`;
      const rm = entities.get(rowSet);
      const cols = refs(rm);
      v.forEach((row: unknown, i) => {
        if (!row || typeof row !== "object") return;
        for (const [c, x] of Object.entries(row as Record<string, unknown>))
          // Нет метаданных строки — по имени реквизита-ссылки (…_Key).
          if ((rm ? cols.has(c) : c.endsWith("_Key") && c !== "Ref_Key") && !refOk(x))
            bad.push({ field: c, param: `${k}[${i}].${c}`, value: x });
      });
      continue;
    }
    if (header.has(k) && !refOk(v)) bad.push({ field: k, param: k, value: v });
  }
  return bad;
}

const shown = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/**
 * Проверяет payload записи (шапка и табличные части) по $metadata. context — прежнее состояние объекта (правка):
 * из него берутся контрагент и организация для вариантов договора. Метаданных нет — проверки нет (как раньше).
 */
export async function assertReferenceValues(
  conn: Connection,
  entitySet: string,
  payload: Record<string, unknown>,
  context: Record<string, unknown> = {},
): Promise<void> {
  if (typeof conn.getMetadata !== "function") return;
  const meta = await conn.getMetadata().catch(() => undefined);
  if (!meta) return;
  const bad = badValues(meta.entities, entitySet, payload);
  if (!bad.length) return;
  const contract = bad.find((b) => b.field === "ДоговорКонтрагента_Key" && b.param === b.field);
  if (contract) {
    const cp = guidValue(payload["Контрагент_Key"]) ?? guidValue(context["Контрагент_Key"]);
    const org = guidValue(payload["Организация_Key"]) ?? guidValue(context["Организация_Key"]);
    const items = cp ? await counterpartyContracts(conn, cp, org).catch(() => []) : [];
    const options = items.slice(0, 10).map((r) => ({
      id: String(guidValue(r.Ref_Key) ?? r.Ref_Key),
      name: String(r["Description"] ?? ""),
      ...(typeof r["НомерДоговора"] === "string" && r["НомерДоговора"] ? { number: r["НомерДоговора"] } : {}),
      ...(typeof r["ДатаДоговора"] === "string" && !r["ДатаДоговора"].startsWith("0001")
        ? { date: r["ДатаДоговора"].slice(0, 10) }
        : {}),
      ...(typeof r["ВидДоговора"] === "string" && r["ВидДоговора"] ? { kind: r["ВидДоговора"] } : {}),
    }));
    throw new ProblemError({
      code: "ref_not_found",
      what:
        `ДоговорКонтрагента_Key: «${shown(contract.value)}» — не id договора; текст в реквизит-ссылку 1С не передаётся.` +
        (options.length
          ? ` Договоры контрагента: ${options.map((o) => `«${o.name}» (${o.id})`).join("; ")}.`
          : cp
            ? " У контрагента нет договоров с этой организацией."
            : ""),
      hint: options.length
        ? "Передайте id нужного договора из candidates (уточните у пользователя)."
        : "Создайте договор (вид уточните у пользователя) и передайте его id.",
      param: contract.param,
      allowedValues: options.map((o) => o.name),
      details: { candidates: options },
      status: 422,
    });
  }
  throw new ProblemError({
    code: "invalid_value",
    what:
      `Реквизит-ссылка принимает только id (GUID): ` +
      bad
        .slice(0, 5)
        .map((b) => `${b.param} = «${shown(b.value)}»`)
        .join("; ") +
      ".",
    hint: "Передайте id (Ref_Key) или название в понятном поле (counterparty, nomenclature, warehouse…) — оно найдётся в справочнике.",
    useTool: "read.schema.describe_entity",
    param: bad[0]!.param,
    status: 422,
  });
}
