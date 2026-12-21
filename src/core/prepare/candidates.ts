import type { Connection } from "../../context.js";
import { InputError } from "../../errors.js";
import { CATALOGS } from "../../config/mapping.js";
import { catalogFields } from "../../odata/catalog-fields.js";
import {
  contractActiveOn,
  contractChoices,
  contractKindText,
  counterpartyContracts,
  isNoNumberQuery,
  matchesContractKind,
  pickDefaultContract,
  resolveContractText,
} from "../../odata/contracts.js";
import { nameScore, normalizeName } from "../../odata/fuzzy.js";
import { EMPTY_GUID, guidValue, sameRef } from "../../odata/guid.js";
import { listOrganizations, orgKey } from "../../odata/orgs.js";
import { requireEntity } from "../../odata/publication.js";
import { buildQuery, cmp, odataGuid } from "../../odata/query.js";
import type { ODataEntity } from "../../types/odata.js";
import {
  catalogCandidates,
  catalogExactBatch,
  type CatalogCandidates,
  type CatalogHit,
} from "../../tools/catalog-lookup.js";
import { activeDocuments } from "../../odata/active-documents.js";
import { ownerFieldOf, sameOwner } from "../../odata/owner.js";
import {
  contractCurrencyRef,
  currencyByRef,
  orgBankAccountsWithCurrency,
  pickBankForCurrency,
  resolveCurrency,
  type CurrencyInfo,
} from "../../tools/currency-kz.js";
import { tengeRef, vatRateRefs } from "../../tools/write-kz.js";
import { plural } from "../../print/amount-words.js";

export { catalogCandidates } from "../../tools/catalog-lookup.js";

/**
 * Подбор вариантов из базы для read.document.prepare_document: ничего не пишет и не бросает «не найдено /
 * неоднозначно» — на каждое поле статус, выбранное значение (если оно одно) и до limit вариантов с оценкой.
 * Приёмы — как в quick_invoice (БИН → точное название → вхождение → оценка → единственный сильный).
 */

export type PrepareStatus =
  "found" | "probable" | "choose" | "not_found" | "blocked" | "default" | "will_create" | "missing";

/** Вариант для бухгалтера: ссылка, название и то, чем варианты различаются (БИН, код, номер и дата договора). */
export interface Hit {
  guid: string;
  name: string;
  bin?: string;
  code?: string;
  number?: string;
  date?: string;
  /** Номенклатура — service | goods; договор — вид договора (СПокупателем, Прочее…). */
  kind?: string;
  /** Основной договор контрагента. */
  main?: true;
  score: number;
}

export interface FieldPick {
  candidatesComplete?: boolean;
  candidateCount?: number;
  status: PrepareStatus;
  guid?: string | undefined;
  name?: string | undefined;
  note?: string | undefined;
  candidates: Hit[];
}

/**
 * Признаки непригодности варианта: удалён, папка/группа, проводки запрещены. Проверяются только
 * опубликованные поля (в $select попадают только они — реквизит не придумываем), а исключает
 * только явное true: строк без флагов (редкий, но корректный ввод) это не касается.
 */
export const STATE_GUARDS = [
  "DeletionMark",
  "IsFolder",
  "ЭтоГруппа",
  "ЗапретитьИспользоватьВПроводках",
] as const;

export function liveRowOk(r: ODataEntity): boolean {
  const row = r as Record<string, unknown>;
  return !STATE_GUARDS.some((f) => row[f] === true);
}

const publishedOf = async (conn: Connection, set: string): Promise<Set<string>> =>
  new Set((await conn.getMetadata()).entities.get(set)?.properties.map((p) => p.name) ?? []);

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const round = (n: number) => Math.round(n * 100) / 100;
const refOf = (v: unknown): string | undefined => {
  const g = guidValue(v);
  return g && g !== EMPTY_GUID ? g : undefined;
};

/**
 * Сокращения в названиях услуг и товаров: только дополнительная проба поиска (вопрос 5) — найденное по расшифровке
 * само не подставляется. «разработка по» без словаря не находит «Разработка программного обеспечения»: короткое
 * «по» не попадает в пробы и оценку.
 */
