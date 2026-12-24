import type { Connection } from "../context.js";
import { InputError, ProblemError } from "../errors.js";
import {
  CONTRACT_KIND_BY_DOC,
  contractCandidate,
  contractsForText,
  counterpartyMainContract,
  resolveContractText,
} from "../odata/contracts.js";
import { dimensionAccount, dimensionCatalogs, isDimension } from "../odata/document-dimensions.js";
import { enumValue } from "../odata/enums.js";
import { normalizeName } from "../odata/fuzzy.js";
import { guidValue } from "../odata/guid.js";
import { cmp, odataGuid } from "../odata/query.js";
import { nameSimilarity } from "../odata/resource-names.js";
import { HEADER_FROM, HEADER_FROM_ALL, ROW_FROM_ALL, TABLES, TABLES_FROM } from "../odata/vocab.js";
import type { ODataEntity } from "../types/odata.js";
import { catalogCandidates, type CatalogHit } from "./catalog-lookup.js";
import { ACCOUNT_CODE, resolveAccountCodes } from "./kz-flow.js";
import { costAnalyticsName, costAnalyticsPlacer, type CostAnalytics } from "./line-analytics.js";
import { accountChartTarget, COMMON_TARGETS } from "./preview-view.js";
import { noteCallWarning } from "./call-log.js";

/**
 * Запись в тех же понятных полях, что и читаемый вид (odata/vocab.ts): {"counterparty": "ИП Алексеев",
 * "contract": {"name": "Договор №2"}, "services": [{"nomenclature": "Стирка", "quantity": 1, "price": 170050}]}.
 * Имена — в реквизиты 1С; у одного понятного имени в разных документах разные реквизиты (currency — Валюта или
 * ВалютаДокумента): берётся тот, что есть у документа. Ссылка — guid, {guid}, {ref}, {name} или просто название
 * (БИН у контрагента) — находится в справочнике сам; КНП — код или {code}; счёт — код плана счетов («7210»).
 * Реквизиты 1С (Контрагент_Key, …) принимаются как раньше; название вместо guid в реквизите-ссылке (Edm.Guid) тоже
 * ищется — с предупреждением autocorrected. Не найдено или несколько — 422 ref_not_found / ambiguous_reference с
 * details.candidates; поля нет у документа — 422 unknown_field с подсказкой, где оно есть.
 */

export type Loose =
  | string
  | number
  | boolean
  | null
  | { guid?: string; ref?: string; id?: string; name?: string; code?: string; type?: string };
type Scalar = string | number | boolean | null;

/** Контекст разбора: владелец договора, организация (для договора — лениво), поля, которых нет у документа. */
export interface ReadableContext {
  counterparty?: string | undefined;
  organization?: (() => Promise<string | undefined>) | undefined;
  /** Поле, которого нет у объекта: "error" — 422 unknown_field здесь; "keep" — как есть (REST проверяет сам). */
  unknownFields?: "error" | "keep";
  /**
   * Статья затрат и подразделение строк по смыслу (costAnalyticsName): "place" — сразу на место по счёту строки; "return" —
   * отдать в costs: счёт ещё возьмут из образца или прошлого документа.
   */
  costs?: "place" | "return";
}
/** Аналитика затрат строки по смыслу и поля, которыми её назвали. */
export interface NamedCost {
  values: CostAnalytics;
  keys: string[];
}
/** Таблица → по строкам. */
export type NamedCosts = Record<string, Array<NamedCost | undefined>>;
interface FieldContext extends ReadableContext {
  entitySet: string;
  unknown: Array<{ name: string; tried: string[]; other: string[] }>;
}

interface EntityMeta {
  entitySet: string;
  properties: Array<{ name: string; type?: string }>;
  navigations?: Array<{ name: string; toType: string }>;
}

