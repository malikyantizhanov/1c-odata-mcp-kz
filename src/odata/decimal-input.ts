import { minorUnits } from "./document-totals.js";

/** A number supplied as text may use either decimal separator, never a guessed thousands convention. */
export function numeric(v: unknown): number | undefined {
  if (typeof v === "number")
    return Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER ? v : undefined;
  if (typeof v !== "string") return;
  const t = v.trim();
  if (!/^[+-]?(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:[.,]\d+)?$/.test(t)) return;
  const plain = t.replace(/[ \u00a0\u202f]/g, "").replace(",", ".");
  const n = Number(plain);
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) return;
  const significant = plain.replace(/^[+-]/, "").replace(".", "").replace(/^0+/, "").replace(/0+$/, "");
  if (significant.length > 15 && String(n) !== plain) return;
  if (!n && /[1-9]/.test(plain)) return;
  return n;
}

/** Convert the exact decimal product to minor units. Binary floats must not decide a half-cent. */
export function productCents(quantity: unknown, price: unknown): bigint | undefined {
  const parts = (input: unknown) => {
    const n = numeric(input);
    if (n === undefined) return;
    const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(n));
    if (!m) return;
    const fraction = m[3] ?? "";
    return { units: BigInt(m[1]! + m[2]! + fraction), scale: fraction.length - Number(m[4] ?? 0) };
  };
  const q = parts(quantity),
    p = parts(price);
  if (!q || !p) return;
  const numerator = q.units * p.units;
  const digits = q.scale + p.scale - 2;
  if (digits <= 0) return numerator * 10n ** BigInt(-digits);
  const divisor = 10n ** BigInt(digits);
  const total = ((numerator < 0n ? -numerator : numerator) + divisor / 2n) / divisor;
  return numerator < 0n ? -total : total;
}

export function decimalAmount(cents: bigint | undefined) {
  if (cents === undefined) return;
  const n = Number(cents) / 100;
  return Number.isSafeInteger(Number(cents)) && minorUnits(n) === cents ? n : undefined;
}
