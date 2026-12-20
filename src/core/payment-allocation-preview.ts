import { minorUnits } from "../odata/document-totals.js";
import { EMPTY_GUID, guidValue, sameRef } from "../odata/guid.js";
import { asRow, breakdownName } from "./payment-history-similarity.js";
import { applyLineAmounts } from "./source-payment.js";

type Row = Record<string, unknown>;

export interface PaymentAllocationLinePreview {
  lineNumber: number;
  /** Planned СуммаПлатежа. Null when the value is not a provable number. */
  paymentAmount: number | null;
  /** Planned СуммаВзаиморасчетов. Null when absent or not a provable number. */
  settlementAmount: number | null;
  /** An explicit zero settlement stays zero and is never recalculated. */
  settlementKeptZero: boolean;
  /** The value was given by the user, not derived by the preview. */
  fromUser: boolean;
}

export interface PaymentAllocationPreview {
  status: "synced" | "explicit-lines" | "ambiguous";
  /** Which proven recalculation applies. Null unless status is synced. */
  variant: "one-to-one" | "no-settlement" | null;
  /** Planned СуммаДокумента. Null when no new total is given. */
  headerTotal: number | null;
  previousTotal: number | null;
  /** Document currency ref from the source, separately proven. Null when absent. */
  currencyRef: string | null;
  lines: PaymentAllocationLinePreview[];
  /** Sum of planned payments equals the planned header, or null when unknown. */
  headerMatchesLines: boolean | null;
  blockers: string[];
  explanation: string;
}

const payment = "СуммаПлатежа";
const settlement = "СуммаВзаиморасчетов";
const rate = "КурсВзаиморасчетов";
const multiplier = "КратностьВзаиморасчетов";
const vatAmount = "СуммаНДС";
const total = "СуммаДокумента";

/** Operations with no settlement: the allocation is only the money amount.
 * Mirrors _NO_SETTLE_OPS in reference/onec_copy.py and directOperations in
 * odata/bank-document-amounts.ts. */
const noSettlementOperations = new Set([
  "ПрочееПоступлениеБезналичныхДенежныхСредств",
  "ПрочееСписаниеБезналичныхДенежныхСредств",
]);

const basisLinkKeys = [
  "ДокументРасчетовСКонтрагентом",
  "ДокументРасчетовСКонтрагентом_Key",
  "ДокументРасчетовСКонтрагентом_Type",
  "СчетНаОплату_Key",
];

/** Row keys proving a settlement: empty in a row without settlement. */
const settlementLinkKeys = [
  "ДоговорКонтрагента_Key",
  "Договор_Key",
  "Сделка",
  "СчетУчетаРасчетов_Key",
  "СчетУчетаРасчетовСКонтрагентом_Key",
  "СчетУчетаРасчетовСКонтрагентомБУ_Key",
  "СчетУчетаРасчетовСКонтрагентомНУ_Key",
  "СчетУчетаРасчетовПоАвансам_Key",
  ...basisLinkKeys,
];

/** Header keys whose change cancels the automatic carry-over of the sample
 * analytics. Mirrors _reject_semantic_header_changes in reference/onec_copy.py:
 * only the new total itself is exempt. */
const semanticHeaderNames = new Set([
  "ВидОперации",
  "operation",
  "Контрагент",
  "Договор",
  "ДоговорКонтрагента",
  "Сделка",
  "ДокументОснование",
  "Основание",
  "СчетНаОплату",
  "ВалютаДокумента",
  "ВалютаДокумента_Key",
  "ВалютаВзаиморасчетов_Key",
]);

function blocksAutoSync(key: string): boolean {
  if (key === total || key === "amount") return false;
  if (
    key.startsWith("Сумма") ||
    key.endsWith("_Key") ||
    key.endsWith("_Type") ||
    key.startsWith("СтавкаНДС") ||
    key.startsWith("Курс") ||
    key.startsWith("Кратность") ||
    key === "УчитыватьНДС"
  )
    return true;
  return semanticHeaderNames.has(key);
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") {
    const text = value.trim();
    return text === "" || text.toLowerCase() === EMPTY_GUID;
  }
  return guidValue(value) === EMPTY_GUID;
}

/** An explicit zero, not an absence: null/"" prove nothing, zero proves. */
function isExplicitZero(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "" && minorUnits(value) === 0n;
}

