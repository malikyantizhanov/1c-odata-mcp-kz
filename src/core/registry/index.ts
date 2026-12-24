import { FUZZY_THRESHOLD, nameKey, nameSimilarity } from "../../odata/name-match.js";
import { publishedObject, RESOURCES } from "./resources.js";
import type { GroupName, ResourceDef } from "./types.js";

export type * from "./types.js";
export { RESOURCES };

/** Группы `/v1` в порядке индекса (план §10: `GET /v1`). */
export const GROUPS: ReadonlyArray<{ name: GroupName; title: string; hint: string }> = [
  {
    name: "catalogs",
    title: "Справочники",
    hint: "Контрагенты, договоры, номенклатура, банковские счета, склады…",
  },
  {
    name: "documents",
    title: "Документы",
    hint: "Реализация, поступление, счета, банк, касса, операции, счета-фактуры…",
  },
  { name: "registers/accumulation", title: "Регистры накопления", hint: "Остатки и обороты (только чтение)" },
  {
    name: "registers/information",
    title: "Регистры сведений",
    hint: "Контактная информация, курсы, цены (только чтение)",
  },
  { name: "accounting", title: "Бухгалтерия", hint: "План счетов, налоговый план счетов, проводки" },
  {
    name: "reports",
    title: "Отчёты",
    hint: "ОСВ, карточка счёта, дебиторы, история контрагента, зарплатные сводки…",
  },
  { name: "e-docs", title: "Электронные документы", hint: "ЭСФ, ЭАВР, СНТ, извещения о зачёте НДС" },
  {
    name: "payroll",
    title: "Кадры и зарплата",
    hint: "Сотрудники, начисления, удержания, СН/СО, перечисления в фонды",
  },
  { name: "workflows", title: "Сценарии", hint: "Счёт, реализация, сверка, поступление услуг за один вызов" },
  {
    name: "operations",
    title: "Операции записи",
    hint: "Статус предпросмотра, подтверждение (только бэкенд), отмена",
  },
  { name: "system", title: "Система", hint: "Доступность, профиль, базы, публикация объектов" },
];

const BY_NAME: ReadonlyMap<string, ResourceDef> = new Map(RESOURCES.map((r) => [r.name, r]));

/** Ресурс по каноническому имени. */
export const getResource = (name: string): ResourceDef | undefined => BY_NAME.get(name);

/** Канонический путь ресурса: `/v1/{группа}/{ресурс}`; у операций — `/v1/operations`. */
export const resourcePath = (r: ResourceDef): string =>
  r.name === "create-kitting"
    ? "/v1/workflows/kitting"
    : r.group === r.name
      ? `/v1/${r.group}`
      : `/v1/${r.group}/${r.name}`;

/** Тип ссылки в ответе: путь ресурса без `/v1/` («catalogs/counterparties»). */
export const resourceType = (r: ResourceDef): string => resourcePath(r).slice("/v1/".length);

export const resourcesOf = (group: GroupName): ResourceDef[] => RESOURCES.filter((r) => r.group === group);

/** Префиксы классов объектов 1С (OData). */
const CLASS_PREFIX =
  /^(Catalog|Document|ChartOfCharacteristicTypes|ChartOfCalculationTypes|ChartOfAccounts|InformationRegister|AccumulationRegister|AccountingRegister)_/;
/** Имя без префикса класса. Планы счетов и регистр бухгалтерии — нет: «Типовой» у них общий. */
const stripClass = (name: string): string =>
  /^(ChartOfAccounts|AccountingRegister)_/.test(name) ? name : name.replace(CLASS_PREFIX, "");

export type ResolveMatch = "name" | "path" | "onec" | "alias" | "title" | "fuzzy";
export interface Resolved {
  resource: ResourceDef;
  match: ResolveMatch;
  score?: number;
}

