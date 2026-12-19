import { ProblemError } from "../errors.js";
import { minorUnits } from "../odata/document-totals.js";
import { isEmptyReferenceValue, sameRef } from "../odata/guid.js";
import { byLineNumber } from "../odata/write-verification.js";
import type { ODataEntity as Row } from "../types/odata.js";
import type { LineOverride } from "./write.js";

export const cashPaymentSection = "РасшифровкаПлатежа";
const cashOrders = new Set(["Document_ПриходныйКассовыйОрдер", "Document_РасходныйКассовыйОрдер"]);
const documentAmount = "СуммаДокумента";
const payment = "СуммаПлатежа";
const settlement = "СуммаВзаиморасчетов";

export function cashPaymentRows(entitySet: string, source: Row, headerOverrides: Row): Row[] | undefined {
  if (!cashOrders.has(entitySet)) return;
  if (Object.hasOwn(headerOverrides, cashPaymentSection))
    requestAmounts("Расшифровка платежа — табличная часть. Передайте правки её строк через lines.");
  const rows = source[cashPaymentSection];
  return Array.isArray(rows) ? (rows as Row[]) : [];
}

function sameAmount(a: unknown, b: unknown): boolean {
  const amount = minorUnits(a);
  return a === b || (amount !== undefined && amount === minorUnits(b));
}

function samePaymentContext(before: Row, after: Row): boolean {
  return Object.keys(after)
    .filter((key) =>
      /^(Валюта|Курс|Кратность|Договор|Контрагент|ВидОперации|СуммаНДС|СтавкаНДС|УчитыватьНДС|СуммаВключаетНДС)/.test(
        key,
      ),
    )
    .every((key) => sameRef(before[key], after[key]) || sameAmount(before[key], after[key]));
}

function matchesCurrencyAndTax(header: Row, row: Row): boolean {
  const currency = header.ВалютаДокумента_Key;
  const rowCurrencies = Object.keys(row).filter((key) => /^Валюта.*_Key$/.test(key));
  return (
    rowCurrencies.every((key) => isEmptyReferenceValue(row[key]) || sameRef(row[key], currency)) &&
    [header, row].every((fields) =>
      Object.entries(fields).every(([key, value]) => {
        if (/^(Курс|Кратность)(Валюты|Документа|Взаиморасчетов)?$/.test(key))
          return minorUnits(value) === 100n;
        return !key.startsWith("СуммаНДС") || minorUnits(value) === 0n;
      }),
    )
  );
}

function requestAmounts(reason: string): never {
  throw new ProblemError({
    code: "invalid_input",
    status: 422,
    what: reason,
    param: "lines",
    hint:
      "Укажите в lines номера строк расшифровки (lineNumber), а в fields каждой изменяемой строки — " +
      "СуммаПлатежа и СуммаВзаиморасчетов. Суммы платежа по всем строкам должны давать СуммаДокумента.",
  });
}

function missingVatFields(source: Row, explicit: Row | undefined): string[] {
  return Object.entries(source).flatMap(([field, value]) => {
    if (!field.startsWith("СуммаНДС")) return [];
    const amount = minorUnits(value);
    return amount !== undefined && amount !== 0n && minorUnits(explicit?.[field]) === undefined
      ? [field]
      : [];
  });
}

function requestVat(
  headerFields: string[],
  lineFields: Array<{ lineNumber: number; fields: string[] }>,
  singlePaymentNeedsEdit: boolean,
): never {
  const missingRows = lineFields.map(({ lineNumber }) => lineNumber);
  const lineLocation = missingRows.length === 1 ? "В строке " : "В строках ";
  let lineMessage = missingRows.length ? lineLocation + missingRows.join(", ") + " укажите сумму НДС." : "";
  if (singlePaymentNeedsEdit) {
    const amounts = missingRows.length
      ? "сумму платежа, сумму взаиморасчётов и сумму НДС"
      : "сумму платежа и сумму взаиморасчётов";
    lineMessage = "В строке 1 укажите " + amounts + ". Сумма платежа должна совпадать с суммой ордера.";
  }
  const headerMessage = headerFields.length ? "Укажите сумму НДС в шапке ордера." : "";
  const paymentHint = singlePaymentNeedsEdit
    ? " Укажите в lines строку с lineNumber = 1 и заполните СуммаПлатежа и СуммаВзаиморасчетов в её fields." +
      " СуммаПлатежа должна совпадать с СуммаДокумента."
    : "";
  const headerHint = headerFields.length
    ? " Укажите НДС в fields шапки (" + headerFields.join(", ") + ")."
    : "";
  const lineHint = lineFields.length
    ? " Укажите НДС в lines, в fields нужной строки (" +
      lineFields.map(({ lineNumber, fields }) => `строка ${lineNumber}, ${fields.join(", ")}`).join(", ") +
      ")."
    : "";
  throw new ProblemError({
    code: "invalid_input",
    status: 422,
    what: [lineMessage, headerMessage].filter(Boolean).join(" "),
    param: lineFields.length ? "lines" : "fields",
    hint: (
      paymentHint +
      headerHint +
      lineHint +
      " Передайте новую сумму НДС или 0, если в новом ордере НДС нет."
    ).trim(),
  });
}

