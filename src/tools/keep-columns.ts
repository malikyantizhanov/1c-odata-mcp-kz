import { InputError } from "../errors.js";
import { sameReferenceValue } from "../odata/guid.js";
import type { ODataEntity } from "../types/odata.js";
import { changedSlotAccount, retainEmptyTypes } from "./subconto.js";
import { taxSource } from "./tax-source.js";

export type Row = Record<string, unknown>;

const ROW_TOTALS = new Set(["Сумма", "СуммаНДС", "СуммаСНДС"]);
/** О ком или о чём строка. Сменили — прежние колонки относятся к другому и не переносятся. */
const ROW_SUBJECT = [
  "Номенклатура_Key",
  "Сотрудник_Key",
  "Физлицо_Key",
  "ФизЛицо_Key",
  "ОсновноеСредство_Key",
];
const EMPTY_REF = "00000000-0000-0000-0000-000000000000";
const emptyValue = (v: unknown): boolean =>
  v === null ||
  v === undefined ||
  v === "" ||
  v === false ||
  v === 0 ||
  v === EMPTY_REF ||
  /Undefined$/.test(String(v));

/**
 * 1С заменяет присланную табличную часть целиком: колонка, которой в строке нет, стирается. Поэтому недостающие
 * колонки переносим из прежней строки с тем же LineNumber (не указан — по порядку). Явные null и пустая строка
 * очищают значение. Суммы изменённой строки, аналитика сменённого счёта и налоговый учёт от прежнего счёта БУ не
 * переносятся. Строки меняются на месте; возвращаются пояснения для карточки.
 *
 * 25.12.2026: правка счёта через REST стёрла в строке платежа статью движения денежных средств.
 */
export function keepRowColumns(
  tables: Record<string, Row[]>,
  current: ODataEntity,
  numberOf?: (table: string, index: number) => unknown,
): string[] {
  const kept: string[] = [];
  for (const [t, rows] of Object.entries(tables)) {
    const old = (Array.isArray(current[t]) ? current[t] : []) as ODataEntity[];
    if (!old.length) continue;
    const byNumber = new Map(old.map((r, i) => [Number(r.LineNumber ?? i + 1), r]));
    if (byNumber.size !== old.length || [...byNumber.keys()].some((n) => !Number.isSafeInteger(n) || n < 1))
      throw new InputError(t + ": невозможно однозначно сопоставить прежние строки по LineNumber.");
    const used = new Set<number>();
    rows.forEach((row, i) => {
      const number = Number(numberOf?.(t, i) ?? row.LineNumber ?? i + 1);
      // В REST строку можно разделить: две новые с номером одной прежней берут колонки из неё.
      if (!Number.isSafeInteger(number) || number < 1 || (numberOf && used.has(number)))
        throw new InputError(t + ": неверный или повторяющийся LineNumber.");
      used.add(number);
      const prev = byNumber.get(number);
      if (!prev) return;
      if (
        ROW_SUBJECT.some(
          (k) => row[k] !== undefined && prev[k] !== undefined && !sameReferenceValue(row[k], prev[k]),
        )
      )
        return;
      const recalculate = Object.keys(row).some(
        (k) =>
          /Цена|Количество|СтавкаНДС|Скидк|Наценк|Коэффициент|^Сумма/.test(k) &&
          String(row[k]) !== String(prev[k]),
      );
      const names: string[] = [];
      // Значение и его тип переносим вместе, независимо от порядка ключей в ответе 1С.
      retainEmptyTypes(prev, row as ODataEntity);
      const given = { ...row };
      for (const k of Object.keys(prev)) {
        const field = k.replace(/_Type$/, "");
        if (
          k === "LineNumber" ||
          k === "Ref_Key" ||
          k.includes("@") ||
          (recalculate && ROW_TOTALS.has(k)) ||
          Object.hasOwn(given, k) ||
          (field !== k && Object.hasOwn(given, field)) ||
          changedSlotAccount(k, prev, given as ODataEntity)
        )
          continue;
        const source = taxSource(prev as Row, given, field);
        if (!source) continue;
        row[k] = source[k];
        if (field === k && !emptyValue(source[k])) names.push(k);
      }
      if (names.length) kept.push(`${t}, строка ${i + 1}: ${names.join(", ")}`);
    });
  }
  return kept.length ? [`Из прежних строк сохранено (в правке их не было): ${kept.join("; ")}.`] : [];
}
