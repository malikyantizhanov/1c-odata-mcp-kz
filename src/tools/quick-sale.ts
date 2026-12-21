import { activeDocument, activeDocuments } from "../odata/active-documents.js";
import { guidOf as guid, isGuid, sameRef } from "../odata/guid.js";
import { buyerCandidates, batchPlan, batchKeyField, batchDocumentsField } from "./quick-batch.js";
import { stageExecution } from "../odata/write-operation-context.js";
import { withGroupStatus } from "./quick-steps.js";
import { writeReportFields } from "../schemas/output.js";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { CATALOGS, DOCUMENTS } from "../config/mapping.js";
import { InputError } from "../errors.js";
import { IncompleteDuplicateCheck, fetchAll, fetchByKeys } from "../odata/pagination.js";
import { requireEntity } from "../odata/publication.js";
import { and, buildQuery, cmp, contains } from "../odata/query.js";
import { fingerprintWriteInput, withWriteOperation } from "../odata/write-operation-context.js";
import { WriteReview } from "../odata/write-verification.js";
import type { ODataEntity } from "../types/odata.js";
import { ownerFieldOf } from "../odata/owner.js";
import { contractActiveOn, type ContractAutoSelected } from "../odata/contracts.js";
import type { CounterpartyMatch } from "../odata/fuzzy.js";
import { databaseField, dateField, guard, ok, organizationField } from "./_shared.js";
import { isKazakhstan, isSpecialNonRkVat } from "./write-kz.js";
import {
  currencyByRef,
  orgBankAccountsWithCurrency,
  pickBankForCurrency,
  rateForDocument,
  rateText,
} from "./currency-kz.js";
import { explicitRateText, parseFxExplicit, tengeFxConflict } from "./fx-explicit-rate.js";
import { fillFromSample, setupFields } from "./kz-flow.js";
import type { EntityMeta } from "../types/odata.js";
import { findInvoiceByNumber, printTarget } from "./print.js";
import { printSale, printedFilesOutput, type SaleForm } from "./print-sale.js";
import {
  almatyNow,
  contractPayload,
  docNumber,
  lineSchema,
  planQuickInvoice,
  subOperationId,
  subRequestHash,
  writeBlocked,
  type Choice,
  type QuickInput,
  type QuickPlan,
} from "./quick-invoice.js";
import { docDate } from "../odata/kz-time.js";
import { SALE, SALE_ADVANCE, SALE_SETTLEMENT, saleSettlementAccounts } from "./sale-settlement-accounts.js";

/**
 * Реализация товаров и услуг «в один вызов» (Казахстан): на основании счёта на оплату покупателю или напрямую
 * (покупатель + строки, как quick_invoice). confirm=false — план (параллельные чтения, варианты при
 * неоднозначности, проверка дублей, operationId); confirm=true с тем же operationId — реализация БЕЗ проведения
 * + PDF акта Р-1 / накладной З-2. Шаги — операции журнала записи: повтор не создаёт дубликатов.
 *
 * Заполнение «на основании» — как в 1С (Документы.РеализацияТоваровУслуг.ЗаполнитьДокументПоСчетуНаОплатуПокупателю
 * + ЗаполнениеДокументов.ЗаполнитьШапкуДокументаПоОснованию): организация, структурное подразделение, склад,
 * ответственный, контрагент, договор (если он той же организации), валюта = валюта взаиморасчётов договора (курс —
 * срез последних регистра «Курсы валют» на дату реализации, как пересчитывает 1С), тип цен,
 * флаги НДС и акциза, адрес доставки, банковский счёт = «Структурная единица» счёта, ДокументОснование = счёт,
 * способ выписки АВР = из договора (пусто — «на портале госзакупа» для госучреждения, иначе «в бумажном виде»),
 * вид операции = товары / услуги / «продажа, комиссия» по составу строк, строки товаров и услуг — копия строк счёта.
 * Счета учёта 1С подставляет при вводе в форме (СчетаУчетаВДокументах), через OData — нет: они, вид учёта НУ,
 * вид операции НДС и субконто берутся из последней реализации той же организации с такими же строками
 * (проведённая — в приоритете); субконто «Номенклатура» / «Номенклатурные группы» — по позиции строки.
 */
export const QUICK_SALE_TOOL = "write.sales.quick_sale";
const BASIS_TYPE = "StandardODATA.Document_СчетНаОплатуПокупателю";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const refOf = (v: unknown): string | undefined =>
  typeof v === "string" && v && !sameRef(v, EMPTY) ? guid(v) : undefined;
const SAMPLE_CANDIDATES = 30;

export const quickSaleInput = {
  database: databaseField,
  basis: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "Счёт на оплату покупателю — основание: Ref_Key или номер («3», «00000000003»). С основанием покупатель, " +
        "договор и строки берутся из счёта (buyer/lines не нужны).",
    ),
  basisDate: dateField("Дата счёта-основания — сужает поиск по номеру").optional(),
  basisYear: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Год счёта-основания — сужает поиск по номеру"),
  date: dateField("Дата реализации; по умолчанию — сейчас (Алматы)").optional(),
  periodStart: dateField(
    "Начало отчётного периода услуг (реквизит «ДатаНачалаОтчетногоПериода»; в Р-1 — колонка 3 «Дата выполнения " +
      "работ (оказания услуг)»: «начало - конец»)",
  ).optional(),
  periodEnd: dateField("Конец отчётного периода услуг (реквизит «ДатаОкончанияОтчетногоПериода»)").optional(),
  organization: organizationField,
  buyer: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe("Без основания: покупатель — БИН/ИИН, Ref_Key или наименование (как в quick_invoice)"),
  buyerName: z
    .string()
    .max(500)
    .optional()
    .describe("Наименование покупателя — для сверки с найденным по БИН"),
  lines: z
    .array(lineSchema)
    .min(1)
    .max(100)
    .optional()
    .describe("Без основания: позиции (как в quick_invoice)"),
  contract: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Без основания: договор — Ref_Key, номер или наименование (как в quick_invoice: неоднозначный или договоров «С " +
        "покупателем» нет, а есть другие — варианты в choices; «б/н» — новый «Договор б/н», если такого нет)",
    ),
  bankAccount: z.string().max(200).optional().describe("Без основания: банковский счёт организации"),
  rate: z
    .number()
    .positive()
    .max(1_000_000)
    .optional()
    .describe(
      "Явный курс взаиморасчётов — тенге за multiplier единиц валюты (без multiplier — за 1 единицу). " +
        "Без него — курс из регистра «Курсы валют» на дату реализации; для тенге всегда 1/1, явный иной курс " +
        "блокирует план. Не путать со ставкой НДС.",
    ),
  multiplier: z
    .number()
    .int()
    .positive()
    .max(1_000_000)
    .optional()
    .describe(
      "Явная кратность взаиморасчётов — целое положительное (как Кратность в регистре «Курсы валют»). " +
        "Только вместе с rate: пара передаётся как есть, без домысла. Для тенге всегда 1.",
    ),
  // Без default(true): SDK-валидация (MCP и REST) подставляет default схемы раньше raw —
  // «не передан» неотличим от «передан true». Умолчание true ставит обработчик кодом ниже,
  // после чтения явности из сырых аргументов (нужно спецрежиму «без НДС — не РК»).
  sumIncludesVat: z.boolean().optional().describe("Без основания: цена включает НДС (для плательщика НДС)"),
  warehouse: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Склад для товаров: Ref_Key или наименование. По умолчанию — из основания, единственный склад или склад образца.",
    ),
  print: z
    .enum(["auto", "act", "waybill", "none"])
    .default("auto")
    .describe("PDF после создания: auto — Р-1 для услуг и/или З-2 для товаров; none — без PDF."),
  outputDir: z
    .string()
    .max(500)
    .optional()
    .describe("Подкаталог для PDF внутри ODATA_PRINT_DIR (как у print_sale)"),
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "false (по умолчанию) — только план, ничего не создаётся. true — создать реализацию (без проведения) и PDF: " +
        "передайте operationId из плана и те же аргументы. После таймаута/сбоя повторяйте с тем же operationId.",
    ),
  batchKey: batchKeyField,
  operationId: z.string().uuid().optional().describe("operationId из плана (обязателен при confirm=true)"),
};

export type QuickSaleInput = {
  database?: string | undefined;
  basis?: string | undefined;
  basisDate?: string | undefined;
  basisYear?: number | undefined;
  date?: string | undefined;
  periodStart?: string | undefined;
  periodEnd?: string | undefined;
  organization?: string | undefined;
  buyer?: string | undefined;
  buyerName?: string | undefined;
  lines?: QuickInput["lines"] | undefined;
  contract?: string | undefined;
  bankAccount?: string | undefined;
  rate?: number | undefined;
  multiplier?: number | undefined;
  sumIncludesVat: boolean;
  /**
   * Внутреннее: сырое sumIncludesVat из аргументов до zod-default (default=true стирает разницу
   * «не передан» / «передан true»). В схеме инструмента его нет, в план не показывается.
   */
  sumIncludesVatExplicit?: boolean | undefined;
  warehouse?: string | undefined;
  print: "auto" | "act" | "waybill" | "none";
  outputDir?: string | undefined;
  confirm: boolean;
  batchKey?: string | undefined;
  operationId?: string | undefined;
};

export interface DuplicateSale {
  number: string;
  date: string;
  ref: string;
  total: number;
  posted: boolean;
  /** «same_basis» — на основании того же счёта; «same_day_sum» — тот же покупатель, день и сумма. */
  reason: "same_basis" | "same_day_sum";
}

export interface SalePlan {
  ready: boolean;
  choices: Choice[];
  notes: string[];
  /** Предупреждения, которые нужно показать пользователю до confirm (валюта основания ≠ валюте договора и т. п.). */
  warnings: string[];
  mode: "basis" | "direct";
  basis?: { ref: string; number: string; date: string; total: number; posted: boolean } | undefined;
  org: { ref: string; name: string };
  buyer?: { ref: string; name: string; bin?: string | undefined } | undefined;
  contract?: QuickPlan["contract"];
  counterpartyMatch?: CounterpartyMatch | undefined;
  contractAutoSelected?: ContractAutoSelected | undefined;
  date: string;
  dateTime: string;
  operationKind: string;
  header: Record<string, unknown>;
  services: Array<Record<string, unknown>>;
  goods: Array<Record<string, unknown>>;
  /** Строки, чья номенклатура создаётся (прямой режим): индекс строки → шаг nomenclature:i. */
  createdNom: Map<Record<string, unknown>, string>;
  total: number;
  saleSet: string;
  sample?: { ref: string; number: string; date: string; posted: boolean; tables: string[] } | undefined;
  filled: string[];
  duplicates: DuplicateSale[];
  invoicePlan?: QuickPlan | undefined;
}

/** Вид операции по составу строк — как ОпределитьВидОперацииПоДокументуОснованию. */
export function operationKind(goods: number, services: number): string {
  if (goods > 0 && services === 0) return "Товары";
  if (goods === 0 && services > 0) return "Услуги";
  return "ПродажаКомиссия";
}