function targetOf(em: EntityMeta, base: string, given?: string): string | undefined {
  const published = em.navigations?.find((n) => n.name === base)?.toType?.replace(/^StandardODATA\./, "");
  const declared = given?.replace(/^StandardODATA\./, "");
  if (published?.startsWith("Catalog_") && declared && declared !== published)
    throw new ProblemError({
      code: "invalid_reference_type",
      param: base,
      what: "Поле «" + base + "» ссылается на другой справочник этой базы.",
      hint: "Проверьте тип ссылки в описании поля и повторите предпросмотр.",
      details: { expectedEntitySet: published },
      status: 422,
    });
  return declared ?? published ?? COMMON_TARGETS[base] ?? accountChartTarget(base);
}

/** Найденная ссылка: guid, название в справочнике и точно ли совпало (точное название, БИН). */
interface FoundRef {
  ref: string;
  name: string;
  exact: boolean;
}

/**
 * Ссылка по названию (или БИН у контрагента) в справочнике: точное название или единственное вхождение, иначе
 * единственное сильное по похожему написанию (fuzzy). Несколько — 422 ambiguous_reference, ни одного —
 * 422 ref_not_found; кандидаты — в details.candidates (их же видит REST).
 */
async function findRef(
  conn: Connection,
  set: string,
  text: string,
  where: string,
  param: string,
  owner?: string,
): Promise<FoundRef> {
  const q = text.trim();
  const meta = (await conn.getMetadata()).entities.get(set);
  const ownerCond =
    owner && meta?.properties.some((x) => x.name === "Owner_Key")
      ? cmp("Owner_Key", "eq", odataGuid(owner))
      : undefined;
  // Как раньше: группы тоже (папка номенклатуры — Parent_Key), цифры — БИН (12), а не код; у валюты цифры — код (398).
  const r = await catalogCandidates(conn, set, q, {
    filter: ownerCond,
    folders: true,
    code: set === "Catalog_Валюты",
    taxId: /^\d{12}$/.test(q),
    scan: 20,
  });
  const found = (h: CatalogHit, exact: boolean): FoundRef => ({ ref: h.ref, name: h.name, exact });
  const option = (h: CatalogHit) => ({ id: h.ref, name: h.name });
  if (r.how === "taxId" || r.how === "exact" || r.how === "code") {
    if (r.match) return found(r.match, true);
  } else if (r.how === "contains") {
    // Буквальное название или единственное вхождение (вопрос 3: принимается, с предупреждением).
    if (r.match?.literal) return found(r.match, true);
    if (r.total === 1) return found(r.candidates[0]!, false);
  } else if (r.how === "fuzzy" && r.match && (r.status === "found" || r.status === "probable"))
    return found(r.match, r.status === "found");
  if (r.how !== "fuzzy" && r.candidates.length)
    throw new ProblemError({
      code: "ambiguous_reference",
      what: `${where}: под «${q}» подходит несколько: ${r.candidates
        .slice(0, 8)
        .map((h) => `${h.name} (${h.ref})`)
        .join("; ")}.`,
      hint: "Передайте guid нужного или точное название (уточните у пользователя).",
      param,
      allowedValues: r.candidates.map((h) => h.name),
      details: { candidates: r.candidates.map(option) },
      status: 422,
    });
  const similar = r.candidates;
  throw new ProblemError({
    code: "ref_not_found",
    what:
      `${where}: «${q}» не найден в ${set}.` +
      (similar.length
        ? ` Похожие: ${similar.map((h) => `${h.name} (${h.ref}, score ${h.score})`).join("; ")}.`
        : ""),
    hint: "Передайте guid или точное название (уточните у пользователя); варианты из базы — read.document.prepare_document.",
    useTool: "read.document.prepare_document",
    param,
    details: { candidates: similar.map((h) => ({ ...option(h), score: h.score })) },
    status: 422,
  });
}

/**
 * Аналитика строки названием («СубконтоЗатратБУ1»: «Услуги ГПХ»): справочник задаёт счёт этой же строки. Поле не
 * аналитика — undefined.
 */
