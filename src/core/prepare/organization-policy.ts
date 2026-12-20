import type { Connection } from "../../context.js";
import { EMPTY_GUID, guidValue } from "../../odata/guid.js";
import { and, buildQuery, cmp, odataGuid } from "../../odata/query.js";
import type { EntityMeta } from "../../types/odata.js";

type Row = Record<string, unknown>;

/**
 * Учётная политика организации на дату (только чтение, Config KZ).
 *
 * Два независимых среза на конец дня документа:
 * - InformationRegister_УчетнаяПолитикаНалоговыйУчет: Period, Организация_Key,
 *   ОрганизацияЯвляетсяПлательщикомНДС (boolean), РежимНалогообложения,
 *   НДСМетодОтнесенияВЗачет;
 * - InformationRegister_УчетнаяПолитикаБухгалтерскийУчет: Period, Организация_Key,
 *   ОпределятьДоходОтРеализацииПоКурсуАванса (boolean).
 *
 * Каждый регистр читается одним запросом с точным фильтром
 * `Организация_Key eq guid'…' and Period le datetime'YYYY-MM-DDT23:59:59'`,
 * сортировкой `Period desc` и ограничением top (максимум 2 запроса на вызов).
 * Наборы и каждая колонка сверяются с реальной публикацией ($metadata):
 * чего нет в базе — то не запрашивается и отдаётся null, а не выдумкой.
 * Статус плательщика НДС сам по себе не определяет ставку операции и входной
 * НДС — блок только справка для решения, в draft/writeWith ничего не добавляет.
 * Только JSON-примитивы — блок переживает штатный TOON без потерь.
 */

const TAX_SET = "InformationRegister_УчетнаяПолитикаНалоговыйУчет";
const ACCOUNTING_SET = "InformationRegister_УчетнаяПолитикаБухгалтерскийУчет";

const TAX_VAT_PAYER = "ОрганизацияЯвляетсяПлательщикомНДС";
const TAX_REGIME = "РежимНалогообложения";
const TAX_CREDIT_METHOD = "НДСМетодОтнесенияВЗачет";
const ACCOUNTING_ADVANCE_RATE = "ОпределятьДоходОтРеализацииПоКурсуАванса";

const ORG_KEY = "Организация_Key";
const PERIOD = "Period";

/** Сколько последних срезов читаем: свежий + сосед для явного конфликта одного периода. */
const sliceTop = 3;

export type OrganizationPolicyStatus = "found" | "conflict" | "none" | "insufficient_context" | "unavailable";

export interface OrganizationPolicy {
  status: OrganizationPolicyStatus;
  /** Только справка: требует ли блок решения бухгалтера (явный конфликт срезов). */
  needsChoice: boolean;
  /** Доказанная организация, чей срез читали. */
  organizationRef: string | null;
  /** Дата документа (YYYY-MM-DD), на конец дня которой брали срез. */
  date: string | null;
  /** Срез налогового учёта: плательщик НДС (null — нет данных, не «нет»). */
  vatPayer: boolean | null;
  /** Срез налогового учёта: режим налогообложения. */
  taxRegime: string | null;
  /** Срез налогового учёта: метод отнесения НДС в зачёт. */
  vatCreditMethod: string | null;
  /** Срез бухгалтерского учёта: доход от реализации по курсу аванса. */
  advanceRateIncome: boolean | null;
  /** Периоды использованных срезов (null — срез этого регистра не найден). */
  asOf: { tax: string | null; accounting: string | null };
  /** Явный конфликт срезов одного периода — текст для решения, без выдуманных значений. */
  conflict: string | null;
  /** Чего не хватило в публикации или срезах (наборы, колонки, строки). */
  incomplete: string[];
  /** Краткое пояснение пользователю, включая явный конфликт и границу применимости. */
  note: string;
}

const asRow = (value: unknown): Row | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;

/** Проверенная ссылка: GUID без пустого значения. */
const cleanGuid = (value: unknown): string | undefined => {
  const guid = guidValue(value);
  return guid && guid !== EMPTY_GUID ? guid : undefined;
};

const cleanDate = (value: unknown): string | undefined =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;

const cleanText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

const cleanFlag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

const cleanPeriod = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

function publishedColumns(entity: EntityMeta | undefined, wanted: string[]): Set<string> | undefined {
  if (!entity) return undefined;
  const names = new Set(entity.properties.map((p) => p.name));
  // Без точного фильтра по организации и периоду регистр не читаем.
  if (!names.has(ORG_KEY) || !names.has(PERIOD)) return undefined;
  return new Set(wanted.filter((c) => names.has(c)));
}

interface Slice {
  period: string;
  row: Row;
}

