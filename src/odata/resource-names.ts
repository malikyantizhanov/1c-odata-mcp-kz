/**
 * Каталог имён объектов 1С и их алиасов — зачаток registry REST (план §2, §9, этап 1). Здесь собраны имена, которые
 * агент на проде угадывал неверно (inventory.md: «Выдуманные EntitySet», 24 «не опубликовано» + 28 «не в Составе»),
 * и правило автоисправления: точный алиас или то же имя без учёта регистра/«ё» — исполняется и на чтении, и на записи
 * (с предупреждением в ответе); нечёткое совпадение (похожесть ≥ 0,9) — только на чтении, на записи — ошибка с
 * подсказкой (§5 плана).
 */

/** Каноническое имя → алиасы (ошибки агента, имена из других конфигураций, имена без «Организаций» и т.п.). */
export const ENTITY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  Catalog_ДоговорыКонтрагентов: [
    "Catalog_Договоры",
    "Catalog_ДоговорКонтрагента",
    "Document_ДоговорКонтрагента",
  ],
  Catalog_СотрудникиОрганизаций: ["Catalog_Сотрудники", "Catalog_СотрудникиОрганизации"],
  Catalog_ТипыЦенНоменклатуры: ["Catalog_ТипыЦен", "Catalog_ТиповЦенНоменклатуры"],
  Catalog_Доходы: ["Catalog_ДоходыИРасходы", "Catalog_СтатьиДоходов"],
  ChartOfCharacteristicTypes_НДСВидыПоступления: ["Catalog_НДСВидыПоступления", "Catalog_ВидыПоступленияНДС"],
  ChartOfCharacteristicTypes_ВидыПлатежейВБюджетИФонды: ["Catalog_ВидыПлатежейВБюджетИФонды"],
  Catalog_ВидыПлатежейВБюджетИФонды: ["ChartOfCharacteristicTypes_ВидыПлатежейВБюджетИФонды"],
  // Без двусмысленных кратких имён («Реализация», «СчетНаОплату», «ПлатежноеПоручение»): у них несколько смыслов.
  Document_СчетНаОплатуПокупателю: ["Document_СчетНаОплатуПокупателя", "Document_СчетПокупателю"],
  Document_РеализацияТоваровУслуг: ["Document_РеализацияТоваровИУслуг"],
  Document_ПоступлениеТоваровУслуг: ["Document_ПоступлениеТоваровИУслуг"],
  Document_ЭлектронныйАктВыполненныхРабот: ["Document_ЭАВР"],
  InformationRegister_ОтветственныеЛицаОрганизаций: ["InformationRegister_ОтветственныеЛицаОрганизации"],
  InformationRegister_ОтветственныеЛицаОрганизации: ["InformationRegister_ОтветственныеЛицаОрганизаций"],
};

/** Ключ сравнения: без регистра, «ё» → «е», без пробелов. */
export const nameKey = (name: string): string =>
  name.trim().toLowerCase().replace(/ё/g, "е").replace(/\s+/g, "");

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

/** Расстояние Левенштейна (короткие имена объектов — квадратичная версия достаточна). */
function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** Похожесть имён 0..1 (1 — совпадают без учёта регистра и «ё»). */
export function nameSimilarity(a: string, b: string): number {
  const x = nameKey(a);
  const y = nameKey(b);
  const max = Math.max(x.length, y.length);
  return max ? 1 - distance(x, y) / max : 1;
}

export const FUZZY_THRESHOLD = 0.9;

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
