import { guidValue, isGuid, sameRef } from "./guid.js";
import type { Connection } from "../context.js";
import { CATALOGS, DOCUMENTS } from "../config/mapping.js";
import type { ODataEntity } from "../types/odata.js";
import { nameScore, normalizeName } from "./fuzzy.js";
import { ownerFilter, sameOwner } from "./owner.js";
import { fetchCatalogMatches, fetchMatches } from "./pagination.js";
import { and, cmp, exactNameTerms, odataGuid, withTextFilter } from "./query.js";

/**
 * Договоры контрагента: чтение по владельцу (Owner_Key или составной Owner) и сопоставление того, что написал
 * пользователь/агент («Без договора», «б/н», «№ 12», часть названия), с договорами в базе. «Без договора» в базе РК —
 * обычно «Договор б/н»: договор без номера. Общий путь для quick_invoice, quick_sale, сверки и документов write.*.
 */

const EMPTY = "00000000-0000-0000-0000-000000000000";
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * Вид договора, который 1С подставляет в документ при выборе контрагента — по направлению
 * документа. Денежные документы сюда не входят: там вид зависит от вида операции.
 */
export const CONTRACT_KIND_BY_DOC: ReadonlyMap<string, "СПокупателем" | "СПоставщиком"> = new Map([
  ...[...DOCUMENTS.sales, ...DOCUMENTS.customerInvoice, ...DOCUMENTS.returnFromCustomer].map(
    (set) => [set, "СПокупателем"] as const,
  ),
  ...[...DOCUMENTS.purchases, ...DOCUMENTS.supplierInvoice, ...DOCUMENTS.returnToSupplier].map(
    (set) => [set, "СПоставщиком"] as const,
  ),
]);

/** Варианты выбора договора: сначала подходящие документу (вид, срок), затем остальные договоры контрагента. */
export const contractChoices = (suitable: ODataEntity[], all: ODataEntity[] = []): ODataEntity[] => [
  ...suitable,
  ...all.filter((r) => !suitable.some((s) => sameRef(s.Ref_Key, r.Ref_Key))),
];

/** Договор для вариантов в ошибках (details.candidates): id, название, номер, дата, вид. */
export const contractCandidate = (r: ODataEntity) => ({
  id: String(guidValue(r.Ref_Key) ?? r.Ref_Key),
  name: str(r["Description"]),
  ...(str(r["НомерДоговора"]) ? { number: str(r["НомерДоговора"]) } : {}),
  ...(str(r["ДатаДоговора"]) && !str(r["ДатаДоговора"]).startsWith("0001")
    ? { date: str(r["ДатаДоговора"]).slice(0, 10) }
    : {}),
  ...(str(r["ВидДоговора"]) ? { kind: str(r["ВидДоговора"]) } : {}),
});

/** Поля договора, которые нужны для выбора и вариантов в сообщениях. */
export const CONTRACT_SELECT = [
  "Ref_Key",
  "Description",
  "НомерДоговора",
  "ДатаДоговора",
  "ВидДоговора",
  "Организация_Key",
  "ДатаНачалаДействияДоговора",
  "ДатаОкончанияДействияДоговора",
  "IsFolder",
  "DeletionMark",
];

/** Запрос «без договора / без номера / б/н» — договор без номера. */
export function isNoNumberQuery(q: string): boolean {
  const t = q
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»"'№.]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /^(договор )?(без договора|без номера|б\/н|б н|бн|n\/a|нет|-)$/.test(t) || t === "без договора";
}

/** Договор без номера: номер пуст или «б/н», либо «б/н»/«без номера» в наименовании. */
export function isNoNumberContract(r: ODataEntity): boolean {
  const num = str(r["НомерДоговора"]).toLowerCase();
  if (!num || /^(б\/н|бн|б\.н\.?|без номера|-)$/.test(num)) return true;
  return /(^|\s)(б\/н|без номера|без договора)(\s|$)/i.test(str(r["Description"]));
}

/** Дата договора может быть самостоятельным запросом или уточнять номер. */
function contractQuery(text: string) {
  const bare = text.replace(/^(договор\s*)?№\s*/i, "");
  const match = /^(?:(.*?)\s+от\s+)?(\d{4}-\d{2}-\d{2}|\d{2}\.\d{2}\.\d{4})$/i.exec(bare);
  if (!match) return { number: bare };
  const date = match[2]!.split(".").reverse().join("-");
  const parsed = new Date(date);
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date)
    return { number: bare };
  return { number: match[1] ?? "", date };
}

/**
 * Договоры из items, подходящие под запрос q: Ref_Key, дата, точное наименование или номер («№ 12» = «12»), вхождение,
 * «без договора»/«б/н» — договоры без номера, затем похожее написание (score ≥ 0.85).
 */
export function matchContracts(items: ODataEntity[], q: string, exactOnly = false): ODataEntity[] {
  const text = q.trim();
  if (!text) return [];
  if (isGuid(text)) return items.filter((r) => sameRef(r.Ref_Key, text));
  const n = (s: string) => normalizeName(s);
  const { number, date } = contractQuery(text);
  // У названия может остаться старый номер. Сначала проверяем сами реквизиты.
  const byFields = items.filter(
    (r) =>
      (!date || str(r["ДатаДоговора"]).slice(0, 10) === date) &&
      (number ? !!str(r["НомерДоговора"]) && n(str(r["НомерДоговора"])) === n(number) : !!date),
  );
  if (byFields.length) return byFields;
  const byName = items.filter((r) => n(str(r["Description"])) === n(text));
  if (byName.length || exactOnly) return byName;
  if (isNoNumberQuery(text)) return items.filter(isNoNumberContract);
  const inside = items.filter((r) => n(str(r["Description"])).includes(n(text)));
  if (inside.length) return inside;
  return items.filter((r) => nameScore(text, str(r["Description"])) >= 0.85);
}

