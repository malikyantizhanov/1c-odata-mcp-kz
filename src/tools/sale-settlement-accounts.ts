import type { Connection } from "../context.js";
import { SETTLEMENT_REGISTER, SETTLEMENT_RULE_LIMIT } from "../core/prepare/settlement-accounts.js";
import { activeDocuments } from "../odata/active-documents.js";
import { EMPTY_GUID, guidValue, isEmptyReferenceValue, sameRef } from "../odata/guid.js";
import { localSecond } from "../odata/kz-time.js";
import { fetchAll, fetchByKeys } from "../odata/pagination.js";
import { and, cmp, odataGuid, odataString, or } from "../odata/query.js";
import type { EntityMeta, MetadataMap, ODataEntity } from "../types/odata.js";
import { hasKzProfile } from "./write-kz.js";

export const SALE_SETTLEMENT = "СчетУчетаРасчетовСКонтрагентом_Key";
export const SALE_ADVANCE = "СчетУчетаРасчетовПоАвансам_Key";
const BUYER_SETTLEMENT = "СчетУчетаРасчетовСПокупателем_Key";
const BUYER_ADVANCE = "СчетУчетаАвансовПолученных_Key";
const CHART = "ChartOfAccounts_Типовой";
const BASIS = "Document_СчетНаОплатуПокупателю";
export const SALE = "Document_РеализацияТоваровУслуг";
const KIND = "ВидРасчетовПоДоговору";
const REGULATED = "РасчетыВВалютеРегламентированногоУчета";
const DIMENSIONS = ["Организация_Key", "Контрагент_Key", "Договор_Key"] as const;
const POSTING_CHECKS = [
  "DeletionMark",
  "IsFolder",
  "ЭтоГруппа",
  "Забалансовый",
  "ЗапретитьИспользоватьВПроводках",
];

type Pair = { settlement: string; advance?: string };
type Result =
  | { status: "skip" }
  | { status: "blocked"; reason: string }
  | { status: "ok"; fields: Record<string, string>; source: string };

const published = (meta: EntityMeta | undefined) => new Set(meta?.properties.map((p) => p.name));
const linkedService = (row: ODataEntity) =>
  row.ВидОперации === "Услуги" &&
  row.ДокументОснование_Type === "StandardODATA." + BASIS &&
  !!ref(row.ДокументОснование);

function ref(value: unknown): string | undefined {
  const id = guidValue(value);
  return id === EMPTY_GUID ? undefined : id;
}

export const SALE_SETTLEMENT_REQUIRED =
  "В реализации услуг по счёту покупателю не заполнен счёт учёта расчётов с контрагентом.";

export function salePostingFields(meta: MetadataMap, set: string): string[] {
  const fields = ["ВидОперации", "ДокументОснование", "ДокументОснование_Type", SALE_SETTLEMENT];
  const props = published(meta.entities.get(set));
  return set === SALE && props.has("Posted") && fields.every((name) => props.has(name)) && hasKzProfile(meta)
    ? fields
    : [];
}

/** Refuse an existing draft with the demonstrated posting defect. Never modify it. */
export function missingSaleSettlement(doc: ODataEntity): boolean {
  return doc.Posted === false && linkedService(doc) && isEmptyReferenceValue(doc[SALE_SETTLEMENT]);
}

function unanimous(rows: ODataEntity[], settle: string, advance: string | undefined): Pair | undefined {
  const pairs = new Map<string, Pair>();
  for (const row of rows) {
    const settlement = ref(row[settle]);
    const advanceRef = advance ? ref(row[advance]) : undefined;
    if (!settlement || (advance && !advanceRef && !isEmptyReferenceValue(row[advance]))) return;
    pairs.set(`${settlement}|${advanceRef ?? ""}`, {
      settlement,
      ...(advanceRef ? { advance: advanceRef } : {}),
    });
  }
  return pairs.size === 1 ? pairs.values().next().value : undefined;
}

