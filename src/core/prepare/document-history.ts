import type { Connection } from "../../context.js";
import { activeDocuments, documentDeletion } from "../../odata/active-documents.js";
import {
  assessInvoiceServicePeriod,
  emptyServicePeriodHint,
  isCustomerInvoiceSet,
  type ServicePeriodHint,
} from "./invoice-service-period.js";
import { EMPTY_GUID, guidValue, isReferenceType } from "../../odata/guid.js";
import { KZ_UTC_OFFSET_MINUTES } from "../../odata/kz-time.js";
import { and, buildQuery, cmp, odataGuid } from "../../odata/query.js";
import { resourceForEntitySet, resourcePath } from "../registry/index.js";
import { isPaymentHistorySet } from "../payment-history.js";
import type { EntityMeta } from "../../types/odata.js";

type Row = Record<string, unknown>;

export type DocumentHistoryStatus = "found" | "none" | "insufficient_context" | "unavailable";

export interface SimilarDocument {
  id: string;
  path?: string;
  entitySet: string;
  /** Ответ содержит только непомеченные на удаление — всегда false. */
  deleted: false;
  number: string | null;
  date: string | null;
  amount: number | string | null;
  /** null — в публикации нет признака проведения, проверить нельзя. */
  posted: boolean | null;
  operation: string | null;
  /** Имя поля роли стороны, null — у вида нет стороны. */
  counterpartyRole: string | null;
  counterpartyRef: string | null;
  contractRef: string | null;
  contractRefs: string[] | null;
  basisRef: string | null;
  basisRefs: string[] | null;
  incomingNumber: string | null;
  incomingDate: string | null;
  /** Первые refs номенклатуры, полный объём — в nomenclatureCount. */
  nomenclatureRefs: string[];
  nomenclatureTruncated: boolean;
  nomenclatureCount: number;
  /** Число неперсональных строк табличных частей. */
  lineCount: number;
  /** Только количества персональных строк (зарплата и т.п.), без содержимого. */
  personalLineCounts: Record<string, number> | null;
  currencyRef: string | null;
  organizationRef: string | null;
  matchReasons: string;
  differences: string | null;
  incomplete: string[];
  /** Номер, дата, сумма, вид операции. Без секретов. */
  comparable: string;
}

export interface RelatedDraft extends SimilarDocument {
  /** Всегда false: черновик подтверждённо не проведён. */
  posted: false;
  /** Явная маркировка: только справочный пример, не переносить в черновик. */
  referenceNote: string;
}

export interface DocumentHistoryScope {
  entitySet: string;
  organizationRef: string | null;
  currencyRef: string | null;
  counterpartyRole: string | null;
  since: string | null;
  before: string | null;
  maxCandidatesPerSet: number;
  maxResults: number;
  examined: number;
  found: number;
  differingPatterns: number;
  limited: boolean;
  postedVerified: boolean;
  /** Сколько непроведённых справочных черновиков подобрано (только счета). */
  draftsFound: number;
}

export interface DocumentHistory {
  status: DocumentHistoryStatus;
  needsChoice: boolean;
  reason?: string;
  limitations?: string[];
  explanation?: string;
  scope?: DocumentHistoryScope;
}

/** Одно наблюдаемое значение: ссылка и число проведённых документов, где она встретилась. */
export interface CounterpartyEvidenceCount {
  ref: string;
  documents: number;
}

/**
 * Компактная сводка доказательств ранее использованных параметров — отдельно
 * от примеров similarDocuments и справочных черновиков relatedDrafts.
 * Только наблюдаемые значения из проведённых прошлых документов той же
 * организации и того же контрагента: договор, режим НДС, счёт учёта.
 * Это не варианты для подстановки (в fieldOptions не попадает): активность
 * и совместимость значений в справочниках отдельно не проверялись.
 * Один документ подтверждением не является, типовая ставка из карточки
 * контрагента налоговой нормой не считается — только единогласие минимум
 * двух документов при полной выборке даёт confirmed*.
 */
export interface CounterpartyEvidence {
  /** absent — нет данных именно этого контрагента; single — один документ; mixed — разнобой. */
  status: "absent" | "single" | "partial" | "confirmed" | "mixed";
  organizationRef: string;
  counterpartyRole: string | null;
  counterpartyRef: string | null;
  counterpartyText: string | null;
  currencyRef: string | null;
  operation: string | null;
  /** Число проведённых прошлых документов этой организации и стороны в выборке. */
  examined: number;
  /** false — достигнут предел выборки, unanimity может быть неполным. */
  complete: boolean;
  contracts: CounterpartyEvidenceCount[];
  confirmedContract?: string | undefined;
  vatRates: CounterpartyEvidenceCount[];
  confirmedVatRate?: string | undefined;
  vatIncluded: { included: number; excluded: number } | null;
  accounts: CounterpartyEvidenceCount[];
  confirmedAccount?: string | undefined;
  note: string;
}

export interface DocumentHistoryResult {
  similarDocuments: SimilarDocument[];
  /** Непроведённые счета того же вида — только справка, не примеры для переноса. */
  relatedDrafts: RelatedDraft[];
  counterpartyEvidence?: CounterpartyEvidence | undefined;
  documentHistory: DocumentHistory;
  /**
   * Справка о периоде услуги для счетов покупателю (только этот вид).
   * Строится только из уже полученных строк выборки, новых запросов не делает.
   * Для остальных видов ключ отсутствует. Только JSON-примитивы — TOON без потерь
   * (см. losslessToon в rest/http.ts); исходных текстов строк и сумм здесь нет.
   */
  servicePeriodHint?: ServicePeriodHint;
}

/** Небанковские документы. Банковские покрыты paymentHistory без дублирования. */
export function isDocumentHistorySet(entitySet: string): boolean {
  return entitySet.startsWith("Document_") && !isPaymentHistorySet(entitySet);
}

const perSetLimit = 50;
const defaultResults = 5;
const maxResults = 10;
const lookbackDays = 370;
const dayMs = 86_400_000;
const kzOffsetMs = KZ_UTC_OFFSET_MINUTES * 60_000;
const nomenclatureShown = 10;
/** Сколько строк одной таблицы разбираем на ссылки; считаем все строки. */
const lineScanLimit = 25;

