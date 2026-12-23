import { afterEach, describe, expect, it, vi } from "vitest";
import { hedged } from "../src/odata/hedge.js";

const wait = (ms: number, signal: AbortSignal, value: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(value), ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new DOMException("aborted", "AbortError"));
    });
  });

afterEach(() => vi.useRealTimers());

describe("запасной запрос на чтение", () => {
  it("быстрый ответ — один запрос", async () => {
    const start = vi.fn((s: AbortSignal) => wait(1, s, "a"));
    expect(await hedged(start, 50)).toBe("a");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("тишина — второй запрос, первый ответ берётся, молчащий отменяется", async () => {
    const signals: AbortSignal[] = [];
    const hedge = vi.fn();
    const start = vi.fn((s: AbortSignal) => {
      signals.push(s);
      return wait(signals.length === 1 ? 5_000 : 5, s, `запрос ${signals.length}`);
    });
    expect(await hedged(start, 20, undefined, hedge)).toBe("запрос 2");
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    expect(hedge).toHaveBeenCalledTimes(1);
  });

  it("первый всё же ответил раньше запасного — берётся он", async () => {
    const start = vi.fn((s: AbortSignal) =>
      wait(start.mock.calls.length === 1 ? 40 : 5_000, s, String(start.mock.calls.length)),
    );
    expect(await hedged(start, 20)).toBe("1");
  });

  it("ошибка до срока возвращается сразу, без второго запроса", async () => {
    const start = vi.fn(async () => {
      throw new Error("503");
    });
    await expect(hedged(start, 50)).rejects.toThrow("503");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("ошибка одного после срока не отменяет другой; обе — первая ошибка", async () => {
    let n = 0;
    expect(
      await hedged((s) => (++n === 1 ? wait(60, s, "первый") : Promise.reject(new Error("обрыв"))), 20),
    ).toBe("первый");
    n = 0;
    const fail = (): Promise<string> =>
      new Promise((_, reject) => setTimeout(() => reject(new Error(`ошибка ${++n}`)), n ? 5 : 40));
    await expect(hedged(fail, 10)).rejects.toThrow("ошибка");
  });

  it("общий срок отменяет оба запроса", async () => {
    const outer = new AbortController();
    const signals: AbortSignal[] = [];
    const run = hedged(
      (s) => {
        signals.push(s);
        return wait(5_000, s, "x");
      },
      10,
      outer.signal,
    );
    setTimeout(() => outer.abort(), 40);
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  });
});
