import type { CurrencyInfo } from "./currency-kz.js";

/**
 * Строгая проверка явных «Курса взаиморасчётов» (rate) и «Кратности взаиморасчётов» (multiplier)
 * для быстрых продаж (quick_invoice / quick_sale).
 *
 * Контракт 1С:
 * - rate — тенге за `multiplier` единиц валюты; без явно выбранной кратности rate — сумма за одну
 *   единицу валюты (multiplier = 1);
 * - multiplier — целое положительное (КратностьВзаиморасчетов в 1С — целое);
 * - пустое / 0 / отрицательное / нечисловое / NaN / Infinity — недопустимо;
 * - тенге — всегда 1/1: явный иной курс молча не отбрасываем, а блокируем план с понятной причиной;
 * - валютный курс не путать со ставкой НДС: здесь только Курс/КратностьВзаиморасчетов.
 */

export const FX_RATE_MAX = 1_000_000;
export const FX_MULTIPLIER_MAX = 1_000_000;

export interface FxExplicitPair {
  rate: number;
  multiplier: number;
  /** rate передан явно. */
  explicitRate: boolean;
  /** multiplier передан явно. */
  explicitMultiplier: boolean;
}

export interface FxExplicitError {
  /** Текст причины для choices (поле rate) — что не так и как исправить. */
  reason: string;
  howTo: string;
}

const isValidRate = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v <= FX_RATE_MAX;

const isValidMultiplier = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 1 && v <= FX_MULTIPLIER_MAX;

/**
 * Разбирает явные rate/multiplier из входа. Возвращает либо пару (rate без multiplier — за 1 единицу),
 * либо блокирующую ошибку. Multiplier без rate — противоречие (пару нельзя домысливать).
 */
export function parseFxExplicit(
  rate: unknown,
  multiplier: unknown,
): { pair: FxExplicitPair } | { error: FxExplicitError } {
  const hasRate = rate !== undefined;
  const hasMult = multiplier !== undefined;
  if (hasRate && !isValidRate(rate))
    return {
      error: {
        reason:
          `Недопустимый курс взаиморасчётов «${String(rate)}»: нужен конечный положительный ` +
          `курс (тенге за единицу валюты, до ${FX_RATE_MAX}).`,
        howTo:
          "Передайте rate — тенге за 1 единицу валюты (например 455.5), без нуля и текста; " +
          "или уберите rate, тогда курс возьмём из регистра «Курсы валют» на дату документа.",
      },
    };
  if (hasMult && !isValidMultiplier(multiplier))
    return {
      error: {
        reason:
          `Недопустимая кратность взаиморасчётов «${String(multiplier)}»: нужно целое положительное ` +
          `число (как Кратность в регистре «Курсы валют», обычно 1, 10, 100).`,
        howTo:
          "Передайте multiplier целым положительным (например 100) вместе с rate; " +
          "или уберите multiplier, тогда кратность будет 1.",
      },
    };
  if (hasMult && !hasRate)
    return {
      error: {
        reason: "Кратность взаиморасчётов передана без курса: пару «курс + кратность» нельзя домысливать.",
        howTo:
          "Передайте rate вместе с multiplier (курс — тенге за multiplier единиц валюты); " +
          "или уберите multiplier, тогда курс возьмём из регистра «Курсы валют» на дату документа.",
      },
    };
  if (hasRate)
    return {
      pair: {
        rate: rate as number,
        multiplier: hasMult ? (multiplier as number) : 1,
        explicitRate: true,
        explicitMultiplier: hasMult,
      },
    };
  return {
    pair: { rate: 0, multiplier: 1, explicitRate: false, explicitMultiplier: false },
  };
}

/**
 * Явная пара для тенгового документа: любой отличный от 1/1 курс блокирует план —
 * молча подменять его единицей и показывать успех нельзя.
 */
export function tengeFxConflict(pair: FxExplicitPair): FxExplicitError | undefined {
  if (!pair.explicitRate && !pair.explicitMultiplier) return undefined;
  if (pair.rate === 1 && pair.multiplier === 1) return undefined;
  return {
    reason:
      "Документ в тенге: курс взаиморасчётов всегда 1, кратность 1. Переданный курс применить нельзя — " +
      "молча игнорировать его и показывать успех запрещено.",
    howTo:
      "Уберите rate и multiplier (для тенге курс всегда 1/1) и повторите план; " +
      "либо смените валюту документа на иностранную, если взаиморасчёты действительно валютные.",
  };
}

/** Текст явной пары для предпросмотра: «455.5 тенге за 1 USD — передан явно». */
export function explicitRateText(currency: CurrencyInfo, pair: FxExplicitPair): string {
  const unit = `${pair.rate} тенге за ${pair.multiplier} ${currency.name}`;
  return pair.explicitMultiplier ? `${unit} — курс и кратность переданы явно` : `${unit} — курс передан явно`;
}
