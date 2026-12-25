/**
 * Наборы документов, в которых у этой базы нет ни одной записи. У типовой базы из 79 видов документов пусты 41
 * (48 баз, 25.12.2026): поиск по всем видам каждый раз читал их заново. Знание живёт недолго — первый документ вида
 * бухгалтер может завести в самой 1С — и сразу забывается, когда в набор пишем мы.
 */
const EMPTY_MS = 10 * 60_000;

interface Known {
  /** Набор → до какого времени верим, что он пуст. */
  empty: Map<string, number>;
  /** Набор → до какого времени помним, что поиск в нём ничего не нашёл: такой стоит проверить на пустоту. */
  missed: Map<string, number>;
  /** Наборы, где документы есть: сами собой они не исчезают. */
  used: Set<string>;
}

const known = new WeakMap<object, Known>();

const of = (client: object): Known => {
  let k = known.get(client);
  if (!k) known.set(client, (k = { empty: new Map(), missed: new Map(), used: new Set() }));
  return k;
};
const fresh = (map: Map<string, number>, set: string): boolean => (map.get(set) ?? 0) > Date.now();

/**
 * Пуст ли набор. Лишний запрос стоит столько же, сколько сам поиск, поэтому проверяем (probe) только наборы, которые
 * недавно уже ничего не дали: одиночный поиск не дорожает, а повторные обходят только наборы с документами.
 */
export async function isEmptySet(
  client: object,
  set: string,
  probe: () => Promise<boolean>,
): Promise<boolean> {
  const k = of(client);
  if (k.used.has(set)) return false;
  if (fresh(k.empty, set)) return true;
  if (!fresh(k.missed, set)) return false;
  const empty = await probe();
  if (empty) k.empty.set(set, Date.now() + EMPTY_MS);
  else k.used.add(set);
  return empty;
}

export function noteFound(client: object, set: string, found: boolean): void {
  const k = of(client);
  if (found) k.used.add(set);
  else if (!k.used.has(set)) k.missed.set(set, Date.now() + EMPTY_MS);
}

/** Запись в набор (в том числе с потерянным ответом): он больше не пуст. */
export function forgetEmpty(client: object, path: string): void {
  known.get(client)?.empty.delete(/^[^(/?]+/.exec(path)?.[0] ?? "");
}
