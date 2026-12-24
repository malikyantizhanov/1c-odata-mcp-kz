import { activeDocument } from "../odata/active-documents.js";
import { guidOf, sameReferenceValue, sameRef } from "../odata/guid.js";
import { checkingPreview } from "../odata/write-operation-context.js";
import { fromReadable, type Loose, type ReadableContext } from "./readable-write.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError, ProblemError } from "../errors.js";
import { documentPostedProblem, POSTED_EDIT_TEXT } from "./problem.js";
import { nameSimilarity } from "../odata/resource-names.js";
import { ensurePublished } from "../odata/publication.js";
import { fetchAll, fetchMatches } from "../odata/pagination.js";
import { and, buildQuery, cmp, odataGuid } from "../odata/query.js";
import { documentAmounts } from "../odata/document-totals.js";
import { createDocumentResultSchema, patchResultSchema } from "../schemas/output.js";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import { databaseField, guard, ok, organizationField } from "./_shared.js";
import { confirmField, createOrPreview, patchLinesOrPreview, resolveOrg } from "./write.js";
import { isKazakhstan } from "./write-kz.js";
import { ahead, readReferences } from "./read-ahead.js";
import { sharesReads } from "../odata/read-scope.js";
import { currencyRows } from "./currency-kz.js";
import { changedSlotAccount, fillCompositeTypes, fillSubcontoTypes, retainEmptyTypes } from "./subconto.js";
import { fillTaxAccounting } from "./tax-accounts.js";
import { fillPoaSupplier } from "./poa-supplier.js";
import { fillPoaTerm } from "./poa-term.js";
import { ensureHeaderCurrency } from "./header-currency.js";
import { fillSettlementRates } from "./settlement-rate.js";
import { fillLineUnits } from "./line-units.js";
import { payrollSumNotes } from "./payroll-sums.js";
import {
  enumNotes,
  fillFromSample,
  kzCreateNotes,
  paymentCodeNotes,
  resolveAccountCodes,
  vatRateNotes,
} from "./kz-flow.js";
import { applyStatementDate, docDate } from "../odata/kz-time.js";

/**
 * Общая запись документов казахстанской базы: создать, изменить шапку и табличные части. Проведение —
 * write.document.post_document. Суммы, ставки и расчёты задаёт вызывающий (агент): MCP их не считает,
 * а проверяет имена полей по $metadata базы и не даёт править проведённый документ.
 */

type Scalar = string | number | boolean | null;
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
/** Значение поля: как в 1С (скаляр) или ссылка в понятном виде {guid?, name?, code?, type?} — как в читаемом виде. */
const loose = z.union([
  scalar,
  z.object({
    guid: z.string().optional(),
    ref: z.string().optional(),
    id: z.string().optional(),
    name: z.string().optional(),
    code: z.string().optional(),
    type: z.string().optional(),
  }),
]);
const fieldsShape = z
  .record(z.string(), loose)
  .describe(
    "Реквизиты шапки — в понятных полях, как в read.document.get_document: " +
      '{"counterparty":"ИП Алексеев","contract":{"name":"Договор №2"},"currency":"KZT","knp":"859","comment":"…"}; ' +
      "ссылка — guid, {guid}, {ref}, {name} или просто название (контрагент — и БИН/ИИН): найдётся в справочнике; " +
      "понятное имя ляжет в реквизит этого документа (currency — Валюта или ВалютаДокумента). " +
      'Можно и реквизитами 1С: {"Контрагент_Key":"<GUID>"}. Даты — YYYY-MM-DD.',
  );
const tablesShape = z
  .record(z.string(), z.array(z.record(z.string(), loose)))
  .describe(
    'Табличные части: {"services":[{"nomenclature":"Стирка белья","quantity":1,"price":170050,"sum":170050}]} ' +
      "(goods, services, fixed_assets …) или реквизитами 1С. Номер строки проставляется сам.",
  );

