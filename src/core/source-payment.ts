import { activeDocument } from "../odata/active-documents.js";
import { minorUnits } from "../odata/document-totals.js";
import { asRow, breakdownName, ref } from "./payment-history-similarity.js";

type Row = Record<string, unknown>;

const lineFields = [
  "LineNumber",
  "СуммаПлатежа",
  "СуммаВзаиморасчетов",
  "СуммаНДС",
  "КурсВзаиморасчетов",
  "КратностьВзаиморасчетов",
  "ВалютаВзаиморасчетов_Key",
  "ДоговорКонтрагента_Key",
  "Договор_Key",
  "СчетНаОплату_Key",
  "ДокументРасчетовСКонтрагентом",
  "ДокументРасчетовСКонтрагентом_Type",
  "СчетУчетаРасчетовСКонтрагентомБУ_Key",
  "СчетУчетаРасчетовСКонтрагентомНУ_Key",
  "СчетУчетаРасчетовПоАвансам_Key",
  "СтатьяДвиженияДенежныхСредств_Key",
];
const lineLimit = 12;

/** The persisted document, never an example, a draft or a claim that the invoice is paid. */
export function sourcePayment(entitySet: string, source: Row) {
  const id = ref(source.Ref_Key);
  if (!id || !activeDocument(source)) return;
  const original = source[breakdownName];
  const lines = Array.isArray(original)
    ? original
        .slice(0, lineLimit)
        .map(asRow)
        .flatMap((line) =>
          line
            ? [
                Object.fromEntries(
                  lineFields.flatMap((key) =>
                    Object.hasOwn(line, key) &&
                    (line[key] == null || ["string", "number", "boolean"].includes(typeof line[key]))
                      ? [[key, line[key]]]
                      : [],
                  ),
                ),
              ]
            : [],
        )
    : [];
  return {
    id,
    entitySet,
    deleted: false,
    posted: typeof source.Posted === "boolean" ? source.Posted : null,
    number: source.Number,
    date: source.Date,
    ...(Object.hasOwn(source, "НомерВходящегоДокумента")
      ? {
          incomingNumber:
            typeof source.НомерВходящегоДокумента === "string"
              ? source.НомерВходящегоДокумента.trim() || null
              : null,
        }
      : {}),
    ...(Object.hasOwn(source, "ДатаВходящегоДокумента")
      ? {
          incomingDate:
            typeof source.ДатаВходящегоДокумента === "string" &&
            source.ДатаВходящегоДокумента &&
            !source.ДатаВходящегоДокумента.startsWith("0001")
              ? source.ДатаВходящегоДокумента
              : null,
        }
      : {}),
    amount: source.СуммаДокумента,
    operation: source.ВидОперации,
    purpose: source.НазначениеПлатежа,
    comment: source.Комментарий,
    paymentCode: source.КодНазначенияПлатежа ?? source.КНП,
    organizationRef: ref(source.Организация_Key),
    counterpartyRef: ref(source.Контрагент_Key),
    currencyRef: ref(source.ВалютаДокумента_Key),
    basisRef: ref(source.ДокументОснование ?? source.ДокументОснование_Key),
    basisType: source.ДокументОснование_Type ?? null,
    contractRef: ref(source.ДоговорКонтрагента_Key ?? source.Договор_Key),
    lines,
    lineCount: Array.isArray(original) ? original.length : null,
    partial: !Array.isArray(original) || lines.length !== original.length,
  };
}

function amountFits(amount: unknown, ...values: unknown[]) {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return false;
  const cents = minorUnits(amount);
  return (
    cents !== undefined &&
    Number.isSafeInteger(Number(cents)) &&
    values.every(
      (value) =>
        value === undefined ||
        ((typeof value === "number" || typeof value === "string") && minorUnits(value) === cents),
    )
  );
}