async function findDimension(
  conn: Connection,
  em: EntityMeta,
  base: string,
  row: Readonly<Record<string, Scalar>>,
  text: string,
  where: string,
  param: string,
): Promise<(FoundRef & { set: string }) | undefined> {
  const own = dimensionAccount(base, em.navigations as never);
  if (!own) return undefined;
  const given = row[own.field];
  if (typeof given !== "string" || !given)
    throw new ProblemError({
      code: "invalid_value",
      what: `${where}: вид аналитики задаёт счёт строки, а ${own.field} в ней не указан.`,
      hint: `Укажите ${own.field} в той же строке (код или guid) либо передайте guid аналитики.`,
      param,
      status: 422,
    });
  const { payload } = guidValue(given)
    ? { payload: { [own.field]: given } }
    : await resolveAccountCodes(conn, { ...em, properties: [] } as never, { [own.field]: given });
  const slot = await dimensionCatalogs(conn, own, String(payload[own.field]));
  if (!slot?.catalogs.length) return undefined;
  let refused: unknown;
  for (const set of slot.catalogs)
    try {
      return {
        ...(await findRef(conn, set, text, `${where} (счёт ${slot.code}, «${slot.kind}»)`, param)),
        set,
      };
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      refused ??= error;
    }
  throw refused;
}

/**
 * Договор по названию или номеру — среди договоров контрагента (и организации, если она известна), как в
 * withDefaultContract: «№ 12», «б/н», часть названия, решение resolveContractText (вид документа сам не выбирает
 * из нескольких совпадений). Несколько — 422 ambiguous_reference, ни одного — 422 ref_not_found; в обоих случаях —
 * договоры контрагента в details.candidates (id, название, номер, дата, вид; основной — main: true).
 */
async function findContract(
  conn: Connection,
  text: string,
  where: string,
  param: string,
  ctx: FieldContext & { counterparty: string },
): Promise<FoundRef> {
  const q = text.trim();
  const org = await ctx.organization?.().catch(() => undefined);
  const kind = CONTRACT_KIND_BY_DOC.get(ctx.entitySet);
  const items = await contractsForText(conn, ctx.counterparty, org, undefined, q, kind);
  // Текст — среди всех договоров контрагента: вид документа сам не выбирает (resolveContractText).
  const hit = resolveContractText(items, q, kind);
  const name = (r: ODataEntity) => String(r["Description"] ?? "");
  if (hit.status === "one") {
    const r = hit.row;
    return {
      ref: String(guidValue(r.Ref_Key) ?? r.Ref_Key),
      name: name(r),
      exact: normalizeName(name(r)) === normalizeName(q),
    };
  }
  const main = items.length ? await counterpartyMainContract(conn, ctx.counterparty) : undefined;
  const scope = org ? " с этой организацией" : "";
  const list = (rows: ODataEntity[]) =>
    rows
      .slice(0, 10)
      .map((r) => `«${name(r)}» (${String(guidValue(r.Ref_Key) ?? r.Ref_Key)})`)
      .join("; ");
  if (hit.status === "many")
    throw new ProblemError({
      code: "ambiguous_reference",
      what: `${where}: под договор «${q}» подходит несколько договоров контрагента: ${list(hit.rows)}.`,
      hint: "Передайте guid нужного договора (уточните у пользователя).",
      param,
      allowedValues: hit.rows.map(name),
      details: { candidates: hit.rows.slice(0, 10).map((r) => contractCandidate(r, main)) },
      status: 422,
    });
  throw new ProblemError({
    code: "ref_not_found",
    what:
      `${where}: договор «${q}» у контрагента не найден.` +
      (items.length
        ? ` Договоры контрагента${scope}: ${list(items)}.`
        : ` У контрагента нет договоров${scope}.`),
    hint: items.length
      ? "Передайте guid нужного договора из candidates (уточните у пользователя)."
      : "Создайте договор (write.catalog.create_contract, вид уточните у пользователя) и передайте его guid.",
    useTool: items.length ? "read.document.prepare_document" : "write.catalog.create_contract",
    param,
    allowedValues: items.slice(0, 10).map(name),
    details: { candidates: items.slice(0, 10).map((r) => contractCandidate(r, main)) },
    status: 422,
  });
}

