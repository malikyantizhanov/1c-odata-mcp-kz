import { decimalAmount, productCents } from "../odata/decimal-input.js";
import { guidOf as guid, isGuid, sameRef } from "../odata/guid.js";
import { buyerCandidates, batchPlan, batchKeyField, batchDocumentsField } from "./quick-batch.js";
import { stageExecution } from "../odata/write-operation-context.js";
import { subOperationId, subRequestHash, withGroupStatus } from "./quick-steps.js";
import { writeReportFields } from "../schemas/output.js";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { CATALOGS, DOCUMENTS } from "../config/mapping.js";
import { InputError } from "../errors.js";
import { IncompleteDuplicateCheck, fetchAll } from "../odata/pagination.js";
import { catalogNameKey, checkCatalogNames, normName } from "../odata/catalog-names.js";
import { requireEntity } from "../odata/publication.js";
import { and, buildQuery, cmp, contains, odataString } from "../odata/query.js";
import {
  contractCandidate,
  contractChoices,
  contractOption,
  contractsForText,
  counterpartyContracts,
  isNoNumberQuery,
  NEW_CONTRACT_OPTION,
  pickDefaultContract,
  resolveContractText,
  type ContractAutoSelected,
} from "../odata/contracts.js";
import { plural } from "../print/amount-words.js";
import {
  counterpartyMatchNote,
  fuzzyCandidates,
  nameScore,
  soleStrong,
  type CounterpartyMatch,
} from "../odata/fuzzy.js";
import { fingerprintWriteInput, withWriteOperation } from "../odata/write-operation-context.js";
import { WriteReview } from "../odata/write-verification.js";
import { resolveOrgOrDefault } from "../odata/orgs.js";
import type { ODataEntity } from "../types/odata.js";
import { databaseField, dateField, guard, ok, organizationField } from "./_shared.js";
import {
  isKazakhstan,
  isSpecialNonRkVat,
  isWithoutVat,
  KZ_VAT_LINE_RATES,
  KZ_VAT_RATES,
  KZ_VAT_SPECIAL_NON_RK,
  tengeRef,
  unitRef,
  vatPercent,
  availableVatRates,
  availableVatChoices,
  type VatRateChoice as VatChoice,
} from "./write-kz.js";
import { resolveOrgBankAccount } from "./write.js";
import {
  contractCurrencyRef,
  currencyByRef,
  orgBankAccountsWithCurrency,
  pickBankForCurrency,
  rateForDocument,
  rateText,
  resolveCurrency,
  type CurrencyInfo,
  type DocRate,
} from "./currency-kz.js";
import { explicitRateText, parseFxExplicit, tengeFxConflict } from "./fx-explicit-rate.js";
import { printInvoice, printTarget } from "./print.js";
import { writeBlockedMessage } from "../write-status.js";
import { docDate, kzNow } from "../odata/kz-time.js";

/**
 * Счёт на оплату покупателю «в один вызов» (Казахстан). confirm=false — один вызов: параллельные чтения, один
 * компактный план, ничего не пишет (в журнал — только отпечатки шагов). Неоднозначность — варианты, а не догадка.
 * confirm=true с тем же operationId — недостающие договор/номенклатура, счёт БЕЗ проведения, перечитывание из базы
 * и PDF. Каждый шаг — отдельная операция журнала (id выводится из operationId), поэтому повтор после сбоя
 * не создаёт дубликатов: уже созданное возвращается из журнала, недостающее досоздаётся.
 */
export const QUICK_INVOICE_TOOL = "write.sales.quick_invoice";

const EMPTY = "00000000-0000-0000-0000-000000000000";
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const refOf = (v: unknown): string | undefined =>
  typeof v === "string" && v && !sameRef(v, EMPTY) ? guid(v) : undefined;
const roundMoney = (n: number): number => Math.round(n * 100) / 100;
const OPTIONS_LIMIT = 10;

export { normName };

/** Сегодня и сейчас по Алматы (UTC+05:00, odata/kz-time) — независимо от часового пояса хоста. */
export function almatyNow(now?: Date): { date: string; dateTime: string } {
  const { date, dateTime } = kzNow(now);
  return { date, dateTime };
}

export { subOperationId, subRequestHash } from "./quick-steps.js";

export const lineSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe("Наименование услуги/товара (как в справочнике или новое)"),
  ref: z.string().optional().describe("Ref_Key номенклатуры — вместо name"),
  quantity: z.number().positive().default(1).describe("Количество (по умолчанию 1)"),
  price: z.number().nonnegative().describe("Цена за единицу, тенге"),
  kind: z
    .enum(["service", "goods"])
    .default("service")
    .describe("service — услуга (по умолчанию), goods — товар"),
  content: z
    .string()
    .max(1000)
    .optional()
    .describe("Содержание строки услуги (печатается в счёте). По умолчанию — name."),
  vatRate: z
    .enum(KZ_VAT_LINE_RATES)
    .optional()
    .describe(
      "Ставка НДС строки. По умолчанию — по статусу организации. «без НДС - не РК» (место реализации " +
        "не РК) — только прямым указанием: УчитыватьНДС остаётся true, СуммаНДС 0; без явной ставки и ссылки " +
        "режим не выбирается (ни страной, ни валютой, ни нулём).",
    ),
  vatRateRef: z
    .string()
    .optional()
    .describe(
      "Ref_Key ставки НДС из справочника «Ставки НДС» этой базы — явный выбор, когда на один процент " +
        "несколько активных вариантов (напр. две «16%»). Проверяется только по активным вариантам с совпадающей " +
        "ставкой: процент не подменяет, без vatRate ставку не угадывает.",
    ),
  createNew: z
    .boolean()
    .default(false)
    .describe("true — завести новую номенклатуру, даже если есть похожие (после показа вариантов)."),
});
export type LineInput = z.infer<typeof lineSchema>;

export const quickInvoiceInput = {
  database: databaseField,
  organization: organizationField,
  buyer: z.string().min(1).max(500).describe("Покупатель: БИН/ИИН (12 цифр), Ref_Key или наименование"),
  buyerName: z
    .string()
    .max(500)
    .optional()
    .describe("Наименование покупателя — для сверки с найденным по БИН"),
  date: dateField("Дата счёта; по умолчанию сегодня (Алматы)").optional(),
  lines: z.array(lineSchema).min(1).max(100).describe("Позиции счёта"),
  paymentCode: z
    .string()
    .regex(/^\d{3}$/, "КНП — три цифры")
    .optional()
    .describe("КНП — код назначения платежа (напр. 851 — оплата за услуги, 710 — за товары)"),
  contract: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Договор: Ref_Key, номер или наименование («Без договора»/«б/н» — договор без номера вида «С покупателем»). " +
        "Без него — единственный действующий договор «С покупателем» или основной договор покупателя; у покупателя " +
        "нет договоров — будет создан «Договор б/н» (так же для «б/н»/«Без договора», если договора без номера «С " +
        "покупателем» нет). Несколько подходящих без основного, несколько под указанное (среди договоров любого вида), " +
        "указанный не найден, договоров «С покупателем» нет, а есть другие — договор не подставляется: варианты в " +
        "choices (field contract; новый «Договор б/н» — contract «б/н»), выбирает пользователь.",
    ),
  bankAccount: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Банковский счёт организации: Ref_Key, номер (IBAN) или название. По умолчанию — основной, если он в валюте " +
        "счёта, иначе счёт организации в этой валюте.",
    ),
  currency: z
    .string()
    .max(100)
    .optional()
    .describe(
      "Валюта счёта: цифровой код (398, 840), буквенный (KZT, USD) или Ref_Key. По умолчанию — валюта взаиморасчётов " +
        "договора; договора нет — тенге.",
    ),
  rate: z
    .number()
    .positive()
    .max(1_000_000)
    .optional()
    .describe(
      "Курс взаиморасчётов — тенге за multiplier единиц валюты (без multiplier — за 1 единицу). По умолчанию — " +
        "из регистра «Курсы валют» на дату счёта (срез последних, с кратностью); для тенге всегда 1/1, явный иной " +
        "курс блокирует план. Не путать со ставкой НДС (vatRate).",
    ),
  multiplier: z
    .number()
    .int()
    .positive()
    .max(1_000_000)
    .optional()
    .describe(
      "Кратность взаиморасчётов — целое положительное (как Кратность в регистре «Курсы валют»: 1, 10, 100). " +
        "Только вместе с rate: пара передаётся как есть, без домысла. Для тенге всегда 1.",
    ),
  // Без default(true): SDK-валидация (MCP и REST) подставляет default схемы раньше raw —
  // «не передан» неотличим от «передан true». Умолчание true ставит обработчик кодом ниже,
  // после чтения явности из сырых аргументов (нужно спецрежиму «без НДС — не РК»).
  sumIncludesVat: z.boolean().optional().describe("Цена включает НДС (для плательщика НДС)"),
  outputDir: z
    .string()
    .max(500)
    .optional()
    .describe("Подкаталог для PDF внутри ODATA_PRINT_DIR (как у print_invoice)"),
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "false (по умолчанию) — только план, ничего не создаётся. true — создать недостающее и счёт (без проведения) " +
        "и сразу PDF: передайте operationId из плана и те же аргументы. После таймаута/сбоя повторяйте с тем же operationId.",
    ),
  batchKey: batchKeyField,
  operationId: z.string().uuid().optional().describe("operationId из плана (обязателен при confirm=true)"),
};
export type QuickInput = {
  database?: string | undefined;
  organization?: string | undefined;
  buyer: string;
  buyerName?: string | undefined;
  date?: string | undefined;
  lines: LineInput[];
  paymentCode?: string | undefined;
  contract?: string | undefined;
  bankAccount?: string | undefined;
  currency?: string | undefined;
  rate?: number | undefined;
  multiplier?: number | undefined;
  sumIncludesVat: boolean;
  /**
   * Внутреннее: сырое sumIncludesVat из аргументов до zod-default (default=true стирает разницу
   * «не передан» / «передан true»). В схеме инструмента его нет, в план не показывается.
   */
  sumIncludesVatExplicit?: boolean | undefined;
  outputDir?: string | undefined;
  confirm: boolean;
  batchKey?: string | undefined;
  operationId?: string | undefined;
};

