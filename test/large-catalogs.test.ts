import { describe, expect, it } from "vitest";
import { BUYER, UNIT, baseStore, fake1C, id, type Row } from "./support/fake-1c.js";

const catalog = "Catalog_Номенклатура";
const security = "Catalog_ЦенныеБумаги";
const invoice = {
  buyer: BUYER,
  date: "2026-10-08",
  lines: [{ name: "Кабель", kind: "goods", quantity: 1, price: 100 }],
};
const key = id(8000);
const item = (i: number, fields: Row = {}) => ({
  Ref_Key: id(i),
  Description: "Кабель " + i,
  Услуга: false,
  DeletionMark: false,
  БазоваяЕдиницаИзмерения_Key: UNIT,
  IsFolder: false,
  ...fields,
});
const many = (count = 1001) => Array.from({ length: count }, (_, i) => item(i + 2000));
const text = (result: { content: unknown }) => JSON.stringify(result.content);
function setup(rows: Row[]) {
  return fake1C({ store: { ...baseStore(), [catalog]: rows }, printOnCreate: false });
}
describe("Номенклатура за первой тысячей подсказок", () => {
  it.each(["Description", "НаименованиеПолное"])("сначала точное совпадение по %s", async (field) => {
    const f = setup([...many(), item(8000, { [field]: "КАБЕЛЬ" })]);
    const preview = await f.quick(invoice);
    expect(preview.structuredContent, text(preview)).toMatchObject({ ready: true, lines: [{ ref: key }] });
    const filter = f.gets
      .filter((p) => p.startsWith(catalog + "?"))
      .map((p) => decodeURIComponent(p))
      .find((p) => p.includes("Description eq"));
    expect(filter).toContain("НаименованиеПолное eq");
    expect(filter).not.toContain("substringof");
    const result = await f.quick({
      ...invoice,
      confirm: true,
      operationId: preview.structuredContent!.operationId,
    });
    expect(result.isError, text(result)).toBeFalsy();
    expect(f.posts.map((p) => p.set)).toEqual(["Document_СчетНаОплатуПокупателю"]);
  });

  it("сворачивает повторные пробелы для запроса и сравнения", async () => {
    const f = setup([...many(), item(8000, { Description: "Кабель питания" })]);
    const r = await f.quick({ ...invoice, lines: [{ ...invoice.lines[0], name: "  КАБЕЛЬ    питания  " }] });
    expect(r.structuredContent, text(r)).toMatchObject({ ready: true, lines: [{ ref: key }] });
  });

  it.each(["Кабель", "Кабина"])("больше 1000 подсказок для «%s» — согласованное создание", async (name) => {
    const f = setup(many());
    const args = { ...invoice, lines: [{ ...invoice.lines[0], name }] };
    const pre = await f.quick(args);
    expect(pre.structuredContent, text(pre)).toMatchObject({ ready: true, lines: [{ action: "создать" }] });
    expect(pre.structuredContent?.notes).toEqual(
      expect.arrayContaining([expect.stringMatching(/больше 1000.*неполный.*Точного совпадения/)]),
    );
    expect((await f.quick({ ...args, confirm: true })).isError).toBe(true);
    expect(f.posts).toHaveLength(0);
    const result = await f.quick({ ...args, confirm: true, operationId: pre.structuredContent!.operationId });
    expect(result.isError, text(result)).toBeFalsy();
    expect(f.posts.map((p) => p.set)).toEqual([catalog, "Document_СчетНаОплатуПокупателю"]);
  });

  it("на границе лимита подсказки полны, новое предупреждение требует новой карточки", async () => {
    const f = setup(many(1000));
    const args = { ...invoice, lines: [{ ...invoice.lines[0], createNew: true }] };
    const preview = await f.quick(args);
    expect(preview.structuredContent, text(preview)).toMatchObject({ ready: true });
    expect(text(preview)).not.toContain("Список похожих позиций неполный");
    f.store[catalog]!.push(item(7000));
    const result = await f.quick({
      ...args,
      confirm: true,
      operationId: preview.structuredContent!.operationId,
    });
    expect(result.isError, text(result)).toBe(true);
    expect(f.posts).toHaveLength(0);
  });

  it("точная позиция появилась после показа предупреждения — ни одного POST", async () => {
    const f = setup(many());
    const pre = await f.quick(invoice);
    expect(pre.structuredContent?.operationId).toBeTruthy();
    f.store[catalog]!.push(item(8000, { Description: "Кабель" }));
    const result = await f.quick({
      ...invoice,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    expect(result.isError, text(result)).toBe(true);
    expect(f.posts).toHaveLength(0);
  });
});

describe("Ценные бумаги при большом числе похожих названий", () => {
  const tool = "write.catalog.create_security";
  const args = { name: "Кабель", code: "A1" };
  const make = () => fake1C({ store: { ...baseStore(), [security]: many(201) } });
  it("подсказки ограничены, предупреждение входит в подтверждаемую карточку", async () => {
    const f = make();
    const preview = await f.call(tool, args);
    expect(text(preview)).toContain("Больше 200 похожих");
    expect((await f.call(tool, { ...args, confirm: true })).isError).toBe(true);
    expect(f.posts).toHaveLength(0);
    const saved = await f.call(tool, {
      ...args,
      confirm: true,
      operationId: preview.structuredContent!.operationId,
    });
    expect(saved.isError, text(saved)).toBeFalsy();
    expect(f.posts).toHaveLength(1);
  });
  it.each([{ Code: "A1" }, { Description: "КАБЕЛЬ" }])(
    "дубль %o найден после 201 похожей записи",
    async (fields) => {
      const f = make();
      f.store[security]!.push(item(8000, fields));
      const preview = await f.call(tool, args);
      expect(text(preview)).toContain("Дубль не создаём");
      expect(f.posts).toHaveLength(0);
    },
  );
});