/** Реквизит-ссылка 1С (Контрагент_Key: Edm.Guid). */
const isRefKey = (em: EntityMeta, name: string) =>
  name.endsWith("_Key") && em.properties.some((p) => p.name === name && p.type === "Edm.Guid");

/** В реквизите-ссылке не guid, а название ({name}, {code} или текст) — его ищем в справочнике. */
const namedValue = (value: Loose): boolean =>
  typeof value === "string"
    ? !!value.trim() && guidValue(value) === undefined
    : !!value && typeof value === "object";

/**
 * Синонимы полей записи, которых нет в словаре читаемого вида (vocab.ts): на проде агент писал content, vatRate,
 * amount, qty… (48 ошибок «нет поля»). Шапка и строки — разные: amount в строке — Сумма, в шапке — СуммаДокумента.
 */
const HEADER_SYNONYMS: Readonly<Record<string, string>> = {
  amount: "СуммаДокумента",
  total: "СуммаДокумента",
  document_amount: "СуммаДокумента",
  content: "Содержание",
  description: "Содержание",
  operation_content: "Содержание",
  purpose: "НазначениеПлатежа",
  operation_type: "ВидОперации",
  vat: "СуммаНДС",
  responsible: "Ответственный",
};
const ROW_SYNONYMS: Readonly<Record<string, string>> = {
  content: "Содержание",
  text: "Содержание",
  amount: "Сумма",
  total: "Сумма",
  qty: "Количество",
  count: "Количество",
  unit_price: "Цена",
  item: "Номенклатура",
  product: "Номенклатура",
  service: "Номенклатура",
  goods: "Номенклатура",
  vat: "СуммаНДС",
  vat_sum: "СуммаНДС",
  rate: "СтавкаНДС",
};

/** camelCase → snake_case: vatRate → vat_rate, unitPrice → unit_price. */
const snake = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
const fold = (s: string) => s.toLowerCase().replace(/ё/g, "е");

/** Реквизит есть у объекта: как есть, ссылкой (_Key) или составной (_Type). */
const present = (props: ReadonlySet<string>, f: string) =>
  props.has(f) || props.has(`${f}_Key`) || props.has(`${f}_Type`);

/** Реквизит f у объекта или его вариант бухгалтерского учёта (СчетЗатрат → СчетЗатратБУ). */
const existing = (props: ReadonlySet<string>, f: string) =>
  present(props, f) ? f : present(props, `${f}БУ`) ? `${f}БУ` : undefined;

/** Во что может разрешиться имя поля записи: все реквизиты словаря (и для camelCase), синоним записи. */
const aliasTargets = (
  name: string,
  dict: Readonly<Record<string, readonly string[]>>,
  synonyms: Readonly<Record<string, string>>,
): string[] => {
  const s = snake(name);
  return [...new Set([...(dict[name] ?? []), ...(dict[s] ?? []), ...(synonyms[s] ? [synonyms[s]] : [])])];
};

/**
 * Имя поля записи → реквизит 1С, который есть у объекта ($metadata). Словарь читаемого вида (vocab) — без
 * предупреждения, из его вариантов берётся существующий (currency → ВалютаДокумента в платёжке); camelCase,
 * синонимы, регистр/«ё», имя без _Key и без «БУ» (СчетЗатрат → СчетЗатратБУ, только если вариант один) — с
 * предупреждением autocorrected. Не узнали — первое имя словаря или как есть: такого поля у объекта нет.
 */
