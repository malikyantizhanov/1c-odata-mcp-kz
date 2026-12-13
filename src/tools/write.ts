import { checkNewCatalogName } from "../odata/catalog-names.js";
import { sameRef } from "../odata/guid.js";
import { checkingPreview, stageExecution, wrapExecution } from "../odata/write-operation-context.js";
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
import { CATALOGS, DOCUMENTS, resolveEntity } from "../config/mapping.js";
import { resolveOrgOrDefault } from "../odata/orgs.js";
import { ensurePublished, requireEntity } from "../odata/publication.js";
import { accountsByCode, nomenclatureAccounts, type NomAccounts } from "../odata/accounting.js";
import { KZ_FLOW_BY_SET, kzFlowPostingWarnings } from "./kz-flow.js";
import {
  contactKindsForCounterparties,
  resolveBankByBik,
  resolveAdditionalProperty,
  type ContactKinds,
} from "../odata/refdata.js";
import {
  contractActiveOn,
  contractOption,
  counterpartyContracts,
  matchContracts,
  pickLikelyContract,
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
import { currentWriteOperationId, fingerprintWriteInput } from "../odata/write-operation-context.js";
import {
  byLineNumber,
  type CreationCheck,
  normalizeEntity,
  patchValues,
  verifiedWrite,
  verifyObservation,
  WriteReview,
} from "../odata/write-verification.js";
import { entityTag, receiptFingerprint } from "./import-state.js";
import { InputError } from "../errors.js";
import { kzContactApply, kzContactPlan, kzContactPreview, type KzContactInput } from "./contact-info-kz.js";
import {
  isKazakhstan,
  KZ_DOCUMENTS,
  kzCounterpartyPayload,
  kzPostingWarnings,
  kzInvoiceRows,
  KZ_VAT_RATES,
  tengeRef,
  unitRef,
} from "./write-kz.js";
import { ODataError, htmlText } from "../odata/errors.js";
import { resolveCurrency } from "./currency-kz.js";
import { getDocumentMovements } from "../odata/movements.js";
import { getDocumentPostings } from "./registers.js";
import { PAYROLL_SUM_SETS, payrollPostRefusal } from "./payroll-sums.js";
import { buildPreviewView, documentCard, readDocumentCard } from "./preview-view.js";
import { findDocumentByNumber } from "./print.js";
import { notWritableMessage } from "../write-status.js";
import { docDate, kzNow } from "../odata/kz-time.js";

/** Тип ссылки на номенклатуру в табличной части (полиморфная ссылка 1С). */
const NOMENCLATURE_TYPE = "StandardODATA.Catalog_Номенклатура";
const COUNTERPARTY_TYPE = "StandardODATA.Catalog_Контрагенты";
const ORGANIZATION_TYPE = "StandardODATA.Catalog_Организации";
/** Платёжки, которые 1С (KZ) проводит только с «Оплачено» — для подсказки post_document. */
const PAYMENT_ORDER_SETS = new Set([
  "Document_ПлатежноеПоручениеИсходящее",
  "Document_ПлатежноеПоручениеВходящее",
]);

/** Строит строки табличной части «КонтактнаяИнформация» из телефона/email/адреса. */
function buildContactRows(
  kinds: ContactKinds,
  data: { phone?: string | undefined; email?: string | undefined; address?: string | undefined },
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  if (data.phone && kinds.phone)
    rows.push({
      Тип: kinds.phone.тип,
      Вид_Key: kinds.phone.key,
      Представление: data.phone,
      НомерТелефона: data.phone,
    });
  if (data.email && kinds.email)
    rows.push({
      Тип: kinds.email.тип,
      Вид_Key: kinds.email.key,
      Представление: data.email,
      АдресЭП: data.email,
    });
  if (data.address && kinds.address)
    rows.push({ Тип: kinds.address.тип, Вид_Key: kinds.address.key, Представление: data.address });
  return rows.map((r, i) => ({ LineNumber: i + 1, ...r }));
}

/** Дополнительные поля карточки контрагента: контактная информация + ОГРН (доп.реквизит). */
async function counterpartyExtras(
  conn: Connection,
  data: {
    phone?: string | undefined;
    email?: string | undefined;
    address?: string | undefined;
    ogrn?: string | undefined;
  },
): Promise<{ fields: Record<string, unknown>; notes: string[] }> {
  const fields: Record<string, unknown> = {};
  const notes: string[] = [];
  if (data.phone || data.email || data.address) {
    const kinds = await contactKindsForCounterparties(conn);
    const rows = buildContactRows(kinds, data);
    if (rows.length) fields["КонтактнаяИнформация"] = rows;
    if (data.phone && !kinds.phone) notes.push("Вид «Телефон» не найден — телефон не записан.");
    if (data.email && !kinds.email) notes.push("Вид «Email» не найден — email не записан.");
    if (data.address && !kinds.address) notes.push("Вид «Адрес» не найден — адрес не записан.");
  }
  if (data.ogrn) {
    const prop = await resolveAdditionalProperty(conn, "ОГРН");
    if (prop)
      fields["ДополнительныеРеквизиты"] = [{ LineNumber: 1, Свойство_Key: prop, Значение: data.ogrn }];
    else
      notes.push(
        "ОГРН не записан: в этой базе нет дополнительного реквизита «ОГРН» для контрагентов. Заведите его в 1С (Администрирование → Дополнительные реквизиты), либо вносите ОГРН вручную.",
      );
  }
  return { fields, notes };
}

/** Виды договоров (Enum_ВидыДоговоровКонтрагентов). */
const CONTRACT_KINDS = ["СПокупателем", "СПоставщиком", "Прочее", "СКомиссионером", "СКомитентом"] as const;

/** Ставки НДС (Enum_СтавкиНДС), подмножество ходовых. */
const RU_VAT_RATES = ["БезНДС", "НДС0", "НДС5", "НДС7", "НДС10", "НДС20", "НДС22"] as const;
/** Российские ставки — значения перечисления; казахстанские — наименования справочника «Ставки НДС». */
const VAT_RATES = [...RU_VAT_RATES, ...KZ_VAT_RATES] as const;

/** Ставка для российской базы: казахстанская («16%») сюда не подходит — говорим об этом, а не шлём в 1С. */
function ruVatRate(rate: string): string {
  if ((RU_VAT_RATES as readonly string[]).includes(rate)) return rate;
  throw new InputError(`Ставка «${rate}» — для казахстанской базы. В этой базе: ${RU_VAT_RATES.join(", ")}.`);
}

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

/** Резолвит склад по названию; если не задан и склад один — берёт его; иначе undefined. */
async function resolveWarehouse(conn: Connection, name: string | undefined): Promise<string | undefined> {
  const set = resolveEntity(CATALOGS.warehouses, await conn.available());
  if (!set) return undefined;
  if (name) {
    const { rows } = await fetchAll(
      conn.client,
      set,
      { filter: contains("Description", name), select: ["Ref_Key", "Description"] },
      5,
      5,
    );
    const first = rows[0];
    if (!first) throw new InputError(`Склад "${name}" не найден (см. list_entities / справочник Склады).`);
    return String(first["Ref_Key"]);
  }
  const { rows } = await fetchAll(conn.client, set, { select: ["Ref_Key"] }, 2, 2);
  return rows.length === 1 ? String((rows[0] as ODataEntity)["Ref_Key"]) : undefined;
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

export interface GoodsLine {
  nomenclatureRef: string;
  quantity: number;
  price: number;
  vatRate: string;
  /** Содержание строки — печатается в счёте/УПД (для услуг обязательно по смыслу). */
  content?: string | undefined;
  /** Счёт доходов: код плана счетов («90.01.2») или готовый Ref_Key. */
  incomeAccount?: string | undefined;
  /** Счёт расходов/себестоимости: код («90.02.2») или Ref_Key. */
  expenseAccount?: string | undefined;
  /** Исходная строка документа (при правке существующего) — чтобы не терять её поля. */
  source?: Record<string, unknown> | undefined;
}
type LineAccountsFor = (line: GoodsLine) => Record<string, string>;

/** Счета в строке не заполняются (счёт поставщика, счёт покупателю — проводок нет). */
const noAccounts: LineAccountsFor = () => ({});

/** Округление денег до копеек — суммы складываем только через него. */
const roundMoney = (n: number): number => Math.round(n * 100) / 100;
const lineSum = (l: GoodsLine): number => roundMoney(l.quantity * l.price);
const rowsTotal = (rows: Array<Record<string, unknown>>): number =>
  Math.round(rows.reduce((s, r) => s + (r["Сумма"] as number), 0) * 100) / 100;

/**
 * Поля исходной строки, которые НЕ переносим: считаем заново (иначе после смены
 * количества/цены останется старая сумма НДС) либо это служебная ссылка.
 */
const NOT_CARRIED_ROW_FIELDS = ["LineNumber", "Сумма", "СуммаНДС", "СуммаСНДС", "Ref_Key"] as const;

/**
 * Слагаемые суммы НДС строки не изменились — значит прежняя сумма налога верна.
 * Пересчитать её мы не можем: формула зависит от СуммаВключаетНДС документа и
 * процента ставки, и угадывать тут нельзя. Но и терять нельзя — иначе у документа
 * с НДС строка уезжает в 1С с нулевым налогом.
 */
function vatInputsUnchanged(l: GoodsLine): boolean {
  const s = l.source;
  if (!s) return false;
  return (
    Number(s["Количество"]) === l.quantity &&
    Number(s["Цена"]) === l.price &&
    String(s["СтавкаНДС"] ?? "БезНДС") === l.vatRate &&
    // Сумму строки мы считаем как количество×цену. Если в исходной строке она была
    // другой (ручная скидка в 1С), то и прежний налог посчитан не от нашей суммы.
    Number(s["Сумма"]) === lineSum(l)
  );
}

/**
 * Прочие поля исходной строки (номенклатурная группа, ГТД, страна происхождения,
 * субконто) — переносим как есть: мы ими не управляем, но терять их нельзя.
 * СуммаНДС переносится только при неизменных количестве/цене/ставке.
 */
export function carriedRowFields(l: GoodsLine): Record<string, unknown> {
  if (!l.source) return {};
  const out: Record<string, unknown> = { ...l.source };
  for (const f of NOT_CARRIED_ROW_FIELDS) delete out[f];
  if (vatInputsUnchanged(l)) out["СуммаНДС"] = l.source["СуммаНДС"];
  return out;
}

/** Строки табличной части «Товары»/«Услуги» для поступления/реализации (Номенклатура_Key + счета). */
export function buildGoodsRows(
  lines: GoodsLine[],
  lineAccountsFor: LineAccountsFor,
): Array<Record<string, unknown>> {
  return lines.map((l, i) =>
    clean({
      ...carriedRowFields(l),
      LineNumber: i + 1,
      Номенклатура_Key: l.nomenclatureRef,
      // Только когда задано: иначе затёрли бы содержание, перенесённое из исходной строки.
      ...(l.content === undefined ? {} : { Содержание: l.content }),
      Количество: l.quantity,
      Цена: l.price,
      Сумма: lineSum(l),
      СтавкаНДС: ruVatRate(l.vatRate),
      ...lineAccountsFor(l),
    }),
  );
}

/** Строки «Товары» для счёта покупателю (полиморфная ссылка Номенклатура+_Type). */
export function buildInvoiceRows(lines: GoodsLine[]): Array<Record<string, unknown>> {
  return lines.map((l, i) =>
    clean({
      ...carriedRowFields(l),
      LineNumber: i + 1,
      Номенклатура: l.nomenclatureRef,
      Номенклатура_Type: NOMENCLATURE_TYPE,
      // Только когда задано: иначе затёрли бы содержание, перенесённое из исходной строки.
      ...(l.content === undefined ? {} : { Содержание: l.content }),
      Количество: l.quantity,
      Цена: l.price,
      Сумма: lineSum(l),
      СтавкаНДС: ruVatRate(l.vatRate),
    }),
  );
}

/** Строит и создаёт/предпросматривает товарный документ (поступление/реализация). */
async function createGoodsDoc(
  conn: Connection,
  entitySet: string,
  p: {
    orgKey: string;
    counterpartyRef: string;
    contractRef?: string | undefined;
    warehouseKey?: string | undefined;
    date?: string | undefined;
    sumIncludesVat: boolean;
    lines: GoodsLine[];
    settlement?: string | undefined; // СчетУчетаРасчетовСКонтрагентом_Key (шапка)
    bankAccountKey?: string | undefined; // БанковскийСчетОрганизации_Key (есть у реализации)
    lineAccountsFor: LineAccountsFor; // счета строки
  },
  confirm: boolean,
) {
  const rows = buildGoodsRows(p.lines, p.lineAccountsFor);
  const payload = clean({
    Date: docDate(p.date),
    Posted: false,
    Организация_Key: p.orgKey,
    Контрагент_Key: p.counterpartyRef,
    ДоговорКонтрагента_Key: p.contractRef,
    Склад_Key: p.warehouseKey,
    СчетУчетаРасчетовСКонтрагентом_Key: p.settlement,
    БанковскийСчетОрганизации_Key: p.bankAccountKey,
    СуммаВключаетНДС: p.sumIncludesVat,
    СуммаДокумента: rowsTotal(rows),
    Товары: rows,
  });
  return createOrPreview(conn, entitySet, payload, confirm);
}

/** Первый найденный Ref среди кодов-кандидатов. */
function pickAccount(map: Map<string, string>, ...codes: string[]): string | undefined {
  for (const c of codes) {
    const r = map.get(c);
    if (r) return r;
  }
  return undefined;
}

/**
 * Резолвит счета учёта по каждой номенклатуре: сперва из регистра «Счета учёта
 * номенклатуры», недостающее добивает дефолтами по кодам плана счетов.
 */
async function resolveLineAccounts(
  conn: Connection,
  orgKey: string,
  nomRefs: string[],
  defaults: NomAccounts,
): Promise<Map<string, NomAccounts>> {
  const map = new Map<string, NomAccounts>();
  for (const ref of new Set(nomRefs)) {
    const reg = await nomenclatureAccounts(conn, orgKey, ref);
    map.set(ref, {
      goods: reg?.goods ?? defaults.goods,
      incomingVat: reg?.incomingVat ?? defaults.incomingVat,
      outgoingVat: reg?.outgoingVat ?? defaults.outgoingVat,
      income: reg?.income ?? defaults.income,
      expense: reg?.expense ?? defaults.expense,
    });
  }
  return map;
}

/**
 * Делит заданные пользователем счета на готовые ссылки (GUID — берём как есть,
 * нормализуя фигурные скобки) и коды плана счетов, которые надо найти в базе.
 * Ключ карты и элементы codes — исходное значение после trim.
 */
export function splitAccountRefs(values: Array<string | undefined>): {
  refs: Map<string, string>;
  codes: string[];
} {
  const refs = new Map<string, string>();
  const codes = new Set<string>();
  for (const v of values) {
    const t = v?.trim();
    if (!t) continue;
    if (GUID_RE.test(t)) refs.set(t, t.replace(/[{}]/g, ""));
    else codes.add(t);
  }
  return { refs, codes: [...codes] };
}

/**
 * Резолвит заданные пользователем счета: код плана счетов («90.01.2») → Ref_Key,
 * готовый GUID — как есть. Все коды одним запросом; ключ карты — исходная строка
 * после trim. Неизвестный код — ошибка, чтобы не записать документ «мимо» счёта.
 */
async function resolveAccountOverrides(
  conn: Connection,
  values: Array<string | undefined>,
): Promise<Map<string, string>> {
  const { refs, codes } = splitAccountRefs(values);
  if (codes.length === 0) return refs;
  const found = await accountsByCode(conn, codes);
  for (const c of codes) {
    const ref = found.get(c);
    if (!ref)
      throw new InputError(
        `Счёт «${c}» не найден в плане счетов «Хозрасчётный». Укажите код точно как в 1С (напр. 90.01.2) или Ref_Key счёта.`,
      );
    refs.set(c, ref);
  }
  return refs;
}

/** Счета учёта, заданные на уровне документа (применяются ко всем строкам). */
interface DocAccounts {
  income?: string | undefined;
  expense?: string | undefined;
}

/**
 * Готовит счета учёта для товарного документа: счёт расчётов (шапка) и функцию
 * счетов строки по номенклатуре. kind различает поступление (Дт 41 Кт 60) и
 * реализацию (Дт 62 Кт 90, Дт 90 Кт 41). Приоритет счетов доходов/расходов:
 * строка → документ → регистр «Счета учёта номенклатуры» → коды по умолчанию.
 */
async function goodsAccounts(
  conn: Connection,
  orgKey: string,
  lines: GoodsLine[],
  kind: "purchase" | "shipment" | "service",
  docAccounts?: DocAccounts,
): Promise<{ settlement?: string | undefined; lineAccountsFor: LineAccountsFor }> {
  const nomRefs = lines.map((l) => l.nomenclatureRef);
  if (kind === "purchase") {
    const codes = await accountsByCode(conn, ["41.01", "41", "60.01", "60", "19.03", "19"]);
    const defaults: NomAccounts = {
      goods: pickAccount(codes, "41.01", "41"),
      incomingVat: pickAccount(codes, "19.03", "19"),
    };
    const accMap = await resolveLineAccounts(conn, orgKey, nomRefs, defaults);
    return {
      settlement: pickAccount(codes, "60.01", "60"),
      lineAccountsFor: (l) => {
        const a = accMap.get(l.nomenclatureRef);
        return clean({
          СчетУчета_Key: a?.goods,
          ...(l.vatRate !== "БезНДС" ? { СчетУчетаНДС_Key: a?.incomingVat } : {}),
        }) as Record<string, string>;
      },
    };
  }
  // shipment (товары) и service (услуги) — продажа: Дт 62 Кт 90, у товаров ещё Дт 90 Кт 41.
  const codes = await accountsByCode(conn, [
    "41.01",
    "41",
    "62.01",
    "62",
    "90.01.1",
    "90.01",
    "90.02.1",
    "90.02",
    "90.03",
  ]);
  const defaults: NomAccounts = {
    goods: pickAccount(codes, "41.01", "41"),
    income: pickAccount(codes, "90.01.1", "90.01"),
    expense: pickAccount(codes, "90.02.1", "90.02"),
    outgoingVat: pickAccount(codes, "90.03"),
  };
  const accMap = await resolveLineAccounts(conn, orgKey, nomRefs, defaults);
  // Переопределения (коды/GUID) резолвим одним запросом на весь документ.
  const overrides = await resolveAccountOverrides(conn, [
    docAccounts?.income,
    docAccounts?.expense,
    ...lines.flatMap((l) => [l.incomeAccount, l.expenseAccount]),
  ]);
  const ref = (v: string | undefined): string | undefined => overrides.get(v?.trim() ?? "");
  const docIncome = ref(docAccounts?.income);
  const docExpense = ref(docAccounts?.expense);
  return {
    settlement: pickAccount(codes, "62.01", "62"),
    lineAccountsFor: (l) => {
      const a = accMap.get(l.nomenclatureRef);
      const vatField = l.vatRate !== "БезНДС" ? { СчетУчетаНДСПоРеализации_Key: a?.outgoingVat } : {};
      // Услуги — без счёта учёта 41 (нет склада); товары — со счётом учёта.
      const goods = kind === "service" ? {} : { СчетУчета_Key: a?.goods };
      return clean({
        ...goods,
        СчетДоходов_Key: ref(l.incomeAccount) ?? docIncome ?? a?.income,
        СчетРасходов_Key: ref(l.expenseAccount) ?? docExpense ?? a?.expense,
        ...vatField,
      }) as Record<string, string>;
    },
  };
}

/**
 * Счёт учёта товаров (41.01) на строку — для складских документов без расчётов
 * с контрагентом (перемещение/оприходование/списание/инвентаризация).
 */
async function goodsOnlyAccounts(
  conn: Connection,
  orgKey: string,
  lines: GoodsLine[],
): Promise<(nomRef: string) => Record<string, string>> {
  const codes = await accountsByCode(conn, ["41.01", "41"]);
  const defaults: NomAccounts = { goods: pickAccount(codes, "41.01", "41") };
  const accMap = await resolveLineAccounts(
    conn,
    orgKey,
    lines.map((l) => l.nomenclatureRef),
    defaults,
  );
  return (nomRef) => clean({ СчетУчета_Key: accMap.get(nomRef)?.goods }) as Record<string, string>;
}

const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
/** Непустая ссылка строкой; пустой GUID и пустая строка → undefined. */
const refOrUndefined = (v: unknown): string | undefined => {
  const s = typeof v === "string" ? v.replace(/[{}']/g, "") : "";
  return s && s !== EMPTY_GUID ? s : undefined;
};

/**
 * Разбирает строку ТЧ документа в GoodsLine, сохраняя исходную строку в source:
 * при пересборке ТЧ (add/remove/update_document_lines) содержание, счета и прочие
 * поля строки должны пережить правку, а не обнулиться.
 */
export function lineFromRow(r: Record<string, unknown>): GoodsLine {
  return {
    nomenclatureRef: String(r["Номенклатура_Key"] ?? r["Номенклатура"] ?? ""),
    quantity: Number(r["Количество"] ?? 0),
    price: Number(r["Цена"] ?? 0),
    vatRate: String(r["СтавкаНДС"] ?? "БезНДС"),
    content: (r["Содержание"] as string) || undefined,
    incomeAccount: refOrUndefined(r["СчетДоходов_Key"]),
    expenseAccount: refOrUndefined(r["СчетРасходов_Key"]),
    source: r,
  };
}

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
  hints: { servicesAct: boolean; operationKind?: unknown },
): Section {
  if (doc.services?.length) return "Услуги";
  if (doc.goods?.length) return "Товары";
  if (hints.servicesAct) return "Услуги";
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

/**
 * Читает документ: организация, проведён ли, заполненная ТЧ и её строки.
 * otherTotal — сумма ВТОРОЙ табличной части: её мы не трогаем, но в
 * СуммаДокумента она входит (у реализации бывают заполнены и «Товары», и «Услуги»).
 */
async function getDocInfo(
  conn: Connection,
  entitySet: string,
  guid: string,
): Promise<{
  orgKey: string;
  posted: boolean;
  snapshot: ODataEntity;
  section: Section;
  otherTotal: number;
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
      servicesAct: (DOCUMENTS.servicesAct as readonly string[]).includes(entitySet),
      operationKind: doc["ВидОперации"],
    },
  );
  return {
    orgKey: String(doc["Организация_Key"] ?? ""),
    posted: doc["Posted"] === true,
    snapshot: doc,
    section,
    otherTotal: rowsSum(sectionRows(doc, otherSection(section))),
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
export function stripForCopy(entity: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entity)) {
    if (key.startsWith("odata.") || key.includes("@")) continue;
    if ((NOT_COPIED_DOC_FIELDS as readonly string[]).includes(key)) continue;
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

/** Читает документ-основание счёта-фактуры: организация, контрагент, договор, суммы, НДС. */
async function invoiceBasis(
  conn: Connection,
  entitySet: string,
  ref: string,
): Promise<{ org: string; counterparty: string; contract?: string; total: number; vat: number }> {
  const guid = ref.replace(/[{}']/g, "");
  const doc = await conn.client.getEntity(`${entitySet}(guid'${guid}')${buildQuery({})}`);
  // НДС собираем по ОБЕИМ табличным частям: акт услуг (create_act) живёт в
  // «Услугах», и чтение одних «Товаров» давало счёт-фактуру с нулевым НДС.
  const rows = [...sectionRows(doc, "Товары"), ...sectionRows(doc, "Услуги")];
  const vat = Math.round(rows.reduce((s, r) => s + Number(r["СуммаНДС"] ?? 0), 0) * 100) / 100;
  return {
    org: String(doc["Организация_Key"] ?? ""),
    counterparty: String(doc["Контрагент_Key"] ?? doc["Контрагент"] ?? ""),
    contract: (doc["ДоговорКонтрагента_Key"] as string) || undefined,
    total: Number(doc["СуммаДокумента"] ?? 0),
    vat,
  };
}

/**
 * Собирает строки табличной части под тип документа (счёт/поступление/реализация/акт).
 * section — куда пойдут строки: для «Услуг» счёт учёта 41 не ставится (склада нет).
 */
async function buildSectionRows(
  conn: Connection,
  entitySet: string,
  orgKey: string,
  lines: GoodsLine[],
  section: Section,
  kept: ODataEntity[] = [],
): Promise<{ rows: Array<Record<string, unknown>>; total: number } | undefined> {
  // Сохранённые строки не пересчитываем. В них могут быть ручные скидки, НДС и свои счета.
  const finish = (added: ODataEntity[]) => {
    const rows = [...kept, ...added].map(rawRowForPatch);
    return { rows, total: rowsSum(rows) };
  };
  const inList = (arr: readonly string[]): boolean => arr.includes(entitySet);
  if (inList(DOCUMENTS.customerInvoice)) {
    const rows = buildInvoiceRows(lines);
    return finish(rows);
  }
  if (inList(DOCUMENTS.servicesAct)) {
    if (!lines.length) return finish([]);
    const { lineAccountsFor } = await goodsAccounts(conn, orgKey, lines, "service");
    const rows = buildGoodsRows(lines, lineAccountsFor);
    return finish(rows);
  }
  // Реализация/поступление и возвраты: возврат покупателя считается как реализация
  // (Дт 90/62), возврат поставщику — как поступление (Дт 41/19).
  if (
    inList(DOCUMENTS.purchases) ||
    inList(DOCUMENTS.sales) ||
    inList(DOCUMENTS.returnFromCustomer) ||
    inList(DOCUMENTS.returnToSupplier)
  ) {
    const sale = inList(DOCUMENTS.sales) || inList(DOCUMENTS.returnFromCustomer);
    const kind = sale ? (section === "Услуги" ? "service" : "shipment") : "purchase";
    if (!lines.length) return finish([]);
    const { lineAccountsFor } = await goodsAccounts(conn, orgKey, lines, kind);
    const rows = buildGoodsRows(lines, lineAccountsFor);
    return finish(rows);
  }
  if (inList(DOCUMENTS.surplus) || inList(DOCUMENTS.writeoff) || inList(DOCUMENTS.transfer)) {
    if (!lines.length) return finish([]);
    const lineAcc = await goodsOnlyAccounts(conn, orgKey, lines);
    const withSum = !inList(DOCUMENTS.transfer); // у перемещения в ТЧ нет суммы
    const rows = lines.map((l, i) =>
      clean({
        ...carriedRowFields(l),
        LineNumber: i + 1,
        Номенклатура_Key: l.nomenclatureRef,
        ...(l.content === undefined ? {} : { Содержание: l.content }),
        Количество: l.quantity,
        Цена: l.price,
        ...(withSum ? { Сумма: lineSum(l) } : {}),
        ...lineAcc(l.nomenclatureRef),
      }),
    );
    return finish(rows);
  }
  return undefined;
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

/** Валюта документа по умолчанию: код 643 (рубль), иначе — единственная в справочнике. */
async function resolveDefaultCurrency(conn: Connection): Promise<string | undefined> {
  const set = resolveEntity(CATALOGS.currencies, await conn.available());
  if (!set) return undefined;
  try {
    const byCode = await fetchAll(
      conn.client,
      set,
      { filter: cmp("Code", "eq", odataString("643")), select: ["Ref_Key"] },
      2,
      2,
    );
    if (byCode.rows[0]) return String(byCode.rows[0]["Ref_Key"]);
    const all = await fetchAll(conn.client, set, { select: ["Ref_Key"] }, 2, 2);
    return all.rows.length === 1 ? String((all.rows[0] as ODataEntity)["Ref_Key"]) : undefined;
  } catch {
    return undefined;
  }
}

export const confirmField = z
  .boolean()
  .default(false)
  .describe(
    "false (по умолчанию) — только предпросмотр (dry-run), запись НЕ выполняется. " +
      "true — выполнить создание. Сначала всегда показывайте dry-run и получайте согласие пользователя; " +
      "при подтверждении передавайте operationId из результата предпросмотра и те же аргументы. После таймаута " +
      "повторяйте подтверждение с тем же id, не создавая новый предпросмотр.",
  );

const contentField = z
  .string()
  .optional()
  .describe(
    "Содержание строки (реквизит «Содержание») — именно этот текст печатается в счёте и УПД. " +
      "Для услуг заполняйте обязательно, напр. «Услуги согласно приложению № 4 от 01.10.2025 г. " +
      "к договору № 87 от 01.12.2023 г. за июль 2026 г.». 1С сама это поле НЕ заполняет.",
  );

const incomeAccountField = z
  .string()
  .optional()
  .describe(
    "Счёт доходов — код плана счетов как в 1С (напр. «90.01.1» или «90.01.2») либо Ref_Key счёта. " +
      "Без указания берётся из регистра «Счета учёта номенклатуры», иначе 90.01.1.",
  );

const expenseAccountField = z
  .string()
  .optional()
  .describe(
    "Счёт расходов (себестоимости) — код как в 1С (напр. «90.02.1» или «90.02.2») либо Ref_Key. " +
      "Без указания берётся из регистра «Счета учёта номенклатуры», иначе 90.02.1.",
  );

const orgBankAccountField = z
  .string()
  .optional()
  .describe(
    "Банковский счёт организации — печатается в документе как реквизиты для оплаты. " +
      "Название/номер счёта (напр. «Сбербанк» или «40802…») либо Ref_Key. " +
      "Без указания берётся ОСНОВНОЙ счёт организации.",
  );

/** Базовые поля позиции документа (без счетов учёта). */
const baseLineShape = {
  nomenclatureRef: z.string().describe("Ref_Key номенклатуры"),
  quantity: z.number().positive().describe("Количество"),
  price: z.number().nonnegative().describe("Цена за единицу"),
  vatRate: z.enum(VAT_RATES).default("БезНДС").describe("Ставка НДС"),
  content: contentField,
};

/** Позиция документа продажи: со счетами доходов/расходов на строку. */
const saleLine = z.object({
  ...baseLineShape,
  incomeAccount: incomeAccountField,
  expenseAccount: expenseAccountField,
});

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
function rawRowForPatch(r: Record<string, unknown>, i: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k === "Ref_Key" || k === "DataVersion" || k.includes("@") || k.startsWith("odata.")) continue;
    out[k] = v;
  }
  out["LineNumber"] = i + 1;
  return out;
}

/** Позиция документа закупки: счета доходов/расходов неприменимы. */
const purchaseLine = z.object(baseLineShape);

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

/**
 * Вид договора, который 1С подставляет в документ при выборе контрагента — по направлению
 * документа. Денежные документы сюда не входят: там вид зависит от вида операции.
 */
const CONTRACT_KIND_BY_DOC: ReadonlyMap<string, "СПокупателем" | "СПоставщиком"> = new Map([
  ...[
    ...DOCUMENTS.sales,
    ...DOCUMENTS.customerInvoice,
    ...DOCUMENTS.servicesAct,
    ...DOCUMENTS.returnFromCustomer,
  ].map((set) => [set, "СПокупателем"] as const),
  ...[...DOCUMENTS.purchases, ...DOCUMENTS.supplierInvoice, ...DOCUMENTS.returnToSupplier].map(
    (set) => [set, "СПоставщиком"] as const,
  ),
]);

const EMPTY_REF = "00000000-0000-0000-0000-000000000000";

/** Варианты договоров для сообщения: первые 10 и «и ещё N». */
const contractOptions = (rows: ODataEntity[]): string => shortList(rows.map(contractOption), 10);

/**
 * Договор в документе — как форма 1С при выборе контрагента, плюс то, на чём застревают агенты:
 *  • не указан: подходящий договор (вид, организация, действует на дату) один — подставляем; несколько — берём
 *    основной договор контрагента (ОсновнойДоговорКонтрагента_Key), иначе последний по дате, и возвращаем
 *    contractAutoSelected с вариантами («можно сменить»); ни одного — notes с вариантами: без договора 1С документ
 *    не проведёт (в БП 3.0 — невнятной ошибкой модуля прослеживаемости «Преобразование значения к типу Булево»);
 *  • указан текстом («Без договора», «б/н», «№ 12») — сопоставляем с договорами контрагента (договор без номера
 *    для «без договора»/«б/н»); несколько совпадений — тот же выбор наиболее вероятного;
 *  • указан, но не найден (ни по тексту, ни по Ref_Key): подставляем наиболее вероятный подходящий с пометкой;
 *    InputError — только когда подходящих договоров нет вовсе.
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
  const matchesKind = (r: ODataEntity) => !r["ВидДоговора"] || r["ВидДоговора"] === kind;
  let items = await counterpartyContracts(conn, counterparty, org, set, requested);
  if (requested && !items.some((r) => matchesKind(r) && contractActiveOn(r, date)))
    items = await counterpartyContracts(conn, counterparty, org, set);
  const ofKind = items.filter(matchesKind);
  const active = ofKind.filter((r) => contractActiveOn(r, date));
  // Действующих на дату нет — берём из всех договоров нужного вида (1С проведёт, срок проверит бухгалтер).
  const suitable = active.length ? active : ofKind;
  const pick = async (candidates: ODataEntity[], prefix: string) => {
    const main =
      candidates.length > 1
        ? await conn.client
            .getEntity(
              `${CATALOGS.counterparties.find((c) => available.has(c)) ?? "Catalog_Контрагенты"}(guid'${counterparty.replace(/[{}]/g, "")}')` +
                buildQuery({ select: ["ОсновнойДоговорКонтрагента_Key"] }),
            )
            .then((r) =>
              typeof r["ОсновнойДоговорКонтрагента_Key"] === "string"
                ? r["ОсновнойДоговорКонтрагента_Key"]
                : undefined,
            )
            .catch(() => undefined)
        : undefined;
    const p = pickLikelyContract(candidates, kind, main)!;
    return {
      payload: { ...payload, ДоговорКонтрагента_Key: p.auto.ref },
      notes: [
        prefix +
          p.note +
          (active.includes(p.row) || !date ? "" : ` Договор не действует на ${date} — проверьте.`),
      ],
      ...(candidates.length > 1 ? { contractAutoSelected: p.auto } : {}),
    };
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
      const hits = matchContracts(suitable.length ? suitable : items, given);
      if (hits.length === 1)
        return {
          payload: { ...payload, ДоговорКонтрагента_Key: String(hits[0]!["Ref_Key"]) },
          notes: [
            `Договор «${given}» сопоставлен с «${String(hits[0]!["Description"] ?? "")}» (ref ${String(hits[0]!["Ref_Key"])}).`,
          ],
        };
      if (hits.length > 1)
        return pick(hits, `Под договор «${given}» подходит несколько договоров контрагента. `);
    }
    if (suitable.length)
      return pick(
        suitable,
        `Договор «${given}» у контрагента не найден — договор подставлен автоматически. `,
      );
    throw new InputError(
      `Договор «${given}» у контрагента не найден, договоров ${kindText} с этой организацией нет.` +
        (items.length
          ? ` Другие договоры контрагента: ${contractOptions(items)}.`
          : " Договоров у контрагента нет — создайте его (write.catalog.create_contract, вид уточните у пользователя)."),
    );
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
  if (suitable.length)
    return pick(suitable, `Договор не указан, у контрагента ${suitable.length} договоров ${kindText}. `);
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
 * Перед проведением: документ с контрагентом, но без договора 1С (БП 3.0) не проводит, причём падает
 * невнятной ошибкой модуля прослеживаемости. Говорим причину заранее и сразу предлагаем договоры контрагента.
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
    documentReceipt?: boolean;
    findExisting?: () => Promise<ODataEntity | undefined>;
  } = {},
) {
  const contract = options.verifiedContract
    ? { payload, notes: [], contractAutoSelected: undefined }
    : await withDefaultContract(conn, entitySet, payload);
  payload = await withOperationMarker(conn, entitySet, contract.payload);
  if (!confirm && conn.client.previewCommand) payload = await conn.client.previewCommand(entitySet, payload);
  const allNotes = [...(notes ?? []), ...contract.notes];
  const extra = {
    ...(allNotes.length ? { notes: allNotes } : {}),
    ...(contract.missingContractKind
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
  const extra = notes?.length ? { notes } : {};
  if (!confirm) {
    // «Было» для changes: одно чтение документа; не читается — предпросмотр без changes.
    const before =
      snapshot ??
      (await conn.client.getEntity(`${entitySet}(guid'${guid}')?$format=json`).catch(() => undefined));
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
  check: { section: string; before: number; expected: number } | undefined,
  snapshot: ODataEntity,
  notes?: string[],
  previewNotes: string[] = [],
) {
  const guid = ref.replace(/[{}']/g, "");
  // Журнал сравнит снимок, включая версию и содержимое строк, до отправки PATCH.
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
      check ? { kind: "lineCount", ref: guid, ...check } : undefined,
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
/** Зарплатный расчётный документ с пустыми суммами: текст отказа проведения (документ читается из 1С). */
async function payrollRefusal(
  conn: Connection,
  entitySet: string,
  guid: string,
): Promise<string | undefined> {
  if (!PAYROLL_SUM_SETS.has(entitySet)) return undefined;
  const doc = await conn.client.getEntity(`${entitySet}(guid'${guid}')?$format=json`);
  return payrollPostRefusal(entitySet, doc);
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
      inputSchema: {
        database: databaseField,
        name: z.string().min(1).describe("Наименование контрагента (Description)"),
        inn: z.string().optional().describe("ИНН (Россия) или БИН/ИИН — 12 цифр (Казахстан)"),
        kpp: z.string().optional().describe("КПП (только Россия)"),
        kbe: z.string().optional().describe("КБЕ — код бенефициара, две цифры (только Казахстан, напр. 17)"),
        fullName: z.string().optional().describe("Полное наименование"),
        legalType: z
          .enum(["ЮридическоеЛицо", "ФизическоеЛицо"])
          .optional()
          .describe("Юридическое или физическое лицо"),
        phone: z.string().optional().describe("Телефон (в контактную информацию)"),
        email: z.string().optional().describe("Email (в контактную информацию)"),
        address: z.string().optional().describe("Адрес текстом (в контактную информацию, юр. адрес)"),
        ogrn: z.string().optional().describe("ОГРН (пишется, если в базе настроен доп.реквизит «ОГРН»)"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({ database, name, inn, kpp, kbe, fullName, legalType, phone, email, address, ogrn, confirm }) =>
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
        if (await isKazakhstan(conn)) {
          const kz = kzCounterpartyPayload({
            name,
            inn,
            kpp,
            ogrn,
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
        }
        if (kbe) throw new InputError("КБЕ есть только в казахстанской базе.");
        const { fields, notes } = await counterpartyExtras(conn, { phone, email, address, ogrn });
        const payload = clean({
          Description: name,
          ИНН: inn,
          КПП: kpp,
          НаименованиеПолное: fullName,
          ЮридическоеФизическоеЛицо: legalType,
          ...fields,
        });
        return createOrPreview(conn, set, payload, confirm, notes);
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
        const path = `${entitySet}(guid'${guid}')?$format=json`;
        if (!confirm) {
          return ok({
            dryRun: true,
            database: conn.cfg.name,
            willPatch: `${entitySet}(${guid})`,
            payload: { DeletionMark: mark },
            note: "Предпросмотр. Чтобы применить пометку, повторите с confirm=true.",
          });
        }
        const updated = await conn.client.patch<ODataEntity>(path, { DeletionMark: mark });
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
        "Запись идёт в боевую базу.",
      inputSchema: {
        database: databaseField,
        name: z.string().min(1).describe("Наименование номенклатуры (Description)"),
        fullName: z.string().optional().describe("Полное наименование"),
        article: z.string().optional().describe("Артикул"),
        folder: z.string().optional().describe("Папка/группа — имя или Ref_Key (для размещения в группе)"),
        isService: z
          .boolean()
          .default(false)
          .describe("true — услуга (Услуга=true, вид «Услуга»), false — товар"),
        confirm: confirmField,
      },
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
          НаименованиеПолное: fullName,
          Артикул: article,
          Parent_Key: parentRef,
          ...(isService ? { Услуга: true } : {}),
          // В Казахстане единица — в карточке: без неё строки счёта уходят без единицы измерения.
          ...((await isKazakhstan(conn))
            ? { НаименованиеПолное: fullName ?? name, БазоваяЕдиницаИзмерения_Key: await unitRef(conn) }
            : {}),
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
        "организация, ВИД договора, номер/дата, валюта/тип цен и (опц.) руководитель/подписант. " +
        "ВАЖНО: вид договора (kind) обязателен и его НЕЛЬЗЯ выбирать самостоятельно — " +
        "уточните у пользователя, т.к. один контрагент может быть и покупателем, и поставщиком. " +
        "Номер по умолчанию «б/н», дата — сегодня. counterpartyRef — read.counterparty.find_counterparty. Сначала " +
        "проверьте, нет ли уже договора: read.catalog.list_catalog (entitySet=Catalog_ДоговорыКонтрагентов, " +
        "owner=<Ref_Key контрагента>) — дубль «б/н» потом путает подбор. По умолчанию предпросмотр (dry-run); создание — при confirm=true.",
      inputSchema: {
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
          .describe("Валюта взаиморасчётов — код (напр. 643/840) или название (RUB/USD)"),
        priceType: z
          .string()
          .optional()
          .describe("Тип цен — название или код (из справочника Типы цен номенклатуры)"),
        headName: z
          .string()
          .optional()
          .describe("ФИО руководителя/подписанта контрагента (реквизит договора)"),
        headPosition: z
          .string()
          .optional()
          .describe("Должность руководителя контрагента (напр. «Генеральный директор»)"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      counterpartyRef,
      kind,
      number,
      date,
      name,
      currency,
      priceType,
      headName,
      headPosition,
      confirm,
    }) =>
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
        if (await isKazakhstan(conn)) {
          const notes =
            headName || headPosition
              ? ["Руководитель контрагента в казахстанском договоре не хранится — поля пропущены."]
              : [];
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
          return createOrPreview(conn, set, payload, confirm, notes);
        }
        const foreign = cur ? cur.code !== "643" : undefined; // 643 = рубль

        const payload = clean({
          Description: name ?? `Договор ${num}`,
          Номер: num,
          Дата: date ? `${date}T00:00:00` : `${kzNow().date}T00:00:00`,
          Owner_Key: counterpartyRef,
          ВидДоговора: kind,
          Организация_Key: org.key,
          ВалютаВзаиморасчетов_Key: cur?.ref,
          ТипЦен_Key: pt?.ref,
          РуководительКонтрагента: headName,
          ДолжностьРуководителяКонтрагента: headPosition,
          ...(foreign !== undefined ? { Валютный: foreign } : {}),
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.sales.create_invoice",
    {
      title: "Создать счёт покупателю",
      description:
        "Создаёт счёт на оплату покупателю (документ) с табличной частью «Товары». " +
        "Документ создаётся НЕПРОВЕДЁННЫМ (черновик) — провести можно вручную в 1С или инструментом post_document. " +
        "Для услуг задавайте content в строке — это «Содержание», именно оно печатается в счёте. " +
        "По умолчанию предпросмотр (dry-run); создание — при confirm=true. " +
        "Контрагент и (опц.) договор — по Ref_Key; позиции — по Ref_Key номенклатуры.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        counterpartyRef: z.string().describe("Ref_Key контрагента-покупателя"),
        contractRef: z.string().optional().describe("Ref_Key договора (необязательно)"),
        date: z.string().optional().describe("Дата документа YYYY-MM-DD (по умолчанию сегодня)"),
        sumIncludesVat: z.boolean().default(true).describe("Сумма включает НДС"),
        orgBankAccount: orgBankAccountField,
        // Счёт на оплату проводок не делает — счета учёта в его строках не нужны.
        lines: z.array(purchaseLine).min(1).describe("Позиции счёта"),
        confirm: confirmField,
      },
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
        if (await isKazakhstan(conn)) {
          const kz = await kzInvoiceRows(conn, lines, sumIncludesVat);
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
          return createOrPreview(conn, set, payload, confirm, notes);
        }
        const rows = buildInvoiceRows(lines);
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          Контрагент_Key: counterpartyRef,
          ДоговорКонтрагента_Key: contractRef,
          // У счёта на оплату банковский счёт организации зовётся «Структурная единица».
          СтруктурнаяЕдиница_Key: bank,
          СуммаВключаетНДС: sumIncludesVat,
          СуммаДокумента: rowsTotal(rows),
          Товары: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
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
          const refusal = post && (await payrollRefusal(conn, entitySet, guid));
          if (missing) notes.push(missing);
          if (refusal) notes.push(refusal);
          return ok({
            dryRun: true,
            ...(missing
              ? {
                  ready: false,
                  postingBlocked: "missing_contract",
                  contractKind: CONTRACT_KIND_BY_DOC.get(entitySet),
                }
              : refusal
                ? { ready: false, postingBlocked: "payroll" }
                : {}),
            database: conn.cfg.name,
            willCall: `${entitySet}(${guid})/${action}`,
            ...(target.found ? { ref: guid, foundByNumber: target.found } : {}),
            ...(notes.length ? { notes } : {}),
            note: "Предпросмотр. Чтобы применить, повторите с confirm=true.",
          });
        }
        if (post) {
          const missing = await missingContract(conn, entitySet, guid);
          if (missing) return fail(missing);
          const refusal = await payrollRefusal(conn, entitySet, guid);
          if (refusal) return fail(refusal);
        }
        // Состояние до и после действия: 1С может ответить 2xx, но документ не провести
        // (напр. платёжка без «Оплачено» записывается без проведения). Успех — только по Posted.
        const before = await conn.client.getEntity(docPath);
        if (guardedImport) verifyImport(before);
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
        // Что провёл документ — сразу в ответе: проводки по регистру Хозрасчетный.
        // Сбой чтения проводок не отменяет проведения, только поясняется.
        let postings: Record<string, unknown> = {};
        if (post) {
          try {
            const p = await getDocumentPostings(conn, entitySet, guid);
            postings = {
              postings: {
                count: p.postingsCount,
                debitTotal: p.debitTotal,
                creditTotal: p.creditTotal,
                byCorrespondence: p.byCorrespondence.slice(0, 20),
              },
              ...(p.postingsCount === 0
                ? { postingsNote: "Документ проведён, но проводок по бухгалтерскому учёту не сформировал." }
                : {}),
            };
            const warnings = [
              ...kzPostingWarnings(entitySet, p.byCorrespondence),
              ...((await isKazakhstan(conn)) ? kzFlowPostingWarnings(entitySet, p.byCorrespondence) : []),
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
            const m = await getDocumentMovements(conn, entitySet, guid, { limit: 5 });
            postings["movements"] = {
              registersChecked: m.registersChecked,
              withRecords: m.withRecords.map((r) => ({
                register: r.register,
                count: r.count,
                ...(r.truncated ? { truncated: true } : {}),
                rows: r.rows,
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
        '(узнать через describe_entity), напр. {"ИНН":"7701234567"}. По умолчанию предпросмотр (dry-run); ' +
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
        "Изменяет реквизиты контрагента по Ref_Key (наименование/ИНН/КПП/полное имя). " +
        "По умолчанию предпросмотр (dry-run); применение — при confirm=true. Указывайте только меняемые поля.",
      inputSchema: {
        database: databaseField,
        ref: z.string().describe("Ref_Key контрагента"),
        name: z.string().optional().describe("Новое наименование (Description)"),
        inn: z.string().optional().describe("ИНН (Россия) или БИН/ИИН — 12 цифр (Казахстан)"),
        kpp: z.string().optional().describe("КПП (только Россия)"),
        kbe: z.string().optional().describe("КБЕ — код бенефициара, две цифры (только Казахстан, напр. 17)"),
        fullName: z.string().optional().describe("Полное наименование"),
        phone: z.string().optional().describe("Телефон (контактная информация)"),
        email: z.string().optional().describe("Email (контактная информация)"),
        address: z.string().optional().describe("Адрес текстом (юр. адрес)"),
        ogrn: z.string().optional().describe("ОГРН (если в базе настроен доп.реквизит)"),
        confirm: confirmField,
      },
      outputSchema: patchResultSchema,
    },
    ({ database, ref, name, inn, kpp, kbe, fullName, phone, email, address, ogrn, confirm }) =>
      guard("write.counterparty.update_counterparty", async () => {
        const conn = ctx.db(database);
        const set = await resolveSet(conn, CATALOGS.counterparties, "Справочник «Контрагенты»");
        const fields: Record<string, unknown> = {};
        if (await isKazakhstan(conn)) {
          // Как у создания (kzCounterpartyPayload): БИН/ИИН — в ИдентификационныйКодЛичности,
          // КПП и ОГРН в базе РК не пишутся.
          if (kpp || ogrn)
            throw new InputError("В казахстанской базе нет КПП и ОГРН: передайте БИН/ИИН в inn.");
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
        } else {
          if (kbe) throw new InputError("КБЕ есть только в казахстанской базе.");
          Object.assign(
            fields,
            clean({
              Description: name,
              ИНН: inn,
              КПП: kpp,
              НаименованиеПолное: fullName,
            }),
          );
        }
        const notes: string[] = [];
        if ((phone || email || address) && (await isKazakhstan(conn)))
          return kzUpdateWithContacts(conn, set, ref, fields, { phone, email, address }, confirm);
        // Обе табличные части заменяются целиком. Переносим прочие виды и свойства из одного снимка.
        const guid = ref.replace(/[{}']/g, "");
        const snapshot =
          phone || email || address || ogrn
            ? await conn.client.getEntity(`${set}(guid'${guid}')${buildQuery({})}`)
            : undefined;
        if (phone || email || address) {
          const kinds = await contactKindsForCounterparties(conn);
          const existing: ODataEntity[] = Array.isArray(snapshot?.КонтактнаяИнформация)
            ? snapshot.КонтактнаяИнформация
            : [];
          const added = buildContactRows(kinds, { phone, email, address });
          const kept = existing.filter(
            (row) =>
              !added.some((contact) =>
                row.Вид_Key ? sameRef(row.Вид_Key, contact.Вид_Key) : row.Тип === contact.Тип,
              ),
          );
          fields["КонтактнаяИнформация"] = [...kept, ...added].map(rawRowForPatch);
        }
        if (ogrn) {
          const prop = await resolveAdditionalProperty(conn, "ОГРН");
          if (prop) {
            const existing: ODataEntity[] = Array.isArray(snapshot?.ДополнительныеРеквизиты)
              ? snapshot.ДополнительныеРеквизиты
              : [];
            const rows = existing.map((row) =>
              sameRef(row.Свойство_Key, prop) ? { ...row, Значение: ogrn } : row,
            );
            if (!rows.some((row) => sameRef(row.Свойство_Key, prop)))
              rows.push({ Свойство_Key: prop, Значение: ogrn });
            fields["ДополнительныеРеквизиты"] = rows.map(rawRowForPatch);
          } else notes.push("ОГРН не записан: в базе нет доп.реквизита «ОГРН» для контрагентов.");
        }
        if (Object.keys(fields).length === 0) return fail("Не задано ни одного поля для изменения.");
        return patchOrPreview(conn, set, ref, fields, confirm, notes, snapshot);
      }),
  );

  server.registerTool(
    "write.catalog.update_nomenclature",
    {
      title: "Изменить номенклатуру",
      description:
        "Изменяет реквизиты номенклатуры по Ref_Key (наименование/полное имя/артикул). " +
        "По умолчанию предпросмотр (dry-run); применение — при confirm=true. Указывайте только меняемые поля.",
      inputSchema: {
        database: databaseField,
        ref: z.string().describe("Ref_Key номенклатуры"),
        name: z.string().optional().describe("Новое наименование (Description)"),
        fullName: z.string().optional().describe("Полное наименование"),
        article: z.string().optional().describe("Артикул"),
        confirm: confirmField,
      },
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

  // Общая схема входов для товарных документов (поступление/реализация).
  const goodsDocCommon = {
    database: databaseField,
    organization: organizationField,
    counterpartyRef: z.string().describe("Ref_Key контрагента"),
    contractRef: z.string().optional().describe("Ref_Key договора (необязательно)"),
    warehouse: z.string().optional().describe("Название склада (если в базе несколько)"),
    date: z.string().optional().describe("Дата документа YYYY-MM-DD (по умолчанию сегодня)"),
    sumIncludesVat: z.boolean().default(true).describe("Сумма включает НДС"),
  };

  /** Схема закупки: счета доходов/расходов не применяются (Дт 41/19 Кт 60). */
  const purchaseDocInput = {
    ...goodsDocCommon,
    lines: z.array(purchaseLine).min(1).describe("Позиции документа"),
    confirm: confirmField,
  };

  /** Схема продажи: счета доходов/расходов — на документ и (приоритетнее) на строку. */
  const salesDocInput = {
    ...goodsDocCommon,
    incomeAccount: incomeAccountField.describe(
      "Счёт доходов для ВСЕХ строк документа — код как в 1С (напр. «90.01.2») или Ref_Key. " +
        "Счёт, заданный в строке, важнее. Без указания — из регистра «Счета учёта номенклатуры», иначе 90.01.1.",
    ),
    expenseAccount: expenseAccountField.describe(
      "Счёт расходов для ВСЕХ строк документа — код как в 1С (напр. «90.02.2») или Ref_Key. " +
        "Счёт, заданный в строке, важнее. Без указания — из регистра «Счета учёта номенклатуры», иначе 90.02.1.",
    ),
    lines: z.array(saleLine).min(1).describe("Позиции документа"),
    confirm: confirmField,
  };

  /** Реализация: та же схема плюс банковский счёт организации (у возврата его нет). */
  const shipmentDocInput = { ...salesDocInput, orgBankAccount: orgBankAccountField };

  server.registerTool(
    "write.purchase.create_purchase",
    {
      title: "Создать поступление от поставщика",
      description:
        "Создаёт документ «Поступление товаров и услуг» (закупка у поставщика) с табличной частью «Товары». " +
        "Документ НЕПРОВЕДЁННЫЙ; провести — вручную в 1С или post_document (тогда 1С сформирует проводки Дт 41/19 Кт 60). " +
        "Позиции могут нести content (Содержание строки) — для услуг вроде доставки. " +
        "По умолчанию dry-run; создание — при confirm=true. Контрагент — поставщик, договор — вида «СПоставщиком».",
      inputSchema: purchaseDocInput,
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      counterpartyRef,
      contractRef,
      warehouse,
      date,
      sumIncludesVat,
      lines,
      confirm,
    }) =>
      guard("write.purchase.create_purchase", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.purchases, "Документ «Поступление товаров и услуг»");
        const org = await resolveOrg(conn, organization);
        const warehouseKey = await resolveWarehouse(conn, warehouse);
        const { settlement, lineAccountsFor } = await goodsAccounts(conn, org.key, lines, "purchase");
        return createGoodsDoc(
          conn,
          set,
          {
            orgKey: org.key,
            counterpartyRef,
            contractRef,
            warehouseKey,
            date,
            sumIncludesVat,
            lines,
            settlement,
            lineAccountsFor,
          },
          confirm,
        );
      }),
  );

  server.registerTool(
    "write.purchase.create_supplier_invoice",
    {
      title: "Зарегистрировать счёт от поставщика",
      description:
        "Создаёт документ «Счёт на оплату поставщика» — регистрирует входящий счёт-основание для оплаты " +
        "(подходит для предоплаты, когда товар ещё не пришёл). Проводок НЕ делает (счёт не проводится), " +
        "счета учёта не нужны. Табличная часть «Товары» вмещает и товары, и услуги (напр. доставку — задайте " +
        "content/Содержание). Реквизиты входящего счёта: incomingNumber/incomingDate. " +
        "По умолчанию dry-run; создание — при confirm=true. Контрагент — поставщик, договор — вида «СПоставщиком».",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        counterpartyRef: z.string().describe("Ref_Key контрагента-поставщика"),
        contractRef: z.string().optional().describe("Ref_Key договора (вид «СПоставщиком»)"),
        supplierBankAccountRef: z
          .string()
          .optional()
          .describe("Ref_Key банковского счёта поставщика (БанковскийСчетКонтрагента)"),
        incomingNumber: z.string().optional().describe("Номер входящего счёта поставщика"),
        incomingDate: z.string().optional().describe("Дата входящего счёта YYYY-MM-DD"),
        date: z.string().optional().describe("Дата документа YYYY-MM-DD (по умолчанию сегодня)"),
        comment: z.string().optional().describe("Комментарий к документу"),
        sumIncludesVat: z.boolean().default(true).describe("Сумма включает НДС"),
        lines: z.array(purchaseLine).min(1).describe("Позиции счёта (товары и услуги в одной таблице)"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      counterpartyRef,
      contractRef,
      supplierBankAccountRef,
      incomingNumber,
      incomingDate,
      date,
      comment,
      sumIncludesVat,
      lines,
      confirm,
    }) =>
      guard("write.purchase.create_supplier_invoice", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(
          conn,
          DOCUMENTS.supplierInvoice,
          "Документ «Счёт на оплату поставщика»",
        );
        const org = await resolveOrg(conn, organization);
        const rows = buildGoodsRows(lines, noAccounts);
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          Контрагент_Key: counterpartyRef,
          ДоговорКонтрагента_Key: contractRef,
          БанковскийСчетКонтрагента_Key: supplierBankAccountRef,
          НомерВходящегоДокумента: incomingNumber,
          ДатаВходящегоДокумента: incomingDate ? odataDate(new Date(`${incomingDate}T00:00:00`)) : undefined,
          Комментарий: comment,
          СуммаВключаетНДС: sumIncludesVat,
          СуммаДокумента: rowsTotal(rows),
          Товары: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.money.create_payout_order",
    {
      title: "Создать платёжное поручение (исходящее) контрагенту",
      description:
        "Создаёт документ «Платёжное поручение» — исходящую выплату контрагенту (напр. оплата " +
        "по агентскому договору / услугам, зеркало платёжки, уже ушедшей в банк). Документ ВСЕГДА " +
        "создаётся НЕПРОВЕДЁННЫМ (Posted=false) — эта операция намеренно не проводит документ, " +
        "проведение делайте отдельно через post_document, если вообще нужно. Номер (number) — " +
        "задаётся явно вызывающим (обычно чтобы совпасть с номером уже отправленной банковской " +
        "платёжки), не генерируется автоматически. По умолчанию dry-run (confirm=false); создание — " +
        "при confirm=true. Счёт организации и валюта — резолвятся автоматически, если не заданы.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        counterpartyRef: z.string().describe("Ref_Key контрагента-получателя (из find_counterparty)"),
        counterpartyAccountRef: z
          .string()
          .optional()
          .describe("Ref_Key банковского счёта контрагента (СчетКонтрагента_Key)"),
        contractRef: z
          .string()
          .optional()
          .describe("Ref_Key договора с контрагентом (ДоговорКонтрагента_Key)"),
        amount: z.number().positive().describe("Сумма документа"),
        number: z
          .string()
          .describe(
            "Номер документа — задайте явно (напр. чтобы совпасть с номером банковской платёжки). " +
              "1С автонумерует новые документы только если Number не передан вовсе — но здесь он обязателен.",
          ),
        date: z.string().optional().describe("Дата документа YYYY-MM-DD (по умолчанию сегодня)"),
        purposeText: z.string().describe("Назначение платежа (НазначениеПлатежа)"),
        recipientText: z.string().describe("Текст получателя — как печатается в платёжке (ТекстПолучателя)"),
        recipientInn: z.string().optional().describe("ИНН получателя"),
        recipientKpp: z.string().optional().describe("КПП получателя"),
        payerText: z.string().optional().describe("Текст плательщика (по умолчанию — имя организации)"),
        payerInn: z.string().optional().describe("ИНН плательщика (по умолчанию — ИНН организации)"),
        orgBankAccount: orgBankAccountField,
        responsibleRef: z.string().optional().describe("Ref_Key ответственного (Ответственный_Key)"),
        cashflowItemRef: z
          .string()
          .optional()
          .describe("Ref_Key статьи движения денежных средств (СтатьяДвиженияДенежныхСредств_Key)"),
        currencyRef: z.string().optional().describe("Ref_Key валюты документа; без указания — рубль (643)"),
        vatRate: z.enum(VAT_RATES).default("БезНДС").describe("Ставка НДС"),
        operationKind: z
          .string()
          .default("ОплатаПоставщику")
          .describe("Вид операции (ВидОперации), напр. ОплатаПоставщику"),
        priority: z.number().int().default(5).describe("Очередность платежа (ОчередностьПлатежа)"),
        comment: z.string().optional().describe("Комментарий к документу"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      counterpartyRef,
      counterpartyAccountRef,
      contractRef,
      amount,
      number,
      date,
      purposeText,
      recipientText,
      recipientInn,
      recipientKpp,
      payerText,
      payerInn,
      orgBankAccount,
      responsibleRef,
      cashflowItemRef,
      currencyRef,
      vatRate,
      operationKind,
      priority,
      comment,
      confirm,
    }) =>
      guard("write.money.create_payout_order", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.paymentOrder, "Документ «Платёжное поручение»");
        const org = await resolveOrgOrDefault(conn, organization);
        const [resolvedOrgAccount, resolvedCurrency] = await Promise.all([
          // Через общий резолвер: принимает название/номер счёта, а не только Ref_Key.
          resolveOrgBankAccount(conn, org.ref, orgBankAccount),
          currencyRef ? Promise.resolve(currencyRef) : resolveDefaultCurrency(conn),
        ]);
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Number: number,
          Организация_Key: org.ref,
          СчетОрганизации_Key: resolvedOrgAccount,
          Контрагент: counterpartyRef,
          Контрагент_Type: COUNTERPARTY_TYPE,
          СчетКонтрагента_Key: counterpartyAccountRef,
          ДоговорКонтрагента_Key: contractRef,
          СуммаДокумента: amount,
          СтавкаНДС: ruVatRate(vatRate),
          ВидОперации: operationKind,
          ОчередностьПлатежа: priority,
          НазначениеПлатежа: purposeText,
          ТекстПолучателя: recipientText,
          ИННПолучателя: recipientInn,
          КПППолучателя: recipientKpp,
          ТекстПлательщика: payerText ?? org.name,
          ИННПлательщика: payerInn ?? org.inn,
          Ответственный_Key: responsibleRef,
          СтатьяДвиженияДенежныхСредств_Key: cashflowItemRef,
          ВалютаДокумента_Key: resolvedCurrency,
          Комментарий: comment,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.sales.create_shipment",
    {
      title: "Создать реализацию покупателю",
      description:
        "Создаёт документ «Реализация товаров и услуг» (отгрузка покупателю) с табличной частью «Товары». " +
        "Документ НЕПРОВЕДЁННЫЙ; провести — вручную в 1С или post_document (тогда 1С сформирует проводки Дт 62 Кт 90, Дт 90 Кт 41 и др.). " +
        "Позиции могут нести content (Содержание строки — печатается в УПД) и свои счета доходов/расходов. " +
        "По умолчанию dry-run; создание — при confirm=true. Контрагент — покупатель, договор — вида «СПокупателем».",
      inputSchema: shipmentDocInput,
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      counterpartyRef,
      contractRef,
      warehouse,
      date,
      sumIncludesVat,
      incomeAccount,
      expenseAccount,
      orgBankAccount,
      lines,
      confirm,
    }) =>
      guard("write.sales.create_shipment", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.sales, "Документ «Реализация товаров и услуг»");
        const org = await resolveOrg(conn, organization);
        const warehouseKey = await resolveWarehouse(conn, warehouse);
        const bank = await resolveOrgBankAccount(conn, org.key, orgBankAccount);
        const { settlement, lineAccountsFor } = await goodsAccounts(conn, org.key, lines, "shipment", {
          income: incomeAccount,
          expense: expenseAccount,
        });
        return createGoodsDoc(
          conn,
          set,
          {
            orgKey: org.key,
            counterpartyRef,
            contractRef,
            warehouseKey,
            date,
            sumIncludesVat,
            lines,
            settlement,
            bankAccountKey: bank,
            lineAccountsFor,
          },
          confirm,
        );
      }),
  );

  server.registerTool(
    "write.document.update_document_lines",
    {
      title: "Изменить строки документа",
      description:
        "Меняет табличную часть («Товары» или «Услуги» — та, что заполнена) существующего документа и пересчитывает сумму. " +
        "Поддержаны: счёт покупателю, поступление, реализация (и товарами, и услугами), акт об оказании услуг. " +
        "Два режима. (1) lines — НОВЫЙ полный набор строк (заменяет прежние: реквизиты старых строк не сохраняются, " +
        "содержание и счета задавайте заново; в казахстанской базе не работает — там update_document). (2) analytics — точечная правка аналитики затрат существующих строк по " +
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
        lines: z
          .array(saleLine)
          .min(1)
          .optional()
          .describe(
            "Новый полный набор строк (заменяет прежние — реквизиты старых строк не сохраняются, " +
              "задавайте content и счета заново). Только для баз с российскими счетами",
          ),
        analytics: z
          .array(lineAnalyticsEdit)
          .min(1)
          .optional()
          .describe("Точечная правка аналитики затрат существующих строк по номеру (остальное не меняется)"),
        confirm: confirmField,
      },
      outputSchema: patchResultSchema,
    },
    ({ database, entitySet, ref, lines, analytics, confirm }) =>
      guard("write.document.update_document_lines", async () => {
        if (!lines?.length && !analytics?.length) return fail("Задайте lines и/или analytics.");
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        if (await isKazakhstan(conn)) {
          // Режим lines собирает строки по российским правилам (счета 41/90, ставки НДС) — для казахстанской базы
          // он не годится; допускается только точечная правка аналитики затрат (строки не пересобираются).
          if (lines?.length)
            return fail(
              "В казахстанской базе строки целиком меняйте через write.document.update_document (tables). " +
                "Здесь доступна только точечная правка аналитики существующих строк — параметр analytics.",
            );
          if (!KZ_DOCUMENTS.includes(entitySet))
            return fail(
              `Документ ${entitySet} не входит в список казахстанских документов (read.system.capabilities → kazakhstanDocuments).`,
            );
        }
        const info = await getDocInfo(conn, entitySet, ref.replace(/[{}']/g, ""));
        const withAnalytics = !!analytics?.length;
        if (info.posted && (confirm || checkingPreview() || !withAnalytics)) {
          return fail(
            "Документ проведён. Сначала отмените проведение (post_document с post=false), затем меняйте строки.",
          );
        }
        const notes: string[] = [];
        if (info.posted)
          notes.push(
            "Документ ПРОВЕДЁН: это только план. Чтобы применить, сначала отмените проведение (post_document post=false), затем заново запросите предпросмотр, подтвердите его и проведите снова.",
          );
        let rows: Array<Record<string, unknown>>;
        let total: number | undefined;
        if (lines?.length) {
          const built = await buildSectionRows(conn, entitySet, info.orgKey, lines, info.section);
          if (!built) {
            return fail(
              "Поддерживаются: счёт покупателю, поступление/реализация товаров и услуг, акт об оказании " +
                "услуг, возвраты, перемещение, оприходование, списание товаров.",
            );
          }
          rows = built.rows;
          // Вторая ТЧ остаётся как есть, но в сумму документа входит.
          total = roundMoney(built.total + info.otherTotal);
        } else {
          if (!info.rawRows.length) return fail(`В документе нет строк табличной части «${info.section}».`);
          rows = info.rawRows.map((r, i) => ({ ...rawRowForPatch(r, i), LineNumber: Number(r.LineNumber) }));
        }
        const specs: Array<LineAnalytics | undefined> = rows.map(() => undefined);
        for (const e of analytics ?? []) {
          const { lineNumber, ...rest } = e;
          const index = lineIndex(rows, lineNumber);
          specs[index] = { ...specs[index], ...rest };
        }
        if (specs.some(Boolean)) {
          const applied = await applyLineAnalytics(conn, {
            entitySet,
            section: info.section,
            rows,
            specs,
            documentCounterparty: info.counterparty,
          });
          rows = applied.rows;
          notes.push(...applied.notes);
        }
        return patchLinesOrPreview(
          conn,
          entitySet,
          ref,
          { [info.section]: rows, ...(total === undefined ? {} : { СуммаДокумента: total }) },
          confirm,
          undefined,
          info.snapshot,
          notes,
        );
      }),
  );

  // === Фаза 1: товарные складские документы ===

  const whLines = z
    .array(
      z.object({
        nomenclatureRef: z.string().describe("Ref_Key номенклатуры"),
        quantity: z.number().positive().describe("Количество"),
        price: z.number().nonnegative().default(0).describe("Цена за единицу (для оценки)"),
      }),
    )
    .min(1)
    .describe("Позиции документа");

  const toGoodsLines = (
    lines: Array<{ nomenclatureRef: string; quantity: number; price: number }>,
  ): GoodsLine[] => lines.map((l) => ({ ...l, vatRate: "БезНДС" }));

  server.registerTool(
    "write.warehouse.create_return_from_customer",
    {
      title: "Создать возврат товаров от покупателя",
      description:
        "Создаёт документ «Возврат товаров от покупателя» с табличной частью «Товары». НЕПРОВЕДЁННЫЙ; " +
        "провести — post_document (проводки сторнируют реализацию: Дт 90.02 Кт 41, Дт 62 Кт 90.01 со знаком минус). " +
        "dry-run/confirm. Контрагент — покупатель.",
      inputSchema: salesDocInput,
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      counterpartyRef,
      contractRef,
      warehouse,
      date,
      incomeAccount,
      expenseAccount,
      lines,
      confirm,
    }) =>
      guard("write.warehouse.create_return_from_customer", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(
          conn,
          DOCUMENTS.returnFromCustomer,
          "Документ «Возврат товаров от покупателя»",
        );
        const org = await resolveOrg(conn, organization);
        const warehouseKey = await resolveWarehouse(conn, warehouse);
        const { settlement, lineAccountsFor } = await goodsAccounts(conn, org.key, lines, "shipment", {
          income: incomeAccount,
          expense: expenseAccount,
        });
        const rows = buildGoodsRows(lines, lineAccountsFor);
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          Склад_Key: warehouseKey,
          Контрагент_Key: counterpartyRef,
          ДоговорКонтрагента_Key: contractRef,
          СчетУчетаРасчетовСКонтрагентом_Key: settlement,
          СуммаДокумента: rowsTotal(rows),
          Товары: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.warehouse.create_return_to_supplier",
    {
      title: "Создать возврат товаров поставщику",
      description:
        "Создаёт документ «Возврат товаров поставщику» с табличной частью «Товары». НЕПРОВЕДЁННЫЙ; " +
        "провести — post_document (проводки сторнируют поступление: Дт 60 Кт 41/19). dry-run/confirm. " +
        "Контрагент — поставщик.",
      inputSchema: purchaseDocInput,
      outputSchema: createResultSchema,
    },
    ({ database, organization, counterpartyRef, contractRef, warehouse, date, lines, confirm }) =>
      guard("write.warehouse.create_return_to_supplier", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(
          conn,
          DOCUMENTS.returnToSupplier,
          "Документ «Возврат товаров поставщику»",
        );
        const org = await resolveOrg(conn, organization);
        const warehouseKey = await resolveWarehouse(conn, warehouse);
        const { settlement, lineAccountsFor } = await goodsAccounts(conn, org.key, lines, "purchase");
        const rows = buildGoodsRows(lines, lineAccountsFor);
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          Склад_Key: warehouseKey,
          Контрагент_Key: counterpartyRef,
          ДоговорКонтрагента_Key: contractRef,
          СчетУчетаРасчетовСКонтрагентом_Key: settlement,
          СуммаДокумента: rowsTotal(rows),
          Товары: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.warehouse.create_transfer",
    {
      title: "Создать перемещение товаров",
      description:
        "Создаёт документ «Перемещение товаров» между складами. НЕПРОВЕДЁННЫЙ; провести — post_document " +
        "(проводки Дт 41(склад-получатель) Кт 41(склад-отправитель)). dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        fromWarehouse: z.string().describe("Название склада-отправителя"),
        toWarehouse: z.string().describe("Название склада-получателя"),
        date: z.string().optional().describe("Дата YYYY-MM-DD (по умолчанию сегодня)"),
        lines: whLines,
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({ database, organization, fromWarehouse, toWarehouse, date, lines, confirm }) =>
      guard("write.warehouse.create_transfer", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.transfer, "Документ «Перемещение товаров»");
        const org = await resolveOrg(conn, organization);
        const [fromKey, toKey] = await Promise.all([
          resolveWarehouse(conn, fromWarehouse),
          resolveWarehouse(conn, toWarehouse),
        ]);
        const lineAcc = await goodsOnlyAccounts(conn, org.key, toGoodsLines(lines));
        const rows = lines.map((l, i) =>
          clean({
            LineNumber: i + 1,
            Номенклатура_Key: l.nomenclatureRef,
            Количество: l.quantity,
            Цена: l.price,
            ...lineAcc(l.nomenclatureRef),
          }),
        );
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          СкладОтправитель_Key: fromKey,
          СкладПолучатель_Key: toKey,
          Товары: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.warehouse.create_surplus",
    {
      title: "Создать оприходование товаров",
      description:
        "Создаёт документ «Оприходование товаров» (излишки). НЕПРОВЕДЁННЫЙ; провести — post_document " +
        "(проводки Дт 41 Кт 91.01). Можно указать документ-основание — инвентаризацию. dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        warehouse: z.string().optional().describe("Название склада (если несколько)"),
        inventoryRef: z.string().optional().describe("Ref_Key инвентаризации-основания (необязательно)"),
        date: z.string().optional().describe("Дата YYYY-MM-DD (по умолчанию сегодня)"),
        lines: whLines,
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({ database, organization, warehouse, inventoryRef, date, lines, confirm }) =>
      guard("write.warehouse.create_surplus", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.surplus, "Документ «Оприходование товаров»");
        const org = await resolveOrg(conn, organization);
        const warehouseKey = await resolveWarehouse(conn, warehouse);
        const lineAcc = await goodsOnlyAccounts(conn, org.key, toGoodsLines(lines));
        const rows = lines.map((l, i) =>
          clean({
            LineNumber: i + 1,
            Номенклатура_Key: l.nomenclatureRef,
            Количество: l.quantity,
            Цена: l.price,
            Сумма: Math.round(l.quantity * l.price * 100) / 100,
            ...lineAcc(l.nomenclatureRef),
          }),
        );
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          Склад_Key: warehouseKey,
          ИнвентаризацияТоваровНаСкладе_Key: inventoryRef,
          СуммаДокумента: rowsTotal(rows),
          Товары: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.warehouse.create_writeoff",
    {
      title: "Создать списание товаров",
      description:
        "Создаёт документ «Списание товаров» (недостача/порча). НЕПРОВЕДЁННЫЙ; провести — post_document " +
        "(проводки Дт 94 Кт 41). Можно указать документ-основание — инвентаризацию. dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        warehouse: z.string().optional().describe("Название склада (если несколько)"),
        inventoryRef: z.string().optional().describe("Ref_Key инвентаризации-основания (необязательно)"),
        date: z.string().optional().describe("Дата YYYY-MM-DD (по умолчанию сегодня)"),
        lines: whLines,
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({ database, organization, warehouse, inventoryRef, date, lines, confirm }) =>
      guard("write.warehouse.create_writeoff", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.writeoff, "Документ «Списание товаров»");
        const org = await resolveOrg(conn, organization);
        const warehouseKey = await resolveWarehouse(conn, warehouse);
        const lineAcc = await goodsOnlyAccounts(conn, org.key, toGoodsLines(lines));
        const rows = lines.map((l, i) =>
          clean({
            LineNumber: i + 1,
            Номенклатура_Key: l.nomenclatureRef,
            Количество: l.quantity,
            Цена: l.price,
            Сумма: Math.round(l.quantity * l.price * 100) / 100,
            ...lineAcc(l.nomenclatureRef),
          }),
        );
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          Склад_Key: warehouseKey,
          ИнвентаризацияТоваровНаСкладе_Key: inventoryRef,
          СуммаДокумента: rowsTotal(rows),
          Товары: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.warehouse.create_inventory",
    {
      title: "Создать инвентаризацию товаров",
      description:
        "Создаёт документ «Инвентаризация товаров на складе» (сверка факт/учёт). Документ НЕ проводится " +
        "(движений не делает) — служит основанием для оприходования/списания. dry-run/confirm. " +
        "Для каждой позиции: фактическое и учётное количество.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        warehouse: z.string().optional().describe("Название склада (если несколько)"),
        date: z.string().optional().describe("Дата YYYY-MM-DD (по умолчанию сегодня)"),
        lines: z
          .array(
            z.object({
              nomenclatureRef: z.string().describe("Ref_Key номенклатуры"),
              factQuantity: z.number().nonnegative().describe("Фактическое количество"),
              accountingQuantity: z.number().nonnegative().describe("Количество по учёту"),
              price: z.number().nonnegative().default(0).describe("Цена (для оценки)"),
            }),
          )
          .min(1)
          .describe("Позиции инвентаризации"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({ database, organization, warehouse, date, lines, confirm }) =>
      guard("write.warehouse.create_inventory", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(
          conn,
          DOCUMENTS.inventory,
          "Документ «Инвентаризация товаров на складе»",
        );
        const org = await resolveOrg(conn, organization);
        const warehouseKey = await resolveWarehouse(conn, warehouse);
        const lineAcc = await goodsOnlyAccounts(
          conn,
          org.key,
          lines.map((l) => ({
            nomenclatureRef: l.nomenclatureRef,
            quantity: l.factQuantity,
            price: l.price,
            vatRate: "БезНДС",
          })),
        );
        const rows = lines.map((l, i) =>
          clean({
            LineNumber: i + 1,
            Номенклатура_Key: l.nomenclatureRef,
            Количество: l.factQuantity,
            КоличествоУчет: l.accountingQuantity,
            Цена: l.price,
            Сумма: Math.round(l.factQuantity * l.price * 100) / 100,
            СуммаУчет: Math.round(l.accountingQuantity * l.price * 100) / 100,
            ...lineAcc(l.nomenclatureRef),
          }),
        );
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          Склад_Key: warehouseKey,
          Товары: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  const lineObject = saleLine;

  server.registerTool(
    "write.document.add_document_line",
    {
      title: "Добавить строку в документ",
      description:
        "Добавляет одну позицию в табличную часть «Товары» существующего НЕПРОВЕДЁННОГО документа " +
        "(счёт/поступление/реализация), сохраняя прежние строки со всеми их реквизитами " +
        "(содержание, счета учёта, номенклатурная группа). Только для баз с российскими счетами: в казахстанской базе " +
        "строки меняйте через write.document.update_document (tables), а аналитику затрат существующих строк " +
        "(статья, подразделение, контрагент, СубконтоЗатрат…) — через write.document.update_document_lines (analytics). dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Имя документа, напр. Document_РеализацияТоваровУслуг (префикс Document_ можно опустить)",
          ),
        ref: z.string().describe("Ref_Key документа (GUID)"),
        line: lineObject.describe("Добавляемая позиция"),
        confirm: confirmField,
      },
      outputSchema: patchResultSchema,
    },
    ({ database, entitySet, ref, line, confirm }) =>
      guard("write.document.add_document_line", async () => {
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        const info = await getDocInfo(conn, entitySet, ref.replace(/[{}']/g, ""));
        if (info.posted) return fail("Документ проведён. Сначала отмените проведение, затем меняйте строки.");
        const built = await buildSectionRows(
          conn,
          entitySet,
          info.orgKey,
          [line],
          info.section,
          info.rawRows,
        );
        if (!built)
          return fail(
            "Поддерживаются: счёт, поступление/реализация, акт услуг, возвраты, перемещение, оприходование, списание.",
          );
        const notes: string[] = [];
        const rows = built.rows;
        return patchLinesOrPreview(
          conn,
          entitySet,
          ref,
          // Вторая ТЧ остаётся как есть, но в сумму документа входит.
          { [info.section]: rows, СуммаДокумента: roundMoney(built.total + info.otherTotal) },
          confirm,
          { section: info.section, before: info.rawRows.length, expected: info.rawRows.length + 1 },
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
        "пересчитывается по строкам, если не задана явно в fields. changes — то же, что date + fields одним объектом " +
        "(ключ Date — дата копии). У ручной операции (Document_ОперацияБух) проводки НЕ копируются — после копии " +
        "запишите их write.accounting.set_operation_entries (documentRef — ref копии). " +
        "По умолчанию dry-run; запись — при confirm=true.",
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Имя документа, напр. Document_СчетНаОплатуПокупателю (префикс Document_ можно опустить)",
          ),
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
      },
      outputSchema: createResultSchema,
    },
    ({ database, entitySet, ref, date, fields, lines, changes, confirm }) =>
      guard("write.document.copy_document", async () => {
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        const guid = ref.replace(/[{}']/g, "");
        const source = await conn.client.getEntity(`${entitySet}(guid'${guid}')${buildQuery({})}`);
        const copySource = fingerprintWriteInput(entitySet, {
          source: normalizeEntity(entitySet, source, await conn.getMetadata()),
        });
        if (confirm) {
          const command = await conn.client.copyCommand(copySource);
          return createOrPreview(conn, entitySet, command, true, undefined, { verifiedContract: true });
        }
        const payload = { ...source };
        // changes — правки одним объектом (так их пишут модели): Date → дата копии, остальное — в реквизиты шапки.
        // Раньше ключ был неизвестен и молча отбрасывался: копии вставали «сегодня» с суммами образца (прод 17.11.2026).
        const { Date: changedDate, date: changedDay, ...changedFields } = changes ?? {};
        const changedWhen = changedDate ?? changedDay;
        payload["Date"] = docDate(date ?? (typeof changedWhen === "string" ? changedWhen : undefined));
        if (lines?.length) {
          const section = pickSection(
            {
              goods: payload["Товары"] as unknown[] | undefined,
              services: payload["Услуги"] as unknown[] | undefined,
            },
            {
              servicesAct: (DOCUMENTS.servicesAct as readonly string[]).includes(entitySet),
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
        const copy = stripForCopy({ ...payload, ...changedFields, ...fields });
        return createOrPreview(conn, entitySet, { ...copy, Posted: false }, false, undefined, { copySource });
      }),
  );

  server.registerTool(
    "write.document.remove_document_line",
    {
      title: "Удалить строку документа",
      description:
        "Удаляет строку (по номеру LineNumber, начиная с 1) из табличной части «Товары» существующего " +
        "НЕПРОВЕДЁННОГО документа. Нельзя удалить последнюю строку. dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Имя документа, напр. Document_РеализацияТоваровУслуг (префикс Document_ можно опустить)",
          ),
        ref: z.string().describe("Ref_Key документа (GUID)"),
        lineNumber: z.number().int().positive().describe("Номер строки (с 1)"),
        confirm: confirmField,
      },
      outputSchema: patchResultSchema,
    },
    ({ database, entitySet, ref, lineNumber, confirm }) =>
      guard("write.document.remove_document_line", async () => {
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        const info = await getDocInfo(conn, entitySet, ref.replace(/[{}']/g, ""));
        if (info.posted) return fail("Документ проведён. Сначала отмените проведение, затем меняйте строки.");
        const index = lineIndex(info.rawRows, lineNumber);
        const kept = info.rawRows.filter((_, i) => i !== index);
        if (kept.length === 0)
          return fail("Нельзя удалить последнюю строку — в документе должна остаться хотя бы одна позиция.");
        const built = await buildSectionRows(conn, entitySet, info.orgKey, [], info.section, kept);
        if (!built)
          return fail(
            "Поддерживаются: счёт, поступление/реализация, акт услуг, возвраты, перемещение, оприходование, списание.",
          );
        return patchLinesOrPreview(
          conn,
          entitySet,
          ref,
          // Вторая ТЧ остаётся как есть, но в сумму документа входит.
          { [info.section]: built.rows, СуммаДокумента: roundMoney(built.total + info.otherTotal) },
          confirm,
          { section: info.section, before: info.rawRows.length, expected: kept.length },
          info.snapshot,
        );
      }),
  );

  server.registerTool(
    "write.sales.create_act",
    {
      title: "Создать акт (реализация услуг)",
      description:
        "Создаёт «Реализация (акт, накладная)» с табличной частью УСЛУГИ (без склада/остатков). " +
        "Документ НЕПРОВЕДЁННЫЙ; проводки при проведении Дт 62 Кт 90.01 (без 41). " +
        "ВАЖНО для услуг: задавайте content в строке — это «Содержание», текст, который печатается " +
        "в акте и УПД (номер приложения, номер договора, период оказания). 1С его не заполнит. " +
        "Счета доходов/расходов при необходимости задаются явно (напр. 90.01.2 / 90.02.2). " +
        "dry-run/confirm. Контрагент — покупатель; позиции — услуги-номенклатура.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        counterpartyRef: z.string().describe("Ref_Key покупателя"),
        contractRef: z.string().optional().describe("Ref_Key договора"),
        date: z.string().optional().describe("Дата YYYY-MM-DD (по умолчанию сегодня)"),
        sumIncludesVat: z.boolean().default(true).describe("Сумма включает НДС"),
        incomeAccount: incomeAccountField.describe(
          "Счёт доходов для ВСЕХ строк (напр. «90.01.2»); счёт в строке важнее",
        ),
        expenseAccount: expenseAccountField.describe(
          "Счёт расходов для ВСЕХ строк (напр. «90.02.2»); счёт в строке важнее",
        ),
        orgBankAccount: orgBankAccountField,
        lines: z.array(lineObject).min(1).describe("Позиции-услуги"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      counterpartyRef,
      contractRef,
      date,
      sumIncludesVat,
      incomeAccount,
      expenseAccount,
      orgBankAccount,
      lines,
      confirm,
    }) =>
      guard("write.sales.create_act", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.sales, "Документ «Реализация товаров и услуг»");
        const org = await resolveOrg(conn, organization);
        const bank = await resolveOrgBankAccount(conn, org.key, orgBankAccount);
        const { settlement, lineAccountsFor } = await goodsAccounts(conn, org.key, lines, "service", {
          income: incomeAccount,
          expense: expenseAccount,
        });
        const rows = buildGoodsRows(lines, lineAccountsFor);
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          ВидОперации: "Услуги", // иначе табличная часть «Услуги» не сохраняется
          Организация_Key: org.key,
          Контрагент_Key: counterpartyRef,
          ДоговорКонтрагента_Key: contractRef,
          СчетУчетаРасчетовСКонтрагентом_Key: settlement,
          БанковскийСчетОрганизации_Key: bank,
          СуммаВключаетНДС: sumIncludesVat,
          СуммаДокумента: rowsTotal(rows),
          Услуги: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.sales.create_services_act",
    {
      title: "Создать акт об оказании услуг",
      description:
        "Создаёт «Акт об оказании производственных услуг» (услуги с учётом доходов/расходов по " +
        "номенклатурной группе). Отличается от create_act тем, что требует номенклатурную группу " +
        "(субконто счёта 90.01) — она НЕ угадывается. Проводки Дт 62 Кт 90.01, НДС 90.03. " +
        "НЕПРОВЕДЁННЫЙ; провести — post_document. dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        counterpartyRef: z.string().describe("Ref_Key покупателя"),
        contractRef: z.string().optional().describe("Ref_Key договора"),
        nomenclatureGroupRef: z
          .string()
          .describe(
            "Ref_Key номенклатурной группы (ОБЯЗАТЕЛЬНО, субконто счёта доходов 90.01 — не угадывается)",
          ),
        date: z.string().optional().describe("Дата YYYY-MM-DD (по умолчанию сегодня)"),
        sumIncludesVat: z.boolean().default(true).describe("Сумма включает НДС"),
        incomeAccount: incomeAccountField.describe(
          "Счёт доходов для ВСЕХ строк (напр. «90.01.2»); счёт в строке важнее",
        ),
        expenseAccount: expenseAccountField.describe(
          "Счёт расходов для ВСЕХ строк (напр. «90.02.2»); счёт в строке важнее",
        ),
        lines: z.array(lineObject).min(1).describe("Позиции-услуги"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      counterpartyRef,
      contractRef,
      nomenclatureGroupRef,
      date,
      sumIncludesVat,
      incomeAccount,
      expenseAccount,
      lines,
      confirm,
    }) =>
      guard("write.sales.create_services_act", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(
          conn,
          DOCUMENTS.servicesAct,
          "Документ «Акт об оказании производственных услуг»",
        );
        const org = await resolveOrg(conn, organization);
        const { settlement, lineAccountsFor } = await goodsAccounts(conn, org.key, lines, "service", {
          income: incomeAccount,
          expense: expenseAccount,
        });
        const grpSet = resolveEntity(CATALOGS.nomenclatureGroups, await conn.available());
        const grpSubconto = grpSet
          ? { Субконто: nomenclatureGroupRef, Субконто_Type: `StandardODATA.${grpSet}` }
          : {};
        const rows = lines.map((l, i) =>
          clean({
            LineNumber: i + 1,
            Номенклатура_Key: l.nomenclatureRef,
            Содержание: l.content,
            Количество: l.quantity,
            Цена: l.price,
            Сумма: lineSum(l),
            СтавкаНДС: ruVatRate(l.vatRate),
            НоменклатурнаяГруппа_Key: nomenclatureGroupRef,
            ...grpSubconto,
            ...lineAccountsFor(l),
          }),
        );
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          Организация_Key: org.key,
          Контрагент_Key: counterpartyRef,
          ДоговорКонтрагента_Key: contractRef,
          НоменклатурнаяГруппа_Key: nomenclatureGroupRef,
          СчетУчетаРасчетовСКонтрагентом_Key: settlement,
          СуммаВключаетНДС: sumIncludesVat,
          СуммаДокумента: rowsTotal(rows),
          Услуги: rows,
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.money.create_payment",
    {
      title: "Создать оплату от покупателя",
      description:
        "Создаёт «Поступление на расчётный счёт» (оплата от покупателя) на сумму, по контрагенту и договору. " +
        "Документ НЕПРОВЕДЁННЫЙ; при проведении проводка Дт 51 Кт 62. " +
        "Банковский счёт организации берётся по названию или первый. dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        counterpartyRef: z.string().describe("Ref_Key покупателя"),
        contractRef: z.string().describe("Ref_Key договора"),
        amount: z.number().positive().describe("Сумма оплаты"),
        orgBankAccount: orgBankAccountField,
        date: z.string().optional().describe("Дата YYYY-MM-DD (по умолчанию сегодня)"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({ database, organization, counterpartyRef, contractRef, amount, orgBankAccount, date, confirm }) =>
      guard("write.money.create_payment", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.bankIn, "Документ «Поступление на расчётный счёт»");
        const org = await resolveOrg(conn, organization);
        const bank = await resolveOrgBankAccount(conn, org.key, orgBankAccount);
        const codes = await accountsByCode(conn, ["62.01", "62", "62.02"]);
        const settle = pickAccount(codes, "62.01", "62");
        const advance = pickAccount(codes, "62.02");
        const cpSet = resolveEntity(CATALOGS.counterparties, await conn.available());
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          ВидОперации: "ОплатаПокупателя",
          Организация_Key: org.key,
          СчетОрганизации_Key: bank,
          Контрагент: counterpartyRef,
          ...(cpSet ? { Контрагент_Type: `StandardODATA.${cpSet}` } : {}),
          ДоговорКонтрагента_Key: contractRef,
          СуммаДокумента: amount,
          СчетУчетаРасчетовСКонтрагентом_Key: settle,
          РасшифровкаПлатежа: [
            clean({
              LineNumber: 1,
              ДоговорКонтрагента_Key: contractRef,
              СпособПогашенияЗадолженности: "Автоматически", // иначе платёж не распределяется и нет проводок
              СуммаПлатежа: amount,
              СтавкаНДС: "БезНДС",
              СчетУчетаРасчетовСКонтрагентом_Key: settle,
              СчетУчетаРасчетовПоАвансам_Key: advance,
            }),
          ],
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  // === Фаза 2: денежные документы (списание с р/с, ПКО, РКО) ===

  /**
   * Строка «Расшифровка платежа» для взаиморасчётов с контрагентом. Заполняется
   * только для операций оплаты поставщику/от покупателя при заданном договоре —
   * иначе платёж без взаиморасчётов (налог/ЗП/взнос), ТЧ не нужна.
   */
  async function buildSettlementRow(
    conn: Connection,
    operationKind: string,
    contractRef: string | undefined,
    amount: number,
  ): Promise<{ settle?: string; row: Record<string, unknown> } | undefined> {
    const supplier = /Поставщик/i.test(operationKind);
    const customer = /Покупател/i.test(operationKind);
    if (!contractRef || (!supplier && !customer)) return undefined;
    const codes = await accountsByCode(conn, supplier ? ["60.01", "60", "60.02"] : ["62.01", "62", "62.02"]);
    const settle = pickAccount(codes, supplier ? "60.01" : "62.01", supplier ? "60" : "62");
    const advance = pickAccount(codes, supplier ? "60.02" : "62.02");
    return {
      settle,
      row: clean({
        LineNumber: 1,
        ДоговорКонтрагента_Key: contractRef,
        СпособПогашенияЗадолженности: "Автоматически",
        СуммаПлатежа: amount,
        СтавкаНДС: "БезНДС",
        СчетУчетаРасчетовСКонтрагентом_Key: settle,
        СчетУчетаРасчетовПоАвансам_Key: advance,
      }),
    };
  }

  const cpTypeOf = async (conn: Connection): Promise<Record<string, string>> => {
    const cpSet = resolveEntity(CATALOGS.counterparties, await conn.available());
    return cpSet ? { Контрагент_Type: `StandardODATA.${cpSet}` } : {};
  };

  server.registerTool(
    "write.money.create_bank_writeoff",
    {
      title: "Создать списание с расчётного счёта",
      description:
        "Создаёт документ «Списание с расчётного счёта» (исходящий платёж с банка). НЕПРОВЕДЁННЫЙ; " +
        "провести — post_document. Вид операции ОБЯЗАТЕЛЕН и не угадывается (напр. «ОплатаПоставщику», " +
        "«ПеречислениеНалога», «ПеречислениеЗП», «ПереводНаДругойСчет», «ПрочееСписание»). " +
        "Для оплаты поставщику с договором заполняется расшифровка (сч. 60). dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        operationKind: z
          .string()
          .describe(
            "Вид операции (ОБЯЗАТЕЛЬНО, не угадывать): ОплатаПоставщику / ПеречислениеНалога / ПеречислениеЗП / ПереводНаДругойСчет / ПрочееСписание …",
          ),
        amount: z.number().positive().describe("Сумма списания"),
        counterpartyRef: z.string().optional().describe("Ref_Key контрагента (для расчётов)"),
        contractRef: z.string().optional().describe("Ref_Key договора (для расшифровки взаиморасчётов)"),
        purposeText: z.string().optional().describe("Назначение платежа (текст)"),
        cashflowItemRef: z.string().optional().describe("Ref_Key статьи ДДС"),
        orgBankAccount: orgBankAccountField,
        date: z.string().optional().describe("Дата YYYY-MM-DD (по умолчанию сегодня)"),
        comment: z.string().optional().describe("Комментарий"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({
      database,
      organization,
      operationKind,
      amount,
      counterpartyRef,
      contractRef,
      purposeText,
      cashflowItemRef,
      orgBankAccount,
      date,
      comment,
      confirm,
    }) =>
      guard("write.money.create_bank_writeoff", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.bankOut, "Документ «Списание с расчётного счёта»");
        const org = await resolveOrg(conn, organization);
        const bank = await resolveOrgBankAccount(conn, org.key, orgBankAccount);
        const bd = await buildSettlementRow(conn, operationKind, contractRef, amount);
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          ВидОперации: operationKind,
          Организация_Key: org.key,
          СчетОрганизации_Key: bank,
          ...(counterpartyRef ? { Контрагент: counterpartyRef, ...(await cpTypeOf(conn)) } : {}),
          ДоговорКонтрагента_Key: contractRef,
          СуммаДокумента: amount,
          НазначениеПлатежа: purposeText,
          СтатьяДвиженияДенежныхСредств_Key: cashflowItemRef,
          Комментарий: comment,
          СчетУчетаРасчетовСКонтрагентом_Key: bd?.settle,
          ...(bd ? { РасшифровкаПлатежа: [bd.row] } : {}),
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  const cashDocInput = {
    database: databaseField,
    organization: organizationField,
    operationKind: z.string().describe("Вид операции (ОБЯЗАТЕЛЬНО, не угадывать)"),
    amount: z.number().positive().describe("Сумма"),
    cashRef: z.string().optional().describe("Ref_Key кассы организации (СчетКасса)"),
    counterpartyRef: z.string().optional().describe("Ref_Key контрагента (для расчётов)"),
    contractRef: z.string().optional().describe("Ref_Key договора"),
    basis: z.string().optional().describe("Основание (текст)"),
    cashflowItemRef: z.string().optional().describe("Ref_Key статьи ДДС"),
    date: z.string().optional().describe("Дата YYYY-MM-DD (по умолчанию сегодня)"),
    comment: z.string().optional().describe("Комментарий"),
    confirm: confirmField,
  };

  const buildCashPayload = async (
    conn: Connection,
    org: { key: string },
    a: {
      operationKind: string;
      amount: number;
      cashRef?: string;
      counterpartyRef?: string;
      contractRef?: string;
      basis?: string;
      cashflowItemRef?: string;
      date?: string;
      comment?: string;
    },
  ): Promise<Record<string, unknown>> => {
    const bd = await buildSettlementRow(conn, a.operationKind, a.contractRef, a.amount);
    return clean({
      Date: docDate(a.date),
      Posted: false,
      ВидОперации: a.operationKind,
      Организация_Key: org.key,
      СчетКасса_Key: a.cashRef,
      ...(a.counterpartyRef ? { Контрагент: a.counterpartyRef, ...(await cpTypeOf(conn)) } : {}),
      ДоговорКонтрагента_Key: a.contractRef,
      СуммаДокумента: a.amount,
      Основание: a.basis,
      СтатьяДвиженияДенежныхСредств_Key: a.cashflowItemRef,
      Комментарий: a.comment,
      СчетУчетаРасчетовСКонтрагентом_Key: bd?.settle,
      ...(bd ? { РасшифровкаПлатежа: [bd.row] } : {}),
    });
  };

  server.registerTool(
    "write.money.create_cash_receipt",
    {
      title: "Создать приходный кассовый ордер (ПКО)",
      description:
        "Создаёт «Приходный кассовый ордер» (приём наличных в кассу). НЕПРОВЕДЁННЫЙ; провести — post_document. " +
        "Вид операции ОБЯЗАТЕЛЕН (напр. «ОплатаПокупателя», «ПрочийПриход», «ПолучениеНаличныхВБанке», " +
        "«ВозвратОтПодотчетногоЛица»). " +
        "dry-run/confirm.",
      inputSchema: cashDocInput,
      outputSchema: createResultSchema,
    },
    (a) =>
      guard("write.money.create_cash_receipt", async () => {
        const conn = ctx.db(a.database);
        const set = await requireEntity(conn, DOCUMENTS.cashIn, "Документ «Приходный кассовый ордер»");
        const org = await resolveOrg(conn, a.organization);
        const payload = await buildCashPayload(conn, org, a);
        return createOrPreview(conn, set, payload, a.confirm);
      }),
  );

  server.registerTool(
    "write.money.create_cash_payment",
    {
      title: "Создать расходный кассовый ордер (РКО)",
      description:
        "Создаёт «Расходный кассовый ордер» (выдача наличных из кассы). НЕПРОВЕДЁННЫЙ; провести — post_document. " +
        "Вид операции ОБЯЗАТЕЛЕН (напр. «ОплатаПоставщику», «ВыдачаПодотчетномуЛицу», «ВзносНаличнымиВБанк», " +
        "«ВыплатаЗаработнойПлатыПоВедомостям»). dry-run/confirm.",
      inputSchema: cashDocInput,
      outputSchema: createResultSchema,
    },
    (a) =>
      guard("write.money.create_cash_payment", async () => {
        const conn = ctx.db(a.database);
        const set = await requireEntity(conn, DOCUMENTS.cashOut, "Документ «Расходный кассовый ордер»");
        const org = await resolveOrg(conn, a.organization);
        const payload = await buildCashPayload(conn, org, a);
        return createOrPreview(conn, set, payload, a.confirm);
      }),
  );

  server.registerTool(
    "write.sales.create_issued_invoice",
    {
      title: "Создать счёт-фактуру выданный",
      description:
        "Создаёт «Счёт-фактура выданный» НА ОСНОВАНИИ реализации (или иного документа отгрузки). " +
        "Реквизиты (организация, контрагент, договор, суммы, НДС) наследуются от документа-основания. " +
        "НЕПРОВЕДЁННЫЙ; провести — post_document. dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        baseDocumentRef: z.string().describe("Ref_Key документа-основания (реализация товаров и услуг)"),
        baseDocumentEntity: z
          .string()
          .optional()
          .describe(
            "Имя набора документа-основания, если это не «Реализация…» (напр. Document_ОтчетКомитентуОПродажах)",
          ),
        operationCode: z.string().optional().describe("Код вида операции (по умолчанию 01)"),
        date: z.string().optional().describe("Дата и дата выставления YYYY-MM-DD (по умолчанию сегодня)"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({ database, baseDocumentRef, baseDocumentEntity, operationCode, date, confirm }) =>
      guard("write.sales.create_issued_invoice", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, DOCUMENTS.issuedInvoice, "Документ «Счёт-фактура выданный»");
        const baseSet =
          baseDocumentEntity ??
          (await requireEntity(conn, DOCUMENTS.sales, "Документ-основание «Реализация товаров и услуг»"));
        const b = await invoiceBasis(conn, baseSet, baseDocumentRef);
        const d = docDate(date);
        const baseGuid = baseDocumentRef.replace(/[{}']/g, "");
        const baseRow = clean({
          LineNumber: 1,
          ДокументОснование: baseGuid,
          ДокументОснование_Type: `StandardODATA.${baseSet}`,
        });
        const payload = clean({
          Date: d,
          Posted: false,
          ВидСчетаФактуры: "НаРеализацию",
          Организация_Key: b.org,
          Контрагент_Key: b.counterparty,
          ДоговорКонтрагента_Key: b.contract,
          ДокументОснование: baseGuid,
          ДокументОснование_Type: `StandardODATA.${baseSet}`,
          ДатаВыставления: d,
          КодВидаОперации: operationCode ?? "01",
          СуммаДокумента: b.total,
          СуммаНДСДокумента: b.vat,
          ДокументыОснования: [baseRow],
        });
        return createOrPreview(conn, set, payload, confirm);
      }),
  );

  server.registerTool(
    "write.purchase.create_received_invoice",
    {
      title: "Создать счёт-фактуру полученный",
      description:
        "Создаёт «Счёт-фактура полученный» НА ОСНОВАНИИ поступления товаров и услуг. " +
        "Реквизиты наследуются от основания; дату входящего счёта-фактуры продавца указывают вручную " +
        "(в поступлении её нет). НЕПРОВЕДЁННЫЙ; провести — post_document. dry-run/confirm.",
      inputSchema: {
        database: databaseField,
        baseDocumentRef: z.string().describe("Ref_Key документа-основания (поступление товаров и услуг)"),
        baseDocumentEntity: z
          .string()
          .optional()
          .describe("Имя набора документа-основания, если это не «Поступление…»"),
        incomingDate: z.string().optional().describe("Дата входящего счёта-фактуры продавца YYYY-MM-DD"),
        operationCode: z.string().optional().describe("Код вида операции (по умолчанию 01)"),
        date: z.string().optional().describe("Дата регистрации YYYY-MM-DD (по умолчанию сегодня)"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({ database, baseDocumentRef, baseDocumentEntity, incomingDate, operationCode, date, confirm }) =>
      guard("write.purchase.create_received_invoice", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(
          conn,
          DOCUMENTS.receivedInvoice,
          "Документ «Счёт-фактура полученный»",
        );
        const baseSet =
          baseDocumentEntity ??
          (await requireEntity(
            conn,
            DOCUMENTS.purchases,
            "Документ-основание «Поступление товаров и услуг»",
          ));
        const b = await invoiceBasis(conn, baseSet, baseDocumentRef);
        const baseGuid = baseDocumentRef.replace(/[{}']/g, "");
        const baseRow = clean({
          LineNumber: 1,
          ДокументОснование: baseGuid,
          ДокументОснование_Type: `StandardODATA.${baseSet}`,
        });
        const payload = clean({
          Date: docDate(date),
          Posted: false,
          ВидСчетаФактуры: "НаПоступление",
          Организация_Key: b.org,
          Контрагент_Key: b.counterparty,
          ДоговорКонтрагента_Key: b.contract,
          ДатаВходящегоДокумента: incomingDate ? odataDate(new Date(`${incomingDate}T00:00:00`)) : undefined,
          ДокументОснование: baseGuid,
          ДокументОснование_Type: `StandardODATA.${baseSet}`,
          НДСПредъявленКВычету: true,
          КодВидаОперации: operationCode ?? "01",
          СуммаДокумента: b.total,
          СуммаНДСДокумента: b.vat,
          ДокументыОснования: [baseRow],
        });
        return createOrPreview(conn, set, payload, confirm);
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
      inputSchema: {
        database: databaseField,
        ownerRef: z.string().describe("Ref_Key владельца счёта (контрагент или организация)"),
        ownerKind: z
          .enum(["counterparty", "organization"])
          .default("counterparty")
          .describe(
            "Тип владельца: counterparty (Catalog_Контрагенты) или organization (Catalog_Организации)",
          ),
        accountNumber: z.string().min(1).describe("Номер расчётного счёта"),
        bik: z.string().min(1).describe("БИК банка (ищется в справочнике «Банки»)"),
        currency: z.string().optional().describe("Валюта (код/название; РФ — 643, Казахстан — 398/KZT)"),
        label: z.string().optional().describe("Наименование счёта (по умолчанию — номер счёта)"),
        makeMain: z.boolean().default(false).describe("Сделать основным банковским счётом владельца"),
        confirm: confirmField,
      },
      outputSchema: createResultSchema,
    },
    ({ database, ownerRef, ownerKind, accountNumber: rawNumber, bik, currency, label, makeMain, confirm }) =>
      guard("write.counterparty.create_bank_account", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, CATALOGS.bankAccounts, "Справочник «Банковские счета»");
        const accountNumber = compactIdentifier(rawNumber);
        if (!accountNumber) throw new InputError("Укажите номер банковского счёта.");
        const bank = await resolveBankByBik(conn, bik);
        const kz = await isKazakhstan(conn);
        const cur = currency
          ? await resolveCurrency(conn, currency)
          : kz
            ? {
                ref:
                  (await tengeRef(conn)) ??
                  (await resolveCatalogItem(conn, CATALOGS.currencies, "Справочник «Валюты»", "398")).ref,
              }
            : await resolveCatalogItem(conn, CATALOGS.currencies, "Справочник «Валюты»", "643");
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
      inputSchema: {
        database: databaseField,
        ownerRef: z.string().describe("Ref_Key контрагента"),
        name: z.string().min(1).describe("ФИО (наименование контактного лица)"),
        lastName: z.string().optional().describe("Фамилия"),
        firstName: z.string().optional().describe("Имя"),
        position: z.string().optional().describe("Должность (напр. «Директор»)"),
        makeMain: z.boolean().default(false).describe("Сделать основным контактным лицом контрагента"),
        confirm: confirmField,
      },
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
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .default("Catalog_Контрагенты")
          .describe("Иерархический справочник (по умолчанию Catalog_Контрагенты)"),
        name: z.string().min(1).describe("Название папки"),
        parent: z.string().optional().describe("Родительская папка — имя или Ref_Key (для вложенности)"),
        confirm: confirmField,
      },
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
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .default("Catalog_Контрагенты")
          .describe("Справочник (по умолчанию Catalog_Контрагенты)"),
        ref: z.string().describe("Ref_Key перемещаемого элемента"),
        folder: z.string().describe("Папка назначения — имя или Ref_Key"),
        confirm: confirmField,
      },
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
