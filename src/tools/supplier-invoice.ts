import { activeDocuments } from "../odata/active-documents.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { CATALOGS, resolveEntity } from "../config/mapping.js";
import { InputError, ProblemError } from "../errors.js";
import {
  contractKindText,
  contractMatchTiers,
  counterpartyContracts,
  counterpartyMainContract,
  isNoNumberQuery,
  matchesContractKind,
  pickDefaultContract,
  resolveContractText,
} from "../odata/contracts.js";
import { fuzzyCandidates, normalizeName } from "../odata/fuzzy.js";
import { EMPTY_GUID, guidOf, guidValue, sameRef } from "../odata/guid.js";
import { listOrganizations, resolveOrganization, type Organization } from "../odata/orgs.js";
import { fetchAll, fetchCatalogMatches, fetchMatches } from "../odata/pagination.js";
import {
  and,
  buildQuery,
  cmp,
  contains,
  exactNameTerms,
  odataGuid,
  odataString,
  or,
  withTextFilter,
} from "../odata/query.js";
import { wrapExecution } from "../odata/write-operation-context.js";
import { kzNow } from "../odata/kz-time.js";
import { createResultSchema } from "../schemas/output.js";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import { databaseField, guard, ok } from "./_shared.js";
import { noteCallWarning, type CallWarning } from "./call-log.js";
import { catalogCandidates, type CatalogHit } from "./catalog-lookup.js";
import { codeFilterValues } from "./catalog-read.js";
import {
  contractCurrencyRef,
  currencyByRef,
  orgBankAccountsWithCurrency,
  pickBankForCurrency,
  rateForDocument,
  rateText,
  resolveCurrency,
  type CurrencyInfo,
  type OrgBankAccount,
} from "./currency-kz.js";
import { closingDate } from "./payroll-accrual.js";
import { responsibleFields } from "./payroll-vacation.js";
import { createSupplierVatEvidenceCache, supplierVatContext } from "./supplier-vat-evidence.js";
import { confirmField, createOrPreview } from "./write.js";
import { prepareDocument } from "./write-documents.js";
import { tengeRef, vatKey, vatPercent } from "./write-kz.js";

/**
 * Счёт на оплату поставщика (Казахстан, 1С:Бухгалтерия 3.0 для РК) одним вызовом. Прод за 30 дней: агент писал
 * Document_СчетНаОплатуПоставщика общим write.document.create_document и ошибался в ~40 % вызовов — английские и
 * лишние имена полей (content, vatRate, incomingNumber, sumIncludesVat…), номенклатура и контрагент по названию или
 * БИН в поле-ссылке, «Без договора» при нескольких одноимённых договорах, составной СтруктурнаяЕдиница без _Type,
 * объект {"name": …} вместо ссылки, «16%» в СтавкаНДС_Key.
 *
 * Здесь всё это делает коннектор: синонимы полей (английские, 1С-имена, обёртка fields/tables как у create_document)
 * приводятся к своим ДО проверки схемы, неизвестные поля пропускаются с предупреждением; поставщик, договор,
 * номенклатура, ставки НДС, валюта, счёт организации, склад и единица ищутся в справочниках ЭТОЙ базы; строки
 * раскладываются по «Товары» и «Услуги»; суммы и НДС считаются по ставке и признаку «Сумма включает НДС».
 * Несколько подходящих — уточнение (ready:false, choices/questions; в REST 200 needs_input); поставщик, договор,
 * номенклатура строки и счёт организации не найдены — тоже уточнение (с похожими контрагентами и позициями — лучший
 * первым с recommended, — договорами поставщика, счетами организации; нет нужного — useTool: create_counterparty,
 * create_contract, create_nomenclature). 422 с допустимыми значениями (allowedValues) — только недопустимые значения:
 * формат, суммы, неизвестные ставка (не выводится из суммы НДС), валюта, склад, единица. Сумма строки главнее цены:
 * количество × цена ≠ сумме — цена пересчитывается из суммы с предупреждением; ставка, не найденная в справочнике,
 * выводится из суммы НДС. Блокеры до записи — дата запрета изменения и счёт с тем же входящим номером
 * (allowDuplicate=true). Документ записывается НЕПРОВЕДЁННЫМ: счёт поставщика проводок не делает.
 */

export const SUPPLIER_INVOICE_TOOL = "write.purchase.create_supplier_invoice";

const SET = "Document_СчетНаОплатуПоставщика";
const COUNTERPARTIES = "Catalog_Контрагенты";
const NOMENCLATURE = "Catalog_Номенклатура";
const VAT_RATES = "Catalog_СтавкиНДС";
const WAREHOUSES = "Catalog_Склады";
const UNITS = ["Catalog_КлассификаторЕдиницИзмерения", "Catalog_ЕдиницыИзмерения"];
const SUPPLIER_KIND = "СПоставщиком";
const BANK_TYPE = "StandardODATA.Catalog_БанковскиеСчета";
/** Сколько допустимых значений отдавать в allowedValues и перечислять в тексте ошибки. */
const MAX_OPTIONS = 30;
const GUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const EMPTY_DATE = "0001-01-01";

const str = (v: unknown): string =>
  typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const ruDate = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
const money = (n: number) =>
  n.toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Для сравнения названий номенклатуры: регистр, ё/е, кавычки, знаки препинания и пробелы не важны. */
const textKey = (s: string): string =>
  s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
const words = (s: string): string[] => textKey(s).split(" ").filter(Boolean);
/** Части названия: слова и числа отдельно («250мл» → «250», «мл»). */
const parts = (s: string): string[] =>
  textKey(s)
    .replace(/(\p{N})(\p{L})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .split(" ")
    .filter(Boolean);
/** Значимые части запроса: числа и слова от 3 букв (единицы «мл», «шт», «см» не в счёт). */
const significant = (s: string): string[] => [
  ...new Set(parts(s).filter((p) => /^\p{N}+$/u.test(p) || p.length >= 3)),
];
/** Одно слово с точностью до окончания («стаканы» = «стакан», «белая» = «белые»); числа — только равные. */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  if (/\p{N}/u.test(a) || /\p{N}/u.test(b)) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i >= 3 && i >= Math.max(a.length, b.length) - 2;
}
/** Основа слова для отбора в 1С: без окончания (до двух букв), не короче трёх. */
const stem = (w: string) => w.slice(0, Math.max(3, w.length - 2));
/** Номер документа для сравнения: без «№», пробелов, регистра и ведущих нулей. */
const numberKey = (s: string): string =>
  s
    .toLowerCase()
    .replace(/№|no\.?|n\s/gi, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .replace(/^0+(?=\d)/, "");

// ─── Нормализация входа ──────────────────────────────────────────────────────────────────────────────────────────

/** Ключ для сравнения имён полей: регистр, ё/е, «_», «-», «.» и пробелы не важны («Контрагент_Key» → «контрагентkey»). */
const keyOf = (k: string): string =>
  k
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[\s_.-]/g, "");

/** Поля шапки: каноническое имя → синонимы (английские, русские, имена реквизитов 1С). */
const HEAD_ALIASES: Readonly<Record<string, readonly string[]>> = {
  database: ["db", "base", "база"],
  organization: ["organizationref", "organizationkey", "org", "company", "организация", "организацияkey"],
  supplier: [
    "counterparty",
    "counterpartyref",
    "counterpartykey",
    "counterpartyid",
    "supplierref",
    "supplierid",
    "supplierkey",
    "vendor",
    "seller",
    "контрагент",
    "контрагентkey",
    "поставщик",
    "поставщикkey",
  ],
  contract: [
    "contractref",
    "contractkey",
    "contractid",
    "договор",
    "договорkey",
    "договорконтрагента",
    "договорконтрагентаkey",
  ],
  date: ["documentdate", "docdate", "дата", "датадокумента"],
  incomingNumber: [
    "numberincoming",
    "incomingno",
    "номервходящегодокумента",
    "входящийномер",
    "номервходящего",
    "supplierinvoicenumber",
    "invoicenumber",
    "externalnumber",
    "номерсчета",
    "номерсчетапоставщика",
    "number",
    "номер",
  ],
  incomingDate: [
    "dateincoming",
    "датавходящегодокумента",
    "входящаядата",
    "датавходящего",
    "supplierinvoicedate",
    "invoicedate",
    "externaldate",
    "датасчета",
    "датасчетапоставщика",
  ],
  amountIncludesVat: [
    "sumincludesvat",
    "суммавключаетндс",
    "priceincludesvat",
    "pricesincludevat",
    "vatincluded",
    "includesvat",
    "amountincludesvat",
    "ценавключаетндс",
  ],
  applyVat: ["учитыватьндс", "withvat", "usevat", "vatapplicable"],
  currency: [
    "currencyref",
    "currencykey",
    "currencycode",
    "валюта",
    "валютаkey",
    "валютадокумента",
    "валютадокументаkey",
  ],
  bankAccount: [
    "bankaccountref",
    "bankaccountkey",
    "bankaccountnumber",
    "iban",
    "account",
    "структурнаяединица",
    "структурнаяединицаkey",
    "банковскийсчет",
    "банковскийсчетkey",
    "счетоплаты",
    "расчетныйсчет",
    "счеторганизации",
  ],
  paymentCode: ["knp", "кнп", "кодназначенияплатежа", "кодназначения", "paymentpurposecode", "purposecode"],
  comment: ["комментарий", "note", "remark"],
  warehouse: ["warehouseref", "warehousekey", "store", "склад", "складkey"],
  responsibleRef: ["responsible", "responsiblekey", "ответственный", "ответственныйkey"],
  allowDuplicate: ["allowduplicates", "forceduplicate", "ignoreduplicates", "duplicateok"],
  total: [
    "amount",
    "sum",
    "суммадокумента",
    "documentamount",
    "documenttotal",
    "invoicetotal",
    "totalamount",
    "итого",
    "сумма",
  ],
  confirm: [],
  operationId: [],
};

/** Поля строки: каноническое имя → синонимы. */
const LINE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  nomenclature: [
    "nomenclatureref",
    "nomenclaturekey",
    "item",
    "itemref",
    "product",
    "productref",
    "service",
    "name",
    "title",
    "номенклатура",
    "номенклатураkey",
    "наименование",
    "товар",
    "услуга",
  ],
  content: ["содержание", "description", "описание", "text", "текст", "comment"],
  quantity: ["qty", "count", "количество", "колво", "кол"],
  unit: ["unitref", "unitkey", "uom", "единица", "единицаизмерения", "единицаизмеренияkey", "ед", "едизм"],
  price: ["unitprice", "цена", "ценазаединицу"],
  amount: ["sum", "total", "linetotal", "сумма", "итого"],
  vatRate: ["vatrateref", "vatratekey", "ставкандс", "ставкандсkey", "ставка", "taxrate", "ндсставка"],
  vatAmount: ["vatsum", "vatvalue", "tax", "taxamount", "суммандс", "ндс"],
  kind: ["type", "вид", "тип", "section", "раздел"],
};

/** Табличные части и массивы строк: синоним → вид строк (goods | services; не задан — по номенклатуре). */
const LINE_TABLES: Readonly<Record<string, "goods" | "services" | undefined>> = {
  lines: undefined,
  items: undefined,
  rows: undefined,
  positions: undefined,
  позиции: undefined,
  строки: undefined,
  goods: "goods",
  products: "goods",
  товары: "goods",
  services: "services",
  услуги: "services",
};

/** Реквизиты 1С, которые коннектор заполняет сам: пропускаются с пояснением. */
const SERVER_FILLED: Readonly<Record<string, string>> = {
  refkey: "ссылку документа назначает коннектор",
  posted: "счёт поставщика создаётся без проведения",
  проведен: "счёт поставщика создаётся без проведения",
  deletionmark: "новый документ не помечается на удаление",
  курсвзаиморасчетов: "курс берётся из регистра «Курсы валют» 1С на дату счёта (тенге — 1)",
  кратностьвзаиморасчетов: "кратность берётся из регистра «Курсы валют» 1С (тенге — 1)",
  rate: "курс берётся из регистра «Курсы валют» 1С на дату счёта (тенге — 1)",
  автор: "автора 1С ставит сама",
  авторkey: "автора 1С ставит сама",
};

/** Служебные поля без предупреждения: тип составного поля ставит коннектор, вид документа — этот инструмент. */
const SILENT = new Set(["структурнаяединицаtype", "raw", "linenumber", "коэффициент"]);

const HEAD_INDEX = indexOf(HEAD_ALIASES);
const LINE_INDEX = indexOf(LINE_ALIASES);

function indexOf(aliases: Readonly<Record<string, readonly string[]>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [canonical, list] of Object.entries(aliases)) {
    out.set(keyOf(canonical), canonical);
    for (const a of list) out.set(keyOf(a), canonical);
  }
  return out;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** Ключи объекта-ссылки по приоритету: guid, налоговый номер, код, затем название. */
const REF_ID_KEYS = ["guid", "ref", "refkey", "id", "key", "uuid", "value"];
const REF_TAX_KEYS = ["bin", "iin", "бин", "иин", "идентификационныйкодличности", "taxid", "inn"];
const REF_CODE_KEYS = ["code", "код", "iban", "number", "номерсчета", "номер"];
const REF_NAME_KEYS = [
  "name",
  "description",
  "наименование",
  "title",
  "presentation",
  "label",
  "text",
  "fullname",
];

/** Объект вместо значения ({"name": …}, {"guid": …, "name": …}) → значение: guid, БИН, код, затем название. */
function scalarOf(v: unknown): unknown {
  if (!isPlainObject(v)) return v;
  const entries = Object.entries(v).map(([k, x]) => [keyOf(k), x] as const);
  const get = (keys: readonly string[]) =>
    entries.find(([k, x]) => keys.includes(k) && (typeof x === "string" || typeof x === "number"))?.[1];
  const guidHit = entries.find(([, x]) => typeof x === "string" && guidValue(x));
  if (guidHit) return guidHit[1];
  const tax = get(REF_TAX_KEYS);
  if (tax !== undefined && /^\d{12}$/.test(String(tax).trim())) return String(tax).trim();
  const id = get(REF_ID_KEYS);
  if (id !== undefined && str(id)) return str(id);
  const code = get(REF_CODE_KEYS);
  if (code !== undefined && str(code)) return str(code);
  const name = get(REF_NAME_KEYS);
  if (name !== undefined && str(name)) return str(name);
  const first = entries.find(([, x]) => typeof x === "string" && x.trim());
  return first ? first[1] : v;
}

const asText = (v: unknown): unknown => {
  const s = scalarOf(v);
  return typeof s === "number" ? String(s) : typeof s === "string" ? s.trim() : s;
};

/** Число из «1 500,50», «1500.5 тг»; не число — как есть (ошибку покажет схема). */
function asNumber(v: unknown): unknown {
  const s = scalarOf(v);
  if (typeof s === "number" || typeof s !== "string") return s;
  const t = s
    .replace(/[\s\u00a0]/g, "")
    .replace(/(тг|тенге|kzt|₸)$/i, "")
    .replace(",", ".");
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : s;
}