function isOne(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  return minorUnits(value) === 100n;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const left = minorUnits(a);
  const right = minorUnits(b);
  if (left !== undefined && right !== undefined) return left === right;
  return sameRef(a, b);
}

function toNumber(value: unknown): number | undefined {
  const units = minorUnits(value);
  if (units === undefined) return;
  const result = Number(units) / 100;
  return Number.isSafeInteger(Number(units)) && minorUnits(result) === units ? result : undefined;
}

function vatLabelIsEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "number") return minorUnits(value) === 0n;
  if (typeof value !== "string") return false;
  const folded = value.split(/\s+/).join("").toLowerCase();
  return folded === "" || folded === "безндс" || minorUnits(value) === 0n;
}

function headerEdits(draft: Row): Row {
  return { ...asRow(draft.fields), ...asRow(draft.changes) };
}

function draftTotal(draft: Row): number | undefined {
  const edits = headerEdits(draft);
  const raw = draft.amount ?? edits[total];
  const value = toNumber(raw);
  return value !== undefined && value >= 0 ? value : undefined;
}

function hasExplicitLines(draft: Row): boolean {
  return Array.isArray(draft.lines) && draft.lines.length > 0;
}

function withoutTable(line: Row): Row {
  if (!Object.hasOwn(line, "table")) return line;
  if (line.table !== breakdownName) return line;
  return Object.fromEntries(Object.entries(line).filter(([key]) => key !== "table")) as Row;
}

function echoLine(line: unknown): PaymentAllocationLinePreview | undefined {
  const row = asRow(line);
  if (!row) return;
  const fields = asRow(row.fields);
  const n = row.lineNumber ?? row.LineNumber;
  const lineNumberValue = typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : Number(n);
  if (!Number.isSafeInteger(lineNumberValue) || lineNumberValue < 1) return;
  const paymentRaw = fields?.[payment] ?? (Object.hasOwn(row, "amount") ? row.amount : undefined);
  const paymentAmount = paymentRaw === undefined ? null : (toNumber(paymentRaw) ?? null);
  const settlementRaw = fields?.[settlement];
  const settlementAmount = settlementRaw === undefined ? null : (toNumber(settlementRaw) ?? null);
  return {
    lineNumber: lineNumberValue,
    paymentAmount,
    settlementAmount,
    settlementKeptZero: settlementRaw !== undefined && isExplicitZero(settlementRaw),
    fromUser: true,
  };
}

function sourceLine(row: Row): PaymentAllocationLinePreview | undefined {
  const n = row.LineNumber;
  const lineNumberValue = typeof n === "number" ? n : Number(n);
  if (!Number.isSafeInteger(lineNumberValue) || lineNumberValue < 1) return;
  return {
    lineNumber: lineNumberValue,
    paymentAmount: toNumber(row[payment]) ?? null,
    settlementAmount: row[settlement] === undefined ? null : (toNumber(row[settlement]) ?? null),
    settlementKeptZero: isExplicitZero(row[settlement]),
    fromUser: false,
  };
}

function headerMatches(headerTotal: number | null, lines: PaymentAllocationLinePreview[]): boolean | null {
  if (headerTotal === null || !lines.length) return null;
  const total = minorUnits(headerTotal);
  if (total === undefined) return null;
  let sum = 0n;
  for (const line of lines) {
    const value = minorUnits(line.paymentAmount);
    if (value === undefined) return null;
    sum += value;
  }
  return sum === total;
}

/** Read-only projection of the planned breakdown for a 1C copy with a new
 * amount. Never changes the source, never rewrites user values, never touches
 * the network: currency and settlement are proven from the source row alone.
 * Returns undefined when there is nothing to project (no new total and no
 * explicit lines). */
