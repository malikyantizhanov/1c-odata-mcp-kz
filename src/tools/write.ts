import {
  missingSaleSettlement,
  SALE,
  SALE_SETTLEMENT_REQUIRED,
  salePostingFields,
} from "./sale-settlement-accounts.js";
import { postedTogether, postedTogetherNote } from "../odata/linked-tax-invoices.js";
import { activeDocument } from "../odata/active-documents.js";
import { assertBankDocumentAmounts } from "../odata/bank-document-amounts.js";
import { checkNewCatalogName } from "../odata/catalog-names.js";
import { sameRef } from "../odata/guid.js";
import { assertContractExists, assertReferenceValues } from "../odata/ref-values.js";
import { checkingPreview, stageExecution, wrapExecution } from "../odata/write-operation-context.js";
import {
  bankCopyAmounts,
  bankCopyHeader,
  bankPaymentRows,
  isBankPaymentCopy,
  patchBankPaymentRows,
} from "./bank-copy-amounts.js";
import { cashCopyAmounts, cashPaymentRows, cashPaymentSection } from "./cash-copy-amounts.js";
import { ensureHeaderCurrency } from "./header-currency.js";
import { draftStatus } from "./edvs-source.js";
import { EDVS } from "./edvs-plan.js";
import { importEntities } from "./import-state.js";
import { groupStatus, legacyGroup } from "./quick-steps.js";
import {
  hasMismatch,
  pendingSteps,
  canRetryUnsent,
  importDifference,
  importFactFields,
} from "../odata/write-journal.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { analyticsFields, applyLineAnalytics, type LineAnalytics } from "./line-analytics.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { ok, fail, guard, databaseField, organizationField, shortList } from "./_shared.js";
import { CATALOGS, DOCUMENTS, isBankVoucher, resolveEntity } from "../config/mapping.js";
import { resolveOrgOrDefault } from "../odata/orgs.js";
import { ensurePublished, requireEntity } from "../odata/publication.js";
import { KZ_FLOW_BY_SET, kzFlowPostingWarnings } from "./kz-flow.js";
import { resolveBankByBik } from "../odata/refdata.js";
import {
  CONTRACT_KIND_BY_DOC,
  contractActiveOn,
  contractCandidate,
  contractChoices,
  contractKindText,
  contractOption,
  contractsForText,
  counterpartyContracts,
  counterpartyMainContract,
  matchesContractKind,
  pickDefaultContract,
  resolveContractText,
  type ContractAutoSelected,
} from "../odata/contracts.js";
import { fuzzyCandidates } from "../odata/fuzzy.js";
import { fetchAll, fetchMatches } from "../odata/pagination.js";
import { and, buildQuery, cmp, contains, odataGuid, odataString, or } from "../odata/query.js";
import type { ODataEntity } from "../types/odata.js";
import {
  createResultSchema,
  patchResultSchema,
  markForDeletionResultSchema,
  postDocumentResultSchema,
  operationStatusSchema,
} from "../schemas/output.js";
import {
  currentWriteOperationId,
  fingerprintWriteInput,
  previewDate,
} from "../odata/write-operation-context.js";
import {
  byLineNumber,
  commandDifferences,
  type CreationCheck,
  normalizeEntity,
  patchValues,
  verifiedWrite,
  verifyObservation,
  WriteReview,
} from "../odata/write-verification.js";
import { entityTag, receiptFingerprint } from "./import-state.js";
import { InputError, ProblemError } from "../errors.js";
import { plural } from "../print/amount-words.js";
import { kzContactApply, kzContactPlan, kzContactPreview, type KzContactInput } from "./contact-info-kz.js";
import {
  KZ_DOCUMENTS,
  kzCounterpartyPayload,
  kzPostingWarnings,
  kzInvoiceRows,
  KZ_VAT_RATES,
  tengeRef,
  unitRef,
} from "./write-kz.js";
import { ODataError, UncertainWrite, htmlText } from "../odata/errors.js";
import { resolveCurrency } from "./currency-kz.js";
import { readRegisters, type RegisterReads } from "./registers.js";
import { PAYROLL_SUM_SETS, payrollPostRefusal, payrollReflectionHint } from "./payroll-sums.js";
import { buildPreviewView, documentCard, readDocumentCard } from "./preview-view.js";
import { findDocumentByNumber } from "./print.js";
import { notWritableMessage } from "../write-status.js";
import { applyStatementDate, docDate, kzNow } from "../odata/kz-time.js";
import { documentPostedProblem } from "./problem.js";
import { setDeletionMark } from "../core/engine.js";

const COUNTERPARTY_TYPE = "StandardODATA.Catalog_Контрагенты";
const ORGANIZATION_TYPE = "StandardODATA.Catalog_Организации";
/** Платёжки, которые 1С (KZ) проводит только с «Оплачено» — для подсказки post_document. */
const PAYMENT_ORDER_SETS = new Set([
  "Document_ПлатежноеПоручениеИсходящее",
  "Document_ПлатежноеПоручениеВходящее",
]);

/** Виды договоров (Enum_ВидыДоговоровКонтрагентов). */
const CONTRACT_KINDS = ["СПокупателем", "СПоставщиком", "Прочее", "СКомиссионером", "СКомитентом"] as const;

/**
 * Дата → формат 1С Edm.DateTime ('YYYY-MM-DDTHH:mm:ss', без зоны).
 * Берём ЛОКАЛЬНЫЕ компоненты (не toISOString/UTC): 1С хранит «настенную» дату без
 * зоны, а UTC-сдвиг в плюсовых поясах уводит полночь на предыдущий день.
 */
export function odataDate(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Резолвит организацию: по названию, либо авто, если в базе ровно одна. */
export async function resolveOrg(
  conn: Connection,
  organization: string | undefined,
): Promise<{ key: string; name: string }> {
  const o = await resolveOrgOrDefault(conn, organization);
  return { key: o.ref, name: o.name };
}

/**
 * Резолвит элемент справочника по точному коду или части наименования.
 * Публикацию проверяет (requireEntity). Бросает Error, если не найдено.
 */
export async function resolveCatalogItem(
  conn: Connection,
  candidates: readonly string[],
  label: string,
  query: string,
): Promise<{ ref: string; code?: string; name?: string }> {
  const set = await requireEntity(conn, candidates, label);
  const byCode = await fetchAll(
    conn.client,
    set,
    { filter: cmp("Code", "eq", odataString(query)), select: ["Ref_Key", "Code", "Description"] },
    3,
    3,
  );
  const rows = byCode.rows.length
    ? byCode.rows
    : (
        await fetchAll(
          conn.client,
          set,
          { filter: contains("Description", query), select: ["Ref_Key", "Code", "Description"] },
          5,
          5,
        )
      ).rows;
  const first = rows[0];
  if (!first) {
    const similar = await fuzzyCandidates(conn, set, query, {
      nameFields: ["Description"],
      select: ["Ref_Key", "Code", "Description"],
      limit: 10,
    }).catch(() => []);
    throw new InputError(
      `${label}: «${query}» не найдено (по коду или наименованию)` +
        (similar.length
          ? `; похожие (score 0..1): ${similar.map((h) => `«${String(h.row["Description"])}» (${String(h.row["Ref_Key"])}, score ${h.score})`).join("; ")}. Передайте код или Ref_Key нужного.`
          : `. Список — read.catalog.list_catalog (entitySet=${set}).`),
    );
  }
  return {
    ref: String(first["Ref_Key"]),
    code: first["Code"] ? String(first["Code"]) : undefined,
    name: first["Description"] ? String(first["Description"]) : undefined,
  };
}

const GUID_RE = /^\{?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}?$/;

/** Находит папку (группу, IsFolder=true) в иерархическом справочнике по части имени. */
async function resolveFolder(
  conn: Connection,
  entitySet: string,
  query: string,
): Promise<{ ref: string; name: string }> {
  const { rows } = await fetchAll(
    conn.client,
    entitySet,
    {
      filter: and(contains("Description", query), cmp("IsFolder", "eq", "true")),
      select: ["Ref_Key", "Description"],
    },
    10,
    10,
  );
  if (rows.length === 0) throw new InputError(`Папка «${query}» не найдена в ${entitySet}.`);
  if (rows.length > 1) {
    const names = rows.map((r) => String(r["Description"])).join(", ");
    throw new InputError(`Под «${query}» несколько папок: ${names}. Уточните название.`);
  }
  const r = rows[0] as ODataEntity;
  return { ref: String(r["Ref_Key"]), name: String(r["Description"] ?? "") };
}

/** Папка по ref (GUID) или по имени (резолв). undefined → без родителя. */
export async function folderRefOf(
  conn: Connection,
  entitySet: string,
  folder: string | undefined,
): Promise<string | undefined> {
  if (!folder) return undefined;
  return GUID_RE.test(folder.trim())
    ? folder.replace(/[{}]/g, "")
    : (await resolveFolder(conn, entitySet, folder)).ref;
}

const roundMoney = (n: number): number => Math.round(n * 100) / 100;
const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
/** Непустая ссылка строкой; пустой GUID и пустая строка → undefined. */
const refOrUndefined = (v: unknown): string | undefined => {
  const s = typeof v === "string" ? v.replace(/[{}']/g, "") : "";
  return s && s !== EMPTY_GUID ? s : undefined;
};

/** Табличная часть документа, в которой лежат позиции. */
export type Section = "Товары" | "Услуги";

/**
 * Определяет табличную часть документа. У реализации их две: «Товары» и «Услуги»,
 * и заполнена ровно одна — акт услуг (ВидОперации=Услуги) живёт в «Услугах».
 * Ориентируемся сперва на факт (где есть строки), затем на тип и вид операции —
 * у пустого документа строк ещё нет.
 */
export function pickSection(
  doc: { goods?: unknown[] | undefined; services?: unknown[] | undefined },
  hints: { operationKind?: unknown },
): Section {
  if (doc.services?.length) return "Услуги";
  if (doc.goods?.length) return "Товары";
  return hints.operationKind === "Услуги" ? "Услуги" : "Товары";
}

/** Строки табличной части документа (пустой массив, если ТЧ нет или она пуста). */
export function sectionRows(doc: Record<string, unknown>, section: Section): Array<Record<string, unknown>> {
  return (doc[section] as Array<Record<string, unknown>> | undefined) ?? [];
}

/** Вторая табличная часть — та, которую сейчас не правим. */
const otherSection = (s: Section): Section => (s === "Товары" ? "Услуги" : "Товары");

/**
 * Сумма «Сумма» по строкам. Документ может нести позиции в ОБЕИХ ТЧ (реализация
 * с товарами и услугами), поэтому итог документа = правимая ТЧ + вторая как есть:
 * считать только по одной значило бы занизить СуммаДокумента.
 */
export function rowsSum(rows: Array<Record<string, unknown>>): number {
  return roundMoney(rows.reduce((s, r) => s + Number(r["Сумма"] ?? 0), 0));
}

/** Читает исходную версию документа и строки для точечной правки аналитики. */
async function getDocInfo(
  conn: Connection,
  entitySet: string,
  guid: string,
): Promise<{
  posted: boolean;
  snapshot: ODataEntity;
  section: Section;
  counterparty?: string | undefined;
  rawRows: Array<Record<string, unknown>>;
}> {
  const doc = await conn.client.getEntity(`${entitySet}(guid'${guid}')${buildQuery({})}`);
  const section = pickSection(
    {
      goods: doc["Товары"] as unknown[] | undefined,
      services: doc["Услуги"] as unknown[] | undefined,
    },
    {
      operationKind: doc["ВидОперации"],
    },
  );
  return {
    posted: doc["Posted"] === true,
    snapshot: doc,
    section,
    counterparty: refOrUndefined(doc["Контрагент_Key"]),
    rawRows: sectionRows(doc, section),
  };
}

/**
 * Реквизиты шапки, которые в копию не переносим: они принадлежат исходному
 * документу. Number отсутствует намеренно — 1С автонумерует новый документ,
 * только если Number не передан вовсе.
 */
const NOT_COPIED_DOC_FIELDS = [
  "Ref_Key",
  "Number",
  "Posted",
  "DeletionMark",
  "DataVersion",
  "СсылочныйИдентификатор",
  "IsFolder",
  "Predefined",
  "PredefinedDataName",
] as const;

// An attachment note only reflects the old file collection. Other user text stays byte-for-byte intact.
const ATTACHMENT_NOTE = /(?:^|[ \t]+)\*[ \t]*документ[ \t]+прикрепл[её]н[ \t]*\.?[ \t]*$/gimu;
export function cleanCopyComment(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const cleaned = value.replace(ATTACHMENT_NOTE, "");
  return cleaned === value ? value : cleaned.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
}

function previousDocumentState(key: string, value: unknown): boolean {
  if (["ДатаПодписанияГЗ", "ДатаПодписания", "Проведен", "ПометкаУдаления"].includes(key)) return true;
  return (
    (key === "Статус" || key === "Состояние") &&
    typeof value === "string" &&
    /^(?:Подписан|Отправлен|Зарегистрирован|Согласован|Утвержд[её]н|Принят)(?:а|о|ы)?$/iu.test(value)
  );
}

/**
 * Поля строк ТЧ, которые не копируем: идентификаторы строк связывают строку с
 * исходным документом и его «потомками» — в копии они должны быть своими.
 */
const NOT_COPIED_ROW_FIELDS = [
  "Ref_Key",
  "Posted",
  "DeletionMark",
  "DataVersion",
  "ИдентификаторСтроки",
  "ИдентификаторРодительскойСтроки",
] as const;

/**
 * Готовит прочитанный документ к записи как нового: убирает служебные поля 1С,
 * технические ключи OData (odata.metadata, *@navigationLinkUrl) и идентификаторы
 * строк табличных частей. Остальное переносится как есть — в этом и смысл копии.
 */
export function stripForCopy(
  entity: Record<string, unknown>,
  explicit?: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entity)) {
    if (key.startsWith("odata.") || key.includes("@")) continue;
    if ((NOT_COPIED_DOC_FIELDS as readonly string[]).includes(key)) continue;
    if (!explicit?.has(key)) {
      if (previousDocumentState(key, value)) continue;
      if (key === "Комментарий" && typeof value === "string") {
        const text = cleanCopyComment(value);
        if (text !== "") out[key] = text;
        continue;
      }
    }
    if (Array.isArray(value)) {
      out[key] = value.map((row) => {
        if (!row || typeof row !== "object") return row;
        return Object.fromEntries(
          Object.entries(row).filter(
            ([field]) =>
              !field.startsWith("odata.") &&
              !field.includes("@") &&
              !(NOT_COPIED_ROW_FIELDS as readonly string[]).includes(field),
          ),
        );
      });
      continue;
    }
    out[key] = value;
  }
  return out;
}

function copyDocumentDate(date: string | undefined, alternatives: unknown[]): string {
  const clock = previewDate();
  const normalize = (value: unknown) => {
    if (typeof value !== "string" || !value.trim())
      throw new InputError("Укажите дату копии в формате ГГГГ-ММ-ДД.");
    const raw = value.trim();
    const parts =
      /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(raw);
    return {
      day: parts?.[1] ?? raw,
      dateTime: docDate(raw, clock),
      explicitTime: parts?.slice(2).some((part) => part !== undefined && part !== "00") ?? false,
    };
  };
  const primary = date === undefined ? undefined : normalize(date);
  if (primary?.explicitTime) return primary.dateTime;

  // Верхний date выбирает день. Полная дата в правках может уточнить время того же дня.
  const candidates = (
    primary
      ? alternatives.filter((value) => typeof value === "string" && value.trim().slice(0, 10) === primary.day)
      : alternatives.filter((value) => value !== undefined)
  ).map(normalize);
  const days = new Set(candidates.map((candidate) => candidate.day));
  const precise = new Set(
    candidates.filter((candidate) => candidate.explicitTime).map((candidate) => candidate.dateTime),
  );
  if (days.size > 1 || precise.size > 1)
    throw new InputError("Указаны разные даты копии. Передайте одну дату в поле date.");
  return (
    precise.values().next().value ?? primary?.dateTime ?? candidates[0]?.dateTime ?? docDate(undefined, clock)
  );
}

/** Переопределение полей одной строки табличной части по её номеру. */
export interface LineOverride {
  lineNumber: number;
  fields: Record<string, unknown>;
}

/**
 * Применяет переопределения к строкам ТЧ по номеру строки. Номер, которого нет
 * в документе, — ошибка ввода: молча проигнорировать правку суммы нельзя.
 */
export function applyLineOverrides(
  rows: Array<Record<string, unknown>>,
  overrides: LineOverride[],
): Array<Record<string, unknown>> {
  const byNumber = new Map(overrides.map((o) => [o.lineNumber, o.fields]));
  const missing = overrides.filter((o) => o.lineNumber < 1 || o.lineNumber > rows.length);
  if (missing.length) {
    throw new InputError(
      `В документе ${rows.length} строк(и), а правка задана для строки ${missing
        .map((m) => m.lineNumber)
        .join(", ")}.`,
    );
  }
  return rows.map((row, i) => ({ ...row, ...(byNumber.get(i + 1) ?? {}) }));
}

/**
 * Сумма документа по строкам ТЧ. undefined, если хотя бы у одной строки нет
 * числовой «Суммы» — тогда пересчитывать нельзя и сумму оставляем исходную.
 */
export function totalFromRows(rows: Array<Record<string, unknown>>): number | undefined {
  let sum = 0;
  for (const row of rows) {
    const v = row["Сумма"];
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    if (!Number.isFinite(n)) return undefined;
    sum += n;
  }
  return Math.round(sum * 100) / 100;
}

/**
 * Банковский счёт организации. Приоритет: явный Ref_Key → поиск по названию/номеру →
 * ОСНОВНОЙ счёт организации → первый по алфавиту. Раньше без названия брался
 * произвольный счёт (rows[0] без сортировки) — на счёте и в акте печатались
 * реквизиты не того банка.
 */
export async function resolveOrgBankAccount(
  conn: Connection,
  orgKey: string,
  query: string | undefined,
): Promise<string | undefined> {
  const q = query?.trim();
  if (q && GUID_RE.test(q)) return q.replace(/[{}]/g, "");
  if (!q) {
    const main = await mainOrgBankAccount(conn, orgKey);
    if (main) return main;
    const [first] = await orgBankAccounts(conn, orgKey);
    // Подбор не удался — не критично: 1С подставит счёт организации по умолчанию.
    return first?.ref;
  }
  const accounts = await orgBankAccounts(conn, orgKey);
  const needle = q.toLowerCase();
  const hits = accounts.filter((a) => a.name.toLowerCase().includes(needle) || a.number.includes(q));
  if (hits.length === 1) return hits[0]?.ref;
  if (hits.length === 0) {
    const known = accounts.map((a) => a.name).join("; ");
    throw new InputError(
      `Банковский счёт организации «${q}» не найден.` +
        (known ? ` Есть: ${known}.` : " У организации нет счетов."),
    );
  }
  // Несколько совпадений: основной среди них — берём его, иначе просим уточнить.
  const main = await mainOrgBankAccount(conn, orgKey);
  const preferred = hits.find((a) => sameRef(a.ref, main));
  if (preferred) return preferred.ref;
  throw new InputError(
    `Под «${q}» подходит несколько счетов организации: ${hits.map((a) => a.name).join("; ")}. Уточните номер счёта.`,
  );
}

/**
 * Банковские счета организации списком.
 *
 * Владелец счёта — полиморфная ссылка Owner (+ Owner_Type). Сравнивать саму Owner
 * в $filter 1С не даёт: «Нельзя сравнивать поля неограниченной длины и поля
 * несовместимых типов» (HTTP 500). Зато Owner_Type — обычная строка, ею и сужаем
 * выборку до счетов организаций, а конкретного владельца сверяем на клиенте.
 * Отбор по названию тоже клиентский: substringof по Description 1С отклоняет
 * по той же причине.
 */
async function orgBankAccounts(
  conn: Connection,
  orgKey: string,
): Promise<Array<{ ref: string; name: string; number: string }>> {
  const available = await conn.available();
  const set = resolveEntity(CATALOGS.bankAccounts, available);
  if (!set) return [];
  const orgSet = resolveEntity(CATALOGS.organizations, available);
  const filter = and(
    orgSet ? cmp("Owner_Type", "eq", odataString(`StandardODATA.${orgSet}`)) : undefined,
    cmp("DeletionMark", "eq", "false"),
  );
  try {
    const { rows } = await fetchAll(
      conn.client,
      set,
      { filter, select: ["Ref_Key", "Description", "НомерСчета", "Owner"] },
      conn.behavior.pageSize,
      200,
    );
    return rows
      .filter((r) => String(r["Owner"] ?? "") === orgKey)
      .map((r) => ({
        ref: String(r["Ref_Key"] ?? ""),
        name: String(r["Description"] ?? ""),
        number: String(r["НомерСчета"] ?? ""),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, "ru"));
  } catch {
    return [];
  }
}

/** Основной банковский счёт организации (реквизит ОсновнойБанковскийСчет). */
async function mainOrgBankAccount(conn: Connection, orgKey: string): Promise<string | undefined> {
  const orgSet = resolveEntity(CATALOGS.organizations, await conn.available());
  if (!orgSet) return undefined;
  try {
    const org = await conn.client.getEntity(
      `${orgSet}(guid'${orgKey.replace(/[{}']/g, "")}')${buildQuery({ select: ["ОсновнойБанковскийСчет_Key"] })}`,
    );
    return refOrUndefined(org["ОсновнойБанковскийСчет_Key"]);
  } catch {
    return undefined;
  }
}

export const confirmField = z
  .boolean()
  .default(false)
  .describe(
    "false (по умолчанию) — только предпросмотр (dry-run), запись НЕ выполняется. " +
      "true — применить изменения. Сначала всегда показывайте dry-run и получайте согласие пользователя; " +
      "при подтверждении передавайте operationId из результата предпросмотра и те же аргументы. После таймаута " +
      "повторяйте подтверждение с тем же id, не создавая новый предпросмотр.",
  );

const contentField = z
  .string()
  .optional()
  .describe(
    "Содержание строки (реквизит «Содержание») — именно этот текст печатается в счёте и акте. " +
      "Для услуг заполняйте обязательно, напр. «Услуги согласно приложению № 4 от 01.10.2025 г. " +
      "к договору № 87 от 01.12.2023 г. за июль 2026 г.». 1С сама это поле НЕ заполняет.",
  );

const orgBankAccountField = z
  .string()
  .optional()
  .describe(
    "Банковский счёт организации — печатается в документе как реквизиты для оплаты. " +
      "Название/номер счёта (напр. «Kaspi» или «KZ…») либо Ref_Key. " +
      "Без указания берётся ОСНОВНОЙ счёт организации.",
  );

/** Базовые поля позиции документа (без счетов учёта). */
const baseLineShape = {
  nomenclatureRef: z.string().describe("Ref_Key номенклатуры"),
  quantity: z.number().positive().describe("Количество"),
  price: z.number().nonnegative().describe("Цена за единицу"),
  vatRate: z.enum(KZ_VAT_RATES).default("без НДС").describe("Ставка НДС"),
  content: contentField,
};

/** Правка аналитики затрат уже существующей строки по номеру (остальные поля строки не меняются). */
const lineAnalyticsEdit = z.object({
  lineNumber: z.number().int().positive().describe("Номер строки (с 1)"),
  ...analyticsFields,
});

function lineIndex(rows: Record<string, unknown>[], lineNumber: number) {
  const numbers = rows.map((r) => Number(r.LineNumber));
  if (new Set(numbers).size !== numbers.length || numbers.some((n) => !Number.isSafeInteger(n) || n < 1))
    throw new InputError("Нельзя однозначно определить строки по LineNumber. Сверьте табличную часть в 1С.");
  const index = numbers.indexOf(lineNumber);
  if (index < 0) throw new InputError("Нет данных для строки " + lineNumber + ". Сверьте LineNumber.");
  return index;
}

/** Строка ТЧ для PATCH как есть: без служебных ключей OData и ссылки на сам документ. */
function rawRowForPatch(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k === "Ref_Key" || k === "DataVersion" || k.includes("@") || k.startsWith("odata.")) continue;
    out[k] = v;
  }
  out["LineNumber"] = Number(r.LineNumber);
  return out;
}

