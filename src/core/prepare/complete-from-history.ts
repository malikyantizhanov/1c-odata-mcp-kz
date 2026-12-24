import { CATALOGS } from "../../config/mapping.js";
import type { Connection } from "../../context.js";
import { contractActiveOn } from "../../odata/contracts.js";
import { EMPTY_GUID, guidValue, sameRef } from "../../odata/guid.js";
import { fetchByKeys } from "../../odata/pagination.js";
import { ownerFieldOf } from "../../odata/owner.js";
import { cmp, odataGuid } from "../../odata/query.js";
import { resolveNames } from "../../tools/readable.js";
import { accountChartTarget } from "../../tools/preview-view.js";
import { taxAccounting } from "../../tools/tax-accounts.js";
import { taxSource } from "../../tools/tax-source.js";
import type { EntityMeta } from "../../types/odata.js";
import { moment, runHistories, type HistorySteps, type SampleRequest } from "../history-samples.js";

/**
 * Дозаполнение черновиков по проведённым документам. Бухгалтер называет контрагента, дату и сумму, а договор, счета
 * учёта, номенклатуру, статью затрат и подразделение 1С уже знает из прошлого такого же документа. Меняются только
 * пустые поля: названное человеком не затирается. Один черновик или сотня — запросы к 1С общие (runHistories).
 *
 * Повод (24.12.2026): 114 поступлений по списку ушли в карточку без договора и счёта затрат, проведение отклонялось.
 */

type Row = Record<string, unknown>;

export interface CompletionDraft {
  fields: Row;
  tables: Record<string, Row[]>;
  /** Названный образец этого же вида: его настройки учёта важнее прошлых документов контрагента. */
  named?: Row;
}

export interface ContractCard {
  id: string;
  name: string;
  kind?: string;
}

export interface SampleCard {
  id: string;
  number: string;
  date: string;
  amount?: unknown;
}

export interface ExistingCard extends SampleCard {
  posted: boolean;
}

export interface Completion {
  /** Заполненные поля шапки (имена 1С). */
  fields: Row;
  /** Заполненные колонки строк, по порядку строк черновика. */
  tables: Record<string, Row[]>;
  /** Проведённый документ, по которому заполнено. */
  sample?: SampleCard;
  /** Названный образец, настройки которого уже перенесены в fields и tables. */
  namedSample?: SampleCard;
  /** Выбранный договор. */
  contract?: ContractCard;
  /** До последних документов контрагент шёл по другому договору. */
  previousContract?: ContractCard;
  /** Договоров у контрагента нет: завести такой же, как у остальных черновиков запроса. */
  newContract?: { name: string; kind: string };
  /** Своей истории у контрагента нет: строки заполнены как в остальных черновиках запроса. */
  likeOthers?: true;
  /** Такой же документ в 1С уже есть: тот же контрагент, день, операция и сумма, не помечен на удаление. */
  existing?: ExistingCard[];
  /** Чего не хватает для проведения: реквизит 1С, у строки — «Услуги[1].СчетЗатратБУ_Key». */
  missing: string[];
  notes: string[];
}

/** Как организация учитывала такие строки: готовый вариант ответа на вопрос, какой счёт и какая аналитика. */
export interface AccountingWay {
  table: string;
  /** Названия по реквизитам: СчетЗатратБУ — «7210 Административные расходы», СубконтоЗатратБУ1 — «Услуги ГПХ». */
  names: Record<string, string>;
  /** Сколько последних документов учтено так. */
  documents: number;
  /** Последний из них: названный в черновике как sampleRef, он передаёт этот учёт целиком. */
  sample: SampleCard;
}

const CONTRACT = "ДоговорКонтрагента_Key";
const PARTY = "Контрагент_Key";
const ORG = "Организация_Key";
const OPERATION = "ВидОперации";
const ITEM = "Номенклатура_Key";
const TEXT = "Содержание";
const VAT_RATE = "СтавкаНДС_Key";
const VAT_SUM = "СуммаНДС";
const LOOK_BACK_MS = 400 * 86_400_000;
const DAY_MS = 86_400_000;
/** Сколько последних документов контрагента сверяем между собой. */
const TOP = 10;
/** Документов одного контрагента за день больше не сверяем. */
const SAME_DAY = 50;

/** Настройки учёта шапки. Номера, основания, суммы, комментарий и подписи — свои у каждого документа. */
const HEADER =
  /^(?:СчетУчета.+_Key|Склад_Key|ВалютаДокумента_Key|ВидУчетаНУ_Key|ВидВходящегоДокумента|УчитыватьКПН|СтруктурноеПодразделение_Key|ПодразделениеОрганизации_Key)$/;
