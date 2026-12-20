import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import type { ODataEntity } from "../types/odata.js";
import { guidOf, sameRef } from "./guid.js";
import {
  fetchCatalogMatches,
  fetchDuplicateCandidates,
  IncompleteDuplicateCheck,
  requireComparisonFields,
} from "./pagination.js";
import { and, contains, exactNameTerms, or, withTextFilter } from "./query.js";

const NAME_CHECK_LIMIT = 20_000;

export const normName = (s: string): string =>
  s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»“”„"']/g, '"')
    .replace(/\s+/g, " ")
    .trim();

/** Кавычки вокруг слова или фразы могут отсутствовать в карточке.
 * Одиночная кавычка, например знак дюйма в артикуле, остаётся частью названия. */
export function catalogNameKey(value: string) {
  return normName(value)
    .replace(/(^|\s)"([^"]+)"(?=\s|$)/gu, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** Каждый фрагмент сохраняется при нормализации пробелов и кавычек. В нём
 * не больше одной «е», поэтому обе формы проверяем в одном запросе. */
function candidateFilter(field: string, name: string): string {
  const parts = [...new Set(name.match(/[^"\sе]*е[^"\sе]*|[^"\sе]+/gu) ?? [])]
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);
  if (!parts.length) return or(...[..."«»“”„\"'"].map((quote) => contains(field, quote)));
  return and(
    ...parts.map((part) => {
      const piece = [...part].slice(0, 32).join("");
      return or(
        contains(field, piece),
        piece.includes("е") ? contains(field, piece.replace("е", "ё")) : undefined,
      );
    }),
  );
}

interface CatalogNameOptions {
  fullName: boolean;
  code?: string | undefined;
  filter?: string;
  article?: string;
  select?: string[] | "*";
  accept?: (row: ODataEntity) => boolean;
  /**
   * Явный opt-in для поисков, где папки заведомо не дубли: подтверждённая папка
   * (IsFolder === true с валидным Ref_Key), которую accept явно исключил,
   * сверяется с первой выборкой и пропускается ДО проверки полей, не применимых
   * к папкам (НаименованиеПолное, Услуга). Без opt-in поведение строгое, как раньше.
   */
  ignoreFolders?: boolean;
}

/** После всех частей быстрого запроса проверяем оба названия
 * в едином постраничном проходе. Подстрока сама по себе не доказывает совпадения. */
export async function checkCatalogNames(
  conn: Connection,
  set: string,
  names: string[],
  opts: CatalogNameOptions,
) {
  return withTextFilter((term) => scanCatalogNames(conn, set, names, opts, term));
}

async function scanCatalogNames(
  conn: Connection,
  set: string,
  names: string[],
  opts: CatalogNameOptions,
  term: typeof contains,
) {
  const normalized = new Set(names.map(normName).filter(Boolean));
  const keys = [...normalized];
  const comparable = keys.map(catalogNameKey);
  if (!normalized.size) throw new InputError("Укажите непустое наименование.");
  const fields = opts.fullName ? ["Description", "НаименованиеПолное"] : ["Description"];
  const code = opts.code ? term("Code", opts.code) : undefined;
  const terms = fields.flatMap((field) => [
    ...new Set([...names, ...keys].flatMap((s) => exactNameTerms(field, s, term))),
  ]);
  const article = opts.article ? contains("Артикул", opts.article) : undefined;
  if (code) terms.push(code);
  if (article) terms.push(article);
  const page = conn.behavior.pageSize ?? 100;
  const overflow = (error: unknown): never => {
    if (error instanceof IncompleteDuplicateCheck && error.overLimit)
      throw new InputError(
        "Проверка дублей неполная. В «" +
          set +
          "» больше " +
          NAME_CHECK_LIMIT +
          " кандидатов. Уточните наименование или укажите ссылку.",
      );
    throw error;
  };
  const first = await fetchCatalogMatches(
    conn.client,
    set,
    {
      terms,
      maxRows: NAME_CHECK_LIMIT,
      select: ["Ref_Key"],
      ...(opts.filter ? { filter: opts.filter } : {}),
    },
    page,
  ).catch(overflow);
  const pending = new Set(first.map((r) => guidOf(String(r.Ref_Key))));
  const candidates = or(
    ...fields.flatMap((field) => keys.map((n) => candidateFilter(field, n))),
    code,
    article,
  );
  const select =
    opts.select === "*"
      ? undefined
      : [
          ...new Set([
            "Ref_Key",
            ...fields,
            ...(opts.select ?? []),
            ...(code ? ["Code"] : []),
            ...(article ? ["Артикул"] : []),
          ]),
        ];
  const { rows } = await fetchDuplicateCandidates(
    conn.client,
    set,
    {
      filter: and(opts.filter, candidates),
      ...(select ? { select } : {}),
      orderby: "Ref_Key",
    },
    page,
    NAME_CHECK_LIMIT,
  ).catch(overflow);
  const required = [
    "Ref_Key",
    ...fields,
    ...(code ? ["Code"] : []),
    ...(article ? ["Артикул"] : []),
    ...(opts.select !== "*" && opts.select?.includes("Услуга") ? ["Услуга"] : []),
  ];
  const matches: ODataEntity[] = [];
  const similar: ODataEntity[] = [];
  for (const row of rows) {
    // Подтверждённая папка, которую вызывающий явно исключил: ID проверяем строго
    // и сверяем с первой выборкой, а поля, не применимые к папкам, не требуем.
    // Обычные строки и папки без opt-in идут строгим путём ниже.
    if (opts.ignoreFolders === true && row?.IsFolder === true) {
      if (!Object.hasOwn(row, "Ref_Key") || row.Ref_Key == null || !String(row.Ref_Key))
        throw new IncompleteDuplicateCheck(set);
      pending.delete(guidOf(String(row.Ref_Key)));
      if (opts.accept && !opts.accept(row)) continue;
    }
    requireComparisonFields(set, row, required);
    pending.delete(guidOf(String(row.Ref_Key)));
    if (opts.accept && !opts.accept(row)) continue;
    const values = fields.map((f) => catalogNameKey(String(row[f] ?? "")));
    if (
      values.some((v) => comparable.includes(v)) ||
      (opts.code && String(row.Code ?? "").trim() === opts.code) ||
      (opts.article &&
        String(row.Артикул ?? "")
          .trim()
          .toLowerCase() === opts.article.toLowerCase())
    )
      matches.push(row);
    else if (values.some((v) => comparable.some((n) => v.includes(n)))) similar.push(row);
  }
  // Если ссылка из первого запроса исчезла из окончательной выборки, мы уже видели изменение справочника.
  if (pending.size)
    throw new InputError(
      "Во время проверки изменились совпадения в «" + set + "». Выполните новый предпросмотр.",
    );
  return { matches, similar };
}

/** При повторе после потери ответа объект с назначенной ссылкой проверяет клиент по всей команде. */
export async function checkNewCatalogName(
  conn: Connection,
  set: string,
  names: string[],
  opts: CatalogNameOptions,
) {
  const { matches, similar } = await checkCatalogNames(conn, set, names, opts);
  const assigned = matches.length ? await conn.client.currentCreationRef(set) : undefined;
  const duplicate = matches.find((r) => !assigned || !sameRef(r.Ref_Key, assigned));
  if (duplicate) {
    const code = duplicate.Code ? "код " + String(duplicate.Code) + ", " : "";
    const deleted = duplicate.DeletionMark === true ? ", помечен на удаление" : "";
    throw new InputError(
      "В справочнике «" +
        set +
        "» уже есть «" +
        String(duplicate.Description) +
        "» (" +
        code +
        "Ref_Key " +
        String(duplicate.Ref_Key) +
        deleted +
        "). Дубль не создаём.",
    );
  }
  return similar;
}