const DISCOUNT_FIELDS = [
  "СуммаРучнойСкидки",
  "ПроцентРучнойСкидки",
  "СуммаАвтоматическойСкидки",
  "ПроцентАвтоматическойСкидки",
];
const SERVICE_FIELDS = [
  ...DISCOUNT_FIELDS,
  "Содержание",
  "Количество",
  "Цена",
  "Сумма",
  "СтавкаНДС_Key",
  "СуммаНДС",
  "Номенклатура_Key",
];
const GOODS_FIELDS = [
  ...DISCOUNT_FIELDS,
  "Номенклатура_Key",
  "ЕдиницаИзмерения_Key",
  "Цена",
  "Сумма",
  "СтавкаНДС_Key",
  "СуммаНДС",
  "СтавкаАкциза_Key",
  "СуммаАкциза",
  "Коэффициент",
  "Количество",
];

/** Строки счёта → строки реализации (СкопироватьТовары / СкопироватьУслуги): только эти колонки, по порядку. */
export function copyRows(rows: ODataEntity[] | undefined, fields: string[]): Array<Record<string, unknown>> {
  return [...(rows ?? [])]
    .sort((a, b) => Number(a["LineNumber"] ?? 0) - Number(b["LineNumber"] ?? 0))
    .map((r, i) => {
      const out: Record<string, unknown> = { LineNumber: i + 1 };
      for (const f of fields) if (r[f] !== undefined && r[f] !== null) out[f] = r[f];
      return out;
    });
}

/**
 * Субконто строк после образца: «Номенклатура» — позиция строки, «Номенклатурные группы» — группа позиции
 * (когда она известна), остальное (статья доходов и т. п.) — как в образце.
 */
export function fixSubconto(
  rows: Array<Record<string, unknown>>,
  groups: Map<string, string>,
): Array<Record<string, unknown>> {
  return rows.map((r) => {
    const next = { ...r };
    const nom = refOf(r["Номенклатура_Key"]);
    for (const [k, v] of Object.entries(r)) {
      if (!k.endsWith("_Type") || !k.startsWith("Субконто")) continue;
      const field = k.slice(0, -"_Type".length);
      if (v === "StandardODATA.Catalog_Номенклатура" && nom) next[field] = nom;
      if (v === "StandardODATA.Catalog_НоменклатурныеГруппы" && nom && groups.get(nom))
        next[field] = groups.get(nom);
    }
    return next;
  });
}

const hasAccounts = (rows: unknown, field: string): boolean =>
  Array.isArray(rows) && rows.some((r) => !!refOf((r as ODataEntity)[field]));

/** Образец счетов: последняя реализация той же организации с такими строками; проведённая — в приоритете. */
export function pickSample(
  candidates: ODataEntity[],
  orgRef: string,
  table: "Услуги" | "Товары",
): ODataEntity | undefined {
  const field = table === "Услуги" ? "СчетДоходовБУ_Key" : "СчетУчетаБУ_Key";
  const ok = candidates.filter(
    (c) => activeDocument(c) && sameRef(c["Организация_Key"], orgRef) && hasAccounts(c[table], field),
  );
  return ok.find((c) => c["Posted"] === true) ?? ok[0];
}

/** Минимум разных проведённых актов для группового профиля услуг (не один чужой пример). */
export const GROUP_PROFILE_MIN_DOCS = 2;

const NOM_CATALOG = "Catalog_Номенклатура";
const NOM_GROUP_CATALOG = "Catalog_НоменклатурныеГруппы";
const cleanType = (v: unknown): string => str(v).replace(/^StandardODATA\./, "");
const sameValue = (a: unknown, b: unknown): boolean => a === b || sameRef(a, b);

/**
 * Точный образец для услуг: среди реализаций той же организации предпочитаем проведённый
 * документ, содержащий хотя бы одну из нужных номенклатур. Без точного совпадения — как pickSample
 * (для шапки), чтобы проведённая строка с нужной номенклатурой не терялась за последней чужой.
 */
export function pickExactServiceSample(
  candidates: ODataEntity[],
  orgRef: string,
  noms: Iterable<string>,
): ODataEntity | undefined {
  const wanted = new Set([...noms].map((n) => guid(n)));
  const field = "СчетДоходовБУ_Key";
  const ok = candidates.filter(
    (c) => activeDocument(c) && sameRef(c["Организация_Key"], orgRef) && hasAccounts(c["Услуги"], field),
  );
  if (!wanted.size) return ok.find((c) => c["Posted"] === true) ?? ok[0];
  const exact = ok.filter(
    (c) =>
      Array.isArray(c["Услуги"]) &&
      (c["Услуги"] as ODataEntity[]).some((r) => {
        const nom = refOf(r["Номенклатура_Key"]);
        return !!nom && wanted.has(guid(nom));
      }),
  );
  if (exact.length) return exact.find((c) => c["Posted"] === true) ?? exact[0];
  return ok.find((c) => c["Posted"] === true) ?? ok[0];
}

export interface GroupCandidateDoc {
  ref: string;
  number: string;
  date: string;
  orgRef?: string | undefined;
  currencyRef?: string | undefined;
  operation?: string | undefined;
  vat?: boolean | undefined;
  vatIncl?: boolean | undefined;
  posted: boolean;
  rows: ODataEntity[];
}

export type GroupProfileResult =
  | {
      status: "ok";
      values: Record<string, unknown>;
      sources: GroupCandidateDoc[];
      /** Поля, не перенесённые из-за расхождения по образцам (персональная аналитика и пр.). */
      diverged?: string[];
    }
  | {
      status: "conflict";
      profiles: Array<{ accounts: Record<string, unknown>; sources: GroupCandidateDoc[] }>;
    }
  | { status: "insufficient"; reason: string };

/**
 * Доказуемо безопасный групповой профиль для услуг реализации (синтетика, без привязок к данным).
 * Собирает только проведённые акты той же организации/валюты/операции/режима НДС, чьи строки лежат
 * в той же номенклатурной группе (по действующей карточке), но с другой номенклатурой. Переносит только
 * согласованные счета БУ/НУ; ссылочную аналитику «Номенклатура»/«Номенклатурные группы» привязывает
 * к текущей позиции и её группе; прочую аналитику — только при полном согласии. Требует несколько
 * разных документов; при конфликте/неполноте возвращает safe-stop без значений.
 */
export function selectGroupServiceProfile(args: {
  nomRef: string;
  groupRef: string;
  orgRef: string;
  currencyRef?: string | undefined;
  operation?: string | undefined;
  vat?: boolean | undefined;
  vatIncl?: boolean | undefined;
  rowFields: string[];
  candidates: GroupCandidateDoc[];
  candidateGroups: Map<string, string>;
  minDocs?: number | undefined;
  /** "include" — учитывать строки с той же номенклатурой (построчный точный образец). */
  sameNom?: "exclude" | "include" | undefined;
}): GroupProfileResult {
  const minDocs = args.minDocs ?? GROUP_PROFILE_MIN_DOCS;
  if (!refOf(args.nomRef) || !refOf(args.groupRef)) return { status: "insufficient", reason: "no-group" };
  const eligible = args.candidates.filter(
    (d) =>
      d.posted === true &&
      sameRef(d.orgRef, args.orgRef) &&
      (args.currencyRef ? sameRef(d.currencyRef, args.currencyRef) : !refOf(d.currencyRef)) &&
      (args.operation ? str(d.operation) === str(args.operation) : true) &&
      d.vat === args.vat &&
      d.vatIncl === args.vatIncl,
  );
  const rows: Array<{ doc: GroupCandidateDoc; row: ODataEntity }> = [];
  for (const doc of eligible) {
    for (const row of doc.rows ?? []) {
      const rowNom = refOf(row["Номенклатура_Key"]);
      if (!rowNom) continue;
      if (args.sameNom !== "include" && sameRef(rowNom, args.nomRef)) continue;
      const g = rowNom
        ? (args.candidateGroups.get(rowNom) ?? args.candidateGroups.get(guid(rowNom)))
        : undefined;
      if (!g || !sameRef(g, args.groupRef)) continue;
      if (!refOf(row["СчетДоходовБУ_Key"]) || !refOf(row["СчетДоходовНУ_Key"])) continue;
      rows.push({ doc, row });
    }
  }
  const docs = [...new Map(rows.map((r) => [r.doc.ref, r.doc])).values()];
  if (rows.length === 0) return { status: "insufficient", reason: "no-rows" };
  if (docs.length < minDocs) return { status: "insufficient", reason: "single-source" };
  const need = ["СчетДоходовБУ_Key", "СчетДоходовНУ_Key"];
  const byAccounts = new Map<string, Array<{ doc: GroupCandidateDoc; row: ODataEntity }>>();
  for (const r of rows) {
    const key = `${str(r.row["СчетДоходовБУ_Key"]).toLowerCase()}|${str(r.row["СчетДоходовНУ_Key"]).toLowerCase()}`;
    const list = byAccounts.get(key) ?? [];
    list.push(r);
    byAccounts.set(key, list);
  }
  if (byAccounts.size > 1) {
    return {
      status: "conflict",
      profiles: [...byAccounts.values()].map((list) => ({
        accounts: {
          СчетДоходовБУ_Key: list[0]!.row["СчетДоходовБУ_Key"],
          СчетДоходовНУ_Key: list[0]!.row["СчетДоходовНУ_Key"],
        },
        sources: [...new Map(list.map((r) => [r.doc.ref, r.doc])).values()],
      })),
    };
  }
  const first = rows[0]!.row;
  const values: Record<string, unknown> = {
    СчетДоходовБУ_Key: first["СчетДоходовБУ_Key"],
    СчетДоходовНУ_Key: first["СчетДоходовНУ_Key"],
  };
  const diverged: string[] = [];
  for (const f of args.rowFields) {
    if (f in values || f === "Номенклатура_Key") continue;
    if (!f.startsWith("Субконто")) {
      const v = first[f];
      if (v === undefined || v === null || v === "") continue;
      const okAll = rows.every((r) => sameValue(r.row[f], v));
      if (!okAll) {
        diverged.push(f);
        continue;
      }
      values[f] = v;
      continue;
    }
    const t = `${f}_Type`;
    const typeName = cleanType(first[t]);
    if (!typeName || typeName === "Undefined") continue;
    const typesAgree = rows.every((r) => cleanType(r.row[t]) === typeName);
    if (!typesAgree) {
      diverged.push(f);
      continue;
    }
    if (typeName === NOM_CATALOG) {
      values[f] = args.nomRef;
      values[t] = `StandardODATA.${NOM_CATALOG}`;
      continue;
    }
    if (typeName === NOM_GROUP_CATALOG) {
      values[f] = args.groupRef;
      values[t] = `StandardODATA.${NOM_GROUP_CATALOG}`;
      continue;
    }
    const v = first[f];
    if (v === undefined || v === null || v === "") continue;
    if (!rows.every((r) => sameValue(r.row[f], v))) {
      diverged.push(f);
      continue;
    }
    values[f] = v;
    if (first[t] !== undefined) values[t] = first[t];
  }
  for (const k of need) if (!refOf(values[k])) return { status: "insufficient", reason: "incomplete" };
  return { status: "ok", values, sources: docs, ...(diverged.length ? { diverged } : {}) };
}

/**
 * Возможные дубли среди реализаций покупателя: на основании того же счёта (любая дата) или тот же день и та же
 * сумма. Помеченные на удаление не считаются (упоминаются в notes). При неполной выборке запись останавливается.
 */
