import { describe, it, expect } from "vitest";
import { rowsSum, sectionRows } from "../src/tools/write.js";

/** Строка документа, какой её отдаёт 1С: с уже посчитанным налогом. */
const sourceRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  LineNumber: 1,
  Номенклатура_Key: "nom-1",
  Количество: 2,
  Цена: 100,
  Сумма: 200,
  СтавкаНДС_Key: "vat-16",
  СуммаНДС: 27.59,
  ...over,
});

describe("sectionRows", () => {
  it("отдаёт строки заполненной табличной части", () => {
    const doc = { Товары: [sourceRow()], Услуги: [] };
    expect(sectionRows(doc, "Товары")).toHaveLength(1);
  });

  it("пустая или отсутствующая ТЧ — пустой массив, а не падение", () => {
    expect(sectionRows({}, "Услуги")).toEqual([]);
    expect(sectionRows({ Услуги: [] }, "Услуги")).toEqual([]);
  });
});

describe("rowsSum", () => {
  it("складывает «Сумму» строк с округлением до тиынов", () => {
    const rows = [{ Сумма: 10.005 }, { Сумма: 20.005 }];
    expect(rowsSum(rows)).toBe(30.01);
  });

  it("строки без «Суммы» считаются нулевыми", () => {
    expect(rowsSum([{ Сумма: 100 }, {}])).toBe(100);
  });

  it("суммы строками (OData отдаёт и так) тоже складываются", () => {
    expect(rowsSum([{ Сумма: "150.50" }, { Сумма: 49.5 }])).toBe(200);
  });

  it("пустая ТЧ даёт ноль — вторая часть смешанного документа ничего не добавит", () => {
    expect(rowsSum([])).toBe(0);
  });
});