export interface Choice {
  field: string;
  reason: string;
  options: Array<Record<string, unknown>>;
  howTo: string;
}

interface CreateStep {
  step: string;
  entitySet: string;
  payload: Record<string, unknown>;
  label: string;
}

export interface PlannedLine {
  index: number;
  action: "use" | "create";
  ref?: string | undefined;
  name: string;
  kind: "service" | "goods";
  unitRef?: string | undefined;
  quantity: number;
  price: number;
  sum: number;
  vatRate: string;
  /** Проверенная явная ссылка строки на ставку НДС (только когда vatRateRef передан и сошёлся с базой). */
  vatRateRef?: string | undefined;
  vat: number;
  content?: string | undefined;
}

export interface QuickPlan {
  ready: boolean;
  choices: Choice[];
  notes: string[];
  org: { ref: string; name: string; vatPayer: boolean; vatBasis: string; mainBank?: string | undefined };
  buyer?: { ref: string; name: string; bin?: string | undefined } | undefined;
  contract?:
    | {
        action: "use" | "create";
        ref?: string | undefined;
        name: string;
        number?: string;
        date?: string;
        /** Договор не указан, подходящих несколько — подставлен основной договор покупателя («можно сменить»). */
        auto?: boolean;
      }
    | undefined;
  bank?: { ref: string; number?: string | undefined; name?: string | undefined } | undefined;
  /** Покупатель подставлен не по точному совпадению наименования. */
  counterpartyMatch?: CounterpartyMatch | undefined;
  /** Договор не указан, из нескольких подходящих выбран основной договор покупателя — можно сменить. */
  contractAutoSelected?: ContractAutoSelected | undefined;
  date: string;
  dateTime: string;
  lines: PlannedLine[];
  withVat: boolean;
  totals: { sum: number; vat: number; total: number };
  invoiceSet: string;
  contractSet?: string | undefined;
  nomenclature: { steps: CreateStep[]; byLine: Map<number, string> };
  currencyRef?: string | undefined;
  /** Валюта документа (из входа, договора или тенге) и курс взаиморасчётов на дату документа. */
  currency?: CurrencyInfo | undefined;
  rate?: DocRate | undefined;
  vatRefs: Map<string, string>;
  /** Похожие счета: тот же покупатель и организация, тот же день, та же сумма (без помеченных на удаление). */
  duplicates: DuplicateInvoice[];
}

export interface DuplicateInvoice {
  number: string;
  date: string;
  ref: string;
  total: number;
  posted: boolean;
  /** Строки совпадают: та же номенклатура, количество, цена и сумма (порядок не важен). */
  linesMatch: boolean;
}

/** Подпись строки для сравнения с существующим счётом; новая номенклатура не совпадёт ни с чем. */
const lineKey = (ref: string | undefined, quantity: unknown, price: unknown, sum: unknown): string =>
  [
    ref ? guid(ref) : "new",
    Number(quantity ?? 0),
    roundMoney(Number(price ?? 0)),
    roundMoney(Number(sum ?? 0)),
  ].join("|");

/**
 * Возможные дубли: счета на оплату того же покупателя от той же организации за тот же календарный день с той же
 * суммой документа — проведённые и нет. Помеченные на удаление не считаются (их уже «отменили»), но упоминаются
 * в notes. Счета того дня на другие суммы — только счётчиком в notes. При неполной выборке запись останавливается.
 */
export async function findDuplicateInvoices(
  conn: Connection,
  invoiceSet: string,
  q: { buyerRef: string; orgRef: string; date: string; total: number; lineKeys: string[] },
): Promise<{ duplicates: DuplicateInvoice[]; notes: string[] }> {
  try {
    const { rows, marked } = await buyerCandidates(conn, invoiceSet, q);
    const live = rows.filter((r) => Math.abs(Number(r["СуммаДокумента"] ?? 0) - q.total) < 0.005);
    const other = rows.length - live.length;
    const wanted = [...q.lineKeys].sort().join("\n");
    const duplicates = live.map((r) => {
      const docLines = [
        ...((r["Товары"] as ODataEntity[] | undefined) ?? []),
        ...((r["Услуги"] as ODataEntity[] | undefined) ?? []),
      ].map((l) => lineKey(refOf(l["Номенклатура_Key"]), l["Количество"], l["Цена"], l["Сумма"]));
      return {
        number: docNumber(str(r["Number"])),
        date: str(r["Date"]).slice(0, 10),
        ref: str(r["Ref_Key"]),
        total: Number(r["СуммаДокумента"] ?? 0),
        posted: r["Posted"] === true,
        linesMatch: docLines.sort().join("\n") === wanted,
      };
    });
    const notes: string[] = [];
    if (duplicates.length)
      notes.push(
        `ВНИМАНИЕ, возможный дубль: у покупателя уже есть счёт на ту же сумму от ${q.date} — ` +
          duplicates
            .map(
              (d) => `№ ${d.number} (ref ${d.ref}${d.linesMatch ? ", те же строки" : ", строки отличаются"})`,
            )
            .join("; ") +
          ". Покажите пользователю possibleDuplicates до confirm=true: «использовать существующий» или «создать ещё».",
      );
    if (marked)
      notes.push(`Ещё ${marked} счёт(а) с той же суммой за этот день помечены на удаление — не учитывались.`);
    if (other) notes.push(`У покупателя за ${q.date} есть ещё ${other} счёт(а) на другие суммы.`);
    return { duplicates, notes };
  } catch (e) {
    if (e instanceof IncompleteDuplicateCheck) throw e;
    return { duplicates: [], notes: [`Проверка на дубли не выполнена: ${(e as Error).message}`] };
  }
}

export const docNumber = (n: string): string => n.replace(/^0+(?=\d)/, "");