export const ABBREVIATIONS: Readonly<Record<string, readonly string[]>> = {
  по: ["программного обеспечения", "программное обеспечение"],
  тмц: ["товарно-материальных ценностей", "товарно-материальные ценности"],
  гсм: ["горюче-смазочных материалов", "горюче-смазочные материалы"],
  ит: ["информационных технологий", "информационные технологии"],
  it: ["информационных технологий", "информационные технологии"],
  ос: ["основных средств", "основные средства"],
  нма: ["нематериальных активов", "нематериальные активы"],
  ккм: ["контрольно-кассовой машины", "контрольно-кассовая машина"],
  эцп: ["электронной цифровой подписи", "электронная цифровая подпись"],
  сиз: ["средств индивидуальной защиты", "средства индивидуальной защиты"],
  ку: ["коммунальных услуг", "коммунальные услуги"],
  то: ["технического обслуживания", "техническое обслуживание"],
  смр: ["строительно-монтажных работ", "строительно-монтажные работы"],
  пнр: ["пусконаладочных работ", "пусконаладочные работы"],
  ппо: ["прикладного программного обеспечения", "прикладное программное обеспечение"],
};

/** Варианты запроса с расшифрованными сокращениями («разработка по» → «разработка программного обеспечения»). */
export function abbreviationAliases(text: string): string[] {
  const words = text.trim().split(/\s+/);
  const found = words.map(
    (w) =>
      ABBREVIATIONS[
        w
          .toLowerCase()
          .replace(/ё/g, "е")
          .replace(/[.,;:]+$/, "")
      ],
  );
  if (!found.some(Boolean)) return [];
  const variants = Math.max(...found.map((f) => f?.length ?? 0));
  const out: string[] = [];
  for (let v = 0; v < variants; v++)
    out.push(words.map((w, i) => found[i]?.[v] ?? found[i]?.[0] ?? w).join(" "));
  return [...new Set(out)];
}

/** Двенадцать цифр внутри строки — БИН/ИИН («ТОО Пупки, БИН 180840012345»). */
export function embeddedTaxId(text: string): string | undefined {
  if (guidValue(text)) return undefined; // хвост guid — тоже 12 цифр
  const m = /(?:^|[^\d-])(\d{12})(?:[^\d-]|$)/.exec(text);
  return m && text.replace(/\s+/g, "") !== m[1] ? m[1] : undefined;
}

const VARIANTS: [string, string, string] = ["вариант", "варианта", "вариантов"];

/** Общая часть пояснения: как найдено. */
function foundNote(r: CatalogCandidates, q: string, what: string): string | undefined {
  if (r.status === "found")
    return r.how === "guid"
      ? undefined
      : r.how === "taxId"
        ? `по БИН/ИИН ${q}`
        : r.how === "code"
          ? `по коду ${q}`
          : r.match?.literal
            ? "точное название"
            : `«${q}»: то же название`;
  if (r.status === "probable")
    return `«${q}»: точного совпадения нет, ближайшее — «${r.match!.name}» (оценка ${round(r.match!.score)})`;
  if (r.status === "choose")
    return r.candidates.some((h) => h.viaAlias) && !r.candidates.some((h) => !h.viaAlias)
      ? `«${q}»: точного совпадения нет, варианты — по расшифровке сокращения`
      : `«${q}»: ${r.candidates.length > 1 ? `${r.total > r.candidates.length ? `больше ${r.candidates.length} вариантов` : `${r.candidates.length} ${plural(r.candidates.length, VARIANTS)}`}` : "точного совпадения нет"}`;
  if (r.deleted) return `${what} помечен на удаление — выберите другой`;
  return `«${q}» в справочнике нет`;
}

const pickOf = (
  r: CatalogCandidates,
  toHit: (h: CatalogHit) => Hit,
  note: string | undefined,
): FieldPick => ({
  status: r.status,
  ...(r.match && (r.status === "found" || r.status === "probable")
    ? { guid: r.match.ref, name: r.match.name }
    : {}),
  ...(note ? { note } : {}),
  candidates: r.candidates.map(toHit),
});

