import { isEmptyReferenceValue, sameRef } from "../odata/guid.js";

type Row = Record<string, unknown>;

const TAX = /^(?:Счет(.+)НУ_Key|Субконто(.+)НУ\d)$/;
const empty = (v: unknown): boolean => v === undefined || isEmptyReferenceValue(v);

/** Участок учёта налогового реквизита: СчетЗатратНУ_Key и СубконтоЗатратНУ2 → «Затрат». */
const taxSide = (column: string): string | undefined => {
  const m = TAX.exec(column);
  return m?.[1] ?? m?.[2];
};

/**
 * Образец, из которого берётся реквизит строки, если часть её учёта уже названа; undefined — брать нельзя.
 * Назван другой счёт БУ — весь налоговый учёт образца от чужого счёта. Названа другая статья — она же и в НУ.
 * Для реквизитов не налогового учёта — сам образец.
 */
export function taxSource<T extends Row>(sample: T, row: Row, column: string): T | undefined {
  const side = taxSide(column);
  if (!side) return sample;
  const account = `Счет${side}БУ_Key`;
  if (!empty(row[account]) && !sameRef(row[account], sample[account])) return undefined;
  if (!column.startsWith("Субконто") || empty(sample[column])) return sample;
  for (const n of [1, 2, 3]) {
    const slot = `Субконто${side}БУ${n}`;
    if (empty(row[slot]) || sameRef(row[slot], sample[slot]) || !sameRef(sample[slot], sample[column]))
      continue;
    const type = row[`${slot}_Type`] || sample[`${slot}_Type`];
    return { ...sample, [column]: row[slot], [`${column}_Type`]: type };
  }
  return sample;
}

const numbered = (rows: readonly Row[], row: Row): Row | undefined =>
  row.LineNumber === undefined
    ? undefined
    : rows.find((r) => String(r.LineNumber) === String(row.LineNumber));

/** Строки до правки, с которыми сравнивается строка index: та же по номеру, иначе по месту, иначе любая. */
export function rowsBefore(rows: readonly Row[], row: Row, index: number, count: number): readonly Row[] {
  const same = numbered(rows, row) ?? (rows.length === count ? rows[index] : undefined);
  return same ? [same] : rows;
}

/**
 * Правка меняет только названное. Налоговый реквизит, пустой и до неё или очищенный ею, остаётся пустым, пока учёт
 * этого участка прежний: счета, аналитика БУ и номенклатура. Иначе к правке статьи ДДС добавляется счёт НУ, о котором
 * не просили, и согласованная команда расходится с отправляемой (25.12.2026: 19 платежей из 36 не записались).
 */
export function askedTax(added: Row, row: Row, before: readonly Row[]): Row {
  const untouched = (column: string): boolean => {
    const side = taxSide(column);
    if (!side) return false;
    const columns = [
      `Счет${side}БУ_Key`,
      `Счет${side}НУ_Key`,
      ...[1, 2, 3].map((n) => `Субконто${side}БУ${n}`),
      "Номенклатура_Key",
    ].filter((c) => c !== column);
    return before.some(
      (old) =>
        (empty(old[column]) || Object.hasOwn(row, column)) &&
        columns.every(
          (c) =>
            !Object.hasOwn(row, c) ||
            (empty(row[c]) ? empty(old[c]) : !empty(old[c]) && sameRef(row[c], old[c])),
        ),
    );
  };
  return Object.fromEntries(Object.entries(added).filter(([k]) => !untouched(k.replace(/_Type$/, ""))));
}