/** Покупатель: Ref, БИН/ИИН или наименование. Несколько — варианты. */
async function resolveBuyer(
  conn: Connection,
  set: string,
  buyer: string,
  buyerName: string | undefined,
): Promise<{
  buyer?: QuickPlan["buyer"];
  mainContract?: string | undefined;
  match?: CounterpartyMatch;
  choice?: Choice;
  notes: string[];
}> {
  const select = [
    "Ref_Key",
    "Description",
    "НаименованиеПолное",
    "ИдентификационныйКодЛичности",
    "ОсновнойДоговорКонтрагента_Key",
  ];
  const q = buyer.trim();
  const toBuyer = (r: ODataEntity) => ({
    ref: str(r["Ref_Key"]),
    name: str(r["Description"]) || str(r["НаименованиеПолное"]),
    bin: str(r["ИдентификационныйКодЛичности"]) || undefined,
  });
  const option = (r: ODataEntity) => ({ ...toBuyer(r), fullName: str(r["НаименованиеПолное"]) || undefined });
  // Точного совпадения нет, но сильный кандидат один — подставляем с пометкой (counterpartyMatch + note).
  // Оценка 1 — то же название без учёта ОПФ, кавычек и регистра («TRADESPACE» = ТОО «TRADESPACE»): совпадение точное.
  const closest = (r: ODataEntity, score: number) => {
    const b = toBuyer(r);
    if (score >= 1) return { buyer: b, mainContract: refOf(r["ОсновнойДоговорКонтрагента_Key"]), notes: [] };
    const match: CounterpartyMatch = { query: q, matched: b, exact: false, score };
    return {
      buyer: b,
      mainContract: refOf(r["ОсновнойДоговорКонтрагента_Key"]),
      match,
      notes: [counterpartyMatchNote(match)],
    };
  };
  let rows: ODataEntity[];
  let how: string;
  if (isGuid(q)) {
    const r = await conn.client.getEntity(
      `${set}(guid'${guid(q)}')${buildQuery({ select: [...select, "DeletionMark"] })}`,
    );
    if (r["DeletionMark"] === true)
      throw new InputError(`Покупатель ${q} помечен на удаление — выберите другого.`);
    rows = [r];
    how = "по Ref_Key";
  } else if (/^\d{12}$/.test(q)) {
    ({ rows } = await fetchAll(
      conn.client,
      set,
      {
        filter: and(
          cmp("ИдентификационныйКодЛичности", "eq", odataString(q)),
          cmp("DeletionMark", "eq", "false"),
        ),
        select,
      },
      OPTIONS_LIMIT,
      OPTIONS_LIMIT,
    ));
    how = `по БИН/ИИН ${q}`;
    if (!rows.length)
      throw new InputError(
        `Покупатель с БИН/ИИН ${q} не найден в справочнике «Контрагенты». Заведите его (write.counterparty.create_counterparty) и повторите.`,
      );
  } else {
    const found = await fetchAll(
      conn.client,
      set,
      { filter: and(contains("Description", q), cmp("DeletionMark", "eq", "false")), select },
      20,
      20,
    );
    const exact = found.rows.filter(
      (r) =>
        normName(str(r["Description"])) === normName(q) ||
        normName(str(r["НаименованиеПолное"])) === normName(q),
    );
    rows = exact.length ? exact : found.rows;
    how = `по наименованию «${q}»`;
    if (!rows.length) {
      // Вхождения нет — похожие по написанию (ё/е, кавычки, ТОО/LLP, латиница ↔ кириллица): варианты с оценкой.
      const hits = await fuzzyCandidates(conn, set, q, {
        nameFields: ["Description", "НаименованиеПолное"],
        select,
        filter: cmp("DeletionMark", "eq", "false"),
        limit: OPTIONS_LIMIT,
      });
      const sole = soleStrong(hits);
      if (sole) return closest(sole.row, sole.score);
      if (!hits.length)
        throw new InputError(
          `Покупатель «${q}» не найден ни по вхождению, ни по похожему написанию. Найдите его ` +
            "read.counterparty.find_counterparty (по БИН/ИИН или части названия) и передайте buyer — БИН/ИИН или Ref_Key; " +
            "нет в базе — write.counterparty.create_counterparty.",
        );
      return {
        notes: [],
        choice: {
          field: "buyer",
          reason: `Покупателя «${q}» нет, есть похожие по написанию (score 0..1).`,
          options: hits.map((h) => ({ ...option(h.row), score: h.score })),
          howTo: "Подтвердите у пользователя и передайте buyer — БИН/ИИН или ref нужного контрагента.",
        },
      };
    }
    if (!exact.length) {
      const scored = rows.map((row) => ({
        row,
        score: Math.max(nameScore(q, str(row["Description"])), nameScore(q, str(row["НаименованиеПолное"]))),
      }));
      const sole = soleStrong(scored);
      if (sole) return closest(sole.row, sole.score);
      return {
        notes: [],
        choice: {
          field: "buyer",
          reason: `Точного совпадения ${how} нет, есть похожие.`,
          options: scored
            .sort((a, b) => b.score - a.score)
            .slice(0, OPTIONS_LIMIT)
            .map((h) => ({ ...option(h.row), score: h.score })),
          howTo: "Передайте buyer — БИН/ИИН или ref нужного контрагента.",
        },
      };
    }
  }
  if (rows.length > 1)
    return {
      notes: [],
      choice: {
        field: "buyer",
        reason: `${how} найдено несколько контрагентов.`,
        options: rows.map(option),
        howTo: "Передайте buyer — ref нужного контрагента.",
      },
    };
  const r = rows[0]!;
  const b = toBuyer(r);
  const notes: string[] = [];
  if (
    buyerName &&
    !normName(`${str(r["Description"])} ${str(r["НаименованиеПолное"])}`).includes(normName(buyerName))
  )
    notes.push(`Найденный ${how} покупатель «${b.name}» не похож на «${buyerName}» — проверьте.`);
  return { buyer: b, mainContract: refOf(r["ОсновнойДоговорКонтрагента_Key"]), notes };
}

/** Действует ли договор на дату счёта (пустые даты начала/окончания — без ограничения). */
const activeOn = (r: ODataEntity, date: string): boolean => {
  const from = str(r["ДатаНачалаДействияДоговора"]).slice(0, 10);
  const to = str(r["ДатаОкончанияДействияДоговора"]).slice(0, 10);
  const set = (d: string) => d && !d.startsWith("0001");
  return (!set(from) || from <= date) && (!set(to) || to >= date);
};

async function resolveContract(
  conn: Connection,
  set: string | undefined,
  input: string | undefined,
  buyerRef: string,
  orgRef: string,
  mainContract: string | undefined,
  date: string,
): Promise<{
  contract?: QuickPlan["contract"];
  autoSelected?: ContractAutoSelected;
  choice?: Choice;
  notes: string[];
}> {
  if (!set) throw new InputError("Справочник «Договоры контрагентов» не опубликован в OData.");
  const q = input?.trim();
  const rows = q
    ? await contractsForText(conn, buyerRef, orgRef, set, q, "СПокупателем")
    : await counterpartyContracts(conn, buyerRef, orgRef, set);
  const items = rows.filter((r) => r["IsFolder"] !== true);
  const view = (r: ODataEntity) => ({
    action: "use" as const,
    ref: str(r["Ref_Key"]),
    name: str(r["Description"]),
    number: str(r["НомерДоговора"]) || undefined,
    date: str(r["ДатаДоговора"]).slice(0, 10) || undefined,
  });
  const option = (r: ODataEntity) => {
    const { id, ...rest } = contractCandidate(r, mainContract);
    return { ref: id, ...rest };
  };
  // Выбор не очевиден — договор не подставляем: вариант выбирает бухгалтер (choices, ready:false, ничего не создано).
  const choose = (reason: string, rows: ODataEntity[]) => ({
    choice: {
      field: "contract",
      reason,
      options: rows.slice(0, 10).map(option),
      howTo: "Спросите пользователя, какой договор, и передайте contract — ref выбранного.",
    },
    notes: [],
  });
  const active = items.filter((r) => str(r["ВидДоговора"]) === "СПокупателем" && activeOn(r, date));
  const inactive = items.filter((r) => str(r["ВидДоговора"]) === "СПокупателем" && !activeOn(r, date));
  const others = items.filter((r) => str(r["ВидДоговора"]) !== "СПокупателем");
  if (q) {
    // Текст — среди всех договоров покупателя: вид и срок сами не выбирают (resolveContractText).
    const hit = resolveContractText(items, q, "СПокупателем");
    if (hit.status === "one") {
      const r = hit.row;
      const notes = [
        ...(str(r["ВидДоговора"]) !== "СПокупателем"
          ? [`Договор «${str(r["Description"])}» — вид «${str(r["ВидДоговора"])}», не «С покупателем».`]
          : []),
        ...(activeOn(r, date) ? [] : [`Договор «${str(r["Description"])}» не действует на ${date}.`]),
      ];
      return { contract: view(r), notes };
    }
    if (hit.status === "many")
      return choose(`Под «${q}» подходит несколько договоров покупателя — какой из них?`, hit.rows);
    // Указанного нет — другой договор сам не подставляем: выбор из договоров покупателя.
    if (active.length)
      return choose(
        `Договор «${q}» у покупателя не найден — выберите из его действующих договоров «С покупателем».`,
        contractChoices(active, items, mainContract),
      );
    // «Без договора» / «б/н» — договор без номера подходящего вида; его нет и действующих нет — «Договор б/н»
    // создастся (так же выбирается вариант «создать» из choices).
    if (!isNoNumberQuery(q))
      throw new InputError(
        `Договор «${q}» у покупателя не найден, действующих договоров «С покупателем» с этой организацией нет.` +
          (items.length
            ? ` Есть: ${contractChoices([], items, mainContract)
                .map(contractOption)
                .join("; ")}. Передайте contract — ref нужного или «б/н», чтобы создать новый «Договор б/н».`
            : " Договоров нет — не указывайте contract, и договор «б/н» будет создан."),
      );
  } else {
    if (active.length === 1) return { contract: view(active[0]!), notes: [] };
    if (active.length > 1) {
      // Несколько действующих: без вопроса — только основной договор покупателя (contractAutoSelected «можно сменить»).
      const p = pickDefaultContract(active, "СПокупателем", mainContract);
      const count = `${active.length} действующих ${plural(active.length, ["договор", "договора", "договоров"])} «С покупателем»`;
      if (!p) return choose(`У покупателя ${count}, основной договор среди них не задан — какой?`, active);
      return {
        contract: { ...view(p.row), auto: true },
        autoSelected: p.auto,
        notes: [`У покупателя ${count}. ${p.note}`],
      };
    }
    // Действующих «С покупателем» нет, есть договоры другого вида — ни их, ни новый «Договор б/н» молча не берём:
    // выбор из существующих (основной помечен) и вариант «создать» (contract: "б/н").
    if (others.length) {
      const list = contractChoices([], [...others, ...inactive], mainContract);
      return {
        choice: {
          field: "contract",
          reason:
            "Договор не указан: действующих договоров «С покупателем» у покупателя нет, есть другие — какой взять " +
            "или создать новый «Договор б/н» (С покупателем)?",
          options: [...list.slice(0, 10).map(option), NEW_CONTRACT_OPTION("СПокупателем")],
          howTo:
            "Спросите пользователя и передайте contract — ref выбранного договора или «б/н», чтобы создать новый " +
            "«Договор б/н».",
        },
        notes: [],
      };
    }
  }
  return {
    contract: { action: "create", name: "Договор б/н", number: "б/н", date },
    notes: inactive.length
      ? [
          `Действующего договора «С покупателем» нет (есть недействующие: ${inactive.map((r) => str(r["Description"])).join(", ")}) — будет создан новый «Договор б/н».`,
        ]
      : ["Договора «С покупателем» нет — будет создан «Договор б/н»."],
  };
}