/** Контрагент (покупатель, поставщик): guid, БИН/ИИН (и внутри строки), название. */
export async function counterpartyCandidates(
  conn: Connection,
  text: string,
  limit = 7,
): Promise<FieldPick & { mainContract?: string | undefined }> {
  const set = await requireEntity(conn, CATALOGS.counterparties, "Справочник «Контрагенты»");
  const f = await catalogFields(conn, set);
  const published = await publishedOf(conn, set);
  const q = embeddedTaxId(text) ?? text.trim();
  const r = await catalogCandidates(conn, set, q, {
    taxId: true,
    code: false,
    variants: true,
    select: [
      f.inn,
      f.fullName,
      "ОсновнойДоговорКонтрагента_Key",
      ...STATE_GUARDS.filter((g) => published.has(g)),
    ].filter(Boolean),
    limit,
  });
  const live = r.candidates.filter((h) => liveRowOk(h.row));
  const match = r.match && liveRowOk(r.match.row) ? r.match : undefined;
  if ((r.status === "found" || r.status === "probable") && !match)
    return {
      status: live.length ? "choose" : "not_found",
      ...(live.length
        ? {
            note: `«${q}» совпал только с недоступным (папка, группа, помеченный на удаление) — выберите из доступных`,
          }
        : {}),
      candidates: live.map((h) => ({
        guid: h.ref,
        name: h.name,
        ...(f.inn && str(h.row[f.inn]) ? { bin: str(h.row[f.inn]) } : {}),
        score: round(h.score),
      })),
    };
  // Недоступное (папки, группы, помеченные) — ни подстановкой, ни вариантами, даже по точному GUID.
  const scoped: CatalogCandidates = { ...r, match, candidates: live, total: match ? r.total : live.length };
  const toHit = (h: CatalogHit): Hit => ({
    guid: h.ref,
    name: h.name,
    ...(f.inn && str(h.row[f.inn]) ? { bin: str(h.row[f.inn]) } : {}),
    score: round(h.score),
  });
  let note = foundNote(scoped, q, "Контрагент");
  const same = scoped.candidates.filter((h) => h.score >= 0.98).length;
  if (scoped.status === "choose" && same > 1)
    note = `«${q}»: ${same} ${plural(same, ["контрагент", "контрагента", "контрагентов"])} с этим названием, разные БИН`;
  return {
    ...pickOf(scoped, toHit, note),
    ...(match ? { mainContract: refOf(match.row["ОсновнойДоговорКонтрагента_Key"]) } : {}),
  };
}

const NOMENCLATURE_SELECT = ["Code", "Услуга", "НаименованиеПолное"];

/**
 * Номенклатура строки: того же вида (услуга/товар) подставляется, другого — только вариантом. known — результат
 * пакетного шага «точное название» (nomenclatureBatch): найдено — без запросов, null — точного нет, остальные шаги.
 */
export async function nomenclatureCandidates(
  conn: Connection,
  text: string,
  opts: { service: boolean; limit?: number; known?: CatalogCandidates | null },
): Promise<FieldPick> {
  const set = await requireEntity(conn, CATALOGS.nomenclature, "Справочник «Номенклатура»");
  const published = await publishedOf(conn, set);
  const guardSelect = STATE_GUARDS.filter((f) => published.has(f));
  const q = text.trim();
  const r =
    opts.known ??
    (await catalogCandidates(conn, set, q, {
      select: [...NOMENCLATURE_SELECT, ...guardSelect],
      aliases: abbreviationAliases(q),
      limit: opts.limit ?? 7,
      ...(opts.known === null ? { skipExact: true } : {}),
    }));
  const kindOf = (h: CatalogHit): "service" | "goods" => (h.row["Услуга"] === true ? "service" : "goods");
  const wanted = opts.service ? "service" : "goods";
  const toHit = (h: CatalogHit): Hit => ({
    guid: h.ref,
    name: h.name,
    ...(str(h.row["Code"]) ? { code: str(h.row["Code"]) } : {}),
    kind: kindOf(h),
    score: round(h.score),
  });
  // Недоступное (папки, группы, помеченные, запрещённые к проводкам) — ни подстановкой, ни вариантами.
  const liveCandidates = r.candidates.filter((h) => liveRowOk(h.row));
  const liveMatch = r.match && liveRowOk(r.match.row) ? r.match : undefined;
  // Того же вида — первыми; другой вид не подставляется.
  const ordered = {
    ...r,
    match: liveMatch,
    candidates: [...liveCandidates].sort(
      (a, b) => Number(kindOf(b) === wanted) - Number(kindOf(a) === wanted),
    ),
  };
  if ((r.status === "found" || r.status === "probable") && !liveMatch)
    return {
      status: liveCandidates.length ? "choose" : "not_found",
      note:
        (foundNote({ ...ordered, status: "choose" as const, total: liveCandidates.length }, q, "Элемент") ??
          "") + (liveCandidates.length ? "" : " Совпадение — только среди недоступного."),
      candidates: ordered.candidates.map(toHit),
    };
  if (liveMatch && kindOf(liveMatch) !== wanted && (r.status === "found" || r.status === "probable"))
    return {
      status: "choose",
      note: `«${liveMatch.name}» в справочнике — ${kindOf(liveMatch) === "service" ? "услуга" : "товар"}, а ${opts.service ? "нужна услуга" : "нужен товар"}`,
      candidates: ordered.candidates.map(toHit),
    };
  return pickOf(
    ordered,
    toHit,
    foundNote({ ...r, match: liveMatch, candidates: liveCandidates }, q, "Элемент"),
  );
}