/** Служебные поля: их заполняет 1С или отдельные инструменты. */
const SERVICE_FIELDS: Record<string, string> = {
  Ref_Key: "ссылку назначает коннектор при предпросмотре",
  DataVersion: "версию данных ведёт 1С",
  Posted: "проводите через write.document.post_document",
  DeletionMark: "помечайте через write.entity.mark_for_deletion",
  LineNumber: "номер строки проставляется сам",
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Имя набора строк табличной части из типа поля: Collection(StandardODATA.<Набор>_RowType). */
export function rowEntitySet(type: string): string | undefined {
  return /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(type)?.[1];
}

const tableNames = (em: EntityMeta): string[] =>
  em.properties.filter((p) => rowEntitySet(p.type)).map((p) => p.name);

/** Проверяет имена полей по $metadata и приводит даты к формату 1С. */
export function normalizeFields(
  em: EntityMeta,
  fields: Record<string, Scalar>,
  where: string,
): Record<string, unknown> {
  const props = new Map(em.properties.map((p) => [p.name, p]));
  const out: Record<string, unknown> = {};
  const problems: string[] = [];
  const unknown: string[] = [];
  for (const [name, value] of Object.entries(fields)) {
    const prop = props.get(name);
    // Для правки входной LineNumber определяет источник сохраняемых полей. Номера на отправку задаёт normalizeTables.
    // (прод: «LineNumber — номер строки проставляется сам» отказывал 24 раза за 400 ч)
    if (name === "LineNumber") continue;
    if (SERVICE_FIELDS[name]) problems.push(`${name} — ${SERVICE_FIELDS[name]}`);
    else if (!prop) unknown.push(name);
    else if (rowEntitySet(prop.type)) problems.push(`${name} — табличная часть, передайте её в tables`);
    else
      out[name] =
        prop.type === "Edm.DateTime" && typeof value === "string" && DATE_ONLY.test(value)
          ? `${value}T00:00:00`
          : value;
  }
  let known: string[] = [];
  if (unknown.length) {
    known = em.properties
      .filter((p) => !SERVICE_FIELDS[p.name] && !rowEntitySet(p.type) && !p.name.endsWith("_Type"))
      .map((p) => p.name);
    problems.push(`нет полей ${unknown.join(", ")}; есть: ${known.join(", ")}`);
  }
  if (problems.length && unknown.length) {
    // Единый формат (этап 1): unknown_field, допустимые поля и ближайшее по написанию — текст прежний.
    const near = known
      .map((k) => ({ k, s: nameSimilarity(unknown[0]!.replace(/_Key$/, ""), k.replace(/_Key$/, "")) }))
      .filter((x) => x.s >= 0.75)
      .sort((a, b) => b.s - a.s)[0]?.k;
    throw new ProblemError({
      code: "unknown_field",
      what: `${where}: ${problems.join("; ")}.`,
      param: unknown[0]!,
      allowedValues: known,
      ...(near ? { suggestion: near } : {}),
      useTool: "read.schema.describe_entity",
    });
  }
  if (problems.length) throw new InputError(`${where}: ${problems.join("; ")}.`);
  return out;
}

/** Табличные части: имена и поля строк по $metadata, LineNumber по порядку. */
export async function normalizeTables(
  conn: Connection,
  em: EntityMeta,
  tables: Record<string, Array<Record<string, Scalar>>>,
): Promise<Record<string, Array<Record<string, unknown>>>> {
  const meta = await conn.getMetadata();
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const [name, rows] of Object.entries(tables)) {
    const prop = em.properties.find((p) => p.name === name);
    const rowSet = prop ? rowEntitySet(prop.type) : undefined;
    if (!rowSet) {
      throw new InputError(
        `${em.entitySet}: нет табличной части «${name}»; есть: ${tableNames(em).join(", ") || "нет"}.`,
      );
    }
    const rowMeta = meta.entities.get(rowSet);
    out[name] = rows.map((row, i) => ({
      ...(rowMeta ? normalizeFields(rowMeta, row, `${name}, строка ${i + 1}`) : row),
      LineNumber: i + 1,
    }));
  }
  return out;
}

const ACCRUAL_DOC = "Document_НачислениеЗарплатыРаботникамОрганизаций";
const EMPTY_REF = "00000000-0000-0000-0000-000000000000";

/**
 * Начисления тех же сотрудников за тот же месяц. Агент однажды начислил оклад повторно, не проверив месяц.
 * Не запрещаем — премия или доплата отдельным документом законны, — но говорим об этом в предпросмотре.
 */
async function sameMonthAccruals(conn: Connection, payload: Record<string, unknown>): Promise<string[]> {
  const period = payload["ПериодРегистрации"];
  const lines = payload["Начисления"];
  if (typeof period !== "string" || !Array.isArray(lines)) return [];
  const people = new Set(
    (lines as Array<Record<string, unknown>>)
      .flatMap((r) => [r["Сотрудник_Key"], r["Физлицо_Key"]])
      .filter((v): v is string => typeof v === "string" && !sameRef(v, EMPTY_REF))
      .map(guidOf),
  );
  if (!people.size) return [];
  const org = payload["Организация_Key"];
  const rows = await fetchMatches(
    conn.client,
    ACCRUAL_DOC,
    {
      filter: and(
        cmp("ПериодРегистрации", "eq", `datetime'${period}'`),
        cmp("DeletionMark", "eq", "false"),
        typeof org === "string" ? cmp("Организация_Key", "eq", odataGuid(org)) : undefined,
      ),
      select: ["Number", "Date", "Posted", "Начисления"],
    },
    conn.behavior.pageSize,
    (d) =>
      ((d["Начисления"] as ODataEntity[] | undefined) ?? []).some(
        (r) => people.has(guidOf(String(r["Сотрудник_Key"]))) || people.has(guidOf(String(r["Физлицо_Key"]))),
      ),
  );
  const found = rows.map(
    (d) =>
      `№ ${String(d["Number"])} от ${String(d["Date"]).slice(0, 10)}${d["Posted"] === true ? " (проведён)" : ""}`,
  );
  return found.length
    ? [
        `У этих сотрудников уже есть начисление за этот месяц: ${found.join(", ")}. Оклад повторно не начисляйте — ` +
          "отдельный документ нужен только для другого начисления (премия, доплата). Проверьте read.payroll.get_accruals.",
      ]
    : [];
}