/** Поля стороны по приоритету: первое опубликованное с guid-значением задаёт роль. */
const partyFields = [
  "Контрагент_Key",
  "Контрагент",
  "Поставщик_Key",
  "Покупатель_Key",
  "Грузополучатель_Key",
];
const contractHeaderKeys = [
  "ДоговорКонтрагента_Key",
  "Договор_Key",
  "СчетНаОплату_Key",
  "СчетНаОплатуПоставщика_Key",
  "ДокументОснование_Key",
  "СвязанныйЭСФ_Key",
  "СвязанныйАВР_Key",
  "ДоговорПоставки_Key",
  "СНТ_Key",
  "ОсновнойСчетФактура_Key",
];
/** Составные реквизиты шапки: ссылка — только когда _Type указывает ссылочный тип. */
const compositeHeaderKeys = [
  "ДокументОснование",
  "Сделка",
  "СчетФактура",
  "ПлатежнаяВедомость",
  "СторнируемыйДокумент",
];
/** Чисто текстовые реквизиты-основания: точное совпадение, в вывод не идут. */
const basisTextKeys = [
  "Основание",
  "ПринятоОт",
  "Выдать",
  "НаПолучениеОт",
  "ПоДокументу",
  "НомерВходящегоДокумента",
  "ДокументПодтверждающийПоставкуНомер",
  "НомерДокументаГЗ",
  "ДоверенностьНомер",
];
const contractLineKeys = ["Договор_Key", "ДоговорКонтрагента_Key"];
const basisLineKeys = [
  "ДокументОснование_Key",
  "ДокументОснование",
  "Документ",
  "Сделка",
  "СчетНаОплату_Key",
  "СчетНаОплату",
];
const nomenclatureLineKeys = ["Номенклатура_Key", "ОсновноеСредство_Key", "НематериальныйАктив_Key"];
/** Номенклатура шапки: есть только у комплектации (собираемое изделие). */
const nomenclatureHeaderKeys = ["Номенклатура_Key", "ОсновноеСредство_Key", "НематериальныйАктив_Key"];
/**
 * Виды, для которых непроведённые документы подбираются отдельно как справка:
 * счета на оплату не делают проводок, поэтому живьём почти все не проведены.
 * Только документированные имена: оба счёта и алиасы из mapping/resources.
 */
const draftEligibleSets = new Set([
  "Document_СчетНаОплатуПокупателю",
  "Document_СчетПокупателю",
  "Document_СчетНаОплатуПокупателя",
  "Document_СчетНаОплатуПоставщика",
]);
const draftReferenceNote =
  "Непроведённый счёт: только справочный пример заполнения, проводок не даёт — " +
  "реквизиты из него не переносятся, проводить его нельзя.";
const extraSignalKeys: Readonly<Record<string, string>> = {
  Склад_Key: "склад",
  Касса_Key: "касса",
  ПодразделениеОрганизации_Key: "подразделение",
  СтруктурноеПодразделение_Key: "структурное подразделение",
  СтруктурноеПодразделениеОтправитель_Key: "подразделение-отправитель",
  СтруктурноеПодразделениеПолучатель_Key: "подразделение-получатель",
  ТипЦен_Key: "тип цен",
  СтатьяДвиженияДенежныхСредств_Key: "статья ДДС",
  ВидРасчета_Key: "вид расчёта",
  СпособОтраженияВБухучете_Key: "способ отражения в учёте",
  СпособОтраженияВБухучетеНУ_Key: "способ отражения в учёте НУ",
  ТиповаяОперация_Key: "типовая операция",
  СтавкаНДС_Key: "ставка НДС",
};
/** Таблицы с персональными строками: только количества, содержимое не читается. */
const personalTables = new Set([
  "Начисления",
  "ОсновныеНачисления",
  "Зарплата",
  "ИсчисленныйИПН",
  "ИсчисленныйОПВ",
  "ИсчисленныйСН",
  "ИсчисленныеСО",
  "ИсчисленныйОППВ",
  "ИсчисленныеООСМС",
  "ИсчисленныйОПВР",
  "Удержания",
  "НалоговыеВычеты",
  "ВычетыИПН",
  "СоциальныеОтчисления",
  "ПенсионныеВзносы",
  "СведенияОДоходах",
  "ОтражениеВУчете",
  "РаботникиОрганизации",
  "ФизическиеЛица",
  "ИнвентаризационнаяКомиссия",
  "ВыплатаЗаработнойПлаты",
  "ВыдачаВПодотчет",
  "ВыплатаПоИсполнительнымЛистам",
  "ПеречислениеЗаработнойПлаты",
  "ВозвратЗаработнойПлаты",
  "ПеречислениеПенсионныхВзносов",
  "ПеречислениеСоциальныхОтчислений",
  "ПеречислениеЕдиныхПлатежей",
  "ВозвратПенсионныхВзносов",
  "ВозвратСоциальныхОтчислений",
  "ВозвратЕдиногоПлатежа",
  "ВозвратПрочихВыплат",
]);
/** Служебные и чистые списки: ни ссылок, ни количеств. */
const skippedTables = new Set([
  "Ошибки",
  "ЗапрашиваемыеПараметры",
  "СписокСчетов",
  "СписокОрганизаций",
  "КурсыВалют",
]);
const currencyKeys = ["ВалютаДокумента_Key", "Валюта_Key"];
const amountKeys = ["СуммаДокумента", "СуммаОперации", "ИтогоСтоимостьСУчетомКосвенныхНалогов"];

const asRow = (value: unknown): Row | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;

const refOf = (value: unknown): string | null => {
  const guid = guidValue(value);
  return guid && guid !== EMPTY_GUID ? guid : null;
};

const textOf = (value: unknown): string | null =>
  (typeof value === "string" || typeof value === "number") && String(value).trim()
    ? String(value).trim()
    : null;

const numOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** Тип варианта составного реквизита без префикса пространства имён. */
const variantType = (row: Row, field: string): string | null => {
  const raw = row[`${field}_Type`];
  if (typeof raw !== "string" || !raw.trim()) return null;
  return raw.trim().replace(/^StandardODATA\./, "");
};

/** Ссылка из составного поля — только при ссылочном _Type; без _Type — по форме значения. */
const compositeRef = (row: Row, field: string): string | null => {
  const type = variantType(row, field);
  if (type !== null && !isReferenceType(type)) return null;
  return refOf(row[field]);
};

/** Текст из составного поля — не для ссылочного варианта; в вывод не идёт. */
const compositeText = (row: Row, field: string): string | null => {
  const type = variantType(row, field);
  if (type !== null && isReferenceType(type)) return null;
  return textOf(row[field]);
};