/** Договор действует на дату (пустые даты начала/окончания — без ограничения). */
export function contractActiveOn(r: ODataEntity, date: string | undefined): boolean {
  if (!date) return true;
  const from = str(r["ДатаНачалаДействияДоговора"]).slice(0, 10);
  const to = str(r["ДатаОкончанияДействияДоговора"]).slice(0, 10);
  const set = (d: string) => d && !d.startsWith("0001");
  return (!set(from) || from <= date) && (!set(to) || to >= date);
}

/** Строка варианта договора для сообщений: «Договор б/н» (ref …, СПокупателем). */
export const contractOption = (r: ODataEntity): string =>
  `«${str(r["Description"])}» (ref ${str(r["Ref_Key"])}${str(r["ВидДоговора"]) ? `, ${str(r["ВидДоговора"])}` : ""})`;

/**
 * Договоры контрагента (не группы, не помеченные на удаление); org — только этой организации. Владелец — через
 * ownerFilter: Owner_Key или составной Owner (cast на Catalog_Контрагенты). Нет справочника — пустой список.
 */
export async function counterpartyContracts(
  conn: Connection,
  counterparty: string,
  org?: string | undefined,
  set?: string | undefined,
  query?: string | undefined,
): Promise<ODataEntity[]> {
  const available = await conn.available();
  const contracts = set ?? CATALOGS.contracts.find((c) => available.has(c));
  if (!contracts) return [];
  const props = new Set(
    ((await conn.getMetadata()).entities.get(contracts)?.properties ?? []).map((p) => p.name),
  );
  const owner = await ownerFilter(conn, contracts, counterparty, "Catalog_Контрагенты");
  const select = CONTRACT_SELECT.filter((f) => props.size === 0 || props.has(f));
  if (owner?.clientField) select.push(owner.clientField);
  const scope = and(
    owner?.filter,
    org && props.has("Организация_Key") ? cmp("Организация_Key", "eq", odataGuid(org)) : undefined,
    props.has("DeletionMark") ? cmp("DeletionMark", "eq", "false") : undefined,
  );
  const eligible = (r: ODataEntity) =>
    r["IsFolder"] !== true &&
    (!owner?.clientField || sameOwner(r[owner.clientField], counterparty)) &&
    !sameRef(r.Ref_Key, EMPTY);
  const text = query?.trim();
  if (text) {
    const { number, date } = contractQuery(text);
    const byDate =
      date && props.has("ДатаДоговора")
        ? and(
            cmp("ДатаДоговора", "ge", "datetime'" + date + "T00:00:00'"),
            cmp("ДатаДоговора", "le", "datetime'" + date + "T23:59:59'"),
          )
        : undefined;
    const exact = await withTextFilter((term) => {
      const terms = isGuid(text)
        ? [cmp("Ref_Key", "eq", odataGuid(text))]
        : exactNameTerms("Description", text, term);
      if (!isGuid(text)) {
        if (number && props.has("НомерДоговора"))
          terms.push(...exactNameTerms("НомерДоговора", number, term).map((part) => and(part, byDate)));
        else if (byDate) terms.push(byDate);
      }
      return fetchCatalogMatches(conn.client, contracts, { filter: scope, terms, select }, 50);
    });
    // Частичное совпадение номера не должно сузить дальнейший выбор по названию.
    const hits = matchContracts(exact.filter(eligible), text, true);
    if (hits.length) return hits;
  }
  // Для выбора основного, последнего или похожего договора нужны варианты всего владельца.
  return fetchMatches(conn.client, contracts, { filter: scope, select }, 50, eligible);
}

/** Договор выбран сам из нескольких подходящих — структурное поле плана: карточка показывает «можно сменить». */
export interface ContractAutoSelected {
  ref: string;
  name: string;
  reason: string;
  alternatives: Array<{ ref: string; name: string }>;
}

const KIND_TEXT: Record<string, string> = { СПокупателем: "С покупателем", СПоставщиком: "С поставщиком" };

/**
 * Договор без вопроса из подходящих (уже отобранных по организации, виду, сроку): единственный, иначе основной
 * договор контрагента (ОсновнойДоговорКонтрагента_Key), если он среди них. Несколько без основного — undefined:
 * договор выбирает бухгалтер из вариантов (решение владельца «по договорам предлагай выбор»; «последний по дате»
 * больше не подставляется). Пустой список — undefined.
 */
export function pickDefaultContract(
  candidates: ODataEntity[],
  kind: string,
  mainContract?: string | undefined,
): { row: ODataEntity; auto: ContractAutoSelected; note: string } | undefined {
  if (!candidates.length) return undefined;
  const byMain = mainContract ? candidates.find((r) => sameRef(r.Ref_Key, mainContract)) : undefined;
  if (!byMain && candidates.length > 1) return undefined;
  const row = byMain ?? candidates[0]!;
  const kindText = KIND_TEXT[kind] ?? kind;
  const reason = byMain ? "основной договор" : `единственный договор вида «${kindText}»`;
  const name = str(row["Description"]);
  const auto: ContractAutoSelected = {
    ref: str(row["Ref_Key"]),
    name,
    reason,
    alternatives: candidates
      .filter((r) => r !== row)
      .slice(0, 10)
      .map((r) => ({ ref: str(r["Ref_Key"]), name: str(r["Description"]) })),
  };
  const note =
    `Выбран ${reason} «${name}» (ref ${auto.ref})` +
    (auto.alternatives.length
      ? ` — можно сменить: ${auto.alternatives.map((a) => `«${a.name}» (ref ${a.ref})`).join("; ")}.`
      : ".");
  return { row, auto, note };
}
