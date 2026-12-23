import { expect, it } from "vitest";
import { EMPTY_GUID } from "../src/odata/guid.js";
import {
  commandDifferences,
  verifyCreated,
  WriteReview,
  type StoredValue,
} from "../src/odata/write-verification.js";
import { id } from "./support/fake-1c.js";

const ref = id(161);
const payment = "Document_ПлатежноеПоручениеВходящее";
const header = {
  СуммаДокумента: 4555,
  ДоговорКонтрагента_Key: id(162),
  СчетУчетаРасчетовСКонтрагентомБУ_Key: id(163),
  СчетУчетаРасчетовСКонтрагентомНУ_Key: id(164),
  СтатьяДвиженияДенежныхСредств_Key: id(165),
  Подразделение_Key: id(166),
};
const line = {
  Ref_Key: ref,
  LineNumber: "1",
  СуммаПлатежа: "0.00",
  СуммаВзаиморасчетов: 0,
  СуммаНДС: "0",
  КратностьВзаиморасчетов: "1.000",
  КратностьПлатежа: 0,
  ДоговорКонтрагента_Key: "{" + header.ДоговорКонтрагента_Key + "}",
  СчетУчетаРасчетов_Key: header.СчетУчетаРасчетовСКонтрагентомБУ_Key,
  СтатьяДДС_Key: header.СтатьяДвиженияДенежныхСредств_Key,
  Подразделение_Key: header.Подразделение_Key,
  СтавкаНДС_Key: EMPTY_GUID,
  СчетНаОплату_Key: "StandardODATA.Undefined",
  Сделка: "",
  Сделка_Type: "StandardODATA.Undefined",
};
const saved = (rows: unknown[]) => ({ ...header, Ref_Key: ref, РасшифровкаПлатежа: rows });

it.each([payment, "Document_ПлатежноеПоручениеИсходящее", "Document_ПлатежныйОрдерСписаниеДенежныхСредств"])(
  "%s допускает одну автоматически добавленную нулевую строку со ссылками из шапки",
  (set) => expect(verifyCreated(set, ref, header, saved([line])).ok).toBe(true),
);

const vatKeys = ["СтавкаНДС_Key", "СтавкаНалогаНДС_Key"];
const { СтавкаНДС_Key: emptyVat, ...lineWithoutVat } = line;
const vatRef = id(170);

it.each(vatKeys)("допускает выбранную 1С ставку %s только в нулевой строке с верными ссылками", (key) => {
  const row = { ...lineWithoutVat, [key]: vatRef };
  expect(verifyCreated(payment, ref, header, saved([row])).ok).toBe(true);
  for (const change of [{ СуммаНДС: "0.01" }, { СтатьяДДС_Key: id(171) }, { [key]: "Без НДС" }]) {
    expect(() => verifyCreated(payment, ref, header, saved([{ ...row, ...change }]))).toThrow(WriteReview);
  }
});

it.each(vatKeys)("сверяет переданную в шапке %s с обоими именами ставки в строке", (headerKey) => {
  const command = { ...header, [headerKey]: vatRef };
  const check = (row: Record<string, unknown>) =>
    verifyCreated(payment, ref, command, { ...saved([row]), ...command });
  expect(() => check(lineWithoutVat)).toThrow(WriteReview);
  for (const rowKey of vatKeys) {
    expect(check({ ...lineWithoutVat, [rowKey]: "{" + vatRef + "}" }).ok).toBe(true);
    for (const value of [id(171), emptyVat, "StandardODATA.Undefined"])
      expect(() => check({ ...lineWithoutVat, [rowKey]: value })).toThrow(WriteReview);
    const cleared = { ...header, [headerKey]: null };
    expect(() =>
      verifyCreated(payment, ref, cleared, {
        ...saved([{ ...lineWithoutVat, [rowKey]: vatRef }]),
        ...cleared,
      }),
    ).toThrow(WriteReview);
  }
});

it.each([
  { СуммаПлатежа: 10 },
  { СуммаВзаиморасчетов: -1 },
  { СуммаНДС: "0.0001" },
  { СуммаКомиссии: 1 },
  { КратностьВзаиморасчетов: 10 },
  { СуммаПлатежа: null },
  { ДоговорКонтрагента_Key: header.Подразделение_Key },
  { НоваяАналитика_Key: id(167) },
  { СчетУчетаРасчетов_Key: header.СчетУчетаРасчетовСКонтрагентомНУ_Key },
  { Сделка: id(168), Сделка_Type: "StandardODATA.Document_Заказ" },
  { LineNumber: 2 },
  { Ref_Key: id(169) },
])("сохраняет конфликт для строки с изменением %j", (change) => {
  expect(() => verifyCreated(payment, ref, header, saved([{ ...line, ...change }]))).toThrow(
    expect.objectContaining({
      report: expect.objectContaining({ differingFields: ["РасшифровкаПлатежа"], actualValues: {} }),
    }),
  );
});