/**
 * Номенклатура всех строк: точные названия — пакетом (catalogExactBatch, 15 строк — 2–3 запроса), остальные —
 * обычным подбором без повторного шага «точное» (параллельно; одновременных запросов к 1С в prepare не больше 5).
 */
export async function nomenclatureBatch(
  conn: Connection,
  texts: readonly string[],
  opts: { service: boolean; limit?: number },
): Promise<Map<string, FieldPick>> {
  const set = await requireEntity(conn, CATALOGS.nomenclature, "Справочник «Номенклатура»");
  const published = await publishedOf(conn, set);
  const limit = opts.limit ?? 7;
  const exact = await catalogExactBatch(conn, set, texts, {
    select: [...NOMENCLATURE_SELECT, ...STATE_GUARDS.filter((f) => published.has(f))],
    limit,
  });
  const picks = await Promise.all(
    texts.map(async (t) => {
      const key = t.trim();
      const known = exact.has(key) ? (exact.get(key) ?? null) : undefined;
      return [t, await nomenclatureCandidates(conn, t, { ...opts, limit, known })] as const;
    }),
  );
  return new Map(picks);
}

/**
 * Элемент любого справочника (статья затрат и т.п.). Удалённые, папки/группы и запрещённые
 * к проводкам — не варианты и не подстановка, даже по точному GUID: только явное true флага.
 * opts.org — отбор по организации, только когда поле «Организация_Key» опубликовано в базе.
 */
export async function catalogPick(
  conn: Connection,
  set: string,
  text: string,
  limit = 7,
  opts?: { org?: string | undefined },
): Promise<FieldPick> {
  const published = await publishedOf(conn, set);
  const orgField = opts?.org && published.has("Организация_Key") ? "Организация_Key" : undefined;
  const r = await catalogCandidates(conn, set, text.trim(), {
    select: ["Code", ...STATE_GUARDS.filter((f) => published.has(f)), ...(orgField ? [orgField] : [])],
    ...(orgField ? { filter: cmp("Организация_Key", "eq", odataGuid(opts!.org!)) } : {}),
    limit,
  });
  const live = r.candidates.filter((h) => liveRowOk(h.row));
  const match = r.match && liveRowOk(r.match.row) ? r.match : undefined;
  const dropped = r.candidates.length - live.length + (r.match && !match ? 1 : 0);
  const scoped = { ...r, match, candidates: live, total: live.length };
  const suffix =
    dropped > 0
      ? " Недоступное (папки, группы, помеченные на удаление, запрещённые к проводкам) скрыто."
      : "";
  if ((r.status === "found" || r.status === "probable") && !match)
    return {
      status: live.length ? "choose" : "not_found",
      note:
        (foundNote(scoped, text.trim(), "Элемент") ?? "") +
        (live.length ? suffix : ` Совпадение — только среди недоступного.${suffix}`),
      candidates: live.map((h) => ({
        guid: h.ref,
        name: h.name,
        ...(str(h.row["Code"]) ? { code: str(h.row["Code"]) } : {}),
        score: round(h.score),
      })),
    };
  return pickOf(
    scoped,
    (h) => ({
      guid: h.ref,
      name: h.name,
      ...(str(h.row["Code"]) ? { code: str(h.row["Code"]) } : {}),
      score: round(h.score),
    }),
    (foundNote(scoped, text.trim(), "Элемент") ?? "") + suffix || undefined,
  );
}

/**
 * Договор контрагента нужного вида. Без вопроса — только однозначный: guid или текст по resolveContractText (одно
 * совпадение среди всех договоров; из нескольких — единственный в сильнейшем ярусе и подходящего вида), не указан и
 * подходящий один или среди нескольких основной договор контрагента. Единственное совпадение чужого вида — probable.
 * Иначе (под текст несколько, текст не найден при наличии подходящих, несколько без основного) — choose с
 * вариантами: договор выбирает бухгалтер. Подходящих нет: покупателю с договорами другого вида — choose из них и
 * «создать «Договор б/н»» (createOption; ответ «б/н» → will_create, contractArg «б/н» для инструмента записи), без
 * договоров — will_create; поставщику — not_found (его договоры другого вида — в вариантах).
 */
export async function contractCandidates(
  conn: Connection,
  opts: {
    strict?: boolean;
    counterparty: string;
    organization: string;
    kind: "СПокупателем" | "СПоставщиком";
    date: string;
    text?: string | undefined;
    mainContract?: string | undefined;
    /** Известная валюта документа (ссылка): варианты не в этой валюте не подставляются. */
    currency?: string | undefined;
    limit?: number;
  },
): Promise<
  FieldPick & { contractSet?: string | undefined; createOption?: boolean; contractArg?: string | undefined }