export async function findDuplicateSales(
  conn: Connection,
  saleSet: string,
  q: { buyerRef: string; orgRef: string; date: string; total: number; basisRef?: string | undefined },
): Promise<{ duplicates: DuplicateSale[]; notes: string[] }> {
  try {
    const { rows, marked } = await buyerCandidates(conn, saleSet, q, BASIS_TYPE);
    const sameBasis = (r: ODataEntity) =>
      !!q.basisRef &&
      sameRef(r["ДокументОснование"], q.basisRef) &&
      r["ДокументОснование_Type"] === BASIS_TYPE;
    const sameDay = (r: ODataEntity) => str(r["Date"]).slice(0, 10) === q.date;
    const sameSum = (r: ODataEntity) => Math.abs(Number(r["СуммаДокумента"] ?? 0) - q.total) < 0.005;
    const hits = rows.filter((r) => sameBasis(r) || (sameDay(r) && sameSum(r)));
    const duplicates: DuplicateSale[] = hits.map((r) => ({
      number: docNumber(str(r["Number"])),
      date: str(r["Date"]).slice(0, 10),
      ref: str(r["Ref_Key"]),
      total: Number(r["СуммаДокумента"] ?? 0),
      posted: r["Posted"] === true,
      reason: sameBasis(r) ? "same_basis" : "same_day_sum",
    }));
    const notes: string[] = [];
    if (duplicates.length)
      notes.push(
        "ВНИМАНИЕ, возможный дубль: " +
          duplicates
            .map(
              (d) =>
                `реализация № ${d.number} от ${d.date} на ${d.total} (ref ${d.ref}, ${d.posted ? "проведена" : "не проведена"}) — ` +
                (d.reason === "same_basis"
                  ? "на основании этого же счёта"
                  : "тот же покупатель, день и сумма"),
            )
            .join("; ") +
          ". Покажите possibleDuplicates пользователю до confirm=true: «использовать существующую» или «создать ещё».",
      );
    if (marked) notes.push(`Ещё ${marked} похожая(их) реализация(й) помечены на удаление — не учитывались.`);
    const others = rows.filter((r) => sameDay(r) && !hits.includes(r));
    if (others.length)
      notes.push(
        `У покупателя за ${q.date} есть ещё реализация(и) на другие суммы/основания: ` +
          others
            .map((r) => {
              const basis =
                r["ДокументОснование_Type"] === BASIS_TYPE && refOf(r["ДокументОснование"])
                  ? `, основание — счёт ref ${String(r["ДокументОснование"])}`
                  : "";
              return `№ ${docNumber(str(r["Number"]))} на ${Number(r["СуммаДокумента"] ?? 0)}${basis}`;
            })
            .join("; ") +
          " — не дубль по правилам проверки, но покажите пользователю.",
      );
    return { duplicates, notes };
  } catch (e) {
    if (e instanceof IncompleteDuplicateCheck) throw e;
    return { duplicates: [], notes: [`Проверка на дубли не выполнена: ${(e as Error).message}`] };
  }
}

async function readOpt(conn: Connection, set: string, key: string | undefined, select: string[]) {
  if (!key) return {} as ODataEntity;
  return conn.client
    .getEntity(`${set}(guid'${key}')${buildQuery({ select })}`)
    .catch(() => ({}) as ODataEntity);
}

/** Проверяем выбранную карточку тем же чтением, из которого берём способ выписки актов. */
async function saleContract(
  conn: Connection,
  set: string,
  ref: string | undefined,
  buyer: string,
  org: string,
  date?: string,
) {
  if (!ref) return;
  const props = (await conn.getMetadata()).entities.get(set)?.properties ?? [];
  const owner = ownerFieldOf(props);
  const select = [
    "Description",
    "Организация_Key",
    "ВалютаВзаиморасчетов_Key",
    "СпособВыпискиАктовВыполненныхРабот",
    "DeletionMark",
    "НомерДоговора",
    "ДатаДоговора",
    ...(date ? ["ДатаНачалаДействияДоговора", "ДатаОкончанияДействияДоговора"] : []),
  ];
  if (owner) {
    select.push(owner.field);
    if (owner.kind === "composite") select.push(owner.field + "_Type");
  }
  const card = await readOpt(
    conn,
    set,
    ref,
    select.filter((k) => !props.length || props.some((p) => p.name === k)),
  );
  if (
    !sameRef(card.Организация_Key, org) ||
    card.DeletionMark === true ||
    !contractActiveOn(card, date) ||
    (owner && !sameRef(card[owner.field], buyer)) ||
    (owner &&
      card[owner.field + "_Type"] &&
      str(card[owner.field + "_Type"]).replace(/^StandardODATA\./, "") !== "Catalog_Контрагенты")
  )
    return;
  return {
    card,
    contract: {
      ref,
      action: "use" as const,
      name: str(card.Description),
      number: str(card.НомерДоговора) || undefined,
      date: str(card.ДатаДоговора).slice(0, 10) || undefined,
    },
  };
}

/** Склад для товаров: явный (ref/наименование) → из основания → единственный → склад образца → выбор. */
async function resolveWarehouse(
  conn: Connection,
  input: string | undefined,
  fromBasis: string | undefined,
  fromSample: string | undefined,
): Promise<{ ref?: string | undefined; choice?: Choice | undefined; note?: string | undefined }> {
  const available = await conn.available();
  const set = CATALOGS.warehouses?.find((s) => available.has(s)) ?? "Catalog_Склады";
  if (input && isGuid(input)) return { ref: guid(input) };
  if (!input && fromBasis) return { ref: fromBasis };
  const { rows } = await fetchAll(
    conn.client,
    set,
    {
      filter: and(cmp("DeletionMark", "eq", "false"), input ? contains("Description", input) : undefined),
      select: ["Ref_Key", "Description"],
    },
    50,
    50,
  );
  const exact = input
    ? rows.filter((r) => str(r["Description"]).toLowerCase() === input.toLowerCase())
    : rows;
  const pick = exact.length ? exact : rows;
  if (pick.length === 1) return { ref: str(pick[0]!["Ref_Key"]) };
  if (!input && fromSample && rows.some((r) => sameRef(r["Ref_Key"], fromSample)))
    return {
      ref: fromSample,
      note: `Склад не указан и в основании пуст — взят склад последней реализации с товарами (${String(rows.find((r) => sameRef(r["Ref_Key"], fromSample))?.["Description"] ?? fromSample)}).`,
    };
  return {
    choice: {
      field: "warehouse",
      reason: pick.length ? "Складов несколько — нужен выбор." : `Склад «${input ?? ""}» не найден.`,
      options: rows.slice(0, 10).map((r) => ({ ref: r["Ref_Key"], name: r["Description"] })),
      howTo: "Передайте warehouse (Ref_Key или точное наименование).",
    },
  };
}