export function paymentAllocationPreview(source: Row, draft: Row): PaymentAllocationPreview | undefined {
  const input = asRow(draft) ?? {};
  const breakdown = source[breakdownName];
  const rows = Array.isArray(breakdown) ? breakdown.map(asRow).filter((row): row is Row => !!row) : undefined;
  const previousTotal = toNumber(source[total]) ?? null;
  const headerTotal = draftTotal(input) ?? null;
  const newTotal = headerTotal !== null && !sameValue(headerTotal, previousTotal) ? headerTotal : null;
  const explicit = hasExplicitLines(input);
  if (newTotal === null && !explicit) return;
  const currencyRef = guidValue(source.ВалютаДокумента_Key);
  const currency: string | null = currencyRef && currencyRef !== EMPTY_GUID ? currencyRef : null;

  const base = {
    headerTotal: newTotal ?? previousTotal,
    previousTotal,
    currencyRef: currency,
  };

  if (explicit) {
    const edits = (input.lines as unknown[]).map((line) => withoutTable(asRow(line) ?? {}));
    const overlaid = applyLineAmounts(source, edits);
    if (overlaid) {
      const editedNumbers = new Set(
        edits
          .map((line) => asRow(line))
          .map((line) => {
            const n = line?.lineNumber ?? line?.LineNumber;
            return typeof n === "number" ? n : Number(n);
          }),
      );
      const planned = overlaid.flatMap((row) => {
        const base = sourceLine(row);
        if (!base) return [];
        return [{ ...base, fromUser: editedNumbers.has(base.lineNumber) }];
      });
      const matches = headerMatches(newTotal ?? previousTotal, planned);
      const changed = planned.filter((line) => line.fromUser).length;
      return {
        ...base,
        status: "explicit-lines",
        variant: null,
        lines: planned,
        headerMatchesLines: matches,
        blockers: [],
        explanation:
          `Строки заданы явно (${changed} из ${planned.length}) и показаны как есть, без пересчёта; источник не изменён. ` +
          (matches === true
            ? "Сумма строк совпадает с суммой шапки."
            : matches === false
              ? "Сумма строк расходится с суммой шапки: сверьте распределение перед открытием формы."
              : "Связь с суммой шапки не доказана числами: сверьте распределение перед открытием формы."),
      };
    }
    const echoed = edits.map(echoLine).filter((line): line is PaymentAllocationLinePreview => !!line);
    return {
      ...base,
      status: "explicit-lines",
      variant: null,
      lines: echoed,
      headerMatchesLines: null,
      blockers: [],
      explanation:
        "Строки заданы явно и показаны как переданы, без пересчёта; источник не изменён. " +
        "Неденежные правки проверяются при подготовке формы.",
    };
  }

  const fail = (blockers: string[], detail: string): PaymentAllocationPreview => {
    const shown =
      rows?.flatMap((row) => {
        const line = sourceLine(row);
        return line ? [line] : [];
      }) ?? [];
    return {
      ...base,
      status: "ambiguous",
      variant: null,
      lines: shown,
      headerMatchesLines: headerMatches(newTotal ?? previousTotal, shown),
      blockers,
      explanation:
        `Автопересчёт расшифровки невозможен (${detail}). Показаны прежние строки источника без изменений. ` +
        `Укажите lines: lineNumber исходной строки и поля «${payment}» и «${settlement}».`,
    };
  };

  if (!rows || !rows.length) return fail(["no-breakdown"], "в источнике нет расшифровки платежа");
  if (previousTotal === null) return fail(["amount"], "прежняя сумма документа не доказана числом");
  if (newTotal === null) return undefined; // Недостижимо: выше либо возврат, либо явные строки.
  if (rows.length !== 1) return fail(["multi-row"], "в расшифровке несколько строк");
  const row = rows[0]!;
  const plannedNumber = (() => {
    const n = row.LineNumber;
    const value = typeof n === "number" ? n : Number(n);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  })();
  if (plannedNumber === undefined) return fail(["line-number"], "номер единственной строки не доказан");

  const edits = headerEdits(input);
  const changedKeys = Object.keys(edits).filter((key) => {
    if (["Date", "Дата", "date"].includes(key)) return false;
    if (["НазначениеПлатежа", "Комментарий", "КодНазначенияПлатежа", "КНП", "КодБК"].includes(key))
      return false;
    return !sameValue(edits[key], source[key]);
  });
  if (changedKeys.some(blocksAutoSync))
    return fail(
      ["header-context"],
      `в шапке вместе с суммой меняются ${changedKeys
        .filter(blocksAutoSync)
        .map((key) => `«${key}»`)
        .join(", ")} — аналитику образца не переношу`,
    );
  if (
    Object.keys(source).some(
      (key) => key !== breakdownName && Array.isArray(source[key]) && (source[key] as unknown[]).length,
    )
  )
    return fail(["other-tables"], "сумма документа связана с другой табличной частью");
  if (!sameValue(row[payment], previousTotal))
    return fail(["row-mismatch"], "строка расшифровки не равна прежней сумме");

  const vat = row[vatAmount];
  if (!(vat === undefined || vat === null || vat === "" || minorUnits(vat) === 0n))
    return fail(["vat-amount"], "в строке указан НДС — его пересчёт не доказан");
  if (!isEmpty(row["СтавкаНДС_Key"]))
    return fail(["vat-rate"], "в строке ставка НДС ссылкой — процент не доказан");
  if (!vatLabelIsEmpty(row["СтавкаНДС"]))
    return fail(["vat-rate"], "в строке указана ставка НДС — пересчёт не доказан");
  if (basisLinkKeys.some((key) => !isEmpty(row[key])))
    return fail(["basis-link"], "строка привязана к расчётному документу (зачёт)");

  const lineOf = (
    paymentAmount: number,
    settlementAmount: number | null,
    settlementKeptZero: boolean,
  ): PaymentAllocationLinePreview => ({
    lineNumber: plannedNumber,
    paymentAmount,
    settlementAmount,
    settlementKeptZero,
    fromUser: false,
  });

  if (isExplicitZero(row[settlement]) && isExplicitZero(row[rate])) {
    if (typeof source.ВидОперации !== "string" || !noSettlementOperations.has(source.ВидОперации))
      return fail(
        ["operation"],
        `вид операции «${String(source.ВидОперации ?? "")}» не доказывает отсутствие взаиморасчётов`,
      );
    const mult = row[multiplier];
    if (!(
      mult === undefined ||
      mult === null ||
      mult === "" ||
      minorUnits(mult) === 0n ||
      minorUnits(mult) === 100n
    ))
      return fail(["rate"], "в строке кратность взаиморасчётов не доказана 0 или 1");
    if (!currency) return fail(["currency"], "валюта документа не доказана");
    if (!isEmpty(row["ВалютаВзаиморасчетов_Key"]))
      return fail(["currency"], "в строке указана валюта взаиморасчётов — без расчётов её не переношу");
    const filled = settlementLinkKeys.filter((key) => !isEmpty(row[key]));
    if (filled.length) return fail(["basis-link"], `в строке заполнен реквизит расчётов «${filled[0]}»`);
    return {
      ...base,
      status: "synced",
      variant: "no-settlement",
      lines: [lineOf(newTotal, 0, true)],
      headerMatchesLines: true,
      blockers: [],
      explanation:
        `Операция без взаиморасчётов: строка равна прежней сумме ${previousTotal}, ` +
        `сумма и курс расчётов — явные нули. При открытии формы копии ` +
        `пересчитается только «${payment}» → ${newTotal}, явные нули останутся нулями. ` +
        `Проверьте счета и аналитику строки перед подтверждением.`,
    };
  }

  if (!currency) return fail(["currency"], "валюта документа не доказана");
  const rowCurrency = guidValue(row["ВалютаВзаиморасчетов_Key"]);
  if (rowCurrency && rowCurrency !== EMPTY_GUID && !sameRef(rowCurrency, currency))
    return fail(["currency"], "в строке иная валюта взаиморасчётов");
  if (!isOne(row[rate])) return fail(["rate"], "в строке курс взаиморасчётов отличен от 1");
  if (!isOne(row[multiplier])) return fail(["rate"], "в строке кратность взаиморасчётов отлична от 1");
  if (
    row[settlement] === undefined ||
    row[settlement] === null ||
    row[settlement] === "" ||
    !sameValue(row[settlement], previousTotal)
  )
    return fail(["settlement"], `«${settlement}» строки не равен сумме документа 1:1`);
  return {
    ...base,
    status: "synced",
    variant: "one-to-one",
    lines: [lineOf(newTotal, newTotal, false)],
    headerMatchesLines: true,
    blockers: [],
    explanation:
      `Единственная строка равна прежней сумме ${previousTotal}: НДС пуст, валюта и курс совпадают с документом, зачёта нет. ` +
      `При открытии формы копии «${payment}» и «${settlement}» станут ${newTotal}. ` +
      `Проверьте счета и аналитику строки перед подтверждением.`,
  };
}