const SINGLE_PAYMENT_DOC = "Document_РасчетЕдиногоПлатежа";
/** Классические расчёты налогов с зарплаты: при едином платеже (ЕП) эти налоги уже в нём. */
const CLASSIC_TAX_DOCS = ["Document_РасчетУдержанийРаботниковОрганизаций", "Document_РасчетСНиСО"];

/**
 * Классический расчёт налогов для сотрудника, у которого за месяц уже проведён единый платёж: агент однажды
 * посчитал ИПН/ОПВ/ВОСМС и СО/СН поверх ЕП, и налоги задвоились. Предупреждаем в предпросмотре.
 */
async function singlePaymentForMonth(conn: Connection, payload: Record<string, unknown>): Promise<string[]> {
  const period = payload["ПериодРегистрации"];
  const lines = payload["ФизическиеЛица"];
  if (typeof period !== "string" || !Array.isArray(lines)) return [];
  const people = new Set(
    (lines as Array<Record<string, unknown>>)
      .map((r) => r["ФизическоеЛицо_Key"])
      .filter((v): v is string => typeof v === "string" && !sameRef(v, EMPTY_REF))
      .map(guidOf),
  );
  if (!people.size || !(await conn.available()).has(SINGLE_PAYMENT_DOC)) return [];
  const org = payload["Организация_Key"];
  const rows = await fetchMatches(
    conn.client,
    SINGLE_PAYMENT_DOC,
    {
      filter: and(
        cmp("ПериодРегистрации", "eq", `datetime'${period}'`),
        cmp("Posted", "eq", "true"),
        typeof org === "string" ? cmp("Организация_Key", "eq", odataGuid(org)) : undefined,
      ),
      select: ["Number", "Date", "ИсчисленныйЕП"],
    },
    conn.behavior.pageSize,
    // Пустой расчёт ЕП (сумма 0) налогов не содержит — его не считаем.
    (d) =>
      ((d["ИсчисленныйЕП"] as ODataEntity[] | undefined) ?? []).some(
        (r) => people.has(guidOf(String(r["ФизЛицо_Key"]))) && Number(r["СуммаПлатежа"] ?? 0) !== 0,
      ),
  );
  const found = rows.map((d) => `№ ${String(d["Number"])} от ${String(d["Date"]).slice(0, 10)}`);
  return found.length
    ? [
        `За этот месяц у сотрудника уже проведён расчёт единого платежа (${found.join(", ")}): ИПН, ОПВ, ВОСМС, СО, ` +
          "ООСМС и ОПВР входят в ЕП, отдельный расчёт задвоит налоги. В отражении ЕП: Дт 3350 Кт 3231 (часть работника), " +
          "Дт <счёт затрат> Кт 3231 (часть работодателя).",
      ]
    : [];
}

/** Документ казахстанской базы, опубликованный в OData. Список разрешённых документов — в preflightTool. */
async function documentMeta(conn: Connection, entitySet: string): Promise<EntityMeta> {
  if (!(await isKazakhstan(conn))) {
    throw new InputError(
      "Запись доступна для 1С:Бухгалтерии для Казахстана. Проверьте профиль в read.system.capabilities.",
    );
  }
  ensurePublished(await conn.available(), entitySet);
  const em = (await conn.getMetadata()).entities.get(entitySet);
  if (!em) throw new InputError(`Документа ${entitySet} нет в $metadata базы.`);
  return em;
}

/** Параметры подготовки документа: общий путь create_document и профильных инструментов (поступление услуг). */
export interface PrepareDocumentArgs {
  organization?: string | undefined;
  entitySet: string;
  date?: string | undefined;
  fields?: Record<string, Scalar>;
  tables?: Record<string, Array<Record<string, Scalar>>>;
  sampleRef?: string | undefined;
  sampleEntitySet?: string | undefined;
  serviceSamples?: Array<{ ref: string; lineNumber: number } | undefined>;
  serviceAccounting?: Array<Record<string, Scalar> | undefined>;
  requireServiceArticles?: boolean;
  /** Образец, чтение которого вызывающий уже начал. */
  sampleRead?: (() => Promise<ODataEntity>) | undefined;
}

/** Действующий образец; помеченный на удаление или неподтверждённый — отказ. */
export function assertSample(sample: ODataEntity): void {
  if (activeDocument(sample)) return;
  throw new InputError(
    sample.DeletionMark === true
      ? "Образец помечен на удаление — такие документы не используют. Возьмите другой проведённый документ того же вида."
      : "Не удалось подтвердить, что образец не помечен на удаление. Проверьте документ в 1С.",
  );
}

/** Что взято из образца — словами для карточки. */
export function sampleNotes(sample: ODataEntity, filled: { filled: string[]; notes: string[] }): string[] {
  const notes = [...filled.notes];
  const number = String(sample["Number"] ?? "");
  if (filled.filled.length || !filled.notes.length)
    notes.push(
      filled.filled.length
        ? `Из образца № ${number} от ${String(sample["Date"] ?? "").slice(0, 10)} взяты настройки учёта: ${filled.filled.join("; ")}.`
        : `Образец № ${number}: все настройки учёта уже заданы или в образце пусты — ничего не подставлено.`,
    );
  if (sample["Posted"] !== true)
    notes.push("Образец не проведён — его счета 1С не проверяла; надёжнее взять проведённый документ.");
  return notes;
}