function moment(value: unknown): number | undefined {
  if (typeof value !== "string") return;
  const full = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2}))?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
    value.trim(),
  );
  if (!full) return;
  const [, day, hm = "00:00", seconds = "00", fraction = "", zone] = full;
  const calendar = new Date(day + "T00:00:00Z");
  if (
    !Number.isFinite(calendar.getTime()) ||
    calendar.toISOString().slice(0, 10) !== day ||
    day! < "1900-01-01"
  )
    return;
  const time = Date.parse(`${day}T${hm}:${seconds}${fraction}${zone ?? "+05:00"}`);
  return Number.isFinite(time) ? time : undefined;
}

const stamp = (time: number): string => new Date(time + kzOffsetMs).toISOString().slice(0, 19);

function dateLiteral(time: number, type: string): string {
  return type === "Edm.DateTimeOffset"
    ? `datetimeoffset'${new Date(time).toISOString()}'`
    : `datetime'${stamp(time)}'`;
}

interface Published {
  names: Set<string>;
  collections: Set<string>;
  dateType: string;
  posted: boolean;
  currency: string | null;
}

function published(entity: EntityMeta | undefined): Published | undefined {
  if (!entity) return;
  const props = new Map(entity.properties.map((p) => [p.name, p.type]));
  const dateType = props.get("Date");
  if (
    props.get("Ref_Key") !== "Edm.Guid" ||
    props.get("Организация_Key") !== "Edm.Guid" ||
    (dateType !== "Edm.DateTime" && dateType !== "Edm.DateTimeOffset") ||
    props.get("DeletionMark") !== "Edm.Boolean"
  )
    return;
  const names = new Set(entity.properties.map((p) => p.name));
  const collections = new Set(
    entity.properties
      .filter((p) => typeof p.type === "string" && p.type.startsWith("Collection("))
      .map((p) => p.name),
  );
  return {
    names,
    collections,
    dateType: dateType!,
    posted: props.get("Posted") === "Edm.Boolean",
    currency: currencyKeys.find((key) => props.get(key) === "Edm.Guid") ?? null,
  };
}

interface Fact {
  operation: string | null;
  party: Array<{ field: string; ref: string | null; text: string | null }>;
  contracts: string[];
  bases: string[];
  basisTexts: string[];
  incomingNumber: string | null;
  incomingDate: string | null;
  nomenclature: string[];
  extras: Array<{ field: string; value: string }>;
  period: string | null;
}

const rowList = (value: unknown): Row[] =>
  Array.isArray(value) ? value.map(asRow).filter((r): r is Row => !!r) : [];

const personalLine = (line: Row): boolean =>
  refOf(line["ФизЛицо_Key"]) !== null ||
  refOf(line["Физлицо_Key"]) !== null ||
  refOf(line["Сотрудник_Key"]) !== null;

/** Ссылки и количества строк: персональные таблицы — только количества, списки пропускаем. */
function collectLines(
  row: Row,
  pub: Published | undefined,
): Pick<Described, "contracts" | "bases" | "nomenclature" | "lineCount" | "personal"> {
  const contracts: string[] = [];
  const bases: string[] = [];
  const nomenclature: string[] = [];
  let lineCount = 0;
  const personal: Record<string, number> = {};
  const own = (name: string): boolean => !pub || pub.collections.has(name) || Array.isArray(row[name]);
  for (const [name, value] of Object.entries(row)) {
    if (!Array.isArray(value) || name === "tables" || !own(name)) continue;
    if (skippedTables.has(name)) continue;
    const lines = rowList(value);
    if (!lines.length) continue;
    if (personalTables.has(name) || lines.some(personalLine)) {
      personal[name] = lines.length;
      continue;
    }
    lineCount += lines.length;
    const head = lines.slice(0, lineScanLimit);
    if (name === "ДокументыОснования") {
      for (const line of head) {
        const r = refOf(line["ДокументОснование_Key"]) ?? compositeRef(line, "ДокументОснование");
        if (r) bases.push(r);
        const t = compositeText(line, "ДокументОснование");
        if (!r && t) bases.push(`text:${t}`);
      }
      continue;
    }
    for (const line of head) {
      for (const key of contractLineKeys) {
        const r = refOf(line[key]);
        if (r) contracts.push(r);
      }
      for (const key of basisLineKeys) {
        if (key.endsWith("_Key")) {
          const r = refOf(line[key]);
          if (r) bases.push(r);
          continue;
        }
        const r = compositeRef(line, key);
        if (r) bases.push(r);
        else {
          const t = compositeText(line, key);
          if (t) bases.push(`text:${t}`);
        }
      }
      for (const key of nomenclatureLineKeys) {
        const r = refOf(line[key]);
        if (r) nomenclature.push(r);
      }
      // Строки ЭСФ ссылаются на товар составным полем Товар/Товар_Type.
      const goods = compositeRef(line, "Товар");
      if (goods) nomenclature.push(goods);
    }
  }
  return {
    contracts: [...new Set(contracts)].sort(),
    bases: [...new Set(bases)].sort(),
    nomenclature: [...new Set(nomenclature)].sort(),
    lineCount,
    personal,
  };
}

interface Described extends Fact {
  lineCount: number;
  personal: Record<string, number>;
}

function describe(row: Row, pub: Published | undefined): Described {
  const has = (name: string): boolean => !pub || pub.names.has(name) || pub.collections.has(name);
  const lines = collectLines(row, pub);
  const party: Described["party"] = [];
  for (const field of partyFields) {
    if (!has(field)) continue;
    const raw = row[field];
    if (field.endsWith("_Key")) {
      const ref = refOf(raw);
      if (ref) party.push({ field, ref, text: null });
      continue;
    }
    const ref = compositeRef(row, field);
    const text = ref ? null : compositeText(row, field);
    if (ref || text) party.push({ field, ref, text });
  }
  const contracts = [...lines.contracts];
  for (const key of contractHeaderKeys) {
    if (!has(key)) continue;
    const r = refOf(row[key]);
    if (r) contracts.push(r);
  }
  const bases = [...lines.bases];
  const basisTexts: string[] = [];
  for (const key of compositeHeaderKeys) {
    if (!has(key)) continue;
    const r = compositeRef(row, key);
    if (r) bases.push(r);
    else {
      const t = compositeText(row, key);
      if (t) basisTexts.push(t);
    }
  }
  for (const key of basisTextKeys) {
    if (!has(key)) continue;
    const t = textOf(row[key]);
    if (t) basisTexts.push(t);
  }
  const extras: Described["extras"] = [];
  for (const field of Object.keys(extraSignalKeys)) {
    if (!has(field)) continue;
    const r = refOf(row[field]);
    if (r) extras.push({ field, value: r });
  }
  const nomenclature = [...lines.nomenclature];
  for (const key of nomenclatureHeaderKeys) {
    if (!has(key)) continue;
    const r = refOf(row[key]);
    if (r && !nomenclature.includes(r)) nomenclature.push(r);
  }
  return {
    operation: has("ВидОперации") ? textOf(row["ВидОперации"]) : null,
    party,
    contracts: [...new Set(contracts)].sort(),
    bases: [...new Set(bases)].sort(),
    basisTexts: [...new Set(basisTexts)].sort(),
    incomingNumber: has("НомерВходящегоДокумента") ? textOf(row["НомерВходящегоДокумента"]) : null,
    incomingDate: has("ДатаВходящегоДокумента") ? textOf(row["ДатаВходящегоДокумента"]) : null,
    nomenclature: [...new Set(nomenclature)].sort(),
    extras,
    period: has("ПериодРегистрации") ? textOf(row["ПериодРегистрации"]) : null,
    lineCount: lines.lineCount,
    personal: lines.personal,
  };
}

