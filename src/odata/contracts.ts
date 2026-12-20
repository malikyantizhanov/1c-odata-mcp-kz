import { guidValue, isGuid, sameRef } from "./guid.js";
import type { Connection } from "../context.js";
import { CATALOGS, DOCUMENTS } from "../config/mapping.js";
import type { ODataEntity } from "../types/odata.js";
import { nameScore, normalizeName } from "./fuzzy.js";
import { ownerFilter, sameOwner } from "./owner.js";
import { fetchCatalogMatches, fetchMatches } from "./pagination.js";
import { and, buildQuery, cmp, exactNameTerms, odataGuid, withTextFilter } from "./query.js";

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

/** Договор подходит документу по виду: вид не задан (у договора или у документа) или совпадает с нужным. */
export const matchesContractKind = (r: ODataEntity, kind: string | undefined): boolean =>
  !kind || !str(r["ВидДоговора"]) || str(r["ВидДоговора"]) === kind;

/** Основной договор контрагента — первым в своей группе. */
const mainFirst = (rows: ODataEntity[], main: string | undefined): ODataEntity[] => {
  const i = main ? rows.findIndex((r) => isMain(r, main)) : -1;
  return i > 0 ? [rows[i]!, ...rows.slice(0, i), ...rows.slice(i + 1)] : rows;
};
const isMain = (r: ODataEntity, main: string | undefined): boolean => !!main && sameRef(r.Ref_Key, main);

/**
 * Варианты выбора договора: сначала подходящие документу (вид, срок), затем остальные договоры контрагента; основной
 * договор контрагента — первым в своей группе.
 */
export const contractChoices = (
  suitable: ODataEntity[],
  all: ODataEntity[] = [],
  main?: string | undefined,
): ODataEntity[] => [
  ...mainFirst(suitable, main),
  ...mainFirst(
    all.filter((r) => !suitable.some((s) => sameRef(s.Ref_Key, r.Ref_Key))),
    main,
  ),
];

/** Договор для вариантов в ошибках (details.candidates): id, название, номер, дата, вид; основной — main: true. */
export const contractCandidate = (r: ODataEntity, main?: string | undefined) => ({
  id: String(guidValue(r.Ref_Key) ?? r.Ref_Key),
  name: str(r["Description"]),
  ...(str(r["НомерДоговора"]) ? { number: str(r["НомерДоговора"]) } : {}),
  ...(str(r["ДатаДоговора"]) && !str(r["ДатаДоговора"]).startsWith("0001")
    ? { date: str(r["ДатаДоговора"]).slice(0, 10) }
    : {}),
  ...(str(r["ВидДоговора"]) ? { kind: str(r["ВидДоговора"]) } : {}),
  ...(isMain(r, main) ? { main: true as const } : {}),
});

/**
 * Вариант «создать новый «Договор б/н»» нужного вида — рядом с существующими договорами, когда подходящих документу
 * нет. Выбирается ответом contract: "б/н": «б/н» сравнивается только с договорами подходящего вида, поэтому
 * совпадёт лишь с новым.
 */