/** Признаки НДС меняются с годом: по прошлогоднему документу их не ставим. */
const HEADER_VAT = /^(?:УчитыватьНДС|СуммаВключаетНДС|НДСВключенВСтоимость)$/;
const ROW =
  /^(?:Номенклатура_Key|ЕдиницаИзмерения(?:_Key)?|Счет.+_Key|Субконто.+|СтатьяЗатрат_Key|Подразделение_Key)$/;
const ROW_VAT = /^(?:НДСВид.+|СтавкаНДС_Key|СуммаНДС)$/;
/** Аналитика вида «Номенклатура» — номенклатура самой строки: в 55 базах 4 406 из 4 406 (25.12.2026). */
const OWN_ITEM = /^(?:StandardODATA\.)?Catalog_Номенклатура$/;
/** Без этого счёта строка не проводится; у вида нет такой колонки — не требуется. */
const REQUIRED: Record<string, readonly string[]> = {
  Услуги: ["СчетЗатратБУ_Key", "СчетДоходовБУ_Key"],
  Товары: ["СчетУчетаБУ_Key", "СчетДоходовБУ_Key"],
};
const SETTLEMENT = "СчетУчетаРасчетовСКонтрагентом_Key";
/**
 * Виды, у которых 1С без этих реквизитов не записывает проводки: «Не удалось записать: Журнал проводок». 24.12.2026
 * проверены четыре базы: из 561 проведённого поступления и реализации договор, счёт расчётов и счёт строки не пусты ни
 * у одного.
 */
export const POSTED_WITH_ACCOUNTS: ReadonlySet<string> = new Set([
  "Document_ПоступлениеТоваровУслуг",
  "Document_РеализацияТоваровУслуг",
]);
/** Комиссионная торговля ведёт расчёты иначе: счёт расчётов там не обязателен. */
const headerRequired = (entitySet: string, operation: unknown): string[] => [
  CONTRACT,
  ...(POSTED_WITH_ACCOUNTS.has(entitySet) && !/комисси/i.test(String(operation ?? "")) ? [SETTLEMENT] : []),
];

const GAP_NAMES: Record<string, string> = {
  [CONTRACT]: "договор",
  [SETTLEMENT]: "счёт расчётов с контрагентом",
  СчетЗатратБУ_Key: "счёт затрат",
  СчетДоходовБУ_Key: "счёт доходов",
  СчетУчетаБУ_Key: "счёт учёта",
};

/** Чего не хватает записанному документу, чтобы 1С его провела: имена реквизитов и та же фраза для бухгалтера. */
export function postingGaps(entitySet: string, doc: Row): { fields: string[]; text: string } | undefined {
  if (!POSTED_WITH_ACCOUNTS.has(entitySet)) return undefined;
  const blank = (row: Row, name: string): boolean => Object.hasOwn(row, name) && empty(row[name]);
  const header = headerRequired(entitySet, doc[OPERATION]).filter((name) => blank(doc, name));
  const fields = [...header];
  const words = header.map((name) => GAP_NAMES[name]!);
  for (const [table, columns] of Object.entries(REQUIRED))
    for (const column of columns) {
      const lines = rowsOf(doc, table).flatMap((row, n) =>
        blank(row, column) && Number(row.Сумма ?? 0) !== 0 ? [n + 1] : [],
      );
      if (!lines.length) continue;
      fields.push(...lines.map((n) => `${table}[${n}].${column}`));
      const shown = lines.slice(0, 5).join(", ") + (lines.length > 5 ? ` и ещё ${lines.length - 5}` : "");
      words.push(`${GAP_NAMES[column]} (${table}, ${lines.length > 1 ? "строки" : "строка"} ${shown})`);
    }
  return fields.length ? { fields, text: words.join(", ") } : undefined;
}

/** Служебные пояснения OData (…@navigationLinkUrl) — не реквизиты. */
const annotation = (key: string): boolean => key.includes("@");
const empty = (v: unknown): boolean =>
  v === undefined || v === null || v === "" || v === "StandardODATA.Undefined" || guidValue(v) === EMPTY_GUID;
const text = (v: unknown): string =>
  typeof v === "string" ? v.trim().replace(/\s+/g, " ").toLowerCase() : "";
const ref = (v: unknown): string | undefined => (empty(v) ? undefined : (guidValue(v) ?? undefined));
const rowsOf = (doc: Row, table: string): Row[] =>
  Array.isArray(doc[table])
    ? (doc[table] as unknown[]).filter((r): r is Row => !!r && typeof r === "object")
    : [];
const same = (a: unknown, b: unknown): boolean =>
  empty(a) ? empty(b) : ref(a) ? ref(a) === ref(b) : String(a) === String(b);
