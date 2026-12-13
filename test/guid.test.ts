import { expect, it } from "vitest";
import { guidValue, sameRef } from "../src/odata/guid.js";
import { odataGuid } from "../src/odata/query.js";
import {
  commandDifferences,
  expectedFields,
  normalizeEntity,
  verifyCreated,
  verifyObservation,
} from "../src/odata/write-verification.js";
import { fake1C, id } from "./support/fake-1c.js";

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

const zero = "00000000-0000-0000-0000-000000000000";
const set = "Document_Test";
const commandWith = (value: string | null) => ({
  Склад_Key: value,
  Получатель: value,
  Получатель_Type: "StandardODATA.Catalog_Контрагенты",
  Услуги: [{ LineNumber: 1, Субконто1: value, Субконто1_Type: "StandardODATA.Undefined" }],
});

it.each([null, "", zero, "guid'" + zero + "'"])("сверяет пустые ссылки и составные значения %j", (sent) => {
  const command = commandWith(sent);
  for (const value of [null, "", zero]) {
    const actual = commandWith(value);
    expect(normalizeEntity(set, command)).toEqual(normalizeEntity(set, actual));
    expect(verifyCreated(set, ref, command, { ...actual, Ref_Key: ref }).ok).toBe(true);
    expect(
      verifyObservation(
        { DataVersion: "AAAAAAAAAAA=" },
        expectedFields(command),
        { ...actual, DataVersion: "AAAAAAAAAAE=" },
        true,
        {},
      ),
    ).toMatchObject({ outcome: "applied", reconciled: true });
  }
});

it("учитывает тип в метаданных даже без суффикса _Key и переданного _Type", async () => {
  const db = fake1C({
    entities: {
      [set]: {
        properties: [
          { name: "Склад", type: "Edm.Guid" },
          { name: "Владелец", type: "Edm.String" },
          { name: "Владелец_Type", type: "Edm.String" },
          { name: "Комментарий", type: "Edm.String" },
        ],
      },
    },
  });
  const meta = await db.conn.getMetadata();
  const sent = { Склад: null, Владелец: zero, Комментарий: null };
  const actual = { Склад: zero, Владелец: "", Комментарий: "" };
  expect(commandDifferences(set, sent, actual, meta)).toEqual(["Комментарий"]);
  expect(commandDifferences(set, actual, sent, meta)).toEqual(["Комментарий"]);
  expect(commandDifferences(set, { Комментарий: zero }, { Комментарий: "" }, meta)).toEqual(["Комментарий"]);
});

it.each([
  [zero, ""],
  ["", null],
  [null, zero],
])("сохраняет строковый вариант составного поля %j", (sent, saved) => {
  const command = (text: string | null) => ({
    Товары: [{ LineNumber: 1, Значение: text, Значение_Type: "Edm.String" }],
  });
  expect(commandDifferences(set, command(sent), command(saved))).toEqual(["Товары[1].Значение"]);
  expect(() => verifyCreated(set, ref, command(sent), { ...command(saved), Ref_Key: ref })).toThrow();
  expect(() =>
    verifyObservation(
      { DataVersion: "AAAAAAAAAAA=" },
      expectedFields(command(sent)),
      { ...command(saved), DataVersion: "AAAAAAAAAAE=" },
      true,
      {},
    ),
  ).toThrow();
});

it("учитывает Edm.Guid в старых отпечатках шапки и строк без суффикса _Key", async () => {
  const properties = [
    { name: "Склад", type: "Edm.Guid" },
    { name: "Комментарий", type: "Edm.String" },
  ];
  const db = fake1C({
    entities: {
      [set]: { properties: [...properties, { name: "Товары", type: "Collection(StandardODATA.Товар)" }] },
      Товар: { properties },
    },
  });
  const metadata = await db.conn.getMetadata();
  const old = expectedFields({ Склад: null, Товары: [{ Склад: null, Комментарий: null }] });
  const check = (text: string | null) =>
    verifyObservation(
      { DataVersion: "AAAAAAAAAAA=" },
      old,
      { Склад: "", Товары: [{ Склад: zero, Комментарий: text }], DataVersion: "AAAAAAAAAAE=" },
      true,
      { entitySet: set },
      { metadata },
    );
  expect(check(null)).toMatchObject({ outcome: "applied", reconciled: true });
  expect(() => check("")).toThrow();
});

it("пустота не скрывает исчезновение ссылки, смену типа или отсутствие поля", () => {
  const sent = { ...commandWith(null), Получатель: ref };
  const saved = { ...commandWith(""), Получатель: ref };
  expect(commandDifferences(set, sent, { ...saved, Получатель: "" })).toEqual(["Получатель"]);
  expect(
    commandDifferences(set, sent, { ...saved, Получатель_Type: "StandardODATA.Catalog_Организации" }),
  ).toEqual(["Получатель_Type"]);
  expect(commandDifferences(set, sent, { ...saved, Склад_Key: ref })).toEqual(["Склад_Key"]);
  expect(
    commandDifferences(set, sent, {
      ...saved,
      Услуги: [{ LineNumber: 1, Субконто1: "", Субконто1_Type: "StandardODATA.Catalog_Склады" }],
    }),
  ).toEqual(["Услуги[1].Субконто1_Type"]);
  const missing: string[] = [];
  expect(commandDifferences(set, { Склад_Key: null }, {}, undefined, missing)).toEqual(["Склад_Key"]);
  expect(missing).toEqual(["Склад_Key"]);
});