> {
  const available = await conn.available();
  const contractSet = CATALOGS.contracts.find((c) => available.has(c));
  if (!contractSet) return { status: "missing", note: "справочник договоров не опубликован", candidates: [] };
  const selectedId = guidValue(opts.text);
  const read = await counterpartyContracts(
    conn,
    opts.counterparty,
    opts.organization,
    contractSet,
    selectedId,
  );
  const publication = (await conn.getMetadata()).entities.get(contractSet)?.properties ?? [];
  const published = new Set(publication.map((p) => p.name));
  const owner = ownerFieldOf(publication);
  if (opts.strict && (!owner || !published.has("Организация_Key") || !published.has("DeletionMark")))
    return {
      status: "missing",
      candidates: [],
      note: "Публикация 1С не позволяет проверить владельца, организацию и статус договора.",
    };
  const scoped = published.has("DeletionMark") ? activeDocuments(read) : read;
  const items = scoped.filter(
    (r) =>
      (!owner || sameOwner(r[owner.field], opts.counterparty)) &&
      (!owner ||
        owner.kind !== "composite" ||
        !published.has(owner.field + "_Type") ||
        ["Catalog_Контрагенты", "StandardODATA.Catalog_Контрагенты"].includes(
          String(r[owner.field + "_Type"]),
        )) &&
      (!published.has("Организация_Key") || sameRef(r["Организация_Key"], opts.organization)) &&
      (!published.has("IsFolder") || r["IsFolder"] === false),
  );
  if (opts.strict && read.length && !items.length)
    return {
      status: "choose",
      candidates: [],
      note: "Не подтверждена принадлежность договоров этой организации и контрагенту.",
    };
  const currencyRef = refOf(opts.currency);
  const currencyKnown = !!currencyRef && published.has("ВалютаВзаиморасчетов_Key");
  const fitsCurrency = (r: ODataEntity) =>
    !currencyKnown || sameRef(r["ВалютаВзаиморасчетов_Key"], currencyRef!);
  const main = opts.mainContract;
  const toHit = (r: ODataEntity): Hit => ({
    guid: String(guidValue(r.Ref_Key) ?? r.Ref_Key),
    name: str(r["Description"]),
    ...(str(r["НомерДоговора"]) ? { number: str(r["НомерДоговора"]) } : {}),
    ...(str(r["ДатаДоговора"]) && !str(r["ДатаДоговора"]).startsWith("0001")
      ? { date: str(r["ДатаДоговора"]).slice(0, 10) }
      : {}),
    ...(str(r["ВидДоговора"]) ? { kind: str(r["ВидДоговора"]) } : {}),
    ...(main && sameRef(r.Ref_Key, main) ? { main: true as const } : {}),
    score: 1,
  });
  const limit = opts.limit ?? 7;
  const ofKind = items.filter((r) => matchesContractKind(r, opts.kind));
  const ofCurrency = currencyKnown ? ofKind.filter(fitsCurrency) : ofKind;
  const currencyFitting = currencyKnown ? items.filter(fitsCurrency) : items;
  const active = ofCurrency.filter((r) => contractActiveOn(r, opts.date));
  const suitable = opts.strict || active.length ? active : ofCurrency;
  // Подходящих по виду нет, но есть не в валюте документа — причина в примечании, а не молча.
  const currencyOnly = currencyKnown && ofKind.length > 0 && ofCurrency.length === 0;
  const noSuitableNote = currencyOnly
    ? `договоры «${opts.kind === "СПокупателем" ? "С покупателем" : "С поставщиком"}» есть, но не в валюте документа`
    : undefined;
  const kindText = opts.kind === "СПокупателем" ? "С покупателем" : "С поставщиком";
  const chosen = (rows: ODataEntity[]): FieldPick | undefined => {
    const p = pickDefaultContract(rows, opts.kind, opts.mainContract);
    if (!p) return undefined;
    return {
      status: "found",
      guid: toHit(p.row).guid,
      name: str(p.row["Description"]),
      note:
        (rows.length === 1
          ? `единственный ${active.includes(p.row) ? "действующий " : ""}«${kindText}»`
          : p.auto.reason) + (active.includes(p.row) ? "" : `; не действует на ${opts.date} — проверьте`),
      candidates: rows.length > 1 ? rows.slice(0, limit).map(toHit) : [],
    };
  };
  // Выбор не очевиден — договор не подставляем: вопрос бухгалтеру с вариантами (подходящие документу — первыми).
  const choose = (rows: ODataEntity[], note: string): FieldPick => ({
    status: "choose",
    note,
    candidates: rows.slice(0, limit).map(toHit),
  });
  const text = opts.text?.trim();
  // An explicit id can refer to an active non-standard contract already used by the accountant.
  // It is never selected as the default or offered as a generic alternative for this role.
  if (opts.strict && selectedId) {
    const selected = items.filter((r) => sameRef(r.Ref_Key, selectedId));
    if (selected.length !== 1)
      return choose(suitable, "Проверьте выбранный договор и его принадлежность контрагенту.");
    const selectedRow = selected[0]!;
    if (!fitsCurrency(selectedRow))
      return choose(suitable, "Валюта договора не совпадает с валютой документа.");
    if (!contractActiveOn(selectedRow, opts.date))
      return choose(suitable, "Договор не действует на дату документа.");
    const h = toHit(selectedRow);
    return {
      status: "found",
      guid: h.guid,
      name: h.name,
      candidates: [h],
      ...(!matchesContractKind(selectedRow, opts.kind)
        ? {
            note:
              "Выбран договор вида «" +
              contractKindText(str(selectedRow["ВидДоговора"])) +
              "». Проверьте его в предпросмотре.",
          }
        : {}),
    };
  }
  if (opts.strict && ofKind.length && !suitable.length) {
    return choose([], noSuitableNote ?? "Проверьте срок действия договора на дату документа.");
  }
  if (text) {
    // Текст — среди всех договоров контрагента: вид и срок сами не выбирают (resolveContractText).
    const hit = resolveContractText(items, text, opts.kind);
    if (hit.status === "one") {
      const r = hit.row;
      // Точный выбор пользователя (GUID, номер, название) не блокируем и при чужой валюте — только предупреждаем.
      const currencyBad = currencyKnown && !fitsCurrency(r);
      if (opts.strict && (hit.wrongKind || currencyBad || !contractActiveOn(r, opts.date)))
        return choose(
          suitable,
          currencyBad
            ? "Проверьте валюту договора и документа."
            : hit.wrongKind
              ? "Проверьте вид договора."
              : "Договор не действует на дату документа.",
        );
      return {
        status: hit.wrongKind || currencyBad ? "probable" : "found",
        guid: toHit(r).guid,
        name: str(r["Description"]),
        note:
          (guidValue(text) ? "Выбранный договор" : `«${text}»`) +
          (hit.wrongKind ? `: вид «${contractKindText(str(r["ВидДоговора"]))}», а нужен «${kindText}»` : "") +
          (contractActiveOn(r, opts.date) ? "" : `; не действует на ${opts.date}`) +
          (currencyBad ? "; валюта взаиморасчётов отличается от валюты документа — проверьте" : ""),
        candidates: [],
      };
    }
    if (hit.status === "many") {
      // Неоднозначный текст — варианты только в валюте документа; всё совпавшее мимо валюты —
      // дальше общий путь (подходящие/пояснение о валюте), точный редкий вариант выбирается дословно.
      const rows = opts.strict
        ? hit.rows.filter((r) => suitable.includes(r))
        : currencyKnown
          ? hit.rows.filter(fitsCurrency)
          : hit.rows;
      if (rows.length)
        return choose(
          rows,
          `под «${text}» ${rows.length} ${plural(rows.length, ["договор", "договора", "договоров"])}`,
        );
    }
    if (suitable.length)
      return choose(
        opts.strict ? suitable : contractChoices(suitable, currencyFitting, main),
        `«${text}» у контрагента не найден — выберите из его договоров`,
      );
  } else if (suitable.length) {
    return (
      chosen(suitable) ??
      choose(
        suitable,
        `${suitable.length} ${plural(suitable.length, ["договор", "договора", "договоров"])} «${kindText}», ` +
          "основной договор среди них не задан",
      )
    );
  }
  // Подходящих нет. Договоры другого вида сами не берутся, и новый договор молча не обещается: выбор бухгалтера.
  // Запасной список — тоже только в валюте документа (точный редкий вариант — дословным вводом, с предупреждением).
  if (opts.strict && items.length && !suitable.length && !(text && isNoNumberQuery(text)))
    return {
      ...choose(
        [],
        "Для выбранного вида операции нет подходящего договора. Уточните договор или создание нового.",
      ),
      createOption: true,
    };
  const others = opts.strict ? [] : contractChoices([], currencyFitting, main);
  if (opts.kind === "СПокупателем") {
    // «б/н» / «Без договора» — ответ «создать»: договоры чужого вида под него не попадают.
    if (others.length && !(text && isNoNumberQuery(text)))
      return {
        ...choose(
          others,
          (text ? `«${text}» не найден; ` : "") +
            (noSuitableNote ?? `договоров «${kindText}» нет, есть другие`) +
            " — выберите или создайте новый «Договор б/н»",
        ),
        createOption: true,
      };
    return {
      status: "will_create",
      name: "Договор б/н",
      note:
        (text ? (isNoNumberQuery(text) ? `«${text}»: ` : `«${text}» не найден; `) : "") +
        (noSuitableNote ?? `договора «${kindText}» нет`) +
        " — инструмент записи создаст «Договор б/н» в том же согласии",
      candidates: others.slice(0, limit).map(toHit),
      ...(others.length ? { contractArg: "б/н" } : {}),
    };
  }
  return {
    status: "not_found",
    note:
      (text ? `«${text}» не найден; ` : "") +
      (noSuitableNote ?? `договора «${kindText}» с этой организацией нет`) +
      " — нужен новый (вид договора уточните у бухгалтера)",
    candidates: others.slice(0, limit).map(toHit),
  };
}