function asBoolean(v: unknown): unknown {
  const s = scalarOf(v);
  if (typeof s === "boolean") return s;
  if (typeof s === "number") return s !== 0;
  if (typeof s !== "string") return s;
  const t = s.trim().toLowerCase();
  if (/^(true|да|yes|1|истина|включает|с ндс)$/.test(t)) return true;
  if (/^(false|нет|no|0|ложь|не включает|без ндс)$/.test(t)) return false;
  return s;
}

/** Дата «ГГГГ-ММ-ДД», «ГГГГ-ММ-ДДTчч:мм:сс», «ДД.ММ.ГГГГ» → «ГГГГ-ММ-ДД»; пустая дата 1С — undefined. */
function asDate(v: unknown): unknown {
  const s = asText(v);
  if (typeof s !== "string") return s;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ].*)?$/.exec(s)?.[1];
  const ru = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s*г\.?)?(?:\s.*)?$/.exec(s);
  const day = iso ?? (ru ? `${ru[3]}-${ru[2]!.padStart(2, "0")}-${ru[1]!.padStart(2, "0")}` : undefined);
  if (!day) return s;
  return day === EMPTY_DATE ? undefined : day;
}

/** Ставка: 16 → «16%», «16» → «16%», 0.16 → «16%»; текст и guid — как есть. */
function asRate(v: unknown): unknown {
  const s = scalarOf(v);
  if (typeof s === "number") return `${s > 0 && s < 1 ? round2(s * 100) : s}%`;
  if (typeof s !== "string") return s;
  const t = s.trim();
  return /^\d+([.,]\d+)?$/.test(t) ? `${t.replace(",", ".")}%` : t;
}

function asKind(v: unknown): unknown {
  const s = asText(v);
  if (typeof s !== "string") return s;
  const t = s.toLowerCase().replace(/ё/g, "е");
  if (/^(goods?|товар\w*|products?|тмз|материал\w*)$/.test(t)) return "goods";
  if (/^(services?|услуг\w*|работ\w*)$/.test(t)) return "services";
  return s;
}

const HEAD_VALUES: Readonly<Record<string, (v: unknown) => unknown>> = {
  database: asText,
  organization: asText,
  supplier: asText,
  contract: asText,
  date: asDate,
  incomingNumber: asText,
  incomingDate: asDate,
  amountIncludesVat: asBoolean,
  applyVat: asBoolean,
  currency: asText,
  bankAccount: asText,
  paymentCode: (v) => {
    const s = asText(v);
    return typeof s === "string" ? (/\b(\d{3})\b/.exec(s)?.[1] ?? s) : s;
  },
  comment: asText,
  warehouse: asText,
  responsibleRef: asText,
  allowDuplicate: asBoolean,
  total: asNumber,
  confirm: asBoolean,
  operationId: asText,
};

const LINE_VALUES: Readonly<Record<string, (v: unknown) => unknown>> = {
  nomenclature: asText,
  content: asText,
  quantity: asNumber,
  unit: asText,
  price: asNumber,
  amount: asNumber,
  vatRate: asRate,
  vatAmount: asNumber,
  kind: asKind,
};

/** Вид документа в обёртке create_document: этот инструмент пишет только счёт поставщика. */
const isSupplierInvoiceSet = (v: unknown): boolean =>
  /СчетНаОплатуПоставщика|supplier.?invoice/i.test(str(scalarOf(v)).replace(/\s+/g, ""));

interface Normalized {
  args: Record<string, unknown>;
  warnings: CallWarning[];
}

/**
 * Аргументы write.purchase.create_supplier_invoice как их присылают модели → канонические имена и значения: синонимы
 * полей (английские, русские, реквизиты 1С), обёртка fields/tables create_document, табличные части «Товары»/«Услуги»
 * → lines с kind, объект {"name": …} вместо значения → значение, числа и даты строкой → число и ГГГГ-ММ-ДД.
 * Неизвестное поле — не ошибка: пропускается с предупреждением ignored_field. Повторный вызов ничего не меняет
 * (канонические аргументы — как есть), поэтому нормализация идёт и до проверки схемы MCP (server.ts), и в инструменте.
 */
export function normalizeSupplierInvoiceArgs(input: Record<string, unknown>): Normalized {
  const out: Record<string, unknown> = {};
  const renamed: string[] = [];
  const warnings: CallWarning[] = [];
  const ignored = (param: string, detail: string) => warnings.push({ code: "ignored_field", param, detail });
  const lines: Array<{ row: unknown; kind?: "goods" | "services" | undefined; from: string }> = [];
  const pending: Array<[string, unknown]> = [];
  // Обёртка create_document: fields — поля шапки, tables — табличные части; entitySet — только счёт поставщика.
  for (const [key, value] of Object.entries(input)) {
    const k = keyOf(key);
    if (k === "entityset" || k === "entity" || k === "documenttype" || k === "doctype") {
      if (value === undefined || value === null || value === "" || isSupplierInvoiceSet(value)) continue;
      throw new ProblemError({
        code: "invalid_value",
        what: `${SUPPLIER_INVOICE_TOOL} создаёт только «Счёт на оплату поставщика» (${SET}), а передан ${key}=${str(scalarOf(value))}.`,
        hint: "Другие документы — write.document.create_document.",
        param: key,
        allowedValues: [SET],
        status: 422,
      });
    }
    if ((k === "fields" || k === "header" || k === "шапка") && isPlainObject(value)) {
      for (const [fk, fv] of Object.entries(value)) pending.push([fk, fv]);
      renamed.push(`${key} → поля шапки`);
      continue;
    }
    if ((k === "tables" || k === "табличныечасти") && isPlainObject(value)) {
      for (const [tk, rows] of Object.entries(value)) {
        const table = keyOf(tk);
        if (!(table in LINE_TABLES)) {
          if (table === "ос" || table === "основныесредства")
            throw new ProblemError({
              code: "invalid_value",
              what: `Табличная часть «${tk}» (основные средства) этим инструментом не заполняется.`,
              hint: "Передайте строки как товары (kind=goods) или услуги (kind=services) в lines.",
              param: `tables.${tk}`,
              allowedValues: ["Товары", "Услуги"],
              status: 422,
            });
          ignored(`tables.${tk}`, `Табличная часть «${tk}» у счёта поставщика не используется — пропущена.`);
          continue;
        }
        for (const row of Array.isArray(rows) ? rows : [rows])
          lines.push({ row, kind: LINE_TABLES[table], from: tk });
      }
      renamed.push(`${key} → lines`);
      continue;
    }
    pending.push([key, value]);
  }
  // Канонические имена — раньше синонимов: при расхождении значений прав канонический (синоним — предупреждение).
  const canonicalFirst = <T>(list: Array<[string, T]>, index: Map<string, string>) =>
    list
      .map((e, i) => ({ e, i, rank: index.get(keyOf(e[0])) === e[0] ? 0 : 1 }))
      .sort((x, y) => x.rank - y.rank || x.i - y.i)
      .map((x) => x.e);
  for (const [key, value] of canonicalFirst(pending, HEAD_INDEX)) {
    const k = keyOf(key);
    if (value === undefined) continue;
    if (k in LINE_TABLES) {
      for (const row of Array.isArray(value) ? value : [value])
        lines.push({ row, kind: LINE_TABLES[k], from: key });
      if (key !== "lines") renamed.push(`${key} → lines${LINE_TABLES[k] ? ` (kind=${LINE_TABLES[k]})` : ""}`);
      continue;
    }
    const canonical = HEAD_INDEX.get(k);
    if (!canonical) {
      if (SILENT.has(k)) continue;
      const reason = SERVER_FILLED[k] ?? SERVER_FILLED[k.replace(/key$/, "")];
      ignored(
        key,
        reason
          ? `Поле «${key}» пропущено: ${reason}.`
          : `Поле «${key}» не используется — пропущено. Поля инструмента: ${Object.keys(HEAD_ALIASES)
              .filter((f) => !["database", "operationId", "confirm"].includes(f))
              .join(", ")}.`,
      );
      continue;
    }
    const normalized = HEAD_VALUES[canonical]!(value);
    if (canonical in out) {
      if (JSON.stringify(out[canonical]) !== JSON.stringify(normalized))
        ignored(key, `Поле «${key}» пропущено: ${canonical} уже задан (${JSON.stringify(out[canonical])}).`);
      continue;
    }
    if (normalized === undefined) continue;
    out[canonical] = normalized;
    if (key !== canonical) renamed.push(`${key} → ${canonical}`);
  }
  if (lines.length) {
    out.lines = lines.map(({ row, kind, from }, i) => {
      const where = `lines[${i}]`;
      if (!isPlainObject(row)) {
        // Строка — просто название («Услуги связи»): номенклатура/содержание без сумм — ошибку сумм покажет проверка.
        const name = asText(row);
        return typeof name === "string" ? { nomenclature: name, ...(kind ? { kind } : {}) } : row;
      }
      const line: Record<string, unknown> = {};
      for (const [key, value] of canonicalFirst(Object.entries(row), LINE_INDEX)) {
        if (value === undefined) continue;
        const k = keyOf(key);
        const canonical = LINE_INDEX.get(k);
        if (!canonical) {
          if (SILENT.has(k)) continue;
          ignored(
            `${where}.${key}`,
            `Строка ${i + 1}: поле «${key}» не используется — пропущено. Поля строки: ${Object.keys(LINE_ALIASES).join(", ")}.`,
          );
          continue;
        }
        const normalized = LINE_VALUES[canonical]!(value);
        if (canonical in line) {
          if (JSON.stringify(line[canonical]) !== JSON.stringify(normalized))
            ignored(
              `${where}.${key}`,
              `Строка ${i + 1}: поле «${key}» пропущено — ${canonical} уже задан (${JSON.stringify(line[canonical])}).`,
            );
          continue;
        }
        if (normalized === undefined) continue;
        line[canonical] = normalized;
        if (key !== canonical) renamed.push(`${from === "lines" ? "" : `${from}.`}${key} → ${canonical}`);
      }
      if (kind && line.kind === undefined) line.kind = kind;
      return line;
    });
  }
  const unique = [...new Set(renamed)];
  if (unique.length)
    warnings.unshift({
      code: "autocorrected",
      detail: `Имена полей приведены к полям инструмента: ${unique.slice(0, 20).join("; ")}${unique.length > 20 ? ` и ещё ${unique.length - 20}` : ""}.`,
    });
  return { args: out, warnings };
}

// ─── Схема входа ─────────────────────────────────────────────────────────────────────────────────────────────────

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const dateText = (label: string) =>
  z.string().regex(DATE_RE, `${label}: дата в формате ГГГГ-ММ-ДД`).describe(`${label} (ГГГГ-ММ-ДД)`);

export const supplierInvoiceLine = z.object({
  nomenclature: z
    .string()
    .max(500)
    .optional()
    .describe(
      "Номенклатура (Номенклатура_Key): guid, код или название — ищется в этой базе (точное название, затем все слова). " +
        "Услуга не найдена — строка без номенклатуры с содержанием из названия (предупреждение); товар, guid или код не найдены — уточнение с похожими",
    ),
  content: z
    .string()
    .max(1000)
    .optional()
    .describe("Содержание услуги (Содержание): текст строки счёта; по умолчанию — название номенклатуры"),
  quantity: z.number().positive().optional().describe("Количество (Количество), по умолчанию 1"),
  unit: z
    .string()
    .max(100)
    .optional()
    .describe(
      "Единица измерения товара (ЕдиницаИзмерения_Key): guid, код (796) или название («шт»); по умолчанию — базовая единица номенклатуры",
    ),
  price: z.number().nonnegative().optional().describe("Цена за единицу (Цена)"),
  amount: z
    .number()
    .positive()
    .optional()
    .describe(
      "Сумма строки (Сумма), главнее цены. Только сумма — количество 1 и цена = сумма; количество и цена без суммы — сумма = количество × цена; " +
        "количество × цена ≠ сумме — цена = сумма / количество (как форма 1С), с предупреждением",
    ),
  vatRate: z
    .string()
    .max(100)
    .optional()
    .describe(
      "Ставка НДС (СтавкаНДС_Key): «16%», 16, «Без НДС», «0%» или guid элемента справочника «Ставки НДС» этой базы; не задана — из номенклатуры, без НДС при applyVat=false; " +
        "не найдена в справочнике или не сходится с vatAmount — по отношению vatAmount к сумме (предупреждение)",
    ),
  vatAmount: z
    .number()
    .nonnegative()
    .optional()
    .describe("Сумма НДС строки (СуммаНДС); не задана — по ставке и amountIncludesVat"),
  kind: z
    .enum(["goods", "services"])
    .optional()
    .describe(
      "Вид строки: goods — табличная часть «Товары», services — «Услуги»; не задан — по признаку «Услуга» номенклатуры, без номенклатуры — услуга",
    ),
});

export type SupplierInvoiceLine = z.infer<typeof supplierInvoiceLine>;

export const supplierInvoiceInput = {
  database: databaseField,
  organization: z
    .string()
    .max(300)
    .optional()
    .describe(
      "Организация (Организация_Key): название, БИН или guid; не задана — единственная организация базы",
    ),
  supplier: z
    .string()
    .min(1)
    .max(500)
    .describe(
      "Поставщик (Контрагент_Key): guid, БИН/ИИН (12 цифр), «Название (код)» или название — без учёта регистра, кавычек и «ТОО»/«ИП»",
    ),
  contract: z
    .string()
    .max(500)
    .optional()
    .describe(
      "Договор поставщика (ДоговорКонтрагента_Key): guid, название, номер или часть номера («№1 от 19.12.2025»), «Без договора»; " +
        "не задан — единственный договор вида «С поставщиком» этой организации (или основной договор поставщика), нет таких — единственный вида «Прочее»; " +
        "передан и не найден — тот же единственный с предупреждением, иначе уточнение со списком договоров; " +
        "пустой guid 00000000-0000-0000-0000-000000000000 — намеренно без договора: ничего не подбирается, счёт пишется с пустой ссылкой",
    ),
  date: dateText("Дата документа (Date), по умолчанию сегодня по Алматы").optional(),
  incomingNumber: z
    .string()
    .max(100)
    .optional()
    .describe("Номер счёта поставщика (НомерВходящегоДокумента) — как в его счёте"),
  incomingDate: dateText("Дата счёта поставщика (ДатаВходящегоДокумента)").optional(),
  amountIncludesVat: z
    .boolean()
    .optional()
    .describe("Суммы строк включают НДС (СуммаВключаетНДС), по умолчанию true"),
  applyVat: z
    .boolean()
    .optional()
    .describe(
      "Учитывать НДС (УчитыватьНДС); по умолчанию true, если в строках есть ставка или сумма НДС, иначе false (без НДС)",
    ),
  currency: z
    .string()
    .max(100)
    .optional()
    .describe(
      "Валюта документа (ВалютаДокумента_Key): KZT/USD/RUB/EUR, код 398, «тенге», «доллар США» или guid; по умолчанию — валюта договора, иначе тенге",
    ),
  bankAccount: z
    .string()
    .max(300)
    .optional()
    .describe(
      "Банковский счёт организации для оплаты (СтруктурнаяЕдиница, тип — Catalog_БанковскиеСчета ставит коннектор): IBAN, часть названия или guid; по умолчанию — основной счёт организации в валюте документа",
    ),
  paymentCode: z
    .string()
    .regex(/^\d{3}$/, "КНП — три цифры")
    .optional()
    .describe("КНП — код назначения платежа (КодНазначенияПлатежа), три цифры: 710 — товары, 859 — услуги"),
  comment: z.string().max(1000).optional().describe("Комментарий (Комментарий)"),
  warehouse: z
    .string()
    .max(300)
    .optional()
    .describe(
      "Склад для товаров (Склад_Key): название или guid; по умолчанию — единственный склад базы (для услуг не нужен)",
    ),
  responsibleRef: z
    .string()
    .optional()
    .describe("Ответственный (Ответственный_Key): guid пользователя; по умолчанию его ставит 1С"),
  allowDuplicate: z
    .boolean()
    .optional()
    .describe("true — создать, даже если у поставщика уже есть счёт с тем же входящим номером"),
  total: z
    .number()
    .positive()
    .optional()
    .describe(
      "Итог счёта поставщика (СуммаДокумента) — для сверки с суммой строк; расхождение больше 0,01 — ошибка",
    ),
  lines: z
    .array(supplierInvoiceLine)
    .min(1)
    .max(200)
    .describe("Строки счёта: товары и услуги вместе — коннектор сам разложит их по «Товары» и «Услуги»"),
  confirm: confirmField,
};

