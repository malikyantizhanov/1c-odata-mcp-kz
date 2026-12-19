import { DOCUMENTS } from "../config/mapping.js";
import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import {
  isDirectBankPayment,
  isOwnCurrencyExchange,
  requiresBankSettlement,
} from "../odata/bank-document-amounts.js";
export { isBankPaymentCopy } from "../odata/bank-document-amounts.js";
import { minorUnits } from "../odata/document-totals.js";
import { guidValue, isEmptyReferenceValue, sameRef } from "../odata/guid.js";
import { byLineNumber } from "../odata/write-verification.js";
import type { ODataEntity as Row } from "../types/odata.js";
import { cashPaymentSection as section } from "./cash-copy-amounts.js";
import { contractCurrencyRef, currencyByRef } from "./currency-kz.js";
import type { LineOverride } from "./write.js";

const payment = "СуммаПлатежа";
const settlement = "СуммаВзаиморасчетов";
const amount = "СуммаДокумента";
const currency = "ВалютаДокумента_Key";
const contract = "ДоговорКонтрагента_Key";
const settlementAccount = "СчетУчетаРасчетовСКонтрагентомБУ_Key";
const cashFlowArticle = "СтатьяДвиженияДенежныхСредств_Key";
const outgoingOrder = "Document_ПлатежноеПоручениеИсходящее";
const taxOperation = "ПеречислениеНалога";
const fundTables = new Set(["ПеречислениеПенсионныхВзносов", "ПеречислениеСоциальныхОтчислений"]);
const dateCopyHeaderFields = new Set(["Комментарий", "НазначениеПлатежа"]);

/** Resolve user abbreviations only when the published sample proves the real field name. */
export function bankCopyHeader(source: Row, changes: Row): Row {
  const result = { ...changes };
  for (const [alias, name] of [
    ["КБК", "КодБК"],
    ["КНП", "КодНазначенияПлатежа"],
  ] as const) {
    if (!Object.hasOwn(result, alias) || Object.hasOwn(source, alias) || !Object.hasOwn(source, name))
      continue;
    if (Object.hasOwn(result, name) && result[alias] !== result[name])
      throw new ProblemError({
        code: "invalid_input",
        status: 422,
        what: `Для ${alias} указаны разные значения. Уточните код платежа.`,
        param: "fields",
        hint: `Оставьте одно значение в fields.${name}.`,
      });
    result[name] = result[alias];
    delete result[alias];
  }
  return result;
}

function requestAmounts(reason: string, fields = [payment, settlement]): never {
  throw new ProblemError({
    code: "invalid_input",
    status: 422,
    what: reason,
    param: "lines",
    suggestion: { kind: "payment_allocation", lineFields: fields },
    hint:
      "Укажите в lines номер каждой изменяемой строки (lineNumber) и её поля " +
      fields.join(", ") +
      " в fields. Сумма платежей по строкам должна совпадать с СуммаДокумента.",
  });
}

function readRows(value: unknown): Row[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((row) => !row || typeof row !== "object" || Array.isArray(row)))
    requestAmounts("Не удалось прочитать строки расшифровки платежа. Проверьте образец в 1С.");
  return byLineNumber(value as Row[]);
}

function lineNumber(row: Row, i: number): number {
  return row.LineNumber == null ? i + 1 : Number(row.LineNumber);
}

const technicalZeroFields = new Set([
  payment,
  settlement,
  "СуммаНДС",
  "КурсВзаиморасчетов",
  "КурсНаДатуПриобретенияРеализацииВалюты",
]);
const technicalReferences = new Set([
  "ДоговорКонтрагента_Key",
  "СтавкаНДС_Key",
  cashFlowArticle,
  settlementAccount,
  "СчетУчетаРасчетовСКонтрагентомНУ_Key",
  "СчетУчетаРасчетовСКонтрагентом_Key",
  "СчетУчетаРасчетовПоАвансам_Key",
  "СчетНаОплату_Key",
  "Сделка",
]);