/** Организация без исключений: guid, БИН/ИИН или название; не задана — единственная в базе. */
export async function organizationCandidates(conn: Connection, text: string | undefined): Promise<FieldPick> {
  const all = await listOrganizations(conn, true);
  const toHit = (o: { ref: string; name: string; inn?: string | undefined }, score = 1): Hit => ({
    guid: String(guidValue(o.ref) ?? o.ref),
    name: o.name,
    ...(o.inn ? { bin: o.inn } : {}),
    score: round(score),
  });
  const q = text?.trim();
  if (!q) {
    if (all.length === 1) return { ...one(toHit(all[0]!)), note: "единственная в базе" };
    return {
      status: "choose",
      note: `в базе ${all.length} организаций — укажите, от какой`,
      candidates: all.slice(0, 10).map((o) => toHit(o)),
    };
  }
  const guid = guidValue(q);
  const exact = all.filter(
    (o) => (guid && sameRef(o.ref, guid)) || (o.inn && o.inn === q) || orgKey(o.name) === orgKey(q),
  );
  if (exact.length === 1) return one(toHit(exact[0]!));
  const scored = all
    .map((o) => ({ o, score: Math.max(nameScore(q, o.name), orgKey(o.name).includes(orgKey(q)) ? 0.9 : 0) }))
    .filter((x) => x.score >= 0.6)
    .sort((a, b) => b.score - a.score);
  const same = scored.filter((x) => x.score >= 0.98);
  if (same.length === 1) return one(toHit(same[0]!.o, same[0]!.score));
  const strong = scored.filter((x) => x.score >= 0.9);
  if (!same.length && strong.length === 1)
    return {
      ...one(toHit(strong[0]!.o, strong[0]!.score)),
      status: "probable",
      note: `«${q}»: ближайшая — «${strong[0]!.o.name}»`,
    };
  return {
    status: scored.length ? "choose" : "not_found",
    note: scored.length ? `«${q}»: несколько организаций` : `«${q}»: такой организации в базе нет`,
    candidates: (scored.length ? scored : all.map((o) => ({ o, score: 0 })))
      .slice(0, 10)
      .map((x) => toHit(x.o, x.score)),
  };
}

