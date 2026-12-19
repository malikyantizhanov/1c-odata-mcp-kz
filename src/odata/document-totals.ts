import type { ODataEntity as Row } from "../types/odata.js";
import { isEmptyReferenceValue, isGuid, sameRef } from "./guid.js";

// Расшифровка платежа не определяет сумму кассового или банковского документа.
const detailSections = ["Товары", "Услуги", "ОсновныеСредства", "НематериальныеАктивы"];
const materialSections = [...detailSections, "РасшифровкаПлатежа"];

// Суммы строк уже округлены. Складываем их в тиынах без потерь двоичной арифметики.
export function minorUnits(value: unknown): bigint | undefined {
  const m = /^([+-]?\d+)(?:\.(\d{1,2})0*)?$/.exec(String(value));
  return m ? BigInt(m[1]! + (m[2] ?? "").padEnd(2, "0")) : undefined;
}

// Варианты имени одного реквизита в шапке и строках. Счета авансов и НУ имеют отдельные роли.
const vatRateNames = ["СтавкаНДС", "СтавкаНалогаНДС"];
const vatRateKeys = vatRateNames.map((name) => name + "_Key");
const paymentReferenceAliases = [
  ["СчетУчетаРасчетов", "СчетУчетаРасчетовСКонтрагентом", "СчетУчетаРасчетовСКонтрагентомБУ"],
  ["СчетУчетаРасчетовПоАвансам", "СчетУчетаРасчетовПоАвансамБУ"],
  ["Договор", "ДоговорКонтрагента"],
  ["СтатьяДДС", "СтатьяДвиженияДенежныхСредств"],
  vatRateNames,
];

function mirrorsHeaderReference(command: Row, row: Row, name: string, value: unknown): boolean {
  if (isEmptyReferenceValue(value) || value === "StandardODATA.Undefined") return true;
  const base = name.replace(/_Key$/, "");
  const headerNames = (names: string[]) =>
    names.flatMap((n) => [n + "_Key", n]).filter((n) => Object.hasOwn(command, n));
  let candidates = headerNames([base]);
  if (!candidates.length)
    candidates = headerNames(paymentReferenceAliases.find((g) => g.includes(base)) ?? []);
  return (
    candidates.length > 0 &&
    candidates.every((n) => {
      const headerType = command[n.replace(/_Key$/, "") + "_Type"];
      const rowType = row[base + "_Type"];
      return sameRef(command[n], value) && (!headerType || !rowType || headerType === rowType);
    })
  );
}

function isAutomaticPaymentRow(command: Row, actual: Row, rows: unknown[]): boolean {
  const row = rows[0] as Row | null;
  if (
    rows.length !== 1 ||
    !row ||
    typeof row !== "object" ||
    (row.LineNumber !== 1 && row.LineNumber !== "1")
  )
    return false;
  // По неполной строке нельзя подтвердить, что суммы нулевые.
  if (!["СуммаПлатежа", "СуммаВзаиморасчетов", "СуммаНДС"].every((name) => Object.hasOwn(row, name)))
    return false;
  const sentVatFields = [...vatRateKeys, ...vatRateNames].filter((name) => Object.hasOwn(command, name));
  if (sentVatFields.length && ![...vatRateKeys, ...vatRateNames].some((name) => Object.hasOwn(row, name)))
    return false;
  return Object.entries(row).every(([name, value]) => {
    if (name === "Ref_Key") return isEmptyReferenceValue(value) || sameRef(actual.Ref_Key, value);
    if (name.startsWith("Сумма") || name.startsWith("Кратность")) {
      if (typeof value !== "number" && typeof value !== "string") return false;
      const units = minorUnits(value);
      return units === 0n || (name.startsWith("Кратность") && units === 100n);
    }
    // В строке с нулевым НДС 1С может сама выбрать ставку «Без НДС».
    if (vatRateKeys.includes(name) || (sentVatFields.length && vatRateNames.includes(name))) {
      const empty = (v: unknown) => isEmptyReferenceValue(v) || v === "StandardODATA.Undefined";
      if (!sentVatFields.length) return empty(value) || isGuid(value);
      return sentVatFields.every(
        (field) => sameRef(value, command[field]) || (empty(value) && empty(command[field])),
      );
    }
    if (name.endsWith("_Key") || Object.hasOwn(row, name + "_Type") || isGuid(value))
      return mirrorsHeaderReference(command, row, name, value);
    return true;
  });
}

/** Основание для расчёта всегда одно — строки и режим НДС согласованной команды.
 * На предпросмотре проверяем саму команду, после записи также проверяем вычисленные поля 1С.
 * Переданные реквизиты и состав переданных таблиц дополнительно сверяются целиком. */
export function documentAmounts(command: Row, actual: Row = command) {
  const differing = new Set<string>();
  for (const name of materialSections) {
    const rows = actual[name];
    if (Array.isArray(command[name]) || !Array.isArray(rows) || !rows.length) continue;
    if (name === "РасшифровкаПлатежа" && isAutomaticPaymentRow(command, actual, rows)) continue;
    differing.add(name);
  }
  let sum = 0n;
  let vat = 0n;
  const lines: { amount: bigint; tax: bigint; prefix: string; found: Row | undefined }[] = [];
  let complete = true;
  for (const name of detailSections) {
    const sent = command[name];
    if (!Array.isArray(sent) || !sent.length) continue;
    const rows = actual[name];
    const byNumber = new Map<string, Row>();
    if (Array.isArray(rows)) for (const row of rows) byNumber.set(String(row?.LineNumber), row);
    for (const [i, line] of sent.entries()) {
      const amount = minorUnits(line?.Сумма);
      const tax = minorUnits(line?.СуммаНДС ?? 0);
      if (amount === undefined || tax === undefined) {
        complete = false;
        continue;
      }
      sum += amount;
      vat += tax;
      const number = line.LineNumber ?? i + 1;
      const prefix = name + "[" + number + "].";
      const found =
        line.LineNumber == null ? (Array.isArray(rows) ? rows[i] : undefined) : byNumber.get(String(number));
      lines.push({ amount, tax, prefix, found });
    }
  }
  if (!complete || !lines.length) return { differing };
  // В ряде форм нет флага включения НДС. Если показанная шапка равна
  // сумме строк, налог уже в ней. Ответ 1С никогда не определяет режим.
  const included = command.СуммаВключаетНДС ?? minorUnits(command.СуммаДокумента) === sum;
  if (vat !== 0n && actual.СуммаВключаетНДС !== undefined && actual.СуммаВключаетНДС !== included)
    differing.add("СуммаВключаетНДС");
  for (const { amount, tax, prefix, found } of lines) {
    if (command.УчитыватьНДС === false && tax !== 0n) differing.add(prefix + "СуммаНДС");
    if (found?.СуммаНДС !== undefined && minorUnits(found.СуммаНДС) !== tax)
      differing.add(prefix + "СуммаНДС");
    if (found?.СуммаСНДС !== undefined && minorUnits(found.СуммаСНДС) !== amount + (included ? 0n : tax))
      differing.add(prefix + "СуммаСНДС");
  }
  const total = sum + (included ? 0n : vat);
  for (const [name, expected] of Object.entries({ СуммаДокумента: total, СуммаСНДС: total, СуммаНДС: vat })) {
    if (actual[name] !== undefined && minorUnits(actual[name]) !== expected) differing.add(name);
  }
  return {
    differing,
    totals: { sum: Number(sum) / 100, vat: Number(vat) / 100, total: Number(total) / 100 },
  };
}