/** Строка счёта на оплату покупателю. */
const invoiceLine = z.object(baseLineShape);

/** Убирает undefined-поля, чтобы не слать их в 1С. */
export function clean(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== ""));
}

const resolveSet = (conn: Connection, candidates: readonly string[], human: string): Promise<string> =>
  requireEntity(conn, candidates, human);

const OPERATION_MARKER_RE = /\s*\[op:[0-9a-f-]{36}\]/gi;
const operationMarker = (operationId: string) => `[op:${operationId}]`;

/**
 * Дописывает в «Комментарий» метку операции — по ней write.operation.status находит
 * созданный объект после таймаута. Только для сущностей, у которых есть «Комментарий».
 * Метки чужих операций (напр. из копируемого документа) вырезаются.
 */
async function withOperationMarker(
  conn: Connection,
  entitySet: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const operationId = currentWriteOperationId();
  if (!operationId || !conn.behavior.writeOperationMarker) return payload;
  if (!(await entityHasComment(conn, entitySet))) return payload;
  const prev = typeof payload["Комментарий"] === "string" ? payload["Комментарий"] : "";
  const base = prev.replace(OPERATION_MARKER_RE, "").trim();
  return { ...payload, Комментарий: `${base}${base ? " " : ""}${operationMarker(operationId)}` };
}

async function entityHasComment(conn: Connection, entitySet: string): Promise<boolean> {
  const meta = (await conn.getMetadata()).entities.get(entitySet);
  return !!meta?.properties.some((p) => p.name === "Комментарий");
}

const EMPTY_REF = "00000000-0000-0000-0000-000000000000";

/** Варианты договоров для сообщения: первые 10 и «и ещё N». */
const contractOptions = (rows: ODataEntity[]): string => shortList(rows.map(contractOption), 10);

/**
 * Договор в документе — как форма 1С при выборе контрагента, плюс то, на чём застревают агенты. Где выбор
 * неочевиден, договор не подставляется — 422 с вариантами в details.candidates (id, название, номер, дата, вид),
 * выбирает бухгалтер (решение владельца «по договорам предлагай выбор»):
 *  • не указан: подходящий договор (вид, организация, действует на дату) один — подставляем; несколько — основной
 *    договор контрагента (ОсновнойДоговорКонтрагента_Key), если он среди них, с contractAutoSelected «можно
 *    сменить»; основного среди них нет — ambiguous_reference; подходящих нет, но есть договоры другого вида —
 *    ambiguous_reference: они (основной помечен) или новый «Договор б/н» (details.create для create_contract);
 *    договоров нет вовсе — notes: без договора 1С документ не проведёт;
 *  • указан текстом («Без договора», «б/н», «№ 12», название) — resolveContractText по всем договорам контрагента:
 *    совпадение одно — подставляем (чужой вид — с пометкой); несколько — подставляем, только если в сильнейшем ярусе
 *    один договор подходящего вида, иначе ambiguous_reference;
 *  • указан, но не найден (текст или Ref_Key не из этой базы) — ref_not_found с договорами контрагента.
 * Документ без договора — только явной пустой ссылкой (00000000-…).
 */
