import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { guidValue } from "../odata/guid.js";
import { fetchAll } from "../odata/pagination.js";
import { and, buildQuery, cmp, contains, odataGuid, or, orTree, packTerms } from "../odata/query.js";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import { getResource, publishedEntitySet } from "./registry/index.js";
import { ROW_FILTER_SCAN_ROWS } from "./row-filter.js";

/**
 * Поиск документов по слову: комментарий, назначение платежа, содержание услуги, наименования в ЭСФ и СНТ, название
 * номенклатуры в строках. Без него слово искали, читая все документы за все годы: 147 чтений и 100 с на один вопрос
 * (25.12.2026). Вид без таких реквизитов ничего не находит — это не ошибка.
 */
const TEXT = /^(?:Комментарий|НазначениеПлатежа|Содержание|Основание|Описание|Примечание)$|Наименование|^ФИО/;
const ITEM = "Номенклатура_Key";
/** Столько слов ищется одним запросом: «отель», «гостиница» и «hotel» — это один вопрос, а не три прохода по базе. */
const MAX_WORDS = 10;
const MIN_LETTERS = 3;
/** Больше карточек на слово — слово слишком общее, чтобы искать по нему документы. */
const MAX_ITEMS = 200;

interface TextTarget {
  entitySet: string;
  em: EntityMeta | undefined;
}

const namesOf = (em: EntityMeta | undefined, type: string, wanted: (name: string) => boolean): string[] =>
  (em?.properties ?? []).filter((p) => p.type === type && wanted(p.name)).map((p) => p.name);

/** Слова отбора: «гостиница|отель|hotel» — документы, где есть хотя бы одно из них. */
export function searchWords(text: string): string[] {
  const words = [
    ...new Set(
      text
        .split("|")
        .map((word) => word.trim())
        .filter(Boolean),
    ),
  ];
  const short = words.find((word) => word.length < MIN_LETTERS);
  if (!words.length || short || words.length > MAX_WORDS)
    throw new ProblemError({
      code: "invalid_value",
      what:
        words.length > MAX_WORDS
          ? `text: слов ${words.length}, за один запрос — до ${MAX_WORDS}.`
          : `text «${short ?? text}»: для поиска нужно хотя бы три буквы.`,
      param: "text",
      status: 422,
    });
  return words;
}

/** Карточки номенклатуры, в названии которых есть слово, — и помеченные на удаление: документы на них ссылаются. */
async function itemsNamed(conn: Connection, words: readonly string[]): Promise<string[]> {
  const set = publishedEntitySet(getResource("items")!, await conn.available());
  if (!set) return [];
  const props = new Set(((await conn.getMetadata()).entities.get(set)?.properties ?? []).map((p) => p.name));
  const has = (name: string) => !props.size || props.has(name);
  const names = ["Description", "НаименованиеПолное"]
    .filter(has)
    .flatMap((name) => words.map((word) => contains(name, word)));
  // Предел — на каждое слово: вместе проходит всё, что прошло бы поодиночке.
  const limit = MAX_ITEMS * words.length;
  const page = await conn.client.getCollection<ODataEntity>(
    set +
      buildQuery({
        select: ["Ref_Key"],
        filter: and(or(...names), has("IsFolder") ? cmp("IsFolder", "eq", "false") : undefined),
        top: limit + 1,
      }),
  );
  const refs = (page.value ?? []).map((row) => guidValue(row.Ref_Key)).filter((ref) => ref !== undefined);
  if (refs.length > limit)
    throw new ProblemError({
      code: "invalid_value",
      what: `text «${words.join("|")}»: такое слово есть в названии больше чем ${limit} карточек номенклатуры.`,
      hint: "Уточните слово или отберите документы по item, counterparty, amount, from и to.",
      param: "text",
      status: 422,
    });
  return refs;
}

/** Ref_Key документов вида, где встречается хотя бы одно слово. Строк больше предела — отказ, а не неполный список. */
export async function documentsByText(
  conn: Connection,
  t: TextTarget,
  words: readonly string[],
): Promise<Set<string>> {
  const anyWord = (name: string) => words.map((word) => contains(name, word));
  const { entities } = await conn.getMetadata();
  const targets: Array<{ set: string; terms: string[] }> = [];
  const header = namesOf(t.em, "Edm.String", (name) => TEXT.test(name));
  if (header.length) targets.push({ set: t.entitySet, terms: header.flatMap(anyWord) });
  const rows = (t.em?.properties ?? []).flatMap((p) => {
    if (!p.type?.startsWith("Collection(")) return [];
    const set = /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(p.type)?.[1] ?? `${t.entitySet}_${p.name}`;
    const em = entities.get(set);
    return em ? [{ set, em }] : [];
  });
  const items = rows.some(({ em }) => em.properties.some((p) => p.name === ITEM))
    ? await itemsNamed(conn, words)
    : [];
  for (const { set, em } of rows) {
    const terms = namesOf(em, "Edm.String", (name) => TEXT.test(name)).flatMap(anyWord);
    if (em.properties.some((p) => p.name === ITEM))
      terms.push(...items.map((ref) => cmp(ITEM, "eq", odataGuid(ref))));
    if (terms.length) targets.push({ set, terms });
  }
  const found = new Set<string>();
  await Promise.all(
    targets.flatMap(({ set, terms }) =>
      packTerms(terms, set + buildQuery({ select: ["Ref_Key"], top: 1000, skip: 1000 })).map(async (pack) => {
        const { rows: hits } = await fetchAll(
          conn.client,
          set,
          { filter: orTree(pack), select: ["Ref_Key"] },
          1000,
          ROW_FILTER_SCAN_ROWS + 1,
        );
        if (hits.length > ROW_FILTER_SCAN_ROWS)
          throw new ProblemError({
            code: "invalid_value",
            what: `text «${words.join("|")}»: слово есть больше чем в ${ROW_FILTER_SCAN_ROWS} строках ${set}.`,
            hint: "Уточните слово или отберите документы по item, counterparty, amount, from и to.",
            param: "text",
            status: 422,
          });
        for (const row of hits) {
          const ref = guidValue(row.Ref_Key);
          if (ref) found.add(ref);
        }
      }),
    ),
  );
  return found;
}