const yearOf = (v: unknown): string => String(v ?? "").slice(0, 4);

/** Счёт, к которому относится субконто: СубконтоЗатратБУ1_Type → СчетЗатратБУ_Key. */
const accountOf = (column: string): string | undefined => {
  const m = /^Субконто(.+?)\d(?:_Type)?$/.exec(column);
  return m ? `Счет${m[1]}_Key` : undefined;
};

/** Ссылки на чужие документы, счета и договоры относятся к прошлой операции, а не к способу учёта. */
const foreign = (type: unknown): boolean =>
  /^(?:StandardODATA\.)?(?:Document_|Catalog_(?:Контрагенты|Договор|БанковскиеСчета))/.test(
    String(type ?? ""),
  );

/** Контрагент и договор прошлого документа → те же реквизиты черновика: в аналитике строки они свои у каждого. */
function ownRefs(sample: Row, draft: CompletionDraft): ReadonlyMap<string, string> {
  return new Map(
    [PARTY, CONTRACT].flatMap((name) => {
      const [was, now] = [ref(sample[name]), ref(draft.fields[name])];
      return was && now ? [[was, now] as const] : [];
    }),
  );
}

/** Реквизиты, которые строка получает из образца. */
function rowValues(sample: Row, line: Row, vat: boolean, own?: ReadonlyMap<string, string>): Row {
  const out: Row = {};
  for (const key of Object.keys(sample)) {
    // Тип составного поля идёт только вместе со значением: один тип 1С не хранит.
    if (annotation(key) || key.endsWith("_Type") || empty(sample[key]) || !empty(line[key])) continue;
    if (!ROW.test(key) && !(vat && ROW_VAT.test(key)) && key !== TEXT) continue;
    const account = accountOf(key);
    // Счёт назван человеком и он другой — чужая аналитика к нему не подходит.
    if (account && !empty(line[account]) && !same(line[account], sample[account])) continue;
    const source = taxSource(sample, line, key);
    if (!source) continue;
    let value = source[key];
    const type = source[`${key}_Type`];
    if (key.startsWith("Субконто") && source === sample) {
      if (foreign(type)) value = own?.get(ref(value) ?? "");
      else if (OWN_ITEM.test(String(type ?? "")) && !empty(line[ITEM])) value = line[ITEM];
      if (empty(value)) continue;
    }
    out[key] = value;
    if (!empty(type)) out[`${key}_Type`] = type;
  }
  // Сумму налога по ненулевой ставке считает тот, кто знает цену: из образца — только «без НДС».
  if (!vat || Number(sample[VAT_SUM] ?? 0) !== 0) {
    delete out[VAT_RATE];
    delete out[VAT_SUM];
  } else if (out[VAT_RATE] !== undefined && line[VAT_SUM] === undefined) out[VAT_SUM] = 0;
  else delete out[VAT_SUM];
  return out;
}

/** Способ учёта строки: одинаков у строк, которые отличаются только текстом и суммами. */
const pattern = (row: Row): string =>
  JSON.stringify(
    Object.keys(row)
      .filter((k) => ROW.test(k) && !empty(row[k]))
      .sort()
      .map((k) => [k, ref(row[k]) ?? row[k]]),
  );

/** Свойства самой позиции: к другой номенклатуре не относятся. */
const OF_ITEM: ReadonlySet<string> = new Set([ITEM, TEXT, "ЕдиницаИзмерения_Key", "ЕдиницаИзмерения"]);
const accounting = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).filter(([k]) => !OF_ITEM.has(k)));

/** Строка образца для строки черновика: та же номенклатура, то же содержание либо единственный способ учёта. */
function sampleRow(samples: Row[], line: Row, table: string): Row | undefined {
  const item = ref(line[ITEM]);
  if (item) {
    const own = samples.find((r) => ref(r[ITEM]) === item);
    // Услуга названа другая, а затраты у поставщика всегда одни. Счёт товара зависит от самого товара: его не переносим.
    if (own || table !== "Услуги") return own;
    const ways = samples.map(accounting);
    return new Set(ways.map(pattern)).size === 1 ? ways[0] : undefined;
  }
  const named = text(line[TEXT]);
  const byText = named ? samples.find((r) => text(r[TEXT]) === named) : undefined;
  return byText ?? (new Set(samples.map(pattern)).size === 1 ? samples[0] : undefined);
}

const sampleCard = (doc: Row): SampleCard => ({
  id: guidValue(doc.Ref_Key) ?? "",
  number: String(doc.Number ?? ""),
  date: String(doc.Date ?? "").slice(0, 10),
  ...(doc.СуммаДокумента === undefined ? {} : { amount: doc.СуммаДокумента }),
});