it("проверяет явно отправленную пустую таблицу, несколько строк и другие табличные части", () => {
  expect(() => verifyCreated(payment, ref, { ...header, РасшифровкаПлатежа: [] }, saved([line]))).toThrow(
    WriteReview,
  );
  expect(() => verifyCreated(payment, ref, header, saved([line, line]))).toThrow(WriteReview);
  expect(() => verifyCreated(payment, ref, header, { ...saved([]), Услуги: [line] })).toThrow(WriteReview);
});

it("усечённый 1С входящий номер и округлённая цена — тот же документ, другие значения остаются расхождением", () => {
  const set = "Document_ПоступлениеТоваровУслуг";
  const command = {
    СуммаДокумента: 1252.09,
    СуммаВключаетНДС: true,
    НомерВходящегоДокумента: "AKT-000140000002-261104-45",
    Услуги: [
      { LineNumber: 1, Содержание: "Аренда", Цена: 40.1875, Сумма: 401.88 },
      { LineNumber: 2, Содержание: "Связь", Цена: 425.105, Сумма: 850.21 },
    ],
  };
  const actual = (change: object = {}, row: object = {}) => ({
    Ref_Key: ref,
    СуммаДокумента: 1252.09,
    СуммаВключаетНДС: true,
    НомерВходящегоДокумента: "AKT-000140000002-261104-4",
    Услуги: [
      { LineNumber: "2", Содержание: "Связь", Цена: 425.11, Сумма: 850.21 },
      { LineNumber: "1", Содержание: "Аренда ", Цена: 40.19, Сумма: 401.88, ...row },
    ],
    ...change,
  });
  expect(verifyCreated(set, ref, command, actual()).ok).toBe(true);
  const stored: StoredValue[] = [];
  expect(commandDifferences(set, command, actual(), undefined, undefined, command, stored)).toEqual([]);
  expect(stored.map((v) => v.field)).toEqual([
    "НомерВходящегоДокумента",
    "Услуги[1].Содержание",
    "Услуги[1].Цена",
    "Услуги[2].Цена",
  ]);
  for (const [change, row, field] of [
    [{ НомерВходящегоДокумента: "AKT-000140000002-261104-9" }, {}, "НомерВходящегоДокумента"],
    [{ НомерВходящегоДокумента: "AKT" }, {}, "НомерВходящегоДокумента"],
    [{ НомерВходящегоДокумента: "" }, {}, "НомерВходящегоДокумента"],
    [{}, { Цена: 40.2 }, "Услуги[1].Цена"],
    [{}, { Цена: 40 }, "Услуги[1].Цена"],
    [{}, { Сумма: 401.89 }, "Услуги[1].Сумма"],
  ] as const)
    expect(commandDifferences(set, command, actual(change, row))).toEqual([field]);
});

it("возвращает реквизиты созданного документа и фактические скаляры при другом содержании", () => {
  const full = "ACT-123456789012345678901234567890";
  const short = full.slice(0, 25);
  const date = "2026-12-18T14:30:00";
  const command = { НомерВходящегоДокумента: full, Комментарий: "Акт", Услуги: [{ Содержание: "Аренда" }] };
  const actual = {
    Ref_Key: ref,
    Date: date,
    Number: "000141",
    Code: "42",
    Posted: false,
    НомерВходящегоДокумента: short,
    Комментарий: null,
    Услуги: [{ Содержание: "Услуга" }],
  };
  expect(() => verifyCreated("Document_ПоступлениеТоваровУслуг", ref, command, actual)).toThrow(
    expect.objectContaining({
      report: expect.objectContaining({
        outcome: "creation_conflict",
        ref,
        number: "000141",
        date,
        posted: false,
        differingFields: ["Комментарий", "Услуги[1].Содержание"],
        actualValues: { Комментарий: null },
      }),
    }),
  );
  expect(() =>
    verifyCreated("Catalog_Test", ref, { Description: full }, { Ref_Key: ref, Code: "42", Posted: "false" }),
  ).toThrow(
    expect.objectContaining({
      report: expect.objectContaining({ number: "42", posted: undefined, actualValues: {} }),
    }),
  );
});