function lineNumber(n: unknown) {
  if (typeof n !== "number" && !(typeof n === "string" && /^[1-9]\d*$/.test(n))) return;
  const num = Number(n);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

type CopyDraft = { draft: Row } | { field: "amount" | "lines"; issue: string };

/** The app standard names the allocation table explicitly. Accept that exact
 * name only when it is proven: it must match the payment breakdown and point
 * at one unique source row. Any other table keeps the established rejection. */
function provenPaymentTable(line: Row, rows: unknown): boolean {
  if (line.table !== breakdownName) return false;
  if (!Array.isArray(rows) || !rows.length) return false;
  const numbers = rows.map((entry) => lineNumber(asRow(entry)?.LineNumber));
  if (numbers.some((n) => !n) || new Set(numbers).size !== numbers.length) return false;
  const wanted = lineNumber(line.lineNumber);
  if (wanted === undefined)
    return !Object.hasOwn(line, "lineNumber") && numbers.length === 1 && Object.hasOwn(line, "amount");
  return numbers.filter((n) => n === wanted).length === 1;
}

/** Accept only unambiguous amount aliases. Keep monetary, tax and FX validation in the preview. */
export function paymentCopyDraft(source: Row, input: Row): CopyDraft {
  const draft = { ...input };
  if (Object.hasOwn(draft, "amount")) {
    const fields = asRow(draft.fields);
    const changes = asRow(draft.changes);
    if (
      ("fields" in draft && !fields) ||
      !amountFits(draft.amount, fields?.СуммаДокумента, changes?.СуммаДокумента)
    )
      return {
        field: "amount",
        issue: "Укажите одну сумму документа числом с точностью до сотых. Проверьте суммы в шапке.",
      };
    draft.fields = { ...fields, СуммаДокумента: draft.amount };
    delete draft.amount;
  }
  if (!Array.isArray(draft.lines)) return { draft };
  const rows = source[breakdownName];
  const edits: Row[] = [];
  const used = new Set<number>();
  for (const value of draft.lines) {
    const line = asRow(value);
    const proven = line && Object.hasOwn(line, "table") && provenPaymentTable(line, rows);
    // A proven table names this exact breakdown and one unique row. Strip it so
    // the checks below see the same edit shape; anything else keeps the table
    // and is rejected by the established unknown-key checks.
    const edit =
      proven && line
        ? (Object.fromEntries(Object.entries(line).filter(([key]) => key !== "table")) as Row)
        : line;
    if (!edit || !Object.hasOwn(edit, "amount")) {
      if (edit && Object.keys(edit).some((key) => !["lineNumber", "fields"].includes(key)))
        return {
          field: "lines",
          issue: "Правки строки передавайте в fields вместе с её lineNumber. Не теряйте остальные реквизиты.",
        };
      const number = lineNumber(edit?.lineNumber);
      if (number && used.has(number))
        return { field: "lines", issue: "Укажите одну правку для каждой строки исходного платежа." };
      if (number) used.add(number);
      edits.push(proven ? edit : value);
      continue;
    }
    const fields = asRow(edit.fields);
    const original = Array.isArray(rows) ? rows : [];
    const number = lineNumber(
      Object.hasOwn(edit, "lineNumber")
        ? edit.lineNumber
        : original.length === 1 && draft.lines.length === 1
          ? asRow(original[0])?.LineNumber
          : undefined,
    );
    if (
      !number ||
      used.has(number) ||
      original.filter((entry) => lineNumber(asRow(entry)?.LineNumber) === number).length !== 1 ||
      Object.keys(edit).some((key) => !["lineNumber", "amount", "fields"].includes(key)) ||
      ("fields" in edit && !fields) ||
      !amountFits(edit.amount, fields?.СуммаПлатежа)
    )
      return {
        field: "lines",
        issue:
          "Сверьте sourcePayment.lines. Для каждой правки укажите исходный lineNumber и сумму платежа в fields.СуммаПлатежа. Уточните неоднозначное распределение.",
      };
    used.add(number);
    edits.push({ lineNumber: number, fields: { ...fields, СуммаПлатежа: edit.amount } });
  }
  draft.lines = edits;
  return { draft };
}

/** Compare a monetary edit only when every changed line is identified and no references changed. */
export function applyLineAmounts(source: Row, edits: unknown[]): Row[] | undefined {
  const original = source[breakdownName];
  if (!Array.isArray(original)) return;
  const result: Row[] = [];
  const indexed = new Map<number, Row>();
  for (const item of original) {
    const row = asRow(item);
    const n = lineNumber(row?.LineNumber);
    if (!row || !n || indexed.has(n)) return;
    const copy = { ...row };
    indexed.set(n, copy);
    result.push(copy);
  }
  for (const edit of edits) {
    const line = asRow(edit);
    const n = lineNumber(line?.lineNumber);
    const fields = asRow(line?.fields);
    const target = n && indexed.get(n);
    if (
      !target ||
      !fields ||
      Object.keys(fields).some(
        (key) =>
          !["СуммаПлатежа", "СуммаВзаиморасчетов", "СуммаНДС"].includes(key) || !amountFits(fields[key]),
      )
    )
      return;
    Object.assign(target, fields);
    indexed.delete(n);
  }
  return result;
}