/** Настройки учёта документа, которых нет в черновике. */
function settings(sample: Row, draft: CompletionDraft): Pick<Completion, "fields" | "tables"> {
  const vat = yearOf(sample.Date) === yearOf(draft.fields.Date);
  const fields: Row = {};
  for (const [key, value] of Object.entries(sample))
    if ((HEADER.test(key) || (vat && HEADER_VAT.test(key))) && !empty(value) && empty(draft.fields[key]))
      fields[key] = value;
  const tables: Record<string, Row[]> = {};
  const own = ownRefs(sample, draft);
  for (const [table, lines] of Object.entries(draft.tables)) {
    const samples = rowsOf(sample, table);
    tables[table] = lines.map((line) => {
      const row = sampleRow(samples, line, table);
      return row ? rowValues(row, line, vat, own) : {};
    });
  }
  return { fields, tables };
}

/** Строка черновика вместе с найденным: названное человеком важнее. */
export const mergedRow = (line: Row, found: Row | undefined): Row => ({
  ...line,
  ...Object.fromEntries(Object.entries(found ?? {}).filter(([k]) => empty(line[k]))),
});

const mergeRows = (own: Record<string, Row[]>, more: Record<string, Row[]>): Record<string, Row[]> =>
  Object.fromEntries(
    [...new Set([...Object.keys(own), ...Object.keys(more)])].map((table) => {
      const [a, b] = [own[table] ?? [], more[table] ?? []];
      return [table, (a.length ? a : b).map((_, n) => ({ ...a[n], ...b[n] }))];
    }),
  );

/** Образец той же организации и операции, не помеченный на удаление; иначе решает предпросмотр. */
const usable = (sample: Row, draft: CompletionDraft, org: string): boolean =>
  sample.DeletionMark === false &&
  sameRef(sample[ORG], org) &&
  (empty(draft.fields[OPERATION]) || sample[OPERATION] === draft.fields[OPERATION]);

interface Found {
  /** Проведённые документы того же контрагента и вида операции, новые первыми. */
  docs: Row[];
  failed?: true;
}

async function* history(
  draft: CompletionDraft,
  entitySet: string,
  em: EntityMeta,
  org: string,
): HistorySteps<Found> {
  const party = ref(draft.fields[PARTY]);
  const day = moment(String(draft.fields.Date ?? "").slice(0, 10));
  if (!party || day === undefined) return { docs: [] };
  const names = em.properties.map((p) => p.name);
  const known = new Set(names);
  const select = names.filter(
    (n) =>
      ["Ref_Key", "Number", "Date", "СуммаДокумента", PARTY, CONTRACT, OPERATION].includes(n) ||
      HEADER.test(n) ||
      HEADER_VAT.test(n) ||
      n in draft.tables,
  );
  const request: SampleRequest = {
    entitySet,
    select,
    scope: [
      cmp(ORG, "eq", odataGuid(org)),
      cmp("Posted", "eq", "true"),
      ...(known.has("DeletionMark") ? [cmp("DeletionMark", "eq", "false")] : []),
    ],
    own: [[PARTY, party]],
    dateType: em.properties.find((p) => p.name === "Date")?.type ?? "Edm.DateTime",
    since: day - LOOK_BACK_MS,
    before: day + DAY_MS,
    top: TOP,
  };
  try {
    const { value } = yield request;
    const operation = draft.fields[OPERATION];
    return { docs: value.filter((d) => empty(operation) || d[OPERATION] === operation) };
  } catch {
    return { docs: [], failed: true };
  }
}

/** Сумма черновика: названная в шапке или по строкам — без налога и с налогом сверху. */
function draftAmounts(draft: CompletionDraft): number[] {
  const own = draft.fields.СуммаДокумента;
  if (own !== undefined && own !== null && own !== "") return [Number(own)];
  const rows = Object.values(draft.tables).flat();
  const total = (name: string): number => rows.reduce((sum, row) => sum + Number(row[name] ?? 0), 0);
  const lines = total("Сумма");
  return lines ? [lines, lines + total(VAT_SUM)] : [];
}

/**
 * Такие же документы этого дня, проведённые и черновики. 24.12.2026 план на 118 поступлений предлагал создать заново
 * семь уже внесённых. Сумма не названа — сравнивать не с чем.
 */
