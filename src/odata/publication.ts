import type { Connection } from "../context.js";
import { resolveEntity } from "../config/mapping.js";

/**
 * Ошибка «объект не опубликован в OData». Возникает, когда инструмент требует
 * объект 1С, которого нет в «Составе OData». guard() превращает её в вежливый
 * ответ со списком того, что нужно добавить в настройку — вместо технической ошибки.
 */
export type MissingObject = { label: string; candidates: readonly string[]; similar?: readonly string[] };

export class NotPublishedError extends Error {
  readonly missing: MissingObject[];
  constructor(missing: MissingObject[]) {
    super("Требуемые объекты не опубликованы в OData");
    this.name = "NotPublishedError";
    this.missing = missing;
  }
}

/**
 * Возвращает имя опубликованного EntitySet среди кандидатов или бросает
 * NotPublishedError с человекочитаемым ярлыком.
 */
export async function requireEntity(
  conn: Connection,
  candidates: readonly string[],
  label: string,
): Promise<string> {
  const set = resolveEntity(candidates, await conn.available());
  if (!set) throw new NotPublishedError([{ label, candidates }]);
  return set;
}

/** Проверяет, что конкретный EntitySet опубликован (для имён, заданных пользователем). */
export function ensurePublished(available: ReadonlySet<string>, entitySet: string, label?: string): void {
  if (!available.has(entitySet)) {
    const similar = similarPublished(available, entitySet);
    throw new NotPublishedError([
      { label: label ?? entitySet, candidates: [entitySet], ...(similar.length ? { similar } : {}) },
    ]);
  }
}

const words = (name: string): string[] =>
  name
    .split(/(?=[A-ZА-ЯЁ])|[^A-Za-zА-Яа-яЁё0-9]+/u)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 1);

/**
 * Опубликованные объекты того же класса с похожим именем: имя угадано по другой конфигурации (БП РФ
 * «Document_ОплатаПлатежнойКартой» вместо казахстанского «Document_ОплатаОтПокупателяПлатежнойКартой») — отказ «не
 * опубликован» модель пересказывала бухгалтеру как «нет доступа к разделу» (прод 09.12.2026). Похожее — все слова
 * запрошенного имени (или не меньше двух третей и минимум два) есть в имени опубликованного; табличные части — только
 * если запрошена табличная часть.
 */
export function similarPublished(available: ReadonlySet<string>, entitySet: string, max = 5): string[] {
  const cut = entitySet.indexOf("_");
  if (cut <= 0) return [];
  const prefix = entitySet.slice(0, cut + 1);
  const body = entitySet.slice(cut + 1);
  const want = new Set(words(body));
  if (want.size < 2) return [];
  const part = body.includes("_");
  const scored: Array<{ name: string; score: number; extra: number }> = [];
  for (const name of available) {
    if (!name.startsWith(prefix) || name === entitySet) continue;
    const rest = name.slice(prefix.length);
    if (rest.includes("_") !== part) continue;
    const have = new Set(words(rest));
    const common = [...want].filter((w) => have.has(w)).length;
    if (common < 2 || common * 3 < want.size * 2) continue;
    scored.push({ name, score: common / want.size, extra: have.size - common });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.extra - b.extra || a.name.localeCompare(b.name))
    .slice(0, max)
    .map((s) => s.name);
}

/** Собирает текст вежливого фоллбэка по списку недостающих объектов. */
export function publicationHelp(missing: NotPublishedError["missing"]): string {
  const guessed = missing.filter((m) => m.similar?.length);
  if (guessed.length === missing.length) {
    return guessed
      .map(
        (m) =>
          `Объекта «${m.candidates.join(" или ")}» среди опубликованных в OData нет — вероятно, имя неточное. ` +
          `Опубликованы похожие: ${m.similar!.join(", ")}. Повторите с точным именем (это не отказ в доступе).`,
      )
      .join("\n");
  }
  const lines = missing.map((m) => `  • ${m.label} (${m.candidates.join(" или ")})`).join("\n");
  return (
    "Эти объекты 1С не опубликованы в OData, поэтому операция недоступна. " +
    "Добавьте их в 1С: «Все функции → Обработки → Настройка стандартного интерфейса OData → вкладка Состав», затем сохраните:\n" +
    lines
  );
}