export async function withDefaultContract(
  conn: Connection,
  entitySet: string,
  payload: Record<string, unknown>,
): Promise<{
  payload: Record<string, unknown>;
  notes: string[];
  contractAutoSelected?: ContractAutoSelected | undefined;
  missingContractKind?: string;
}> {
  const kind = CONTRACT_KIND_BY_DOC.get(entitySet);
  const counterparty = payload["Контрагент_Key"];
  if (!kind || typeof counterparty !== "string" || !counterparty || counterparty === EMPTY_REF) {
    return { payload, notes: [] };
  }
  const available = await conn.available();
  const set = CATALOGS.contracts.find((c) => available.has(c));
  if (!set) return { payload, notes: [] };
  const org = typeof payload["Организация_Key"] === "string" ? payload["Организация_Key"] : undefined;
  const kindText = kind === "СПокупателем" ? "с покупателем" : "с поставщиком";
  const given =
    typeof payload["ДоговорКонтрагента_Key"] === "string" ? payload["ДоговорКонтрагента_Key"].trim() : "";
  // Пустая ссылка передана явно — договор сознательно пуст: не подставляем, но варианты показываем.
  const explicitEmpty = !!given && given.replace(/[{}]/g, "") === EMPTY_REF;
  if (given && !explicitEmpty && GUID_RE.test(given)) {
    // Ref_Key договора: существует — оставляем как есть (одно чтение); нет такого — подбираем ниже.
    const exists = await conn.client
      .getEntity(`${set}(guid'${given.replace(/[{}]/g, "")}')${buildQuery({ select: ["Ref_Key"] })}`)
      .then(() => true)
      .catch((e: unknown) => {
        if (e instanceof ODataError && e.kind === "not_found") return false;
        throw e;
      });
    if (exists) return { payload, notes: [] };
  }
  const date = typeof payload["Date"] === "string" ? payload["Date"].slice(0, 10) : undefined;
  const requested = given && !GUID_RE.test(given) ? given : undefined;
  const items = requested
    ? await contractsForText(conn, counterparty, org, set, requested, kind)
    : await counterpartyContracts(conn, counterparty, org, set);
  const ofKind = items.filter((r) => matchesContractKind(r, kind));
  const active = ofKind.filter((r) => contractActiveOn(r, date));
  // Действующих на дату нет — берём из всех договоров нужного вида (1С проведёт, срок проверит бухгалтер).
  const suitable = active.length ? active : ofKind;
  // Выбор не очевиден — договор не подставляем: варианты бухгалтеру (подходящие документу — первыми).
  const choose = (
    code: "ambiguous_reference" | "ref_not_found",
    what: string,
    rows: ODataEntity[],
    main?: string | undefined,
  ): never => {
    throw new ProblemError({
      code,
      what: `${what} Варианты: ${contractOptions(rows)}.`,
      hint: "Спросите пользователя, какой договор, и передайте его id из candidates в ДоговорКонтрагента_Key (contractRef).",
      param: "ДоговорКонтрагента_Key",
      allowedValues: rows.slice(0, 10).map((r) => String(r["Description"] ?? "")),
      details: { candidates: rows.slice(0, 10).map((r) => contractCandidate(r, main)) },
      status: 422,
    });
  };
  if (explicitEmpty)
    return {
      payload,
      missingContractKind: kind,
      notes: [
        `Договор пуст — укажите нужный в contractRef (ДоговорКонтрагента_Key), иначе 1С документ не проведёт.` +
          (suitable.length ? ` Варианты: ${contractOptions(suitable)}.` : ""),
      ],
    };
  if (given) {
    if (!GUID_RE.test(given)) {
      // Текст сравнивается со всеми договорами контрагента: вид и срок сами ничего не выбирают (resolveContractText).
      const hit = resolveContractText(items, given, kind);
      if (hit.status === "one") {
        const r = hit.row;
        const ctrKind = String(r["ВидДоговора"] ?? "");
        return {
          payload: { ...payload, ДоговорКонтрагента_Key: String(r["Ref_Key"]) },
          notes: [
            `Договор «${given}» сопоставлен с «${String(r["Description"] ?? "")}» (ref ${String(r["Ref_Key"])}).` +
              (hit.wrongKind
                ? ` Вид договора «${contractKindText(ctrKind)}», документу нужен «${contractKindText(kind)}» — проверьте.`
                : "") +
              (contractActiveOn(r, date) || !date ? "" : ` Договор не действует на ${date} — проверьте.`),
          ],
        };
      }
      if (hit.status === "many")
        choose(
          "ambiguous_reference",
          `Под договор «${given}» подходит несколько договоров контрагента — договор не подставлен, выберите один.`,
          hit.rows,
          await counterpartyMainContract(conn, counterparty),
        );
    }
    // Ref_Key, которого нет в базе (часто — из другой базы), и текст, не найденный у контрагента, — разные случаи.
    const lostRef = GUID_RE.test(given);
    const notFound = lostRef
      ? `Договор с id ${given} в этой базе не найден (id мог прийти из другой базы)`
      : `Договор «${given}» у контрагента не найден`;
    const main = items.length ? await counterpartyMainContract(conn, counterparty) : undefined;
    if (suitable.length)
      choose(
        "ref_not_found",
        `${notFound} — другой договор сам не подставляю, выберите из договоров контрагента.`,
        contractChoices(suitable, items, main),
        main,
      );
    const others = contractChoices([], items, main);
    throw new ProblemError({
      code: "ref_not_found",
      what:
        `${notFound}, договоров ${kindText} с этой организацией нет.` +
        (items.length
          ? ` Другие договоры контрагента: ${contractOptions(others)}.`
          : " Договоров у контрагента нет — создайте его (write.catalog.create_contract, вид уточните у пользователя)."),
      hint: items.length
        ? "Передайте id нужного договора из candidates (уточните у пользователя) или создайте договор нужного вида (write.catalog.create_contract)."
        : "Создайте договор (write.catalog.create_contract, вид уточните у пользователя) и передайте его id.",
      useTool: "write.catalog.create_contract",
      param: "ДоговорКонтрагента_Key",
      allowedValues: others.slice(0, 10).map((r) => String(r["Description"] ?? "")),
      details: { candidates: others.slice(0, 10).map((r) => contractCandidate(r, main)) },
      status: 422,
    });
  }
  if (suitable.length === 1) {
    const ctr = suitable[0]!;
    return {
      payload: { ...payload, ДоговорКонтрагента_Key: String(ctr["Ref_Key"]) },
      notes: [
        `Договор не указан — подставлен единственный договор ${kindText} (договор подставлен автоматически): ` +
          `«${String(ctr["Description"] ?? "")}» (ref ${String(ctr["Ref_Key"])}).` +
          (active.length || !date ? "" : ` Договор не действует на ${date} — проверьте.`),
      ],
    };
  }
  // Основной договор контрагента: решает среди нескольких подходящих и помечается в вариантах выбора.
  const main = items.length ? await counterpartyMainContract(conn, counterparty) : undefined;
  if (suitable.length) {
    // Несколько подходящих: без вопроса — только основной договор контрагента, если он среди них.
    const p = pickDefaultContract(suitable, kind, main);
    const count = `${suitable.length} ${plural(suitable.length, ["договор", "договора", "договоров"])} ${kindText}`;
    if (!p)
      return choose(
        "ambiguous_reference",
        `Договор не указан, у контрагента ${count}, основной договор среди них не задан — договор не подставлен, ` +
          "выберите один.",
        suitable,
        main,
      );
    return {
      payload: { ...payload, ДоговорКонтрагента_Key: p.auto.ref },
      notes: [
        `Договор не указан, у контрагента ${count}. ` +
          p.note +
          (active.includes(p.row) || !date ? "" : ` Договор не действует на ${date} — проверьте.`),
      ],
      contractAutoSelected: p.auto,
    };
  }
  if (items.length) {
    // Подходящих нет, есть договоры другого вида — ни подставлять их, ни писать документ без договора молча нельзя:
    // выбор из существующих (основной помечен) или новый «Договор б/н» нужного вида.
    const rows = contractChoices([], items, main);
    const create = {
      counterpartyRef: counterparty,
      ...(org ? { organization: org } : {}),
      kind,
      number: "б/н",
      name: "Договор б/н",
    };
    throw new ProblemError({
      code: "ambiguous_reference",
      what:
        `Договор не указан: договоров ${kindText} у контрагента нет, есть другие — не подставляю. ` +
        `Варианты: ${contractOptions(rows)}; или новый «Договор б/н» (${contractKindText(kind)}).`,
      hint:
        "Спросите пользователя: один из его договоров — передайте id из candidates в ДоговорКонтрагента_Key " +
        "(contractRef); новый «Договор б/н» — создайте его write.catalog.create_contract с аргументами из " +
        "details.create и передайте id. Документ без договора (1С его не проведёт) — только явной пустой ссылкой " +
        `${EMPTY_REF}.`,
      useTool: "write.catalog.create_contract",
      param: "ДоговорКонтрагента_Key",
      allowedValues: rows.slice(0, 10).map((r) => String(r["Description"] ?? "")),
      details: { candidates: rows.slice(0, 10).map((r) => contractCandidate(r, main)), create },
      status: 422,
    });
  }
  return {
    payload,
    missingContractKind: kind,
    notes: [
      `У контрагента нет договора ${kindText} — документ создастся, но 1С его не проведёт. ` +
        "Создайте договор (write.catalog.create_contract; вид уточните у пользователя) и передайте contractRef.",
    ],
  };
}

/** Документы, где договор необязателен (сверка по всем договорам контрагента). */
const CONTRACT_OPTIONAL = new Set(["Document_АктСверкиВзаиморасчетов"]);

/**
 * Подсказываем доступные договоры, если реквизит документа не заполнен.
 */
async function missingContract(
  conn: Connection,
  entitySet: string,
  guid: string,
): Promise<string | undefined> {
  if (CONTRACT_OPTIONAL.has(entitySet)) return undefined;
  const em = (await conn.getMetadata()).entities.get(entitySet);
  const props = new Set(em?.properties.map((p) => p.name) ?? []);
  if (!props.has("ДоговорКонтрагента_Key") || !props.has("Контрагент_Key")) return undefined;
  const doc = await conn.client.getEntity(
    `${entitySet}(guid'${guid}')${buildQuery({
      select: [
        "Контрагент_Key",
        "ДоговорКонтрагента_Key",
        ...(props.has("Организация_Key") ? ["Организация_Key"] : []),
      ],
    })}`,
  );
  const empty = (v: unknown) => !v || v === EMPTY_REF;
  if (empty(doc["Контрагент_Key"]) || !empty(doc["ДоговорКонтрагента_Key"])) return undefined;
  const kind = CONTRACT_KIND_BY_DOC.get(entitySet);
  let options = "";
  try {
    const org = empty(doc["Организация_Key"]) ? undefined : String(doc["Организация_Key"]);
    const items = await counterpartyContracts(conn, String(doc["Контрагент_Key"]), org);
    const suitable = kind ? items.filter((r) => !r["ВидДоговора"] || r["ВидДоговора"] === kind) : items;
    options = suitable.length
      ? ` Договоры контрагента${kind ? ` вида «${kind}»` : ""} с этой организацией: ${contractOptions(suitable)}.`
      : items.length
        ? ` Договоров вида «${kind}» нет; другие договоры контрагента: ${contractOptions(items)}.`
        : " У контрагента нет договоров с этой организацией.";
  } catch {
    // варианты необязательны — достаточно причины
  }
  return (
    "В документе не заполнен договор с контрагентом — 1С его не проведёт." +
    options +
    ' Укажите договор (write.document.update_document или write.entity.update_entity с {"ДоговорКонтрагента_Key": "<Ref_Key договора>"}) и проведите снова; ' +
    "если договора нет — создайте его (write.catalog.create_contract, вид уточните у пользователя)."
  );
}

/**
 * 1С отвергла значение перечисления («Перечисление 'X' не содержит элемент 'Y'») — дописываем к
 * ошибке допустимые значения из $metadata, чтобы вызывающий мог выбрать верное, а не угадывать.
 */
export async function withEnumValues(conn: Connection, e: unknown): Promise<unknown> {
  if (!(e instanceof ODataError)) return e;
  const m = /Перечисление '([^']+)' не содержит элемент/.exec(e.message);
  if (!m) return e;
  try {
    const xml = await conn.client.getText("$metadata");
    const name = m[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const body = new RegExp(`<EnumType Name="${name}"[^>]*>([\\s\\S]*?)</EnumType>`).exec(xml)?.[1];
    const values = body ? [...body.matchAll(/Member Name="([^"]+)"/g)].map((x) => x[1]) : [];
    if (!values.length) return e;
    return new ODataError({
      kind: e.kind,
      message: `${e.message} Допустимые значения ${m[1]}: ${values.join(", ")}.`,
      cause: e,
    });
  } catch {
    return e;
  }
}

/**
 * Общий путь создания: при confirm=false возвращает предпросмотр (не пишет в 1С),
 * при confirm=true выполняет POST. Гард записи (writable базы; READ_ONLY=true — явный режим только чтения) — в клиенте.
 */
/**
 * Казахстанская база: изменение контрагента + юр. адрес/телефон/email в регистр КонтактнаяИнформация
 * (табличной части КонтактнаяИнформация у Catalog_Контрагенты там нет). Предпросмотр — «было → станет».
 */