export const documentAhead = (conn: Connection, entitySet: string, ref: string) =>
  ahead(() => conn.client.getEntity(`${entitySet}(guid'${guidOf(ref)}')${buildQuery({})}`));

/** Всё, что проверки документа прочитают из справочников: одной волной, а не шаг за шагом. */
export async function readDocumentAhead(
  conn: Connection,
  em: EntityMeta,
  payload: Record<string, unknown>,
  needsOrganization: boolean,
  organization: string | undefined,
): Promise<void> {
  if (!sharesReads(conn.client)) return;
  const has = (name: string) => em.properties.some((p) => p.name === name);
  await Promise.all([
    readReferences(conn, em.entitySet, payload),
    needsOrganization ? resolveOrg(conn, organization).catch(() => undefined) : undefined,
    has("ВалютаДокумента_Key") ? currencyRows(conn).catch(() => undefined) : undefined,
    vatRateNames(conn),
  ]);
}

/**
 * Собирает payload документа казахстанской базы: проверка полей по $metadata, счета по кодам, настройки из образца,
 * типы субконто затрат (_Type), предупреждения. Запись — createOrPreview.
 */
export async function prepareDocument(
  conn: Connection,
  {
    organization,
    entitySet,
    date,
    fields = {},
    tables = {},
    sampleRef,
    sampleEntitySet,
    serviceSamples,
    serviceAccounting,
    requireServiceArticles,
    sampleRead,
  }: PrepareDocumentArgs,
): Promise<{
  payload: Record<string, unknown>;
  notes: string[];
  missingArticles: string[];
  currencyMismatch?: string | undefined;
  rateMismatch?: string | undefined;
}> {
  const em = await documentMeta(conn, entitySet);
  const header = normalizeFields(em, fields, entitySet);
  const hasOrg = em.properties.some((p) => p.name === "Организация_Key");
  const rows = await normalizeTables(conn, em, tables);
  const sampleSet = sampleEntitySet ?? entitySet;
  if (sampleRef && !/^Document_[\p{L}\p{N}_]+$/u.test(sampleSet))
    throw new InputError(`sampleEntitySet должен быть документом (Document_…), получено: ${sampleSet}.`);
  const readSample = sampleRead ?? (sampleRef ? documentAhead(conn, sampleSet, sampleRef) : undefined);
  await readDocumentAhead(
    conn,
    em,
    { ...header, ...rows },
    hasOrg && !header["Организация_Key"],
    organization,
  );
  const org = hasOrg && !header["Организация_Key"] ? await resolveOrg(conn, organization) : undefined;
  const when = docDate(date);
  let payload: Record<string, unknown> = {
    ...header,
    Date: when,
    Posted: false,
    ...(org ? { Организация_Key: org.key } : {}),
    ...rows,
  };
  const notes =
    entitySet === ACCRUAL_DOC
      ? await sameMonthAccruals(conn, payload)
      : CLASSIC_TAX_DOCS.includes(entitySet)
        ? await singlePaymentForMonth(conn, payload)
        : [];
  const codes = await resolveAccountCodes(conn, em, payload);
  payload = codes.payload;
  if (codes.resolved.length)
    notes.push(`Счета по кодам Типового плана заменены на ссылки: ${codes.resolved.join(", ")}.`);
  /** Образцы документа: их налоговые счета важнее общего соответствия. */
  const samples = new Map<string, ODataEntity>();
  if (sampleRef) {
    const sguid = guidOf(sampleRef);
    const sample = await readSample!();
    assertSample(sample);
    const selectedRows: Array<ODataEntity | undefined> = [];
    samples.set(sguid, sample);
    for (const choice of serviceSamples ?? []) {
      if (!choice) {
        selectedRows.push(undefined);
        continue;
      }
      const guid = odataGuid(choice.ref);
      const key = guidOf(choice.ref);
      let source = samples.get(key);
      if (!source) {
        source = await conn.client.getEntity(`${entitySet}(${guid})`);
        samples.set(key, source);
      }
      if (
        source["Posted"] !== true ||
        !activeDocument(source) ||
        !sameRef(source.Организация_Key, payload.Организация_Key)
      ) {
        throw new InputError("Для затрат нужен проведённый образец той же организации.");
      }
      const rows = source["Услуги"] as ODataEntity[] | undefined;
      const selected = rows?.find(
        (row, index) => Number(row["LineNumber"] ?? index + 1) === choice.lineNumber,
      );
      if (!selected) throw new InputError(`В образце отсутствует строка услуг № ${choice.lineNumber}.`);
      selectedRows.push(selected);
    }
    const filled = fillFromSample(
      await conn.getMetadata(),
      em,
      payload,
      sample,
      selectedRows,
      serviceAccounting,
    );
    payload = filled.payload;
    notes.push(...sampleNotes(sample, filled));
  }
  // Настройки образца добавили счета и аналитику — их карточки понадобятся проверкам ниже.
  if (sampleRef) await readReferences(conn, entitySet, payload);
  notes.push(...(await fillPoaSupplier(conn, entitySet, payload)));
  notes.push(...(await fillPoaTerm(conn, entitySet, payload)));
  const headerCurrency = await ensureHeaderCurrency(conn, entitySet, payload);
  payload = headerCurrency.payload;
  notes.push(...headerCurrency.notes);
  const rates = await fillSettlementRates(conn, em, payload);
  payload = rates.payload;
  notes.push(...rates.notes);
  const units = await fillLineUnits(conn, em, payload);
  payload = units.payload;
  notes.push(...units.notes);
  const tax = await fillTaxAccounting(conn, em, payload, [...samples.values()]);
  payload = tax.payload;
  notes.push(...tax.notes);
  const subconto = await fillSubcontoTypes(conn, em, payload, requireServiceArticles);
  payload = subconto.payload;
  notes.push(...subconto.notes);
  // Прочие составные поля (СубконтоДоходовБУn, СубконтоРасходов…): _Type по субконто счёта или справочнику ссылки.
  const composite = await fillCompositeTypes(conn, em, payload);
  payload = composite.payload;
  notes.push(...composite.notes);
  const { differing } = documentAmounts(payload);
  if (differing.size)
    throw new InputError(
      "Итоги документа не совпадают с суммами строк и режимом НДС. Проверьте " +
        [...differing].join(", ") +
        " и запросите новый предпросмотр.",
    );
  notes.push(...(await kzCreateNotes(conn, em, payload, { sampleUsed: !!sampleRef })));
  notes.push(...vatRateNotes(when, payload, em, await vatRateNames(conn)));
  applyStatementDate(entitySet, payload, { date, statement: fields.ДатаВыписки });
  return {
    payload,
    notes,
    missingArticles: subconto.missingArticles,
    currencyMismatch: headerCurrency.mismatch,
    rateMismatch: headerCurrency.rateMismatch,
  };
}

