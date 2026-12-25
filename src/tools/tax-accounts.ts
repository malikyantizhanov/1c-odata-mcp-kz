import type { Connection } from "../context.js";
import { guidValue, isEmptyReferenceValue, sameRef } from "../odata/guid.js";
import { loadChart } from "../odata/chart-snapshot.js";
import { fetchAll } from "../odata/pagination.js";
import type { EntityMeta } from "../types/odata.js";
import { accountLayout, chartOf, type AccountLayout, type Stage } from "./subconto.js";
import { askedTax, rowsBefore } from "./tax-source.js";

/**
 * Налоговый учёт строки: Счет…НУ_Key и Субконто…НУ1..3 по бухгалтерским. Форма 1С ставит их сама, как только выбран
 * счёт БУ; запись через OData формы не проходит, и налоговый счёт оставался пустым либо от прошлого счёта БУ.
 *
 * Правило проверено 25.12.2026 на 55 базах (28 тыс. строк проведённых документов):
 *  - счёт НУ заполнен везде, кроме трёх строк, и совпадает с регистром «Соответствие счетов БУ и НУ»; счёта в регистре
 *    нет (7211, 7230) — берётся счёт старшего (7200). Иначе ведёт одна база, и это видно по её же документам;
 *  - аналитика НУ — значение БУ того же вида, а вид «Номенклатура» — номенклатура самой строки (4 406 из 4 406).
 */

type Row = Record<string, unknown>;

const REGISTER = "InformationRegister_СоответствиеСчетовБУиНУ";
const PAIR = /^Счет(.+)БУ_Key$/;
const SLOTS = [1, 2, 3] as const;
const ITEM = "Номенклатура_Key";
const ITEM_KIND = "номенклатура";
const REGISTER_TTL_MS = 60_000;
/** Старших счетов над субсчётом больше не бывает: код из четырёх знаков и точек. */
const MAX_PARENTS = 5;

const empty = (v: unknown): boolean => v === undefined || isEmptyReferenceValue(v);
const refOf = (v: unknown): string | undefined => (empty(v) ? undefined : guidValue(v));
const rowsOf = (v: unknown): Row[] =>
  Array.isArray(v) ? v.filter((r): r is Row => !!r && typeof r === "object") : [];

const registers = new WeakMap<object, { until: number; read: Promise<ReadonlyMap<string, string>> }>();

/** Регистр «Соответствие счетов БУ и НУ»: счёт БУ → счёт НУ на последнюю дату. Два счёта на одну дату — не ответ. */
function register(conn: Connection): Promise<ReadonlyMap<string, string>> {
  const cached = registers.get(conn);
  if (cached && Date.now() < cached.until) return cached.read;
  const read = (async () => {
    if (!(await conn.available()).has(REGISTER)) return new Map<string, string>();
    const { rows } = await fetchAll(conn.client, REGISTER, {}, 100, 1_000);
    const latest = new Map<string, { period: string; tax: Set<string> }>();
    for (const r of rows.flatMap((x) => (Array.isArray(x.RecordSet) ? rowsOf(x.RecordSet) : [x as Row]))) {
      const [book, tax] = [refOf(r.СчетБУ_Key), refOf(r.СчетНУ_Key)];
      if (!book || !tax || r.Active === false || !empty(r.СчетКоррБУ_Key)) continue;
      const period = String(r.Period ?? "");
      const known = latest.get(book);
      if (!known || known.period < period) latest.set(book, { period, tax: new Set([tax]) });
      else if (known.period === period) known.tax.add(tax);
    }
    return new Map([...latest].flatMap(([book, { tax }]) => (tax.size === 1 ? [[book, [...tax][0]!]] : [])));
  })();
  registers.set(conn, { until: Date.now() + REGISTER_TTL_MS, read });
  read.catch(() => registers.delete(conn));
  return read;
}

/** Счета НУ, которые эти документы ставили к каждому счёту БУ. */
function practiceOf(docs: readonly Row[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const doc of docs)
    for (const row of [doc, ...Object.values(doc).flatMap(rowsOf)])
      for (const column of Object.keys(row)) {
        const side = PAIR.exec(column)?.[1];
        const [book, tax] = side ? [refOf(row[column]), refOf(row[`Счет${side}НУ_Key`])] : [];
        if (book && tax) out.set(book, (out.get(book) ?? new Set()).add(tax));
      }
  return out;
}

export interface TaxAccounting {
  /**
   * Счета НУ к названным счетам БУ, где счёт НУ пуст. fields — только добавленное, notes — что стоит увидеть до
   * записи: счёт взят у старшего или не найден.
   */
  accounts(row: Row, columns: ReadonlySet<string>): Promise<{ fields: Row; notes: string[] }>;
  /** Аналитика НУ к заполненным счетам НУ, где место пусто. Возвращает только добавленное. */
  analytics(row: Row, meta: EntityMeta | undefined): Promise<Row>;
}