function orderSlices(rows: Row[], org: string, end: string): Slice[] {
  const out: Slice[] = [];
  for (const row of rows) {
    const item = asRow(row);
    if (!item) continue;
    // Точный фильтр задали в запросе — ответ перепроверяем локально.
    if (cleanGuid(item[ORG_KEY]) !== org) continue;
    const period = cleanPeriod(item[PERIOD]);
    if (!period || period > end) continue;
    out.push({ period, row: item });
  }
  out.sort((a, b) => (a.period < b.period ? 1 : a.period > b.period ? -1 : 0));
  return out.slice(0, sliceTop);
}

/** Конфликт: один максимальный период, а значения различаются — брать нечего. */
function conflictingPeriod(slices: Slice[], pick: (row: Row) => string): string | undefined {
  if (slices.length < 2 || slices[0]!.period !== slices[1]!.period) return undefined;
  const top = slices[0]!.period;
  const seen = new Set<string>();
  for (const s of slices) {
    if (s.period !== top) break;
    seen.add(pick(s.row));
    if (seen.size > 1) return top;
  }
  return undefined;
}

export async function organizationPolicy(
  conn: Connection,
  source: { organization: unknown; date: unknown },
): Promise<OrganizationPolicy | undefined> {
  const org = cleanGuid(source?.organization);
  const date = cleanDate(source?.date);
  // Без доказанной организации и даты точного фильтра нет — запросов нет, блок опускается.
  if (!org || !date) return undefined;
  const end = `${date}T23:59:59`;

  const blank = (
    status: OrganizationPolicyStatus,
    note: string,
    extra?: Partial<OrganizationPolicy>,
  ): OrganizationPolicy => ({
    status,
    needsChoice: status === "conflict",
    organizationRef: org,
    date,
    vatPayer: null,
    taxRegime: null,
    vatCreditMethod: null,
    advanceRateIncome: null,
    asOf: { tax: null, accounting: null },
    conflict: null,
    incomplete: [],
    note,
    ...extra,
  });

  let meta: { entities: Map<string, EntityMeta> };
  try {
    meta = await conn.getMetadata();
  } catch {
    return blank("unavailable", "Учётная политика недоступна: не удалось прочитать публикацию базы.");
  }
  const taxCols = publishedColumns(meta.entities.get(TAX_SET), [
    TAX_VAT_PAYER,
    TAX_REGIME,
    TAX_CREDIT_METHOD,
  ]);
  const accountingCols = publishedColumns(meta.entities.get(ACCOUNTING_SET), [ACCOUNTING_ADVANCE_RATE]);
  if (!taxCols && !accountingCols)
    return blank(
      "unavailable",
      "Учётная политика недоступна: регистры учётной политики не опубликованы в этой базе.",
      { incomplete: [TAX_SET, ACCOUNTING_SET] },
    );

  const filter = and(cmp(ORG_KEY, "eq", odataGuid(org)), cmp(PERIOD, "le", `datetime'${end}'`));
  const read = async (set: string, columns: Set<string> | undefined): Promise<Row[] | undefined> => {
    if (!columns) return undefined;
    const select = [ORG_KEY, PERIOD, ...columns];
    const path = set + buildQuery({ select, filter, orderby: `${PERIOD} desc`, top: sliceTop });
    try {
      const page = await conn.client.getCollection<Row>(path);
      if (!page || !Array.isArray(page.value)) return [];
      return page.value;
    } catch {
      return undefined;
    }
  };
  // Независимые регистры — параллельно, всё равно не больше двух запросов.
  const [taxRows, accountingRows] = await Promise.all([
    read(TAX_SET, taxCols),
    read(ACCOUNTING_SET, accountingCols),
  ]);
  if (taxRows === undefined && accountingRows === undefined)
    return blank(
      "unavailable",
      "Учётная политика недоступна: не удалось прочитать регистры (нет прав или сбой).",
    );

  const incomplete: string[] = [];
  if (!taxCols) incomplete.push(`${TAX_SET}: набор или ключевые колонки не опубликованы`);
  if (!accountingCols) incomplete.push(`${ACCOUNTING_SET}: набор или ключевые колонки не опубликованы`);
  if (taxRows === undefined) incomplete.push(`${TAX_SET}: чтение отклонено`);
  if (accountingRows === undefined) incomplete.push(`${ACCOUNTING_SET}: чтение отклонено`);
  for (const missing of [TAX_VAT_PAYER, TAX_REGIME, TAX_CREDIT_METHOD].filter(
    (c) => taxCols && !taxCols.has(c),
  ))
    incomplete.push(`${TAX_SET}.${missing}: колонка не опубликована`);
  if (accountingCols && !accountingCols.has(ACCOUNTING_ADVANCE_RATE))
    incomplete.push(`${ACCOUNTING_SET}.${ACCOUNTING_ADVANCE_RATE}: колонка не опубликована`);

  const tax = orderSlices(taxRows ?? [], org, end);
  const accounting = orderSlices(accountingRows ?? [], org, end);

  const conflicts: string[] = [];
  const taxConflict = taxCols
    ? conflictingPeriod(tax, (row) =>
        JSON.stringify([
          cleanFlag(row[TAX_VAT_PAYER]),
          cleanText(row[TAX_REGIME]),
          cleanText(row[TAX_CREDIT_METHOD]),
        ]),
      )
    : undefined;
  if (taxConflict) conflicts.push(`${TAX_SET} на ${taxConflict}`);
  const accountingConflict = accountingCols
    ? conflictingPeriod(accounting, (row) => JSON.stringify([cleanFlag(row[ACCOUNTING_ADVANCE_RATE])]))
    : undefined;
  if (accountingConflict) conflicts.push(`${ACCOUNTING_SET} на ${accountingConflict}`);

  const taxRow = taxConflict ? undefined : tax[0]?.row;
  const accountingRow = accountingConflict ? undefined : accounting[0]?.row;

  const vatPayer = taxCols?.has(TAX_VAT_PAYER) && taxRow ? cleanFlag(taxRow[TAX_VAT_PAYER]) : null;
  const taxRegime = taxCols?.has(TAX_REGIME) && taxRow ? cleanText(taxRow[TAX_REGIME]) : null;
  const vatCreditMethod =
    taxCols?.has(TAX_CREDIT_METHOD) && taxRow ? cleanText(taxRow[TAX_CREDIT_METHOD]) : null;
  const advanceRateIncome =
    accountingCols?.has(ACCOUNTING_ADVANCE_RATE) && accountingRow
      ? cleanFlag(accountingRow[ACCOUNTING_ADVANCE_RATE])
      : null;

  const asOf = {
    tax: taxRow ? cleanPeriod(taxRow[PERIOD]) : null,
    accounting: accountingRow ? cleanPeriod(accountingRow[PERIOD]) : null,
  };
  if (taxCols && taxRows !== undefined && !taxRow && !taxConflict)
    incomplete.push(`${TAX_SET}: нет среза на ${end}`);
  if (accountingCols && accountingRows !== undefined && !accountingRow && !accountingConflict)
    incomplete.push(`${ACCOUNTING_SET}: нет среза на ${end}`);
  for (const [label, used, cols, row] of [
    [TAX_VAT_PAYER, vatPayer, taxCols, taxRow],
    [TAX_REGIME, taxRegime, taxCols, taxRow],
    [TAX_CREDIT_METHOD, vatCreditMethod, taxCols, taxRow],
    [ACCOUNTING_ADVANCE_RATE, advanceRateIncome, accountingCols, accountingRow],
  ] as const) {
    if (row && cols?.has(label) && used === null) incomplete.push(`${label}: в срезе пусто`);
  }

  // В вывод уходят только разобранные значения выше — исходные строки регистров не копируются.
  if (!taxRow && !accountingRow && !conflicts.length)
    return blank(
      "none",
      "Учётная политика организации на эту дату в базе не найдена — ставка и учёт только по документам.",
      {
        incomplete,
      },
    );

  const pieces: string[] = [];
  if (vatPayer !== null) pieces.push(vatPayer ? "плательщик НДС" : "не плательщик НДС");
  if (taxRegime) pieces.push(`режим: ${taxRegime}`);
  if (vatCreditMethod) pieces.push(`НДС в зачёт: ${vatCreditMethod}`);
  if (advanceRateIncome !== null)
    pieces.push(advanceRateIncome ? "доход по курсу аванса" : "доход не по курсу аванса");
  const base =
    pieces.length > 0
      ? `Учётная политика на ${date}: ${pieces.join("; ")}.`
      : `Учётная политика на ${date}: известные срезы есть, значений в них нет.`;
  const guard =
    " Статус плательщика сам по себе не определяет ставку операции и входной НДС — их проверяйте по операции и документам.";
  if (conflicts.length)
    return blank(
      "conflict",
      `${base} Конфликт срезов (${conflicts.join(", ")}): значения различаются — уточните политику в 1С.${guard}`,
      {
        needsChoice: true,
        conflict: `Разные записи одного периода: ${conflicts.join(", ")}.`,
        vatPayer,
        taxRegime,
        vatCreditMethod,
        advanceRateIncome,
        asOf,
        incomplete,
      },
    );
  return blank("found", base + guard, {
    vatPayer,
    taxRegime,
    vatCreditMethod,
    advanceRateIncome,
    asOf,
    incomplete,
  });
}

/** Финансовые документы, к которым прикладывается блок политики (рядом с историей). */
export function isOrganizationPolicySet(entitySet: string): boolean {
  return entitySet.startsWith("Document_");
}