/** Параметры изменения документа: общий путь update_document и профильных инструментов (доверенность, комплектация). */
export interface PrepareDocumentPatchArgs {
  entitySet: string;
  ref: string;
  fields?: Record<string, Scalar>;
  tables?: Record<string, Array<Record<string, Scalar>>>;
}

const ROW_TOTALS = new Set(["Сумма", "СуммаНДС", "СуммаСНДС"]);
const emptyValue = (v: unknown): boolean =>
  v === null ||
  v === undefined ||
  v === "" ||
  v === false ||
  v === 0 ||
  v === EMPTY_REF ||
  /Undefined$/.test(String(v));

/** PATCH заменяет таблицу целиком. Переносим недостающие поля из строки с тем же
 * LineNumber. Явные null и пустая строка очищают значение. */
function keepRowColumns(
  em: EntityMeta,
  cur: ODataEntity,
  patch: Record<string, unknown>,
  input: PrepareDocumentPatchArgs["tables"],
): string[] {
  const tables = tableNames(em).filter((t) => Array.isArray(patch[t]));
  const kept: string[] = [];
  for (const t of tables) {
    const old = (Array.isArray(cur[t]) ? cur[t] : []) as ODataEntity[];
    const byNumber = new Map(old.map((r) => [Number(r.LineNumber), r]));
    if (byNumber.size !== old.length || [...byNumber.keys()].some((n) => !Number.isSafeInteger(n) || n < 1))
      throw new InputError(t + ": невозможно однозначно сопоставить прежние строки по LineNumber.");
    const used = new Set<number>();
    (patch[t] as Array<Record<string, unknown>>).forEach((row, i) => {
      const number = Number(input?.[t]?.[i]?.LineNumber ?? row.LineNumber);
      if (!Number.isSafeInteger(number) || number < 1 || used.has(number))
        throw new InputError(t + ": неверный или повторяющийся LineNumber.");
      used.add(number);
      const prev = byNumber.get(number);
      if (!prev) return;
      const nom = row["Номенклатура_Key"];
      const was = prev["Номенклатура_Key"];
      if (nom !== undefined && was !== undefined && !sameReferenceValue(nom, was)) return;
      const recalculate = Object.keys(row).some(
        (k) =>
          /Цена|Количество|СтавкаНДС|Скидк|Наценк|Коэффициент|^Сумма/.test(k) &&
          String(row[k]) !== String(prev[k]),
      );
      const names: string[] = [];
      // Значение и его тип переносим вместе, независимо от порядка ключей в ответе 1С.
      retainEmptyTypes(prev, row);
      const supplied = new Set(Object.keys(row));
      for (const [k, v] of Object.entries(prev)) {
        if (
          k === "LineNumber" ||
          k === "Ref_Key" ||
          (recalculate && ROW_TOTALS.has(k)) ||
          k.includes("@") ||
          supplied.has(k) ||
          changedSlotAccount(k, prev, row)
        )
          continue;
        if (k.endsWith("_Type") && supplied.has(k.slice(0, -5))) continue;
        row[k] = v;
        if (!k.endsWith("_Type") && !emptyValue(v)) names.push(k);
      }
      if (names.length) kept.push(`${t}, строка ${i + 1}: ${names.join(", ")}`);
    });
  }
  return kept.length ? [`Из прежних строк сохранено (в правке их не было): ${kept.join("; ")}.`] : [];
}