function fieldName(
  name: string,
  dict: Readonly<Record<string, readonly string[]>>,
  synonyms: Readonly<Record<string, string>>,
  props: ReadonlySet<string>,
  where: string,
): string {
  const warn = (to: string) => {
    noteCallWarning({
      code: "autocorrected",
      param: `${where}.${name}`,
      from: name,
      to,
      detail: `Поле «${name}» (${where}) принято как «${to}».`,
    });
    return to;
  };
  if (!dict[name] && present(props, name)) return name;
  // Словарь читаемого вида — канонические имена (без предупреждения, кроме добавленного «БУ»).
  for (const ru of dict[name] ?? []) {
    const hit = existing(props, ru);
    if (hit) return hit === ru ? hit : warn(hit);
  }
  for (const ru of aliasTargets(name, dict, synonyms)) {
    const hit = existing(props, ru);
    if (hit) return warn(hit);
  }
  // Регистр, «ё», без _Key / «БУ»: только если подходящий реквизит один.
  const key = fold(name.replace(/_(Key|Type)$/, ""));
  const bases = [...new Set([...props].map((p) => p.replace(/_(Key|Type)$/, "")))];
  const same = bases.filter((b) => fold(b) === key);
  const bu = bases.filter((b) => fold(b) === `${key}бу`);
  const to = same.length === 1 ? same[0] : !same.length && bu.length === 1 ? bu[0] : undefined;
  if (to && to !== name) return warn(to);
  return dict[name]?.[0] ?? name;
}

const ROW_TYPE = /^Collection\(StandardODATA\.(.+)_RowType\)$/;
const SERVICE = new Set(["Ref_Key", "DataVersion", "Posted", "DeletionMark", "LineNumber"]);

/**
 * Поля, которых у объекта нет: 422 unknown_field в формате normalizeFields («нет полей …; есть: …») плюс подсказка,
 * где такое поле есть — в строках табличной части (договор платёжки — в РасшифровкаПлатежа) или в шапке — и
 * ближайшее по написанию.
 */
function unknownFields(
  em: EntityMeta,
  where: string,
  unknown: FieldContext["unknown"],
  elsewhere: Array<{ label: string; props: ReadonlySet<string>; hint: (f: string) => string }>,
): ProblemError {
  const known = em.properties
    .filter((p) => !SERVICE.has(p.name) && !ROW_TYPE.test(p.type ?? "") && !p.name.endsWith("_Type"))
    .map((p) => p.name);
  const hints: string[] = [];
  let suggestion: string | undefined;
  for (const u of unknown) {
    const tried = [...new Set([u.name.replace(/_(Key|Type)$/, ""), ...u.tried])];
    const there = elsewhere.flatMap((e) =>
      [...new Set([...tried, ...u.other])].flatMap((t) => {
        const hit = existing(e.props, t);
        return hit ? [`${u.name} — ${e.label} (${e.hint(hit)})`] : [];
      }),
    );
    if (there.length) {
      hints.push(there[0]!);
      continue;
    }
    const near = known
      .map((k) => ({
        k,
        s: Math.max(...tried.map((t) => nameSimilarity(t, k.replace(/_Key$/, "")))),
      }))
      .filter((x) => x.s >= 0.75)
      .sort((a, b) => b.s - a.s)[0]?.k;
    suggestion ??= near;
    if (near) hints.push(`${u.name} — возможно, имелось в виду ${near}`);
    else if (u.tried.length)
      hints.push(`${u.name} — у этого объекта нет ни одного из реквизитов ${u.tried.join(", ")}`);
  }
  return new ProblemError({
    code: "unknown_field",
    what:
      `${where}: нет полей ${unknown.map((u) => u.name).join(", ")}; есть: ${known.join(", ")}.` +
      (hints.length ? ` ${hints.join("; ")}.` : ""),
    param: unknown[0]!.name,
    allowedValues: known,
    ...(suggestion ? { suggestion } : {}),
    useTool: "read.schema.describe_entity",
    status: 422,
  });
}

/** Значение ссылки объектом {guid|ref|id|name|code} — строкой. */
const referenceText = (o: Exclude<Loose, string | number | boolean | null>): string | undefined =>
  o.guid ?? o.ref ?? o.id ?? o.name ?? o.code;

/** Аналитика затрат — на место по счёту строки; пропущенное (у счёта нет такого субконто) видно в warnings. */
export async function placeCosts(
  place: ReturnType<typeof costAnalyticsPlacer>,
  row: Record<string, unknown>,
  cost: CostAnalytics,
  where: string,
  counterparty?: string,
): Promise<void> {
  const options = { account: "СчетЗатратБУ_Key", counterparty, keepFilled: true };
  for (const detail of (await place(row, cost, where, options)).warnings)
    noteCallWarning({ code: "analytics_skipped", param: where, detail });
}