export const NEW_CONTRACT_OPTION = (kind: string) => ({
  action: "create" as const,
  name: "Договор б/н",
  number: "б/н",
  kind,
  contract: "б/н",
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

/** Совпадения текста договора по ярусам — от сильного к слабому, без повторов. */
export interface ContractTiers {
  /** Ref_Key или реквизиты: номер и/или дата договора («№ 12» = «12», «№ 12 от 01.02.2026»). */
  fields: ODataEntity[];
  /** Полное наименование без учёта регистра. */
  name: ODataEntity[];
  /** Частичные: вхождение в наименование, «без договора»/«б/н» — договоры без номера; похожее написание
   *  (score ≥ 0.85) — только если других совпадений нет. */
  partial: ODataEntity[];
}

/** Все совпадения текста q среди договоров items, по ярусам (contractMatchTiers → resolveContractText). */
export function contractMatchTiers(items: ODataEntity[], q: string): ContractTiers {
  const text = q.trim();
  if (!text) return { fields: [], name: [], partial: [] };
  if (isGuid(text)) return { fields: items.filter((r) => sameRef(r.Ref_Key, text)), name: [], partial: [] };
  const n = (s: string) => normalizeName(s);
  const { number, date } = contractQuery(text);
  // У названия может остаться старый номер. Сначала проверяем сами реквизиты.
  const fields = items.filter(
    (r) =>
      (!date || str(r["ДатаДоговора"]).slice(0, 10) === date) &&
      (number ? !!str(r["НомерДоговора"]) && n(str(r["НомерДоговора"])) === n(number) : !!date),
  );
  const name = items.filter((r) => !fields.includes(r) && n(str(r["Description"])) === n(text));
  const noNumber = isNoNumberQuery(text);
  let partial = (
    noNumber
      ? items.filter(isNoNumberContract)
      : items.filter((r) => n(str(r["Description"])).includes(n(text)))
  ).filter((r) => !fields.includes(r) && !name.includes(r));
  if (!noNumber && !fields.length && !name.length && !partial.length)
    partial = items.filter((r) => nameScore(text, str(r["Description"])) >= 0.85);
  return { fields, name, partial };
}

/**
 * Договоры из items, подходящие под запрос q: первый непустой ярус contractMatchTiers — Ref_Key, дата, номер
 * («№ 12» = «12»), точное наименование, затем вхождение или «без договора»/«б/н» — договоры без номера, затем похожее
 * написание (score ≥ 0.85). exactOnly — только реквизиты и точное наименование.
 */
export function matchContracts(items: ODataEntity[], q: string, exactOnly = false): ODataEntity[] {
  const t = contractMatchTiers(items, q);
  if (t.fields.length) return t.fields;
  if (t.name.length || exactOnly) return t.name;
  return t.partial;
}

/** Решение по тексту договора — одно для quick_*, create_document, readable-write (REST) и prepare. */
export type ContractTextMatch =
  | { status: "one"; row: ODataEntity; exact: boolean; wrongKind: boolean }
  | { status: "many"; rows: ODataEntity[] }
  | { status: "none" };

/**
 * Договор по тексту среди всех договоров контрагента (любого вида; срок действия ничего не решает):
 *  • совпадение одно — оно (wrongKind — вид не подходит документу: подставить с пометкой / спросить);
 *  • несколько — подставляется, только если в самом сильном ярусе ровно один договор и он подходящего вида
 *    (остальные — лишь частичные совпадения); иначе many — выбор со всеми совпадениями, подходящие первыми;
 *  • «б/н», «Без договора», «Договор б/н» сравниваются только с договорами подходящего вида: договор «Без договора»
 *    вида «Прочее» под них не попадает, и при отсутствии подходящих «б/н» означает новый «Договор б/н».
 */
export function resolveContractText(
  items: ODataEntity[],
  text: string,
  kind: string | undefined,
): ContractTextMatch {
  const fits = (r: ODataEntity) => matchesContractKind(r, kind);
  const t = contractMatchTiers(isNoNumberQuery(text) ? items.filter(fits) : items, text);
  const all = [...t.fields, ...t.name, ...t.partial];
  if (!all.length) return { status: "none" };
  const strongest = [t.fields, t.name, t.partial].find((tier) => tier.length)!;
  const exact = strongest !== t.partial;
  if (all.length === 1) return { status: "one", row: all[0]!, exact, wrongKind: !fits(all[0]!) };
  if (strongest.length === 1 && fits(strongest[0]!))
    return { status: "one", row: strongest[0]!, exact, wrongKind: false };
  return { status: "many", rows: [...all.filter(fits), ...all.filter((r) => !fits(r))] };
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
  return (await readContracts(conn, counterparty, org, set, query)).rows;
}

/**
 * Договоры под текст договора для resolveContractText: сначала точные совпадения (один отбор по ключу). Если по ним
 * ответ уже однозначен — единственный в сильнейшем ярусе и подходящего вида, — их и хватает; иначе (вид чужой,
 * несколько, ничего) — все договоры владельца: выбор должен видеть и частичные совпадения, и договоры другого вида.
 */
export async function contractsForText(
  conn: Connection,
  counterparty: string,
  org: string | undefined,
  set: string | undefined,
  text: string,
  kind: string | undefined,
): Promise<ODataEntity[]> {
  const first = await readContracts(conn, counterparty, org, set, text);
  if (!first.exact) return first.rows;
  const r = resolveContractText(first.rows, text, kind);
  if (r.status === "one" && !r.wrongKind) return first.rows;
  return (await readContracts(conn, counterparty, org, set)).rows;
}

/** Основной договор контрагента (ОсновнойДоговорКонтрагента_Key); не задан или не прочитан — undefined. */
export async function counterpartyMainContract(
  conn: Connection,
  counterparty: string,
): Promise<string | undefined> {
  try {
    const available = await conn.available();
    const set = CATALOGS.counterparties.find((c) => available.has(c)) ?? "Catalog_Контрагенты";
    const r = await conn.client.getEntity(
      `${set}(guid'${counterparty.replace(/[{}]/g, "")}')` +
        buildQuery({ select: ["ОсновнойДоговорКонтрагента_Key"] }),
    );
    const main = r["ОсновнойДоговорКонтрагента_Key"];
    return typeof main === "string" && main && !sameRef(main, EMPTY) ? main : undefined;
  } catch {
    return undefined;
  }
}

/** exact — в rows только точные совпадения запроса (иначе — все договоры владельца). */
async function readContracts(
  conn: Connection,
  counterparty: string,
  org?: string | undefined,
  set?: string | undefined,
  query?: string | undefined,
): Promise<{ rows: ODataEntity[]; exact: boolean }> {
  const available = await conn.available();
  const contracts = set ?? CATALOGS.contracts.find((c) => available.has(c));
  if (!contracts) return { rows: [], exact: false };
  const props = new Set(
    ((await conn.getMetadata()).entities.get(contracts)?.properties ?? []).map((p) => p.name),
  );
  const owner = await ownerFilter(conn, contracts, counterparty, "Catalog_Контрагенты");
  const select = CONTRACT_SELECT.filter((f) => props.size === 0 || props.has(f));
  // Validate owner and currency on the returned rows, including servers with partial filters.
  for (const key of [
    owner?.field.field,
    owner?.field.kind === "composite" ? owner.field.field + "_Type" : undefined,
    "ВалютаВзаиморасчетов_Key",
  ])
    if (key && props.has(key) && !select.includes(key)) select.push(key);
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
    if (hits.length) return { rows: hits, exact: true };
  }
  // Для выбора основного или похожего договора нужны варианты всего владельца.
  return {
    rows: await fetchMatches(conn.client, contracts, { filter: scope, select }, 50, eligible),
    exact: false,
  };
}

/** Договор выбран сам из нескольких подходящих — структурное поле плана: карточка показывает «можно сменить». */
export interface ContractAutoSelected {
  ref: string;
  name: string;
  reason: string;
  alternatives: Array<{ ref: string; name: string }>;
}

const KIND_TEXT: Record<string, string> = { СПокупателем: "С покупателем", СПоставщиком: "С поставщиком" };

/** Вид договора для сообщений: «С покупателем», «Прочее». */
export const contractKindText = (kind: string): string => KIND_TEXT[kind] ?? kind;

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