function hasContext(fact: Described): boolean {
  return !!(
    fact.party.length ||
    fact.contracts.length ||
    fact.bases.length ||
    fact.basisTexts.length ||
    fact.incomingNumber ||
    fact.nomenclature.length ||
    fact.operation ||
    fact.extras.length
  );
}

const sameDay = (a: string, b: string): boolean => {
  if (a === b) return true;
  const ta = moment(a);
  const tb = moment(b);
  return ta !== undefined && ta === tb;
};

interface Match {
  score: number;
  matchReasons: string[];
  differences: string[];
  incomplete: string[];
  pattern: string;
}

/** Точная сторона: те же поля роли с теми же ссылками или текстами. */
function sameParty(source: Described, candidate: Described): boolean {
  for (const need of source.party) {
    const got = candidate.party.find((p) => p.field === need.field);
    if (!got) return false;
    if (need.ref ? got.ref !== need.ref : got.text !== need.text) return false;
  }
  return true;
}

/** ВидОперации исключает только при явном расхождении с обеих сторон. */
function sameOperation(source: Described, candidate: Described): boolean {
  return !(source.operation && candidate.operation && source.operation !== candidate.operation);
}

/** ВидОперации сравнивается только локально: сервер часто отвергает фильтр по нему. */
function compareDocuments(source: Described, candidate: Described): Match | undefined {
  if (!sameParty(source, candidate)) return;
  if (!sameOperation(source, candidate)) return;
  if (source.contracts.length && !source.contracts.some((v) => candidate.contracts.includes(v))) return;
  if (source.bases.length && !source.bases.some((v) => candidate.bases.includes(v))) return;
  if (source.nomenclature.length && !source.nomenclature.some((v) => candidate.nomenclature.includes(v)))
    return;
  if (source.incomingNumber) {
    if (!candidate.incomingNumber || candidate.incomingNumber !== source.incomingNumber) return;
    if (
      source.incomingDate &&
      candidate.incomingDate &&
      !sameDay(source.incomingDate, candidate.incomingDate)
    )
      return;
  }

  let score = 0;
  const matchReasons: string[] = [];
  const differences: string[] = [];
  const incomplete: string[] = [];
  const hit = (ok: boolean, weight: number, label: string): void => {
    if (ok) {
      score += weight;
      matchReasons.push(label);
    }
  };

  hit(source.party.length > 0, 5, "Та же сторона");
  hit(!!(source.operation && source.operation === candidate.operation), 3, "Тот же вид операции");
  hit(
    source.contracts.some((v) => candidate.contracts.includes(v)),
    9,
    "Совпадает договор или счёт-основание",
  );
  hit(
    source.bases.some((v) => candidate.bases.includes(v)),
    10,
    "Совпадает документ-основание",
  );
  hit(
    source.basisTexts.some((v) => candidate.basisTexts.includes(v)),
    4,
    "Совпадает основание по тексту",
  );
  hit(
    !!(source.incomingNumber && source.incomingNumber === candidate.incomingNumber),
    7,
    "Совпадает номер входящего документа",
  );
  const commonItems = source.nomenclature.filter((v) => candidate.nomenclature.includes(v));
  hit(commonItems.length > 0, 6, "Совпадает номенклатура");
  hit(
    source.nomenclature.length > 0 &&
      source.nomenclature.length === candidate.nomenclature.length &&
      commonItems.length === source.nomenclature.length,
    2,
    "Тот же состав номенклатуры",
  );
  for (const extra of source.extras) {
    const got = candidate.extras.find((e) => e.field === extra.field);
    if (got && got.value === extra.value) {
      score += 2;
      matchReasons.push(`Совпадает: ${extraSignalKeys[extra.field]}`);
    }
  }
  hit(!!(source.period && source.period === candidate.period), 1, "Тот же период");

  const extraContracts = candidate.contracts.filter((v) => !source.contracts.includes(v));
  if (source.contracts.length && extraContracts.length)
    differences.push("Другой состав договоров или счетов-оснований");
  if (!source.contracts.length && candidate.contracts.length)
    incomplete.push("В примере есть договор, в источнике нет — договор не переносится автоматически");
  const extraBases = candidate.bases.filter((v) => !source.bases.includes(v));
  if (source.bases.length && extraBases.length) differences.push("Другой состав оснований");
  if (
    source.nomenclature.length &&
    (commonItems.length !== source.nomenclature.length ||
      candidate.nomenclature.length !== source.nomenclature.length)
  )
    differences.push(`Другой состав номенклатуры (в примере позиций: ${candidate.nomenclature.length})`);
  if (!source.nomenclature.length && !candidate.nomenclature.length)
    incomplete.push("Нет строк номенклатуры — состав проверьте по первичке");
  if (!source.contracts.length && !source.bases.length && !source.incomingNumber)
    incomplete.push("Нет договора и основания — способ учёта уточните у бухгалтера");
  for (const extra of source.extras) {
    const got = candidate.extras.find((e) => e.field === extra.field);
    if (got && got.value !== extra.value)
      differences.push(`Другое значение: ${extraSignalKeys[extra.field]}`);
  }
  if (source.period && candidate.period && source.period !== candidate.period)
    differences.push("Другой период");

  return {
    score,
    matchReasons,
    differences,
    incomplete,
    pattern: JSON.stringify([
      candidate.operation,
      candidate.contracts,
      candidate.bases,
      candidate.nomenclature,
      candidate.extras,
    ]),
  };
}