/** Ключи поиска ресурса: имя, путь, имена 1С (с префиксом и без), алиасы, русское название. */
function keysOf(r: ResourceDef): Array<{ key: string; match: ResolveMatch }> {
  return [
    { key: nameKey(r.name), match: "name" as const },
    { key: nameKey(resourceType(r)), match: "path" as const },
    { key: nameKey(resourcePath(r)), match: "path" as const },
    ...r.onecNames.flatMap((n) => [
      { key: nameKey(n), match: "onec" as const },
      { key: nameKey(stripClass(n)), match: "onec" as const },
    ]),
    ...r.aliases.flatMap((a) => [
      { key: nameKey(a), match: "alias" as const },
      { key: nameKey(stripClass(a)), match: "alias" as const },
    ]),
    { key: nameKey(r.title), match: "title" as const },
  ];
}

/** Индекс ключ → ресурсы (один ключ может указывать на несколько ресурсов — тогда разрешение неоднозначно). */
const KEY_INDEX: ReadonlyMap<string, ReadonlyArray<{ resource: ResourceDef; match: ResolveMatch }>> = (() => {
  const index = new Map<string, Array<{ resource: ResourceDef; match: ResolveMatch }>>();
  for (const r of RESOURCES)
    for (const { key, match } of keysOf(r)) {
      const list = index.get(key) ?? [];
      if (!list.some((x) => x.resource === r)) list.push({ resource: r, match });
      index.set(key, list);
    }
  return index;
})();

/** Ключи, которые указывают на несколько ресурсов (реестр должен быть однозначным — проверяется тестом). */
export const ambiguousKeys = (): string[] =>
  [...KEY_INDEX.entries()].filter(([, list]) => list.length > 1).map(([key]) => key);

/**
 * Имя → ресурс (`GET /v1/resolve`): каноническое имя, путь, имя 1С (с префиксом класса или без), алиас (ошибки
 * агента с прода), русское название; затем нечёткое совпадение (похожесть ≥ 0,9). Неоднозначно — undefined
 * (кандидаты — resolveCandidates).
 */
export function resolveResource(name: string, opts: { allowFuzzy?: boolean } = {}): Resolved | undefined {
  const raw = name.trim().replace(/^\/+|\/+$/g, "");
  const key = nameKey(raw.startsWith("v1/") ? raw.slice(3) : raw);
  if (!key) return undefined;
  const hits = KEY_INDEX.get(key) ?? KEY_INDEX.get(nameKey(stripClass(raw)));
  if (hits?.length === 1) return { resource: hits[0]!.resource, match: hits[0]!.match };
  if (hits?.length || opts.allowFuzzy === false) return undefined;
  let best: Resolved | undefined;
  let tie = false;
  for (const [k, list] of KEY_INDEX) {
    if (list.length !== 1) continue;
    const score = nameSimilarity(key, k);
    if (score < FUZZY_THRESHOLD) continue;
    if (!best || score > best.score!) {
      best = { resource: list[0]!.resource, match: "fuzzy", score: Math.round(score * 100) / 100 };
      tie = false;
    } else if (score === best.score && best.resource !== list[0]!.resource) tie = true;
  }
  return best && !tie ? best : undefined;
}

const OBJECTS = new Map<string, ResourceDef | undefined>();
/** Префиксы 1С группы: «СтраныМира» в /v1/catalogs — это Catalog_СтраныМира. */
const GROUP_PREFIX: Partial<Record<GroupName, string>> = {
  catalogs: "Catalog_",
  documents: "Document_",
  "registers/information": "InformationRegister_",
  "registers/accumulation": "AccumulationRegister_",
};

/** Объект 1С вне реестра — по имени 1С (в группе можно без префикса). Опубликован ли он — проверяет чтение. */
export function objectResource(name: string, group?: GroupName): ResourceDef | undefined {
  const raw = name.trim();
  const full = CLASS_PREFIX.test(raw) || !group ? raw : (GROUP_PREFIX[group] ?? "") + raw;
  if (!/[А-Яа-яЁё]/.test(full)) return undefined;
  if (!OBJECTS.has(full)) OBJECTS.set(full, publishedObject(full));
  return OBJECTS.get(full);
}