/** Номенклатура строки: ref, точное совпадение наименования того же вида или «создать». Похожие — варианты. */
async function resolveLine(
  conn: Connection,
  nomSet: string,
  l: LineInput,
  index: number,
  searches: Map<string, ReturnType<typeof checkCatalogNames>>,
): Promise<{
  ref?: string;
  name: string;
  unitRef?: string | undefined;
  choice?: Choice;
  notes: string[];
  create?: boolean;
}> {
  const select = [
    "Ref_Key",
    "Code",
    "Description",
    "НаименованиеПолное",
    "Услуга",
    "БазоваяЕдиницаИзмерения_Key",
    "IsFolder",
  ];
  const wantService = l.kind === "service";
  const kindText = (r: ODataEntity) => (r["Услуга"] === true ? "service" : "goods");
  const option = (r: ODataEntity) => ({
    ref: str(r["Ref_Key"]),
    code: str(r["Code"]) || undefined,
    name: str(r["Description"]),
    kind: kindText(r),
  });
  const field = `lines[${index}]`;
  if (l.ref) {
    if (!isGuid(l.ref)) throw new InputError(`${field}.ref — не GUID.`);
    const r = await conn.client.getEntity(
      `${nomSet}(guid'${guid(l.ref)}')${buildQuery({ select: [...select, "DeletionMark"] })}`,
    );
    if (r["DeletionMark"] === true)
      throw new InputError(`${field}: номенклатура ${l.ref} помечена на удаление.`);
    const notes =
      (r["Услуга"] === true) !== wantService
        ? [
            `${field}: «${str(r["Description"])}» в справочнике — ${r["Услуга"] === true ? "услуга" : "товар"}, строка пойдёт в ${r["Услуга"] === true ? "«Услуги»" : "«Товары»"}.`,
          ]
        : [];
    return {
      ref: str(r["Ref_Key"]),
      name: str(r["Description"]),
      unitRef: refOf(r["БазоваяЕдиницаИзмерения_Key"]),
      notes,
    };
  }
  const name = l.name!.trim();
  const live = cmp("DeletionMark", "eq", "false");
  const key = catalogNameKey(name);
  let search = searches.get(key);
  if (!search) {
    search = checkCatalogNames(conn, nomSet, [name], {
      fullName: true,
      filter: live,
      select,
      accept: (r) => r.IsFolder !== true,
      ignoreFolders: true,
    });
    searches.set(key, search);
  }
  const { matches: exact, similar } = await search;
  const items = exact.length ? exact : similar;
  const exactKind = exact.filter((r) => (r["Услуга"] === true) === wantService);
  // Если совпадение получилось только после исправления написания в базе, показываем вариант.
  const spellings = [
    name.toLowerCase(),
    name.toLowerCase().replace(/\s+/g, " "),
    normName(name),
    catalogNameKey(name),
  ];
  const literal = (v: unknown) => typeof v === "string" && spellings.includes(v.toLowerCase());
  if (
    exactKind.length === 1 &&
    (literal(exactKind[0]!.Description) || literal(exactKind[0]!.НаименованиеПолное))
  ) {
    const r = exactKind[0]!;
    return {
      ref: str(r["Ref_Key"]),
      name: str(r["Description"]),
      unitRef: refOf(r["БазоваяЕдиницаИзмерения_Key"]),
      notes: [],
    };
  }
  if (exactKind.length)
    return {
      name,
      notes: [],
      choice: {
        field,
        reason:
          exactKind.length > 1
            ? "В справочнике несколько позиций с таким наименованием."
            : "Найден другой вариант написания того же наименования. Уточните ссылку.",
        options: exactKind.slice(0, OPTIONS_LIMIT).map(option),
        howTo: `Передайте ${field}.ref нужной позиции.`,
      },
    };
  if (!l.createNew && items.length)
    return {
      name,
      notes: [],
      choice: {
        field,
        reason: exact.length
          ? `«${name}» есть в справочнике, но как ${wantService ? "товар" : "услуга"}.`
          : `Точного совпадения «${name}» нет, есть похожие позиции.`,
        options: items.slice(0, OPTIONS_LIMIT).map(option),
        howTo: `Передайте ${field}.ref подходящей позиции или ${field}.createNew=true, чтобы завести новую.`,
      },
    };
  // Нечёткий поиск даёт только подсказки. Он не назначает ссылку и не решает, есть ли дубль.
  const notes: string[] = [];
  if (!l.createNew) {
    const hints = await fuzzyCandidates(conn, nomSet, name, {
      nameFields: ["Description", "НаименованиеПолное"],
      select,
      filter: live,
      limit: OPTIONS_LIMIT,
    }).catch(() => []);
    const names = hints.filter((h) => h.row.IsFolder !== true).map((h) => str(h.row.Description));
    if (names.length)
      notes.push(field + ". Похожие позиции для выбора по ссылке — " + names.join(", ") + ".");
  }
  return { name, notes, create: true };
}