async function* recorded(
  draft: CompletionDraft,
  entitySet: string,
  em: EntityMeta,
  org: string,
): HistorySteps<{ docs: ExistingCard[]; failed?: true }> {
  const party = ref(draft.fields[PARTY]);
  const day = moment(String(draft.fields.Date ?? "").slice(0, 10));
  const amounts = draftAmounts(draft).filter(Number.isFinite);
  const known = new Set(em.properties.map((p) => p.name));
  const needed = ["Ref_Key", "Number", "Date", "Posted", "СуммаДокумента", PARTY];
  if (!party || day === undefined || !amounts.length || !needed.every((n) => known.has(n)))
    return { docs: [] };
  const request: SampleRequest = {
    entitySet,
    select: [...needed, CONTRACT, OPERATION].filter((n) => known.has(n)),
    scope: [
      cmp(ORG, "eq", odataGuid(org)),
      ...(known.has("DeletionMark") ? [cmp("DeletionMark", "eq", "false")] : []),
    ],
    own: [[PARTY, party]],
    dateType: em.properties.find((p) => p.name === "Date")?.type ?? "Edm.DateTime",
    since: day,
    before: day + DAY_MS,
    top: SAME_DAY,
  };
  try {
    const { value } = yield request;
    const { [OPERATION]: operation, [CONTRACT]: contract } = draft.fields;
    return {
      docs: value
        .filter(
          (d) =>
            amounts.some((a) => Math.abs(a - Number(d.СуммаДокумента)) < 0.005) &&
            (empty(operation) || empty(d[OPERATION]) || d[OPERATION] === operation) &&
            (empty(contract) || empty(d[CONTRACT]) || same(contract, d[CONTRACT])),
        )
        .map((d) => ({ ...sampleCard(d), posted: d.Posted === true })),
    };
  } catch {
    return { docs: [], failed: true };
  }
}

/** Договоры из прошлых документов и все договоры контрагентов без истории. */
async function contracts(conn: Connection, refs: string[], owners: string[]): Promise<Row[]> {
  const available = await conn.available();
  const set = CATALOGS.contracts.find((s) => available.has(s));
  const meta = await conn.getMetadata();
  const props = new Set(meta.entities.get(set ?? "")?.properties.map((p) => p.name));
  if (!set || !props.has("DeletionMark")) return [];
  const owner = ownerFieldOf([...props].map((name) => ({ name })));
  const select = [
    "Ref_Key",
    "DeletionMark",
    ORG,
    "ДатаНачалаДействияДоговора",
    "ДатаОкончанияДействияДоговора",
    "IsFolder",
    "Description",
    "ВидДоговора",
    ...(owner ? [owner.field] : []),
  ].filter((k) => props.has(k));
  const [used, own] = await Promise.all([
    refs.length ? fetchByKeys(conn.client, set, refs, { select }) : undefined,
    owners.length && owner
      ? fetchByKeys(conn.client, set, owners, {
          field: owner.field,
          select,
          maxRows: 1_000,
          ...(owner.kind === "composite" ? { referenceType: "Catalog_Контрагенты" } : {}),
        })
      : undefined,
  ]);
  // Список договоров неполный — ни «единственного», ни «нет договоров» по нему не определить.
  if (own?.truncated) throw new Error("Список договоров прочитан не полностью.");
  return [...(used?.rows ?? []), ...(own?.rows ?? [])].map((r) => ({
    ...r,
    owner: owner && guidValue(r[owner.field]),
  }));
}

/** Договоры прошлых документов, новые первыми, подряд идущие одинаковые — один раз. */
const contractRuns = (docs: Row[]): string[] =>
  docs.map((d) => ref(d[CONTRACT]) ?? "").filter((id, i, all) => id !== all[i - 1]);

/**
 * Пустые реквизиты каждого черновика — по последнему проведённому документу этому же контрагенту.
 *
 * Договор берётся из последнего документа. Сменился один раз — это переход на другой договор, он назван в
 * previousContract. Договоры чередуются — выбирает человек.
 */