/** Одно поле: понятное имя → реквизит 1С, значение-ссылка → guid (с _Type у составного поля). */
async function field(
  conn: Connection,
  em: EntityMeta,
  name: string,
  value: Loose,
  where: string,
  out: Record<string, Scalar>,
  dict: Readonly<Record<string, readonly string[]>>,
  ctx: FieldContext,
  input: Record<string, Loose>,
  synonyms: Readonly<Record<string, string>> = {},
  label = where,
): Promise<void> {
  const props = new Set(em.properties.map((p) => p.name));
  let base = props.size ? fieldName(name, dict, synonyms, props, label) : (dict[name]?.[0] ?? name);
  const param = label === "fields" ? name : `${label}.${name}`;
  // Поля нет у объекта — ошибку со всеми такими полями и подсказкой даст fromReadable (до поиска ссылок и записи).
  if (props.size && !present(props, base) && ctx.unknownFields !== "keep") {
    const tried = aliasTargets(name, dict, synonyms);
    // где искать в других частях документа: и по словарю шапки, и по словарю строк
    const other = [...aliasTargets(name, HEADER_FROM_ALL, {}), ...aliasTargets(name, ROW_FROM_ALL, {})];
    ctx.unknown.push({ name, tried, other });
    return;
  }
  if (base === "КодНазначенияПлатежа") {
    out[base] = value && typeof value === "object" ? String(value.code ?? "") : (value as Scalar);
    return;
  }
  // Название в реквизите-ссылке 1С (Контрагент_Key: "ИП Алексеев", Склад_Key: {name}) — ищем, как в понятном поле.
  // Код счёта (СчетЗатратБУ_Key: "7210") подставит resolveAccountCodes, текст договора — withDefaultContract (MCP).
  let byKey = false;
  if (isRefKey(em, base) && base !== "Ref_Key" && namedValue(value)) {
    const bare = base.slice(0, -4);
    const text = typeof value === "string" ? value.trim() : "";
    const target = targetOf(em, bare, typeof value === "object" ? value?.type : undefined);
    const keep =
      (!!text && bare === "ДоговорКонтрагента") ||
      (!!text && !!target?.startsWith("ChartOfAccounts_") && ACCOUNT_CODE.test(text));
    if (!keep) {
      base = bare;
      byKey = true;
    }
  }
  const refField = props.has(`${base}_Key`) ? `${base}_Key` : props.has(`${base}_Type`) ? base : undefined;
  // Строковый вариант составного поля передаётся буквально, в том числе "" и текст в формате GUID.
  if (!refField || (refField === base && input[base + "_Type"] === "Edm.String")) {
    if (value && typeof value === "object")
      throw new InputError(`${where}: ${name} — не ссылка, передайте значение, а не объект.`);
    out[base] = value as Scalar;
    // договор ищется среди договоров этого контрагента (и организации)
    const own = guidValue(value);
    if (base === "Контрагент_Key" && own) ctx.counterparty = own;
    if (base === "Организация_Key" && own) ctx.organization = async () => own;
    return;
  }
  if (value === null || value === "") {
    out[refField] = null;
    return;
  }
  const obj = typeof value === "object" ? value : undefined;
  const text = obj ? (referenceText(obj) ?? "") : String(value);
  // Для составной ссылки тип может находиться и перед значением в JSON. Не заменяем
  // его эвристикой по названию поля. Навигацию конкретной таблицы клиент не меняет.
  const hint = refField === base ? input[base + "_Type"] : undefined;
  const discriminator = typeof hint === "string" ? hint.replace(/^StandardODATA\./, "") : undefined;
  const explicit = obj?.type?.replace(/^StandardODATA\./, "");
  const declared = discriminator?.startsWith("Catalog_") ? discriminator : undefined;
  if (declared && explicit && explicit !== declared)
    throw new ProblemError({
      code: "invalid_reference_type",
      param,
      what: where + ", поле «" + base + "»: переданы два разных типа ссылки.",
      hint: "Укажите один тип и выберите элемент соответствующего справочника.",
      status: 422,
    });
  let target = targetOf(em, base, declared ?? explicit);
  let guid: string;
  const given = guidValue(text);
  if (given) guid = given;
  else if (
    refField.endsWith("_Key") &&
    !!target?.startsWith("ChartOfAccounts_") &&
    ACCOUNT_CODE.test(text.trim())
  ) {
    // Код счёта («7210», «1210») в любом поле-счёте (expense_account, СчетЗатрат) — подставит resolveAccountCodes.
    out[refField] = text.trim();
    return;
  } else {
    if (refField === base && (!target || obj?.type)) {
      // составное поле со значением перечисления («Налог» в «Виде платежа»): guid у перечисления нет — пишем
      // значение и тип, как их хранит 1С (odata/enums.ts)
      const en = await enumValue(conn, text, obj?.type, `${where}, ${name}`);
      if (en) {
        out[base] = en.member;
        out[`${base}_Type`] = `StandardODATA.${en.type}`;
        return;
      }
    }
    const counterparty = base === "ДоговорКонтрагента" ? ctx.counterparty : undefined;
    const analytics = target
      ? undefined
      : await findDimension(conn, em, base, out, text, `${where}, ${name}`, param);
    target ??= analytics?.set;
    if (!target)
      throw new ProblemError({
        code: "invalid_value",
        what: `${where}: для ${name} не известен справочник — передайте guid.`,
        hint: "Тип ссылки поля — read.schema.describe_entity.",
        useTool: "read.schema.describe_entity",
        param,
        status: 422,
      });
    const found =
      analytics ??
      (counterparty
        ? await findContract(conn, text, `${where}, ${name}`, param, { ...ctx, counterparty })
        : await findRef(conn, target, text, `${where}, ${name}`, param));
    guid = guidValue(found.ref) ?? found.ref;
    // Подстановка видна в warnings (MCP и REST): название в реквизите-ссылке или не точное совпадение.
    if (byKey || !found.exact)
      noteCallWarning({
        code: "autocorrected",
        param,
        from: text,
        to: guid,
        detail: `${where}, ${name}: «${text}» — найдено «${found.name}» (${guid})${found.exact ? "" : ", не точное совпадение — проверьте"}.`,
      });
  }
  out[refField] = guid;
  if (refField === base && target) out[`${base}_Type`] = `StandardODATA.${target}`; // составное поле
  if (base === "Контрагент") ctx.counterparty = guid;
  if (base === "Организация") ctx.organization = async () => guid;
}