/**
 * Собирает patch документа казахстанской базы: проверка полей по $metadata, счета по кодам, типы субконто, предупреждения.
 * Проведённый и помеченный на удаление документ — InputError. Запись — patchOrPreview.
 */
export async function prepareDocumentPatch(
  conn: Connection,
  { entitySet, ref, fields = {}, tables = {} }: PrepareDocumentPatchArgs,
  editTool = "write.document.update_document",
): Promise<{ guid: string; patch: Record<string, unknown>; notes: string[]; snapshot: ODataEntity }> {
  const em = await documentMeta(conn, entitySet);
  if (!Object.keys(fields).length && !Object.keys(tables).length)
    throw new InputError("Не заданы fields или tables для изменения.");
  const guid = ref.replace(/[{}']/g, "");
  // Заголовок, сохраняемые колонки строк и DataVersion должны принадлежать одному чтению. Читаем ДО проверки полей:
  // правка проведённого документа — сразу 409 document_posted со шагами, а не ошибка имени поля (этап 1 REST).
  const doc = await conn.client.getEntity(`${entitySet}(guid'${guid}')${buildQuery({})}`);
  if (doc["DeletionMark"] === true)
    throw new ProblemError({
      code: "deletion_marked",
      what: "Документ помечен на удаление — не используйте его и не снимайте пометку: создайте новый документ.",
      param: "ref",
      status: 409,
    });
  if (doc["Posted"] === true)
    throw documentPostedProblem({ entitySet, ref: guid, tool: editTool, what: POSTED_EDIT_TEXT });
  const patch = (
    await resolveAccountCodes(conn, em, {
      ...normalizeFields(em, fields, entitySet),
      ...(await normalizeTables(conn, em, tables)),
    })
  ).payload;
  const notes = await fillPoaSupplier(conn, entitySet, patch, doc);
  retainEmptyTypes(doc, patch);
  notes.push(...keepRowColumns(em, doc, patch, tables));
  // единица и «К» строк по номенклатуре — после переноса прежних колонок (там могли быть пустая единица и К = 0)
  const units = await fillLineUnits(conn, em, patch);
  Object.assign(patch, units.payload);
  notes.push(...units.notes);
  if (entitySet === "Document_ПлатежноеПоручениеИсходящее") {
    const codes = Object.keys(patch).some(
      (k) => k === "КодБК" || k === "КодНазначенияПлатежа" || k === "ВидОперации",
    );
    if (codes) notes.push(...paymentCodeNotes({ ...doc, ...patch }));
  }
  notes.push(...enumNotes(entitySet, patch));
  // Курс взаиморасчётов в заменяемых строках — как при создании: дата и валюта — из документа (patch их может не нести)
  if (Object.keys(tables).length) {
    const rates = await fillSettlementRates(conn, em, { ...doc, ...patch });
    for (const t of Object.keys(patch)) if (Array.isArray(patch[t])) patch[t] = rates.payload[t];
    notes.push(...rates.notes);
  }
  // Субконто затрат в строках: _Type по виду субконто счёта, проверка типов, пустые слоты — как в create_document.
  const subconto = await fillSubcontoTypes(conn, em, patch);
  Object.assign(patch, subconto.payload);
  notes.push(...subconto.notes);
  const composite = await fillCompositeTypes(conn, em, patch);
  Object.assign(patch, composite.payload);
  notes.push(...composite.notes);
  if (patch["Оплачено"] === true && !patch["ДатаВыписки"]) {
    notes.push(
      "Оплачено=true ставят по факту списания/зачисления по выписке и с согласия пользователя; проверьте, что ДатаВыписки заполнена.",
    );
  }
  return { guid, patch, notes, snapshot: doc };
}

export function registerDocumentWriteTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "write.document.create_document",
    {
      title: "Создать документ (флоу бухгалтера: продажи, закупки, деньги, склад, зарплата, налоги)",
      description:
        "Создаёт документ казахстанской базы с заданными реквизитами шапки и табличными частями: реализация, " +
        "поступление, возвраты, счета-фактуры, ПП/платёжные ордера, ПКО/РКО, склад, авансовый отчёт, акт сверки, " +
        "закрытие месяца, зарплата и кадры — список, схемы проводок и нормы НК РК: read.system.kz_document_guide. " +
        "Счета учёта можно передать кодами Типового плана ('1330', для НУ — счёт Налогового плана) — сервер " +
        "подставит ссылки; или взять из образца (sampleRef, другого вида — sampleEntitySet). Суммы и ставки " +
        "считаете сами — 1С их не пересчитает. Состав полей — read.schema.describe_entity по документу и по " +
        "'<Документ>_<ТабличнаяЧасть>'; образец заполнения — read.document.get_document существующего документа " +
        "того же вида, лучше рассчитанного самой 1С по тому же сотруднику. Перед начислением проверьте месяц " +
        "(read.payroll.get_accruals): повторное начисление предпросмотр покажет в notes. Документы, помеченные на " +
        "удаление, не используйте. Документ создаётся непроведённым; провести — write.document.post_document. " +
        "Субконто затрат в строках (СубконтоЗатратБУ1..3 / НУ1..3) — составные ссылки: значение + <поле>_Type " +
        "('StandardODATA.Catalog_СтатьиЗатрат'); _Type сервер допишет по субконто счёта затрат и покажет итог в notes. " +
        "Так же для прочих составных полей (СубконтоДоходовБУn, СубконтоРасходов…): по субконто счёта строки или по " +
        "справочнику, где найден Ref_Key. Контрагент_Key — read.counterparty.find_counterparty; ДоговорКонтрагента_Key — " +
        "read.catalog.list_catalog (Catalog_ДоговорыКонтрагентов, owner=<Ref_Key контрагента>) или текстом («б/н», «Без " +
        "договора», «№ 12»); пустой договор: один подходящий или основной договор контрагента — подставится. Выбор " +
        "неочевиден (несколько без основного, текст подходит к нескольким договорам любого вида, договор не найден или " +
        "id не из этой базы, подходящих виду документа нет, а есть другие) — договор не подставляется: ошибка " +
        "ambiguous_reference / ref_not_found с договорами в candidates (основной — main; новый «Договор б/н» — " +
        "write.catalog.create_contract с details.create). Документ без договора — только явной пустой ссылкой " +
        "00000000-0000-0000-0000-000000000000. Вида нет в " +
        "базе РК — ошибка подскажет путь (акт услуг → write.sales.quick_sale). " +
        'Пример «Услуги»: {"Номенклатура_Key":"<GUID>","Количество":1,"Цена":1000,"Сумма":1000,"СчетЗатратБУ_Key":"7210",' +
        '"СубконтоЗатратБУ1":"<Ref_Key статьи затрат>","СубконтоЗатратБУ2":"<Ref_Key подразделения>"}; статью найдите ' +
        "read.catalog.list_catalog, для поступления услуг удобнее write.purchase.create_services_receipt. " +
        "Варианты ссылок по названию (контрагент, договор, услуга) — read.document.prepare_document; название в " +
        "*_Key ищется в справочнике (warnings autocorrected), неоднозначное — ошибка с кандидатами. " +
        "По умолчанию предпросмотр (dry-run); создание — при confirm=true после согласия пользователя.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        entitySet: z
          .string()
          .describe(
            "Документ, напр. Document_НачислениеЗарплатыРаботникамОрганизаций (префикс Document_ можно опустить)",
          ),
        date: z
          .string()
          .optional()
          .describe("Дата документа 'YYYY-MM-DD' или 'YYYY-MM-DDTHH:mm:ss' (по умолчанию — сейчас)"),
        fields: fieldsShape.default({}),
        tables: tablesShape.default({}),
        sampleRef: z
          .string()
          .optional()
          .describe(
            "Ref_Key образца — проведённого документа того же вида, сделанного в 1С. Из него берутся только настройки " +
              "учёта, которые вы не передали: счета (СчетУчета…, СчетДоходов…, СчетЗатрат…), субконто, ВидУчетаНУ, " +
              "вид операции НДС — в шапке и в строках (строка образца с той же номенклатурой, иначе первая). " +
              "Контрагент, суммы, даты, склад из образца НЕ берутся. Помеченный на удаление образец не принимается.",
          ),
        sampleEntitySet: z
          .string()
          .optional()
          .describe(
            "Вид документа образца, если он другой (напр. для возврата от покупателя — Document_РеализацияТоваровУслуг). " +
              "Берутся только одноимённые поля учёта. По умолчанию — тот же entitySet.",
          ),
        confirm: confirmField,
      },
      outputSchema: createDocumentResultSchema,
    },
    ({
      database,
      organization,
      entitySet,
      date,
      fields = {},
      tables = {},
      sampleRef,
      sampleEntitySet,
      confirm,
    }) =>
      guard("write.document.create_document", async () => {
        const conn = ctx.db(database);
        // Организация параметра — для договора по названию (только если он понадобится).
        const plain = await plainFields(conn, entitySet, fields, tables, false, {
          organization: () => resolveOrg(conn, organization).then((o) => o.key),
        });
        const { payload, notes, missingArticles, currencyMismatch, rateMismatch } = await prepareDocument(
          conn,
          {
            organization,
            entitySet,
            date,
            fields: plain.fields,
            tables: plain.tables,
            sampleRef,
            sampleEntitySet,
            requireServiceArticles:
              (confirm || checkingPreview()) && entitySet === "Document_ПоступлениеТоваровУслуг",
          },
        );
        // Доказанное противоречие курса при KZT/KZT: запись неверного запрещена и в
        // предпросмотре (не готов, с причиной), и при подтверждении (ошибка до записи).
        if (rateMismatch) {
          if (!confirm)
            return ok({
              dryRun: true,
              ready: false,
              payload: payload,
              notes: [...notes, rateMismatch],
              questions: [rateMismatch],
            });
          throw new InputError(rateMismatch);
        }
        // Конфликт явной валюты с договором — вопрос до операции; явная валюта сохраняется.
        if (currencyMismatch) {
          notes.push(currencyMismatch);
          if (!confirm)
            return ok({
              dryRun: true,
              ready: false,
              payload: payload,
              notes,
              questions: [currencyMismatch],
            });
        }
        if (!confirm && entitySet === "Document_ПоступлениеТоваровУслуг" && missingArticles.length)
          return ok({ dryRun: true, ready: false, payload: payload, notes, questions: missingArticles });
        notes.push(...payrollSumNotes(entitySet, payload));
        return createOrPreview(conn, entitySet, payload, confirm, notes, { documentReceipt: true });
      }),
  );

  server.registerTool(
    "write.document.update_document",
    {
      title: "Изменить документ (шапка и табличные части)",
      description:
        "Меняет реквизиты шапки и/или табличные части документа из write.document.create_document. Обязательно: " +
        "entitySet и ref (Ref_Key — read.document.search_documents по номеру и дате). Составные поля (Субконто…): " +
        "_Type допишется по субконто счёта строки или справочнику ссылки; не определился — ошибка со списком типов. Табличная часть " +
        "заменяется целиком: прочитайте документ (read.document.get_document), измените строки и передайте все. " +
        "Проведённый документ не меняется — сначала отмените проведение (write.document.post_document post=false), " +
        "затем измените и проведите снова. Субконто затрат в строках (СубконтоЗатратБУn/НУn): _Type допишется по субконто " +
        "счёта затрат, в notes — итог и предупреждения о пустых слотах. Точечно править аналитику существующих строк " +
        "(статья затрат по коду, подразделение, контрагент) без передачи всех строк — write.document.update_document_lines " +
        "(analytics). Для подтверждения передайте confirm=true и operationId предпросмотра. При изменении документа нужен новый предпросмотр.",
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Документ, напр. Document_ПлатежноеПоручениеИсходящее (префикс Document_ можно опустить)",
          ),
        ref: z.string().describe("Ref_Key документа (GUID)"),
        fields: fieldsShape.default({}),
        tables: tablesShape.default({}),
        confirm: confirmField,
      },
      outputSchema: patchResultSchema,
    },
    ({ database, entitySet, ref, fields = {}, tables = {}, confirm }) =>
      guard("write.document.update_document", async () => {
        const conn = ctx.db(database);
        // Проведён ли документ — до разбора полей (поиск ссылок по названиям может отказать раньше и скрыть
        // главную причину). Не прочитался — дальше как раньше: точную ошибку даст prepareDocumentPatch.
        const target = ref.replace(/[{}']/g, "");
        const state = await conn.client
          .getEntity(`${entitySet}(guid'${target}')${buildQuery({ select: ["Ref_Key", "Posted"] })}`)
          .catch(() => undefined);
        if (state?.["Posted"] === true)
          throw documentPostedProblem({
            entitySet,
            ref: target,
            tool: "write.document.update_document",
            what: POSTED_EDIT_TEXT,
          });
        const plain = await plainFields(conn, entitySet, fields, tables, true);
        const { guid, patch, notes, snapshot } = await prepareDocumentPatch(conn, {
          entitySet,
          ref,
          fields: plain.fields,
          tables: plain.tables,
        });
        notes.push(...payrollSumNotes(entitySet, patch, true));
        return patchLinesOrPreview(conn, entitySet, guid, patch, confirm, snapshot, notes, [
          "Передайте operationId из этого предпросмотра. Если документ изменится, потребуется новый предпросмотр.",
        ]);
      }),
  );
}