function zeroBreakdown(source: Row, row: Row, activeReferences: Set<string>, unitRate = false) {
  if (
    String(row.LineNumber) !== "1" ||
    ![payment, settlement, "СуммаНДС"].every((key) => Object.hasOwn(row, key))
  )
    return false;
  const unit = (value: unknown) => value === 1 || (typeof value === "string" && /^1(?:\.0+)?$/.test(value));
  if (unitRate && (!unit(row[settlementRate]) || !unit(row[settlementMultiplier]))) return false;
  return Object.entries(row).every(([key, value]) => {
    if (key === "LineNumber" || key.startsWith("odata.") || key.includes("@")) return true;
    if (key === "Ref_Key") return isEmptyReferenceValue(value) || sameRef(value, source.Ref_Key);
    if (key === "Сделка_Type") return value === "StandardODATA.Undefined";
    if (technicalReferences.has(key))
      return isEmptyReferenceValue(value) || (activeReferences.has(key) && activeRef(value) !== undefined);
    if (unitRate && (key === settlementRate || key === settlementMultiplier)) return unit(value);
    if (technicalZeroFields.has(key)) return minorUnits(value) === 0n;
    // Некоторые версии 1С заполняют единичную кратность даже в строке без платежа.
    return key === settlementMultiplier && [0n, 100n].includes(minorUnits(value) ?? -1n);
  });
}

function hasTechnicalBankRow(entitySet: string, source: Row, header: Row, rows: Row[]) {
  const operation = DOCUMENTS.bankIn.some((set) => set === entitySet)
    ? "ПрочееПоступлениеБезналичныхДенежныхСредств"
    : "ПрочееСписаниеБезналичныхДенежныхСредств";
  const row = rows[0];
  if (rows.length !== 1 || !row || source.ВидОперации !== operation) return false;
  const after = { ...source, ...header };
  if (
    changed(source, after, contextField) ||
    changed(source, after, taxField) ||
    source.УчитыватьНДС === true ||
    (source[contract] != null && !isEmptyReferenceValue(source[contract])) ||
    Object.entries(source).some(
      ([key, value]) =>
        (key.startsWith("СуммаНДС") && minorUnits(value) !== 0n) ||
        (key !== section && Array.isArray(value) && value.length > 0),
    )
  )
    return false;
  const mirrored =
    entitySet === "Document_ПлатежныйОрдерСписаниеДенежныхСредств" &&
    activeRef(row[settlementAccount]) &&
    sameRef(row[settlementAccount], source[settlementAccount]);
  return zeroBreakdown(source, row, new Set(mirrored ? [settlementAccount] : []));
}

export function bankPaymentRows(
  entitySet: string,
  source: Row,
  header: Row,
  lines: LineOverride[] = [],
): Row[] {
  if (Object.hasOwn(header, section))
    requestAmounts("Расшифровка платежа — табличная часть. Передайте правки её строк через lines.");
  const published = readRows(source[section]);
  const rows =
    !lines.length &&
    !activeRef(published[0]?.[settlementAccount]) &&
    hasTechnicalBankRow(entitySet, source, header, published)
      ? []
      : published;
  const numbers = new Set(rows.map(lineNumber));
  if (
    numbers.size !== rows.length ||
    [...numbers].some((number) => !Number.isSafeInteger(number) || number < 1)
  )
    requestAmounts("В образце повреждены номера строк расшифровки. Выберите корректный образец в 1С.");
  if (lines.length && !rows.length)
    requestAmounts("В образце нет строк расшифровки платежа. Выберите образец с заполненной расшифровкой.");
  if (
    new Set(lines.map((line) => line.lineNumber)).size !== lines.length ||
    lines.some(({ fields }) => Object.hasOwn(fields, "LineNumber"))
  )
    requestAmounts("Укажите правку для каждой строки один раз и сохраните номера строк.");
  const missing = lines.filter((line) => !numbers.has(line.lineNumber));
  if (missing.length)
    requestAmounts(
      "В расшифровке нет строк с номерами " + missing.map((line) => line.lineNumber).join(", ") + ".",
    );
  return rows;
}

export function patchBankPaymentRows(rows: Row[], lines: LineOverride[] = []): Row[] {
  const edits = new Map(lines.map(({ lineNumber, fields }) => [lineNumber, fields]));
  return rows.map((row, index) => ({ ...row, ...edits.get(lineNumber(row, index)) }));
}

function sameAmount(a: unknown, b: unknown) {
  const units = minorUnits(a);
  return a === b || (units !== undefined && units === minorUnits(b));
}