type Input = {
  database?: string | undefined;
  organization?: string | undefined;
  supplier: string;
  contract?: string | undefined;
  date?: string | undefined;
  incomingNumber?: string | undefined;
  incomingDate?: string | undefined;
  amountIncludesVat?: boolean | undefined;
  applyVat?: boolean | undefined;
  currency?: string | undefined;
  bankAccount?: string | undefined;
  paymentCode?: string | undefined;
  comment?: string | undefined;
  warehouse?: string | undefined;
  responsibleRef?: string | undefined;
  allowDuplicate?: boolean | undefined;
  total?: number | undefined;
  lines: SupplierInvoiceLine[];
  confirm: boolean;
};

/** Аргументы после нормализации → проверка схемы: ошибка — 422 с путём поля (lines.0.amount), как у REST. */
function parseInput(args: Record<string, unknown>): Input {
  const parsed = z.object(supplierInvoiceInput).safeParse(args);
  if (parsed.success) return parsed.data as Input;
  const issues = parsed.error.issues.slice(0, 10).map((i) => ({
    field: i.path.map(String).join("."),
    message: i.message,
  }));
  const first = issues[0];
  throw new ProblemError({
    code: first?.field === "supplier" || first?.field === "lines" ? "missing_fields" : "invalid_value",
    what: issues.map((i) => `${i.field || "аргументы"}: ${i.message}`).join("; "),
    hint:
      "Обязательно: supplier (поставщик) и lines (строки: nomenclature или content, amount или price). " +
      'Пример: {"supplier":"Кселл АО","incomingNumber":"123","lines":[{"nomenclature":"Услуги связи","amount":15000,"vatRate":"16%"}]}.',
    param: first?.field || "lines",
    details: { issues },
    status: 422,
  });
}

// ─── Поиск по справочникам ───────────────────────────────────────────────────────────────────────────────────────

/** Вариант значения для ошибки и уточнения: id, подпись «Название (…)», дополнительные поля. */
interface Option {
  id: string;
  label: string;
  [extra: string]: unknown;
}

/** Уточнение (needs_input): поле, причина, варианты, как ответить; нет нужного — каким инструментом завести. */
interface Choice {
  field: string;
  reason: string;
  options: Option[];
  howTo: string;
  allowedValues?: string[] | undefined;
  useTool?: string | undefined;
}

/**
 * Ошибка ввода (422): что не так, какое поле, допустимые значения — в тексте до 30 подписей, в allowedValues до 30
 * (подпись содержит guid: такой ответ модель может передать обратно как есть), в details.options — {id, label, …}.
 */
function inputProblem(
  code: string,
  what: string,
  param: string,
  options: readonly Option[],
  hint?: string,
  useTool?: string,
): ProblemError {
  const shown = options.slice(0, MAX_OPTIONS);
  const more = options.length - shown.length;
  return new ProblemError({
    code,
    what,
    hint:
      (shown.length
        ? `Допустимые значения ${param}: ${shown.map((o) => o.label).join("; ")}${more > 0 ? `; и ещё ${more}` : ""}.`
        : "") + (hint ? `${shown.length ? " " : ""}${hint}` : ""),
    param,
    ...(shown.length ? { allowedValues: shown.map((o) => o.label) } : {}),
    ...(useTool ? { useTool } : {}),
    details: { options: shown },
    status: 422,
  });
}

const choiceText = (c: Choice) => `${c.reason} ${c.howTo}`;

/** Поля $select, которые есть в метаданных объекта (иначе 1С отвергает запрос). */
async function selectable(conn: Connection, set: string, fields: readonly string[]): Promise<string[]> {
  const em = (await conn.getMetadata()).entities.get(set);
  return em ? fields.filter((f) => f === "Ref_Key" || em.properties.some((p) => p.name === f)) : [...fields];
}

/** Организация: название, БИН или guid; не задана — единственная организация базы. */
async function pickOrganization(conn: Connection, query: string | undefined): Promise<Organization> {
  const all = await listOrganizations(conn);
  const options = all.map((o) => ({
    id: o.ref,
    label: `${o.name} (${o.inn ? `БИН ${o.inn}, ` : ""}${o.ref})`,
    name: o.name,
  }));
  if (!query?.trim()) {
    if (all.length === 1) return all[0]!;
    throw inputProblem(
      "organization_required",
      "В базе несколько организаций — укажите organization (название, БИН или guid).",
      "organization",
      options,
    );
  }
  try {
    return await resolveOrganization(conn, GUID_IN_TEXT.exec(query)?.[0] ?? query);
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    throw inputProblem("invalid_value", e.message.replace(/ Доступные:.*$/, ""), "organization", options);
  }
}

interface Supplier {
  ref: string;
  name: string;
  bin?: string | undefined;
  code?: string | undefined;
}

const supplierOf = (h: Pick<CatalogHit, "row" | "ref" | "name">): Supplier => ({
  ref: h.ref,
  name: h.name,
  bin: str(h.row["ИдентификационныйКодЛичности"]) || undefined,
  code: str(h.row["Code"]) || undefined,
});
const supplierOption = (s: Supplier): Option => ({
  id: s.ref,
  label: `${s.name} (${s.bin ? `БИН ${s.bin}, ` : ""}${s.ref})`,
  name: s.name,
  ...(s.bin ? { bin: s.bin } : {}),
});
const NEW_COUNTERPARTY = "write.counterparty.create_counterparty";

/**
 * Название контрагента покрывает запрос: каждое слово запроса (без ОПФ) есть в названии с точностью до окончания или
 * это аббревиатура подряд идущих слов названия («Биржа МФЦА» — «Биржа Международного финансового центра «Астана»»).
 */
function coversName(query: string, name: string): boolean {
  const q = words(normalizeName(query));
  const n = words(normalizeName(name));
  if (!q.length || !n.length) return false;
  const initials = [n, n.filter((w) => w.length > 2)].map((ws) => ws.map((w) => w[0]).join(""));
  return q.every(
    (w) =>
      n.some((x) => sameWord(w, x)) ||
      (w.length >= 2 && w.length <= 6 && /^\p{L}+$/u.test(w) && initials.some((i) => i.includes(w))),
  );
}

/**
 * Поставщик: guid; 12 цифр — БИН/ИИН, затем код; «Название (код)»; название — точное без учёта регистра, кавычек и
 * ОПФ, затем вхождение. Один — он; несколько — уточнение с вариантами. Не найден — тоже уточнение: похожие (лучший —
 * recommended, если он единственный сильный по написанию или в его названии все слова запроса) и как завести
 * контрагента (write.counterparty.create_counterparty, с переданным БИН/ИИН); похожих нет — только подсказка.
 */
async function resolveSupplier(
  conn: Connection,
  query: string,
  warn: (w: CallWarning) => void,
): Promise<{ supplier?: Supplier; choice?: Choice }> {
  const text = query.trim();
  const select = await selectable(conn, COUNTERPARTIES, [
    "Code",
    "ИдентификационныйКодЛичности",
    "НаименованиеПолное",
  ]);
  const choose = (reason: string, hits: CatalogHit[]): { choice: Choice } => ({
    choice: {
      field: "supplier",
      reason,
      options: hits.slice(0, MAX_OPTIONS).map((h) => supplierOption(supplierOf(h))),
      howTo: "Передайте supplier — guid или БИН нужного контрагента.",
    },
  });
  const guid = GUID_IN_TEXT.exec(text)?.[0];
  const bin = guid ? undefined : /(?:^|\D)(\d{12})(?:\D|$)/.exec(text)?.[1];
  const name = text
    .replace(/\s*\((?:БИН|ИИН|BIN|IIN)?\s*\d{1,12}\)\s*$/i, "")
    .replace(/,?\s*(?:БИН|ИИН|BIN|IIN)\s*:?\s*\d{12}\s*$/i, "")
    .trim();
  // Не найден: уточнение с похожими (лучший — recommended) и подсказкой завести контрагента; это не ошибка ввода.
  const notFound = (what: string, similar: Supplier[], best?: Supplier): { choice: Choice } => {
    const options = [
      ...similar.filter((s) => best && sameRef(s.ref, best.ref)),
      ...similar.filter((s) => !best || !sameRef(s.ref, best.ref)),
    ]
      .slice(0, 10)
      .map((s) => ({
        ...supplierOption(s),
        ...(best && sameRef(s.ref, best.ref) ? { recommended: true } : {}),
      }));
    const named = /\p{L}/u.test(name) && !guid ? `, название «${name}»` : ", название";
    return {
      choice: {
        field: "supplier",
        reason:
          what +
          (best
            ? ` Похоже, это «${best.name}»${best.bin ? ` (БИН ${best.bin})` : ""}. Подтвердите выбором (recommended) или передайте другого.`
            : options.length
              ? " Есть похожие."
              : ""),
        options,
        howTo:
          `Передайте supplier — guid или БИН подходящего контрагента${options.length ? " из вариантов" : ""}. Нужного нет — ` +
          `заведите контрагента: ${NEW_COUNTERPARTY} (${bin ? `БИН/ИИН ${bin}` : "БИН/ИИН"}${named}), затем повторите с ним.`,
        ...(options.length ? { allowedValues: options.map((o) => o.label) } : {}),
        useTool: NEW_COUNTERPARTY,
      },
    };
  };
  if (guid) {
    const r = await catalogCandidates(conn, COUNTERPARTIES, guid, { select });
    if (r.match && !r.deleted) return { supplier: supplierOf(r.match) };
    return notFound(
      `Контрагент ${guid}${r.deleted ? ` («${r.match?.name ?? ""}») помечен на удаление.` : " не найден в базе."}`,
      [],
    );
  }
  if (bin) {
    const r = await catalogCandidates(conn, COUNTERPARTIES, bin, { select, taxId: true });
    if (r.status === "found" && r.match) return { supplier: supplierOf(r.match) };
    if (r.candidates.length > 1) return choose(`БИН/ИИН ${bin} у нескольких контрагентов.`, r.candidates);
  }
  // «Название (код)» и код целиком: 12 цифр, не найденные как БИН, — тоже код.
  const code = /\((\d{1,12})\)\s*$/.exec(text)?.[1] ?? (/^\d{1,12}$/.test(text) ? text : undefined);
  if (code) {
    const r = await catalogCandidates(conn, COUNTERPARTIES, code, { select, taxId: false });
    if (r.how === "code" && r.status === "found" && r.match) return { supplier: supplierOf(r.match) };
    if (r.how === "code" && r.candidates.length > 1)
      return choose(`Код ${code} у нескольких контрагентов.`, r.candidates);
  }
  if (!/\p{L}/u.test(name))
    return notFound(`Контрагент с ${bin ? `БИН/ИИН ${bin}` : `кодом ${code ?? text}`} не найден в базе.`, []);
  const r = await catalogCandidates(conn, COUNTERPARTIES, name, { select, variants: true, limit: 10 });
  if (r.status === "found" && r.match) return { supplier: supplierOf(r.match) };
  if (r.how === "contains" && r.status === "probable" && r.match) {
    const s = supplierOf(r.match);
    warn({
      code: "approximate_match",
      param: "supplier",
      from: query,
      to: s.name,
      detail: `Поставщик «${query}» точно не найден — взят «${s.name}»${s.bin ? ` (БИН ${s.bin})` : ""}: название содержит запрос. Проверьте.`,
    });
    return { supplier: s };
  }
  if ((r.how === "exact" || r.how === "contains") && r.candidates.length)
    return choose(`Под «${query}» подходит несколько контрагентов.`, r.candidates);
  // Похожие по написанию и по словам запроса (в названии основа одного из трёх самых длинных слов). Выше — все слова
  // запроса в названии, затем совпавшие слова, редкие весомее частых («Кселл» важнее «Казахстан»), затем по написанию.
  const pool: Array<{ s: Supplier; fuzzy: boolean }> = r.candidates.map((h) => ({
    s: supplierOf(h),
    fuzzy: true,
  }));
  const probe = [
    ...new Set(
      words(normalizeName(name))
        .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
        .sort((x, y) => y.length - x.length)
        .slice(0, 3)
        .map((w) => (w.length > 4 ? stem(w) : w)),
    ),
  ];
  if (probe.length) {
    const { rows } = await fetchAll(
      conn.client,
      COUNTERPARTIES,
      {
        filter: and(cmp("DeletionMark", "eq", "false"), or(...probe.map((w) => contains("Description", w)))),
        select: ["Ref_Key", "Description", "IsFolder", "DeletionMark", ...select],
      },
      50,
      50,
    ).catch(() => ({ rows: [] as ODataEntity[] }));
    for (const row of rows.filter(live)) {
      const s = supplierOf({ row, ref: guidOf(str(row["Ref_Key"])), name: str(row["Description"]) });
      if (!pool.some((x) => sameRef(x.s.ref, s.ref))) pool.push({ s, fuzzy: false });
    }
  }
  const qWords = [...new Set(words(normalizeName(name)))];
  const has = (s: Supplier, w: string) => words(normalizeName(s.name)).some((x) => sameWord(w, x));
  const seen = new Map(qWords.map((w) => [w, pool.filter((x) => has(x.s, w)).length]));
  const rank = (x: { s: Supplier; fuzzy: boolean }) =>
    (coversName(name, x.s.name) ? 10 : 0) +
    qWords.filter((w) => has(x.s, w)).reduce((sum, w) => sum + 1 / seen.get(w)!, 0) +
    (x.fuzzy ? 0.25 : 0);
  const similar = pool
    .map((x) => ({ s: x.s, score: rank(x) }))
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score)
    .map((x) => x.s);
  const strong = r.how === "fuzzy" && r.status === "probable" && r.match ? supplierOf(r.match) : undefined;
  const covering = similar.filter((s) => coversName(name, s.name));
  const best = strong ?? (covering.length === 1 ? covering[0] : undefined);
  return notFound(
    `Поставщик «${query}» не найден в базе${bin ? ` (по БИН/ИИН ${bin} — тоже)` : ""}.`,
    similar,
    best,
  );
}