/** Строит план: всё нужное читается параллельно; ничего не пишет. */
export async function planQuickInvoice(
  conn: Connection,
  input: QuickInput,
  opts: { forSale?: boolean } = {},
): Promise<QuickPlan> {
  input.lines.forEach((l, i) => {
    if (!l.name?.trim() && !l.ref) throw new InputError(`lines[${i}]: укажите name или ref.`);
  });
  const today = almatyNow();
  const date = input.date ?? today.date;
  const dateTime = docDate(input.date);
  const available = await conn.available();
  const [invoiceSet, cpSet, nomSet, orgSet] = await Promise.all([
    requireEntity(conn, DOCUMENTS.customerInvoice, "Документ «Счёт на оплату покупателю»"),
    requireEntity(conn, CATALOGS.counterparties, "Справочник «Контрагенты»"),
    requireEntity(conn, CATALOGS.nomenclature, "Справочник «Номенклатура»"),
    requireEntity(conn, CATALOGS.organizations, "Справочник «Организации»"),
  ]);
  const contractSet = CATALOGS.contracts.find((c) => available.has(c));

  // Повторные строки делят одно чтение только внутри текущей сборки карточки.
  const searches = new Map<string, ReturnType<typeof checkCatalogNames>>();
  // Волна 1: организация, покупатель, позиции, валюта — независимы.
  const [orgCard, buyerRes, lineRes, currencyRef] = await Promise.all([
    resolveOrgOrDefault(conn, input.organization).then((o) =>
      conn.client.getEntity(
        `${orgSet}(guid'${o.ref}')${buildQuery({
          select: [
            "Ref_Key",
            "Description",
            "ОсновнойБанковскийСчет_Key",
            "НомерСвидетельстваПоНДС",
            "СерияСвидетельстваПоНДС",
            "ДатаПостановкиНаУчетПоНДС",
          ],
        })}`,
      ),
    ),
    resolveBuyer(conn, cpSet, input.buyer, input.buyerName),
    Promise.all(input.lines.map((l, i) => resolveLine(conn, nomSet, l, i, searches))),
    tengeRef(conn),
  ]);

  const orgRef = str(orgCard["Ref_Key"]);
  const vatDate = str(orgCard["ДатаПостановкиНаУчетПоНДС"]).slice(0, 10);
  const certificate = str(orgCard["НомерСвидетельстваПоНДС"]) || str(orgCard["СерияСвидетельстваПоНДС"]);
  const registered = !!vatDate && !vatDate.startsWith("0001") && vatDate <= date;
  const vatPayer = !!certificate || registered;
  const org: QuickPlan["org"] = {
    ref: orgRef,
    name: str(orgCard["Description"]),
    vatPayer,
    vatBasis: vatPayer
      ? `В карточке организации регистрация по НДС${registered ? ` с ${vatDate}` : ""}${certificate ? `, свидетельство ${certificate}` : ""} — плательщик НДС.`
      : "В карточке организации нет свидетельства и даты постановки на учёт по НДС — неплательщик НДС: ставка «без НДС» (ст. 208 НК РК).",
    mainBank: refOf(orgCard["ОсновнойБанковскийСчет_Key"]),
  };
  const notes: string[] = [...buyerRes.notes, ...lineRes.flatMap((l) => l.notes)];
  const choices: Choice[] = [
    ...(buyerRes.choice ? [buyerRes.choice] : []),
    ...lineRes.flatMap((l) => (l.choice ? [l.choice] : [])),
  ];

  // Ставки строк. Явный vatRateRef — строго непустой GUID; проверяется только по активным вариантам
  // справочника этой базы с совпадающей ставкой: ни подмены процента, ни выбора «последнего» при дублях.
  // Спецрежим «без НДС - не РК» — только парой со своей ставкой либо ссылкой без ставки на запись
  // с теми же признаками (активна, Ставка 0, МестоРеализацииНеРК, не освобождённый оборот).
  // Без явного выбора — прежнее поведение (vatRateRefs, неоднозначность — ошибка, а не догадка).
  input.lines.forEach((l, i) => {
    if (l.vatRateRef === undefined) return;
    if (!isGuid(l.vatRateRef) || sameRef(l.vatRateRef, EMPTY))
      throw new InputError(
        `lines[${i}].vatRateRef — не GUID: укажите Ref_Key ставки НДС из справочника «Ставки НДС» этой базы.`,
      );
  });
  const explicitIdx = input.lines.map((_, i) => i).filter((i) => input.lines[i]!.vatRateRef !== undefined);
  let rates = input.lines.map((l) => l.vatRate ?? (vatPayer ? "16%" : "без НДС"));
  let rateChoices: Map<string, VatChoice[]> = new Map();
  if (explicitIdx.length) {
    // Ссылка без процента ставку не угадывает: варианты читаются по всем кодам, ставка строки — та, чей список
    // содержит ссылку (не 16% по умолчанию — особенно для неплательщика).
    const needAll = explicitIdx.some((i) => input.lines[i]!.vatRate === undefined);
    const choiceRates = [
      ...new Set(needAll ? [...KZ_VAT_RATES] : explicitIdx.map((i) => input.lines[i]!.vatRate!)),
    ];
    rateChoices = await availableVatChoices(conn, choiceRates);
    const hit = (rate: string, want: string): boolean =>
      (rateChoices.get(rate) ?? []).some((c) => sameRef(c.guid, want));
    // Ссылка без процента на спецрежим «без НДС - не РК»: он вне базового перечня кодов, поэтому
    // догружается отдельно — только если какая-то ссылка не сошлась с базовыми ставками. Базовые
    // пробы (и их число) от этого не меняются.
    let specialChoices: Map<string, VatChoice[]> | undefined;
    const specialHit = async (want: string): Promise<boolean> => {
      specialChoices ??= await availableVatChoices(conn, [KZ_VAT_SPECIAL_NON_RK]);
      return (specialChoices.get(KZ_VAT_SPECIAL_NON_RK) ?? []).some((c) => sameRef(c.guid, want));
    };
    const resolved: typeof rates = [];
    for (const [i, l] of input.lines.entries()) {
      if (l.vatRateRef === undefined) {
        resolved.push(rates[i]!);
        continue;
      }
      const want = guid(l.vatRateRef!);
      if (l.vatRate !== undefined) {
        if (!hit(l.vatRate, want))
          throw new InputError(
            `lines[${i}]: Ref_Key ${want} не найден среди действующих ставок НДС «${l.vatRate}» этой базы — ` +
              "проверьте vatRateRef (помеченные на удаление и чужой процент не подходят).",
          );
        resolved.push(l.vatRate);
        continue;
      }
      const found =
        choiceRates.find((r) => hit(r, want)) ??
        ((await specialHit(want)) ? KZ_VAT_SPECIAL_NON_RK : undefined);
      if (!found)
        throw new InputError(
          `lines[${i}]: Ref_Key ${want} не найден среди действующих ставок НДС этой базы (нет в справочнике ` +
            "или помечен на удаление) — укажите vatRate и vatRateRef парой.",
        );
      resolved.push(found);
    }
    rates = resolved;
  }
  const withVat = rates.some((r) => !isWithoutVat(r));
  if (withVat && input.sumIncludesVatExplicit === true && rates.every((r) => isSpecialNonRkVat(r)))
    notes.push(
      "По вашему выбору цена включает НДС. Во всех строках указано «без НДС — не РК», сумма НДС равна нулю.",
    );
  if (!vatPayer && withVat)
    notes.push(
      "Организация по карточке не плательщик НДС, а в строках задана ставка НДС — проверьте статус в 1С.",
    );
  if (vatPayer && input.lines.some((l) => l.vatRate === undefined && l.vatRateRef === undefined))
    notes.push("Ставка НДС не задана — взята базовая 16%. Для иной ставки передайте vatRate в строке.");
  const needCreateUnit = lineRes.some((l) => l.create);

  // Строки и итоги — из входа и волны 1 (нужны поиску дублей уже во второй волне).
  let sumCents = 0n,
    vatCents = 0n;
  const amountFor = (cents: bigint) => {
    const value = decimalAmount(cents);
    if (value === undefined) throw new InputError("Сумма не представима с точностью до сотых.");
    return value;
  };
  const lines: PlannedLine[] = input.lines.map((l, i) => {
    const res = lineRes[i]!;
    const cents = productCents(l.quantity, l.price);
    if (cents === undefined) throw new InputError("Проверьте количество и цену строки " + (i + 1) + ".");
    const lineSum = amountFor(cents);
    const rate = rates[i]!;
    const p = withVat ? vatPercent(rate) : 0;
    const divisor = BigInt(input.sumIncludesVat ? 100 + p : 100);
    const tax =
      (((cents < 0n ? -cents : cents) * BigInt(p) + divisor / 2n) / divisor) * (cents < 0n ? -1n : 1n);
    const lineVat = amountFor(tax);
    sumCents += cents;
    vatCents += tax;
    return {
      index: i,
      action: res.create ? "create" : "use",
      ref: res.ref,
      name: res.name,
      kind: l.kind,
      unitRef: res.create ? undefined : res.unitRef,
      quantity: l.quantity,
      price: l.price,
      sum: lineSum,
      vatRate: withVat ? rate : "без НДС",
      // Явная ссылка каждой строки — своя: один процент с разными ref в разных строках не перетирается.
      ...(l.vatRateRef !== undefined ? { vatRateRef: guid(l.vatRateRef) } : {}),
      vat: lineVat,
      content: l.kind === "service" ? (l.content ?? l.name?.trim() ?? res.name) : undefined,
    };
  });
  const sum = amountFor(sumCents);
  const vat = amountFor(vatCents);
  const total = amountFor(sumCents + (withVat && !input.sumIncludesVat ? vatCents : 0n));

  // Волна 2: договор, банковский счёт, ставки, единица, возможные дубли — после организации и покупателя.
  const plainRates = [...new Set(rates.filter((_, i) => input.lines[i]!.vatRateRef === undefined))];
  const [contractRes, [explicitBank, accounts], vatRefs, newUnit, dupRes] = await Promise.all([
    buyerRes.buyer
      ? resolveContract(
          conn,
          contractSet,
          input.contract,
          buyerRes.buyer.ref,
          orgRef,
          buyerRes.mainContract,
          date,
        )
      : Promise.resolve(undefined),
    Promise.all([
      input.bankAccount ? resolveOrgBankAccount(conn, orgRef, input.bankAccount) : Promise.resolve(undefined),
      orgBankAccountsWithCurrency(conn, orgRef),
    ]),
    // Старый ввод без явного выбора — только существующий vatRateRefs, без дополнительной выборки.
    // Явно выбранные ставки уже проверены выше и в общей карте не нуждаются (там дубль — ошибка).
    withVat && plainRates.length
      ? availableVatRates(conn, plainRates, opts.forSale ? {} : { invoice: { organization: orgRef, date } })
      : Promise.resolve(new Map<string, string>()),
    needCreateUnit ? unitRef(conn) : Promise.resolve(undefined),
    // Для реализации (quick_sale) дубли ищутся среди реализаций — там своя проверка.
    buyerRes.buyer && !opts.forSale
      ? findDuplicateInvoices(conn, invoiceSet, {
          buyerRef: buyerRes.buyer.ref,
          orgRef,
          date,
          total,
          lineKeys: lines.map((l) =>
            lineKey(l.action === "use" ? l.ref : undefined, l.quantity, l.price, l.sum),
          ),
        })
      : Promise.resolve({ duplicates: [], notes: [] }),
  ]);
  if (contractRes?.choice) choices.push(contractRes.choice);
  notes.unshift(...dupRes.notes);

  // Волна 3: валюта (вход → договор → тенге), курс на дату счёта, банковский счёт в валюте документа.
  const contractCurrency =
    contractRes?.contract?.action === "use"
      ? await currencyByRef(conn, await contractCurrencyRef(conn, contractSet, contractRes.contract.ref))
      : undefined;
  const currency: CurrencyInfo | undefined = input.currency?.trim()
    ? await resolveCurrency(conn, input.currency)
    : (contractCurrency ?? (currencyRef ? await currencyByRef(conn, currencyRef) : undefined));
  if (currency && contractCurrency && !sameRef(currency.ref, contractCurrency.ref))
    notes.push(
      `Валюта счёта ${currency.name} не совпадает с валютой договора ${contractCurrency.name} — 1С ведёт взаиморасчёты ` +
        "в валюте договора; проверьте договор или валюту.",
    );
  let rate: DocRate | undefined;
  // Явная пара «курс + кратность»: строгая проверка, без тихой записи недопустимого.
  const explicit = parseFxExplicit(input.rate, input.multiplier);
  if ("error" in explicit)
    choices.push({ field: "rate", reason: explicit.error.reason, options: [], howTo: explicit.error.howTo });
  else if (currency?.isTenge) {
    rate = { rate: 1, multiplier: 1 };
    const conflict = tengeFxConflict(explicit.pair);
    if (conflict)
      choices.push({ field: "rate", reason: conflict.reason, options: [], howTo: conflict.howTo });
  } else if (currency && explicit.pair.explicitRate) {
    rate = { rate: explicit.pair.rate, multiplier: explicit.pair.multiplier };
    notes.push(
      `Валюта счёта ${currency.name}${contractCurrency && !input.currency ? " (из договора)" : ""}; ` +
        `${explicitRateText(currency, explicit.pair)}. Цены и суммы строк не пересчитываются.`,
    );
  } else if (currency) {
    rate = await rateForDocument(conn, currency, date);
    if (!rate)
      choices.push({
        field: "rate",
        reason:
          `В регистре «Курсы валют» нет курса ${currency.name} на ${date} (или там только курс 1 — курсы не ` +
          "загружены).",
        options: [],
        howTo:
          "Загрузите курсы в 1С или передайте rate — тенге за 1 единицу валюты (с multiplier — за N единиц).",
      });
    else
      notes.push(
        `Валюта счёта ${currency.name}${contractCurrency && !input.currency ? " (из договора)" : ""}; курс ${rateText(currency, rate)}.`,
      );
  }
  if (!currency && "pair" in explicit && explicit.pair.explicitRate)
    choices.push({
      field: "rate",
      reason:
        "Передан явный курс взаиморасчётов, но валюта счёта не подтверждена (нет ни явной валюты, ни валюты договора).",
      options: [],
      howTo:
        "Укажите currency (код 840 или USD) вместе с rate — либо уберите rate, тогда курс возьмём из регистра «Курсы валют» на дату счёта.",
    });
  const pick = pickBankForCurrency(accounts, currency, {
    explicitRef: explicitBank,
    preferredRef: org.mainBank,
    tengeRef: currencyRef,
  });
  if (pick.note) notes.push(pick.note);
  let bank: QuickPlan["bank"];
  if (pick.ref) {
    const known = accounts.find((a) => sameRef(a.ref, pick.ref));
    const acc =
      known ??
      (await conn.client
        .getEntity(
          `Catalog_БанковскиеСчета(guid'${guid(pick.ref)}')${buildQuery({ select: ["Ref_Key", "Description", "НомерСчета"] })}`,
        )
        .then((r) => ({ name: str(r["Description"]), number: str(r["НомерСчета"]) }))
        .catch(() => ({ name: "", number: "" })));
    bank = { ref: guid(pick.ref), number: acc.number || undefined, name: acc.name || undefined };
  }
  notes.push(...(contractRes?.notes ?? []));
  if (!bank && !opts.forSale)
    notes.push("У организации нет банковского счёта — в счёте не будет реквизитов для оплаты.");
  if (!input.paymentCode && !opts.forSale)
    notes.push("КНП не указан — поле «Код назначения платежа» в счёте будет пустым.");
  for (const l of lines) if (l.action === "create") l.unitRef = newUnit;
  return {
    ready: choices.length === 0,
    choices,
    notes,
    org,
    buyer: buyerRes.buyer,
    counterpartyMatch: buyerRes.match,
    contract: contractRes?.contract,
    contractAutoSelected: contractRes?.autoSelected,
    bank,
    date,
    dateTime,
    lines,
    withVat,
    totals: { sum, vat, total },
    invoiceSet,
    contractSet,
    nomenclature: planNomenclature(nomSet, lines),
    currencyRef: currency?.ref ?? currencyRef,
    currency,
    rate,
    vatRefs,
    duplicates: dupRes.duplicates,
  };
}

