import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { ownStrings } from "../src/own-text.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const heapMb = () => {
  gc();
  gc();
  return process.memoryUsage().heapUsed / 1_048_576;
};

/** Имя длиннее 13 символов, вырезанное из нового текста на 8 МБ. */
const cut = (i: number) => {
  const text = `Catalog_Контрагенты_${i} ${"ы".repeat(4_000_000)}`;
  return { sets: [{ name: text.slice(0, text.indexOf(" ")), size: i }] };
};

describe("имена, вырезанные из большого текста", () => {
  it("не держат сам текст в памяти", () => {
    const before = heapMb();
    const kept = Array.from({ length: 6 }, (_, i) => ownStrings(cut(i)));
    expect(heapMb() - before).toBeLessThan(8); // шесть текстов — 46 МБ
    expect(kept[5]).toEqual({ sets: [{ name: "Catalog_Контрагенты_5", size: 5 }] });
  });

  it("значения не меняются", () => {
    const doc = { a: "Ә — 1С", b: [{ c: "Ә — 1С", d: null, e: 5, f: true }], g: undefined };
    expect(ownStrings(structuredClone(doc))).toEqual(doc);
    expect(ownStrings("текст")).toBe("текст");
    expect(ownStrings(null)).toBeNull();
  });
});