/** docs — прочитанные проведённые документы этой организации: их учётная политика важнее регистра. */
export function taxAccounting(conn: Connection, docs: readonly Row[] = []): TaxAccounting {
  const practice = practiceOf(docs);
  const found = new Map<string, Promise<{ tax?: string; note?: string }>>();
  const layouts = new Map<string, Promise<AccountLayout | undefined>>();

  const find = async (book: string): Promise<{ tax?: string; note?: string }> => {
    const own = practice.get(book);
    if (own?.size === 1) return { tax: [...own][0]! };
    const map = await register(conn);
    const direct = map.get(book);
    if (direct) return { tax: direct };
    if (!map.size) return {};
    const { rows } = await loadChart(conn);
    const chart = new Map(rows.map((r) => [refOf(r.Ref_Key), r]));
    const code = String(chart.get(book)?.Code ?? "");
    let up = refOf(chart.get(book)?.Parent_Key);
    for (let hop = 0; up && hop < MAX_PARENTS; hop++) {
      const tax = map.get(up);
      if (tax)
        return {
          tax,
          note: `для счёта ${code} соответствия в 1С нет, счёт НУ взят как у старшего ${String(chart.get(up)?.Code ?? "")}`,
        };
      up = refOf(chart.get(up)?.Parent_Key);
    }
    return { note: `для счёта ${code} соответствия в 1С нет, счёт НУ не заполнен` };
  };
  const layoutOf = (stage: Stage, side: string, account: string, meta: EntityMeta | undefined) => {
    const chart = chartOf(meta, `Счет${side}${stage}`, stage);
    const key = `${chart}|${account}`;
    if (!layouts.has(key)) layouts.set(key, accountLayout(conn, chart, account));
    return layouts.get(key)!;
  };

  return {
    async accounts(row, columns) {
      const fields: Row = {};
      const notes = new Set<string>();
      for (const column of columns) {
        const side = PAIR.exec(column)?.[1];
        const target = `Счет${side}НУ_Key`;
        const book = side && columns.has(target) && empty(row[target]) ? refOf(row[column]) : undefined;
        if (!book) continue;
        // Не прочитано — документ пойдёт без счёта НУ, как и раньше: это видно в предпросмотре.
        if (!found.has(book))
          found.set(
            book,
            find(book).catch(() => ({
              note: "счёт НУ не заполнен: соответствие счетов прочитать не удалось",
            })),
          );
        const { tax, note } = await found.get(book)!;
        if (tax) fields[target] = tax;
        if (note) notes.add(note);
      }
      return { fields, notes: [...notes] };
    },
    async analytics(row, meta) {
      const out: Row = {};
      const columns = new Set(meta?.properties.map((p) => p.name));
      for (const column of columns) {
        const side = PAIR.exec(column)?.[1];
        const [book, tax] = side ? [refOf(row[column]), refOf(row[`Счет${side}НУ_Key`])] : [];
        if (!side || !book || !tax || !columns.has(`Субконто${side}НУ1`)) continue;
        const slot = (stage: Stage, n: number) => `Субконто${side}${stage}${n}`;
        const values = SLOTS.map((n) => row[slot("БУ", n)]).filter((v) => !empty(v));
        const placed = SLOTS.map((n) => row[slot("НУ", n)]).filter((v) => !empty(v));
        const lacking = values.some((v) => !placed.some((p) => sameRef(p, v)));
        const item = empty(row[ITEM]) || placed.some((p) => sameRef(p, row[ITEM])) ? undefined : row[ITEM];
        if (!lacking && !item) continue;
        const [books, taxes] = await Promise.all([
          layoutOf("БУ", side, book, meta),
          layoutOf("НУ", side, tax, meta),
        ]);
        const kindOf = (kind: string | undefined) => (kind ?? "").trim().toLowerCase();
        for (const { index, kind, entity } of taxes?.slots ?? []) {
          const target = slot("НУ", index);
          if (!kindOf(kind) || !columns.has(target) || !empty(row[target])) continue;
          const twin = books?.slots.find((s) => kindOf(s.kind) === kindOf(kind));
          const from = twin && slot("БУ", twin.index);
          const value = from && !empty(row[from]) ? row[from] : kindOf(kind) === ITEM_KIND ? item : undefined;
          if (value === undefined) continue;
          out[target] = value;
          const type =
            (from && value === row[from] && row[`${from}_Type`]) || (entity && `StandardODATA.${entity}`);
          if (type) out[`${target}_Type`] = type;
        }
      }
      return out;
    },
  };
}

/**
 * Налоговый учёт шапки и строк документа — по его же бухгалтерскому. Заполненное не меняется. before — документ до
 * правки: в строках, где бухгалтерский учёт прежний, пустое остаётся пустым. Читается, только если есть что добавить.
 */
export async function fillTaxAccounting(
  conn: Connection,
  em: EntityMeta,
  payload: Row,
  docs: readonly Row[] = [],
  before?: () => Promise<Row>,
): Promise<{ payload: Row; notes: string[] }> {
  const { entities } = await conn.getMetadata();
  const tax = taxAccounting(conn, docs);
  const notes: string[] = [];
  type Before = (doc: Row) => readonly Row[];
  const fill = async (row: Row, meta: EntityMeta | undefined, where: string, old: Before): Promise<Row> => {
    const asked = async (added: Row): Promise<Row> =>
      before && Object.keys(added).length ? askedTax(added, row, old(await before())) : added;
    const accounts = await tax.accounts(row, new Set(meta?.properties.map((p) => p.name)));
    const fields = await asked(accounts.fields);
    if (before && Object.keys(fields).length)
      notes.push(`${where}: счёт НУ поставлен по счёту БУ, заданному в этой правке.`);
    if (Object.keys(fields).length === Object.keys(accounts.fields).length)
      notes.push(...accounts.notes.map((n) => `${where}: ${n}.`));
    const next = { ...row, ...fields };
    return { ...next, ...(await asked(await tax.analytics(next, meta))) };
  };
  const out = await fill(payload, em, "Шапка", (doc) => [doc]);
  for (const part of em.properties) {
    const set = /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(part.type)?.[1];
    if (!set || !Array.isArray(out[part.name])) continue;
    const rows: Row[] = [];
    const given = out[part.name] as Row[];
    for (const [i, row] of given.entries())
      rows.push(
        await fill(row, entities.get(set), `${part.name}, строка ${i + 1}`, (doc) =>
          rowsBefore(rowsOf(doc[part.name]), row, i, given.length),
        ),
      );
    out[part.name] = rows;
  }
  return { payload: out, notes };
}