/** Payload договора «С покупателем» — как write.catalog.create_contract в казахстанской базе. */
export function contractPayload(plan: QuickPlan): Record<string, unknown> {
  return clean({
    Description: plan.contract?.name ?? "Договор б/н",
    НомерДоговора: plan.contract?.number ?? "б/н",
    ДатаДоговора: `${plan.date}T00:00:00`,
    Owner_Key: plan.buyer!.ref,
    ВидДоговора: "СПокупателем",
    Организация_Key: plan.org.ref,
    ВалютаВзаиморасчетов_Key: plan.currencyRef,
    ВедениеВзаиморасчетов: "ПоДоговоруВЦелом",
  });
}

/** Payload номенклатуры — как write.catalog.create_nomenclature в казахстанской базе. */
export function nomenclaturePayload(l: PlannedLine): Record<string, unknown> {
  return clean({
    Description: l.name,
    НаименованиеПолное: l.name,
    ...(l.kind === "service" ? { Услуга: true } : {}),
    БазоваяЕдиницаИзмерения_Key: l.unitRef,
  });
}

/** У повторных строк одного вида общий шаг и одна назначенная журналом ссылка. */
function planNomenclature(entitySet: string, lines: PlannedLine[]): QuickPlan["nomenclature"] {
  const byName = new Map<string, CreateStep>();
  const byLine = new Map<number, string>();
  for (const line of lines) {
    if (line.action !== "create") continue;
    const key = line.kind + ":" + catalogNameKey(line.name);
    let item = byName.get(key);
    if (!item) {
      item = {
        step: "nomenclature:" + line.index,
        entitySet,
        payload: nomenclaturePayload(line),
        label: (line.kind === "service" ? "Услуга" : "Товар") + " «" + line.name + "»",
      };
      byName.set(key, item);
    }
    byLine.set(line.index, item.step);
  }
  return { steps: [...byName.values()], byLine };
}

