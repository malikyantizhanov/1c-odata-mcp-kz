import { pointer, type Issue, type Row } from "./document-fields.js";
import { FX_MULTIPLIER_MAX, FX_RATE_MAX } from "../../tools/fx-explicit-rate.js";

const RATE_KEYS = ["rate", "КурсВзаиморасчетов", "exchangeRate"] as const;
const MULT_KEYS = ["multiplier", "КратностьВзаиморасчетов", "rateMultiplicity"] as const;
const ALL_FX_KEYS = new Set<string>([...RATE_KEYS, ...MULT_KEYS]);
const CONTAINERS = ["fields", "header", "attributes"] as const;

const isEmpty = (v: unknown): boolean => v === undefined || v === null || v === "";

const isValidRate = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v <= FX_RATE_MAX;

const isValidMult = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 1 && v <= FX_MULTIPLIER_MAX;

type Hit = { path: string; value: unknown };

const collect = (draft: Row, keys: readonly string[]): Hit[] => {
  const hits: Hit[] = [];
  for (const key of keys) {
    const root = (draft as Row)[key];
    if (!isEmpty(root)) hits.push({ path: "/draft/" + pointer(key), value: root });
    for (const container of CONTAINERS) {
      const scope = draft[container];
      if (!scope || typeof scope !== "object" || Array.isArray(scope)) continue;
      const v = (scope as Row)[key];
      if (!isEmpty(v))
        hits.push({
          path: "/draft/" + container + "/" + pointer(key),
          value: v,
        });
    }
  }
  return hits;
};

const stripFxKeys = (draft: Row): Row => {
  const next: Row = { ...draft };
  for (const key of ALL_FX_KEYS) delete next[key];
  for (const container of CONTAINERS) {
    const scope = next[container];
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) continue;
    const cleaned = { ...(scope as Row) };
    let changed = false;
    for (const key of ALL_FX_KEYS)
      if (Object.hasOwn(cleaned, key)) {
        delete cleaned[key];
        changed = true;
      }
    if (changed) next[container] = cleaned;
  }
  return next;
};

/**
 * Детерминированный разбор синонимов курса/кратности для quick-sale и quick-invoice.
 * Вызывать до любой валидации и типизации: канонический контракт — rate/multiplier.
 * Поддержанные синонимы: КурсВзаиморасчетов/КратностьВзаиморасчетов (1С) и
 * exchangeRate/rateMultiplicity (legacy). Только эти два поля, только эти два сценария.
 * Дубликаты с разными значениями, нечисловые значения, rate/multiplier вне контракта
 * и кратность без курса — блокирующая проблема, а не тихий пропуск или перезапись.
 * Отсутствующая пара молча к 1/1 не подменяется — значение просто остаётся незаданным.
 */
export function normalizeQuickFxDraft(
  draft: Row,
  workflow: string | undefined,
): { draft: Row; issues: Issue[] } {
  if (workflow !== "quick-sale" && workflow !== "quick-invoice") return { draft, issues: [] };
  const rateHits = collect(draft, RATE_KEYS);
  const multHits = collect(draft, MULT_KEYS);
  if (!rateHits.length && !multHits.length) return { draft, issues: [] };

  const issues: Issue[] = [];
  let rate: number | undefined;
  let mult: number | undefined;

  if (rateHits.length) {
    const bad = rateHits.find((h) => !isValidRate(h.value));
    if (bad) {
      issues.push({
        path: "/draft/rate",
        code: "invalid_type",
        message:
          "Передайте курс взаиморасчётов числом: тенге за единицу валюты " +
          "(например 455.5), без нуля и текста.",
        expected: "number",
      });
    } else {
      const values = rateHits.map((h) => h.value as number);
      if (!values.every((v) => v === values[0])) {
        issues.push({
          path: "/draft/rate",
          code: "conflict",
          message:
            "Курс взаиморасчётов передан несколько раз с разными значениями. " +
            "Оставьте одно значение в поле rate.",
        });
      } else rate = values[0];
    }
  }

  if (multHits.length) {
    const bad = multHits.find((h) => !isValidMult(h.value));
    if (bad) {
      issues.push({
        path: "/draft/multiplier",
        code: "invalid_type",
        message:
          "Передайте кратность взаиморасчётов целым положительным числом " +
          "(как Кратность в регистре «Курсы валют»: 1, 10, 100).",
        expected: "integer",
      });
    } else {
      const values = multHits.map((h) => h.value as number);
      if (!values.every((v) => v === values[0])) {
        issues.push({
          path: "/draft/multiplier",
          code: "conflict",
          message:
            "Кратность взаиморасчётов передана несколько раз с разными значениями. " +
            "Оставьте одно значение в поле multiplier.",
        });
      } else mult = values[0];
    }
  }

  // Кратность без курса домысливать нельзя — пара блокируется полем rate.
  if (!issues.length && mult !== undefined && rate === undefined && !rateHits.length) {
    issues.push({
      path: "/draft/rate",
      code: "conflict",
      message:
        "Кратность взаиморасчётов передана без курса: пару «курс + кратность» нельзя домысливать. " +
        "Передайте rate вместе с multiplier или уберите multiplier.",
    });
    mult = undefined;
  }

  if (issues.length) return { draft: stripFxKeys(draft), issues };

  let next = stripFxKeys(draft);
  if (rate !== undefined) next = { ...next, rate };
  if (mult !== undefined) next = { ...next, multiplier: mult };
  return { draft: next, issues };
}