export async function completeFromHistory(
  conn: Connection,
  entitySet: string,
  em: EntityMeta,
  org: string,
  given: readonly CompletionDraft[],
): Promise<Completion[]> {
  // Названный образец — первым: он отвечает на вопрос «как учитывать», а договор у каждого контрагента свой.
  const named = given.map((d) => (d.named && usable(d.named, d, org) ? settings(d.named, d) : undefined));
  const drafts = given.map((d, i): CompletionDraft => {
    const from = named[i];
    return from
      ? { fields: { ...d.fields, ...from.fields }, tables: mergeRows(d.tables, from.tables) }
      : { fields: d.fields, tables: d.tables };
  });
  const props = new Set(em.properties.map((p) => p.name));
  const [found, twins] = await Promise.all([
    runHistories(
      conn,
      drafts.map((d) => history(d, entitySet, em, org)),
    ),
    runHistories(
      conn,
      given.map((d) => recorded(d, entitySet, em, org)),
    ),
  ]);
  const newcomers = new Set(
    drafts.flatMap((d, i) => {
      const party = ref(d.fields[PARTY]);
      return party && !found[i]!.failed && !found[i]!.docs.length && !ref(d.fields[CONTRACT]) ? [party] : [];
    }),
  );
  let unread = false;
  const cards = props.has(CONTRACT)
    ? await contracts(
        conn,
        found.flatMap(({ docs }) => contractRuns(docs).filter(Boolean)),
        [...newcomers],
      ).catch((): Row[] => {
        unread = true;
        return [];
      })
    : [];
  const live = (card: Row, date: string): boolean =>
    card.DeletionMark === false &&
    card.IsFolder !== true &&
    (empty(card[ORG]) || sameRef(card[ORG], org)) &&
    contractActiveOn(card as never, date);
  const shown = (card: Row | undefined): ContractCard | undefined =>
    card && {
      id: guidValue(card.Ref_Key) ?? "",
      name: String(card.Description ?? ""),
      ...(empty(card.ВидДоговора) ? {} : { kind: String(card.ВидДоговора) }),
    };
  const cardOf = (id: string | undefined): Row | undefined =>
    id ? cards.find((c) => guidValue(c.Ref_Key) === id) : undefined;

  const results = drafts.map((draft, i): Completion => {
    const { docs, failed } = found[i]!;
    const out: Completion = { fields: {}, tables: {}, missing: [], notes: [] };
    if (failed) out.notes.push("Прошлые документы контрагента прочитать не удалось.");
    const date = String(draft.fields.Date ?? "").slice(0, 10);
    const party = ref(draft.fields[PARTY]) ?? "";
    let contract = ref(draft.fields[CONTRACT]);
    const choose = (card: Row): void => {
      contract = guidValue(card.Ref_Key) ?? undefined;
      out.fields[CONTRACT] = contract;
      out.contract = shown(card)!;
    };
    if (!contract && props.has(CONTRACT) && docs.length) {
      const runs = contractRuns(docs);
      const last = cardOf(runs[0]);
      if (new Set(runs).size !== runs.length)
        out.notes.push("В прошлых документах договоры чередуются: выберите договор.");
      else if (last && live(last, date)) {
        choose(last);
        const before = shown(cardOf(runs[1]));
        if (before) out.previousContract = before;
      } else if (runs[0] && !unread)
        out.notes.push("Договор из последнего документа не действует на эту дату.");
    } else if (!contract && newcomers.has(party)) {
      const own = cards.filter((c) => c.owner === party && live(c, date));
      if (own.length === 1) choose(own[0]!);
      else if (own.length > 1) out.notes.push("У контрагента несколько договоров: выберите договор.");
    }
    const sample = contract ? docs.find((d) => ref(d[CONTRACT]) === contract) : docs[0];
    if (!sample) return out;
    out.sample = sampleCard(sample);
    const { fields, tables } = settings(sample, { ...draft, fields: { ...draft.fields, ...out.fields } });
    Object.assign(out.fields, fields);
    out.tables = tables;
    return out;
  });

  likeOthers(
    drafts,
    results,
    found.map((f) => !!f.failed),
  );
  const usual = usualContract(results);
  if (usual && !unread)
    results.forEach((out, i) => {
      const { fields } = drafts[i]!;
      const party = ref(fields[PARTY]);
      const none = !party || (newcomers.has(party) && !cards.some((c) => c.owner === party));
      if (none && empty(fields[CONTRACT]) && !out.fields[CONTRACT]) out.newContract = usual;
    });
  const rowProps = await rowColumns(conn, entitySet, drafts);
  const policy = taxAccounting(conn, [
    ...found.flatMap((f) => f.docs),
    ...given.flatMap((d, i) => (named[i] ? [d.named!] : [])),
  ]);
  for (const [i, { tables }] of drafts.entries())
    for (const [table, lines] of Object.entries(tables))
      for (const [n, line] of lines.entries()) {
        const out = results[i]!;
        const row = mergedRow(line, out.tables[table]?.[n]);
        const tax = await policy.accounts(row, rowProps.get(table) ?? new Set());
        out.notes.push(...tax.notes.map((note) => `${table}, строка ${n + 1}: ${note}.`));
        if (Object.keys(tax.fields).length)
          (out.tables[table] ??= lines.map(() => ({})))[n] = { ...out.tables[table]![n], ...tax.fields };
      }
  drafts.forEach((draft, i) => {
    const out = results[i]!;
    const { docs, failed } = twins[i]!;
    if (docs.length) out.existing = docs;
    if (failed) out.notes.push("Проверить, нет ли уже такого документа, не удалось.");
    for (const name of headerRequired(entitySet, draft.fields[OPERATION]))
      if (props.has(name) && empty(draft.fields[name]) && empty(out.fields[name])) out.missing.push(name);
    for (const [table, lines] of Object.entries(draft.tables)) {
      // Услуги без номенклатуры 1С не проводит: в 55 базах среди проведённых нет ни одной такой строки.
      const needed = [...(table === "Услуги" ? [ITEM] : []), ...(REQUIRED[table] ?? [])].filter((c) =>
        rowProps.get(table)?.has(c),
      );
      lines.forEach((line, n) => {
        for (const c of needed)
          if (empty(line[c]) && empty(out.tables[table]?.[n]?.[c]))
            out.missing.push(`${table}[${n + 1}].${c}`);
      });
    }
  });
  return results.map((out, i) => {
    const from = named[i];
    return from
      ? {
          ...out,
          fields: { ...from.fields, ...out.fields },
          tables: mergeRows(from.tables, out.tables),
          namedSample: sampleCard(given[i]!.named!),
        }
      : out;
  });
}