/** Payload счёта — как write.sales.create_invoice в казахстанской базе; ссылки — найденные или назначенные шагам. */
export function invoicePayload(
  plan: QuickPlan,
  refs: { contract: string | undefined; lines: Array<string | undefined> },
  input: {
    paymentCode?: string | undefined;
    sumIncludesVat: boolean;
    sumIncludesVatExplicit?: boolean | undefined;
  },
): Record<string, unknown> {
  const goods: Array<Record<string, unknown>> = [];
  const services: Array<Record<string, unknown>> = [];
  plan.lines.forEach((l, i) => {
    const common = {
      Номенклатура_Key: refs.lines[i],
      Количество: l.quantity,
      Цена: l.price,
      Сумма: l.sum,
      ...(plan.withVat || l.vatRateRef ? { СтавкаНДС_Key: l.vatRateRef ?? plan.vatRefs.get(l.vatRate) } : {}),
      СуммаНДС: l.vat,
    };
    if (l.kind === "service")
      services.push({ LineNumber: services.length + 1, ...common, Содержание: l.content });
    else
      goods.push({
        LineNumber: goods.length + 1,
        ...common,
        ЕдиницаИзмерения_Key: l.unitRef,
        Коэффициент: 1,
      });
  });
  return clean({
    Date: plan.dateTime,
    Posted: false,
    Организация_Key: plan.org.ref,
    Контрагент_Key: plan.buyer!.ref,
    ДоговорКонтрагента_Key: refs.contract,
    ВалютаДокумента_Key: plan.currencyRef,
    КурсВзаиморасчетов: plan.rate?.rate ?? 1,
    КратностьВзаиморасчетов: plan.rate?.multiplier ?? 1,
    УчитыватьНДС: plan.withVat,
    // Спецрежим — нулевая ставка не из цены: у чисто спецрежимного счёта без явного выбора
    // СуммаВключаетНДС=false, как в проведённых 1С-документах. Явный sumIncludesVat пользователя
    // сохраняется как есть (НДС остаётся 0, ставка — точным ключом). Смешанные и обычные ставки — как передано.
    СуммаВключаетНДС:
      plan.withVat &&
      (plan.lines.every((l) => isSpecialNonRkVat(l.vatRate))
        ? (input.sumIncludesVatExplicit ?? false)
        : input.sumIncludesVat),
    СуммаДокумента: plan.totals.total,
    КодНазначенияПлатежа: input.paymentCode,
    ...(plan.bank
      ? {
          СтруктурнаяЕдиница: plan.bank.ref,
          СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета",
        }
      : {}),
    ...(goods.length ? { Товары: goods } : {}),
    ...(services.length ? { Услуги: services } : {}),
  });
}

function clean(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== ""));
}

/** Шаги создания в порядке выполнения; ссылки на создаваемое — назначенные журналом (refs). */
function createSteps(
  plan: QuickPlan,
  assigned: Map<string, string | undefined>,
  input: QuickInput,
): CreateStep[] {
  const steps: CreateStep[] = [];
  if (plan.contract?.action === "create")
    steps.push({
      step: "contract",
      entitySet: plan.contractSet!,
      payload: contractPayload(plan),
      label: `Договор «${plan.contract.name}»`,
    });
  steps.push(...plan.nomenclature.steps);
  const refs = {
    contract: plan.contract?.action === "create" ? assigned.get("contract") : plan.contract?.ref,
    lines: plan.lines.map((l) => {
      const step = plan.nomenclature.byLine.get(l.index);
      return step ? assigned.get(step) : l.ref;
    }),
  };
  steps.push({
    step: "invoice",
    entitySet: plan.invoiceSet,
    payload: invoicePayload(plan, refs, input),
    label: "Счёт на оплату покупателю",
  });
  return steps;
}

/** Компактный план для ответа. */
function planView(plan: QuickPlan) {
  return {
    date: plan.date,
    organization: { ref: plan.org.ref, name: plan.org.name, vatPayer: plan.org.vatPayer },
    ...(plan.buyer ? { buyer: plan.buyer } : {}),
    ...(plan.contract
      ? {
          contract:
            plan.contract.action === "create"
              ? { action: "создать", name: plan.contract.name, date: plan.contract.date }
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
    ...(plan.currency
      ? {
          currency: {
            code: plan.currency.code,
            name: plan.currency.name,
            rate: plan.rate?.rate,
            multiplier: plan.rate?.multiplier,
            ...(plan.rate?.period ? { ratePeriod: plan.rate.period } : {}),
          },
        }
      : {}),
    ...(plan.bank ? { bankAccount: plan.bank } : {}),
    lines: plan.lines.map((l) => ({
      ...(l.action === "create" ? { action: "создать" } : { action: "найдена", ref: l.ref }),
      name: l.name,
      kind: l.kind === "service" ? "услуга" : "товар",
      quantity: l.quantity,
      price: l.price,
      sum: l.sum,
      vatRate: l.vatRate,
      ...(l.vatRateRef ? { vatRateRef: l.vatRateRef } : {}),
      ...(plan.withVat ? { vat: l.vat } : {}),
    })),
    totals: { ...plan.totals, withVat: plan.withVat },
    // Всегда, когда покупатель найден: пустой массив — проверено, похожих счетов нет.
    ...(plan.buyer ? { possibleDuplicates: plan.duplicates } : {}),
  };
}

const duplicateList = (d: DuplicateInvoice[]): string =>
  d.map((x) => `№ ${x.number} от ${x.date} на ${x.total} (ref ${x.ref})`).join("; ");

export const writeBlocked = (conn: Connection): string | undefined => writeBlockedMessage(conn);

/** Перечитывает созданный счёт из базы и печатает PDF. */
async function finish(
  conn: Connection,
  plan: { invoiceSet: string },
  invoiceRef: string,
  target: Awaited<ReturnType<typeof printTarget>>,
  base: Record<string, unknown>,
  notes: string[],
): Promise<CallToolResult> {
  const doc = await conn.client.getEntity(
    `${plan.invoiceSet}(guid'${invoiceRef}')${buildQuery({ select: ["Ref_Key", "Number", "Date", "Posted", "СуммаДокумента", "DeletionMark"] })}`,
  );
  let pdf: Record<string, unknown> | undefined;
  let pdfResource: { name: string; pdf: Buffer } | undefined;
  if (conn.behavior.printOnCreate !== false)
    try {
      const printed = await printInvoice(conn, invoiceRef, target);
      notes.push(...printed.notes);
      pdf = {
        ...(printed.saved ? { path: printed.saved.path, fileName: printed.saved.fileName } : {}),
        size: printed.pdf.length,
        ...(printed.saveError ? { saveError: printed.saveError } : {}),
      };
      pdfResource = { name: printed.name, pdf: printed.pdf };
    } catch (e) {
      pdf = {
        error: `PDF не построен: ${(e as Error).message}. Счёт создан — повторите read.document.print_invoice.`,
      };
    }
  const result = ok({
    ...base,
    invoice: {
      ref: str(doc["Ref_Key"]) || invoiceRef,
      number: docNumber(str(doc["Number"])),
      number1C: str(doc["Number"]),
      date: str(doc["Date"]).slice(0, 10),
      total: Number(doc["СуммаДокумента"] ?? 0),
      posted: doc["Posted"] === true,
    },
    ...(pdf ? { pdf } : {}),
    ...(notes.length ? { notes } : {}),
  });
  if (pdfResource)
    result.content.push({
      type: "resource",
      resource: {
        uri: `onec-print:///${encodeURIComponent(pdfResource.name)}`,
        mimeType: "application/pdf",
        blob: pdfResource.pdf.toString("base64"),
      },
    });
  return result;
}

export async function quickInvoice(
  conn: Connection,
  input: QuickInput,
  restWorkflow = false,
): Promise<CallToolResult> {
  const started = Date.now();
  if (!(await isKazakhstan(conn)))
    throw new InputError(
      "write.sales.quick_invoice работает с казахстанской базой (БИН/ИИН, тенге, НДС РК).",
    );
  const target = await printTarget(conn, input.outputDir); // outputDir проверяется до записи
  const requestHash = fingerprintWriteInput(QUICK_INVOICE_TOOL, input as unknown as Record<string, unknown>);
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
    // Счёт уже создан этой операцией — не трогаем 1С, только перечитываем и печатаем.
    const inv = sub("invoice");
    const settled = await conn.client.operationSettled(inv.id, inv.hash);
    if (settled?.result["Ref_Key"]) {
      const invoiceSet = await requireEntity(
        conn,
        DOCUMENTS.customerInvoice,
        "Документ «Счёт на оплату покупателю»",
      );
      return finish(
        conn,
        { invoiceSet },
        settled.result["Ref_Key"],
        target,
        {
          created: true,
          replayed: true,
          database: conn.cfg.name,
          operationId: opId,
          note: "Счёт уже был создан этой операцией — повторно не создавался.",
        },
        [],
      );
    }
  }

  const plan = await planQuickInvoice(conn, input);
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
  const assigned = new Map<string, string | undefined>();
  const sub = (step: string) => ({ id: subOperationId(opId, step), hash: subRequestHash(requestHash, step) });
  const prepare = async (s: CreateStep) => {
    const { id, hash } = sub(s.step);
    await withWriteOperation(id, hash, () => conn.client.prepareCreate(s.entitySet, s.payload));
    return (await conn.client.operationEntry(id))?.refKey;
  };
  if (!blocked && !input.confirm) {
    // Отпечатки шагов в журнал. Ref_Key создаваемым договору/номенклатуре назначаются сейчас — счёт ссылается на них.
    for (const s of createSteps(plan, assigned, input))
      if (s.step !== "invoice") assigned.set(s.step, await prepare(s));
  }

  if (input.confirm) {
    // Старый адаптер хранит только дочерние записи. Без них подтверждение недопустимо.
    for (const step of createSteps(plan, assigned, input)) {
      const entry = await conn.client.operationEntry(sub(step.step).id);
      if (!entry) throw new InputError("Шаг не подготовлен. Выполните новый план.");
      assigned.set(step.step, entry.refKey);
    }
  }
  const steps = createSteps(plan, assigned, input);
  const invoiceStep = steps[steps.length - 1]!;
  if (!blocked && !input.confirm) {
    await prepare(invoiceStep);
    await conn.client.prepareGroup(
      opId,
      requestHash,
      invoiceStep.entitySet,
      steps.map((s) => ({ name: s.step, operationId: sub(s.step).id })),
      batchPlan(),
    );
  }

  const execute = async () => {
    if (blocked) throw new InputError(blocked);
    if (steps.length > 1)
      for (const step of steps) {
        const { id, hash } = sub(step.step);
        await conn.client.checkPrepared(id, step.entitySet, step.payload, hash);
      }
    const created: Array<Record<string, unknown>> = [];
    let invoiceRef = "";
    for (const s of steps) {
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
      if (s.step === "invoice") invoiceRef = ref;
      else
        created.push({
          type: s.label,
          ref,
          ...(entity["_operation_replayed"] === true ? { replayed: true } : {}),
        });
    }
    // Согласованные дубли показываем и после записи. Изменение списка при сверке требует нового плана.
    return finish(
      conn,
      plan,
      invoiceRef,
      target,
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
              `ВНИМАНИЕ: создан ещё один счёт, хотя у покупателя на эту дату и сумму уже есть ${duplicateList(plan.duplicates)}. ` +
                "Если он не нужен — пометьте созданный на удаление (write.entity.mark_for_deletion).",
            ]
          : []),
        "Счёт создан без проведения (счёт на оплату проводок не делает).",
      ],
    );
  };
  if (input.confirm) return execute();
  stageExecution(execute);
  const pdf = conn.behavior.printOnCreate === false ? "" : " + PDF";
  const willCreate = steps.map((s) =>
    s.step === "invoice" ? `Счёт на оплату покупателю (без проведения)${pdf}` : s.label,
  );
  return ok({
    dryRun: true,
    ready: true,
    database: conn.cfg.name,
    operationId: opId,
    ...view,
    ...(restWorkflow
      ? { sumIncludesVat: invoiceStep.payload.СуммаВключаетНДС, payload: invoiceStep.payload }
      : {}),
    willCreate,
    ...(plan.notes.length ? { notes: plan.notes } : {}),
    note:
      (plan.duplicates.length
        ? `ВОЗМОЖНЫЙ ДУБЛЬ: ${duplicateList(plan.duplicates)}. Покажите possibleDuplicates пользователю и спросите: ` +
          "использовать существующий (PDF — read.document.print_invoice с его ref) или создать ещё. confirm=true — " +
          "только после ответа «создай ещё». "
        : "") +
      (blocked
        ? `План. ВНИМАНИЕ: ${blocked} confirm=true не пройдёт.`
        : "План. Ничего не создано. Чтобы создать, повторите вызов с теми же аргументами, confirm=true и этим operationId."),
    elapsedMs: Date.now() - started,
  });
}