export async function saleSettlementAccounts(
  conn: Connection,
  saleMeta: EntityMeta,
  header: ODataEntity,
  tenge: boolean,
): Promise<Result> {
  const saleProps = published(saleMeta);
  if (saleMeta.entitySet !== SALE || !linkedService(header) || !saleProps.has(SALE_SETTLEMENT))
    return { status: "skip" };
  const advancePublished = saleProps.has(SALE_ADVANCE);
  const org = ref(header.Организация_Key);
  const buyer = ref(header.Контрагент_Key);
  const contract = ref(header.ДоговорКонтрагента_Key) ?? EMPTY_GUID;
  const basis = ref(header.ДокументОснование)!;
  const date = localSecond(header.Date);
  const currency = ref(header.ВалютаДокумента_Key);
  const block = (reason: string): Result => ({ status: "blocked", reason });
  if (!org || !buyer || !date || !currency)
    return block("Не подтверждены организация, покупатель, валюта или дата реализации.");
  try {
    const [meta, available] = await Promise.all([conn.getMetadata(), conn.available()]);
    let pair: Pair | undefined;
    let source: string | undefined;
    if (available.has(SETTLEMENT_REGISTER)) {
      const props = published(meta.entities.get(SETTLEMENT_REGISTER));
      const accountFields = [BUYER_SETTLEMENT, ...(advancePublished ? [BUYER_ADVANCE] : [])];
      if (![...DIMENSIONS, ...accountFields].every((name) => props.has(name)))
        return block("В опубликованном регистре расчётов отсутствуют нужные реквизиты.");
      const hasKind = props.has(KIND);
      const periodic = props.has("Period");
      const activity = ["Active", "Активность", "DeletionMark"].filter((name) => props.has(name));
      const select = [
        ...DIMENSIONS,
        ...accountFields,
        ...activity,
        ...(hasKind ? [KIND] : []),
        ...(periodic ? ["Period"] : []),
      ];
      const dimensions = [org, buyer, contract];
      const page = await fetchAll(
        conn.client,
        SETTLEMENT_REGISTER,
        {
          select,
          filter: and(
            ...DIMENSIONS.map((name, index) => {
              const own = dimensions[index]!;
              const generic = cmp(name, "eq", odataGuid(EMPTY_GUID));
              return own === EMPTY_GUID ? generic : or(cmp(name, "eq", odataGuid(own)), generic);
            }),
            periodic ? cmp("Period", "le", `datetime'${date}'`) : undefined,
          ),
        },
        conn.behavior.pageSize,
        SETTLEMENT_RULE_LIMIT + 1,
      );
      if (page.truncated || page.rows.length > SETTLEMENT_RULE_LIMIT)
        return block("Отбор настроек регистра расчётов неполный.");
      const rules = page.rows.filter((r) => activity.every((name) => r[name] === (name !== "DeletionMark")));
      if (
        page.rows.some((r) => activity.some((name) => typeof r[name] !== "boolean")) ||
        rules.some(
          (r) =>
            DIMENSIONS.some((name) => !guidValue(r[name])) ||
            (hasKind && typeof r[KIND] !== "string") ||
            (periodic && !localSecond(r.Period)),
        )
      )
        return block("Не удалось подтвердить область действия или дату записей регистра расчётов.");
      const latest = new Map<string, { period: string; score: number; rows: ODataEntity[] }>();
      for (const rule of rules) {
        const keys = DIMENSIONS.map((name) => guidValue(rule[name]));
        if (keys.some((key, index) => key !== EMPTY_GUID && key !== dimensions[index])) continue;
        const kind = hasKind ? String(rule[KIND]).trim() : "";
        if (tenge && kind && kind !== REGULATED) continue;
        const period = periodic ? localSecond(rule.Period)! : "";
        if (period > date) continue;
        const key = [...keys, kind].join("|");
        const score =
          (ref(rule.Договор_Key) ? 8 : 0) +
          (ref(rule.Контрагент_Key) ? 4 : 0) +
          (ref(rule.Организация_Key) ? 2 : 0) +
          (tenge && kind ? 1 : 0);
        const previous = latest.get(key);
        if (!previous || period > previous.period) latest.set(key, { period, score, rows: [rule] });
        else if (period === previous.period) previous.rows.push(rule);
      }
      if (latest.size) {
        const groups = [...latest.values()];
        const best = Math.max(...groups.map((group) => group.score));
        const winners = groups.filter((group) => group.score === best).flatMap((group) => group.rows);
        // Без подтверждённого вида расчётов нельзя полагаться только на настройки для отдельных видов.
        if (hasKind && !tenge && !winners.some((rule) => !String(rule[KIND]).trim()))
          return block(
            "В регистре есть настройки для отдельных видов расчётов, вид расчётов не подтверждён.",
          );
        pair = unanimous(winners, BUYER_SETTLEMENT, advancePublished ? BUYER_ADVANCE : undefined);
        if (!pair) return block("Настройки регистра расчётов пусты или расходятся.");
        source = "регистра «Счета учёта расчётов с контрагентами» на дату реализации";
      }
    }

    // История пригодна только для того же счёта и тех же реквизитов расчётов.
    // Ошибки чтения, пустые и спорные настройки регистра не компенсируются историей.
    if (!pair) {
      const select = [
        "Ref_Key",
        "Posted",
        "DeletionMark",
        "Date",
        "ВидОперации",
        "Организация_Key",
        "Контрагент_Key",
        "ДоговорКонтрагента_Key",
        "ВалютаДокумента_Key",
        "ДокументОснование",
        "ДокументОснование_Type",
        SALE_SETTLEMENT,
        ...(advancePublished ? [SALE_ADVANCE] : []),
      ];
      if (!select.every((name) => saleProps.has(name)))
        return block(
          "Для расчётов не найдена настройка, а публикация не позволяет подтвердить историю по этому счёту.",
        );
      const page = await fetchAll(
        conn.client,
        SALE,
        {
          select,
          filter: and(
            cmp("Posted", "eq", "true"),
            cmp("DeletionMark", "eq", "false"),
            cmp("Date", "le", `datetime'${date}'`),
            cmp("ДокументОснование", "eq", `cast(${odataGuid(basis)}, ${odataString(BASIS)})`),
          ),
        },
        conn.behavior.pageSize,
        SETTLEMENT_RULE_LIMIT + 1,
      );
      if (page.truncated || page.rows.length > SETTLEMENT_RULE_LIMIT)
        return block("Отбор проведённых реализаций по этому счёту неполный.");
      const history = activeDocuments(page.rows).filter((r) => {
        const historicDate = localSecond(r.Date);
        const historicContract =
          guidValue(r.ДоговорКонтрагента_Key) ??
          (isEmptyReferenceValue(r.ДоговорКонтрагента_Key) ? EMPTY_GUID : undefined);
        return (
          historicDate &&
          historicDate <= date &&
          r.Posted === true &&
          linkedService(r) &&
          sameRef(r.ДокументОснование, basis) &&
          sameRef(r.Организация_Key, org) &&
          sameRef(r.Контрагент_Key, buyer) &&
          historicContract === contract &&
          sameRef(r.ВалютаДокумента_Key, currency)
        );
      });
      pair = unanimous(history, SALE_SETTLEMENT, advancePublished ? SALE_ADVANCE : undefined);
      if (!pair) return block("Для расчётов не найдена настройка или единогласная история по этому счёту.");
      source = "проведённых реализаций услуг на основании того же счёта";
    }

    const chartProps = published(meta.entities.get(CHART));
    if (!available.has(CHART) || !chartProps.has("DeletionMark"))
      return block("Публикация плана счетов «Типовой» не позволяет подтвердить активность счетов.");
    const flags = POSTING_CHECKS.filter((name) => chartProps.has(name));
    const ids = new Set([pair.settlement, ...(pair.advance ? [pair.advance] : [])]);
    const cards = await fetchByKeys(conn.client, CHART, ids, { select: ["Ref_Key", ...flags] });
    if (
      cards.truncated ||
      cards.rows.length !== ids.size ||
      new Set(cards.rows.map((card) => ref(card.Ref_Key))).size !== ids.size ||
      cards.rows.some(
        (card) => !ids.has(ref(card.Ref_Key) ?? "") || flags.some((name) => card[name] !== false),
      )
    )
      return block("Счета расчётов или авансов не подтверждены в плане счетов «Типовой».");

    return {
      status: "ok",
      fields: {
        [SALE_SETTLEMENT]: pair.settlement,
        ...(pair.advance ? { [SALE_ADVANCE]: pair.advance } : {}),
      },
      source: source!,
    };
  } catch {
    return block("Не удалось прочитать настройки расчётов или проверить счета в 1С.");
  }
}