/**
 * Шапка и табличные части в понятных полях → реквизиты 1С для prepareDocument/prepareDocumentPatch. context —
 * организация документа (лениво: нужна только для договора по названию) и контрагент, если их нет в fields.
 */
export async function fromReadable(
  conn: Connection,
  em: EntityMeta,
  fields: Record<string, Loose>,
  tables: Record<string, Array<Record<string, Loose>>>,
  editing = false,
  context: ReadableContext = {},
): Promise<{
  fields: Record<string, Scalar>;
  tables: Record<string, Array<Record<string, Scalar>>>;
  costs?: NamedCosts;
}> {
  const meta = await conn.getMetadata();
  const entities = meta.entities as ReadonlyMap<string, EntityMeta>;
  const ctx: FieldContext = { ...context, entitySet: em.entitySet, unknown: [] };
  const header: Record<string, Scalar> = {};
  const rowSetOf = (ru: string) => {
    const type = em.properties.find((p) => p.name === ru)?.type ?? "";
    return ROW_TYPE.exec(type)?.[1] ?? `${em.entitySet}_${ru}`;
  };
  const headerProps = new Set(em.properties.map((p) => p.name));
  // Табличные части документа — где ещё искать поле шапки, которого нет (договор платёжки — в строках).
  const rowTables = em.properties
    .filter((p) => ROW_TYPE.test(p.type ?? ""))
    .map((p) => ({
      label: `поле строк табличной части ${p.name}`,
      props: new Set((entities.get(rowSetOf(p.name))?.properties ?? []).map((x) => x.name)),
      hint: (f: string) => `tables.${TABLES[p.name] ?? p.name}[].${f}`,
    }));
  // контрагент и организация — первыми (и реквизитами 1С): договор ищется среди договоров этого контрагента
  const first = (n: string) =>
    Number(["Контрагент", "Организация"].includes(HEADER_FROM[n] ?? n.replace(/_Key$/, "")));
  // Аналитика — после счетов: по счёту строки узнаётся её справочник.
  const dimensionsLast = ([a]: [string, unknown], [b]: [string, unknown]) =>
    Number(isDimension(a)) - Number(isDimension(b));
  const order = Object.entries(fields).sort((a, b) => first(b[0]) - first(a[0]) || dimensionsLast(a, b));
  for (const [name, value] of order)
    await field(
      conn,
      em,
      name,
      value,
      em.entitySet,
      header,
      HEADER_FROM_ALL,
      ctx,
      fields,
      HEADER_SYNONYMS,
      "fields",
    );
  if (ctx.unknown.length) throw unknownFields(em, em.entitySet, ctx.unknown, rowTables);
  const outTables: Record<string, Array<Record<string, Scalar>>> = {};
  const costs: NamedCosts = {};
  for (const [tname, rows] of Object.entries(tables)) {
    const ru = TABLES_FROM[tname] ?? tname;
    const rowSet = rowSetOf(ru);
    const rm = entities.get(rowSet) ?? { entitySet: rowSet, properties: [] };
    // Поле строки, которого нет: может быть реквизитом шапки или строк другой табличной части.
    const elsewhere = [
      { label: "поле шапки", props: headerProps, hint: (f: string) => `fields.${f}` },
      ...rowTables.filter((t) => t.label !== `поле строк табличной части ${ru}`),
    ];
    outTables[ru] = [];
    const columns = new Set(rm.properties.map((p) => p.name));
    const place = costAnalyticsPlacer(conn, rm as never);
    for (const [i, row] of rows.entries()) {
      const r: Record<string, Scalar> = {};
      const where = `${ru}, строка ${i + 1}`;
      const cost: NamedCost = { values: {}, keys: [] };
      for (const [name, value] of Object.entries(row).sort(dimensionsLast)) {
        const meaning = editing ? undefined : costAnalyticsName(name, columns);
        if (meaning) {
          const text =
            value && typeof value === "object" ? (referenceText(value) ?? "") : String(value ?? "");
          if (text.trim()) cost.values[meaning] = text.trim();
          cost.keys.push(name);
          continue;
        }
        if (name === "line_number" && !editing) continue;
        if (editing && (name === "line_number" || name === "LineNumber")) {
          if (
            Object.hasOwn(r, "LineNumber") ||
            !["string", "number"].includes(typeof value) ||
            !/^[1-9][0-9]*$/.test(String(value)) ||
            !Number.isSafeInteger(Number(value))
          )
            throw new InputError(ru + ": неверный или повторяющийся исходный номер строки.");
          // Только для выбора прежних колонок. В новой таблице номера идут по порядку.
          r.LineNumber = value as string | number;
          continue;
        }
        await field(conn, rm, name, value, where, r, ROW_FROM_ALL, ctx, row, ROW_SYNONYMS, ru);
      }
      if (ctx.unknown.length) throw unknownFields(rm, where, ctx.unknown, elsewhere);
      if (Object.keys(cost.values).length) {
        if (context.costs === "return") (costs[ru] ??= [])[i] = cost;
        else await placeCosts(place, r, cost.values, where, ctx.counterparty);
      }
      outTables[ru].push(r);
    }
  }
  return { fields: header, tables: outTables, ...(Object.keys(costs).length ? { costs } : {}) };
}
