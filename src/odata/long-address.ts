import { ODataError } from "./errors.js";
import { addressLength, buildQuery, orTree } from "./query.js";
import type { ODataCollection, ODataEntity } from "../types/odata.js";

/**
 * Адрес чтения длиннее, чем принимает веб-сервер публикации. Предел у площадок разный (замер 24.12.2026): 1cfresh.kz
 * отвечает 414 примерно с 8 КБ, fresh.1c-rating.kz — 420 уже с 4 КБ. Широкая шапка документа в $select не читалась там
 * совсем. Такой запрос разбирается на короткие и собирается обратно: ответ тот же, что у длинного.
 */

/** Короче этого 420 — не про длину адреса. */
const SHORTEST_LIMIT = 3_000;

export const addressRejected = (error: unknown, path: string): boolean =>
  error instanceof ODataError &&
  (error.status === 414 || (error.status === 420 && addressLength(path) >= SHORTEST_LIMIT));

const REF_TERM = /Ref_Key eq guid'[0-9a-f-]{36}'/gi;

interface Parts {
  set: string;
  params: Array<[name: string, value: string]>;
}

function parse(path: string): Parts | undefined {
  const at = path.indexOf("?");
  if (at < 0) return undefined;
  try {
    return {
      set: path.slice(0, at),
      params: path
        .slice(at + 1)
        .split("&")
        .map((part) => {
          const eq = part.indexOf("=");
          return [part.slice(0, eq), decodeURIComponent(part.slice(eq + 1))];
        }),
    };
  } catch {
    return undefined;
  }
}

const build = ({ set, params }: Parts): string => {
  const own = new Map(params);
  const num = (name: string) => (own.has(name) ? Number(own.get(name)) : undefined);
  const list = (name: string) => own.get(name)?.split(",") ?? [];
  const [filter, orderby, top, skip] = [own.get("$filter"), own.get("$orderby"), num("$top"), num("$skip")];
  return (
    set +
    buildQuery({
      select: list("$select"),
      ...(filter ? { filter } : {}),
      ...(orderby ? { orderby } : {}),
      ...(top !== undefined ? { top } : {}),
      ...(skip !== undefined ? { skip } : {}),
      expand: list("$expand"),
      count: own.has("$inlinecount"),
    })
  );
};

/** Без $select: строки придут целиком, лишние реквизиты отбросит project. */
function withoutSelect(path: string): { path: string; select: string[] } | undefined {
  const parts = parse(path);
  const select = parts?.params.find(([name]) => name === "$select")?.[1].split(",");
  if (!parts || !select?.length || parts.params.some(([name]) => name === "$expand")) return undefined;
  return { path: build({ ...parts, params: parts.params.filter(([name]) => name !== "$select") }), select };
}

/**
 * Половины списка ссылок. Только «Ref_Key eq … or …», к которому остальные условия добавлены через and: строки половин
 * не пересекаются. Сортировка, продолжение и счётчик относятся ко всей выборке — такой запрос не делится.
 */
function halves(path: string): string[] | undefined {
  const parts = parse(path);
  const filter = parts?.params.find(([name]) => name === "$filter")?.[1];
  if (!parts || !filter) return undefined;
  if (
    parts.params.some(
      ([name, value]) =>
        name === "$orderby" || name === "$inlinecount" || (name === "$skip" && value !== "0"),
    )
  )
    return undefined;
  const terms = filter.match(REF_TERM) ?? [];
  const tree = orTree(terms);
  if (terms.length < 2 || !filter.includes(tree) || /\b(?:or|not)\b/i.test(filter.replace(tree, "")))
    return undefined;
  const middle = terms.length >> 1;
  return [terms.slice(0, middle), terms.slice(middle)].map((half) =>
    build({
      ...parts,
      params: parts.params.map(([name, value]) =>
        name === "$filter" ? [name, filter.replace(tree, orTree(half))] : [name, value],
      ),
    }),
  );
}

const project = (row: ODataEntity, select: readonly string[]): ODataEntity =>
  Object.fromEntries(select.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]));

/** Предел адреса подключения: что площадка уже отклонила, второй раз не отправляем. */
export interface AddressLimit {
  rejected: number;
}

async function attempt<R>(
  path: string,
  limit: AddressLimit,
  read: (path: string) => Promise<R>,
  shorter: () => Promise<R> | undefined,
): Promise<R> {
  const length = addressLength(path);
  if (length >= limit.rejected) {
    const parts = shorter();
    if (parts) return parts;
  }
  try {
    return await read(path);
  } catch (error) {
    if (!addressRejected(error, path)) throw error;
    limit.rejected = Math.min(limit.rejected, length);
    const parts = shorter();
    if (!parts) throw error;
    return parts;
  }
}

/** Одна карточка: без $select, реквизиты отбираются здесь. */
export const readEntityAt = <T extends ODataEntity>(
  path: string,
  limit: AddressLimit,
  read: (path: string) => Promise<T>,
): Promise<T> =>
  attempt(path, limit, read, () => {
    const whole = withoutSelect(path);
    return whole && read(whole.path).then((row) => project(row, whole.select) as T);
  });

/** Список: сначала делим ссылки, затем читаем строки целиком. */
export function readListAt<T extends ODataEntity>(
  path: string,
  limit: AddressLimit,
  read: (path: string) => Promise<ODataCollection<T>>,
): Promise<ODataCollection<T>> {
  return attempt(path, limit, read, () => {
    const parts = halves(path);
    if (parts)
      return Promise.all(parts.map((part) => readListAt(part, limit, read))).then(([first, second]) => ({
        ...first!,
        value: [...(first!.value ?? []), ...(second!.value ?? [])],
      }));
    const whole = withoutSelect(path);
    return (
      whole &&
      readListAt(whole.path, limit, read).then((page) => ({
        ...page,
        ...(page.value ? { value: page.value.map((row) => project(row, whole.select) as T) } : {}),
      }))
    );
  });
}