export async function planQuickSale(conn: Connection, input: QuickSaleInput): Promise<SalePlan> {
  if (!input.basis && !(input.buyer && input.lines?.length))
    throw new InputError(
      "Укажите basis (счёт на оплату — ref или номер) или buyer и lines для реализации без основания.",
    );
  if (input.basis && (input.buyer || input.lines?.length))
    throw new InputError(
      "С основанием (basis) покупатель и строки берутся из счёта — не передавайте buyer/lines.",
    );
  if (input.periodStart && input.periodEnd && input.periodStart > input.periodEnd)
    throw new InputError(
      "periodStart позже periodEnd — начало отчётного периода должно быть не позже конца.",
    );
  const today = almatyNow();
  const date = input.date ?? today.date;
  const dateTime = docDate(input.date);
  const [saleSet, meta] = await Promise.all([
    requireEntity(conn, DOCUMENTS.sales, "Документ «Реализация товаров и услуг»"),
    conn.getMetadata(),
  ]);
  const em = meta.entities.get(saleSet);
  if (!em) throw new InputError(`${saleSet} нет в метаданных.`);
  // Кандидаты в образец счетов учёта — параллельно с основным чтением.
  const candidatesP = fetchAll(
    conn.client,
    saleSet,
    { filter: cmp("DeletionMark", "eq", "false"), orderby: "Date desc" },
    SAMPLE_CANDIDATES,
    SAMPLE_CANDIDATES,
  )
    .then((r) => activeDocuments(r.rows))
    .catch(() => [] as ODataEntity[]);

  const nomSet = await requireEntity(conn, CATALOGS.nomenclature, "Справочник «Номенклатура»");
  const dupsFor = (q: { buyerRef: string; orgRef: string; total: number; basisRef?: string }) =>
    findDuplicateSales(conn, saleSet, { ...q, date });
  const groupsFor = (rows: Array<Record<string, unknown>>): Promise<ODataEntity[]> => {
    const refs = [...new Set(rows.map((r) => refOf(r["Номенклатура_Key"])).filter((r): r is string => !!r))];
    if (!refs.length) return Promise.resolve([]);
    return fetchByKeys(conn.client, nomSet, refs, { select: ["Ref_Key", "НоменклатурнаяГруппа_Key"] })
      .then((r) => r.rows)
      .catch(() => [] as ODataEntity[]);
  };
  // В режиме «на основании» дубли и группы номенклатуры известны сразу после чтения счёта —
  // их запросы идут параллельно с карточками организации/покупателя/договора (на одну волну меньше).
  let dupP: ReturnType<typeof dupsFor> | undefined;
  let groupsP: Promise<ODataEntity[]> | undefined;

  const notes: string[] = [];
  const warnings: string[] = [];
  const choices: Choice[] = [];
  const filled: string[] = [];
  let header: Record<string, unknown>;
  let services: Array<Record<string, unknown>>;
  let goods: Array<Record<string, unknown>>;
  let basisInfo: SalePlan["basis"];
  let org: SalePlan["org"];
  let buyer: SalePlan["buyer"];
  let contract: SalePlan["contract"];
  let total: number;
  let invoicePlan: QuickPlan | undefined;
  const createdNom = new Map<Record<string, unknown>, string>();
  let basisWarehouse: string | undefined;
  let settlementInTenge = false;

  if (input.basis) {
    const invoiceSet = await requireEntity(
      conn,
      DOCUMENTS.customerInvoice,
      "Документ «Счёт на оплату покупателю»",
    );
    const basisRef = isGuid(input.basis)
      ? guid(input.basis)
      : (await findInvoiceByNumber(conn, input.basis, { date: input.basisDate, year: input.basisYear })).ref;
    const basis = await conn.client.getEntity(`${invoiceSet}(guid'${basisRef}')?$format=json`);
    if (typeof basis.DeletionMark !== "boolean")
      throw new InputError("Не удалось подтвердить, что счёт-основание действует.");
    if (!activeDocument(basis))
      throw new InputError(
        `Счёт № ${docNumber(str(basis["Number"]))} помечен на удаление — на его основании реализацию не вводят.`,
      );
    const orgRef = str(basis["Организация_Key"]);
    const buyerRef = str(basis["Контрагент_Key"]);
    const contractRef = refOf(basis["ДоговорКонтрагента_Key"]);
    services = copyRows(basis["Услуги"] as ODataEntity[] | undefined, SERVICE_FIELDS);
    goods = copyRows(basis["Товары"] as ODataEntity[] | undefined, GOODS_FIELDS);
    total = Number(basis["СуммаДокумента"] ?? 0);
    if (services.length || goods.length) {
      dupP = dupsFor({ buyerRef, orgRef, total, basisRef });
      groupsP = groupsFor([...services, ...goods]);
      // Не даём «висящим» отказам стать unhandled rejection, если ниже будет InputError.
      dupP.catch(() => undefined);
    }
    const checkSettlement =
      saleSet === SALE &&
      services.length > 0 &&
      !goods.length &&
      em.properties.some((p) => p.name === SALE_SETTLEMENT);
    const deletionField = (set: string) =>
      checkSettlement && meta.entities.get(set)?.properties.some((p) => p.name === "DeletionMark")
        ? ["DeletionMark"]
        : [];
    const orgDeletion = deletionField("Catalog_Организации");
    const buyerDeletion = deletionField("Catalog_Контрагенты");
    const [orgCard, buyerCard, checkedContract] = await Promise.all([
      readOpt(conn, "Catalog_Организации", orgRef, ["Description", ...orgDeletion]),
      readOpt(conn, "Catalog_Контрагенты", buyerRef, [
        "Description",
        "ИдентификационныйКодЛичности",
        "ГосударственноеУчреждение",
        ...buyerDeletion,
      ]),
      saleContract(
        conn,
        "Catalog_ДоговорыКонтрагентов",
        contractRef,
        buyerRef,
        orgRef,
        checkSettlement ? dateTime.slice(0, 10) : undefined,
      ),
    ]);
    if (
      (orgDeletion.length && orgCard.DeletionMark !== false) ||
      (buyerDeletion.length && buyerCard.DeletionMark !== false)
    )
      throw new InputError("Не удалось подтвердить, что организация и покупатель счёта действуют.");
    const contractCard: ODataEntity = checkedContract?.card ?? {};
    basisInfo = {
      ref: basisRef,
      number: docNumber(str(basis["Number"])),
      date: str(basis["Date"]).slice(0, 10),
      total: Number(basis["СуммаДокумента"] ?? 0),
      posted: basis["Posted"] === true,
    };
    org = { ref: orgRef, name: str(orgCard["Description"]) };
    buyer = {
      ref: buyerRef,
      name: str(buyerCard["Description"]),
      bin: str(buyerCard["ИдентификационныйКодЛичности"]) || undefined,
    };
    const contractOk = !!checkedContract;
    if (contractRef && !contractOk)
      choices.push({
        field: "contract",
        reason:
          "Проверьте договор счёта, его владельца и организацию. Не удалось подтвердить договор покупателя.",
        options: [],
        howTo: "Исправьте договор в счёте или создайте реализацию без основания (buyer + lines + contract).",
      });
    contract = checkedContract?.contract;
    const currency = refOf(contractCard["ВалютаВзаиморасчетов_Key"]) ?? refOf(basis["ВалютаДокумента_Key"]);
    // Валюта и курс: валюта — договора (как 1С), курс — из регистра «Курсы валют» на дату реализации.
    const basisCurrencyRef = refOf(basis["ВалютаДокумента_Key"]);
    const [docCurrency, basisCurrency, accounts] = await Promise.all([
      currencyByRef(conn, currency).catch(() => undefined),
      currencyByRef(conn, basisCurrencyRef).catch(() => undefined),
      orgBankAccountsWithCurrency(conn, orgRef),
    ]);
    settlementInTenge = docCurrency?.isTenge === true;
    if (currency && basisCurrencyRef && !sameRef(currency, basisCurrencyRef))
      warnings.push(
        `Валюта счёта-основания № ${docNumber(str(basis["Number"]))} (${basisCurrency?.name ?? basisCurrencyRef}) не совпадает ` +
          `с валютой договора (${docCurrency?.name ?? currency}). Реализация будет в валюте договора, а цены и суммы ` +
          "строк скопированы из счёта как есть — без пересчёта. Исправьте счёт или договор до подтверждения.",
      );
    let rate: { rate: number; multiplier: number } = {
      rate: Number(basis["КурсВзаиморасчетов"] ?? 1) || 1,
      multiplier: Number(basis["КратностьВзаиморасчетов"] ?? 1) || 1,
    };
    let rateOrigin: "explicit" | "register" | "invoice" | "tenge" | "unknown" = "unknown";
    // Явная пара «курс + кратность» (изменение пользователя): строгая проверка, без тихой записи.
    const explicit = parseFxExplicit(input.rate, input.multiplier);
    if ("error" in explicit)
      choices.push({
        field: "rate",
        reason: explicit.error.reason,
        options: [],
        howTo: explicit.error.howTo,
      });
    else if (docCurrency?.isTenge) {
      rate = { rate: 1, multiplier: 1 };
      rateOrigin = "tenge";
      const conflict = tengeFxConflict(explicit.pair);
      if (conflict)
        choices.push({ field: "rate", reason: conflict.reason, options: [], howTo: conflict.howTo });
    } else if (docCurrency && explicit.pair.explicitRate) {
      rate = { rate: explicit.pair.rate, multiplier: explicit.pair.multiplier };
      rateOrigin = "explicit";
      notes.push(
        `Валюта реализации ${docCurrency.name}; ${explicitRateText(docCurrency, explicit.pair)} — на дату реализации. ` +
          "Цены и суммы строк скопированы из счёта как есть, без пересчёта.",
      );
    } else if (docCurrency) {
      const r = await rateForDocument(conn, docCurrency, date);
      if (r) {
        rate = r;
        rateOrigin = "register";
        notes.push(
          `Валюта реализации ${docCurrency.name}; курс ${rateText(docCurrency, r)} — на дату реализации.`,
        );
      } else {
        const basisRate = Number(basis["КурсВзаиморасчетов"]);
        const basisMult = Number(basis["КратностьВзаиморасчетов"]);
        const basisRateOk = Number.isFinite(basisRate) && basisRate > 0;
        const basisMultOk = Number.isFinite(basisMult) && Number.isInteger(basisMult) && basisMult >= 1;
        const sameCurrency = !!basisCurrencyRef && !!currency && sameRef(basisCurrencyRef, currency);
        if (sameCurrency && basisRateOk && basisMultOk) {
          rateOrigin = "invoice";
          warnings.push(
            `В регистре «Курсы валют» нет курса ${docCurrency.name} на ${date} (или только курс 1) — курс взят из счёта (${rate.rate}). ` +
              "Загрузите курсы в 1С и повторите план.",
          );
        } else {
          choices.push({
            field: "rate",
            reason:
              `В регистре «Курсы валют» нет курса ${docCurrency.name} на ${date} (или только курс 1), ` +
              "а проверенного курса счёта-основания в той же валюте нет — подставлять 1/1 запрещено.",
            options: [],
            howTo:
              "Загрузите курсы в 1С на дату реализации или передайте rate (тенге за multiplier единиц валюты) вместе с multiplier.",
          });
        }
      }
    } else if (explicit.pair.explicitRate) {
      choices.push({
        field: "rate",
        reason:
          "Передана явная пара «курс + кратность», но валюта реализации не подтверждена (нет ни валюты договора, ни валюты счёта-основания).",
        options: [],
        howTo:
          "Укажите валюту договора/счёта или уберите rate и multiplier — тогда курс возьмём из регистра «Курсы валют» на дату реализации.",
      });
    }
    const actsWay =
      str(contractCard["СпособВыпискиАктовВыполненныхРабот"]) ||
      (buyerCard["ГосударственноеУчреждение"] === true ? "НаПорталеГосЗакупа" : "ВБумажномВиде");
    const bankRef =
      str(basis["СтруктурнаяЕдиница_Type"]) === "StandardODATA.Catalog_БанковскиеСчета"
        ? refOf(basis["СтруктурнаяЕдиница"])
        : undefined;
    if (!services.length && !goods.length)
      throw new InputError(
        `В счёте № ${basisInfo.number} нет строк товаров и услуг — реализацию заполнить нечем.`,
      );
    if (((basis["ОС"] as unknown[] | undefined) ?? []).length)
      notes.push(
        "Строки «ОС» счёта в реализацию не переносятся (так же делает 1С) — основные средства продают отдельным документом.",
      );
    basisWarehouse = refOf(basis["Склад_Key"]);
    header = {
      Date: dateTime,
      Posted: false,
      Организация_Key: orgRef,
      ...(refOf(basis["СтруктурноеПодразделение_Key"])
        ? { СтруктурноеПодразделение_Key: basis["СтруктурноеПодразделение_Key"] }
        : {}),
      ...(refOf(basis["Ответственный_Key"]) ? { Ответственный_Key: basis["Ответственный_Key"] } : {}),
      Контрагент_Key: buyerRef,
      ...(contractOk ? { ДоговорКонтрагента_Key: contractRef } : {}),
      ...(currency ? { ВалютаДокумента_Key: currency } : {}),
      КурсВзаиморасчетов: rate.rate,
      КратностьВзаиморасчетов: rate.multiplier,
      ...(refOf(basis["ТипЦен_Key"]) ? { ТипЦен_Key: basis["ТипЦен_Key"] } : {}),
      УчитыватьНДС: basis["УчитыватьНДС"] === true,
      СуммаВключаетНДС: basis["СуммаВключаетНДС"] === true,
      УчитыватьАкциз: basis["УчитыватьАкциз"] === true,
      СуммаВключаетАкциз: basis["СуммаВключаетАкциз"] === true,
      ...(str(basis["АдресДоставки"]) ? { АдресДоставки: basis["АдресДоставки"] } : {}),
      ...(bankRef ? { БанковскийСчетОрганизации_Key: bankRef } : {}),
      ДокументОснование: basisRef,
      ДокументОснование_Type: BASIS_TYPE,
      СпособВыпискиАктовВыполненныхРабот: actsWay,
      СуммаДокумента: total,
    };
    const rateOriginText =
      rateOrigin === "explicit"
        ? "курс — передан явно"
        : rateOrigin === "register"
          ? "курс — из регистра «Курсы валют» на дату реализации"
          : rateOrigin === "invoice"
            ? "курс — из счёта-основания (регистр недоступен)"
            : rateOrigin === "tenge"
              ? "курс — 1/1 (тенге)"
              : "курс — требует уточнения";
    filled.push(
      "из счёта: организация, контрагент, договор, ответственный, тип цен, флаги НДС/акциза, адрес доставки, " +
        `банковский счёт, строки товаров и услуг; валюта — из договора, ${rateOriginText}; ДокументОснование — счёт`,
    );
    if (!basisInfo.posted)
      notes.push(
        `Счёт-основание № ${basisInfo.number} не проведён — 1С позволяет вводить на его основании, просто к сведению.`,
      );
    if (bankRef) {
      const pick = pickBankForCurrency(accounts, docCurrency, { explicitRef: bankRef });
      if (pick.note) notes.push(pick.note);
    }
  } else {
    invoicePlan = await planQuickInvoice(
      conn,
      {
        database: input.database,
        organization: input.organization,
        buyer: input.buyer!,
        buyerName: input.buyerName,
        date: input.date,
        lines: input.lines!,
        contract: input.contract,
        bankAccount: input.bankAccount,
        rate: input.rate,
        multiplier: input.multiplier,
        sumIncludesVat: input.sumIncludesVat,
        sumIncludesVatExplicit: input.sumIncludesVatExplicit,
        confirm: false,
      },
      { forSale: true },
    );
    choices.push(...invoicePlan.choices);
    notes.push(...invoicePlan.notes);
    org = { ref: invoicePlan.org.ref, name: invoicePlan.org.name };
    buyer = invoicePlan.buyer;
    contract = invoicePlan.contract;
    const p = invoicePlan;
    services = [];
    goods = [];
    p.lines.forEach((l) => {
      const common: Record<string, unknown> = {
        ...(l.ref ? { Номенклатура_Key: l.ref } : {}),
        Количество: l.quantity,
        Цена: l.price,
        Сумма: l.sum,
        ...(p.withVat || l.vatRateRef ? { СтавкаНДС_Key: l.vatRateRef ?? p.vatRefs.get(l.vatRate) } : {}),
        СуммаНДС: l.vat,
      };
      const row =
        l.kind === "service"
          ? { LineNumber: services.length + 1, Содержание: l.content, ...common }
          : { LineNumber: goods.length + 1, ...common, ЕдиницаИзмерения_Key: l.unitRef, Коэффициент: 1 };
      const step = p.nomenclature.byLine.get(l.index);
      if (step) createdNom.set(row, step);
      (l.kind === "service" ? services : goods).push(row);
    });
    total = p.totals.total;
    let actsWay = "ВБумажномВиде";
    if (contract?.ref || buyer?.ref) {
      const [c, b] = await Promise.all([
        saleContract(conn, p.contractSet!, contract?.ref, buyer?.ref ?? "", org.ref),
        readOpt(conn, "Catalog_Контрагенты", buyer?.ref, ["ГосударственноеУчреждение"]),
      ]);
      if (
        contract?.ref &&
        (!c ||
          c.contract.name !== contract.name ||
          c.contract.number !== contract.number ||
          c.contract.date !== contract.date)
      )
        throw new InputError("Реквизиты договора изменились или недоступны. Выполните новый предпросмотр.");
      actsWay =
        str(c?.card["СпособВыпискиАктовВыполненныхРабот"]) ||
        (b["ГосударственноеУчреждение"] === true ? "НаПорталеГосЗакупа" : "ВБумажномВиде");
    }
    header = {
      Date: dateTime,
      Posted: false,
      Организация_Key: org.ref,
      ...(buyer ? { Контрагент_Key: buyer.ref } : {}),
      ...(contract?.ref ? { ДоговорКонтрагента_Key: contract.ref } : {}),
      ...(p.currencyRef ? { ВалютаДокумента_Key: p.currencyRef } : {}),
      КурсВзаиморасчетов: p.rate?.rate ?? 1,
      КратностьВзаиморасчетов: p.rate?.multiplier ?? 1,
      УчитыватьНДС: p.withVat,
      // Как у счёта: чисто спецрежимная реализация без явного выбора — СуммаВключаетНДС=false
      // (нулевая ставка не из цены). Явный sumIncludesVat сохраняется как есть, НДС остаётся 0.
      СуммаВключаетНДС:
        p.withVat &&
        (p.lines.every((l) => isSpecialNonRkVat(l.vatRate))
          ? (input.sumIncludesVatExplicit ?? false)
          : input.sumIncludesVat),
      ...(p.bank ? { БанковскийСчетОрганизации_Key: p.bank.ref } : {}),
      СпособВыпискиАктовВыполненныхРабот: actsWay,
      СуммаДокумента: total,
    };
    filled.push(
      "как quick_invoice: организация, покупатель по БИН, договор, номенклатура, ставки НДС, банковский счёт",
    );
  }

  const kind = operationKind(goods.length, services.length);
  header["ВидОперации"] = kind;
  // Дату подписания бумажного акта 1С заполняет сама по Date.
  // Отчётный период услуг (реквизиты шапки документа) — колонка 3 «Дата выполнения работ (оказания услуг)» Р-1.
  for (const [field, value] of [
    ["ДатаНачалаОтчетногоПериода", input.periodStart],
    ["ДатаОкончанияОтчетногоПериода", input.periodEnd],
  ] as const) {
    if (!value) continue;
    if (!em.properties.some((x) => x.name === field))
      throw new InputError(
        `Реквизита «${field}» нет в опубликованных метаданных реализации — период не задать.`,
      );
    header[field] = `${value}T00:00:00`;
  }

  // Образцы счетов учёта, дубли, группы номенклатуры — параллельно (в режиме «на основании» уже запущены).
  const [candidates, dupRes, groupRows, settlement] = await Promise.all([
    candidatesP,
    dupP ??
      (buyer
        ? dupsFor({ buyerRef: buyer.ref, orgRef: org.ref, total, basisRef: basisInfo?.ref })
        : Promise.resolve({ duplicates: [] as DuplicateSale[], notes: [] as string[] })),
    groupsP ?? groupsFor([...services, ...goods]),
    choices.length
      ? { status: "skip" as const }
      : saleSettlementAccounts(conn, em, header, settlementInTenge),
  ]);
  if (settlement.status === "ok") {
    filled.push(`счета расчётов с покупателем — из ${settlement.source}`);
  } else if (settlement.status === "blocked") {
    choices.push({
      field: "settlementAccounts",
      reason: settlement.reason,
      options: [],
      howTo:
        "Проверьте настройки счетов расчётов с покупателем и авансов в 1С, затем повторите предпросмотр.",
    });
  }
  notes.unshift(...dupRes.notes);
  const groups = new Map(
    groupRows
      .map((r) => [str(r["Ref_Key"]), refOf(r["НоменклатурнаяГруппа_Key"])] as const)
      .filter((e): e is readonly [string, string] => !!e[1]),
  );
  const serviceNoms = services.map((r) => refOf(r["Номенклатура_Key"])).filter((r): r is string => !!r);
  const sampleS = services.length ? pickExactServiceSample(candidates, org.ref, serviceNoms) : undefined;
  const sampleG = goods.length ? pickSample(candidates, org.ref, "Товары") : undefined;
  let payload: Record<string, unknown> = {
    ...header,
    ...(services.length ? { Услуги: services } : {}),
  };
  const samples: Array<{ s: ODataEntity; table: string }> = [];
  if (sampleS) {
    const r = fillFromSample(meta, em, payload, sampleS);
    payload = r.payload;
    notes.push(...r.notes);
    samples.push({ s: sampleS, table: "Услуги" });
  }
  if (goods.length) {
    payload = { ...payload, Товары: goods };
    if (sampleG) {
      const r = fillFromSample(meta, em, payload, sampleG);
      payload = r.payload;
      notes.push(...r.notes.filter((note) => !notes.includes(note)));
      samples.push({ s: sampleG, table: "Товары" });
    }
  }
  // Безопасный групповой профиль услуг: когда точной номенклатуры нет в образцах, но в той же
  // номенклатурной группе есть согласованный профиль БУ/НУ из нескольких проведённых актов.
  // Только для Услуг реализации; товары/закупки/платежи и общий fillFromSample не трогаем.
  let groupSources: GroupCandidateDoc[] = [];
  // Строки, где групповая подстановка позже удалась: их опровергнутые fillFromSample-предупреждения
  // («номенклатура не совпала…») снимаем точечно при формировании ответа.
  const groupAppliedLines = new Set<number>();
  if (services.length && Array.isArray(payload["Услуги"])) {
    const servicesProp = em.properties.find((p) => p.name === "Услуги");
    const rowType = /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(servicesProp?.type ?? "")?.[1];
    const serviceRowMeta = (rowType ? meta.entities.get(rowType) : undefined) as EntityMeta | undefined;
    const serviceRowFields = [...setupFields(serviceRowMeta)];
    // Счета в RowType могут быть опубликованы свойствами без навигаций — такие поля тоже
    // учитываем (проверка активности идёт по EntityType-навигациям планов счетов).
    for (const k of ["СчетДоходовБУ_Key", "СчетДоходовНУ_Key"])
      if (!serviceRowFields.includes(k) && serviceRowMeta?.properties.some((p) => p.name === k))
        serviceRowFields.push(k);
    const canGroup =
      serviceRowFields.includes("СчетДоходовБУ_Key") && serviceRowFields.includes("СчетДоходовНУ_Key");
    const outRows = payload["Услуги"] as Array<Record<string, unknown>>;
    const needing = outRows.filter((r) => !refOf(r["СчетДоходовБУ_Key"]) || !refOf(r["СчетДоходовНУ_Key"]));
    if (canGroup && needing.length) {
      const headerCurrency = refOf((header as Record<string, unknown>)["ВалютаДокумента_Key"]);
      const headerOp = str((header as Record<string, unknown>)["ВидОперации"]) || kind;
      const headerVat = (header as Record<string, unknown>)["УчитыватьНДС"] === true;
      const headerVatIncl = (header as Record<string, unknown>)["СуммаВключаетНДС"] === true;
      const groupDocs: GroupCandidateDoc[] = candidates
        .filter((c) => Array.isArray(c["Услуги"]) && (c["Услуги"] as unknown[]).length > 0)
        .map((c) => ({
          ref: str(c["Ref_Key"]),
          number: docNumber(str(c["Number"])),
          date: str(c["Date"]).slice(0, 10),
          orgRef: str(c["Организация_Key"]) || undefined,
          currencyRef: refOf(c["ВалютаДокумента_Key"]),
          operation: str(c["ВидОперации"]) || undefined,
          vat: c["УчитыватьНДС"] === true,
          vatIncl: c["СуммаВключаетНДС"] === true,
          posted: c["Posted"] === true,
          rows: c["Услуги"] as ODataEntity[],
        }));
      const candNoms = [
        ...new Set(
          groupDocs.flatMap((d) =>
            d.rows.map((r) => refOf(r["Номенклатура_Key"])).filter((x): x is string => !!x),
          ),
        ),
      ];
      let candidateGroups = new Map<string, string>();
      if (candNoms.length) {
        try {
          const candGroupRows = await fetchByKeys(conn.client, nomSet, candNoms, {
            select: ["Ref_Key", "НоменклатурнаяГруппа_Key"],
          }).then((r) => r.rows);
          candidateGroups = new Map(
            candGroupRows
              .map((r) => [str(r["Ref_Key"]), refOf(r["НоменклатурнаяГруппа_Key"])] as const)
              .filter((e): e is readonly [string, string] => !!e[1]),
          );
          for (const [k, v] of [...candidateGroups]) candidateGroups.set(guid(k), v);
        } catch {
          candidateGroups = new Map();
        }
      }
      const navByName = new Map((serviceRowMeta?.navigations ?? []).map((n) => [n.name, n.toType]));
      const chartSetFor = (field: string, fallback: string): string | undefined => {
        const nav = field.endsWith("_Key") ? field.slice(0, -"_Key".length) : field;
        const toType = navByName.get(nav);
        const fromNav = toType ? str(toType).replace(/^StandardODATA\./, "") : undefined;
        if (fromNav && meta.entities.has(fromNav)) return fromNav;
        if (meta.entities.has(fallback)) return fallback;
        return fromNav;
      };
      const buChartSet = chartSetFor("СчетДоходовБУ_Key", "ChartOfAccounts_Типовой");
      const nuChartSet = chartSetFor("СчетДоходовНУ_Key", "ChartOfAccounts_Налоговый");
      // Строго активные записи: DeletionMark === false. Отсутствие записи, небулев маркер,
      // недоступный набор или ошибка чтения — «не проверено», согласия не даёт (fail-closed).
      const verifyRefs = async (
        setName: string | undefined,
        refs: string[],
      ): Promise<{
        active: Set<string>;
        blocked: Set<string>;
        unverified: Set<string>;
        unavailable: boolean;
      }> => {
        const norm = [...new Set(refs.map((r) => str(r).toLowerCase()).filter(Boolean))];
        const empty = {
          active: new Set<string>(),
          blocked: new Set<string>(),
          unverified: new Set<string>(),
        };
        if (!norm.length) return { ...empty, unavailable: false };
        if (!setName) return { ...empty, unverified: new Set(norm), unavailable: true };
        let available: ReadonlySet<string>;
        try {
          available = await conn.available();
        } catch {
          return { ...empty, unverified: new Set(norm), unavailable: true };
        }
        if (!available.has(setName)) return { ...empty, unverified: new Set(norm), unavailable: true };
        let rows: ODataEntity[];
        try {
          rows = (await fetchByKeys(conn.client, setName, norm, { select: ["Ref_Key", "DeletionMark"] }))
            .rows;
        } catch {
          return { ...empty, unverified: new Set(norm), unavailable: true };
        }
        const byRef = new Map(rows.map((r) => [str(r["Ref_Key"]).toLowerCase(), r]));
        const active = new Set<string>();
        const blocked = new Set<string>();
        const unverified = new Set<string>();
        for (const ref of norm) {
          const row = byRef.get(ref);
          if (!row) {
            unverified.add(ref);
            continue;
          }
          if (row["DeletionMark"] === false) active.add(ref);
          else if (row["DeletionMark"] === true) blocked.add(ref);
          else unverified.add(ref);
        }
        return { active, blocked, unverified, unavailable: false };
      };
      const groupSet =
        CATALOGS.nomenclatureGroups.find((s) => meta.entities.has(s)) ?? CATALOGS.nomenclatureGroups[0];
      // Кандидаты с помеченной на удаление или непроверенной номенклатурой/счетами — не образцы.
      const candNomRefs = [
        ...new Set(
          groupDocs.flatMap((d) =>
            d.rows.map((r) => refOf(r["Номенклатура_Key"])).filter((x): x is string => !!x),
          ),
        ),
      ];
      const candAccBu = [
        ...new Set(groupDocs.flatMap((d) => d.rows.map((r) => str(r["СчетДоходовБУ_Key"])).filter(Boolean))),
      ];
      const candAccNu = [
        ...new Set(groupDocs.flatMap((d) => d.rows.map((r) => str(r["СчетДоходовНУ_Key"])).filter(Boolean))),
      ];
      const candGroupRefs = [...new Set(candidateGroups.values())];
      const [candNomCheck, candGrpCheck, candBuCheck, candNuCheck] = await Promise.all([
        verifyRefs(nomSet, candNomRefs),
        verifyRefs(groupSet, candGroupRefs),
        verifyRefs(buChartSet, candAccBu),
        verifyRefs(nuChartSet, candAccNu),
      ]);
      const candNomBlocked = new Set(
        [...candNomCheck.blocked, ...candNomCheck.unverified].map((r) => guid(r)),
      );
      const blockedAcc = new Set(
        [
          ...candBuCheck.blocked,
          ...candBuCheck.unverified,
          ...candNuCheck.blocked,
          ...candNuCheck.unverified,
        ].map((r) => r.toLowerCase()),
      );
      const blockedGrp = new Set(
        [...candGrpCheck.blocked, ...candGrpCheck.unverified].map((r) => r.toLowerCase()),
      );
      const cleanGroupDocs = groupDocs
        .map((d) => ({
          ...d,
          rows: d.rows.filter((r) => {
            const nom = refOf(r["Номенклатура_Key"]);
            if (!nom || candNomBlocked.has(guid(nom))) return false;
            const g = candidateGroups.get(nom) ?? candidateGroups.get(guid(nom));
            if (g && blockedGrp.has(str(g).toLowerCase())) return false;
            const bu = str(r["СчетДоходовБУ_Key"]).toLowerCase();
            const nu = str(r["СчетДоходовНУ_Key"]).toLowerCase();
            if ((bu && blockedAcc.has(bu)) || (nu && blockedAcc.has(nu))) return false;
            return true;
          }),
        }))
        .filter((d) => d.rows.length > 0);
      const applyOk = async (
        i: number,
        row: Record<string, unknown>,
        nom: string,
        group: string,
        res: Extract<GroupProfileResult, { status: "ok" }>,
        label: string,
      ): Promise<void> => {
        // Не перезаписываем явную настройку строки: заполняем только пустой слот и только
        // при совпадении явного счёта с профилем; расхождение — safe-stop с пояснением.
        const explicitBu = refOf(row["СчетДоходовБУ_Key"]);
        const explicitNu = refOf(row["СчетДоходовНУ_Key"]);
        const profileBu = str(res.values["СчетДоходовБУ_Key"]);
        const profileNu = str(res.values["СчетДоходовНУ_Key"]);
        if (explicitBu && !sameRef(explicitBu, profileBu)) {
          notes.push(
            `Услуги, строка ${i + 1}: в строке уже указан счёт доходов БУ, ${label} предлагает другой — чужую номенклатуру и счета не переносим; счета не заполнены.`,
          );
          return;
        }
        if (explicitNu && !sameRef(explicitNu, profileNu)) {
          notes.push(
            `Услуги, строка ${i + 1}: в строке уже указан счёт доходов НУ, ${label} предлагает другой — чужую номенклатуру и счета не переносим; счета не заполнены.`,
          );
          return;
        }
        const [buCheck, nuCheck, grpCheck, nomCheck] = await Promise.all([
          verifyRefs(buChartSet, [profileBu].filter(Boolean)),
          verifyRefs(nuChartSet, [profileNu].filter(Boolean)),
          verifyRefs(groupSet, [group]),
          verifyRefs(nomSet, [nom]),
        ]);
        const bad: string[] = [];
        if (buCheck.blocked.size) bad.push("счёт доходов БУ помечен на удаление");
        if (nuCheck.blocked.size) bad.push("счёт доходов НУ помечен на удаление");
        if (grpCheck.blocked.size) bad.push("номенклатурная группа помечена на удаление");
        if (nomCheck.blocked.size) bad.push("номенклатура помечена на удаление");
        const unknown: string[] = [];
        if (buCheck.unverified.size || buCheck.unavailable) unknown.push("счёт доходов БУ");
        if (nuCheck.unverified.size || nuCheck.unavailable) unknown.push("счёт доходов НУ");
        if (grpCheck.unverified.size || grpCheck.unavailable) unknown.push("номенклатурная группа");
        if (nomCheck.unverified.size || nomCheck.unavailable) unknown.push("номенклатура");
        if (bad.length || unknown.length) {
          const parts = [...bad, ...unknown.map((u) => `${u} — не подтверждён в 1С`)];
          notes.push(
            `Услуги, строка ${i + 1}: ${label} найден (${res.sources.length} акта), но ${parts.join(", ")} — не заполнено. Проверьте план счетов и группы в 1С.`,
          );
          return;
        }
        if (!explicitBu) row["СчетДоходовБУ_Key"] = res.values["СчетДоходовБУ_Key"];
        if (!explicitNu) row["СчетДоходовНУ_Key"] = res.values["СчетДоходовНУ_Key"];
        for (const [k, v] of Object.entries(res.values)) {
          if (k === "СчетДоходовБУ_Key" || k === "СчетДоходовНУ_Key") continue;
          if (k in row && !sameValue(row[k], v)) continue;
          row[k] = v;
        }
        if (res.diverged?.length)
          notes.push(
            `Услуги, строка ${i + 1}: персональная аналитика из образцов расходится и не переносилась (${res.diverged.join(", ")}); счета БУ/НУ — согласованные.`,
          );
        groupSources.push(...res.sources.filter((s) => !groupSources.some((g) => sameRef(g.ref, s.ref))));
        // Подстановка проверена (активные счета/группа/номенклатура) и применена: строка больше
        // не «без настроек», её старое предупреждение fillFromSample ниже снимем.
        groupAppliedLines.add(i);
      };
      const pushConflict = (
        i: number,
        profiles: Array<{ accounts: Record<string, unknown>; sources: GroupCandidateDoc[] }>,
        label: string,
      ): void => {
        choices.push({
          field: `services[${i}].accounts`,
          reason: `Для услуги ${label} найдены ${profiles.length} различающиеся схемы счетов БУ/НУ в проведённых актах — нужен явный выбор, догадки запрещены.`,
          options: profiles.map((p) => ({
            СчетДоходовБУ_Key: p.accounts["СчетДоходовБУ_Key"],
            СчетДоходовНУ_Key: p.accounts["СчетДоходовНУ_Key"],
            sources: p.sources.map((s) => `№ ${s.number} от ${s.date} (ref ${s.ref})`),
          })),
          howTo:
            "Инструмент счета БУ/НУ на вход не принимает: приведите счета доходов к единой схеме в проведённых актах 1С (те же организация, валюта, вид операции и режим НДС) и повторите план, либо введите реализацию вручную в 1С. Ничего не создано.",
        });
        notes.push(
          `Услуги, строка ${i + 1}: безопасная остановка — схемы БУ/НУ ${label} расходятся (${profiles.length} варианта); укажите счета в 1С явно.`,
        );
      };
      for (let i = 0; i < outRows.length; i++) {
        const row = outRows[i]!;
        if (refOf(row["СчетДоходовБУ_Key"]) && refOf(row["СчетДоходовНУ_Key"])) continue;
        const nom = refOf(row["Номенклатура_Key"]);
        if (!nom) continue;
        const group = groups.get(nom) ?? groups.get(guid(nom));
        if (!group) {
          notes.push(
            `Услуги, строка ${i + 1}: нет действующей номенклатурной группы в карточке номенклатуры — групповой профиль не применялся; счета доходов не заполнены.`,
          );
          continue;
        }
        const profileArgs = {
          nomRef: nom,
          groupRef: group,
          orgRef: org.ref,
          currencyRef: headerCurrency,
          operation: headerOp,
          vat: headerVat,
          vatIncl: headerVatIncl,
          rowFields: serviceRowFields,
          candidateGroups,
        };
        // Построчный точный образец: когда эта же услуга уже есть в проведённых актах
        // (в т.ч. в разных документах для разных строк), её настройки — отдельно,
        // без переноса чужой номенклатуры. Одного акта достаточно.
        const selfDocs = cleanGroupDocs
          .map((d) => ({
            ...d,
            rows: d.rows.filter((r) => sameRef(refOf(r["Номенклатура_Key"]), nom)),
          }))
          .filter((d) => d.rows.length > 0);
        if (selfDocs.length) {
          const exact = selectGroupServiceProfile({
            ...profileArgs,
            candidates: selfDocs,
            minDocs: 1,
            sameNom: "include",
          });
          if (exact.status === "ok") {
            await applyOk(i, row, nom, group, exact, "точный образец услуги");
            continue;
          }
          if (exact.status === "conflict") {
            pushConflict(i, exact.profiles, "этой услуги в проведённых актах");
            continue;
          }
        }
        const res = selectGroupServiceProfile({ ...profileArgs, candidates: cleanGroupDocs });
        if (res.status === "ok") {
          await applyOk(i, row, nom, group, res, "согласованный профиль группы");
        } else if (res.status === "conflict") {
          pushConflict(i, res.profiles, "в группе");
        } else if (res.reason === "single-source") {
          notes.push(
            `Услуги, строка ${i + 1}: только один проведённый акт с той же группой — по одному чужому примеру профиль не переносим; счета доходов не заполнены.`,
          );
        } else {
          notes.push(
            `Услуги, строка ${i + 1}: согласованного профиля БУ/НУ в той же группе нет (нужно несколько проведённых актов с совпадающими счетами) — счета доходов не заполнены.`,
          );
        }
      }
      // fillFromSample выше не знал про групповой профиль: для строк, где проверенная
      // подстановка удалась, его «номенклатура не совпала…» уже опровергнуто — снимаем точечно.
      // Остальные предупреждения (конфликты, safe-stop, неподтверждённые ссылки) — как были.
      if (groupAppliedLines.size) {
        const stale = new Set(
          [...groupAppliedLines].map(
            (i) =>
              `Услуги, строка ${i + 1}: номенклатура не совпала ни с одной строкой образца — настройки учёта не подставлены.`,
          ),
        );
        for (let k = notes.length - 1; k >= 0; k--) {
          const current = notes[k];
          if (current !== undefined && stale.has(current)) notes.splice(k, 1);
        }
      }
      if (groupSources.length) {
        const uniq = [...new Map(groupSources.map((s) => [s.ref, s])).values()];
        groupSources = uniq;
        // Источник настроек — прямо в сообщении (номера и даты проведённых актов), без GUID:
        // счета взяты не из счёта-основания и не из одной строки, а из согласованного профиля группы.
        filled.push(
          `счета доходов БУ/НУ для новых услуг — согласованный профиль группы из ${uniq.length} проведённых актов: ` +
            uniq.map((s) => `№ ${s.number} от ${s.date}`).join(", "),
        );
      }
    }
  }
  if (services.length && !sampleS && groupSources.length === 0)
    notes.push(
      "Нет реализации этой организации со строками услуг и счетами учёта — счета доходов в строках не заполнены; " +
        "перед проведением заполните их в 1С (или сначала проведите одну реализацию услуг из 1С).",
    );
  if (goods.length && !sampleG)
    notes.push(
      "Нет реализации этой организации со строками товаров и счетами учёта — счета учёта/себестоимости в строках не " +
        "заполнены; перед проведением заполните их в 1С.",
    );
  if (!samples.length && groupSources.length) {
    const kpnVals = candidates
      .filter((c) => groupSources.some((g) => sameRef(g.ref, str(c["Ref_Key"]))))
      .map((c) => c["УчитыватьКПН"]);
    if (kpnVals.length && kpnVals.every((v) => typeof v === "boolean" && v === kpnVals[0]))
      payload["УчитыватьКПН"] = kpnVals[0];
  }
  const sample = samples[0]?.s;
  // УчитыватьКПН — признак организации; через OData 1С его не ставит — как в образце той же организации.
  if (sample && typeof sample["УчитыватьКПН"] === "boolean") payload["УчитыватьКПН"] = sample["УчитыватьКПН"];
  if (samples.length) {
    filled.push(
      "счета учёта, вид учёта НУ, вид операции НДС, субконто — из реализации " +
        samples
          .map(
            ({ s, table }) =>
              `№ ${docNumber(str(s["Number"]))} от ${str(s["Date"]).slice(0, 10)} (${table}${s["Posted"] === true ? ", проведена" : ", не проведена"})`,
          )
          .join(" и "),
    );
    if (samples.some(({ s }) => s["Posted"] !== true))
      notes.push(
        "Образец счетов учёта не проведён (проведённой реализации с такими строками нет) — счета взяты из неё; " +
          "1С проверит их при проведении.",
      );
  }
  if (settlement.status === "ok") {
    // Для счетов расчётов приоритет у проверенной пары, включая пустой аванс.
    delete payload[SALE_ADVANCE];
    Object.assign(payload, settlement.fields);
  }
  // Субконто по позиции строки.
  if (Array.isArray(payload["Услуги"]))
    payload["Услуги"] = fixSubconto(payload["Услуги"] as Array<Record<string, unknown>>, groups);
  if (Array.isArray(payload["Товары"]))
    payload["Товары"] = fixSubconto(payload["Товары"] as Array<Record<string, unknown>>, groups);

  // Склад — только для товаров.
  if (goods.length) {
    const w = await resolveWarehouse(conn, input.warehouse, basisWarehouse, refOf(sampleG?.["Склад_Key"]));
    if (w.choice) choices.push(w.choice);
    if (w.note) notes.push(w.note);
    if (w.ref) payload["Склад_Key"] = w.ref;
  } else if (input.warehouse)
    notes.push("Склад указан, но строк товаров нет — склад не нужен и не заполнен.");

  // Строки с создаваемой номенклатурой: найти их в payload по порядку (fill/fix копируют объекты).
  const mapped = new Map<Record<string, unknown>, string>();
  for (const table of ["Услуги", "Товары"] as const) {
    const src = table === "Услуги" ? services : goods;
    const out = (payload[table] as Array<Record<string, unknown>> | undefined) ?? [];
    src.forEach((row, i) => {
      const step = createdNom.get(row);
      if (step && out[i]) mapped.set(out[i]!, step);
    });
  }

  return {
    ready: choices.length === 0,
    choices,
    notes,
    warnings,
    mode: input.basis ? "basis" : "direct",
    basis: basisInfo,
    org,
    buyer,
    contract,
    counterpartyMatch: invoicePlan?.counterpartyMatch,
    contractAutoSelected: invoicePlan?.contractAutoSelected,
    date,
    dateTime,
    operationKind: kind,
    header: payload,
    services: (payload["Услуги"] as Array<Record<string, unknown>> | undefined) ?? [],
    goods: (payload["Товары"] as Array<Record<string, unknown>> | undefined) ?? [],
    createdNom: mapped,
    total,
    saleSet,
    sample: sample
      ? {
          ref: str(sample["Ref_Key"]),
          number: docNumber(str(sample["Number"])),
          date: str(sample["Date"]).slice(0, 10),
          posted: sample["Posted"] === true,
          tables: samples.map((x) => x.table),
        }
      : undefined,
    filled,
    duplicates: dupRes.duplicates,
    invoicePlan,
  };
}