function comparableOf(row: Row, operation: string | null): string {
  const parts = [
    typeof row["Number"] === "string" && row["Number"].trim() ? `№ ${row["Number"].trim()}` : null,
    typeof row["Date"] === "string" ? String(row["Date"]).slice(0, 10) : null,
    numOf(row["СуммаДокумента"]) ??
      numOf(row["СуммаОперации"]) ??
      numOf(row["ИтогоСтоимостьСУчетомКосвенныхНалогов"]) ??
      textOf(row["СуммаДокумента"]),
    operation,
  ].filter((v) => v !== null && v !== "");
  return parts.join(" · ") || "без номера и суммы";
}

/** Счета учёта: только реальные имена, встречающиеся в кодовой базе. */
const accountKeys = ["СчетУчетаБУ_Key", "СчетДоходовБУ_Key", "СчетДоходовНУ_Key"];

/** Ссылки из уже загруженных строк таблиц: персональные и служебные таблицы не читаются. */
function loadedLineRefs(row: Row, keys: string[]): Set<string> {
  const found = new Set<string>();
  for (const [name, value] of Object.entries(row)) {
    if (!Array.isArray(value) || name === "tables" || skippedTables.has(name) || personalTables.has(name))
      continue;
    for (const line of rowList(value)) {
      for (const key of keys) {
        const ref = refOf(line[key]);
        if (ref) found.add(ref);
      }
    }
  }
  return found;
}

interface ScopedEvidenceDoc {
  row: Row;
  fact: Described;
}