/** Понятные поля (как в читаемом виде) → реквизиты 1С; документа нет в $metadata — как есть (ошибку даст запись). */
async function plainFields(
  conn: Connection,
  entitySet: string,
  fields: Record<string, Loose>,
  tables: Record<string, Array<Record<string, Loose>>>,
  editing = false,
  context: ReadableContext = {},
): Promise<{ fields: Record<string, Scalar>; tables: Record<string, Array<Record<string, Scalar>>> }> {
  const em = (await conn.getMetadata()).entities.get(entitySet);
  if (!em)
    return {
      fields: fields as Record<string, Scalar>,
      tables: tables as Record<string, Array<Record<string, Scalar>>>,
    };
  return fromReadable(conn, em as never, fields, tables, editing, context);
}

/** Наименования ставок НДС по Ref_Key (для проверки ставки по дате). Нет справочника — пустая карта. */
async function vatRateNames(conn: Connection): Promise<Map<string, string>> {
  try {
    if (!(await conn.available()).has("Catalog_СтавкиНДС")) return new Map();
    const { rows } = await fetchAll(
      conn.client,
      "Catalog_СтавкиНДС",
      { select: ["Ref_Key", "Description"] },
      50,
      200,
    );
    return new Map(rows.map((r) => [String(r["Ref_Key"]), String(r["Description"] ?? "")]));
  } catch {
    return new Map();
  }
}
