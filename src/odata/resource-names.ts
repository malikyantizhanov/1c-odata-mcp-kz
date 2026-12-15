/**
 * Каталог имён объектов 1С и их алиасов — зачаток registry REST (план §2, §9, этап 1). Здесь собраны имена, которые
 * агент на проде угадывал неверно (inventory.md: «Выдуманные EntitySet», 24 «не опубликовано» + 28 «не в Составе»),
 * и правило автоисправления: точный алиас или то же имя без учёта регистра/«ё» — исполняется и на чтении, и на записи
 * (с предупреждением в ответе); нечёткое совпадение (похожесть ≥ 0,9) — только на чтении, на записи — ошибка с
 * подсказкой (§5 плана).
 */
import { legacyEntityAliases } from "../core/registry/index.js";
import { FUZZY_THRESHOLD, nameKey, nameSimilarity } from "./name-match.js";

/**
 * Каноническое имя → алиасы (ошибки агента, имена из других конфигураций, имена без «Организаций» и т.п.).
 * Источник — реестр ресурсов REST (src/core/registry, этап 2): алиасы с префиксом класса и взаимозаменяемые имена
 * одного ресурса. Двусмысленных кратких имён («Реализация», «СчетНаОплату») здесь нет: у них несколько смыслов.
 */
export const ENTITY_ALIASES: Readonly<Record<string, readonly string[]>> = legacyEntityAliases();

export { nameKey, nameSimilarity, FUZZY_THRESHOLD };

const ALIAS_INDEX: ReadonlyMap<string, readonly string[]> = (() => {
  const index = new Map<string, string[]>();
  for (const [canonical, aliases] of Object.entries(ENTITY_ALIASES))
    for (const alias of aliases) index.set(nameKey(alias), [...(index.get(nameKey(alias)) ?? []), canonical]);
  return index;
})();

const CLASSES = [
  "Catalog",
  "Document",
  "ChartOfCharacteristicTypes",
  "ChartOfCalculationTypes",
  "ChartOfAccounts",
  "InformationRegister",
  "AccumulationRegister",
  "AccountingRegister",
];
const UNPREFIXED_CLASSES = CLASSES.slice(0, 4);

/** Класс объекта по префиксу OData («Catalog»); нет известного префикса — "". */
const classOf = (name: string): string => {
  const cut = name.indexOf("_");
  const prefix = cut > 0 ? name.slice(0, cut) : "";
  return CLASSES.includes(prefix) ? prefix : "";
};

export interface EntityCorrection {
  /** Опубликованное имя, которым заменить запрошенное. */
  name: string;
  /** Как найдено: case — регистр/«ё», alias — каталог алиасов, fuzzy — похожее написание. */
  match: "case" | "alias" | "fuzzy";
  score?: number;
}

/**
 * Опубликованное имя для неточного запроса. sameClass — только тот же класс объекта (параметр-документ не может
 * стать справочником); allowFuzzy — разрешить нечёткое совпадение (только чтение). Ничего надёжного — undefined.
 */
export function correctEntityName(
  requested: string,
  available: ReadonlySet<string>,
  opts: { sameClass?: boolean; allowFuzzy?: boolean } = {},
): EntityCorrection | undefined {
  if (!requested || available.has(requested)) return undefined;
  const wantClass = classOf(requested);
  const fits = (name: string) => !opts.sameClass || !wantClass || classOf(name) === wantClass;
  const key = nameKey(requested);
  const byCase = [...available].filter((n) => nameKey(n) === key && fits(n));
  if (byCase.length === 1) return { name: byCase[0]!, match: "case" };
  // Имя без префикса класса («Договоры») — алиасы всех классов, если найден ровно один опубликованный объект.
  const keys = wantClass ? [key] : UNPREFIXED_CLASSES.map((c) => nameKey(`${c}_${requested}`));
  const aliased = [
    ...new Set(keys.flatMap((k) => ALIAS_INDEX.get(k) ?? []).filter((n) => available.has(n) && fits(n))),
  ];
  if (aliased.length === 1 || (wantClass && aliased.length)) return { name: aliased[0]!, match: "alias" };
  if (!opts.allowFuzzy || !wantClass) return undefined;
  let best: { name: string; score: number } | undefined;
  let tie = false;
  for (const name of available) {
    if (
      classOf(name) !== wantClass ||
      name.includes("_", wantClass.length + 1) !== requested.includes("_", wantClass.length + 1)
    )
      continue;
    const score = nameSimilarity(requested, name);
    if (score < FUZZY_THRESHOLD) continue;
    if (!best || score > best.score) {
      best = { name, score };
      tie = false;
    } else if (score === best.score) tie = true;
  }
  return best && !tie
    ? { name: best.name, match: "fuzzy", score: Math.round(best.score * 100) / 100 }
    : undefined;
}