const contextField =
  /^(Валюта|Курс|Кратность|Договор|Контрагент|ВидОперации|Организация|СчетОрганизации|СчетКонтрагента|СчетБанк|СчетУчета|СтатьяДвижения|Субконто)/;
const taxField = /^(СуммаНДС|СтавкаНДС|УчитыватьНДС|СуммаВключаетНДС)/;
const rateField = /^(Курс|Кратность)/;
const settlementRate = "КурсВзаиморасчетов";
const settlementMultiplier = "КратностьВзаиморасчетов";

// Курс публикуется с большей точностью, чем денежные суммы.
function positiveDecimal(value: unknown) {
  const parts = /^(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!parts) return;
  const digits = BigInt(parts[1]! + (parts[2] ?? ""));
  if (digits > 0n) return { digits, scale: 10n ** BigInt(parts[2]?.length ?? 0) };
}

async function isTenge(conn: Connection, value: unknown) {
  try {
    return (await currencyByRef(conn, activeRef(value)))?.isTenge === true;
  } catch {
    return false;
  }
}

function changed(before: Row, after: Row, names: RegExp) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].some(
    (key) => names.test(key) && !sameRef(before[key], after[key]) && !sameAmount(before[key], after[key]),
  );
}

function activeRef(value: unknown) {
  return isEmptyReferenceValue(value) ? undefined : guidValue(value);
}

async function settlementMode(conn: Connection, header: Row, row: Row, noContractTenge: boolean) {
  const docCurrency = activeRef(header[currency]);
  const contractValue = row[contract] ?? header[contract];
  const contractRef = activeRef(contractValue);
  if (!docCurrency || (contractValue != null && !isEmptyReferenceValue(contractValue) && !contractRef))
    return "unknown";
  const rowCurrency = activeRef(row.ВалютаВзаиморасчетов_Key);
  const contractCurrency = contractRef
    ? activeRef(await contractCurrencyRef(conn, "Catalog_ДоговорыКонтрагентов", contractRef))
    : undefined;
  if (rowCurrency && contractCurrency && rowCurrency !== contractCurrency) return "conflict";
  if (activeRef(row[currency]) && !sameRef(row[currency], docCurrency)) return "conflict";
  const declared = rowCurrency ?? contractCurrency;
  if (declared && declared !== docCurrency) return "foreign";
  if (contractCurrency) return "same";
  if (!contractRef && noContractTenge && (await isTenge(conn, docCurrency))) return "tenge";
  return declared ? "equal_declared" : "unknown";
}

function invalidVat(fields: Row, paid: bigint, countVat: unknown): string[] {
  return Object.keys(fields).filter((key) => {
    if (!key.startsWith("СуммаНДС")) return false;
    const vat = minorUnits(fields[key]);
    return vat === undefined || vat < 0n || vat > paid || (countVat === false && vat !== 0n);
  });
}

function needsVat(before: Row, after: Row, explicit: Row, recalculate: boolean): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter(
    (key) =>
      key.startsWith("СуммаНДС") &&
      ((Object.hasOwn(after, key) && minorUnits(after[key]) === undefined) ||
        (recalculate &&
          minorUnits(before[key]) !== 0n &&
          Object.hasOwn(before, key) &&
          !Object.hasOwn(explicit, key))),
  );
}

function statutoryDateCopy(entitySet: string, source: Row, draft: Row, header: Row, row: Row) {
  const operation = String(source.ВидОперации ?? "");
  if (
    entitySet !== outgoingOrder ||
    (operation !== taxOperation && !fundTables.has(operation)) ||
    draft.ВидОперации !== operation ||
    !sameAmount(source[amount], draft[amount]) ||
    Object.keys(header).some((key) => !dateCopyHeaderFields.has(key)) ||
    !activeRef(source.Ref_Key) ||
    !activeRef(row[cashFlowArticle]) ||
    source.УчитыватьНДС === true ||
    (source[contract] != null && !isEmptyReferenceValue(source[contract])) ||
    Object.entries(source).some(
      ([key, value]) =>
        (key.startsWith("СуммаНДС") && minorUnits(value) !== 0n) ||
        (key.includes("nextLink") && Boolean(value)) ||
        (key !== section && Array.isArray(value) && value.length > 0 && key !== operation),
    )
  )
    return false;
  if (fundTables.has(operation)) {
    const fundRows = source[operation];
    if (
      !Array.isArray(fundRows) ||
      !fundRows.length ||
      draft[operation] !== fundRows ||
      fundRows.some((item) => !item || typeof item !== "object" || Array.isArray(item))
    )
      return false;
  }
  return zeroBreakdown(source, row, new Set([cashFlowArticle, settlementAccount]), true);
}