export function registerQuickInvoiceTool(server: McpServer, ctx: ServerContext, restWorkflow = false): void {
  server.registerTool(
    QUICK_INVOICE_TOOL,
    {
      title: "Счёт на оплату в один вызов (Казахстан)",
      description:
        "Счёт на оплату покупателю за один-два вызова вместо 6–8. Обязательно: buyer (БИН/ИИН, Ref_Key из " +
        "read.counterparty.find_counterparty или название — похожие придут вариантами со score; единственный сильный кандидат подставится с пометкой counterpartyMatch) и lines (name или ref " +
        "номенклатуры, price). contract — Ref_Key, номер или название; «Без договора»/«б/н» — договор без номера; " +
        "не указан, а подходящих несколько — подставится основной договор контрагента (contractAutoSelected: ref, " +
        "name, reason, alternatives — покажите «можно сменить»); основного нет, под contract подходит несколько " +
        "(среди договоров любого вида) или он не найден, договоров «С покупателем» нет, а есть другие (основной — " +
        "main) — договор сам не выбирается: варианты в choices (field contract; вариант action create — новый " +
        "«Договор б/н», выбирается contract «б/н»). confirm=false (по умолчанию) — один вызов: сам находит " +
        "организацию (статус НДС — по карточке; неплательщик — «без НДС»), покупателя по БИН/ИИН, действующий договор " +
        "«С покупателем», номенклатуру по наименованию, валюту (по умолчанию — валюта договора; currency — явно) и курс " +
        "на дату счёта из регистра «Курсы валют» (с кратностью; rate — явно), банковский счёт организации в валюте " +
        "счёта — и возвращает компактный план: " +
        "что найдено, что будет создано («создать» — договор/услуга), итоги, notes и operationId. Ничего не пишет. " +
        "Неоднозначность (похожие покупатели, услуги, договоры) — варианты в choices, без догадок. План проверяет дубли: " +
        "счета того же покупателя за тот же день на ту же сумму (проведённые и нет; помеченные на удаление не считаются) " +
        "— в possibleDuplicates (номер, дата, ref, сумма, posted, linesMatch). Не пуст — ОБЯЗАТЕЛЬНО покажите его " +
        "пользователю до подтверждения: «используй №N» (PDF — read.document.print_invoice) или «создай ещё». confirm=true с тем же operationId " +
        "и теми же аргументами — создаёт недостающее и счёт БЕЗ проведения, перечитывает его из базы и сразу печатает PDF: " +
        "PDF идёт ресурсом MCP в ответе записи, при записи на диск — путь в pdf.path (в общем режиме printToDisk=false — только " +
        "ресурсом, поля path нет). При изменении possibleDuplicates требуется новый план и новое согласие. Повтор после сбоя с тем же operationId не создаёт дубликатов. Показывайте план пользователю " +
        "и подтверждайте только с его согласия. Варианты ссылок (покупатель, договор, услуги) и готовые аргументы — " +
        "read.document.prepare_document.",
      inputSchema: quickInvoiceInput,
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
      guard(QUICK_INVOICE_TOOL, async () => {
        // Значения по умолчанию (quantity, kind, confirm…) — в схеме и при вызове в обход валидации SDK.
        // sumIncludesVat в схеме optional: явность — из сырых аргументов, умолчание true — кодом.
        const parsed = z.object(quickInvoiceInput).parse(args) as Omit<QuickInput, "sumIncludesVat"> & {
          sumIncludesVat?: boolean | undefined;
        };
        const raw = args as unknown as { sumIncludesVat?: unknown } | null | undefined;
        if (typeof raw?.sumIncludesVat === "boolean") parsed.sumIncludesVatExplicit = raw.sumIncludesVat;
        const input: QuickInput = {
          ...parsed,
          sumIncludesVat: parsed.sumIncludesVat ?? true,
        };
        const conn = ctx.db(input.database);
        return withGroupStatus(
          conn,
          QUICK_INVOICE_TOOL,
          input,
          (current) => quickInvoice(conn, current, restWorkflow),
          args,
        );
      }),
  );
}