/** Подсчёт документов по значениям: документ голосует за значение один раз. */
function tallyEvidence(lists: string[][]): CounterpartyEvidenceCount[] {
  const documents = new Map<string, number>();
  for (const list of lists)
    for (const ref of new Set(list)) documents.set(ref, (documents.get(ref) ?? 0) + 1);
  return [...documents.entries()]
    .map(([ref, count]) => ({ ref, documents: count }))
    .sort((a, b) => b.documents - a.documents || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

/**
 * Сводка ранее использованных параметров по точной организации и стороне.
 * Только уже загруженные проведённые строки: новых запросов к 1С нет.
 * Каталожные значения не проверены на активность и совместимость —
 * это наблюдаемые факты, а не варианты для подстановки.
 */
function buildCounterpartyEvidence(args: {
  organizationRef: string;
  currencyRef: string | null;
  fact: Described;
  scoped: ScopedEvidenceDoc[];
  complete: boolean;
}): CounterpartyEvidence {
  const { organizationRef, currencyRef, fact, scoped, complete } = args;
  const role = fact.party.length ? fact.party[0]!.field : null;
  const base = {
    organizationRef,
    counterpartyRole: role,
    counterpartyRef: fact.party.length ? (fact.party[0]!.ref ?? null) : null,
    counterpartyText: fact.party.length ? (fact.party[0]!.text ?? null) : null,
    currencyRef,
    operation: fact.operation,
    examined: scoped.length,
    complete,
  };
  const noPick =
    "Только наблюдаемые значения из проведённых прошлых документов этой организации и стороны. " +
    "Не переносить автоматически: активность и совместимость значений в справочниках отдельно не проверялись, " +
    "один документ подтверждением не является.";
  if (!fact.party.length)
    return {
      ...base,
      status: "absent",
      contracts: [],
      vatRates: [],
      vatIncluded: null,
      accounts: [],
      note:
        "В источнике нет стороны — сводка именно по контрагенту невозможна. " +
        "Данные других контрагентов не подставляются. " +
        noPick,
    };
  if (!scoped.length)
    return {
      ...base,
      status: "absent",
      contracts: [],
      vatRates: [],
      vatIncluded: null,
      accounts: [],
      note:
        "Подтверждённых предыдущих значений именно этого контрагента в проверенной выборке нет — " +
        "типовые значения и данные других контрагентов не подставляются. " +
        noPick,
    };
  const contracts = tallyEvidence(scoped.map((d) => d.fact.contracts));
  const vatRates = tallyEvidence(
    scoped.map((d) => {
      const header = d.fact.extras.find((e) => e.field === "СтавкаНДС_Key")?.value;
      return [...(header ? [header] : []), ...loadedLineRefs(d.row, ["СтавкаНДС_Key"])];
    }),
  );
  const accounts = tallyEvidence(
    scoped.map((d) => {
      const header: string[] = [];
      for (const key of accountKeys) {
        const ref = refOf(d.row[key]);
        if (ref) header.push(ref);
      }
      return [...header, ...loadedLineRefs(d.row, accountKeys)];
    }),
  );
  let included = 0;
  let excluded = 0;
  for (const d of scoped) {
    if (d.row["СуммаВключаетНДС"] === true) included++;
    else if (d.row["СуммаВключаетНДС"] === false) excluded++;
  }
  const confirm = (values: CounterpartyEvidenceCount[]): string | undefined =>
    complete && scoped.length >= 2 && values.length === 1 && (values[0]?.documents ?? 0) >= 2
      ? values[0]!.ref
      : undefined;
  const confirmedContract = confirm(contracts);
  const confirmedVatRate = confirm(vatRates);
  const confirmedAccount = confirm(accounts);
  const mixed =
    contracts.length > 1 || vatRates.length > 1 || accounts.length > 1 || (included > 0 && excluded > 0);
  const populated = contracts.length + vatRates.length + accounts.length + (included + excluded > 0 ? 1 : 0);
  const status: CounterpartyEvidence["status"] =
    scoped.length < 2
      ? "single"
      : mixed
        ? "mixed"
        : !complete
          ? "partial"
          : populated
            ? "confirmed"
            : "partial";
  const note =
    status === "single"
      ? "Значение встретилось один раз — для автоподстановки недостаточно, нужно подтверждение вторым документом. " +
        noPick
      : status === "mixed"
        ? "Предыдущие документы расходятся в значениях — выбор за бухгалтером, автоподстановка запрещена. " +
          noPick
        : status === "partial"
          ? "Выборка неполна или значения единичны — подтверждённых норм нет. " + noPick
          : "Предыдущие документы единогласны — значения подтверждены историей, но перед использованием " +
            "проверьте активность и совместимость в справочниках. " +
            noPick;
  return {
    ...base,
    status,
    contracts,
    ...(confirmedContract ? { confirmedContract } : {}),
    vatRates,
    ...(confirmedVatRate ? { confirmedVatRate } : {}),
    vatIncluded: included + excluded > 0 ? { included, excluded } : null,
    accounts,
    ...(confirmedAccount ? { confirmedAccount } : {}),
    note,
  };
}

/** Поля области поиска: расхождение слоёв источника — противоречивый черновик. */
const scopeKeys = [
  "Ref_Key",
  "Date",
  "Организация_Key",
  "ВалютаДокумента_Key",
  "Валюта_Key",
  "Контрагент_Key",
  "Контрагент",
  "Поставщик_Key",
  "Покупатель_Key",
  "ДоговорКонтрагента_Key",
  "Договор_Key",
  "ВидОперации",
];

function layerConflicts(layers: Row[]): string[] {
  const bad: string[] = [];
  for (const key of scopeKeys) {
    const values = layers.map((layer) => layer[key]).filter((v) => v !== undefined && v !== null && v !== "");
    const normalized = values.map((v) =>
      key.endsWith("_Key") ? (guidValue(v) ?? `text:${String(v).trim()}`) : String(v).trim(),
    );
    if (new Set(normalized).size > 1) bad.push(key);
  }
  return bad;
}

/**
 * Похожие небанковские документы для create/patch/copy и одиночного чтения.
 * Источник — уже разрешённые имена реквизитов шапки и таблиц в формате OData.
 * Только чтение: один запрос коллекции на вид, для счетов без проведённых —
 * второй запрос непроведённых как справки (relatedDrafts). Для банковских видов
 * возвращает undefined (см. paymentHistory).
 */
export async function documentHistory(
  conn: Connection,
  entitySet: string,
  source: Record<string, unknown>,
  limit?: number,
): Promise<DocumentHistoryResult | undefined> {
  if (!isDocumentHistorySet(entitySet)) return undefined;
  const max = Math.min(Math.max(Math.trunc(limit ?? defaultResults), 1), maxResults);
  const layers = [source, asRow(source["fields"]) ?? {}, asRow(source["attributes"]) ?? {}];
  const row: Row = Object.assign({}, ...layers);
  const tables = asRow(source["tables"]);
  if (tables) for (const [k, v] of Object.entries(tables)) row[k] ??= v;

  const organizationRef = refOf(row["Организация_Key"]);
  const sourceRef = refOf(row["Ref_Key"]);
  const before = moment(row["Date"]);
  const since = before === undefined ? undefined : before - lookbackDays * dayMs;
  const scope: DocumentHistoryScope = {
    entitySet,
    organizationRef,
    currencyRef: null,
    counterpartyRole: null,
    since: since === undefined ? null : stamp(since),
    before: before === undefined ? null : stamp(before),
    maxCandidatesPerSet: perSetLimit,
    maxResults: max,
    examined: 0,
    found: 0,
    differingPatterns: 0,
    limited: false,
    postedVerified: false,
    draftsFound: 0,
  };
  // Сводка строится только из загруженной выборки: ранние отказы уходят без неё.
  const evidenceHolder: { value?: CounterpartyEvidence | undefined } = {};
  const fail = (
    status: DocumentHistoryStatus,
    reason: string,
    extra?: Partial<DocumentHistory>,
  ): DocumentHistoryResult => ({
    similarDocuments: [],
    relatedDrafts: [],
    ...(evidenceHolder.value ? { counterpartyEvidence: evidenceHolder.value } : {}),
    documentHistory: {
      status,
      needsChoice: status !== "none",
      reason,
      scope,
      ...extra,
    },
    // Ранний отказ: истории нет, но для счетов покупателю отдаём явный статус
    // справки вместо гипотезы. Новых запросов здесь нет.
    ...(isCustomerInvoiceSet(entitySet)
      ? {
          servicePeriodHint: emptyServicePeriodHint(
            status === "none" ? "no_evidence" : "insufficient_context",
            reason,
          ),
        }
      : {}),
  });
  /** Единственная услуга источника по его строкам «Услуги», null — нет или несколько. */
  const sourceService = ((): string | null => {
    const lines = row["Услуги"];
    if (!Array.isArray(lines)) return null;
    const refs = new Set<string>();
    for (const line of lines) {
      const lineRow = asRow(line);
      const ref = refOf(lineRow?.["Номенклатура_Key"]);
      if (ref) refs.add(ref);
    }
    return refs.size === 1 ? [...refs][0]! : null;
  })();
  /** Полная справка по уже загруженным строкам: только память, без новых запросов. */
  const assessHint = (
    fact: Described | undefined,
    servicesPublished: boolean,
    postedRows: Row[],
    draftRows: Row[],
  ): ServicePeriodHint | undefined => {
    if (!isCustomerInvoiceSet(entitySet)) return undefined;
    return assessInvoiceServicePeriod({
      entitySet,
      sourceDate: typeof row["Date"] === "string" ? row["Date"] : null,
      sourceContract: fact && fact.contracts.length === 1 ? fact.contracts[0]! : null,
      sourceService,
      servicesPublished,
      posted: postedRows,
      drafts: draftRows,
    });
  };

  if (documentDeletion(row) === true)
    return fail("none", "Источник помечен на удаление — примеры не подбираются.");
  const conflicts = layerConflicts(layers);
  if (conflicts.length)
    return fail(
      "insufficient_context",
      `Источник противоречивый: поле ${conflicts.join(", ")} различается в слоях черновика.`,
    );
  if (!organizationRef || before === undefined || since === undefined)
    return fail(
      "insufficient_context",
      "Нужны организация и дата документа, чтобы ограничить поиск своей базой и прошлым периодом.",
    );

  let meta;
  try {
    meta = await conn.getMetadata();
  } catch {
    return fail("unavailable", "Не удалось прочитать метаданные базы для проверки публикации вида.");
  }
  const pub = published(meta.entities.get(entitySet));
  if (!pub)
    return fail(
      "unavailable",
      "В публикации нет обязательных полей вида (организация, дата, признак удаления).",
    );
  scope.postedVerified = pub.posted;

  const currencyRef = pub.currency ? refOf(row[pub.currency]) : null;
  scope.currencyRef = currencyRef;
  if (pub.currency && !currencyRef)
    return fail(
      "insufficient_context",
      "Вид публикует валюту, но в источнике её нет — без неё область поиска нестрогая.",
    );
  const currencyConflict = currencyKeys.filter((key) => pub.names.has(key)).map((key) => refOf(row[key]));
  if (new Set(currencyConflict.filter((v) => v !== null)).size > 1)
    return fail(
      "insufficient_context",
      "В источнике разные валюты — область поиска неопределима, примеры не подбираются.",
    );

  const fact = describe(row, pub);
  scope.counterpartyRole = fact.party.length ? fact.party[0]!.field : null;
  if (!hasContext(fact))
    return fail(
      "insufficient_context",
      "Для сравнения нужны сторона, договор, основание, номенклатура или вид операции.",
    );

  const headerFields = [
    "Number",
    "ВидОперации",
    ...nomenclatureHeaderKeys,
    ...partyFields,
    ...contractHeaderKeys,
    ...compositeHeaderKeys,
    ...basisTextKeys,
    "НомерВходящегоДокумента",
    "ДатаВходящегоДокумента",
    "ПериодРегистрации",
    ...Object.keys(extraSignalKeys),
  ].filter((key) => pub.names.has(key));
  const select = [
    ...new Set([
      "Ref_Key",
      "Date",
      ...(pub.posted ? ["Posted"] : []),
      "DeletionMark",
      "Организация_Key",
      ...(pub.currency ? [pub.currency] : []),
      ...headerFields,
      ...headerFields.map((key) => `${key}_Type`).filter((key) => pub.names.has(key)),
      ...amountKeys.filter((key) => pub.names.has(key)),
      ...[...pub.collections].filter((key) => !skippedTables.has(key)),
    ]),
  ];
  const limitations = [
    "Найденные документы — только примеры заполнения. Они не доказывают повтор, реквизиты из них не переносятся автоматически — каждое поле согласуйте отдельно.",
    "Поиск — только этот вид документов, только своя организация, только даты раньше источника.",
  ];
  if (!pub.posted) limitations.push("В публикации нет признака проведения — проведение не проверялось.");
  if (!pub.currency) limitations.push("Вид не публикует валюту — область по валюте не применялась.");
  if ([...pub.collections].some((key) => personalTables.has(key)))
    limitations.push("Строки с персональными данными (зарплата, сотрудники) не читались и не сравнивались.");

  const partyFilters = fact.party.flatMap((p) =>
    p.ref && pub.names.has(p.field) ? [cmp(p.field, "eq", odataGuid(p.ref))] : [],
  );
  // Путь читаемый (кириллица и пробелы как есть): реальный клиент всё равно
  // нормализует его через new URL (пробел — %20, кириллица — UTF-8), а проверяющим
  // видно, что область держится на своей организации и стороне.
  const samplePath = (unposted: boolean): string =>
    entitySet +
    decodeURIComponent(
      buildQuery({
        select,
        filter: and(
          cmp("Организация_Key", "eq", odataGuid(organizationRef)),
          ...(pub.currency && currencyRef ? [cmp(pub.currency, "eq", odataGuid(currencyRef))] : []),
          ...(pub.posted ? [cmp("Posted", "eq", unposted ? "false" : "true")] : []),
          cmp("DeletionMark", "eq", "false"),
          cmp("Date", "lt", dateLiteral(before, pub.dateType)),
          cmp("Date", "ge", dateLiteral(since, pub.dateType)),
          ...partyFilters,
        ),
        orderby: "Date desc",
        top: perSetLimit,
      }),
    );
  interface Candidate {
    row: Row;
    fact: Described;
    match: Match;
    id: string;
    when: number;
  }
  /** Общая проверка строк выборки: свои, прошлые, неподтверждённые и неподходящие отсекаются. */
  const scan = (
    values: unknown[],
    unposted: boolean,
  ): { list: Candidate[]; scoped: ScopedEvidenceDoc[]; rejected: number; malformed: number } => {
    const active = new Set(
      activeDocuments(values.filter((v): v is Row => asRow(v) !== undefined)).map((r) => refOf(r["Ref_Key"])),
    );
    let rejected = 0;
    let malformed = 0;
    const seen = new Set<string>();
    const list: Candidate[] = [];
    const scoped: ScopedEvidenceDoc[] = [];
    for (const value of values.slice(0, perSetLimit)) {
      const doc = asRow(value);
      const id = refOf(doc?.["Ref_Key"]);
      const when = moment(doc?.["Date"]);
      if (!doc || !id || when === undefined) {
        malformed++;
        rejected++;
        continue;
      }
      if (
        seen.has(id) ||
        id === sourceRef ||
        when >= before ||
        when < since ||
        refOf(doc["Организация_Key"]) !== organizationRef ||
        (pub.currency && currencyRef && refOf(doc[pub.currency]) !== currencyRef) ||
        (pub.posted && doc["Posted"] !== !unposted) ||
        !active.has(id)
      ) {
        rejected++;
        continue;
      }
      seen.add(id);
      const cand = describe(doc, pub);
      // Сводка по контрагенту: только проведённые, только точная сторона
      // и operation без расхождений — договор и номенклатура здесь не фильтруют.
      if (!unposted && fact.party.length && sameParty(fact, cand) && sameOperation(fact, cand))
        scoped.push({ row: doc, fact: cand });
      const match = compareDocuments(fact, cand);
      if (!match) {
        rejected++;
        continue;
      }
      list.push({ row: doc, fact: cand, match, id, when });
    }
    return { list, scoped, rejected, malformed };
  };
  const toSimilar = ({ row: doc, fact: cand, match, id }: Candidate): SimilarDocument => {
    const shown = cand.nomenclature.slice(0, nomenclatureShown);
    const amount =
      numOf(doc["СуммаДокумента"]) ??
      numOf(doc["СуммаОперации"]) ??
      numOf(doc["ИтогоСтоимостьСУчетомКосвенныхНалогов"]) ??
      textOf(doc["СуммаДокумента"]);
    const basisLinks = cand.bases.filter((b) => !b.startsWith("text:"));
    const route = resourceForEntitySet(entitySet);
    return {
      id,
      ...(route?.methods.includes("get") ? { path: resourcePath(route) + "/" + id } : {}),
      entitySet,
      deleted: false,
      number: textOf(doc["Number"]),
      date: textOf(doc["Date"]),
      amount,
      posted: pub.posted ? doc["Posted"] === true : null,
      operation: cand.operation,
      counterpartyRole: cand.party.length ? cand.party[0]!.field : null,
      counterpartyRef: cand.party.length ? (cand.party[0]!.ref ?? null) : null,
      contractRef: cand.contracts.length === 1 ? cand.contracts[0]! : null,
      contractRefs: cand.contracts.length > 1 ? cand.contracts : null,
      basisRef: basisLinks.length === 1 ? basisLinks[0]! : null,
      basisRefs: basisLinks.length > 1 ? basisLinks : null,
      incomingNumber: cand.incomingNumber,
      incomingDate: cand.incomingDate,
      nomenclatureRefs: shown,
      nomenclatureTruncated: cand.nomenclature.length > shown.length,
      nomenclatureCount: cand.nomenclature.length,
      lineCount: cand.lineCount,
      personalLineCounts: Object.keys(cand.personal).length ? cand.personal : null,
      currencyRef: pub.currency ? refOf(doc[pub.currency]) : null,
      organizationRef: refOf(doc["Организация_Key"]),
      matchReasons: match.matchReasons.join(" · ") || "Совпадение по области поиска",
      differences: match.differences.length ? match.differences.join(" · ") : null,
      incomplete: match.incomplete,
      comparable: comparableOf(doc, cand.operation),
    };
  };
  /**
   * Непроведённые счета — только справка при пустых проведённых. Сомнение — отказ.
   * Возвращает и сырые строки: справка о периоде услуги строится из них же,
   * без новых запросов.
   */
  const loadDrafts = async (): Promise<{
    drafts: RelatedDraft[];
    rows: Row[];
  }> => {
    let draftPage;
    try {
      draftPage = await conn.client.getCollection(samplePath(true));
    } catch {
      return { drafts: [], rows: [] };
    }
    if (!Array.isArray(draftPage?.value)) return { drafts: [], rows: [] };
    const list = scan(draftPage.value, true)
      .list.sort((a, b) => b.match.score - a.match.score || b.when - a.when || a.id.localeCompare(b.id))
      .slice(0, max);
    return {
      drafts: list.map((c): RelatedDraft => ({
        ...toSimilar(c),
        posted: false,
        referenceNote: draftReferenceNote,
      })),
      rows: list.map((c) => c.row),
    };
  };
  let page;
  try {
    page = await conn.client.getCollection(samplePath(false));
  } catch {
    return fail("unavailable", "Не удалось получить и проверить выборку документов в 1С.", {
      limitations,
    });
  }
  if (!Array.isArray(page?.value))
    return fail("unavailable", "Ответ 1С не является коллекцией документов.", {
      limitations,
    });

  scope.limited = !!(page["odata.nextLink"] || page["@odata.nextLink"] || page.value.length >= perSetLimit);
  const posted = scan(page.value, false);
  scope.examined = Math.min(page.value.length, perSetLimit);
  const candidates = posted.list;
  const rejected = posted.rejected;
  const malformed = posted.malformed;
  if (rejected > 0) limitations.push(`Ответ содержал ${rejected} неподходящих строк. Они исключены.`);
  if (scope.limited) limitations.push("Достигнут предел выборки. Более старые документы не проверялись.");
  scope.found = candidates.length;
  // Та же загруженная страница, без новых запросов и без обрезки до max:
  // все проведённые прошлые документы точной организации и стороны.
  evidenceHolder.value = buildCounterpartyEvidence({
    organizationRef,
    currencyRef,
    fact,
    scoped: posted.scoped,
    complete: !scope.limited,
  });

  if (!candidates.length) {
    const doubtful = (malformed > 0 && malformed >= page.value.slice(0, perSetLimit).length) || scope.limited;
    // Второй запрос — только для счетов без проведённых: те же гарантии совпадения.
    const loaded =
      !doubtful && pub.posted && draftEligibleSets.has(entitySet)
        ? await loadDrafts()
        : { drafts: [], rows: [] };
    scope.draftsFound = loaded.drafts.length;
    const hint = assessHint(fact, pub.collections.has("Услуги"), [], loaded.rows);
    if (loaded.drafts.length) {
      limitations.push(
        "Непроведённые счета (relatedDrafts) — только справочная информация: проводок они не дают, " +
          "примером для переноса реквизитов не являются — каждое поле согласуйте отдельно.",
      );
      return {
        similarDocuments: [],
        relatedDrafts: loaded.drafts,
        ...(evidenceHolder.value ? { counterpartyEvidence: evidenceHolder.value } : {}),
        documentHistory: {
          status: "none",
          needsChoice: false,
          reason:
            "Похожих проведённых документов не найдено. Рядом — непроведённые счета того же вида " +
            "только для справки: реквизиты из них не переносятся.",
          limitations,
          scope,
        },
        ...(hint ? { servicePeriodHint: hint } : {}),
      };
    }
    if (malformed > 0 && malformed >= page.value.slice(0, perSetLimit).length)
      return fail("unavailable", "Ответ 1С не похож на коллекцию документов: строки без ссылок и дат.", {
        limitations,
      });
    if (scope.limited)
      return fail(
        "insufficient_context",
        "По доступной выборке нельзя подтвердить подходящий образец. Уточните реквизиты.",
        { limitations },
      );
    return fail("none", "В проверенной выборке похожих документов не найдено.", { limitations });
  }

  candidates.sort((a, b) => b.match.score - a.match.score || b.when - a.when || a.id.localeCompare(b.id));
  const seenPatterns = new Set<string>();
  const heads: typeof candidates = [];
  const tail: typeof candidates = [];
  for (const c of candidates) {
    if (seenPatterns.has(c.match.pattern)) tail.push(c);
    else {
      seenPatterns.add(c.match.pattern);
      heads.push(c);
    }
  }
  scope.differingPatterns = seenPatterns.size;
  const chosen = [...heads, ...tail].slice(0, max);

  const similarDocuments: SimilarDocument[] = chosen.map(toSimilar);

  const needsChoice =
    scope.differingPatterns > 1 ||
    scope.limited ||
    similarDocuments.some((d) => d.incomplete.length > 0 || d.differences !== null);
  // Только проведённые строки из памяти: второго запроса ради справки нет.
  const hint = assessHint(
    fact,
    pub.collections.has("Услуги"),
    candidates.map((c) => c.row),
    [],
  );
  return {
    similarDocuments,
    relatedDrafts: [],
    ...(evidenceHolder.value ? { counterpartyEvidence: evidenceHolder.value } : {}),
    documentHistory: {
      status: "found",
      needsChoice,
      reason: needsChoice
        ? "Найдены примеры, требующие выбора способа учёта."
        : "Найдены сопоставимые документы.",
      limitations,
      explanation:
        "Это предыдущие документы для сравнения. Не включайте их суммы в итог текущего документа. " +
        "При расхождении способов учёта уточните выбор у бухгалтера.",
      scope,
    },
    ...(hint ? { servicePeriodHint: hint } : {}),
  };
}