/**
 * Договор, который у большинства черновиков называется одинаково («Без договора»): именной договор двух контрагентов
 * одинаково не называется, поэтому общее имя — принятый в базе способ вести расчёты без договора.
 */
function usualContract(results: readonly Completion[]): Completion["newContract"] {
  const chosen = results.flatMap((r) => (r.contract?.kind ? [r.contract] : []));
  const ids = new Map<string, Set<string>>();
  for (const c of chosen) {
    const key = JSON.stringify([c.name, c.kind]);
    ids.set(key, (ids.get(key) ?? new Set()).add(c.id));
  }
  const [best] = [...ids].sort((a, b) => b[1].size - a[1].size);
  if (!best || best[1].size < 2 || best[1].size * 2 < new Set(chosen.map((c) => c.id)).size) return undefined;
  const [name, kind] = JSON.parse(best[0]) as [string, string];
  return { name, kind };
}

/**
 * Новый контрагент в общем списке: своей истории нет, но у остальных черновиков учёт одинаков. Берём его: так же
 * поступает бухгалтер. Договор у каждого свой и так не переносится.
 */
function likeOthers(drafts: readonly CompletionDraft[], results: Completion[], failed: boolean[]): void {
  const filled = results.map((r, i) => ({ r, d: drafts[i]! })).filter(({ r }) => r.sample);
  if (filled.length < 2) return;
  const agreed = (values: Row[]): Row => {
    const first = values[0]!;
    const alike = (key: string): boolean =>
      values.every((v) => Object.hasOwn(v, key) && same(v[key], first[key]));
    const out: Row = {};
    for (const key of Object.keys(first)) {
      if (key === TEXT || key === CONTRACT || !alike(key)) continue;
      // Аналитика — только вместе со своим счётом, тип — только со значением, счёт НУ — со счётом БУ.
      const slot = key.replace(/_Type$/, "");
      const account = accountOf(slot);
      const book = slot.replace(/^((?:Счет|Субконто).+)НУ(_Key|\d)$/, "$1БУ$2");
      const books = accountOf(book) ?? book;
      if (alike(slot) && (!account || alike(account)) && (books === slot || alike(books)))
        out[key] = first[key];
    }
    return out;
  };
  const header = agreed(filled.map(({ r, d }) => ({ ...d.fields, ...r.fields })));
  results.forEach((out, i) => {
    const draft = drafts[i]!;
    if (out.sample || failed[i] || draft.fields[OPERATION] !== filled[0]!.d.fields[OPERATION]) return;
    for (const [table, lines] of Object.entries(draft.tables)) {
      const rows = filled.flatMap(({ r, d }) =>
        (d.tables[table] ?? []).map((line, n) => ({ ...line, ...(r.tables[table]?.[n] ?? {}) })),
      );
      const common = rows.length ? agreed(rows) : {};
      // Способ учёта общий целиком или никак: счёт без его аналитики хуже пустого поля.
      if (!(REQUIRED[table] ?? []).some((c) => !empty(common[c]))) continue;
      out.tables[table] = lines.map((line) => rowValues(common, line, true));
      if (out.tables[table].some((row) => Object.keys(row).length)) out.likeOthers = true;
    }
    if (out.likeOthers)
      for (const [key, value] of Object.entries(header))
        if ((HEADER.test(key) || HEADER_VAT.test(key)) && !empty(value) && empty(draft.fields[key]))
          out.fields[key] = value;
  });
}

/** Последних документов организации, по которым видно, как ведут строки. */
const WAYS_DOCS = 100;
const WAYS_MAX = 5;
const WAY_COLUMN = /^(?:Счет(?:Затрат|Доходов|Учета)БУ_Key|Субконто(?:Затрат|Доходов)?БУ\d)$/;

