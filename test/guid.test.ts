import { expect, it } from "vitest";
import { guidValue, sameRef } from "../src/odata/guid.js";
import { odataGuid } from "../src/odata/query.js";
import { commandDifferences, verifyCreated } from "../src/odata/write-verification.js";
import { id } from "./support/fake-1c.js";

const ref = id(31).replace(/^0{8}/, "abcdefab");
const upper = ref.toUpperCase();
it.each([upper, "{" + upper + "}", "guid'" + upper + "'", "GUID'{" + upper + "}'", "(" + upper + ")"])(
  "сверяет реквизит и строки одного объекта при записи ссылки %s",
  (value) => {
    expect(sameRef(value, ref)).toBe(true);
    expect(sameRef(value, id(30))).toBe(false);
    expect(odataGuid(value)).toBe(odataGuid(ref));
    const command = { Контрагент_Key: ref, Услуги: [{ LineNumber: 1, Номенклатура_Key: ref }] };
    const saved = {
      Ref_Key: value,
      Контрагент_Key: value,
      Услуги: [{ LineNumber: 1, Номенклатура_Key: value }],
    };
    expect(() => verifyCreated("Document_Test", ref, command, saved)).not.toThrow();
    expect(commandDifferences("Document_Test", command, { ...saved, Контрагент_Key: id(32) })).toEqual([
      "Контрагент_Key",
    ]);
  },
);
it("не считает произвольные коды или неполные литералы одинаковыми ссылками", () => {
  expect(sameRef("X", "x")).toBe(false);
  expect(guidValue("guid'" + ref)).toBeUndefined();
  expect(guidValue("{" + ref)).toBeUndefined();
  expect(guidValue(ref + "extra")).toBeUndefined();
});