function mirrorsHeader(source: Row, draft: Row, original: Row, row: Row): boolean {
  const oldAmount = minorUnits(source[documentAmount]);
  return (
    oldAmount !== undefined &&
    minorUnits(original[payment]) === oldAmount &&
    minorUnits(original[settlement]) === oldAmount &&
    samePaymentContext(source, draft) &&
    samePaymentContext(original, row) &&
    matchesCurrencyAndTax(source, original)
  );
}

/** Согласует изменённую сумму ПКО/РКО с расшифровкой до сохранения команды. */
export function cashCopyAmounts(
  source: Row,
  sourceRows: Row[],
  draft: Row,
  {
    headerOverrides,
    lines,
    preview = true,
  }: { headerOverrides: Row; lines?: LineOverride[]; preview?: boolean },
): void {
  const original = byLineNumber(sourceRows);
  const table = draft[cashPaymentSection];
  const rows = Array.isArray(table) ? byLineNumber(table as Row[]) : [];
  const newValue = draft[documentAmount];
  const newAmount = minorUnits(newValue);
  const headerChanged = !sameAmount(source[documentAmount], newValue);
  const edited = new Map(lines?.map(({ lineNumber, fields }) => [lineNumber, fields]));
  const editHas = (index: number, field: string) => Object.hasOwn(edited.get(index + 1) ?? {}, field);
  const changedPayments = rows.flatMap((item, i) =>
    sameAmount(original[i]?.[payment], item?.[payment]) ? [] : [i],
  );
  const headerVat = headerChanged || changedPayments.length ? missingVatFields(source, headerOverrides) : [];
  // Если у ордера одна строка, её платёж должен совпасть с новой суммой шапки.
  // Сразу просим НДС этой строки, даже если пользователь пока передал только реквизиты шапки.
  const singlePaymentNeedsEdit =
    headerChanged &&
    original.length === 1 &&
    rows.length === 1 &&
    newAmount !== undefined &&
    minorUnits(rows[0]?.[payment]) !== newAmount;
  const taxLines = singlePaymentNeedsEdit ? [0] : changedPayments;
  const lineVat = taxLines.flatMap((i) => {
    const fields = missingVatFields(original[i] ?? {}, edited.get(i + 1));
    return fields.length ? [{ lineNumber: i + 1, fields }] : [];
  });
  if (headerVat.length || lineVat.length) requestVat(headerVat, lineVat, singlePaymentNeedsEdit);
  if (!original.length) return;

  const row = rows[0];
  const old = original[0];
  if (original.length === 1 && rows.length === 1 && old && row && mirrorsHeader(source, draft, old, row)) {
    if (editHas(0, settlement) && minorUnits(row[settlement]) !== newAmount)
      requestAmounts(
        "В исходном ордере суммы совпадают, валюта и курс сохранены. Проверьте сумму взаиморасчётов.",
      );
    if (
      preview &&
      headerChanged &&
      newAmount !== undefined &&
      (!editHas(0, payment) || minorUnits(row[payment]) === newAmount)
    ) {
      const amount = (field: string) => (editHas(0, field) ? row[field] : newValue);
      draft[cashPaymentSection] = [{ ...row, [payment]: amount(payment), [settlement]: amount(settlement) }];
      return;
    }
    if (!preview && headerChanged && newAmount !== undefined && minorUnits(row[payment]) === newAmount) {
      if (minorUnits(row[settlement]) === newAmount) return;
      requestAmounts(
        "Сумма взаиморасчётов в сохранённой копии расходится с суммой ордера. Обновите предпросмотр.",
      );
    }
  }

  if (
    !headerChanged &&
    rows.length === original.length &&
    !changedPayments.length &&
    !rows.some((_item, i) => editHas(i, settlement))
  )
    return;

  const amounts = rows.map((item) => minorUnits(item?.[payment]));
  if (
    rows.length !== original.length ||
    newAmount === undefined ||
    amounts.some((value) => value === undefined) ||
    amounts.reduce<bigint>((sum, value) => sum + (value ?? 0n), 0n) !== newAmount
  ) {
    requestAmounts(
      "Укажите суммы платежей и взаиморасчётов по строкам. Общая сумма платежей должна совпадать с суммой ордера.",
    );
  }

  if (
    rows.some((item, i) => {
      if (editHas(i, settlement)) return minorUnits(item?.[settlement]) === undefined;
      return !sameAmount(original[i]?.[payment], item?.[payment]);
    })
  ) {
    requestAmounts("Для изменённого платежа требуется явно указать сумму взаиморасчётов в его строке.");
  }
}