function checkTaxCopyAmount(source: Row, original: Row[], draft: Row, header: Row) {
  const payments = original.map((row) => minorUnits(row[payment]));
  const allocated = payments.reduce<bigint>((sum, paid) => sum + (paid ?? 0n), 0n);
  if (
    original.length > 0 &&
    payments.every((paid) => paid !== undefined && paid >= 0n) &&
    allocated === minorUnits(source[amount]) &&
    source.ВидОперации === draft.ВидОперации &&
    activeRef(header.ВидНалога_Key) &&
    /^\d{6}$/.test(String(header.КодБК ?? "")) &&
    /^\d{3}$/.test(String(header.КодНазначенияПлатежа ?? ""))
  )
    return;
  throw new ProblemError({
    code: "invalid_input",
    status: 422,
    what: "Нельзя сверить новую сумму и распределение налогового платежа по этому образцу. Проверьте вид налога, КБК, КНП и суммы строк.",
    param: "fields",
    suggestion: { kind: "payment_allocation", tax: true, lineFields: [payment, settlement] },
    hint:
      "Выберите образец с согласованной расшифровкой. Передайте в fields СуммаДокумента, ВидНалога_Key, " +
      "КодБК и КодНазначенияПлатежа. Для каждой изменяемой строки укажите lineNumber, СуммаПлатежа и " +
      "СуммаВзаиморасчетов через lines. Итог строк должен совпадать с суммой в шапке.",
  });
}

