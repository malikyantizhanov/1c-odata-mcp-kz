import type { Connection } from "../context.js";
import { CATALOGS } from "../config/mapping.js";
import { ProblemError } from "../errors.js";
import type { EntityMeta } from "../types/odata.js";
import {
  CONTRACT_KIND_BY_DOC,
  contractCandidate,
  contractChoices,
  counterpartyContracts,
  matchesContractKind,
} from "./contracts.js";
import { assertDocumentDimensions } from "./document-dimensions.js";
import { ODataError } from "./errors.js";
import { EMPTY_GUID, guidValue } from "./guid.js";
import { buildQuery } from "./query.js";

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
  if (!bad.length) return assertDocumentDimensions(conn, meta.entities, entitySet, payload, context);
  const contract = bad.find((b) => b.field === "ДоговорКонтрагента_Key" && b.param === b.field);
  if (contract) {
    const cp = guidValue(payload["Контрагент_Key"]) ?? guidValue(context["Контрагент_Key"]);
    const org = guidValue(payload["Организация_Key"]) ?? guidValue(context["Организация_Key"]);
    const items = cp ? await counterpartyContracts(conn, cp, org).catch(() => []) : [];
    const options = items.slice(0, 10).map((r) => contractCandidate(r));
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

/**
 * Id договора в шапке (ДоговорКонтрагента_Key), которого нет в этой базе (часто — из другой базы): 1С записала бы
 * битую ссылку. Другой договор сами не подставляем — 422 ref_not_found с договорами контрагента в
 * details.candidates (подходящие виду документа — первыми), выбирает пользователь. Пустая ссылка, нет справочника
 * договоров, тот же договор, что в context (прежнее состояние), или ошибка чтения (кроме «не найдено») — проверки нет.
 */
export async function assertContractExists(
  conn: Connection,
  entitySet: string,
  payload: Record<string, unknown>,
  context: Record<string, unknown> = {},
): Promise<void> {
  const ref = guidValue(payload["ДоговорКонтрагента_Key"]);
  // Договор не меняется (PUT целиком, правка с прежним значением) — не проверяем.
  if (!ref || ref === EMPTY_GUID || ref === guidValue(context["ДоговорКонтрагента_Key"])) return;
  if (typeof conn.available !== "function") return;
  const available = await conn.available().catch(() => undefined);
  const set = available ? CATALOGS.contracts.find((c) => available.has(c)) : undefined;
  if (!set) return;
  const exists = await conn.client
    .getEntity(`${set}(guid'${ref}')${buildQuery({ select: ["Ref_Key"] })}`)
    .then(() => true)
    .catch((e: unknown) => !(e instanceof ODataError && e.kind === "not_found"));
  if (exists) return;
  const cp = guidValue(payload["Контрагент_Key"]) ?? guidValue(context["Контрагент_Key"]);
  const org = guidValue(payload["Организация_Key"]) ?? guidValue(context["Организация_Key"]);
  const items = cp ? await counterpartyContracts(conn, cp, org, set).catch(() => []) : [];
  const kind = CONTRACT_KIND_BY_DOC.get(entitySet);
  const options = contractChoices(
    items.filter((r) => matchesContractKind(r, kind)),
    items,
  )
    .slice(0, 10)
    .map((r) => contractCandidate(r));
  throw new ProblemError({
    code: "ref_not_found",
    what:
      `ДоговорКонтрагента_Key: договор с id ${ref} в этой базе не найден (id мог прийти из другой базы).` +
      (options.length
        ? ` Договоры контрагента: ${options.map((o) => `«${o.name}» (${o.id})`).join("; ")}.`
        : cp
          ? " У контрагента нет договоров с этой организацией."
          : ""),
    hint: options.length
      ? "Спросите пользователя, какой договор, и передайте его id из candidates."
      : "Создайте договор (вид уточните у пользователя) и передайте его id.",
    param: "ДоговорКонтрагента_Key",
    allowedValues: options.map((o) => o.name),
    details: { candidates: options },
    status: 422,
  });
}
