/**
 * Сравнение имён объектов, полей и параметров: без регистра, «ё» и пробелов; похожесть для нечёткого исправления.
 * Общий модуль для каталога алиасов EntitySet (resource-names.ts), грамматики параметров и реестра REST.
 */

/** Ключ сравнения: без регистра, «ё» → «е», без пробелов. */
export const nameKey = (name: string): string =>
  name.trim().toLowerCase().replace(/ё/g, "е").replace(/\s+/g, "");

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