/** Валюта договора определяет сумму взаиморасчётов. Одинаковые суммы сами по себе валюту не доказывают. */
export async function bankCopyAmounts(
  conn: Connection,
  entitySet: string,
  source: Row,
  original: Row[],
  draft: Row,
  header: Row,
  lines: LineOverride[] = [],
) {
  const rows = readRows(draft[section]);
  const operation = String(draft.ВидОперации ?? "");
  const requiresSettlement = requiresBankSettlement(entitySet, operation);
  const headerChanged = !sameAmount(source[amount], draft[amount]);
  const headerContextChanged = changed(source, draft, contextField);
  const headerTaxChanged = changed(source, draft, taxField);
  const newAmount = minorUnits(draft[amount]);
  if (newAmount === undefined || newAmount < 0n)
    requestAmounts("Укажите корректную неотрицательную сумму банковского документа в fields.СуммаДокумента.");

  if (
    entitySet === outgoingOrder &&
    headerChanged &&
    (source.ВидОперации === taxOperation || operation === taxOperation)
  )
    checkTaxCopyAmount(source, original, draft, header);

  const row = rows[0];
  const previousRow = original[0];
  if (
    !lines.length &&
    rows.length === 1 &&
    original.length === 1 &&
    row &&
    previousRow &&
    Object.keys(row).length === Object.keys(previousRow).length &&
    Object.entries(previousRow).every(([key, value]) => Object.hasOwn(row, key) && row[key] === value) &&
    (hasTechnicalBankRow(entitySet, source, header, rows) ||
      statutoryDateCopy(entitySet, source, draft, header, row))
  )
    return [];

  if (!rows.length && requiresSettlement)
    requestAmounts(
      "У этой операции должна быть заполнена расшифровка платежа. Выберите корректный образец в 1С.",
    );
  if (
    (headerChanged || headerContextChanged) &&
    Object.entries(source).some(([key, value]) => key !== section && Array.isArray(value) && value.length > 0)
  )
    requestAmounts("Сумма документа связана с другой табличной частью. Выберите образец с нужными суммами.");

  const lineFields = new Map(lines.map(({ lineNumber, fields }) => [lineNumber, fields]));
  const paymentsChanged = rows.some((row, i) => !sameAmount(original[i]?.[payment], row[payment]));
  const recalculateHeader = headerChanged || paymentsChanged || headerContextChanged || headerTaxChanged;
  const headerVat = [
    ...new Set([
      ...needsVat(source, draft, header, recalculateHeader),
      ...invalidVat(draft, newAmount, draft.УчитыватьНДС),
    ]),
  ];
  if (headerVat.length)
    throw new ProblemError({
      code: "invalid_input",
      status: 422,
      param: "fields",
      what: "Укажите актуальную сумму НДС в шапке банковского документа.",
      hint: "Передайте в fields: " + headerVat.join(", ") + ".",
    });

  const notes: string[] = [];
  const ownCurrencyExchange = isOwnCurrencyExchange(operation);
  for (const [i, row] of rows.entries()) {
    const old = original[i]!;
    const number = lineNumber(row, i);
    const fields = lineFields.get(number) ?? {};
    const contextChanged = headerContextChanged || changed(old, row, contextField);
    const taxChanged = headerTaxChanged || changed(old, row, taxField);
    const paymentChanged = !sameAmount(old[payment], row[payment]);
    const recalculate =
      paymentChanged || contextChanged || taxChanged || (rows.length === 1 && headerChanged);
    const hasSettlement = Object.hasOwn(row, settlement) || requiresSettlement;
    const vat = needsVat(old, row, fields, recalculate);
    if (vat.length)
      requestAmounts(`Укажите актуальную сумму НДС в строке ${number}.`, [
        payment,
        ...(hasSettlement ? [settlement] : []),
        ...vat,
      ]);
    const mode = hasSettlement
      ? await settlementMode(conn, draft, row, isDirectBankPayment(operation))
      : "unknown";
    if (mode === "conflict")
      requestAmounts(`Валюта взаиморасчётов строки ${number} расходится с валютой договора.`);
    const fillTengeRate =
      isDirectBankPayment(operation) &&
      mode === "tenge" &&
      minorUnits(old[settlement]) === 0n &&
      minorUnits(row.КурсВзаиморасчетов) === 0n &&
      minorUnits(row.КратностьВзаиморасчетов) === 0n &&
      !Object.hasOwn(fields, "КурсВзаиморасчетов") &&
      !Object.hasOwn(fields, "КратностьВзаиморасчетов");
    const parity = [draft, row].every((r) =>
      Object.entries(r).every(
        ([key, value]) =>
          !rateField.test(key) ||
          (key === "КурсНаДатуПриобретенияРеализацииВалюты" && minorUnits(value) === 0n) ||
          minorUnits(value) === 100n ||
          (r === row && fillTengeRate && ["КурсВзаиморасчетов", "КратностьВзаиморасчетов"].includes(key)),
      ),
    );
    const supportedPeriod =
      fillTengeRate ||
      (minorUnits(row.КурсВзаиморасчетов) === 100n && minorUnits(row.КратностьВзаиморасчетов) === 100n);
    const equalCurrency =
      !ownCurrencyExchange && (mode === "same" || mode === "tenge" || mode === "equal_declared");
    const zeroTax = [draft, row].every((r) =>
      Object.entries(r).every(([key, value]) => !key.startsWith("СуммаНДС") || minorUnits(value) === 0n),
    );
    const sourceMirrorsHeader = minorUnits(old[payment]) === minorUnits(source[amount]);
    const oldSettlement = minorUnits(old[settlement]);
    const oldPayment = minorUnits(old[payment]);
    const repairStaleRow =
      !sourceMirrorsHeader &&
      Object.hasOwn(header, amount) &&
      headerChanged &&
      mode === "tenge" &&
      minorUnits(old.КурсВзаиморасчетов) === 100n &&
      minorUnits(old.КратностьВзаиморасчетов) === 100n &&
      oldSettlement === 0n &&
      oldPayment !== undefined &&
      oldPayment > 0n;
    // При оплате по договору той же валюты сумма взаиморасчётов = сумме платежа.
    // Ноль восстанавливаем только при доказанной валюте, курсе/кратности и операции.
    const oldMirrors =
      oldSettlement === minorUnits(old[payment]) ||
      ((requiresSettlement || isDirectBankPayment(operation)) && oldSettlement === 0n);
    const auto =
      original.length === 1 &&
      hasSettlement &&
      (requiresSettlement || isDirectBankPayment(operation)) &&
      (sourceMirrorsHeader || repairStaleRow) &&
      oldMirrors &&
      (mode === "same" || mode === "tenge") &&
      parity &&
      supportedPeriod &&
      zeroTax &&
      !contextChanged &&
      !taxChanged &&
      (!Object.hasOwn(fields, payment) || minorUnits(row[payment]) === newAmount) &&
      (!Object.hasOwn(fields, settlement) || minorUnits(row[settlement]) === newAmount);
    if (auto && (headerChanged || oldSettlement === 0n)) {
      if (repairStaleRow)
        notes.push(
          "В образце расшифровка расходилась с суммой документа. Суммы платежа и взаиморасчётов в единственной тенговой строке приведены к новой сумме.",
        );
      else if (!Object.hasOwn(fields, payment) || !Object.hasOwn(fields, settlement))
        notes.push("Единственная строка платежа пересчитана по сумме документа в той же валюте.");
      if (!Object.hasOwn(fields, payment)) row[payment] = draft[amount];
      if (!Object.hasOwn(fields, settlement)) row[settlement] = draft[amount];
      if (fillTengeRate) {
        row.КурсВзаиморасчетов = typeof old.КурсВзаиморасчетов === "string" ? "1" : 1;
        row.КратностьВзаиморасчетов = typeof old.КратностьВзаиморасчетов === "string" ? "1" : 1;
      }
    }
    if (
      contextChanged &&
      (!Object.hasOwn(fields, payment) || (hasSettlement && !Object.hasOwn(fields, settlement)))
    )
      requestAmounts(`Реквизиты расчётов изменились. Подтвердите обе суммы в строке ${number}.`);
    if (hasSettlement && recalculate && !auto && !Object.hasOwn(fields, settlement))
      requestAmounts(`Укажите сумму взаиморасчётов в строке ${number}.`);
    const paid = minorUnits(row[payment]);
    const settled = minorUnits(row[settlement]);
    if (paid === undefined || paid < 0n)
      requestAmounts(`Укажите корректную сумму платежа в строке ${number}.`, [payment]);
    if (
      hasSettlement &&
      (settled === undefined ||
        settled < 0n ||
        ((requiresSettlement || mode === "tenge" || (mode === "foreign" && !ownCurrencyExchange)) &&
          paid > 0n &&
          settled === 0n) ||
        (equalCurrency && settled !== paid))
    )
      requestAmounts(`Проверьте сумму взаиморасчётов в строке ${number}.`);
    const wrongVat = invalidVat(row, paid, row.УчитыватьНДС ?? draft.УчитыватьНДС);
    if (wrongVat.length)
      requestAmounts(`Сумма НДС противоречит сумме платежа или режиму НДС в строке ${number}.`, wrongVat);
    const rate = positiveDecimal(row[settlementRate]);
    const multiplier = positiveDecimal(row[settlementMultiplier]);
    if (
      hasSettlement &&
      !ownCurrencyExchange &&
      settled !== undefined &&
      settled > 0n &&
      (Object.hasOwn(row, settlementRate) || Object.hasOwn(row, settlementMultiplier)) &&
      (!rate || !multiplier)
    )
      requestAmounts(`Укажите действующий курс и кратность взаиморасчётов в строке ${number}.`, [
        payment,
        settlement,
        settlementRate,
        settlementMultiplier,
      ]);
    if (
      !ownCurrencyExchange &&
      mode === "foreign" &&
      rate &&
      multiplier &&
      (await isTenge(conn, draft[currency]))
    ) {
      const numerator = paid * multiplier.digits * rate.scale;
      const denominator = multiplier.scale * rate.digits;
      if ((numerator * 2n + denominator) / (2n * denominator) !== settled)
        requestAmounts(
          `Сумма взаиморасчётов в строке ${number} расходится с указанным курсом и кратностью.`,
          [payment, settlement, settlementRate, settlementMultiplier],
        );
    }
  }
  const allocated = rows.reduce((sum, row) => sum + minorUnits(row[payment])!, 0n);
  if (rows.length > 1 && allocated === 0n)
    requestAmounts("В образце несколько нулевых строк. Укажите действующее распределение платежа.");
  if (rows.length && allocated !== newAmount)
    requestAmounts("Сумма платежей по строкам расходится с суммой банковского документа.");
  return notes;
}