async function kzUpdateWithContacts(
  conn: Connection,
  set: string,
  ref: string,
  fields: Record<string, unknown>,
  contacts: KzContactInput,
  confirm: boolean,
) {
  const guid = ref.replace(/[{}']/g, "");
  const plan = await kzContactPlan(conn, guid, contacts);
  const changes = plan.items.filter((i) => i.before !== i.after);
  if (!Object.keys(fields).length && !plan.items.length)
    return fail(plan.notes.join(" ") || "Не задано ни одного поля для изменения.");
  if (!confirm) {
    const card = Object.keys(fields).length
      ? ((await patchOrPreview(conn, set, ref, fields, false)).structuredContent as Record<string, unknown>)
      : { dryRun: true, database: conn.cfg.name, willPatch: `${set}(${guid})` };
    return ok({
      ...card,
      contactInfo: kzContactPreview(plan.items),
      ...(plan.notes.length ? { notes: plan.notes } : {}),
      note:
        !changes.length && !Object.keys(fields).length
          ? "Эти значения уже записаны в 1С — изменять нечего."
          : conn.cfg.writable
            ? "Предпросмотр изменения. Чтобы применить, повторите с confirm=true."
            : `Предпросмотр. ВНИМАНИЕ: ${notWritableMessage(conn.cfg)}`,
    });
  }
  let description: unknown;
  if (Object.keys(fields).length) {
    const updated = await conn.client.patch<ODataEntity>(`${set}(guid'${guid}')?$format=json`, fields);
    description = updated["Description"];
  }
  const applied = await kzContactApply(conn, guid, plan.items);
  const notes = [...plan.notes, ...applied.notes];
  return ok({
    updated: Object.keys(fields).length > 0 || applied.written.some((w) => w.action !== "unchanged"),
    database: conn.cfg.name,
    entitySet: set,
    ref: guid,
    ...(description ? { description } : {}),
    contactInfo: applied.written,
    ...(notes.length ? { notes } : {}),
  });
}

const compactIdentifier = (value: string) => value.replace(/\s+/gu, "").toUpperCase();

/** Поиск по самому идентификатору во всём справочнике, включая номера с разделителями.
 * При повторе карточка с назначенным ключом проходит полную сверку в клиенте. */
async function otherCardsByIdentifier(
  conn: Connection,
  set: string,
  field: string,
  number: string,
  details: string[] = [],
) {
  const rows = await fetchMatches(
    conn.client,
    set,
    {
      filter: and(
        or(contains(field, number), contains(field, " "), contains(field, "\u00a0")),
        cmp("DeletionMark", "eq", "false"),
      ),
      select: ["Ref_Key", field, ...details],
      required: ["Ref_Key", field],
    },
    conn.behavior.pageSize,
    (row) => compactIdentifier(String(row[field])) === number,
  );
  const assigned = rows.length ? await conn.client.currentCreationRef(set) : undefined;
  return assigned ? rows.filter((row) => !sameRef(row.Ref_Key, assigned)) : rows;
}

/** Казахстанская база: создание контрагента, затем юр. адрес/телефон/email в регистр КонтактнаяИнформация. */
async function kzCreateWithContacts(
  conn: Connection,
  set: string,
  payload: Record<string, unknown>,
  contacts: KzContactInput,
  confirm: boolean,
  notes: string[],
) {
  const plan = await kzContactPlan(conn, undefined, contacts);
  const allNotes = [...notes, ...plan.notes];
  const res = await createOrPreview(conn, set, payload, confirm, allNotes, {
    steps: plan.items.map((item) => item.field),
  });
  if (res.isError || !plan.items.length) return res;
  const saveContacts = async (result: CallToolResult) => {
    if (result.isError) return result;
    const sc = { ...result.structuredContent };
    const ref = typeof sc["ref"] === "string" ? sc["ref"] : undefined;
    if (!ref)
      return ok({
        ...sc,
        notes: [...allNotes, "Контактная информация не записана: 1С не вернула ссылку на контрагента."],
      });
    const written = [];
    for (const item of plan.items) {
      const result = await conn.client.writeStep(item.field, ref, async () => {
        const applied = await kzContactApply(conn, ref, [item]);
        if (applied.notes.length) throw new InputError(applied.notes.join(" "));
        return applied.written;
      });
      written.push(...result);
    }
    return ok({ ...sc, contactInfo: written });
  };
  if (confirm) return saveContacts(res);
  wrapExecution(async (execute) => saveContacts(await execute()));
  return ok({ ...res.structuredContent, contactInfo: kzContactPreview(plan.items) });
}

function creationDetails(created: ODataEntity) {
  const replayed = created._operation_replayed === true;
  const existing = created._create_reconciled === true;
  return {
    ...(existing ? { existing: true, reconciled: true } : {}),
    ...(replayed
      ? { replayed: true, note: "Операция с этим operationId уже выполнена. Повторного POST не было." }
      : existing && !created._import_problem
        ? { note: "Объект с назначенной ссылкой уже создан. Запись сверена по Ref_Key." }
        : {}),
  };
}

export async function createOrPreview(
  conn: Connection,
  entitySet: string,
  payload: Record<string, unknown>,
  confirm: boolean,
  notes?: string[],
  options: {
    steps?: string[];
    copySource?: string;
    verifiedContract?: boolean;
    draftOnly?: boolean;
    documentReceipt?: boolean;
    findExisting?: () => Promise<ODataEntity | undefined>;
  } = {},
) {
  const contract = options.verifiedContract
    ? { payload, notes: [], contractAutoSelected: undefined }
    : await withDefaultContract(conn, entitySet, payload);
  // Текст в реквизите-ссылке (Контрагент_Key: "ИП …") в 1С не уходит — 422 с подсказкой до журнала и POST.
  await assertReferenceValues(conn, entitySet, contract.payload);
  payload = await withOperationMarker(conn, entitySet, contract.payload);
  if (!confirm && conn.client.previewCommand) payload = await conn.client.previewCommand(entitySet, payload);
  await assertBankDocumentAmounts(entitySet, payload, (path) => conn.client.getEntity(path));
  const contractNotes =
    options.draftOnly && contract.missingContractKind
      ? ["Договор в счёте останется пустым. Счёт сохраняется без проведения."]
      : contract.notes;
  const allNotes = [...(notes ?? []), ...contractNotes];
  const extra = {
    ...(allNotes.length ? { notes: allNotes } : {}),
    ...(contract.missingContractKind && !options.draftOnly
      ? { postingBlocked: "missing_contract", contractKind: contract.missingContractKind }
      : {}),
    ...(contract.contractAutoSelected ? { contractAutoSelected: contract.contractAutoSelected } : {}),
  };
  const execute = async () => {
    let created: ODataEntity;
    let verified: CreationCheck | undefined;
    try {
      created = await conn.client.create<ODataEntity>(
        entitySet,
        payload,
        options.findExisting,
        undefined,
        options.documentReceipt
          ? (check) => {
              verified = check;
            }
          : undefined,
      );
    } catch (e) {
      throw await withEnumValues(conn, e);
    }
    // Карточка документа после записи: одно чтение — дата, сумма и признак проведения.
    const card = verified
      ? documentCard(created)
      : created._import_fact
        ? importFactFields(created)
        : entitySet.startsWith("Document_") && typeof created["Ref_Key"] === "string"
          ? await readDocumentCard(conn, entitySet, created["Ref_Key"] as string)
          : {};
    return ok({
      created: !created._import_existing,
      ...(created._import_existing
        ? {
            existing: true,
            payload: Object.fromEntries(Object.entries(created).filter(([key]) => !key.startsWith("_"))),
          }
        : {}),
      ...(created._import_problem ? { problem: created._import_problem } : {}),
      ...creationDetails(created),
      ...(verified ? { verified } : {}),
      database: conn.cfg.name,
      entitySet,
      ref: created["Ref_Key"],
      code: created["Code"],
      number: created["Number"],
      description: created["Description"],
      ...card,
      ...extra,
    });
  };
  if (!confirm) {
    stageExecution(execute);
    await conn.client.prepareCreate(
      entitySet,
      payload,
      options.copySource
        ? { copySource: options.copySource }
        : options.steps?.length
          ? { steps: options.steps }
          : undefined,
    );
    const view = await buildPreviewView(conn, entitySet, payload).catch(() => undefined);
    return ok({
      dryRun: true,
      database: conn.cfg.name,
      writableBase: conn.cfg.writable,
      willCreate: entitySet,
      payload,
      ...(view ? { view } : {}),
      ...extra,
      note: conn.cfg.writable
        ? "Предпросмотр. Чтобы создать запись, повторите вызов с confirm=true."
        : `Предпросмотр. ВНИМАНИЕ: ${notWritableMessage(conn.cfg)}`,
    });
  }
  return execute();
}

/** Общий путь изменения (PATCH): dry-run при confirm=false, иначе применяет. */
export async function patchOrPreview(
  conn: Connection,
  entitySet: string,
  ref: string,
  fields: Record<string, unknown>,
  confirm: boolean,
  notes?: string[],
  snapshot?: ODataEntity,
) {
  const guid = ref.replace(/[{}']/g, "");
  await assertReferenceValues(conn, entitySet, fields, snapshot);
  const read = () => conn.client.getEntity(`${entitySet}(guid'${guid}')?$format=json`).catch(() => undefined);
  // Id договора не из этой базы — 422 с договорами контрагента (контрагент — из документа), другой не подставляем.
  const current = snapshot ?? ("ДоговорКонтрагента_Key" in fields ? await read() : undefined);
  await assertContractExists(conn, entitySet, fields, current);
  const extra = notes?.length ? { notes } : {};
  if (!confirm) {
    // «Было» для changes: одно чтение документа; не читается — предпросмотр без changes.
    const before = current ?? (await read());
    const view = await buildPreviewView(conn, entitySet, fields, { before }).catch(() => undefined);
    return ok({
      dryRun: true,
      database: conn.cfg.name,
      willPatch: `${entitySet}(${guid})`,
      fields,
      ...(view ? { view } : {}),
      ...extra,
      note: conn.cfg.writable
        ? currentWriteOperationId()
          ? "Для записи повторите с confirm=true и operationId этого предпросмотра."
          : "Предпросмотр изменения. Чтобы применить, повторите с confirm=true."
        : `Предпросмотр. ВНИМАНИЕ: ${notWritableMessage(conn.cfg)}`,
    });
  }
  const updated = await conn.client.patch<ODataEntity>(
    `${entitySet}(guid'${guid}')?$format=json`,
    fields,
    snapshot,
  );
  return ok({
    updated: true,
    database: conn.cfg.name,
    entitySet,
    ref: updated["Ref_Key"] ?? guid,
    description: updated["Description"],
    ...extra,
  });
}

/**
 * Правка строк документа, которую нельзя слепо повторять (добавление/удаление строки:
 * инструмент заново читает документ, и повтор добавил бы ещё одну строку или удалил соседнюю).
 * В журнале сохраняются версия и хеши ожидаемых полей, в том числе всех строк.
 */
export async function patchLinesOrPreview(
  conn: Connection,
  entitySet: string,
  ref: string,
  fields: Record<string, unknown>,
  confirm: boolean,
  snapshot: ODataEntity,
  notes?: string[],
  previewNotes: string[] = [],
) {
  const guid = ref.replace(/[{}']/g, "");
  // Журнал сравнит снимок, включая версию и содержимое строк, до отправки PATCH.
  await assertReferenceValues(conn, entitySet, fields, snapshot);
  await assertContractExists(conn, entitySet, fields, snapshot);
  const metadata = await conn.getMetadata();
  fields = patchValues(fields);
  if (!confirm && conn.client.previewCommand) fields = await conn.client.previewCommand(entitySet, fields);
  const key = {
    ref: guid,
    preview: fingerprintWriteInput(entitySet, {
      snapshot: normalizeEntity(entitySet, snapshot, metadata),
      fields: normalizeEntity(entitySet, fields, metadata),
    }),
  };
  const extra = notes?.length ? { notes } : {};
  const execute = async () => {
    const updated = await conn.client.patchOnce<ODataEntity>(
      `${entitySet}(guid'${guid}')?$format=json`,
      fields,
      entitySet,
      key,
      undefined,
      snapshot,
    );
    return ok({
      updated: true,
      ...(updated["_operation_replayed"] === true
        ? {
            replayed: true,
            note: "Эта правка уже была применена с данным operationId; повторный PATCH не выполнялся.",
          }
        : {}),
      database: conn.cfg.name,
      entitySet,
      ref: updated["Ref_Key"] ?? guid,
      description: updated["Description"],
      ...extra,
    });
  };
  if (!confirm) {
    stageExecution(execute);
    await conn.client.prepareCreate(entitySet, key, { withRefKey: false, fields });
    return patchOrPreview(conn, entitySet, ref, fields, false, [...(notes ?? []), ...previewNotes], snapshot);
  }
  return execute();
}

/**
 * Создаёт подчинённый объект (банковский счёт / контактное лицо) и, при makeMain,
 * проставляет его основным у владельца. dry-run при confirm=false.
 */
async function createSubordinate(
  conn: Connection,
  set: string,
  payload: Record<string, unknown>,
  confirm: boolean,
  main?: { ownerSet: string; ownerRef: string; field: string },
) {
  const result = await createOrPreview(conn, set, payload, confirm, undefined, {
    steps: main ? ["makeMain"] : undefined,
  });
  const receipt = (saved: CallToolResult) => {
    if (saved.isError) return saved;
    const data = { ...saved.structuredContent };
    delete data.code;
    return ok(data);
  };
  if (!main || result.isError) {
    if (confirm) return receipt(result);
    wrapExecution(async (execute) => receipt(await execute()));
    return result;
  }
  const makeMain = async (saved: CallToolResult) => {
    if (saved.isError) return saved;
    const ref = String(saved.structuredContent?.ref ?? "");
    if (!ref) throw new InputError("1С не вернула ссылку для назначения основного реквизита.");
    await conn.client.setMain(ref, main.ownerSet, main.ownerRef.replace(/[{}']/g, ""), main.field);
    return ok({ ...receipt(saved).structuredContent, setAsMain: true });
  };
  if (confirm) return makeMain(result);
  wrapExecution(async (execute) => makeMain(await execute()));
  const owner = await conn.client.getEntity(
    main.ownerSet + "(guid'" + main.ownerRef.replace(/[{}']/g, "") + "')?$format=json",
  );
  if (owner.DeletionMark)
    throw new InputError("Владелец помечен на удаление. Проверьте карточку и выполните новый предпросмотр.");
  return ok({
    ...result.structuredContent,
    owner: {
      ref: owner.Ref_Key,
      description: owner.Description,
      dataVersion: owner.DataVersion,
      field: main.field,
      currentMain: owner[main.field],
    },
  });
}

/** Тело ответа 1С для сообщения: HTML-страницу сервиса не вываливаем целиком. */
/**
 * Зарплатный расчётный документ перед проведением (читается из 1С): refusal — пустые суммы, отказ проведения;
 * reflection — пустой способ отражения в бухучёте, проводок не будет (не блокирует).
 */
async function payrollRefusal(
  conn: Connection,
  entitySet: string,
  guid: string,
): Promise<{ refusal?: string | undefined; reflection?: string | undefined }> {
  if (!PAYROLL_SUM_SETS.has(entitySet)) return {};
  const doc = await conn.client.getEntity(`${entitySet}(guid'${guid}')?$format=json`);
  return {
    refusal: payrollPostRefusal(entitySet, doc),
    reflection: payrollReflectionHint(entitySet, doc),
  };
}

/** Сырой ответ 1С на Post/Unpost — отдельным полем, без разметки HTML в основном тексте. */
export function rawResponse(raw: { status: number; body: string }): Record<string, unknown> {
  const isHtml = /^\s*<!DOCTYPE HTML|^\s*<html/i.test(raw.body ?? "");
  return {
    status: raw.status,
    contentType: isHtml ? "html" : raw.body ? "text" : "empty",
    ...(isHtml ? { text: htmlText(raw.body) } : {}),
    body: raw.body.length > 4000 ? `${raw.body.slice(0, 4000)}…` : raw.body,
  };
}

/**
 * 1С ответила 2xx, но состояние проведения не изменилось. При проведении 1С:Фреш на исключение в обработке
 * проведения отдаёт общую HTML-страницу («сервис частично недоступен») — это не сбой сервиса, а отказ 1С;
 * сам текст ошибки виден только при проведении в форме. Сырой ответ — в поле rawResponse.
 */
export function postRejected(
  post: boolean,
  raw: { status: number; body: string },
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  hint = "",
): CallToolResult {
  const state = `Posted=${String(after["Posted"])}, DataVersion ${String(before["DataVersion"])} → ${String(after["DataVersion"])}`;
  const message = post
    ? `1С отклонила проведение; причина видна при проведении в форме 1С. Документ НЕ проведён (${state}; ` +
      `HTTP ${raw.status}).${hint} Сырой ответ 1С — в поле rawResponse.`
    : `1С не отменила проведение: документ остался проведённым (${state}; HTTP ${raw.status}).${hint} ` +
      "Отмените проведение в форме 1С. Сырой ответ 1С — в поле rawResponse.";
  const data = {
    done: false,
    rejected: true,
    action: post ? "Post" : "Unpost",
    posted: after["Posted"] === true,
    message,
    rawResponse: rawResponse(raw),
  };
  return {
    content: [{ type: "text", text: `${message}\n${JSON.stringify(data.rawResponse)}` }],
    structuredContent: data,
    isError: true,
  };
}

export function describeBody(body: string | undefined | null): string {
  if (!body) return "(пустое тело)";
  if (/^\s*<!DOCTYPE HTML|^\s*<html/i.test(body)) {
    const title = /<title>([^<]*)<\/title>/i.exec(body)?.[1]?.trim();
    return (
      `HTML-страница сервиса${title ? ` «${title}»` : ""} вместо ответа OData — 1С прервала проведение исключением. ` +
      `Текст страницы: «${htmlText(body)}». Если причины в нём нет — проведите документ в интерфейсе 1С.`
    );
  }
  return body.length > 1500 ? `${body.slice(0, 1500)}…` : body;
}

/**
 * Документ для проведения: по ref (GUID) или по номеру и дате. Без них — понятная подсказка, где взять ref,
 * вместо сырой ошибки валидации MCP («Required»).
 */
async function postTarget(
  conn: Connection,
  entitySet: string,
  ref: string | undefined,
  number: string | undefined,
  date: string | undefined,
): Promise<{ guid: string; found?: { number: string; date: string; posted: boolean } }> {
  const r = ref?.trim() ?? "";
  if (r) {
    if (!GUID_RE.test(r.replace(/'/g, "")))
      throw new InputError(
        `ref «${r}» — не Ref_Key (GUID). Передайте Ref_Key документа из ответа create_*/quick_* или из ` +
          "read.document.search_documents; номер документа передавайте в number (и date).",
      );
    return { guid: r.replace(/[{}']/g, "") };
  }
  if (!number?.trim())
    throw new InputError(
      `Укажите ref документа (Ref_Key, GUID) — найдите его read.document.search_documents по номеру и дате ` +
        `(entitySet=${entitySet}), или передайте сюда number и date — документ найдётся по номеру.`,
    );
  const m = await findDocumentByNumber(
    conn,
    entitySet,
    number,
    { date },
    {
      what: `Документ ${entitySet}`,
      several: "документов",
      empty: "Укажите номер документа (number) или ref.",
    },
  );
  return { guid: m.ref, found: { number: m.number, date: m.date, posted: m.posted } };
}

function inspectStatus(
  ctx: ServerContext,
  database: string | undefined,
  id: string,
  read: (conn: Connection) => Promise<CallToolResult>,
) {
  return guard("write.operation.status", () => {
    const conn = ctx.db(database);
    return conn.client.inspectOperation(id, () => read(conn));
  });
}

export function registerWriteTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "write.operation.status",
    {
      title: "Статус операции записи",
      description:
        "Проверяет запись по operationId предпросмотра без повторной отправки. Создание сверяет по Ref_Key, " +
        "правку по версии и ожидаемым полям, составную операцию по шагам. Числа строк для сверки недостаточно. " +
        "При applied_with_conflict, creation_conflict, outcome_unknown, incomplete или versionCheck=unavailable остановитесь " +
        "и сверьте состояние в 1С. Сохраните исходный operationId.",
      inputSchema: {
        database: databaseField,
        operationId: z.string().uuid().describe("operationId из предпросмотра записи"),
      },
      outputSchema: operationStatusSchema,
    },
    ({ database, operationId }) =>
      inspectStatus(ctx, database, operationId, async (conn) => {
        const base = { operationId, database: conn.cfg.name };
        const entry = await conn.client.operationEntry(operationId);
        if (!entry) {
          const legacy = await legacyGroup(conn, operationId);
          if (legacy) return ok({ ...base, ...legacy.result });
          return ok({
            ...base,
            status: "not_in_journal",
            note: "В этом каталоге журнала операция не найдена. Проверьте запись в 1С по основанию, накладной или артикулу.",
          });
        }
        const common = {
          ...base,
          entitySet: entry.entitySet,
          ...(entry.catalogUpdates ? { catalogUpdates: entry.catalogUpdates } : {}),
        };
        if (entry.operationSteps?.[0]?.operationId)
          return ok({ ...common, ...(await groupStatus(conn, entry)) });
        // Прежнее расхождение созданного документа перечитываем: в 1С его могли исправить, а правила сверки — уточнить.
        if (
          entry.state === "creation_conflict" &&
          entry.refKey &&
          entry.command &&
          !entry.check &&
          !entry.importKey &&
          !entry.operationSteps?.length
        ) {
          const actual = await conn.client.readAssigned(entry.entitySet, entry.refKey).catch(() => undefined);
          try {
            if (actual) {
              await conn.client.checkAssigned(entry, actual);
              await conn.client.reconcileOperation(operationId, actual);
              return ok({
                ...common,
                status: "found_reconciled",
                ref: actual.Ref_Key,
                number: actual.Number,
                note: "Документ найден в 1С и совпадает с согласованным.",
              });
            }
          } catch (error) {
            if (!(error instanceof WriteReview || error instanceof UncertainWrite)) throw error;
            if (error instanceof WriteReview) entry.review = error.report;
          }
        }
        const partial = pendingSteps(entry);
        // У правки между шагами нет активного запроса для сверки и нет метки создания.
        const betweenSteps =
          entry.operationSteps?.length &&
          !entry.refKey &&
          !entry.check &&
          !entry.review &&
          (entry.state === "executing" || entry.state === "outcome_unknown");
        if (betweenSteps && !partial)
          return ok({
            ...common,
            status: "outcome_unknown",
            outcome: "outcome_unknown",
            operationSteps: entry.operationSteps,
            problem: "Составная правка ещё не подтверждена. Проверьте статус позже.",
          });
        if ((entry.state === "succeeded" || betweenSteps) && partial)
          return ok({ ...common, ...partial, status: "incomplete" });
        if (
          entry.state === "applied_with_conflict" ||
          entry.state === "creation_conflict" ||
          entry.state === "incomplete" ||
          (entry.review && (!entry.check?.fields || hasMismatch(entry.review)))
        )
          return ok({
            ...common,
            ...entry.review,
            ...(entry.operationSteps ? { operationSteps: entry.operationSteps } : {}),
            status: entry.state,
            note: entry.review?.problem,
            ...(entry.refKey && entry.result?.Ref_Key
              ? { savedRef: entry.result.Ref_Key, incomplete: true }
              : {}),
          });
        if (
          entry.entitySet === EDVS &&
          entry.refKey &&
          !entry.check &&
          ["succeeded", "executing", "outcome_unknown"].includes(entry.state)
        )
          return ok({ ...common, ...(await draftStatus(conn, entry)) });
        const importCreate =
          !!entry.refKey &&
          !entry.check &&
          Object.values(importEntities).includes(entry.entitySet) &&
          (entry.importKey ||
            entry.importClaim ||
            entry.agreedSnt ||
            (!entry.command &&
              !entry.standardReceipt &&
              entry.refKey[14] !== "8" &&
              entry.state !== "succeeded"));
        if (importCreate && ["succeeded", "executing", "outcome_unknown"].includes(entry.state)) {
          const outcome = await conn.client.readImportOutcome(entry);
          if (!outcome)
            return ok({
              ...common,
              status: "not_found",
              note: "В 1С запись пока не найдена. Исход запроса не подтверждён.",
            });
          const { actual, problem } = outcome;
          if (!problem && entry.state !== "succeeded")
            await conn.client.reconcileOperation(operationId, actual);
          return ok({
            ...common,
            ref: actual.Ref_Key,
            number: actual.Number,
            ...importFactFields(actual),
            status:
              problem && !outcome.numberOnly
                ? "unverifiable"
                : entry.state === "succeeded"
                  ? "succeeded"
                  : "found_reconciled",
            ...(problem ? { problem } : {}),
            note: problem || "Согласованная запись найдена в 1С.",
          });
        }
        if (entry.state === "succeeded") {
          return ok({
            ...common,
            status: "succeeded",
            ref: entry.result?.["Ref_Key"],
            number: entry.result?.["Number"],
            ...importFactFields(entry.result ?? {}),
            ...(entry.problem ? { problem: entry.problem } : {}),
          });
        }
        if (entry.state === "prepared") {
          return ok({
            ...common,
            status: "prepared",
            ...(entry.version === 1
              ? {
                  needsNewCard: true,
                  note: "Старый формат журнала. Нужен новый предпросмотр с новым operationId.",
                }
              : { note: "Предпросмотр был, подтверждение не отправлялось." }),
          });
        }
        if (entry.state === "rejected") {
          return ok({
            ...common,
            status: "rejected",
            note: canRetryUnsent(entry)
              ? "Шлюз отклонил запрос до записи. Можно повторить эту карточку после восстановления связи."
              : "1С отклонила запись; объект не создан. Нужен новый предпросмотр.",
          });
        }
        const ageSec = Math.round((Date.now() - Date.parse(entry.updatedAt)) / 1000);
        if (entry.check?.fields) {
          const { ref, version, fields, previous } = entry.check;
          const set = entry.check.entitySet ?? entry.entitySet;
          const actual = await conn.client.readAssigned(set, ref).catch(() => undefined);
          const metadata = actual ? await conn.getMetadata().catch(() => undefined) : undefined;
          try {
            const report = verifyObservation(
              { DataVersion: version },
              fields,
              actual && entry.check.normalized ? normalizeEntity(set, actual, metadata) : actual,
              true,
              {
                entitySet: set,
                ref,
              },
              { previous, metadata },
            );
            const savedRef = entry.result?.Ref_Key ?? ref;
            const incomplete = await conn.client.reconcileStep(entry, { Ref_Key: savedRef });
            if (incomplete) return ok({ ...common, ...incomplete, status: "incomplete" });
            return ok({ ...common, ...report, ref: savedRef, status: "found_reconciled" });
          } catch (error) {
            if (!(error instanceof WriteReview)) throw error;
            const report = { ...entry.review, ...error.report };
            if (
              report.outcome === "applied_with_conflict" ||
              (report.differingFields?.length &&
                report.dataVersionAfter &&
                report.dataVersionAfter !== version)
            ) {
              // При отложенной сверке шага исполнитель мог ещё не получить ответ 1С.
              if (entry.operationSteps) {
                report.operationSteps = entry.operationSteps;
                report.incomplete = true;
                report.savedRef ??= entry.result?.Ref_Key ?? ref;
                if (report.differingFields?.length) report.notVerified = report.differingFields;
              }
              await conn.client.recordReview(operationId, report);
            }
            return ok({ ...common, ...report, status: report.outcome, note: error.message });
          }
        }
        // Количество строк не доказывает ни применение, ни отсутствие правки.
        if (entry.check?.kind === "lineCount")
          return ok({
            ...common,
            status: "unverifiable",
            targetRef: entry.check.ref,
            note: "В старой записи журнала нет версии и отпечатка строк. Сверьте документ в 1С вручную.",
          });
        // Создание с назначенным Ref_Key — сверка простым GET по ссылке (справочники тоже).
        if (entry.refKey) {
          let found: ODataEntity | undefined;
          try {
            found = await conn.client.getEntity(
              entry.entitySet + "(guid'" + entry.refKey + "')?$format=json",
            );
          } catch (e) {
            if (!(e instanceof ODataError && e.kind === "not_found"))
              return ok({
                ...common,
                status: "outcome_unknown",
                outcome: "outcome_unknown",
                targetRef: entry.refKey,
                problem: "Сверка по назначенной ссылке недоступна. Повторите проверку с тем же operationId.",
              });
          }
          if (found && sameRef(found.Ref_Key, entry.refKey)) {
            if (entry.command || entry.refKey[14] === "8") await conn.client.checkAssigned(entry, found);
            await conn.client.reconcileOperation(operationId, found);
            const remaining = pendingSteps(entry, found.Ref_Key);
            if (remaining) return ok({ ...common, ...remaining, status: "incomplete" });
            return ok({
              ...common,
              status: "found_reconciled",
              ref: entry.refKey,
              number: found.Number ?? found.Code,
              ...importFactFields(found),
              ...(importDifference(entry, found) ? { problem: importDifference(entry, found) } : {}),
              note: "Объект с назначенной ссылкой есть в 1С; операция зафиксирована как успешная. Повторное подтверждение вернёт эту ссылку.",
            });
          }
          return ok({
            ...common,
            status: found ? "unverifiable" : "not_found",
            note: found
              ? "Ответ 1С не содержит назначенную ссылку. Исход записи неизвестен."
              : `Объект пока не найден (с последней попытки ${ageSec} с). Повторите сверку с тем же operationId.`,
          });
        }
        // executing | outcome_unknown, старые операции без Ref_Key — сверяем с 1С по метке
        if (!(await entityHasComment(conn, entry.entitySet))) {
          return ok({
            ...common,
            status: "unverifiable",
            note: "У этого объекта нет «Комментария», метку не поставить. Проверьте в 1С вручную (по наименованию/номеру).",
          });
        }
        // 1С превращает substringof в регулярное выражение — скобки метки «[op:…]» ломают запрос (500),
        // поэтому ищем по «op:<id>» без них (UUID — только hex и «-»).
        // Number есть только у документов; у справочников — Code (иначе 1С отвечает 400).
        const numberField = entry.entitySet.startsWith("Document_") ? "Number" : "Code";
        const found = await conn.client.getCollection<ODataEntity>(
          `${entry.entitySet}?$format=json&$top=2&$select=Ref_Key,${numberField}&$filter=${encodeURIComponent(
            `substringof('op:${operationId}',Комментарий)`,
          )}`,
        );
        const hit = found.value[0];
        if (hit) {
          await conn.client.reconcileOperation(operationId, hit);
          return ok({
            ...common,
            status: "found_reconciled",
            ref: hit["Ref_Key"],
            number: hit[numberField],
            note: "Объект найден по метке; операция зафиксирована как успешная. Повторное подтверждение вернёт эту ссылку.",
          });
        }
        return ok({
          ...common,
          status: "not_found",
          note:
            `По метке объект не найден (с последней попытки ${ageSec} с). ` +
            (ageSec < 120 ? "Запрос мог ещё выполняться в 1С — повторите проверку позже. " : "") +
            "Если прошло достаточно времени, объекта нет: выполните новый предпросмотр с новым operationId.",
        });
      }),
  );

  server.registerTool(
    "write.counterparty.create_counterparty",
    {
      title: "Создать контрагента",
      description:
        "Создаёт нового контрагента в справочнике. ПО УМОЛЧАНИЮ это предпросмотр (dry-run) — " +
        "сначала покажите пользователю, что будет создано, и только после явного согласия " +
        "вызовите повторно с confirm=true. Запись идёт в боевую базу, поэтому без подтверждения не создавайте.",
      inputSchema: counterpartyCreateCounterpartyInput,
      outputSchema: createResultSchema,
    },
    ({ database, name, inn, kbe, fullName, legalType, phone, email, address, confirm }) =>
      guard("write.counterparty.create_counterparty", async () => {
        const conn = ctx.db(database);
        const set = await resolveSet(conn, CATALOGS.counterparties, "Контрагенты");
        if (!inn?.trim())
          await checkNewCatalogName(conn, set, fullName ? [name, fullName] : [name], {
            fullName: true,
            filter: cmp("DeletionMark", "eq", "false"),
            select: ["IsFolder"],
            accept: (r) => r.IsFolder !== true,
          });
        const kz = kzCounterpartyPayload({
          name,
          inn,
          kbe,
          fullName,
          legalType,
          phone,
          email,
          address,
        });
        const bin = inn?.trim();
        if (bin && (confirm || checkingPreview())) {
          const matches = await otherCardsByIdentifier(conn, set, "ИдентификационныйКодЛичности", bin);
          if (matches.length)
            throw new InputError(
              "Контрагент с этим БИН/ИИН уже есть в 1С. Сверьте существующую карточку " +
                matches[0]!.Ref_Key +
                ".",
            );
        }
        return kzCreateWithContacts(
          conn,
          set,
          clean(kz.payload),
          { phone, email, address },
          confirm,
          kz.notes,
        );
      }),
  );

  server.registerTool(
    "write.entity.mark_for_deletion",
    {
      title: "Пометить на удаление",
      description:
        "Ставит/снимает пометку на удаление у объекта (как в 1С) — мягкое удаление, " +
        "физически данные не стираются. По умолчанию предпросмотр (dry-run); для применения " +
        "повторите с confirm=true. Полезно, чтобы убрать ошибочно созданную запись.",
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Имя объекта, напр. Catalog_Контрагенты (без префикса — Document_/Catalog_ подбирается по опубликованным)",
          ),
        ref: z.string().describe("Ref_Key объекта (GUID)"),
        mark: z.boolean().default(true).describe("true — пометить на удаление, false — снять пометку"),
        confirm: confirmField,
      },
      outputSchema: markForDeletionResultSchema,
    },
    ({ database, entitySet, ref, mark, confirm }) =>
      guard("write.entity.mark_for_deletion", async () => {
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        const guid = ref.replace(/[{}']/g, "");
        if (!confirm) {
          return ok({
            dryRun: true,
            database: conn.cfg.name,
            willPatch: `${entitySet}(${guid})`,
            payload: { DeletionMark: mark },
            note: "Предпросмотр. Чтобы применить пометку, повторите с confirm=true.",
          });
        }
        // Общая функция ядра REST (DELETE /v1/… — та же пометка, физического удаления нет).
        const updated = await setDeletionMark(conn, entitySet, guid, mark);
        return ok({
          updated: true,
          database: conn.cfg.name,
          ref: updated["Ref_Key"] ?? guid,
          deletionMark: updated["DeletionMark"] ?? mark,
        });
      }),
  );

  server.registerTool(
    "write.catalog.create_nomenclature",
    {
      title: "Создать номенклатуру",
      description:
        "Создаёт новую позицию номенклатуры (товар/услуга). ПО УМОЛЧАНИЮ предпросмотр (dry-run): " +
        "покажите пользователю payload и только после согласия повторите с confirm=true. " +
        "Можно указать артикул, папку (folder — имя группы или Ref_Key) и пометить услугой (isService). " +
        "Запись идёт в боевую базу. Есть ли похожие и что предложить — read.document.prepare_document (варианты " +
        "ссылок); после создания вызовите его снова.",
      inputSchema: catalogCreateNomenclatureInput,
      outputSchema: createResultSchema,
    },
    ({ database, name, fullName, article, folder, isService, confirm }) =>
      guard("write.catalog.create_nomenclature", async () => {
        const conn = ctx.db(database);
        const set = await resolveSet(conn, CATALOGS.nomenclature, "Номенклатура");
        const parentRef = await folderRefOf(conn, set, folder);
        await checkNewCatalogName(conn, set, fullName ? [name, fullName] : [name], {
          fullName: true,
          filter: cmp("DeletionMark", "eq", "false"),
          select: ["Услуга", "IsFolder"],
          accept: (r) => r.IsFolder !== true && (r.Услуга === true) === Boolean(isService),
        });
        const payload = clean({
          Description: name,
          Артикул: article,
          Parent_Key: parentRef,
          ...(isService ? { Услуга: true } : {}),
          // В Казахстане единица — в карточке: без неё строки счёта уходят без единицы измерения.
          НаименованиеПолное: fullName ?? name,
          БазоваяЕдиницаИзмерения_Key: await unitRef(conn),
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.catalog.create_contract",
    {
      title: "Создать договор",
      description:
        "Заводит договор контрагента (подчинённый справочник): владелец — контрагент, " +
        "организация, вид договора, номер, дата, валюта и тип цен. " +
        "ВАЖНО: вид договора (kind) обязателен и его НЕЛЬЗЯ выбирать самостоятельно — " +
        "уточните у пользователя, т.к. один контрагент может быть и покупателем, и поставщиком. " +
        "Номер по умолчанию «б/н», дата — сегодня. counterpartyRef — read.counterparty.find_counterparty. Сначала " +
        "проверьте, нет ли уже договора: read.catalog.list_catalog (entitySet=Catalog_ДоговорыКонтрагентов, " +
        "owner=<Ref_Key контрагента>) — дубль «б/н» потом путает подбор. По умолчанию предпросмотр (dry-run); создание — при confirm=true.",
      inputSchema: catalogCreateContractInput,
      outputSchema: createResultSchema,
    },
    ({ database, organization, counterpartyRef, kind, number, date, name, currency, priceType, confirm }) =>
      guard("write.catalog.create_contract", async () => {
        const conn = ctx.db(database);
        const set = await resolveSet(conn, CATALOGS.contracts, "Договоры контрагентов");
        const org = await resolveOrg(conn, organization);

        let cur: { ref: string; code?: string } | undefined;
        if (currency)
          cur = await resolveCatalogItem(conn, CATALOGS.currencies, "Справочник «Валюты»", currency);
        const pt = priceType
          ? await resolveCatalogItem(
              conn,
              CATALOGS.priceTypes,
              "Справочник «Типы цен номенклатуры»",
              priceType,
            )
          : undefined;
        const num = number ?? "б/н";
        const payload = clean({
          Description: name ?? `Договор ${num}`,
          НомерДоговора: num,
          ДатаДоговора: (date ?? kzNow().date) + "T00:00:00",
          Owner_Key: counterpartyRef,
          ВидДоговора: kind,
          Организация_Key: org.key,
          ВалютаВзаиморасчетов_Key: cur?.ref ?? (await tengeRef(conn)),
          ТипЦен_Key: pt?.ref,
          ВедениеВзаиморасчетов: "ПоДоговоруВЦелом",
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.sales.create_invoice",
    {
      title: "Создать счёт покупателю",
      description:
        "Создаёт счёт на оплату покупателю (документ) с табличными частями «Товары» и «Услуги». " +
        "Документ создаётся НЕПРОВЕДЁННЫМ (черновик) — провести можно вручную в 1С или инструментом post_document. " +
        "Для услуг задавайте content в строке — это «Содержание», именно оно печатается в счёте. " +
        "По умолчанию предпросмотр (dry-run); создание — при confirm=true. " +
        "Контрагент и (опц.) договор — по Ref_Key; позиции — по Ref_Key номенклатуры.",
      inputSchema: salesCreateInvoiceInput,
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      counterpartyRef,
      contractRef,
      date,
      sumIncludesVat,
      orgBankAccount,
      lines,
      confirm,
    }) =>
      guard("write.sales.create_invoice", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(
          conn,
          DOCUMENTS.customerInvoice,
          "Документ «Счёт на оплату покупателю»",
        );
        const org = await resolveOrg(conn, organization);
        const bank = await resolveOrgBankAccount(conn, org.key, orgBankAccount);
        const kz = await kzInvoiceRows(conn, lines, sumIncludesVat, {
          organization: org.key,
          date: date ?? kzNow().date,
        });
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          Контрагент_Key: counterpartyRef,
          ДоговорКонтрагента_Key: contractRef,
          ВалютаДокумента_Key: await tengeRef(conn),
          КурсВзаиморасчетов: 1,
          КратностьВзаиморасчетов: 1,
          // Без НДС у всех строк — документ без учёта НДС (как у неплательщиков), ставка в строках пустая.
          УчитыватьНДС: kz.withVat,
          СуммаВключаетНДС: kz.withVat && sumIncludesVat,
          СуммаДокумента: kz.total,
          // Банковский счёт организации — составная ссылка «Структурная единица».
          ...(bank
            ? { СтруктурнаяЕдиница: bank, СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета" }
            : {}),
          ...(kz.goods.length ? { Товары: kz.goods } : {}),
          ...(kz.services.length ? { Услуги: kz.services } : {}),
        });
        const notes = bank
          ? []
          : [
              "У организации нет банковского счёта — в счёте не будет реквизитов для оплаты. Добавьте счёт в 1С.",
            ];
        return createOrPreview(conn, set, payload, confirm, notes, { draftOnly: true });
      }),
  );

  server.registerTool(
    "write.document.post_document",
    {
      title: "Провести / отменить проведение документа",
      description:
        "Проводит документ (влияет на учёт) или отменяет проведение. Обязательно: entitySet и документ — ref (Ref_Key " +
        "из ответа create_*/quick_* или read.document.search_documents) либо number (+ date). Перед проведением " +
        "проверяет договор: пустой — ошибка с вариантами договоров контрагента (ref + название), поправить — " +
        "write.document.update_document. Платёжки проводятся только при Оплачено=true. По умолчанию предпросмотр " +
        "(dry-run); применение — при confirm=true. ВНИМАНИЕ: проведение меняет учётные данные — используйте осознанно.",
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Имя документа, напр. Document_СчетНаОплатуПокупателю (префикс Document_ можно опустить)",
          ),
        ref: z
          .string()
          .optional()
          .describe(
            "Ref_Key документа (GUID) — из ответа create_*/quick_* или read.document.search_documents. " +
              "Нет ref — передайте number (и date): документ найдётся по номеру",
          ),
        number: z
          .string()
          .max(50)
          .optional()
          .describe("Номер документа, как в 1С («3» или «00000000003») — вместо ref"),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Дата должна быть в формате YYYY-MM-DD")
          .optional()
          .describe(
            "Дата документа YYYY-MM-DD — уточняет поиск по номеру (номера в 1С повторяются по годам)",
          ),
        expectedImport: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional()
          .describe("Отпечаток согласованного поступления «Импорт»"),
        expectedImportVersion: z
          .string()
          .min(1)
          .optional()
          .describe("Версия согласованного поступления «Импорт»"),
        post: z.boolean().default(true).describe("true — провести, false — отменить проведение"),
        confirm: confirmField,
      },
      outputSchema: postDocumentResultSchema,
    },
    ({ database, entitySet, ref, number, date, post, confirm, expectedImport, expectedImportVersion }) =>
      guard("write.document.post_document", async () => {
        if (entitySet === "Document_ЭлектронныйДокументВС")
          throw new InputError("Проведение ЭДВС и его отмену бухгалтер выполняет в 1С.");
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        const target = await postTarget(conn, entitySet, ref, number, date);
        const guid = target.guid;
        const docPath = `${entitySet}(guid'${guid}')?$format=json`;
        const guardedImport = !!(expectedImport || expectedImportVersion);
        const verifyImport = (receipt: ODataEntity) => {
          if (entitySet !== "Document_ПоступлениеТоваровУслуг" || !post || !expectedImport)
            throw new InputError("Выберите проведение согласованного поступления «Импорт».");
          if (
            receipt.DeletionMark ||
            receipt.ВидОперации !== "Импорт" ||
            receiptFingerprint(receipt) !== expectedImport ||
            (expectedImportVersion && entityTag(receipt) !== expectedImportVersion)
          )
            throw new InputError(
              "Поступление изменилось после согласования. Сейчас " +
                (receipt.Posted ? "проведено." : "не проведено.") +
                " Нужен новый предпросмотр.",
            );
        };
        if (guardedImport && !confirm) verifyImport(await conn.client.getEntity(docPath));
        const saleFields =
          post && entitySet === SALE ? salePostingFields(await conn.getMetadata(), entitySet) : [];
        const action = post ? "Post" : "Unpost";
        const path = `${entitySet}(guid'${guid}')/${action}?$format=json`;
        if (!confirm) {
          const notes: string[] = [];
          if (post && PAYMENT_ORDER_SETS.has(entitySet)) {
            try {
              const st = await conn.client.getEntity(
                `${entitySet}(guid'${guid}')?$format=json&$select=Оплачено,ДатаВыписки`,
              );
              if (st["Оплачено"] !== true)
                notes.push(
                  "Оплачено=false — 1С ответит 200, но платёжку не проведёт. Проводят по факту выписки банка: " +
                    "Оплачено=true и ДатаВыписки (write.document.update_document) с согласия пользователя.",
                );
            } catch {
              /* подсказка необязательна */
            }
          }
          const missing = post && (await missingContract(conn, entitySet, guid));
          const payroll = post ? await payrollRefusal(conn, entitySet, guid) : {};
          const saleRefusal =
            saleFields.length &&
            missingSaleSettlement(
              await conn.client.getEntity(
                `${entitySet}(guid'${guid}')${buildQuery({ select: ["Posted", ...saleFields] })}`,
              ),
            );
          const refusal = payroll.refusal;
          if (missing) notes.push(missing);
          if (saleRefusal) notes.push(SALE_SETTLEMENT_REQUIRED);
          if (refusal) notes.push(refusal);
          else if (payroll.reflection) notes.push(payroll.reflection);
          const together = await postedTogether(conn, entitySet, guid, post);
          const linked = postedTogetherNote(together, post);
          if (linked) notes.push(linked);
          return ok({
            dryRun: true,
            ...(together.length ? { postedTogether: together } : {}),
            ...(missing
              ? {
                  ready: false,
                  postingBlocked: "missing_contract",
                  contractKind: CONTRACT_KIND_BY_DOC.get(entitySet),
                }
              : refusal
                ? { ready: false, postingBlocked: "payroll" }
                : saleRefusal
                  ? { ready: false, postingBlocked: "missing_sale_settlement_account" }
                  : {}),
            database: conn.cfg.name,
            willCall: `${entitySet}(${guid})/${action}`,
            ...(target.found ? { ref: guid, foundByNumber: target.found } : {}),
            ...(notes.length ? { notes } : {}),
            note: saleRefusal
              ? "Заполните счёт расчётов в черновике 1С и повторите предпросмотр."
              : "Предпросмотр. Чтобы применить, повторите с confirm=true.",
          });
        }
        if (post) {
          const missing = await missingContract(conn, entitySet, guid);
          if (missing) return fail(missing);
          const { refusal } = await payrollRefusal(conn, entitySet, guid);
          if (refusal) return fail(refusal);
        }
        // Состояние до и после действия: 1С может ответить 2xx, но документ не провести
        // (напр. платёжка без «Оплачено» записывается без проведения). Успех — только по Posted.
        const before = await conn.client.getEntity(docPath);
        if (guardedImport) verifyImport(before);
        if (saleFields.length && missingSaleSettlement(before)) return fail(SALE_SETTLEMENT_REQUIRED);
        const { response: raw, actual: after } = await verifiedWrite({
          path,
          before,
          action,
          fields: { Posted: post },
          send: (tag) => conn.client.actionRaw(path, tag),
          read: () => conn.client.getEntity(docPath),
        });
        if (expectedImport && receiptFingerprint(after) !== expectedImport)
          throw new InputError(
            "Расхождение после проведения: изменились реквизиты или строки поступления № " +
              after.Number +
              ". В 1С поступление " +
              (after.Posted ? "проведено." : "не проведено."),
          );
        const postedAfter = after["Posted"] === true;
        const http = raw
          ? {
              status: raw.status,
              body: raw.body.length > 2000 ? `${raw.body.slice(0, 2000)}…` : raw.body,
            }
          : undefined;
        const versions = {
          postedBefore: before["Posted"] === true,
          postedAfter,
          dataVersionBefore: before["DataVersion"],
          dataVersionAfter: after["DataVersion"],
        };
        if (postedAfter !== post && raw) {
          let hint = "";
          if (post && PAYMENT_ORDER_SETS.has(entitySet)) {
            try {
              const st = await conn.client.getEntity(
                `${entitySet}(guid'${guid}')?$format=json&$select=Оплачено,ДатаВыписки`,
              );
              if (st["Оплачено"] !== true)
                hint =
                  ` У платёжного поручения Оплачено=false (ДатаВыписки=${String(st["ДатаВыписки"])}): ` +
                  "1С записывает такую платёжку без проведения и движений. Оплачено=true ставят только " +
                  "с согласия пользователя (факт списания по выписке банка), не обходом.";
            } catch {
              /* подсказка необязательна */
            }
          }
          if (!hint && post) {
            const flow = KZ_FLOW_BY_SET.get(entitySet);
            if (flow?.postFailureHint) hint = ` ${flow.postFailureHint}`;
          }
          return postRejected(post, raw, before, after, hint);
        }
        // Что провёл документ — сразу в ответе: проводки по регистру Типовой.
        // Сбой чтения проводок не отменяет проведения, только поясняется.
        let postings: Record<string, unknown> = {};
        let registers: RegisterReads | undefined;
        if (post) {
          try {
            registers = await readRegisters(conn, entitySet, guid);
            const p = registers.postings;
            if ("error" in p) throw new Error(p.error);
            // Зарплата без проводок: причина — пустой способ отражения в шапке, а не договор или расшифровка платежа.
            const reflection = p.postingsCount === 0 ? payrollReflectionHint(entitySet, after) : undefined;
            postings = {
              postings: {
                count: p.postingsCount,
                debitTotal: p.debitTotal,
                creditTotal: p.creditTotal,
                byCorrespondence: p.byCorrespondence.slice(0, 20),
              },
              ...(reflection
                ? {
                    postingsNote: `Документ проведён, но проводок по бухгалтерскому учёту не сформировал. ${reflection}`,
                    noPostingsReason: "missing_reflection",
                  }
                : p.postingsCount === 0
                  ? { postingsNote: "Документ проведён, но проводок по бухгалтерскому учёту не сформировал." }
                  : {}),
            };
            const warnings = [
              ...kzPostingWarnings(entitySet, p.byCorrespondence),
              ...kzFlowPostingWarnings(entitySet, p.byCorrespondence),
            ];
            if (warnings.length) postings["warnings"] = warnings;
          } catch (e) {
            postings = {
              postingsNote: `Проведено; проводки прочитать не удалось: ${e instanceof Error ? e.message : String(e)}`,
            };
          }
        }
        // Документ без проводок (счёт-фактура, кадровые и т.п.): что проведение записало в другие регистры.
        // После отмены проведения у таких документов — что движений не осталось.
        const noPostingsDoc =
          (post && (postings["postings"] as { count?: number } | undefined)?.count === 0) ||
          (!post && KZ_FLOW_BY_SET.get(entitySet)?.noPostings === true);
        if (noPostingsDoc) {
          try {
            const { movements: m } = (registers ??= await readRegisters(conn, entitySet, guid));
            if ("error" in m) throw new Error(m.error);
            postings["movements"] = {
              registersChecked: m.registersChecked,
              withRecords: m.withRecords.map((r) => ({
                register: r.register,
                count: r.count,
                ...(r.truncated ? { truncated: true } : {}),
                rows: r.rows.slice(0, 5),
              })),
              ...(m.errors.length ? { errors: m.errors.slice(0, 5) } : {}),
              note: m.note,
            };
          } catch (e) {
            postings["movements"] = {
              error: `Движения по регистрам прочитать не удалось: ${e instanceof Error ? e.message : String(e)}`,
            };
          }
        }
        return ok({
          done: true,
          database: conn.cfg.name,
          ref: guid,
          action,
          posted: postedAfter,
          ...versions,
          http,
          ...postings,
        });
      }),
  );

  server.registerTool(
    "write.entity.update_entity",
    {
      title: "Изменить объект (общий)",
      description:
        "Изменяет произвольные поля объекта 1С через PATCH по Ref_Key. Имена полей — технические " +
        '(узнать через describe_entity), напр. {"КБЕ":"17"}. По умолчанию предпросмотр (dry-run); ' +
        "применение — при confirm=true. Мощный инструмент: меняйте только те поля, что указали.",
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Имя объекта, напр. Catalog_Контрагенты (без префикса — Document_/Catalog_ подбирается по опубликованным)",
          ),
        ref: z.string().describe("Ref_Key объекта (GUID)"),
        fields: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .describe("Поля для изменения: { техническоеИмя: значение }"),
        confirm: confirmField,
      },
      outputSchema: patchResultSchema,
    },
    ({ database, entitySet, ref, fields, confirm }) =>
      guard("write.entity.update_entity", async () => {
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        if (Object.keys(fields).length === 0) return fail("Не заданы поля для изменения.");
        return patchOrPreview(conn, entitySet, ref, fields, confirm);
      }),
  );

  server.registerTool(
    "write.counterparty.update_counterparty",
    {
      title: "Изменить контрагента",
      description:
        "Изменяет реквизиты контрагента по Ref_Key (наименование, БИН/ИИН, КБЕ, полное имя). " +
        "По умолчанию предпросмотр (dry-run); применение — при confirm=true. Указывайте только меняемые поля.",
      inputSchema: counterpartyUpdateCounterpartyInput,
      outputSchema: patchResultSchema,
    },
    ({ database, ref, name, inn, kbe, fullName, phone, email, address, confirm }) =>
      guard("write.counterparty.update_counterparty", async () => {
        const conn = ctx.db(database);
        const set = await resolveSet(conn, CATALOGS.counterparties, "Справочник «Контрагенты»");
        const fields: Record<string, unknown> = {};
        const bin = inn?.trim();
        if (bin && !/^\d{12}$/.test(bin)) throw new InputError("БИН/ИИН — 12 цифр.");
        if (kbe && !/^\d{2}$/.test(kbe.trim())) throw new InputError("КБЕ — две цифры (напр. 17 или 19).");
        Object.assign(
          fields,
          clean({
            Description: name,
            НаименованиеПолное: fullName,
            ИдентификационныйКодЛичности: bin,
            КБЕ: kbe?.trim(),
          }),
        );
        if (phone || email || address)
          return kzUpdateWithContacts(conn, set, ref, fields, { phone, email, address }, confirm);
        if (Object.keys(fields).length === 0) return fail("Не задано ни одного поля для изменения.");
        return patchOrPreview(conn, set, ref, fields, confirm);
      }),
  );

  server.registerTool(
    "write.catalog.update_nomenclature",
    {
      title: "Изменить номенклатуру",
      description:
        "Изменяет реквизиты номенклатуры по Ref_Key (наименование/полное имя/артикул). " +
        "По умолчанию предпросмотр (dry-run); применение — при confirm=true. Указывайте только меняемые поля.",
      inputSchema: catalogUpdateNomenclatureInput,
      outputSchema: patchResultSchema,
    },
    ({ database, ref, name, fullName, article, confirm }) =>
      guard("write.catalog.update_nomenclature", async () => {
        const conn = ctx.db(database);
        const set = await resolveSet(conn, CATALOGS.nomenclature, "Справочник «Номенклатура»");
        const fields = clean({ Description: name, НаименованиеПолное: fullName, Артикул: article });
        if (Object.keys(fields).length === 0) return fail("Не задано ни одного поля для изменения.");
        return patchOrPreview(conn, set, ref, fields, confirm);
      }),
  );

  server.registerTool(
    "write.document.update_document_lines",
    {
      title: "Изменить строки документа",
      description:
        "Меняет аналитику затрат существующих строк. Для изменения состава строк используйте write.document.update_document с tables. Укажите analytics по " +
        "номеру: счёт затрат БУ/НУ (costAccount/taxCostAccount — код или Ref_Key), статья затрат (costArticle — код, " +
        "название или Ref_Key), подразделение, номенклатурная группа, контрагент (subcontoCounterparty) и явные " +
        "СубконтоЗатратБУ1..3 / НУ1..3 и другие слоты строки, напр. СубконтоДоходовБУ1..3 (subconto, значение — Ref_Key, _Type " +
        "допишется сам); остальные поля строк и сумма документа остаются как есть. ref документа — read.document.search_documents. Раскладка по слотам и _Type — по субконто счёта " +
        "затрат (как в write.purchase.create_services_receipt); в notes — что изменится (старое → новое) и " +
        "предупреждения о пустых слотах. Документ должен быть НЕПРОВЕДЁННЫМ (проведённый — сначала post_document " +
        "post=false). Для подтверждения передайте confirm=true и operationId предпросмотра непроведённого документа. " +
        "При изменении документа нужен новый предпросмотр.",
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Имя документа, напр. Document_РеализацияТоваровУслуг (префикс Document_ можно опустить)",
          ),
        ref: z.string().describe("Ref_Key документа"),
        analytics: z
          .array(lineAnalyticsEdit)
          .min(1)
          .describe("Точечная правка аналитики затрат существующих строк по номеру (остальное не меняется)"),
        confirm: confirmField,
      },
      outputSchema: patchResultSchema,
    },
    ({ database, entitySet, ref, analytics, confirm }) =>
      guard("write.document.update_document_lines", async () => {
        const conn = ctx.db(database);
        if (!analytics?.length)
          return fail(
            "Укажите analytics для правки аналитики. Состав строк меняйте через write.document.update_document с tables.",
          );
        ensurePublished(await conn.available(), entitySet);
        if (!KZ_DOCUMENTS.includes(entitySet))
          return fail(
            `Документ ${entitySet} не входит в список казахстанских документов (read.system.capabilities → kazakhstanDocuments).`,
          );
        const info = await getDocInfo(conn, entitySet, ref.replace(/[{}']/g, ""));
        if (info.posted && (confirm || checkingPreview()))
          throw documentPostedProblem({
            entitySet,
            ref: ref.replace(/[{}']/g, ""),
            tool: "write.document.update_document_lines",
            what: "Документ проведён. Сначала отмените проведение (post_document с post=false), затем меняйте строки.",
          });
        const notes: string[] = [];
        if (info.posted)
          notes.push(
            "Документ ПРОВЕДЁН: это только план. Чтобы применить, сначала отмените проведение (post_document post=false), затем заново запросите предпросмотр, подтвердите его и проведите снова.",
          );
        if (!info.rawRows.length) return fail(`В документе нет строк табличной части «${info.section}».`);
        const rows = info.rawRows.map(rawRowForPatch);
        const specs: Array<LineAnalytics | undefined> = rows.map(() => undefined);
        for (const e of analytics) {
          const { lineNumber, ...rest } = e;
          const index = lineIndex(rows, lineNumber);
          specs[index] = { ...specs[index], ...rest };
        }
        const applied = await applyLineAnalytics(conn, {
          entitySet,
          section: info.section,
          rows,
          specs,
          documentCounterparty: info.counterparty,
        });
        notes.push(...applied.notes);
        return patchLinesOrPreview(
          conn,
          entitySet,
          ref,
          { [info.section]: applied.rows },
          confirm,
          info.snapshot,
          notes,
        );
      }),
  );

  server.registerTool(
    "write.document.copy_document",
    {
      title: "Скопировать документ",
      description:
        "Создаёт новый документ по образцу существующего: читает его целиком и записывает копию " +
        "со ВСЕМИ реквизитами — содержание строк, счета учёта, банковский счёт, ответственный, " +
        "адрес доставки, доп. условия. Это главный способ выставить ежемесячно повторяющийся " +
        "документ: инструменты create_* собирают документ из полей схемы и всё остальное теряют. " +
        "Копия создаётся НЕПРОВЕДЁННОЙ, с новым номером (1С нумерует сама) и датой (по умолчанию сегодня). " +
        "Правки: date — дата; fields — реквизиты шапки техническими именами (как в update_entity); " +
        "lines — правки строк по номеру (напр. количество и содержание). Сумма документа " +
        "пересчитывается по строкам товаров и услуг, если не задана явно в fields. Для банковских документов, ПКО и РКО с расшифровкой " +
        "платежа lines меняет её строки: СуммаПлатежа и СуммаВзаиморасчетов. " +
        "changes — то же, что date + fields одним объектом " +
        "(ключ Date — дата копии). У ручной операции (Document_ОперацияБух) проводки НЕ копируются — после копии " +
        "запишите их write.accounting.set_operation_entries (documentRef — ref копии). " +
        "По умолчанию dry-run; запись — при confirm=true.",
      inputSchema: documentCopyDocumentInput,
      outputSchema: createResultSchema,
    },
    ({ database, entitySet, ref, date, fields, lines, changes, confirm }) =>
      guard("write.document.copy_document", async () => {
        // Синонимы даты — входные поля API, в 1С передаётся только Date.
        const {
          Date: changedDate,
          date: changedDay,
          Дата: changedLocalDate,
          ...changedFields
        } = changes ?? {};
        const { Date: fieldDate, date: fieldDay, Дата: fieldLocalDate, ...fieldsWithoutDate } = fields ?? {};
        const copyDate = copyDocumentDate(date, [
          changedDate,
          changedDay,
          changedLocalDate,
          fieldDate,
          fieldDay,
          fieldLocalDate,
        ]);
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        const guid = ref.replace(/[{}']/g, "");
        const source = await conn.client.getEntity(`${entitySet}(guid'${guid}')${buildQuery({})}`);
        if (!activeDocument(source))
          throw new InputError(
            source.DeletionMark === true
              ? "Документ-образец помечен на удаление. Выберите другой документ."
              : "Не удалось проверить пометку на удаление у документа-образца. Обновите данные.",
          );
        const metadata = await conn.getMetadata();
        const copySource = fingerprintWriteInput(entitySet, {
          source: normalizeEntity(entitySet, source, metadata),
        });
        const overrides = { ...changedFields, ...fieldsWithoutDate };
        const bank = isBankPaymentCopy(entitySet);
        const headerOverrides = bank ? bankCopyHeader(source, overrides) : overrides;
        const bankRows = bank ? bankPaymentRows(entitySet, source, headerOverrides, lines) : undefined;
        const cashRows = cashPaymentRows(entitySet, source, headerOverrides);
        if (confirm && !bank) {
          let command = await conn.client.copyCommand(copySource);
          // Шапка копии из журнала: нулевую заглушку курса чиним, доказанное
          // противоречие KZT/KZT блокируем до записи.
          const journalFix = await ensureHeaderCurrency(conn, entitySet, command);
          if (journalFix.rateMismatch) throw new InputError(journalFix.rateMismatch);
          command = journalFix.payload;
          if (cashRows)
            cashCopyAmounts(source, cashRows, command, { headerOverrides, lines, preview: false });
          return createOrPreview(conn, entitySet, command, true, undefined, { verifiedContract: true });
        }
        const payload = { ...source };
        payload["Date"] = copyDate;
        if (bankRows?.length) {
          payload[cashPaymentSection] = patchBankPaymentRows(bankRows, lines);
        } else if (bank && Array.isArray(source[cashPaymentSection]) && source[cashPaymentSection].length) {
          delete payload[cashPaymentSection];
        } else if (cashRows?.length && lines?.length) {
          payload[cashPaymentSection] = applyLineOverrides(byLineNumber(cashRows), lines);
        } else if (lines?.length) {
          const section = pickSection(
            {
              goods: payload["Товары"] as unknown[] | undefined,
              services: payload["Услуги"] as unknown[] | undefined,
            },
            {
              operationKind: payload["ВидОперации"],
            },
          );
          const rows = sectionRows(payload, section);
          if (rows.length === 0) return fail(`В документе нет строк табличной части «${section}».`);
          const patched = applyLineOverrides(byLineNumber(rows), lines);
          payload[section] = patched;
          const total = totalFromRows(patched);
          // Вторая ТЧ копируется как есть, но в сумму документа входит.
          if (total !== undefined)
            payload["СуммаДокумента"] = roundMoney(
              total + rowsSum(sectionRows(payload, otherSection(section))),
            );
        }
        // Реквизиты шапки применяем последними — явное указание важнее пересчёта.
        const draft = { ...payload, ...headerOverrides };
        if (isBankVoucher(entitySet)) {
          // На другом дне старая банковская отметка не является фактом новой операции.
          // Явные значения (включая false и очистку) и точную копию сохраняем.
          const oldDay = String(source.Date ?? "").slice(0, 10);
          if (
            /^\d{4}-\d{2}-\d{2}$/.test(oldDay) &&
            oldDay !== "0001-01-01" &&
            oldDay !== copyDate.slice(0, 10)
          ) {
            for (const key of ["Оплачено", "ДатаВыписки"])
              if (!Object.hasOwn(headerOverrides, key)) delete draft[key];
          }
          applyStatementDate(entitySet, draft);
        }
        if (cashRows) cashCopyAmounts(source, cashRows, draft, { headerOverrides, lines });
        const bankNotes = bankRows
          ? await bankCopyAmounts(conn, entitySet, source, bankRows, draft, headerOverrides, lines)
          : undefined;
        const copy = { ...stripForCopy(draft, new Set(Object.keys(headerOverrides))), Posted: false };
        // Шапка копии: курс из проверенного договора (0/0 из образца чинится в 1/1),
        // доказанное противоречие KZT/KZT — причина до записи, а не молчаливая копия.
        const copyFix = await ensureHeaderCurrency(conn, entitySet, copy);
        const fixedCopy = copyFix.payload;
        const copyNotes = [
          ...(bankNotes ?? []),
          ...copyFix.notes,
          ...(copyFix.mismatch ? [copyFix.mismatch] : []),
        ];
        if (copyFix.rateMismatch) {
          if (!confirm)
            return ok({
              dryRun: true,
              ready: false,
              payload: fixedCopy,
              notes: [...copyNotes, copyFix.rateMismatch],
              questions: [copyFix.rateMismatch],
            });
          throw new InputError(copyFix.rateMismatch);
        }
        if (confirm) {
          let command = await conn.client.copyCommand(copySource);
          const cmdFix = await ensureHeaderCurrency(conn, entitySet, command);
          if (cmdFix.rateMismatch) throw new InputError(cmdFix.rateMismatch);
          command = cmdFix.payload;
          const expected = await withOperationMarker(conn, entitySet, { ...fixedCopy, Date: command.Date });
          if (
            commandDifferences(entitySet, expected, command, metadata).length ||
            commandDifferences(entitySet, command, expected, metadata).length
          )
            throw new InputError(
              "Суммы или реквизиты согласованной копии банковского документа изменились. Выполните новый предпросмотр.",
            );
          return createOrPreview(conn, entitySet, command, true, copyNotes, { verifiedContract: true });
        }
        return createOrPreview(conn, entitySet, fixedCopy, false, copyNotes, {
          copySource,
        });
      }),
  );

  server.registerTool(
    "write.counterparty.create_bank_account",
    {
      title: "Создать банковский счёт (контрагент или организация)",
      description:
        "Заводит расчётный счёт в справочнике «Банковские счета»: банк по БИК + номер счёта. " +
        "Владелец — контрагент (по умолчанию) или организация (ownerKind=organization). " +
        "Можно сделать счёт основным (ОсновнойБанковскийСчет_Key у владельца). " +
        "По умолчанию dry-run; создание — при confirm=true. " +
        "Валюта: код/название; в казахстанской базе без указания — тенге (398).",
      inputSchema: counterpartyCreateBankAccountInput,
      outputSchema: createResultSchema,
    },
    ({ database, ownerRef, ownerKind, accountNumber: rawNumber, bik, currency, label, makeMain, confirm }) =>
      guard("write.counterparty.create_bank_account", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, CATALOGS.bankAccounts, "Справочник «Банковские счета»");
        const accountNumber = compactIdentifier(rawNumber);
        if (!accountNumber) throw new InputError("Укажите номер банковского счёта.");
        const bank = await resolveBankByBik(conn, bik);
        const cur = currency
          ? await resolveCurrency(conn, currency)
          : {
              ref:
                (await tengeRef(conn)) ??
                (await resolveCatalogItem(conn, CATALOGS.currencies, "Справочник «Валюты»", "398")).ref,
            };
        const forOrg = ownerKind === "organization";
        const payload = clean({
          Description: label ?? accountNumber,
          Owner: ownerRef,
          Owner_Type: forOrg ? ORGANIZATION_TYPE : COUNTERPARTY_TYPE,
          НомерСчета: accountNumber,
          Банк_Key: bank.ref,
          ВалютаДенежныхСредств_Key: cur.ref,
        });
        if (confirm || checkingPreview()) {
          const matches = await otherCardsByIdentifier(conn, set, "НомерСчета", accountNumber, [
            "Owner",
            "Owner_Type",
            "Банк_Key",
            "ВалютаДенежныхСредств_Key",
          ]);
          if (matches.length > 1)
            throw new InputError("В 1С несколько карточек с этим номером счёта. Сверьте их до записи.");
          const row = matches[0];
          if (row) {
            if (
              !row.Ref_Key ||
              ["Owner", "Owner_Type", "Банк_Key", "ВалютаДенежныхСредств_Key"].some(
                (key) => !sameRef(row[key], payload[key]),
              )
            )
              throw new InputError(
                "Этот номер счёта уже есть в 1С с другими реквизитами владельца, банка или валюты. Обновите план.",
              );
            throw new InputError(
              `Счёт ${accountNumber} уже открыт у этого владельца в той же валюте и банке. Используйте существующую карточку ${row.Ref_Key}.`,
            );
          }
        }
        return createSubordinate(
          conn,
          set,
          payload,
          confirm,
          makeMain
            ? {
                ownerSet: forOrg
                  ? await resolveSet(conn, CATALOGS.organizations, "Организации")
                  : await resolveSet(conn, CATALOGS.counterparties, "Контрагенты"),
                ownerRef,
                field: "ОсновнойБанковскийСчет_Key",
              }
            : undefined,
        );
      }),
  );

  server.registerTool(
    "write.counterparty.create_contact_person",
    {
      title: "Создать контактное лицо (директор и т.п.)",
      description:
        "Заводит контактное лицо контрагента (директор, бухгалтер, менеджер): ФИО + должность. " +
        "Можно сделать основным контактным лицом. По умолчанию dry-run; создание — при confirm=true.",
      inputSchema: counterpartyCreateContactPersonInput,
      outputSchema: createResultSchema,
    },
    ({ database, ownerRef, name, lastName, firstName, position, makeMain, confirm }) =>
      guard("write.counterparty.create_contact_person", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, ["Catalog_КонтактныеЛица"], "Справочник «Контактные лица»");
        await checkNewCatalogName(conn, set, [name], {
          fullName: false,
          filter: cmp("ОбъектВладелец", "eq", "cast(" + odataGuid(ownerRef) + ", 'Catalog_Контрагенты')"),
          select: ["DeletionMark"],
          accept: (r) => r.DeletionMark !== true,
        });
        const payload = clean({
          Description: name,
          Фамилия: lastName,
          Имя: firstName,
          Должность: position,
          ОбъектВладелец: ownerRef,
          ОбъектВладелец_Type: COUNTERPARTY_TYPE,
        });
        return createSubordinate(
          conn,
          set,
          payload,
          confirm,
          makeMain
            ? {
                ownerSet: await resolveSet(conn, CATALOGS.counterparties, "Контрагенты"),
                ownerRef,
                field: "ОсновноеКонтактноеЛицо_Key",
              }
            : undefined,
        );
      }),
  );

  server.registerTool(
    "write.entity.create_folder",
    {
      title: "Создать папку (группу) справочника",
      description:
        "Создаёт папку/группу в иерархическом справочнике 1С (по умолчанию — Контрагенты). " +
        "Опционально вкладывает в родительскую папку (parent — имя папки или Ref_Key). " +
        "В 1С «папки» = группы справочника; отдельных тегов в типовой Бухгалтерии нет. dry-run/confirm.",
      inputSchema: entityCreateFolderInput,
      outputSchema: createResultSchema,
    },
    ({ database, entitySet, name, parent, confirm }) =>
      guard("write.entity.create_folder", async () => {
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        const parentRef = await folderRefOf(conn, entitySet, parent);
        await checkNewCatalogName(conn, entitySet, [name], {
          fullName: false,
          filter: and(
            cmp("IsFolder", "eq", "true"),
            parentRef ? cmp("Parent_Key", "eq", odataGuid(parentRef)) : undefined,
          ),
          select: ["Parent_Key", "DeletionMark"],
          accept: (r) =>
            r.DeletionMark !== true && sameRef(r.Parent_Key || EMPTY_REF, parentRef ?? EMPTY_REF),
        });
        const payload = clean({ Description: name, IsFolder: true, Parent_Key: parentRef });
        return createOrPreview(conn, entitySet, payload, confirm);
      }),
  );

  server.registerTool(
    "write.entity.move_to_folder",
    {
      title: "Переместить объект в папку",
      description:
        "Перемещает элемент справочника (напр. контрагента) в папку/группу — задаёт родителя (Parent_Key). " +
        "folder — имя папки или Ref_Key. По умолчанию справочник Контрагенты. dry-run/confirm.",
      inputSchema: entityMoveToFolderInput,
      outputSchema: patchResultSchema,
    },
    ({ database, entitySet, ref, folder, confirm }) =>
      guard("write.entity.move_to_folder", async () => {
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        const parentRef = await folderRefOf(conn, entitySet, folder);
        return patchOrPreview(conn, entitySet, ref, { Parent_Key: parentRef }, confirm);
      }),
  );
}

export const counterpartyCreateCounterpartyInput = {
  database: databaseField,
  name: z.string().min(1).describe("Наименование контрагента (Description)"),
  inn: z.string().optional().describe("БИН/ИИН — 12 цифр"),
  kbe: z.string().optional().describe("КБЕ — код бенефициара, две цифры (только Казахстан, напр. 17)"),
  fullName: z.string().optional().describe("Полное наименование"),
  legalType: z
    .enum(["ЮридическоеЛицо", "ФизическоеЛицо"])
    .optional()
    .describe("Юридическое или физическое лицо"),
  phone: z.string().optional().describe("Телефон (в контактную информацию)"),
  email: z.string().optional().describe("Email (в контактную информацию)"),
  address: z.string().optional().describe("Адрес текстом (в контактную информацию, юр. адрес)"),
  confirm: confirmField,
};

export const catalogCreateNomenclatureInput = {
  database: databaseField,
  name: z.string().min(1).describe("Наименование номенклатуры (Description)"),
  fullName: z.string().optional().describe("Полное наименование"),
  article: z.string().optional().describe("Артикул"),
  folder: z.string().optional().describe("Папка/группа — имя или Ref_Key (для размещения в группе)"),
  isService: z.boolean().default(false).describe("true — услуга (Услуга=true, вид «Услуга»), false — товар"),
  confirm: confirmField,
};

export const catalogCreateContractInput = {
  database: databaseField,
  organization: organizationField,
  counterpartyRef: z.string().describe("Ref_Key контрагента (владелец договора)"),
  kind: z
    .enum(CONTRACT_KINDS)
    .describe("Вид договора — ОБЯЗАТЕЛЬНО спросить у пользователя, не выбирать самому"),
  number: z.string().optional().describe("Номер договора (по умолчанию «б/н»)"),
  date: z.string().optional().describe("Дата договора YYYY-MM-DD (по умолчанию сегодня)"),
  name: z.string().optional().describe("Наименование договора (по умолчанию «Договор <номер>»)"),
  currency: z
    .string()
    .optional()
    .describe("Валюта взаиморасчётов — код (напр. 398/840) или название (KZT/USD)"),
  priceType: z
    .string()
    .optional()
    .describe("Тип цен — название или код (из справочника Типы цен номенклатуры)"),
  confirm: confirmField,
};

export const salesCreateInvoiceInput = {
  database: databaseField,
  organization: organizationField,
  counterpartyRef: z.string().describe("Ref_Key контрагента-покупателя"),
  contractRef: z
    .string()
    .optional()
    .describe(`Ref_Key договора (необязательно). Чтобы оставить договор пустым, передайте ${EMPTY_REF}.`),
  date: z.string().optional().describe("Дата документа YYYY-MM-DD (по умолчанию сегодня)"),
  sumIncludesVat: z.boolean().default(true).describe("Сумма включает НДС"),
  orgBankAccount: orgBankAccountField,
  // Счёт на оплату проводок не делает — счета учёта в его строках не нужны.
  lines: z.array(invoiceLine).min(1).describe("Позиции счёта"),
  confirm: confirmField,
};

export const counterpartyUpdateCounterpartyInput = {
  database: databaseField,
  ref: z.string().describe("Ref_Key контрагента"),
  name: z.string().optional().describe("Новое наименование (Description)"),
  inn: z.string().optional().describe("БИН/ИИН — 12 цифр"),
  kbe: z.string().optional().describe("КБЕ — код бенефициара, две цифры (только Казахстан, напр. 17)"),
  fullName: z.string().optional().describe("Полное наименование"),
  phone: z.string().optional().describe("Телефон (контактная информация)"),
  email: z.string().optional().describe("Email (контактная информация)"),
  address: z.string().optional().describe("Адрес текстом (юр. адрес)"),
  confirm: confirmField,
};

export const catalogUpdateNomenclatureInput = {
  database: databaseField,
  ref: z.string().describe("Ref_Key номенклатуры"),
  name: z.string().optional().describe("Новое наименование (Description)"),
  fullName: z.string().optional().describe("Полное наименование"),
  article: z.string().optional().describe("Артикул"),
  confirm: confirmField,
};

export const documentCopyDocumentInput = {
  database: databaseField,
  entitySet: z
    .string()
    .describe("Имя документа, напр. Document_СчетНаОплатуПокупателю (префикс Document_ можно опустить)"),
  ref: z.string().describe("Ref_Key документа-образца (GUID)"),
  date: z.string().optional().describe("Дата копии YYYY-MM-DD (по умолчанию сегодня)"),
  fields: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .optional()
    .describe(
      'Реквизиты шапки, которые надо изменить: { техническоеИмя: значение }, напр. {"Комментарий":"..."}',
    ),
  lines: z
    .array(
      z.object({
        lineNumber: z.number().int().positive().describe("Номер строки (с 1)"),
        fields: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .describe(
            'Поля строки: { техническоеИмя: значение }, напр. {"Количество":4.3,"Сумма":10750,"Содержание":"..."}',
          ),
      }),
    )
    .optional()
    .describe("Правки строк табличной части по номеру (остальные строки копируются как есть)"),
  changes: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .optional()
    .describe(
      'Правки копии одним объектом: {"Date":"ГГГГ-ММ-ДД", техническоеИмя: значение} — Date идёт в дату, ' +
        "остальное — в реквизиты шапки (как fields; fields важнее)",
    ),
  confirm: confirmField,
};

export const counterpartyCreateBankAccountInput = {
  database: databaseField,
  ownerRef: z.string().describe("Ref_Key владельца счёта (контрагент или организация)"),
  ownerKind: z
    .enum(["counterparty", "organization"])
    .default("counterparty")
    .describe("Тип владельца: counterparty (Catalog_Контрагенты) или organization (Catalog_Организации)"),
  accountNumber: z.string().min(1).describe("Номер расчётного счёта"),
  bik: z.string().min(1).describe("БИК банка (ищется в справочнике «Банки»)"),
  currency: z.string().optional().describe("Валюта (код/название; по умолчанию 398/KZT)"),
  label: z.string().optional().describe("Наименование счёта (по умолчанию — номер счёта)"),
  makeMain: z.boolean().default(false).describe("Сделать основным банковским счётом владельца"),
  confirm: confirmField,
};

export const counterpartyCreateContactPersonInput = {
  database: databaseField,
  ownerRef: z.string().describe("Ref_Key контрагента"),
  name: z.string().min(1).describe("ФИО (наименование контактного лица)"),
  lastName: z.string().optional().describe("Фамилия"),
  firstName: z.string().optional().describe("Имя"),
  position: z.string().optional().describe("Должность (напр. «Директор»)"),
  makeMain: z.boolean().default(false).describe("Сделать основным контактным лицом контрагента"),
  confirm: confirmField,
};

export const entityCreateFolderInput = {
  database: databaseField,
  entitySet: z
    .string()
    .default("Catalog_Контрагенты")
    .describe("Иерархический справочник (по умолчанию Catalog_Контрагенты)"),
  name: z.string().min(1).describe("Название папки"),
  parent: z.string().optional().describe("Родительская папка — имя или Ref_Key (для вложенности)"),
  confirm: confirmField,
};

export const entityMoveToFolderInput = {
  database: databaseField,
  entitySet: z
    .string()
    .default("Catalog_Контрагенты")
    .describe("Справочник (по умолчанию Catalog_Контрагенты)"),
  ref: z.string().describe("Ref_Key перемещаемого элемента"),
  folder: z.string().describe("Папка назначения — имя или Ref_Key"),
  confirm: confirmField,
};