/** Опубликованные объекты 1С, похожие на имя: подсказка, когда в реестре такого нет. */
export function similarObjects(name: string, available: ReadonlySet<string>, max = 5): string[] {
  const key = nameKey(stripClass(name));
  if (!key) return [];
  return [...available]
    .filter((set) => publishedObject(set))
    .map((set) => {
      const own = nameKey(stripClass(set));
      return { set, score: own.includes(key) || key.includes(own) ? 1 : nameSimilarity(key, own) };
    })
    .filter((x) => x.score >= 0.7)
    .sort((a, b) => b.score - a.score || a.set.length - b.set.length)
    .slice(0, max)
    .map((x) => x.set);
}

/** Кандидаты для подсказки (неоднозначное имя или похожие): до max ресурсов. */
export function resolveCandidates(name: string, max = 5): ResourceDef[] {
  const key = nameKey(name);
  const exact = KEY_INDEX.get(key) ?? [];
  if (exact.length) return exact.map((h) => h.resource).slice(0, max);
  const scored = new Map<ResourceDef, number>();
  for (const [k, list] of KEY_INDEX) {
    const score = nameSimilarity(key, k) + (k.includes(key) || key.includes(k) ? 0.2 : 0);
    if (score < 0.6) continue;
    for (const { resource } of list) scored.set(resource, Math.max(scored.get(resource) ?? 0, score));
  }
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([r]) => r);
}

/** Ресурс по EntitySet 1С (точное имя объекта или его алиас с префиксом класса). */
export function resourceForEntitySet(entitySet: string): ResourceDef | undefined {
  const key = nameKey(entitySet);
  return RESOURCES.find(
    (r) => r.onecNames.some((n) => nameKey(n) === key) || r.aliases.some((a) => nameKey(a) === key),
  );
}

/** Опубликованный EntitySet ресурса в этой базе (первый из onecNames). */
export const publishedEntitySet = (r: ResourceDef, available: ReadonlySet<string>): string | undefined =>
  r.onecNames.find((n) => available.has(n));

/**
 * Подресурсы объекта `GET /{id}/{sub}` (план §2.2): табличные части постранично (lines), проводки, движения, история,
 * вложения, печатные формы (если есть) у документов; табличные части и вложения у справочников; плюс свои у ресурса
 * (contact-info контрагента).
 */
export function subresourcesOf(r: ResourceDef): string[] {
  const own = [...(r.subresources ?? [])];
  if (r.kind === "document")
    return [
      "lines",
      "entries",
      "movements",
      "history",
      "similar-docs",
      "attachments",
      ...(r.printForms ? ["print"] : []),
      ...own,
    ];
  if (r.kind === "catalog") return ["lines", "attachments", ...own];
  if (r.kind === "chart-of-accounts") return ["lines", ...own]; // виды аналитики счёта — ExtDimensionTypes
  return own;
}

export type Availability = "published" | "not_published" | "planned" | "service";

/**
 * Статус ресурса в этой базе: planned — вторая волна (DECISIONS #9, в индексе published:false); service — отчёт,
 * сценарий, системный ресурс (не объект 1С); published / not_published — по «Составу OData».
 */
export function availability(r: ResourceDef, available?: ReadonlySet<string>): Availability {
  if (r.wave === 2) return "planned";
  if (!r.onecNames.length) return "service";
  if (!available) return "published";
  return publishedEntitySet(r, available) ? "published" : "not_published";
}

/**
 * Алиасы EntitySet для старых MCP-инструментов (src/odata/resource-names.ts): каноническое имя (первое из
 * onecNames) → алиасы с префиксом класса; у взаимозаменяемых имён — каждое ↔ остальные.
 */
export function legacyEntityAliases(): Record<string, readonly string[]> {
  const out: Record<string, string[]> = {};
  for (const r of RESOURCES) {
    const prefixed = r.aliases.filter((a) => CLASS_PREFIX.test(a));
    if (prefixed.length) out[r.onecNames[0]!] = [...(out[r.onecNames[0]!] ?? []), ...prefixed];
    if (r.interchangeable)
      for (const n of r.onecNames) out[n] = [...(out[n] ?? []), ...r.onecNames.filter((m) => m !== n)];
  }
  return out;
}