const one = (h: Hit): FieldPick => ({ status: "found", guid: h.guid, name: h.name, candidates: [] });

/** Карточка организации: плательщик НДС (свидетельство или дата постановки на учёт ≤ даты) и основной банковский счёт. */
export async function organizationCard(
  conn: Connection,
  orgRef: string,
  date: string,
): Promise<{ vatPayer: boolean; vatBasis: string; mainBank?: string | undefined }> {
  const set = await requireEntity(conn, CATALOGS.organizations, "Справочник «Организации»");
  const card = await conn.client.getEntity(
    `${set}(guid'${orgRef}')${buildQuery({
      select: [
        "Ref_Key",
        "ОсновнойБанковскийСчет_Key",
        "НомерСвидетельстваПоНДС",
        "СерияСвидетельстваПоНДС",
        "ДатаПостановкиНаУчетПоНДС",
      ],
    })}`,
  );
  const vatDate = str(card["ДатаПостановкиНаУчетПоНДС"]).slice(0, 10);
  const certificate = str(card["НомерСвидетельстваПоНДС"]) || str(card["СерияСвидетельстваПоНДС"]);
  const registered = !!vatDate && !vatDate.startsWith("0001") && vatDate <= date;
  const vatPayer = !!certificate || registered;
  return {
    vatPayer,
    vatBasis: vatPayer
      ? "организация — плательщик НДС (по карточке)"
      : "организация не плательщик НДС (по карточке)",
    mainBank: refOf(card["ОсновнойБанковскийСчет_Key"]),
  };
}

