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