interface Step {
  step: string;
  entitySet: string;
  payload: Record<string, unknown>;
  label: string;
}

/** Payload реализации: ссылки на создаваемые договор/номенклатуру — назначенные журналом. */
export function salePayload(
  plan: SalePlan,
  assigned: Map<string, string | undefined>,
): Record<string, unknown> {
  const sub = (rows: Array<Record<string, unknown>>) =>
    rows.map((r) => {
      const step = plan.createdNom.get(r);
      if (!step) return r;
      const ref = assigned.get(step);
      const next: Record<string, unknown> = { ...r, ...(ref ? { Номенклатура_Key: ref } : {}) };
      for (const [k, v] of Object.entries(r))
        if (
          k.startsWith("Субконто") &&
          k.endsWith("_Type") &&
          v === "StandardODATA.Catalog_Номенклатура" &&
          ref
        )
          next[k.slice(0, -5)] = ref;
      return next;
    });
  const out: Record<string, unknown> = { ...plan.header };
  if (plan.services.length) out["Услуги"] = sub(plan.services);
  if (plan.goods.length) out["Товары"] = sub(plan.goods);
  if (plan.contract?.action === "create") {
    const ref = assigned.get("contract");
    if (ref) out["ДоговорКонтрагента_Key"] = ref;
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

function steps(plan: SalePlan, assigned: Map<string, string | undefined>): Step[] {
  const out: Step[] = [];
  const ip = plan.invoicePlan;
  if (ip && plan.contract?.action === "create")
    out.push({
      step: "contract",
      entitySet: ip.contractSet!,
      payload: contractPayload(ip),
      label: `Договор «${plan.contract.name}»`,
    });
  if (ip) out.push(...ip.nomenclature.steps);
  out.push({
    step: "sale",
    entitySet: plan.saleSet,
    payload: salePayload(plan, assigned),
    label: "Реализация товаров и услуг",
  });
  return out;
}

function planView(plan: SalePlan) {
  const rows = [
    ...plan.services.map((r) => ({ kind: "услуга", r })),
    ...plan.goods.map((r) => ({ kind: "товар", r })),
  ];
  // Preserve the original position within each group, including lines without an override.
  const direct = plan.mode === "direct" ? plan.invoicePlan?.lines : undefined;
  const selected = direct
    ? [...direct.filter((l) => l.kind === "service"), ...direct.filter((l) => l.kind === "goods")]
    : [];
  return {
    mode: plan.mode === "basis" ? "на основании счёта" : "без основания",
    ...(plan.basis ? { basis: plan.basis } : {}),
    date: plan.date,
    organization: plan.org,
    ...(plan.buyer ? { buyer: plan.buyer } : {}),
    ...(plan.contract
      ? {
          contract:
            plan.contract.action === "create"
              ? { action: "создать", name: plan.contract.name }
              : {
                  action: plan.contract.auto ? "подставлен автоматически" : "найден",
                  ref: plan.contract.ref,
                  name: plan.contract.name,
                  number: plan.contract.number,
                  date: plan.contract.date,
                },
        }
      : {}),
    ...(plan.counterpartyMatch ? { counterpartyMatch: plan.counterpartyMatch } : {}),
    ...(plan.contractAutoSelected ? { contractAutoSelected: plan.contractAutoSelected } : {}),
    operationKind: plan.operationKind,
    ...(plan.header["Склад_Key"] ? { warehouse: plan.header["Склад_Key"] } : {}),
    ...(plan.header["БанковскийСчетОрганизации_Key"]
      ? { bankAccount: plan.header["БанковскийСчетОрганизации_Key"] }
      : {}),
    lines: rows.map(({ kind, r }, index) => {
      const vatRateRef = selected[index]?.vatRateRef;
      return {
        kind,
        ...(plan.createdNom.has(r)
          ? { nomenclature: "создать" }
          : { nomenclatureRef: r["Номенклатура_Key"] }),
        ...(r["Содержание"] ? { content: r["Содержание"] } : {}),
        quantity: r["Количество"],
        price: r["Цена"],
        sum: r["Сумма"],
        ...(vatRateRef ? { vatRateRef } : {}),
        ...(Number(r["СуммаНДС"] ?? 0) ? { vat: r["СуммаНДС"] } : {}),
      };
    }),
    totals: {
      total: plan.total,
      withVat: plan.header["УчитыватьНДС"] === true,
      vatIncluded: plan.header["СуммаВключаетНДС"] === true,
    },
    ...(plan.header["ВалютаДокумента_Key"]
      ? {
          currency: {
            ref: plan.header["ВалютаДокумента_Key"],
            rate: plan.header["КурсВзаиморасчетов"],
            multiplier: plan.header["КратностьВзаиморасчетов"],
          },
        }
      : {}),
    ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
    filledFrom: plan.filled,
    ...(plan.sample ? { accountsSample: plan.sample } : {}),
    ...(plan.buyer ? { possibleDuplicates: plan.duplicates } : {}),
  };
}

const dupList = (d: DuplicateSale[]): string =>
  d.map((x) => `№ ${x.number} от ${x.date} на ${x.total} (ref ${x.ref})`).join("; ");

/** Перечитывает созданную реализацию и печатает формы (если просили). */
async function finish(
  conn: Connection,
  saleSet: string,
  saleRef: string,
  input: QuickSaleInput,
  base: Record<string, unknown>,
  notes: string[],
): Promise<CallToolResult> {
  const doc = await conn.client.getEntity(`${saleSet}(guid'${saleRef}')?$format=json`);
  let pdf: Record<string, unknown> | undefined;
  let pdfFiles: Array<{ name: string; pdf: Buffer }> = [];
  if (input.print !== "none") {
    try {
      const printed = await printSale(conn, saleRef, {
        form: input.print as SaleForm,
        outputDir: input.outputDir,
        doc,
      });
      notes.push(...printed.notes);
      const files = printedFilesOutput(printed.files);
      pdf = { files, ...(files[0]?.path ? { path: files[0].path } : {}) };
      pdfFiles = printed.files.map((f) => ({ name: f.name, pdf: f.pdf }));
    } catch (e) {
      pdf = {
        error: `PDF не построен: ${(e as Error).message}. Реализация создана — повторите read.document.print_sale.`,
      };
    }
  }
  const result = ok({
    ...base,
    sale: {
      ref: str(doc["Ref_Key"]) || saleRef,
      number: docNumber(str(doc["Number"])),
      number1C: str(doc["Number"]),
      date: str(doc["Date"]).slice(0, 10),
      total: Number(doc["СуммаДокумента"] ?? 0),
      posted: doc["Posted"] === true,
      operationKind: str(doc["ВидОперации"]),
    },
    ...(pdf ? { pdf } : {}),
    ...(notes.length ? { notes } : {}),
  });
  for (const f of pdfFiles)
    result.content.push({
      type: "resource",
      resource: {
        uri: `onec-print:///${encodeURIComponent(f.name)}`,
        mimeType: "application/pdf",
        blob: f.pdf.toString("base64"),
      },
    });
  return result;
}

export async function quickSale(
  conn: Connection,
  input: QuickSaleInput,
  original: Record<string, unknown> = input,
): Promise<CallToolResult> {
  const args = { ...input };
  return withGroupStatus(conn, QUICK_SALE_TOOL, args, (current) => runQuickSale(conn, current), original);
}

async function runQuickSale(conn: Connection, input: QuickSaleInput): Promise<CallToolResult> {
  const started = Date.now();
  if (!(await isKazakhstan(conn)))
    throw new InputError("write.sales.quick_sale работает с казахстанской базой (БИН/ИИН, тенге, НДС РК).");
  // outputDir проверяется до записи.
  if (input.print !== "none") await printTarget(conn, input.outputDir);
  const requestHash = fingerprintWriteInput(QUICK_SALE_TOOL, input as unknown as Record<string, unknown>);
  const blocked = writeBlocked(conn);

  if (input.confirm) {
    if (!input.operationId)
      throw new InputError("Сначала план (confirm=false). При confirm=true передайте operationId из плана.");
    if (blocked) throw new InputError(blocked);
    const opId = input.operationId;
    const sub = (step: string) => ({
      id: subOperationId(opId, step),
      hash: subRequestHash(requestHash, step),
    });
    const saleOp = sub("sale");
    const settled = await conn.client.operationSettled(saleOp.id, saleOp.hash);
    if (settled?.result["Ref_Key"]) {
      const saleSet = await requireEntity(conn, DOCUMENTS.sales, "Документ «Реализация товаров и услуг»");
      return finish(
        conn,
        saleSet,
        settled.result["Ref_Key"],
        input,
        {
          created: true,
          replayed: true,
          database: conn.cfg.name,
          operationId: opId,
          note: "Реализация уже была создана этой операцией — повторно не создавалась.",
        },
        [],
      );
    }
  }

  const plan = await planQuickSale(conn, input);
  const view = planView(plan);
  if (!plan.ready)
    return ok({
      dryRun: true,
      ready: false,
      database: conn.cfg.name,
      choices: plan.choices,
      ...view,
      ...(plan.notes.length ? { notes: plan.notes } : {}),
      note: "Нужно уточнение — выберите вариант и повторите план. Ничего не создано.",
      elapsedMs: Date.now() - started,
    });
  const opId = input.operationId ?? randomUUID();
  const sub = (step: string) => ({ id: subOperationId(opId, step), hash: subRequestHash(requestHash, step) });
  const assigned = new Map<string, string | undefined>();
  const prepare = async (s: Step) => {
    const { id, hash } = sub(s.step);
    await withWriteOperation(id, hash, () => conn.client.prepareCreate(s.entitySet, s.payload));
    return (await conn.client.operationEntry(id))?.refKey;
  };
  if (!blocked && !input.confirm)
    for (const s of steps(plan, assigned)) if (s.step !== "sale") assigned.set(s.step, await prepare(s));

  if (input.confirm) {
    // Старый адаптер хранит только дочерние записи. Без них подтверждение недопустимо.
    for (const step of steps(plan, assigned)) {
      const entry = await conn.client.operationEntry(sub(step.step).id);
      if (!entry) throw new InputError("Шаг не подготовлен. Выполните новый план.");
      assigned.set(step.step, entry.refKey);
    }
  }
  const all = steps(plan, assigned);
  if (!blocked && !input.confirm) {
    const last = all[all.length - 1]!;
    await prepare(last);
    // Для старого адаптера одного документа журнал шага уже хранит весь план.
    if (all.length > 1 || conn.client.prepareGroup)
      await conn.client.prepareGroup(
        opId,
        requestHash,
        last.entitySet,
        all.map((s) => ({ name: s.step, operationId: sub(s.step).id })),
        batchPlan(),
      );
  }

  const execute = async () => {
    if (blocked) throw new InputError(blocked);
    if (all.length > 1)
      for (const step of all) {
        const { id, hash } = sub(step.step);
        await conn.client.checkPrepared(id, step.entitySet, step.payload, hash);
      }
    const created: Array<Record<string, unknown>> = [];
    let saleRef = "";
    for (const s of all) {
      const { id, hash } = sub(s.step);
      let entity: ODataEntity;
      try {
        entity = await withWriteOperation(id, hash, () =>
          conn.client.create<ODataEntity>(s.entitySet, s.payload),
        );
      } catch (e) {
        if (e instanceof WriteReview) throw e;
        const done = created.length
          ? "Уже создано: " +
            created.map((c) => String(c.type) + " (ref " + String(c.ref) + ")").join(", ") +
            "."
          : "";
        throw new InputError(
          "Шаг «" +
            s.label +
            "» не выполнен. " +
            (e as Error).message +
            " " +
            done +
            " Сверьте операцию, прежде чем составлять новый план.",
        );
      }
      const ref = str(entity["Ref_Key"]);
      if (s.step === "sale") saleRef = ref;
      else
        created.push({
          type: s.label,
          ref,
          ...(entity["_operation_replayed"] === true ? { replayed: true } : {}),
        });
    }
    return finish(
      conn,
      plan.saleSet,
      saleRef,
      input,
      {
        created: true,
        database: conn.cfg.name,
        operationId: opId,
        ...(created.length ? { createdObjects: created } : {}),
        possibleDuplicates: plan.duplicates,
      },
      [
        ...(plan.duplicates.length
          ? [
              `ВНИМАНИЕ: создана ещё одна реализация, хотя уже есть ${dupList(plan.duplicates)}. Если она не нужна — ` +
                "пометьте созданную на удаление (write.entity.mark_for_deletion).",
            ]
          : []),
        "Реализация создана без проведения: проверьте и проведите её в 1С (write.document.post_document).",
      ],
    );
  };
  if (input.confirm) return execute();
  stageExecution(execute);
  const forms =
    input.print === "none"
      ? ""
      : ` + PDF (${[
          ...(plan.services.length && input.print !== "waybill" ? ["акт Р-1"] : []),
          ...(plan.goods.length && input.print !== "act" ? ["накладная З-2"] : []),
        ].join(", ")})`;
  return ok({
    dryRun: true,
    ready: true,
    database: conn.cfg.name,
    operationId: opId,
    ...view,
    payload: all[all.length - 1]!.payload,
    willCreate: all.map((s) =>
      s.step === "sale" ? `Реализация товаров и услуг (без проведения)${forms}` : s.label,
    ),
    ...(plan.notes.length ? { notes: plan.notes } : {}),
    note:
      (plan.duplicates.length
        ? `ВОЗМОЖНЫЙ ДУБЛЬ: ${dupList(plan.duplicates)}. Покажите possibleDuplicates пользователю и спросите: ` +
          "использовать существующую (PDF — read.document.print_sale с её ref) или создать ещё. confirm=true — только " +
          "после ответа «создай ещё». "
        : "") +
      (blocked
        ? `План. ВНИМАНИЕ: ${blocked} confirm=true не пройдёт.`
        : "План. Ничего не создано. Чтобы создать, повторите вызов с теми же аргументами, confirm=true и этим operationId."),
    elapsedMs: Date.now() - started,
  });
}

export function registerQuickSaleTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    QUICK_SALE_TOOL,
    {
      title: "Реализация (акт / накладная) в один вызов (Казахстан)",
      description:
        "Реализация товаров и услуг за один-два вызова. С basis (счёт на оплату — ref или номер) — «на основании», как в " +
        "1С: организация, покупатель, договор, ответственный, валюта, флаги НДС, банковский счёт, строки товаров и услуг " +
        "копируются из счёта, ДокументОснование = счёт; валюта — договора, курс (не тенге) — из регистра «Курсы валют» " +
        "на дату реализации; валюта счёта ≠ валюте договора — предупреждение в warnings (показать до подтверждения). " +
        "Без basis — buyer + lines, как quick_invoice (buyer — БИН/ИИН или " +
        "ref из read.counterparty.find_counterparty; contract — ref/номер/название, «Без договора»/«б/н» — договор без " +
        "номера; не указан — единственный подходящий или основной договор, с пометкой contractAutoSelected; основного " +
        "нет, несколько под contract (среди договоров любого вида) или он не найден, договоров «С покупателем» нет, а " +
        "есть другие — варианты в choices, договор сам не выбирается; новый «Договор б/н» — contract «б/н»). Это и есть путь для актов услуг в базе РК " +
        "(АктОбОказанииПроизводственныхУслуг там нет). Счета учёта, вид " +
        "учёта НУ и субконто — из последней реализации той же организации с такими строками. Счета расчётов по услугам " +
        "на основании счёта — из настроек расчётов на дату реализации или подтверждённой истории этого счёта. " +
        "Если счета расчётов не подтверждены, реализация не готова к созданию. Счета строк 1С через OData не " +
        "подставляет. confirm=false (по умолчанию) — план: что заполнено и откуда, итоги, notes, operationId; ничего " +
        "не пишет. План проверяет дубли: реализации на основании того же счёта и реализации того же покупателя за тот же " +
        "день на ту же сумму (помеченные на удаление не считаются) — possibleDuplicates (номер, дата, ref, сумма, posted, " +
        "reason). Покажите список до подтверждения. При его изменении нужен новый план и новое согласие. confirm=true с тем же operationId и " +
        "аргументами — создаёт реализацию БЕЗ проведения, перечитывает её и печатает PDF: акт Р-1 (услуги) и/или " +
        "накладную З-2 (товары) — ресурсом MCP в ответе записи, при записи на диск — пути в pdf.files[].path " +
        "(в общем режиме printToDisk=false — только ресурсом). Повтор после сбоя с тем же operationId не создаёт дубликатов. " +
        "Подтверждайте только с согласия пользователя.",
      inputSchema: quickSaleInput,
      outputSchema: z
        .object({
          database: z.string(),
          dryRun: z.boolean().optional(),
          ready: z.boolean().optional(),
          created: z.boolean().optional(),
          ...writeReportFields,
          batchDocuments: batchDocumentsField,
          operationId: z.string().optional(),
        })
        .passthrough(),
    },
    (args) =>
      guard(QUICK_SALE_TOOL, async () => {
        // sumIncludesVat в схеме optional: явность — из сырых аргументов, умолчание true — кодом
        // (SDK-валидация иначе подставила бы default раньше raw и на MCP, и на REST).
        const parsed = z.object(quickSaleInput).parse(args) as Omit<QuickSaleInput, "sumIncludesVat"> & {
          sumIncludesVat?: boolean | undefined;
        };
        const raw = args as unknown as { sumIncludesVat?: unknown } | null | undefined;
        if (typeof raw?.sumIncludesVat === "boolean") parsed.sumIncludesVatExplicit = raw.sumIncludesVat;
        const input: QuickSaleInput = {
          ...parsed,
          sumIncludesVat: parsed.sumIncludesVat ?? true,
        };
        const conn = ctx.db(input.database);
        if (conn.behavior.printOnCreate === false) input.print = "none";
        return quickSale(conn, input, args);
      }),
  );
}