/** Валюта: из черновика, иначе валюта взаиморасчётов договора, иначе тенге. */
export async function currencyPick(
  conn: Connection,
  opts: { text?: string | undefined; contract?: string | undefined },
): Promise<FieldPick & { currency?: CurrencyInfo | undefined }> {
  const text = opts.text?.trim();
  if (text) {
    try {
      const c = await resolveCurrency(conn, text);
      return { status: "found", guid: c.ref, name: c.name, candidates: [], currency: c };
    } catch (e) {
      if (!(e instanceof InputError)) throw e;
      return { status: "not_found", note: e.message, candidates: [] };
    }
  }
  const available = await conn.available();
  const contractSet = CATALOGS.contracts.find((c) => available.has(c));
  const fromContract = opts.contract
    ? await currencyByRef(conn, await contractCurrencyRef(conn, contractSet, opts.contract))
    : undefined;
  if (fromContract)
    return {
      status: "default",
      guid: fromContract.ref,
      name: fromContract.name,
      note: "валюта взаиморасчётов договора",
      candidates: [],
      currency: fromContract,
    };
  const kzt = await tengeRef(conn).catch(() => undefined);
  const tenge = kzt ? await currencyByRef(conn, kzt) : undefined;
  return tenge
    ? {
        status: "default",
        guid: tenge.ref,
        name: tenge.name,
        note: "тенге по умолчанию",
        candidates: [],
        currency: tenge,
      }
    : { status: "missing", note: "валюты KZT (398) нет в справочнике", candidates: [] };
}

/** Банковский счёт организации: из черновика (ссылка, номер, название), иначе основной в валюте документа. */
export async function bankAccountPick(
  conn: Connection,
  opts: {
    organization: string;
    currency?: CurrencyInfo | undefined;
    mainBank?: string | undefined;
    text?: string | undefined;
  },
): Promise<FieldPick> {
  const accounts = await orgBankAccountsWithCurrency(conn, opts.organization);
  // Закрытые счета — не варианты: ни подстановка, ни кандидаты. Действующие — первыми.
  const open = accounts.filter((a) => !a.closed);
  const toHit = (a: (typeof accounts)[number], score = 1): Hit => ({
    guid: String(guidValue(a.ref) ?? a.ref),
    name: a.number || a.name,
    score,
  });
  const text = opts.text?.trim();
  if (text) {
    const key = normalizeName(text);
    const hits = open.filter(
      (a) =>
        sameRef(a.ref, text) ||
        a.number.replace(/\s+/g, "").toUpperCase() === text.replace(/\s+/g, "").toUpperCase() ||
        normalizeName(a.name) === key,
    );
    if (hits.length === 1)
      return { status: "found", guid: toHit(hits[0]!).guid, name: toHit(hits[0]!).name, candidates: [] };
    if (hits.length)
      return {
        status: "choose",
        note: `«${text}»: несколько счетов`,
        candidates: hits.slice(0, 7).map((a) => toHit(a)),
      };
    const closedHit = accounts.some(
      (a) =>
        a.closed &&
        (sameRef(a.ref, text) ||
          a.number.replace(/\s+/g, "").toUpperCase() === text.replace(/\s+/g, "").toUpperCase() ||
          normalizeName(a.name) === key),
    );
    return {
      status: "not_found",
      note: closedHit
        ? `«${text}»: счёт закрыт — выберите действующий`
        : `«${text}»: такого счёта у организации нет`,
      candidates: open.slice(0, 7).map((a) => toHit(a)),
    };
  }
  if (!open.length)
    return {
      status: "missing",
      note: accounts.length
        ? "у организации нет действующего банковского счёта"
        : "у организации нет банковского счёта",
      candidates: [],
    };
  const kzt = await tengeRef(conn).catch(() => undefined);
  const pick = pickBankForCurrency(open, opts.currency, { preferredRef: opts.mainBank, tengeRef: kzt });
  const acc = open.find((a) => sameRef(a.ref, pick.ref));
  if (!acc) return { status: "missing", note: pick.note, candidates: open.slice(0, 7).map((a) => toHit(a)) };
  return {
    status: "default",
    guid: toHit(acc).guid,
    name: toHit(acc).name,
    note:
      pick.note ??
      (sameRef(acc.ref, opts.mainBank) ? "основной счёт организации" : "счёт организации в валюте документа"),
    candidates: [],
  };
}

/** Ставка НДС по названию («16%», «без НДС»). */
export async function vatRatePick(conn: Connection, rate: string): Promise<FieldPick> {
  try {
    const refs = await vatRateRefs(conn, [rate]);
    return { status: "found", guid: refs.get(rate), name: rate, candidates: [] };
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    return { status: "not_found", note: e.message, candidates: [] };
  }
}
