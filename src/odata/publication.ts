import type { Connection } from "../context.js";
import { resolveEntity } from "../config/mapping.js";
import { nameScore } from "./fuzzy.js";

/**
 * Ошибка «объект не опубликован в OData». Возникает, когда инструмент требует
 * объект 1С, которого нет в «Составе OData». guard() превращает её в вежливый
 * ответ со списком того, что нужно добавить в настройку — вместо технической ошибки.
 */
export class NotPublishedError extends Error {
  readonly missing: Array<{ label: string; candidates: readonly string[]; similar?: readonly string[] }>;
  constructor(missing: Array<{ label: string; candidates: readonly string[]; similar?: readonly string[] }>) {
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

/** Порог похожести имени: все слова запроса есть в имени объекта (≥ 0.85 у nameScore) или почти все. */
const SIMILAR_MIN = 0.8;

/** Слова имени объекта 1С: «ОплатаОтПокупателяПлатежнойКартой» → «Оплата От Покупателя Платежной Картой». */
const words = (name: string): string => name.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/_/g, " ");

/**
 * Опубликованные объекты того же класса (Document_, Catalog_ …), похожие на имя, которого в базе нет: до трёх, самые
 * похожие первыми; табличные части — только если спрошена табличная часть. Прод 09.12.2026: модель спросила
 * «Document_ОплатаПлатежнойКартой» (имя из БП РФ), в базе РК — «Document_ОплатаОтПокупателяПлатежнойКартой»; ответ
 * «не опубликован» агент передал бухгалтеру как «нет доступа к оплатам картами».
 */
export function similarPublished(available: Iterable<string>, entitySet: string, max = 3): string[] {
  const cut = entitySet.indexOf("_");
  if (cut <= 0 || cut === entitySet.length - 1) return [];
  const prefix = entitySet.slice(0, cut + 1);
  const rest = entitySet.slice(cut + 1);
  const nested = rest.includes("_");
  const query = words(rest);
  const hits: Array<{ name: string; score: number }> = [];
  for (const name of available) {
    if (!name.startsWith(prefix) || name === entitySet) continue;
    const other = words(name.slice(prefix.length));
    if (name.slice(prefix.length).includes("_") !== nested) continue;
    const covered = nameScore(query, other);
    // порядок — по похожести в обе стороны: «Номенклатуры» → «Номенклатура» раньше «ВидыНоменклатуры», где слово
    // запроса есть целиком, но имя о другом
    if (covered >= SIMILAR_MIN) hits.push({ name, score: (covered + nameScore(other, query)) / 2 });
  }
  return hits
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length || a.name.localeCompare(b.name))
    .slice(0, max)
    .map((h) => h.name);
}

const COMPOSITION =
  "«Все функции → Обработки → Настройка стандартного интерфейса OData → вкладка Состав», затем сохраните";

/** Собирает текст вежливого фоллбэка по списку недостающих объектов. */
export function publicationHelp(missing: NotPublishedError["missing"]): string {
  const guessed = missing.filter((m) => m.similar?.length);
  const absent = missing.filter((m) => !m.similar?.length);
  const parts: string[] = [];
  if (guessed.length)
    // имя, похожее на опубликованный объект, — скорее неточное имя, чем закрытый доступ: так и говорим, иначе модель
    // передаёт бухгалтеру «нет доступа» и отправляет его к администратору базы
    parts.push(
      guessed
        .map(
          (m) =>
            `Объекта ${m.label} среди опубликованных в OData нет — вероятно, имя неточное. ` +
            `Похожие опубликованные: ${m.similar!.join(", ")}. Повторите вызов с подходящим именем. ` +
            `Если нужен именно ${m.label} — его добавляют в 1С: ${COMPOSITION}.`,
        )
        .join("\n"),
    );
  if (absent.length) {
    const lines = absent.map((m) => `  • ${m.label} (${m.candidates.join(" или ")})`).join("\n");
    parts.push(
      "Эти объекты 1С не опубликованы в OData, поэтому операция недоступна. " +
        `Добавьте их в 1С: ${COMPOSITION}:\n` +
        lines,
    );
  }
  return parts.join("\n\n");
}
