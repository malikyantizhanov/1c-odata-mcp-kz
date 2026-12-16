import { ProblemError } from "../errors.js";
import { firstPresent } from "./query.js";
import type { ResourceDef } from "./registry/types.js";

/**
 * Правила предметной области записи второй волны (PLAN2 PR 7, DECISIONS2 #7, #8а): коннектор ничего не считает и не
 * распределяет, а только проверяет, что числа клиента сходятся между собой.
 */

type Row = Record<string, unknown>;

const ADDITIONAL_COSTS = "additional-costs";
/** Сумма и НДС доп. расходов в шапке (KZ_FLOW: «Сумма/СуммаНДС шапки»). */
const HEADER_AMOUNT = ["Сумма", "СуммаДокумента"];
const HEADER_VAT = ["СуммаНДС", "СуммаНДСДокумента"];
/** Распределение по строкам «Товары» — его делает кнопка «Распределить» формы 1С, через OData — никто. */
const SPREAD = "СуммаРаспределения";
const SPREAD_VAT = "СуммаРаспределенияНДС";
const GOODS = "Товары";

const money = (n: number) => Math.round(n * 100) / 100;
const filled = (v: unknown) => v !== undefined && v !== null && v !== "";
const num = (v: unknown) => (filled(v) ? Number(v) : 0);

/**
 * Итог документа складывается из сумм строк (построчная правка, PLAN2 PR 2) — не у доп. расходов: там Сумма строки —
 * база распределения (стоимость товара), а сумма расхода — в шапке от клиента.
 */
export const rowsMakeTotal = (r: ResourceDef): boolean => r.name !== ADDITIONAL_COSTS;

/** Колонки, которые проверяет правило: запись касается их — нужна проверка (у правки — с текущим документом). */
export function additionalCostsTouched(r: ResourceDef, given: Row): boolean {
  return (
    r.name === ADDITIONAL_COSTS &&
    [...HEADER_AMOUNT, ...HEADER_VAT, GOODS].some((k) => Object.hasOwn(given, k))
  );
}

/**
 * Поступление доп. расходов (DECISIONS2 #8а): сумму доп. расходов задаёт клиент (создание без неё — 422
 * missing_fields); распределение по товарам коннектор не выполняет. Строки без СуммаРаспределения — документ без
 * распределения (заметка: распределить в 1С до проведения); с ней — сумма распределения должна совпасть с суммой шапки
 * (и НДС — с НДС шапки), иначе 422 invalid_value. Ответ — заметки для карточки.
 *
 * `header` — шапка после записи (текущая + изменения), `rows` — строки «Товары» после записи (нет — не известны).
 */
export function additionalCostsRule(input: {
  r: ResourceDef;
  props: ReadonlySet<string>;
  create: boolean;
  header: Row;
  rows: Row[] | undefined;
}): string[] {
  const { r, props, header } = input;
  if (r.name !== ADDITIONAL_COSTS) return [];
  const amountField =
    firstPresent(HEADER_AMOUNT, props) ?? HEADER_AMOUNT.find((f) => Object.hasOwn(header, f)) ?? "Сумма";
  const vatField = props.size
    ? HEADER_VAT.find((f) => props.has(f))
    : HEADER_VAT.find((f) => Object.hasOwn(header, f));
  const amount = header[amountField];
  if (input.create && !filled(amount))
    throw new ProblemError({
      code: "missing_fields",
      what: `Поступление доп. расходов: нет суммы доп. расходов (${amountField}). Её задаёт клиент — коннектор её не считает и из строк не собирает.`,
      hint: `Передайте ${amountField} (и ${vatField ?? "СуммаНДС"}, если есть НДС) из документа поставщика.`,
      param: amountField,
      allowedValues: [amountField],
      details: { missing: [amountField] },
      status: 422,
    });
  if (filled(amount) && !(Number(amount) > 0))
    throw new ProblemError({
      code: "invalid_value",
      what: `${amountField} доп. расходов — положительное число, а не «${String(amount)}».`,
      param: amountField,
      status: 422,
    });
  const rows = input.rows;
  if (!rows) return [];
  const spread = rows.filter((row) => num(row[SPREAD]) !== 0 || num(row[SPREAD_VAT]) !== 0);
  if (!spread.length)
    return [
      rows.length
        ? "Без распределения (DECISIONS2 #8а): коннектор доп. расходы по товарам не распределяет. До проведения распределите их в 1С (кнопка «Распределить» в форме документа) или передайте СуммаРаспределения / СуммаРаспределенияНДС строк — их сумма должна совпасть с суммой и НДС шапки."
        : "Строк «Товары» нет: доп. расходы не отнесены ни на один товар. Добавьте строки (документы партии) и распределите в 1С до проведения.",
    ];
  const total = (column: string) => money(rows.reduce((n, row) => n + num(row[column]), 0));
  const given = { amount: total(SPREAD), vat: total(SPREAD_VAT) };
  const expected = { amount: money(num(amount)), vat: money(vatField ? num(header[vatField]) : 0) };
  const off = [
    ...(given.amount !== expected.amount
      ? [`${SPREAD}: ${given.amount} ≠ ${amountField} ${expected.amount}`]
      : []),
    ...(given.vat !== expected.vat
      ? [`${SPREAD_VAT}: ${given.vat} ≠ ${vatField ?? "СуммаНДС"} ${expected.vat}`]
      : []),
  ];
  if (off.length)
    throw new ProblemError({
      code: "invalid_value",
      what: `Распределение доп. расходов по строкам «${GOODS}» не сходится с шапкой: ${off.join("; ")}. Коннектор распределение не пересчитывает.`,
      hint: "Исправьте суммы строк или шапки либо передайте строки без СуммаРаспределения и распределите в 1С («Распределить»).",
      param: `tables.${GOODS}`,
      details: { header: expected, distributed: given },
      status: 422,
    });
  return [
    "Распределение по товарам задано клиентом: сумма строк совпадает с шапкой; коннектор его не пересчитывает.",
  ];
}