/**
 * Способы учёта строк, которым не хватило счёта, — по последним документам организации у любых контрагентов. 24.12.2026
 * у трёх новых исполнителей истории нет, и агент 80 с собирал варианты для вопроса чтениями по одному. Документ,
 * где строки учтены по-разному, образцом не служит.
 */
export async function accountingWays(
  conn: Connection,
  entitySet: string,
  em: EntityMeta,
  org: string,
  drafts: readonly CompletionDraft[],
  results: readonly Completion[],
): Promise<AccountingWay[]> {
  const lacking = drafts.filter((_, i) => results[i]!.missing.some((m) => /\]\.Счет/.test(m)));
  const tables = [
    ...new Set(
      drafts.flatMap((_, i) => results[i]!.missing.flatMap((m) => /^(.+)\[\d+\]\.Счет/.exec(m)?.[1] ?? [])),
    ),
  ];
  const days = lacking.flatMap((d) => moment(String(d.fields.Date ?? "").slice(0, 10)) ?? []);
  if (!tables.length || !days.length) return [];
  const day = Math.max(...days);
  const known = new Set(em.properties.map((p) => p.name));
  const operations = new Set(lacking.map((d) => String(d.fields[OPERATION] ?? "")));
  const operation = operations.size === 1 ? [...operations][0]! : "";
  async function* recent(): HistorySteps<Row[]> {
    const { value } = yield {
      entitySet,
      select: ["Ref_Key", "Number", "Date", "СуммаДокумента", OPERATION, ...tables].filter((n) =>
        known.has(n),
      ),
      scope: [
        cmp(ORG, "eq", odataGuid(org)),
        cmp("Posted", "eq", "true"),
        ...(known.has("DeletionMark") ? [cmp("DeletionMark", "eq", "false")] : []),
      ],
      own: [],
      dateType: em.properties.find((p) => p.name === "Date")?.type ?? "Edm.DateTime",
      since: day - LOOK_BACK_MS,
      before: day + DAY_MS,
      top: WAYS_DOCS,
    };
    return value.filter((d) => !operation || d[OPERATION] === operation);
  }
  const [docs] = await runHistories(conn, [recent()]);
  const ways = new Map<string, { table: string; row: Row; documents: number; last: Row }>();
  for (const doc of docs!)
    for (const table of tables) {
      const rows = rowsOf(doc, table).map((row) =>
        Object.fromEntries(
          Object.entries(row).filter(
            ([k, v]) => WAY_COLUMN.test(k) && !empty(v) && !foreign(row[`${k}_Type`]),
          ),
        ),
      );
      const own = new Set(rows.map(pattern));
      if (own.size !== 1 || !(REQUIRED[table] ?? []).some((c) => !empty(rows[0]![c]))) continue;
      const key = `${table}|${[...own][0]}`;
      const way = ways.get(key) ?? { table, row: rowsOf(doc, table)[0]!, documents: 0, last: doc };
      way.documents++;
      ways.set(key, way);
    }
  const best = [...ways.values()].sort((a, b) => b.documents - a.documents).slice(0, WAYS_MAX);
  const columns = (row: Row): Array<[column: string, set: string, id: string]> =>
    Object.keys(row).flatMap((k) => {
      const id = WAY_COLUMN.test(k) ? ref(row[k]) : undefined;
      const type = String(row[`${k}_Type`] ?? "").replace(/^StandardODATA\./, "");
      const name = k.replace(/_Key$/, "");
      const set = k.endsWith("_Key") ? accountChartTarget(name) : type;
      return id && set && !foreign(type) ? [[name, set, id] as [string, string, string]] : [];
    });
  const wanted = new Map<string, Set<string>>();
  for (const { row } of best)
    for (const [, set, id] of columns(row)) wanted.set(set, (wanted.get(set) ?? new Set()).add(id));
  const names = await resolveNames(conn, wanted);
  return best.map(({ table, row, documents, last }) => ({
    table,
    names: Object.fromEntries(columns(row).map(([column, , id]) => [column, names.get(id) ?? id])),
    documents,
    sample: sampleCard(last),
  }));
}

async function rowColumns(
  conn: Connection,
  entitySet: string,
  drafts: readonly CompletionDraft[],
): Promise<Map<string, Set<string>>> {
  const meta = await conn.getMetadata();
  const names = new Set(drafts.flatMap((d) => Object.keys(d.tables)));
  return new Map(
    [...names].map((t) => [
      t,
      new Set(meta.entities.get(`${entitySet}_${t}`)?.properties.map((p) => p.name) ?? []),
    ]),
  );
}