interface Contract {
  ref: string;
  name: string;
  kind: string;
  currencyRef?: string | undefined;
}

const contractOf = (r: ODataEntity): Contract => ({
  ref: guidOf(str(r["Ref_Key"])),
  name: str(r["Description"]),
  kind: str(r["ВидДоговора"]),
});
const contractLabel = (r: ODataEntity) => {
  const c = contractOf(r);
  return `«${c.name}» (${c.kind ? `${contractKindText(c.kind)}, ` : ""}${c.ref})`;
};
const contractOption = (r: ODataEntity): Option => ({
  id: contractOf(r).ref,
  label: contractLabel(r),
  name: contractOf(r).name,
  ...(str(r["ВидДоговора"]) ? { kind: str(r["ВидДоговора"]) } : {}),
  ...(str(r["НомерДоговора"]) ? { number: str(r["НомерДоговора"]) } : {}),
  ...(str(r["ДатаДоговора"]) && !str(r["ДатаДоговора"]).startsWith(EMPTY_DATE)
    ? { date: str(r["ДатаДоговора"]).slice(0, 10) }
    : {}),
});

/** Текст договора без хвостов, которые мешают сравнению: «г.», «года», кавычки. */
const contractVariants = (q: string): string[] => {
  const cleaned = q
    .replace(/[«»"“”„]/g, " ")
    .replace(/\s*(?:г\.?|года)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return [...new Set([q.trim(), cleaned])].filter(Boolean);
};

/** Совпадение по номеру без пробелов и знаков: «AST 053/09.26» = «AST053/09.26»; часть номера — вхождение. */
function byCompactNumber(items: ODataEntity[], q: string): ODataEntity[] {
  const bare = q
    .replace(/^\s*договор\s*/i, "")
    .replace(/\s+от\s+.*$/i, "")
    .replace(/№/g, "");
  const key = numberKey(bare);
  if (key.length < 2) return [];
  const exact = items.filter((r) => numberKey(str(r["НомерДоговора"])) === key);
  if (exact.length) return exact;
  return items.filter(
    (r) => numberKey(str(r["НомерДоговора"])).includes(key) || numberKey(str(r["Description"])).includes(key),
  );
}

/**
 * Договор поставщика этой организации (не помеченный на удаление): guid, номер, название или часть, «Без договора»
 * (несколько одноимённых — предпочтение виду «С поставщиком»). Не задан — единственный «С поставщиком» или основной
 * договор поставщика; несколько — уточнение; «С поставщиком» нет, а договор один — он с предупреждением.
 * Пустой guid (00000000-0000-0000-0000-000000000000) — намеренное отсутствие договора: возвращается noContract,
 * ничего не подбирается и не создаётся. Не путать с договором по имени «Без договора» — это живой элемент справочника.
 */
async function resolveContract(
  conn: Connection,
  supplier: Supplier,
  org: Organization,
  query: string | undefined,
  warn: (w: CallWarning) => void,
): Promise<{ contract?: Contract; choice?: Choice; noContract?: boolean }> {
  const available = await conn.available();
  const set = resolveEntity(CATALOGS.contracts, available) ?? "Catalog_ДоговорыКонтрагентов";
  const all = await counterpartyContracts(conn, supplier.ref, org.ref, set);
  const fits = (r: ODataEntity) => matchesContractKind(r, SUPPLIER_KIND);
  const withCurrency = async (r: ODataEntity): Promise<Contract> => ({
    ...contractOf(r),
    currencyRef: await contractCurrencyRef(conn, set, str(r["Ref_Key"])),
  });
  const wrongKind = (r: ODataEntity, why: string) =>
    warn({
      code: "contract_kind",
      param: "contract",
      detail:
        `Договор «${str(r["Description"])}» — вида «${contractKindText(str(r["ВидДоговора"]))}», не «С поставщиком» (${why}). ` +
        "Проверьте, что счёт относится к этому договору; при необходимости заведите договор «С поставщиком».",
    });
  const choose = (reason: string, rows: ODataEntity[]): { choice: Choice } => ({
    choice: {
      field: "contract",
      reason,
      options: [...rows.filter(fits), ...rows.filter((r) => !fits(r))]
        .slice(0, MAX_OPTIONS)
        .map(contractOption),
      howTo: "Передайте contract — guid или точное название нужного договора.",
    },
  });
  const newContract =
    `Нужен новый договор — заведите: write.catalog.create_contract (counterpartyRef=${supplier.ref} — «${supplier.name}», ` +
    `kind=СПоставщиком, organization «${org.name}»), затем повторите с ним.`;
  // Договора «С поставщиком» нет — уточнение (не ошибка): завести договор; имеющиеся договоры — для справки (подходит
  // один из них — передать contract явно).
  const create = (what: string): { choice: Choice } => ({
    choice: {
      field: "contract",
      reason: what,
      options: all.slice(0, MAX_OPTIONS).map(contractOption),
      howTo:
        newContract +
        (all.length
          ? " Счёт относится к одному из имеющихся договоров (они другого вида) — передайте contract (guid) явно."
          : ""),
      ...(all.length ? { allowedValues: all.slice(0, MAX_OPTIONS).map(contractLabel) } : {}),
      useTool: "write.catalog.create_contract",
    },
  });
  // Переданный договор не найден: единственный подходящий («С поставщиком», иначе единственный «Прочее») — он с
  // предупреждением; несколько — уточнение со списком договоров поставщика; договоров нет — уточнение (create_contract).
  const notFound = async (what: string): Promise<{ contract?: Contract; choice?: Choice }> => {
    if (!all.length) return create(`${what} У поставщика нет договоров с организацией «${org.name}».`);
    const suitable = all.filter(fits);
    const other = all.filter((r) => str(r["ВидДоговора"]) === "Прочее");
    const single =
      suitable.length === 1 ? suitable[0] : !suitable.length && other.length === 1 ? other[0] : undefined;
    if (single) {
      warn({
        code: "contract_substituted",
        param: "contract",
        from: query,
        to: str(single["Description"]),
        detail:
          `${what} Подставлен единственный подходящий договор поставщика — «${str(single["Description"])}» ` +
          `(${contractKindText(str(single["ВидДоговора"]))}). Проверьте; нужен другой — передайте contract из договоров поставщика или заведите новый: write.catalog.create_contract.`,
      });
      return { contract: await withCurrency(single) };
    }
    const { choice } = choose(what, all);
    return {
      choice: {
        ...choice,
        howTo: `Передайте contract — guid или точное название договора из списка. ${newContract}`,
        allowedValues: choice.options.map((o) => o.label),
        useTool: "write.catalog.create_contract",
      },
    };
  };
  const text = query?.trim();
  // Пустой guid — пользователь явно оставил договор пустым: подбирать и создавать нечего.
  if (text && guidValue(text) === EMPTY_GUID) return { noContract: true };
  if (text) {
    const guid = GUID_IN_TEXT.exec(text)?.[0];
    if (guid) {
      const hit = all.find((r) => sameRef(r["Ref_Key"], guid));
      if (!hit)
        return notFound(
          `Договор ${guid} не найден среди договоров «${supplier.name}» с организацией «${org.name}» (или помечен на удаление).`,
        );
      if (!fits(hit)) wrongKind(hit, "договор передан явно");
      return { contract: await withCurrency(hit) };
    }
    let rows: ODataEntity[] = [];
    for (const v of contractVariants(text)) {
      const m = resolveContractText(all, v, SUPPLIER_KIND);
      if (m.status === "one") {
        if (m.wrongKind) wrongKind(m.row, "договор передан явно");
        return { contract: await withCurrency(m.row) };
      }
      if (m.status === "many") {
        rows = m.rows;
        break;
      }
      // «Без договора» сравнивается только с договорами «С поставщиком»; есть лишь другого вида — по названию.
      if (isNoNumberQuery(v)) {
        const t = contractMatchTiers(all, v);
        const found = [...t.fields, ...t.name, ...t.partial];
        if (found.length === 1) {
          wrongKind(found[0]!, "других договоров без номера у поставщика нет");
          return { contract: await withCurrency(found[0]!) };
        }
        if (found.length) {
          rows = found;
          break;
        }
      }
    }
    if (!rows.length) rows = byCompactNumber(all, text);
    if (rows.length === 1) {
      if (!fits(rows[0]!)) wrongKind(rows[0]!, "договор передан явно");
      return { contract: await withCurrency(rows[0]!) };
    }
    if (rows.length) {
      const supplierRows = rows.filter(fits);
      if (supplierRows.length === 1) {
        const r = supplierRows[0]!;
        warn({
          code: "contract_auto_selected",
          param: "contract",
          detail: `Под «${text}» подходит ${rows.length} договора — взят единственный вида «С поставщиком»: «${str(r["Description"])}».`,
        });
        return { contract: await withCurrency(r) };
      }
      return choose(`Под «${text}» подходит несколько договоров поставщика.`, rows);
    }
    return notFound(
      `Договор «${text}» не найден среди договоров «${supplier.name}» с организацией «${org.name}».`,
    );
  }
  const suitable = all.filter(fits);
  const main = await counterpartyMainContract(conn, supplier.ref);
  const picked = pickDefaultContract(suitable, SUPPLIER_KIND, main);
  if (picked) {
    if (suitable.length > 1) warn({ code: "contract_auto_selected", param: "contract", detail: picked.note });
    return { contract: await withCurrency(picked.row) };
  }
  if (suitable.length > 1)
    return choose(
      `У поставщика ${suitable.length} договора вида «С поставщиком» с организацией «${org.name}», основной не задан.`,
      suitable,
    );
  // «С поставщиком» нет: договоры вида «Прочее» (так оформлен и образец счёта поставщика в Aru) — один берём с
  // предупреждением, несколько — выбор; договоры «С покупателем» сами не подставляются.
  const other = all.filter((r) => str(r["ВидДоговора"]) === "Прочее");
  if (other.length === 1) {
    wrongKind(other[0]!, "договоров «С поставщиком» нет, этот — единственный вида «Прочее»");
    return { contract: await withCurrency(other[0]!) };
  }
  if (other.length > 1) {
    const { choice } = choose(
      `У поставщика нет договора «С поставщиком» с организацией «${org.name}», есть ${other.length} вида «Прочее».`,
      other,
    );
    return {
      choice: {
        ...choice,
        howTo: `Передайте contract — guid или точное название договора из списка. ${newContract}`,
        useTool: "write.catalog.create_contract",
      },
    };
  }
  return create(
    `У «${supplier.name}» нет договора вида «С поставщиком» или «Прочее» с организацией «${org.name}»` +
      (all.length
        ? ` — есть только договоры другого вида: ${[...new Set(all.map((r) => `«${contractKindText(str(r["ВидДоговора"]))}»`))].join(", ")} (${all.length}).`
        : " — договоров с ней нет."),
  );
}

interface Item {
  ref: string;
  name: string;
  /** Полное наименование — им 1С заполняет «Содержание» услуги при выборе номенклатуры. */
  fullName: string;
  code: string;
  service: boolean;
  unitRef?: string | undefined;
  vatRef?: string | undefined;
}

const NOM_FIELDS = [
  "Ref_Key",
  "Description",
  "НаименованиеПолное",
  "Code",
  "Услуга",
  "БазоваяЕдиницаИзмерения_Key",
  "СтавкаНДС_Key",
  "IsFolder",
  "DeletionMark",
];
const realRef = (v: unknown): string | undefined => {
  const g = typeof v === "string" ? guidValue(v) : undefined;
  return g && g !== EMPTY_GUID ? g : undefined;
};
const itemOf = (r: ODataEntity): Item => ({
  ref: guidOf(str(r["Ref_Key"])),
  name: str(r["Description"]),
  fullName: str(r["НаименованиеПолное"]) || str(r["Description"]),
  code: str(r["Code"]),
  service: r["Услуга"] === true,
  unitRef: realRef(r["БазоваяЕдиницаИзмерения_Key"]),
  vatRef: realRef(r["СтавкаНДС_Key"]),
});
const itemOption = (i: Item): Option => ({
  id: i.ref,
  label: `${i.name} (${i.code ? `код ${i.code}, ` : ""}${i.service ? "услуга" : "товар"}, ${i.ref})`,
  name: i.name,
  code: i.code,
  kind: i.service ? "services" : "goods",
});
const live = (r: ODataEntity) => r["IsFolder"] !== true && r["DeletionMark"] !== true;

/** Итог поиска номенклатуры строки: найдена, нужен выбор или нет (с похожими для подсказки). */
type ItemMatch =
  | { status: "found"; item: Item; approximate?: string | undefined }
  | { status: "choose"; items: Item[]; reason: string }
  | { status: "none"; similar: Item[]; byRef?: boolean; recommended?: Item | undefined };

/**
 * Номенклатура по guid, коду («Название (код)» тоже), точному названию (без регистра, ё, кавычек и знаков), затем —
 * все слова запроса входят в название; затем единственная, чьё название (из 2+ слов) целиком входит в запрос
 * (длинное название с моделью и размерами). Ничего — похожие для подсказки; единственная, где есть все значимые слова и
 * числа запроса с точностью до окончаний («Стаканы 250 мл» — «Стакан 10 шт 250мл»), — recommended, первой (не подставляется).
 */
async function findItem(
  conn: Connection,
  query: string,
  exact: Map<string, ODataEntity[]>,
): Promise<ItemMatch> {
  const text = query.trim();
  const select = await selectable(conn, NOMENCLATURE, NOM_FIELDS);
  const liveFilter = and(cmp("IsFolder", "eq", "false"), cmp("DeletionMark", "eq", "false"));
  const guid = GUID_IN_TEXT.exec(text)?.[0];
  if (guid) {
    const row = await conn.client
      .getEntity(`${NOMENCLATURE}(guid'${guidOf(guid)}')${buildQuery({ select })}`)
      .catch(() => undefined);
    if (row && live(row)) return { status: "found", item: itemOf(row) };
    return { status: "none", similar: [], byRef: true };
  }
  const code = /\((\d{1,11})\)\s*$/.exec(text)?.[1] ?? (/^\d{3,11}$/.test(text) ? text : undefined);
  if (code) {
    const { rows } = await fetchAll(
      conn.client,
      NOMENCLATURE,
      {
        filter: and(
          liveFilter,
          or(...codeFilterValues(code, 11).map((c) => cmp("Code", "eq", odataString(c)))),
        ),
        select,
      },
      10,
      10,
    );
    if (rows.length === 1) return { status: "found", item: itemOf(rows[0]!) };
    if (code === text) return { status: "none", similar: rows.map(itemOf), byRef: true };
  }
  const name = text.replace(/\s*\(\d{1,11}\)\s*$/, "").trim() || text;
  const key = textKey(name);
  const same = (exact.get(key) ?? []).filter(live);
  if (same.length === 1) return { status: "found", item: itemOf(same[0]!) };
  if (same.length > 1)
    return { status: "choose", items: same.map(itemOf), reason: `Номенклатур «${name}» несколько.` };
  const qWords = words(name);
  const probe = [...qWords]
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
    .sort((a, b) => b.length - a.length);
  const sig = significant(name);
  let strong: ODataEntity[] = [];
  if (probe.length) {
    // Отбор по основам двух самых длинных слов: «стаканы» находит и «Стакан».
    const { rows } = await fetchAll(
      conn.client,
      NOMENCLATURE,
      { filter: and(liveFilter, ...probe.slice(0, 2).map((w) => contains("Description", stem(w)))), select },
      50,
      100,
    );
    const covers = (r: ODataEntity) => {
      const p = parts(str(r["Description"]));
      return sig.every((q) => p.some((x) => sameWord(q, x)));
    };
    strong = rows.filter(covers);
    const all = rows.filter((r) => {
      const nameKey = ` ${textKey(str(r["Description"]))} `;
      return qWords.every((w) => nameKey.includes(` ${w}`));
    });
    if (all.length === 1)
      return {
        status: "found",
        item: itemOf(all[0]!),
        approximate: `все слова «${name}» есть в названии «${str(all[0]!["Description"])}»`,
      };
    if (all.length > 1)
      return {
        status: "choose",
        items: all.map(itemOf),
        reason: `Под «${name}» подходит несколько номенклатур.`,
      };
  }
  const hits = await fuzzyCandidates(conn, NOMENCLATURE, name, {
    nameFields: ["Description"],
    select,
    filter: liveFilter,
    limit: 10,
  }).catch(() => []);
  const qSet = new Set(qWords);
  const inside = hits.filter((h) => {
    const w = words(str(h.row["Description"]));
    return w.length >= 2 && w.every((x) => qSet.has(x));
  });
  if (inside.length === 1)
    return {
      status: "found",
      item: itemOf(inside[0]!.row),
      approximate: `название «${str(inside[0]!.row["Description"])}» целиком входит в «${name}»`,
    };
  const similar = await similarItems(conn, qWords, hits, select, liveFilter);
  if (strong.length !== 1) return { status: "none", similar };
  const recommended = itemOf(strong[0]!);
  return {
    status: "none",
    similar: [recommended, ...similar.filter((x) => !sameRef(x.ref, recommended.ref))],
    recommended,
  };
}

/**
 * Похожие позиции для уточнения (до 10): номенклатура, в названии которой есть слова запроса (три самых длинных), —
 * больше совпавших слов выше; похожие по написанию — в том же ряду с небольшим перевесом.
 */
async function similarItems(
  conn: Connection,
  qWords: string[],
  fuzzy: Array<{ row: ODataEntity }>,
  select: string[],
  liveFilter: string,
): Promise<Item[]> {
  const probe = [...new Set(qWords)]
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);
  const { rows } = probe.length
    ? await fetchAll(
        conn.client,
        NOMENCLATURE,
        { filter: and(liveFilter, or(...probe.map((w) => contains("Description", w)))), select },
        50,
        100,
      ).catch(() => ({ rows: [] as ODataEntity[] }))
    : { rows: [] as ODataEntity[] };
  const score = (r: ODataEntity) => {
    const nameKey = ` ${textKey(str(r["Description"]))}`;
    return qWords.filter((w) => nameKey.includes(` ${w}`)).length;
  };
  const ranked = [
    ...fuzzy.map((h) => ({ row: h.row, score: score(h.row) + 0.5 })),
    ...rows.filter(live).map((row) => ({ row, score: score(row) })),
  ]
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score);
  const out: Item[] = [];
  for (const { row } of ranked) {
    const item = itemOf(row);
    if (!out.some((x) => sameRef(x.ref, item.ref))) out.push(item);
    if (out.length === 10) break;
  }
  return out;
}

/** Точные названия номенклатуры всех строк одним чтением (по 12 названий в отборе). */
async function exactItems(conn: Connection, names: string[]): Promise<Map<string, ODataEntity[]>> {
  const todo = [...new Set(names.map((n) => n.trim()).filter((n) => n && !GUID_IN_TEXT.test(n)))].map(
    (n) => n.replace(/\s*\(\d{1,11}\)\s*$/, "").trim() || n,
  );
  const select = await selectable(conn, NOMENCLATURE, NOM_FIELDS);
  const out = new Map<string, ODataEntity[]>();
  for (let i = 0; i < todo.length; i += 12) {
    const chunk = todo.slice(i, i + 12);
    const rows = await withTextFilter((term) =>
      fetchCatalogMatches(
        conn.client,
        NOMENCLATURE,
        { terms: chunk.flatMap((t) => exactNameTerms("Description", t, term)), select },
        50,
      ),
    );
    for (const r of rows) {
      const k = textKey(str(r["Description"]));
      if (!chunk.some((t) => textKey(t) === k)) continue;
      const list = out.get(k) ?? [];
      if (!list.some((x) => sameRef(x["Ref_Key"], r["Ref_Key"]))) list.push(r);
      out.set(k, list);
    }
  }
  return out;
}

interface VatRate {
  ref: string;
  name: string;
  key: string;
  percent: number;
}

/** Ставки НДС базы (не помеченные на удаление); по ключу vatKey первая — элемент с тем же наименованием. */
async function vatRates(conn: Connection): Promise<VatRate[]> {
  if (!(await conn.available()).has(VAT_RATES)) return [];
  const select = await selectable(conn, VAT_RATES, [
    "Ref_Key",
    "Description",
    "DeletionMark",
    "Ставка",
    "ДляОсвобожденногоОборота",
    "МестоРеализацииНеРК",
  ]);
  const { rows } = await fetchAll(conn.client, VAT_RATES, { select }, 50, 200);
  const out: VatRate[] = [];
  for (const r of rows) {
    if (r["DeletionMark"] === true) continue;
    const name = str(r["Description"]);
    if (!name) continue;
    const key = vatKey(name);
    const percent = vatPercent(name);
    // Противоречивая запись: в названии процент, а в реквизите «Ставка» — другой (или не ноль для
    // нулевого названия). Такую ставку нельзя предлагать — иначе 1С проведёт не тот режим.
    if (r["Ставка"] != null && String(r["Ставка"]).trim() !== "") {
      const num = Number(String(r["Ставка"]).replace(",", "."));
      if (Number.isFinite(num)) {
        const named = /^(\d+(?:[.,]\d+)?)%$/.exec(key)?.[1];
        if (named !== undefined ? num !== Number(named.replace(",", ".")) : percent === 0 && num !== 0)
          continue;
      }
    }
    // «без НДС - не РК» — только с подтверждёнными признаками (место реализации не РК, не освобождённый
    // оборот, нулевая ставка). Запись с тем же названием, но чужими признаками — не вариант.
    if (key === vatKey("без НДС - не РК")) {
      if (r["МестоРеализацииНеРК"] != null && r["МестоРеализацииНеРК"] !== true) continue;
      if (r["ДляОсвобожденногоОборота"] != null && r["ДляОсвобожденногоОборота"] !== false) continue;
    }
    out.push({ ref: guidOf(str(r["Ref_Key"])), name, key, percent });
  }
  return out;
}

/** Совместимые варианты при явно заданном нулевом НДС: только нулевые ставки (проверенные выше). */
const zeroVatRates = (rates: VatRate[]): VatRate[] => rates.filter((r) => r.percent === 0);

const WITHOUT_VAT = /^(без\s*ндс|без|бн|нет|не\s*облагается|освобожден\w*|no\s*vat|none|exempt|-)$/i;

/** Ставка числом в тексте: «16 %», «НДС 16», «ставка 16%», «0,16» → 16; иначе undefined. */
function ratePercent(t: string): number | undefined {
  const bare = t
    .toLowerCase()
    .replace(/ндс|ставка|vat|%/g, "")
    .replace(/\s+/g, "")
    .replace(",", ".");
  if (!/^\d+(\.\d+)?$/.test(bare)) return undefined;
  const n = Number(bare);
  return n > 0 && n < 1 ? round2(n * 100) : n;
}

/** Ставка процентом: элемент «16%», иначе любой с тем же процентом («НДС 12%»); 0 — только «0%». */
const rateByPercent = (rates: VatRate[], p: number): VatRate | undefined =>
  rates.find((r) => r.key === `${p}%`) ?? (p > 0 ? rates.find((r) => r.percent === p) : undefined);

/** Ставка по тексту («16%», «16 %», «НДС 16», 0.16, «Без НДС», «НДС 12%») или guid; не найдена — undefined. */
function findRate(rates: VatRate[], value: string): VatRate | undefined {
  const t = value.trim();
  const guid = GUID_IN_TEXT.exec(t)?.[0];
  if (guid) return rates.find((r) => sameRef(r.ref, guid));
  if (WITHOUT_VAT.test(t.replace(/[.%]/g, "").trim())) return rates.find((r) => r.key === "без ндс");
  const pct = ratePercent(t);
  return (
    rates.find((r) => r.key === vatKey(t)) ??
    rates.find((r) => r.key === vatKey(t.replace(/ндс/gi, "").trim())) ??
    (pct !== undefined ? rateByPercent(rates, pct) : undefined)
  );
}

/** Ставка не найдена в справочнике — 422 со всеми ставками базы. */
const rateProblem = (rates: VatRate[], value: string, param: string) =>
  inputProblem(
    "invalid_value",
    `Ставка НДС «${value}» не найдена в справочнике «Ставки НДС» этой базы.`,
    param,
    rates.map((r) => ({ id: r.ref, label: r.name, name: r.name })),
    "Передайте наименование ставки («16%», «Без НДС») или её guid.",
  );

/** НДС суммы строки по ставке: в т.ч. — сумма × p / (100 + p), сверху — сумма × p / 100. */
const vatAt = (amount: number, p: number, included: boolean) =>
  round2(included ? (amount * p) / (100 + p) : (amount * p) / 100);

/**
 * Ставка по сумме НДС строки: процент из отношения НДС к сумме (в т.ч. — vat/amount = p/(100+p), сверху — p/100) и
 * ближайшая ставка базы с ненулевым процентом, отличие не больше 0,5 п.п. или НДС по ней не дальше 1 тенге.
 */
function rateFromVat(rates: VatRate[], vat: number, amount: number, included: boolean): VatRate | undefined {
  if (!(vat > 0) || !(amount > 0) || (included && amount <= vat)) return undefined;
  const p = included ? (100 * vat) / (amount - vat) : (100 * vat) / amount;
  return rates
    .filter(
      (r) =>
        r.percent > 0 &&
        (Math.abs(r.percent - p) <= 0.5 || Math.abs(vatAt(amount, r.percent, included) - vat) <= 1),
    )
    .sort(
      (x, y) =>
        Math.abs(x.percent - p) - Math.abs(y.percent - p) ||
        Number(y.key === `${y.percent}%`) - Number(x.key === `${x.percent}%`),
    )[0];
}

const CURRENCY_WORDS: Readonly<Record<string, string>> = {
  тенге: "398",
  "казахстанский тенге": "398",
  тг: "398",
  "₸": "398",
  доллар: "840",
  доллары: "840",
  "доллар сша": "840",
  "доллары сша": "840",
  "us dollar": "840",
  $: "840",
  рубль: "643",
  рубли: "643",
  "российский рубль": "643",
  rur: "643",
  евро: "978",
  "€": "978",
};

/** Валюта: KZT/USD, код 398, «тенге», «доллар США», guid; не найдена — 422 со списком валют базы. */
async function pickCurrency(conn: Connection, value: string): Promise<CurrencyInfo> {
  const t = value.trim();
  const word = CURRENCY_WORDS[t.toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ")];
  try {
    return await resolveCurrency(conn, word ?? (GUID_IN_TEXT.exec(t)?.[0] || t));
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    const set = resolveEntity(CATALOGS.currencies, await conn.available());
    const { rows } = set
      ? await fetchAll(
          conn.client,
          set,
          { select: ["Ref_Key", "Code", "Description", "DeletionMark"] },
          50,
          50,
        )
      : { rows: [] as ODataEntity[] };
    throw inputProblem(
      "invalid_value",
      `Валюта «${value}» не найдена в справочнике «Валюты».`,
      "currency",
      rows
        .filter((r) => r["DeletionMark"] !== true)
        .map((r) => ({
          id: guidOf(str(r["Ref_Key"])),
          label: `${str(r["Description"])} (${str(r["Code"])})`,
          code: str(r["Code"]),
        })),
      "Передайте буквенный (KZT, USD) или цифровой (398, 840) код.",
    );
  }
}

const accountLabel = (a: OrgBankAccount) =>
  `${a.name}${a.number && !a.name.includes(a.number) ? `, ${a.number}` : ""} (${a.ref})`;
const accountOption = (a: OrgBankAccount): Option => ({
  id: a.ref,
  label: accountLabel(a),
  name: a.name,
  number: a.number,
});
const ibanKey = (s: string) => s.replace(/[\s-]/g, "").toUpperCase();

/**
 * Банковский счёт организации (СтруктурнаяЕдиница): guid, IBAN (целиком или часть) или часть названия; среди счетов
 * этой организации. Счёт самого поставщика (модель путает «куда платить» со «счётом оплаты») — supplierAccount: в
 * документе такого реквизита нет, вызывающий подставит счёт организации с предупреждением. Несколько подходящих, чужой
 * или неизвестный счёт — уточнение со счетами организации (основной первым), чей счёт — в reason; счетов нет — 422.
 */
async function pickBankAccount(
  conn: Connection,
  org: Organization,
  supplier: Supplier,
  accounts: OrgBankAccount[],
  value: string,
): Promise<{ account?: OrgBankAccount; supplierAccount?: string; choice?: Choice }> {
  const t = value.trim();
  const guid = GUID_IN_TEXT.exec(t)?.[0];
  const iban = ibanKey(t);
  let hits: OrgBankAccount[];
  if (guid) hits = accounts.filter((a) => sameRef(a.ref, guid));
  else {
    const exact = accounts.filter((a) => ibanKey(a.number) === iban || textKey(a.name) === textKey(t));
    hits = exact.length
      ? exact
      : accounts.filter(
          (a) =>
            (iban.length >= 4 && /\d/.test(iban) && ibanKey(a.number).includes(iban)) ||
            (textKey(t).length >= 3 && textKey(a.name).includes(textKey(t))),
        );
  }
  if (hits.length === 1) return { account: hits[0]! };
  const main = await mainBankAccount(conn, org);
  const choose = (reason: string, list: OrgBankAccount[]): { choice: Choice } => {
    const options = [
      ...list.filter((a) => sameRef(a.ref, main)),
      ...list.filter((a) => !sameRef(a.ref, main)),
    ]
      .slice(0, MAX_OPTIONS)
      .map((a) => ({ ...accountOption(a), ...(sameRef(a.ref, main) ? { main: true } : {}) }));
    return {
      choice: {
        field: "bankAccount",
        reason,
        options,
        howTo:
          "Передайте bankAccount — IBAN или guid счёта организации, с которого платят поставщику, или уберите bankAccount — " +
          "возьмётся основной счёт организации (в валюте счёта). Реквизиты поставщика 1С берёт из его карточки.",
        allowedValues: options.map((o) => o.label),
      },
    };
  };
  if (hits.length > 1)
    return choose(`Под «${value}» подходит несколько счетов организации «${org.name}».`, hits);
  // Чужой счёт: СтруктурнаяЕдиница — счёт организации, с которого платят; реквизиты поставщика — в его карточке.
  let owner = "";
  const set = resolveEntity(CATALOGS.bankAccounts, await conn.available());
  if (set && (guid || /^KZ\w{18}$/i.test(iban))) {
    const { rows } = await fetchAll(
      conn.client,
      set,
      {
        filter: guid ? cmp("Ref_Key", "eq", odataGuid(guid)) : cmp("НомерСчета", "eq", odataString(iban)),
        select: ["Ref_Key", "Description", "Owner", "Owner_Type"],
      },
      5,
      5,
    ).catch(() => ({ rows: [] as ODataEntity[] }));
    const foreign = rows[0];
    if (foreign && sameRef(foreign["Owner"], supplier.ref))
      return { supplierAccount: str(foreign["Description"]) };
    if (foreign && /Контрагент/.test(str(foreign["Owner_Type"]))) {
      const cp = await conn.client
        .getEntity(
          `${COUNTERPARTIES}(guid'${guidOf(str(foreign["Owner"]))}')${buildQuery({ select: ["Description"] })}`,
        )
        .catch(() => undefined);
      owner =
        ` Это счёт контрагента${cp ? ` «${str(cp["Description"])}»` : ""}, а не организации: в счёте поставщика ` +
        "указывают счёт организации, с которого платят (реквизиты поставщика 1С берёт из его карточки).";
    } else if (foreign) owner = " Это счёт другого владельца, не этой организации.";
  }
  const what = `Банковский счёт «${value}» не найден среди счетов организации «${org.name}».${owner}`;
  const open = accounts.filter((a) => !a.closed);
  if (open.length) return choose(what, open);
  throw inputProblem(
    "ref_not_found",
    what,
    "bankAccount",
    [],
    "У организации нет открытых банковских счетов в 1С — уберите bankAccount (счёт запишется без СтруктурнаяЕдиница).",
  );
}

/** Элемент простого справочника (склад, единица): guid, код или название; не найден — 422 с полным списком. */
async function pickCatalog(
  conn: Connection,
  sets: readonly string[],
  value: string,
  param: string,
  title: string,
): Promise<{ ref: string; name: string }> {
  const available = await conn.available();
  const set = sets.find((s) => available.has(s));
  if (!set) throw new InputError(`Справочник «${title}» не опубликован в OData — ${param} не заполнить.`);
  const t = value.trim();
  const r = await catalogCandidates(conn, set, GUID_IN_TEXT.exec(t)?.[0] ?? t, {
    select: await selectable(conn, set, ["Code", "НаименованиеПолное"]),
    scan: 21,
  });
  const literal = r.candidates.filter(
    (h) => h.literal || textKey(str(h.row["НаименованиеПолное"])) === textKey(t),
  );
  if (r.status === "found" && r.match) return { ref: r.match.ref, name: r.match.name };
  if (literal.length === 1) return { ref: literal[0]!.ref, name: literal[0]!.name };
  if (r.how === "contains" && r.total === 1 && r.candidates[0])
    return { ref: r.candidates[0].ref, name: r.candidates[0].name };
  const { rows } = await fetchAll(
    conn.client,
    set,
    { select: await selectable(conn, set, ["Ref_Key", "Description", "Code", "DeletionMark", "IsFolder"]) },
    50,
    MAX_OPTIONS + 1,
  );
  throw inputProblem(
    r.candidates.length > 1 ? "ambiguous_reference" : "ref_not_found",
    `${title}: «${value}» ${r.candidates.length > 1 ? "подходит к нескольким элементам" : "не найден(а)"}.`,
    param,
    (r.candidates.length > 1 ? r.candidates.map((h) => h.row) : rows.filter(live)).map((x) => ({
      id: guidOf(str(x["Ref_Key"])),
      label: `${str(x["Description"])} (${str(x["Code"]) ? `код ${str(x["Code"])}, ` : ""}${guidOf(str(x["Ref_Key"]))})`,
      name: str(x["Description"]),
    })),
  );
}

// ─── План и запись ───────────────────────────────────────────────────────────────────────────────────────────────

interface Blocker {
  code: string;
  field: string;
  message: string;
}

interface Line {
  n: number;
  kind: "goods" | "services";
  item?: Item | undefined;
  content?: string | undefined;
  quantity: number;
  price: number;
  amount: number;
  unitRef?: string | undefined;
  rate?: VatRate | undefined;
  vat: number;
}

interface Duplicate {
  ref: string;
  number: string;
  date: string;
  incomingNumber?: string | undefined;
  incomingDate?: string | undefined;
  total: number;
  posted: boolean;
  reason: string;
}

const day = (v: unknown): string | undefined => {
  const s = str(v).slice(0, 10);
  return s && s !== EMPTY_DATE ? s : undefined;
};
const docNumber = (n: string) => n.replace(/^0+(?=\d)/, "");

/** Сумма строки: переданная (она главная) или количество × цена; нет ни того, ни другого — 422. */
function lineAmount(l: SupplierInvoiceLine, i: number): number {
  if (l.amount !== undefined) return l.amount;
  if (l.price === undefined)
    throw new ProblemError({
      code: "missing_fields",
      what: `Строка ${i + 1}: нет суммы — передайте amount (сумма строки) или price (цена) и quantity.`,
      param: `lines[${i}].amount`,
      status: 422,
    });
  return round2((l.quantity ?? 1) * l.price);
}

/** Цена пересчитана из суммы: переданная цена, цена × количество и была ли она без НДС при сумме с НДС. */
interface PriceRecalc {
  given: number;
  product: number;
  withoutVat: boolean;
}

/**
 * Количество и цена строки при сумме `amount`. Только сумма — количество 1 и цена = сумма; цена и сумма без количества
 * — количество = сумма / цена, если делится (целое — сначала, затем целое с НДС сверх цены, затем дробное). Сумма
 * главная (как в форме 1С при вводе суммы): количество × цена ≠ сумме — цена = сумма / количество, recalc — исходные
 * цифры для предупреждения; цена без НДС при сумме с НДС (amountIncludesVat, ставка pct) — тоже так.
 */
function linePrice(
  l: SupplierInvoiceLine,
  amount: number,
  pct: number,
  included: boolean,
): { quantity: number; price: number; recalc?: PriceRecalc } {
  if (l.amount === undefined) return { quantity: l.quantity ?? 1, price: l.price! };
  if (l.price === undefined) {
    const quantity = l.quantity ?? 1;
    return { quantity, price: round2(amount / quantity) };
  }
  const price = l.price;
  const gross = included && pct > 0 ? 1 + pct / 100 : 1;
  const near = (product: number, tolerance: number) => Math.abs(product - amount) <= tolerance;
  const vatTolerance = Math.max(1, amount * 0.001);
  let quantity = l.quantity;
  if (quantity === undefined && price > 0) {
    const plain = Math.round(amount / price);
    const withVat = Math.round(amount / (price * gross));
    const fraction = Math.round((amount / price) * 1000) / 1000;
    quantity =
      plain >= 1 && near(round2(plain * price), 0.01)
        ? plain
        : gross > 1 && withVat >= 1 && near(withVat * price * gross, vatTolerance)
          ? withVat
          : near(round2(round2(amount / price) * price), 0.01)
            ? fraction
            : 1;
  }
  quantity ??= 1;
  const product = round2(quantity * price);
  if (near(product, 0.01)) return { quantity, price };
  return {
    quantity,
    price: round2(amount / quantity),
    recalc: { given: price, product, withoutVat: gross > 1 && near(product * gross, vatTolerance) },
  };
}

/** Основной банковский счёт организации (ОсновнойБанковскийСчет_Key); не прочитан — undefined. */
async function mainBankAccount(conn: Connection, org: Organization): Promise<string | undefined> {
  const set = resolveEntity(CATALOGS.organizations, await conn.available());
  if (!set) return undefined;
  try {
    const r = await conn.client.getEntity(
      `${set}(guid'${guidOf(org.ref)}')${buildQuery({ select: ["ОсновнойБанковскийСчет_Key"] })}`,
    );
    return realRef(r["ОсновнойБанковскийСчет_Key"]);
  } catch {
    return undefined;
  }
}

/** Счета поставщика этой организации (не помеченные): тот же входящий номер (и дата) или та же сумма и дата. */
async function findDuplicates(
  conn: Connection,
  org: Organization,
  supplier: Supplier,
  q: { incomingNumber?: string | undefined; incomingDate?: string | undefined; date: string; total: number },
): Promise<Duplicate[]> {
  const select = await selectable(conn, SET, [
    "Ref_Key",
    "DeletionMark",
    "Number",
    "Date",
    "Posted",
    "НомерВходящегоДокумента",
    "ДатаВходящегоДокумента",
    "СуммаДокумента",
  ]);
  const rows = await fetchMatches(
    conn.client,
    SET,
    {
      filter: and(
        cmp("Контрагент_Key", "eq", odataGuid(supplier.ref)),
        cmp("Организация_Key", "eq", odataGuid(org.ref)),
        cmp("DeletionMark", "eq", "false"),
      ),
      select,
    },
    conn.behavior.pageSize,
  );
  const wanted = q.incomingNumber ? numberKey(q.incomingNumber) : "";
  const out: Duplicate[] = [];
  for (const r of activeDocuments(rows)) {
    const number = str(r["НомерВходящегоДокумента"]);
    const incoming = day(r["ДатаВходящегоДокумента"]);
    const total = Number(r["СуммаДокумента"] ?? 0);
    const sameNumber =
      !!wanted &&
      numberKey(number) === wanted &&
      (!q.incomingDate || !incoming || incoming === q.incomingDate);
    const sameSum =
      Math.abs(total - q.total) < 0.005 &&
      (day(r["Date"]) === q.date || (!!q.incomingDate && incoming === q.incomingDate));
    if (!sameNumber && !sameSum) continue;
    out.push({
      ref: guidOf(str(r["Ref_Key"])),
      number: docNumber(str(r["Number"])),
      date: day(r["Date"]) ?? "",
      ...(number ? { incomingNumber: number } : {}),
      ...(incoming ? { incomingDate: incoming } : {}),
      total,
      posted: r["Posted"] === true,
      reason: sameNumber ? "тот же входящий номер" : "та же сумма и дата",
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref));
}

const only = (meta: EntityMeta | undefined, fields: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(fields).filter(
      ([k, v]) => v !== undefined && v !== "" && (!meta || meta.properties.some((p) => p.name === k)),
    ),
  ) as Record<string, string | number | boolean>;

/** Уточнение (ready:false): варианты по полям, вопросы; операции нет. */
function needsChoice(conn: Connection, choices: Choice[], context: Record<string, unknown>): CallToolResult {
  return ok({
    dryRun: true,
    ready: false,
    database: conn.cfg.name,
    ...context,
    choices,
    questions: choices.map((c) => ({
      field: c.field,
      text: choiceText(c),
      options: c.options.map((o) => ({
        value: o.id,
        label: o.label,
        ...(o.recommended ? { recommended: true } : {}),
      })),
    })),
    note: "Нужно уточнение — выберите вариант (value) и повторите предпросмотр с ним. Ничего не создано.",
  });
}

async function supplierInvoice(conn: Connection, a: Input): Promise<CallToolResult> {
  const warn = (w: CallWarning) => noteCallWarning(w);
  const notes: string[] = [];
  const org = await pickOrganization(conn, a.organization);
  const date = a.date ?? kzNow().date;

  // Поставщик и договор: договор ищется среди договоров найденного поставщика. Поставщик не определён — договор и счёт
  // организации не проверяются, номенклатура — да: все уточнения одним ответом.
  const found = await resolveSupplier(conn, a.supplier, warn);
  const supplier = found.supplier;
  const choices: Choice[] = found.choice ? [found.choice] : [];
  const resolved: { contract?: Contract; choice?: Choice; noContract?: boolean } = supplier
    ? await resolveContract(conn, supplier, org, a.contract, warn)
    : {};
  // Карточка без договора: понятное имя, без guid (нулевой guid человеку не показываем).
  const noContractView = resolved.noContract ? { name: "Без договора" } : undefined;
  if (resolved.choice) choices.push(resolved.choice);

  // Номенклатура строк: точные названия — одним чтением; несколько подходящих — уточнение по строке.
  const exact = await exactItems(
    conn,
    a.lines.map((l) => l.nomenclature ?? (l.kind !== "goods" ? (l.content ?? "") : "")),
  );
  const items: Array<Item | undefined> = [];
  for (const [i, l] of a.lines.entries()) {
    const param = `lines[${i}].nomenclature`;
    if (!l.nomenclature?.trim()) {
      // Услуга только с содержанием: номенклатура с тем же названием есть — подставляем (как выбор в форме 1С).
      const same = l.content ? (exact.get(textKey(l.content)) ?? []).filter(live) : [];
      const item = same.length === 1 && same[0]!["Услуга"] === true ? itemOf(same[0]!) : undefined;
      if (item)
        warn({
          code: "nomenclature_from_content",
          param,
          to: item.name,
          detail: `Строка ${i + 1}: номенклатура не передана — взята «${item.name}» (код ${item.code}) с тем же названием, что и содержание.`,
        });
      items.push(item);
      continue;
    }
    const m = await findItem(conn, l.nomenclature, exact);
    if (m.status === "found") {
      items.push(m.item);
      if (m.approximate)
        warn({
          code: "approximate_match",
          param,
          from: l.nomenclature,
          to: m.item.name,
          detail: `Строка ${i + 1}: номенклатура «${m.item.name}» подобрана — ${m.approximate}. Проверьте.`,
        });
      continue;
    }
    items.push(undefined);
    if (m.status === "choose") {
      choices.push({
        field: param,
        reason: `Строка ${i + 1}: ${m.reason}`,
        options: m.items.slice(0, MAX_OPTIONS).map(itemOption),
        howTo: `Передайте ${param} — guid или код нужной номенклатуры.`,
      });
      continue;
    }
    // Товар или guid/код не найдены, либо есть единственная почти совпадающая позиция (все значимые слова с точностью до
    // окончаний; явной услуге — только услуга) — уточнение с похожими (не 422, не молчаливая подстановка): выбрать
    // похожую, завести номенклатуру или, для услуги, передать строку без nomenclature — только content.
    const rec = m.recommended && (l.kind !== "services" || m.recommended.service) ? m.recommended : undefined;
    if (m.byRef || l.kind === "goods" || rec) {
      const options = m.similar
        .slice(0, 10)
        .map((x) => ({ ...itemOption(x), ...(rec && sameRef(x.ref, rec.ref) ? { recommended: true } : {}) }));
      choices.push({
        field: param,
        reason:
          `Строка ${i + 1}: ${m.byRef ? `номенклатуры с guid/кодом «${l.nomenclature}» нет (или она помечена на удаление)` : `${l.kind === "goods" ? "товар" : "номенклатура"} «${l.nomenclature}» не найден${l.kind === "goods" ? "" : "а"} в номенклатуре базы`}` +
          (rec
            ? ` — похоже, это «${rec.name}» (код ${rec.code}, ${rec.service ? "услуга" : "товар"}): в названии все слова и числа запроса. Подтвердите выбором (recommended) или передайте другую.`
            : options.length
              ? " — есть похожие."
              : "."),
        options,
        howTo:
          `Передайте ${param} — guid или код подходящей позиции${options.length ? " из вариантов" : ""}. Нужной нет — заведите ` +
          "номенклатуру: write.catalog.create_nomenclature, затем повторите. Это услуга — передайте строку без nomenclature, " +
          "только content (содержание) и kind=services.",
        ...(options.length ? { allowedValues: options.map((o) => o.label) } : {}),
        useTool: "write.catalog.create_nomenclature",
      });
      continue;
    }
    const similarText = m.similar.length
      ? ` Похожие: ${m.similar
          .slice(0, 5)
          .map((x) => `«${x.name}»`)
          .join(", ")} — если подходит, передайте её guid или код.`
      : "";
    // Явная услуга (kind=services, строка из «Услуги»/services) — сразу строка с содержанием, без номенклатуры.
    if (l.kind === "services") {
      warn({
        code: "nomenclature_not_found_service_content",
        param,
        from: l.nomenclature,
        detail:
          `Строка ${i + 1}: номенклатура «${l.nomenclature}» не найдена — строка услуги с содержанием «${l.content ?? l.nomenclature}», без номенклатуры.` +
          similarText,
      });
      continue;
    }
    warn({
      code: "nomenclature_not_found",
      param,
      detail:
        `Строка ${i + 1}: номенклатура «${l.nomenclature}» не найдена — строка услуги с содержанием «${l.content ?? l.nomenclature}», без номенклатуры.` +
        similarText,
    });
  }
  // Счёт организации для оплаты (СтруктурнаяЕдиница): чужой, неизвестный или неоднозначный — уточнение вместе с прочими.
  const accounts = await orgBankAccountsWithCurrency(conn, org.ref);
  const picked =
    a.bankAccount && supplier ? await pickBankAccount(conn, org, supplier, accounts, a.bankAccount) : {};
  if (picked.choice) choices.push(picked.choice);
  const supplierView = supplier && {
    name: supplier.name,
    ...(supplier.bin ? { bin: supplier.bin } : {}),
    ref: supplier.ref,
  };
  if (choices.length || !supplier)
    return needsChoice(conn, choices, {
      organization: org.name,
      ...(supplierView ? { supplier: supplierView } : {}),
      ...(resolved.contract
        ? { contract: { name: resolved.contract.name, ref: resolved.contract.ref } }
        : {}),
      ...(noContractView ? { contract: noContractView } : {}),
    });
  // Пустой guid — счёт без договора: contract нет, валюта — явная или тенге, курс — по ней.
  const contract = resolved.contract;

  // НДС: учитывать — если задано или в строках есть ставка/сумма НДС; ставка строки — заданная, номенклатуры, 16 %.
  const rates = await vatRates(conn);
  const vatGiven = a.lines.some(
    (l) =>
      (l.vatAmount ?? 0) > 0 ||
      (!!l.vatRate &&
        !WITHOUT_VAT.test(l.vatRate.replace(/[.%]/g, "").trim()) &&
        vatKey(l.vatRate) !== "без ндс"),
  );
  const applyVat = a.applyVat ?? vatGiven;
  const included = a.amountIncludesVat ?? true;
  const noVat = rates.find((r) => r.key === "без ндс");
  const basic = rates.find((r) => r.key === "16%");
  const lines: Line[] = [];
  // Один кэш на подготовку счёта: политика и прежние документы читаются один
  // раз, повторные неоднозначные строки разбирают их локально. Живёт только
  // внутри этой подготовки — пользователей и базы не смешивает.
  const vatEvidenceCache = createSupplierVatEvidenceCache();
  for (const [i, l] of a.lines.entries()) {
    const item = items[i];
    const kind: Line["kind"] = l.kind ?? (item ? (item.service ? "services" : "goods") : "services");
    if (l.kind && item && item.service !== (l.kind === "services"))
      warn({
        code: "kind_differs",
        param: `lines[${i}].kind`,
        detail: `Строка ${i + 1}: «${item.name}» в 1С — ${item.service ? "услуга" : "товар"}, а передано kind=${l.kind}: строка пойдёт в «${l.kind === "goods" ? "Товары" : "Услуги"}».`,
      });
    if (kind === "goods" && !item)
      throw new ProblemError({
        code: "missing_fields",
        what: `Строка ${i + 1}: товар без номенклатуры — для «Товары» нужна номенклатура (nomenclature).`,
        hint: "Передайте nomenclature (guid, код или название товара) или kind=services для услуги.",
        param: `lines[${i}].nomenclature`,
        status: 422,
      });
    // Содержание услуги — как форма 1С при выборе номенклатуры: полное наименование, если не передано своё.
    const content = kind === "services" ? (l.content ?? item?.fullName ?? l.nomenclature) : undefined;
    if (kind === "services" && !item && !content)
      throw new ProblemError({
        code: "missing_fields",
        what: `Строка ${i + 1}: нет ни номенклатуры, ни содержания услуги.`,
        hint: "Передайте nomenclature (номенклатура) или content (содержание услуги).",
        param: `lines[${i}].nomenclature`,
        status: 422,
      });
    if (kind === "goods" && l.content)
      warn({
        code: "ignored_field",
        param: `lines[${i}].content`,
        detail: `Строка ${i + 1}: содержание у товара не пишется (в «Товары» нет колонки «Содержание») — пропущено.`,
      });
    const amount = lineAmount(l, i);
    const param = `lines[${i}].vatRate`;
    const itemRate = item?.vatRef ? rates.find((r) => sameRef(r.ref, item.vatRef)) : undefined;
    // Ставка по сумме НДС строки — когда переданная не найдена в справочнике или ставка по умолчанию не сходится с НДС.
    const inferred =
      a.applyVat !== false && l.vatAmount !== undefined
        ? rateFromVat(rates, l.vatAmount, amount, included)
        : undefined;
    const inferredWarning = (why: string, r: VatRate) =>
      warn({
        code: "vat_rate_inferred",
        param,
        ...(l.vatRate ? { from: l.vatRate } : {}),
        to: r.name,
        detail:
          `Строка ${i + 1}: ${why} — по НДС ${money(l.vatAmount!)} от суммы ${money(amount)} (${included ? "в т.ч." : "сверху"}) ` +
          `это ставка ${r.name}: подставлена она. Проверьте по счёту поставщика.`,
      });
    let rate: VatRate | undefined;
    if (l.vatRate) {
      rate = findRate(rates, l.vatRate);
      if (!rate && inferred) {
        rate = inferred;
        inferredWarning(`ставки «${l.vatRate}» нет в справочнике «Ставки НДС» этой базы`, rate);
      } else if (!rate && GUID_IN_TEXT.test(l.vatRate)) {
        // guid ставки из другой базы: ставка номенклатуры, иначе основная 16 %.
        rate = itemRate ?? basic;
        if (!rate) throw rateProblem(rates, l.vatRate, param);
        warn({
          code: "vat_rate_substituted",
          param,
          from: l.vatRate,
          to: rate.name,
          detail:
            `Строка ${i + 1}: ставки НДС ${l.vatRate} нет в справочнике «Ставки НДС» этой базы (guid из другой базы?) — ` +
            `взята ${itemRate ? `ставка номенклатуры «${item!.name}»` : "основная ставка"} ${rate.name}. Если в счёте поставщика другая — передайте vatRate («16%», «Без НДС»).`,
        });
      } else if (!rate) throw rateProblem(rates, l.vatRate, param);
    } else if (applyVat) {
      // Явный ноль НДС без ставки: ставка номенклатуры с положительным процентом не должна молча
      // перебивать заданный ноль — это противоречие, его решает бухгалтер выбором из совместимых.
      const explicitZeroVat =
        l.vatAmount === 0 && !l.vatRate && (!itemRate || itemRate.percent > 0);
      const significantZeroVat =
        explicitZeroVat &&
        rates.some((r) => r.percent > 0 && round2(vatAt(amount, r.percent, included)) !== 0);
      if (significantZeroVat) {
        const compatible = zeroVatRates(rates);
        if (compatible.length) {
          // Контекст для бухгалтера: политика организации и прежние документы того же поставщика — только
          // справкой в текст вопроса, варианты и правила не меняются; без доказательств — прежний вопрос.
          let reason =
            `В строке ${i + 1} на сумму ${money(amount)} НДС равен нулю. По нулю на такой сумме ставку не определить.`;
          try {
            const context = await supplierVatContext(
              conn,
              {
                organization: org.ref,
                supplier: supplier.ref,
                contract: resolved.contract?.ref,
                currency: resolved.contract?.currencyRef,
                date,
                line: { kind, itemRef: item?.ref, content: content ?? l.content ?? l.nomenclature },
                rates,
              },
              vatEvidenceCache,
            );
            if (context.sentence) reason += ` ${context.sentence}`;
          } catch {
            // Молча оставляем прежний безопасный вопрос.
          }
          choices.push({
            field: param,
            reason,
            options: compatible.map((r) => ({ id: r.ref, label: r.name, name: r.name })),
            howTo: "Какую ставку указал поставщик?",
            allowedValues: compatible.map((r) => r.name),
          });
        } else {
          choices.push({
            field: param,
            reason:
              `Строка ${i + 1}: сумма ${money(amount)} (${included ? "в т.ч." : "сверху"}), НДС — 0, ` +
              `а подходящей нулевой ставки в справочнике нет. Уточните ставку у бухгалтера.`,
            options: [],
            howTo: "Проверьте ставку в счёте поставщика и справочнике 1С.",
          });
        }
        continue;
      }
      rate = itemRate ?? basic;
      if (inferred && (!rate || Math.abs(vatAt(amount, rate.percent, included) - l.vatAmount!) > 1)) {
        inferredWarning(
          `ставка НДС не задана${rate ? `, а по ${itemRate ? "номенклатуре" : "умолчанию"} вышла бы ${rate.name}` : ""}`,
          inferred,
        );
        rate = inferred;
      } else if (!item?.vatRef && rate)
        warn({
          code: "vat_rate_default",
          param,
          detail: `Строка ${i + 1}: ставка НДС не задана — ${rate.name} (основная ставка). Если в счёте поставщика другая — передайте vatRate.`,
        });
    } else rate = noVat;
    if (!applyVat && rate && rate.percent > 0)
      throw new ProblemError({
        code: "conflicting_params",
        what: `Строка ${i + 1}: ставка ${rate.name}, а applyVat=false (без НДС).`,
        hint: "Уберите vatRate или передайте applyVat=true.",
        param: "applyVat",
        status: 422,
      });
    const pct = applyVat && rate ? rate.percent : 0;
    // Сумма главная: количество × цена не сходится — цена пересчитывается из суммы (как форма 1С при вводе суммы).
    const { quantity, price, recalc } = linePrice(l, amount, pct, included);
    if (recalc)
      warn({
        code: "price_recalculated",
        param: `lines[${i}].price`,
        from: recalc.given,
        to: price,
        detail: recalc.withoutVat
          ? `Строка ${i + 1}: ${quantity} × ${recalc.given} = ${money(recalc.product)} — цена без НДС, а сумма ${money(amount)} ` +
            `с НДС ${rate?.name} (amountIncludesVat=true). Сумма главная: цена с НДС = ${money(amount)} / ${quantity} = ${price}.`
          : `Строка ${i + 1}: количество × цена = ${quantity} × ${recalc.given} = ${money(recalc.product)}, а сумма — ${money(amount)}. ` +
            `Сумма главная (как в форме 1С при вводе суммы): цена пересчитана — ${money(amount)} / ${quantity} = ${price}. Проверьте по счёту поставщика.`,
      });
    const computed = vatAt(amount, pct, included);
    const vat = l.vatAmount ?? computed;
    if (vat > 0 && pct === 0)
      throw new ProblemError({
        code: "conflicting_params",
        what: `Строка ${i + 1}: сумма НДС ${vat}, а ставка — ${rate?.name ?? "без НДС"}${applyVat ? "" : " (applyVat=false)"}.`,
        hint: "Передайте vatRate строки (например «16%») или уберите vatAmount.",
        param: `lines[${i}].vatAmount`,
        status: 422,
      });
    if (l.vatAmount !== undefined && Math.abs(l.vatAmount - computed) > 0.01)
      warn({
        code: "vat_differs",
        param: `lines[${i}].vatAmount`,
        detail: `Строка ${i + 1}: НДС ${l.vatAmount} отличается от расчётного по ставке ${rate?.name} (${computed}) — записан как в счёте поставщика.`,
      });
    let unit: string | undefined;
    if (kind === "goods")
      unit = l.unit
        ? (await pickCatalog(conn, UNITS, l.unit, `lines[${i}].unit`, "Единица измерения")).ref
        : item?.unitRef;
    lines.push({ n: i + 1, kind, item, content, quantity, price, amount, unitRef: unit, rate, vat });
  }
  if (choices.length)
    return needsChoice(conn, choices, {
      organization: org.name,
      ...(supplierView ? { supplier: supplierView } : {}),
      ...(resolved.contract
        ? { contract: { name: resolved.contract.name, ref: resolved.contract.ref } }
        : {}),
      ...(noContractView ? { contract: noContractView } : {}),
    });
  const sum = round2(lines.reduce((s, l) => s + l.amount, 0));
  const vatSum = round2(lines.reduce((s, l) => s + l.vat, 0));
  const total = round2(applyVat && !included ? sum + vatSum : sum);
  if (!(total > 0))
    throw new ProblemError({
      code: "invalid_value",
      what: `Итог счёта ${total} — должен быть больше нуля.`,
      param: "lines",
      status: 422,
    });
  if (a.total !== undefined && Math.abs(a.total - total) > 0.01)
    throw new ProblemError({
      code: "invalid_value",
      what:
        `Итог по строкам ${money(total)} (сумма ${money(sum)}, НДС ${money(vatSum)} ${applyVat ? (included ? "в т.ч." : "сверху") : "—"}), ` +
        `а передан total=${money(a.total)}.`,
      hint: "Сверьте строки со счётом поставщика (суммы, НДС «в т.ч.» или сверху — amountIncludesVat) или уберите total.",
      param: "total",
      status: 422,
    });

  // Валюта: заданная, иначе валюта договора, иначе тенге; курс — валюты взаиморасчётов (договора) на дату счёта.
  // Без договора контрактной валюты нет: явная валюта сохраняется, иначе тенге; неизвестную не выдумываем.
  const tenge = await tengeRef(conn);
  const contractCurrency = contract?.currencyRef ? await currencyByRef(conn, contract.currencyRef) : undefined;
  const currency = a.currency
    ? await pickCurrency(conn, a.currency)
    : (contractCurrency ?? (await currencyByRef(conn, tenge)));
  if (contractCurrency && currency && !sameRef(contractCurrency.ref, currency.ref))
    warn({
      code: "currency_differs",
      param: "currency",
      detail: `Валюта счёта ${currency.name} отличается от валюты взаиморасчётов договора (${contractCurrency.name}) — курс взаиморасчётов взят по валюте договора. Проверьте.`,
    });
  const settlement = contractCurrency ?? currency;
  const rate = settlement ? await rateForDocument(conn, settlement, date) : undefined;
  if (settlement && !rate)
    warn({
      code: "rate_missing",
      param: "currency",
      detail: `Курса ${settlement.name} на ${ruDate(date)} в регистре «Курсы валют» нет — курс взаиморасчётов не заполнен; загрузите курсы в 1С.`,
    });

  // Счёт организации для оплаты (СтруктурнаяЕдиница): переданный — проверка валюты; иначе основной в валюте счёта.
  let bank = picked.account;
  if (bank) {
    const pick = pickBankForCurrency(accounts, currency, { explicitRef: bank.ref, tengeRef: tenge });
    if (pick.note) warn({ code: "bank_currency", param: "bankAccount", detail: pick.note });
  }
  if (!bank && accounts.length) {
    const pick = pickBankForCurrency(accounts, currency, {
      preferredRef: await mainBankAccount(conn, org),
      tengeRef: tenge,
    });
    bank = accounts.find((x) => sameRef(x.ref, pick.ref));
    if (pick.note) notes.push(pick.note);
    if (picked.supplierAccount)
      warn({
        code: "supplier_bank_account",
        param: "bankAccount",
        detail:
          `«${a.bankAccount}» — счёт самого поставщика: в счёте поставщика (СтруктурнаяЕдиница) указывают счёт организации, ` +
          `с которого платят, реквизиты поставщика 1С берёт из его карточки. Подставлен счёт организации${bank ? ` «${bank.name}»` : ""}.`,
      });
  }

  // Склад — только для товаров: заданный или единственный склад базы.
  const hasGoods = lines.some((l) => l.kind === "goods");
  let warehouse: { ref: string; name: string } | undefined;
  if (a.warehouse) warehouse = await pickCatalog(conn, [WAREHOUSES], a.warehouse, "warehouse", "Склад");
  else if (hasGoods && (await conn.available()).has(WAREHOUSES)) {
    const { rows } = await fetchAll(
      conn.client,
      WAREHOUSES,
      { select: await selectable(conn, WAREHOUSES, ["Ref_Key", "Description", "IsFolder", "DeletionMark"]) },
      50,
      51,
    );
    const list = rows.filter(live);
    const main =
      list.length === 1 ? list : list.filter((r) => textKey(str(r["Description"])) === "основной склад");
    if (main.length === 1) {
      warehouse = { ref: guidOf(str(main[0]!["Ref_Key"])), name: str(main[0]!["Description"]) };
      if (list.length > 1)
        notes.push(
          `Склад не указан — взят «${warehouse.name}» (в базе складов ${list.length}); другой — передайте warehouse.`,
        );
    } else if (list.length)
      notes.push(
        `Склад не указан, в базе их ${list.length}: ${list
          .slice(0, 10)
          .map((r) => `«${str(r["Description"])}»`)
          .join(", ")} — документ запишется без склада; нужен — передайте warehouse.`,
      );
  }

  // Названия единиц для карточки.
  const unitNames = new Map<string, string>();
  if (hasGoods) {
    const available = await conn.available();
    const set = UNITS.find((s) => available.has(s));
    if (set) {
      const { rows } = await fetchAll(conn.client, set, { select: ["Ref_Key", "Description"] }, 200, 1000);
      for (const r of rows) unitNames.set(guidOf(str(r["Ref_Key"])).toLowerCase(), str(r["Description"]));
    }
  }

  // Проверки до записи: дата запрета изменения, счёт с тем же входящим номером.
  const blockers: Blocker[] = [];
  const closing = await closingDate(conn, org.ref);
  if (closing.date && date <= closing.date)
    blockers.push({
      code: "period_closed",
      field: "date",
      message: `Период закрыт: дата запрета изменения ${ruDate(closing.date)} — счёт от ${ruDate(date)} 1С не запишет. Передайте date позже даты запрета или откройте период в 1С.`,
    });
  else if (closing.state === "unknown")
    notes.push(
      "Дата запрета изменения не проверена: в OData не опубликованы её константа и регистр. Если период закрыт, 1С откажет при записи.",
    );
  const duplicates = await findDuplicates(conn, org, supplier, {
    incomingNumber: a.incomingNumber,
    incomingDate: a.incomingDate,
    date,
    total,
  });
  const sameNumber = duplicates.filter((d) => d.reason === "тот же входящий номер");
  const dupText = (list: Duplicate[]) =>
    list
      .map(
        (d) =>
          `№ ${d.number} от ${ruDate(d.date)}${d.incomingNumber ? ` (вх. № ${d.incomingNumber}${d.incomingDate ? ` от ${ruDate(d.incomingDate)}` : ""})` : ""} на ${money(d.total)}${d.posted ? ", проведён" : ""}`,
      )
      .join("; ");
  if (sameNumber.length && !a.allowDuplicate)
    blockers.push({
      code: "duplicate_incoming_number",
      field: "allowDuplicate",
      message: `У «${supplier.name}» уже есть счёт с входящим номером «${a.incomingNumber}»: ${dupText(sameNumber)}. Откройте его; если нужен ещё один документ — передайте allowDuplicate=true.`,
    });
  else if (duplicates.length)
    warn({
      code: "possible_duplicate",
      param: sameNumber.length ? "allowDuplicate" : "incomingNumber",
      detail: `Похожие счета поставщика (${duplicates
        .map((d) => d.reason)
        .filter((r, i, x) => x.indexOf(r) === i)
        .join(
          ", ",
        )}): ${dupText(duplicates)}.${sameNumber.length ? " Создаётся ещё один (allowDuplicate=true)." : ""}`,
    });

  // Карточка: всё, что будет записано, — с названиями.
  const unitName = (ref?: string) => (ref ? (unitNames.get(ref.toLowerCase()) ?? ref) : undefined);
  const lineView = lines.map((l) => ({
    line: l.n,
    table: l.kind === "goods" ? "Товары" : "Услуги",
    ...(l.item ? { nomenclature: l.item.name, nomenclatureRef: l.item.ref } : { nomenclature: null }),
    ...(l.content ? { content: l.content } : {}),
    quantity: l.quantity,
    ...(l.kind === "goods" && l.unitRef ? { unit: unitName(l.unitRef) } : {}),
    price: l.price,
    amount: l.amount,
    vatRate: l.rate?.name ?? null,
    vatAmount: l.vat,
  }));
  const totals = { amount: sum, vat: vatSum, total };
  const summary = {
    database: conn.cfg.name,
    organization: org.name,
    supplier: supplierView,
    contract: contract
      ? { name: contract.name, kind: contractKindText(contract.kind), ref: contract.ref }
      : { name: "Без договора" },
    date,
    ...(a.incomingNumber ? { incomingNumber: a.incomingNumber } : {}),
    ...(a.incomingDate ? { incomingDate: a.incomingDate } : {}),
    currency: currency ? `${currency.name} (${currency.code})` : null,
    ...(settlement && rate ? { rate: rateText(settlement, rate) } : {}),
    ...(bank ? { bankAccount: { name: bank.name, number: bank.number, ref: bank.ref } } : {}),
    ...(a.paymentCode ? { paymentCode: a.paymentCode } : {}),
    ...(warehouse ? { warehouse: warehouse.name } : {}),
    ...(a.comment ? { comment: a.comment } : {}),
    amountIncludesVat: applyVat && included,
    applyVat,
    lines: lineView,
    totals,
    possibleDuplicates: duplicates,
  };
  notes.unshift(
    `Счёт поставщика «${supplier.name}»${a.incomingNumber ? ` № ${a.incomingNumber}` : ""}${a.incomingDate ? ` от ${ruDate(a.incomingDate)}` : ""}: ` +
      `строк ${lines.length} (услуг ${lines.filter((l) => l.kind === "services").length}, товаров ${lines.filter((l) => l.kind === "goods").length}), ` +
      `сумма ${money(sum)}, НДС ${applyVat ? `${money(vatSum)} ${included ? "в т.ч." : "сверху"}` : "не учитывается"}, итог ${money(total)} ${currency?.name ?? ""}`.trim() +
      ".",
    "Счёт поставщика создаётся без проведения: проводок он не делает (регистрирует входящий счёт к оплате).",
    ...(noContractView
      ? [
          "Договор не выбран. Счёт будет записан без договора и без проведения.",
        ]
      : []),
  );

  if (blockers.length) {
    if (a.confirm)
      throw new ProblemError({
        code: "precondition_failed",
        what: `Счёт поставщика не создан: ${blockers.map((b) => b.message).join(" ")}`,
        hint: "Ничего не записано. Исправьте причину и сделайте новый предпросмотр.",
        param: blockers[0]!.field,
        details: { blockers, possibleDuplicates: duplicates },
        status: 409,
      });
    return ok({
      dryRun: true,
      ready: false,
      ...summary,
      blockers,
      questions: blockers.map((b) => ({ field: b.field, text: b.message })),
      notes,
      note: "Предпросмотр: запись невозможна, пока есть blockers. Ничего не создано.",
    });
  }

  const responsible = await responsibleFields(conn, a.responsibleRef, notes);
  const meta = await conn.getMetadata();
  const em = meta.entities.get(SET);
  const row = (table: string, fields: Record<string, unknown>) =>
    only(meta.entities.get(`${SET}_${table}`), fields);
  const common = (l: Line) => ({
    Количество: l.quantity,
    Цена: l.price,
    Сумма: l.amount,
    СтавкаНДС_Key: l.rate?.ref,
    СуммаНДС: l.vat,
  });
  const goods = lines
    .filter((l) => l.kind === "goods")
    .map((l) =>
      row("Товары", {
        Номенклатура_Key: l.item?.ref,
        ЕдиницаИзмерения_Key: l.unitRef,
        Коэффициент: l.unitRef ? 1 : undefined,
        ...common(l),
      }),
    );
  const services = lines
    .filter((l) => l.kind === "services")
    .map((l) => row("Услуги", { Номенклатура_Key: l.item?.ref, Содержание: l.content, ...common(l) }));
  const prepared = await prepareDocument(conn, {
    organization: org.name,
    entitySet: SET,
    date: a.date,
    fields: only(em, {
      Организация_Key: org.ref,
      Контрагент_Key: supplier.ref,
      // Намеренная пустота — пустая ссылка 1С; подобранный договор сюда не подмешивается.
      ДоговорКонтрагента_Key: contract?.ref ?? EMPTY_GUID,
      ВалютаДокумента_Key: currency?.ref,
      КурсВзаиморасчетов: rate?.rate,
      КратностьВзаиморасчетов: rate?.multiplier,
      СуммаВключаетНДС: applyVat && included,
      УчитыватьНДС: applyVat,
      СуммаДокумента: total,
      НомерВходящегоДокумента: a.incomingNumber,
      ДатаВходящегоДокумента: a.incomingDate,
      КодНазначенияПлатежа: a.paymentCode,
      Склад_Key: warehouse?.ref,
      СтруктурнаяЕдиница: bank?.ref,
      СтруктурнаяЕдиница_Type: bank ? BANK_TYPE : undefined,
      ...responsible,
      Комментарий: a.comment,
    }),
    tables: {
      ...(goods.length ? { Товары: goods } : {}),
      ...(services.length ? { Услуги: services } : {}),
    },
  });
  // Доказанное противоречие курса при KZT/KZT — та же блокировка, что у blockers выше:
  // предпросмотр не готов, подтверждение отказывает до записи. Конфликт явной валюты
  // с договором — только заметка (явная валюта сохраняется).
  if (prepared.currencyMismatch) notes.push(prepared.currencyMismatch);
  if (prepared.rateMismatch) {
    const message = prepared.rateMismatch;
    notes.push(...prepared.notes, message);
    if (a.confirm)
      throw new ProblemError({
        code: "precondition_failed",
        what: `Счёт поставщика не создан: ${message}`,
        hint: "Ничего не записано. Исправьте причину и сделайте новый предпросмотр.",
        param: "КурсВзаиморасчетов",
        status: 409,
      });
    return ok({
      dryRun: true,
      ready: false,
      ...summary,
      blockers: [{ field: "КурсВзаиморасчетов", message }],
      questions: [{ field: "КурсВзаиморасчетов", text: message }],
      notes,
      note: "Предпросмотр: запись невозможна, пока есть blockers. Ничего не создано.",
    });
  }
  const result = {
    supplier: supplierView,
    contract: summary.contract,
    ...(a.incomingNumber ? { incomingNumber: a.incomingNumber } : {}),
    lines: lineView,
    totals,
  };
  const decorate = (r: CallToolResult): CallToolResult =>
    r.isError || !r.structuredContent
      ? r
      : ok({ ...r.structuredContent, ...(r.structuredContent.dryRun ? summary : result) });
  const preview = await createOrPreview(
    conn,
    SET,
    prepared.payload,
    a.confirm,
    [...notes, ...prepared.notes],
    {
      verifiedContract: true,
    },
  );
  wrapExecution(async (execute) => decorate(await execute()));
  return decorate(preview);
}

export function registerSupplierInvoiceTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    SUPPLIER_INVOICE_TOOL,
    {
      title: "Счёт на оплату поставщика (входящий счёт)",
      description:
        "Казахстан. Создаёт НЕПРОВЕДЁННЫЙ «Счёт на оплату поставщика» (Document_СчетНаОплатуПоставщика) одним вызовом — " +
        "вместо write.document.create_document. supplier — guid, БИН/ИИН или название; contract — guid, номер, название или " +
        "«Без договора» (не задан — единственный договор «С поставщиком»); lines — товары и услуги вместе: nomenclature " +
        "(guid, код, название), content, quantity, price, amount, vatRate («16%», «Без НДС»), vatAmount, kind (goods|services) — " +
        "коннектор сам ищет всё в справочниках базы, раскладывает строки по «Товары»/«Услуги», считает суммы и НДС " +
        "(amountIncludesVat, по умолчанию true), ставит валюту, курс и счёт организации (bankAccount — IBAN; СтруктурнаяЕдиница " +
        "с типом). incomingNumber/incomingDate — номер и дата счёта поставщика. Английские и 1С-имена полей (Контрагент_Key, " +
        "СтавкаНДС_Key, Содержание, sumIncludesVat, fields/tables) принимаются; лишние поля пропускаются с предупреждением. " +
        "Несколько подходящих, поставщик, договор «С поставщиком», номенклатура или счёт организации не найдены — ready:false " +
        "с вариантами (choices/questions; почти совпадающие поставщик и номенклатура — первыми, recommended:true, не " +
        "подставляются; нет нужного — useTool: create_counterparty/create_contract/create_nomenclature); недопустимые " +
        "значения (ставка, валюта, суммы) — ошибка с допустимыми значениями. Услуга без номенклатуры в базе — строка с содержанием. Сумма строки главнее цены " +
        "(расхождение — цена из суммы, предупреждение). Блокеры: период закрыт, счёт с тем же входящим номером " +
        "(allowDuplicate=true). По умолчанию предпросмотр; запись — confirm=true с operationId после согласия. " +
        'Пример: {"supplier":"Кселл АО","incomingNumber":"1234","incomingDate":"2026-12-10","lines":[{"nomenclature":"Услуги связи","amount":11200,"vatRate":"16%"}]}.',
      inputSchema: supplierInvoiceInput,
      outputSchema: createResultSchema,
    },
    (args) =>
      guard(SUPPLIER_INVOICE_TOOL, async () => {
        const normalized = normalizeSupplierInvoiceArgs(args as Record<string, unknown>);
        for (const w of normalized.warnings) noteCallWarning(w);
        const input = parseInput(normalized.args);
        return supplierInvoice(ctx.db(input.database), input);
      }),
  );
}
