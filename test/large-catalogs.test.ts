import { describe, expect, it } from "vitest";
import { withDefaultContract } from "../src/tools/write.js";
import { BUYER, ORG, UNIT, baseStore, fake1C, id, type Row } from "./support/fake-1c.js";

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

  it("не выбирает позицию автоматически из неполных подсказок", async () => {
    const f = setup([item(1500, { Description: " Кабель " }), ...many()]);
    const preview = await f.quick(invoice);
    expect(preview.structuredContent, text(preview)).toMatchObject({ ready: false });
    expect(text(preview)).toContain(id(1500));
    expect(f.posts).toHaveLength(0);
  });

  it("применяет правила normName к точному запросу по полному названию", async () => {
    const name = "Кабель «Ёлка»";
    const f = setup([...many(), item(8000, { НаименованиеПолное: 'Кабель "елка"' })]);
    const r = await f.quick({ ...invoice, lines: [{ ...invoice.lines[0], name }] });
    expect(r.structuredContent, text(r)).toMatchObject({ ready: true, lines: [{ ref: key }] });
  });

  it("длинное точное наименование не превышает предел адреса 1С при проверке двух полей", async () => {
    const name = "Кабель " + "а".repeat(493);
    const f = setup([item(8000, { Description: name, НаименованиеПолное: name })]);
    const r = await f.quick({ ...invoice, lines: [{ ...invoice.lines[0], name }] });
    expect(r.structuredContent, text(r)).toMatchObject({ ready: true, lines: [{ ref: key }] });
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

  it("быстрая реализация показывает неполноту подсказок и при явном создании услуги", async () => {
    const sale = "Document_РеализацияТоваровУслуг";
    const tool = "write.sales.quick_sale";
    const f = fake1C({ store: { ...baseStore(), [catalog]: many(), [sale]: [] }, printOnCreate: false });
    const args = { ...invoice, lines: [{ ...invoice.lines[0], kind: "service", createNew: true }] };
    const preview = await f.call(tool, args);
    expect(preview.structuredContent, text(preview)).toMatchObject({ ready: true });
    expect(text(preview)).toContain("Список похожих позиций неполный");
    const saved = await f.call(tool, {
      ...args,
      confirm: true,
      operationId: preview.structuredContent!.operationId,
    });
    expect(saved.isError, text(saved)).toBeFalsy();
    expect(f.posts.map((p) => p.set)).toEqual([catalog, sale]);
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

describe.each(["quick_sale", "quick_invoice"])("Повтор новой услуги в %s", (suffix) => {
  it("одна карточка и две разные строки с общей ссылкой, в том числе при повторе", async () => {
    const f = fake1C({
      store: { ...baseStore(), [catalog]: [], Document_РеализацияТоваровУслуг: [] },
      printOnCreate: false,
    });
    const tool = "write.sales." + suffix;
    const args = {
      ...invoice,
      lines: [
        { name: "Настройка «Ёлка»", price: 100, quantity: 1, kind: "service" },
        { name: 'настройка   "елка"', price: 500, quantity: 2, kind: "service" },
      ],
    };
    const pre = await f.call(tool, args);
    expect(pre.structuredContent, text(pre)).toMatchObject({ ready: true });
    expect(pre.structuredContent!.willCreate).toHaveLength(2);
    const button = { ...args, confirm: true, operationId: pre.structuredContent!.operationId };
    const saved = await f.call(tool, button);
    expect(saved.structuredContent, text(saved)).toMatchObject({ created: true });
    expect((await f.call(tool, button)).isError).toBeFalsy();
    expect(f.posts).toHaveLength(2);
    const ref = f.posts[0]!.body.Ref_Key;
    expect(f.posts[0]!.set).toBe(catalog);
    expect(ref).toBeTruthy();
    expect(f.posts[1]!.body.Услуги).toMatchObject([
      { Номенклатура_Key: ref, Цена: 100, Количество: 1 },
      { Номенклатура_Key: ref, Цена: 500, Количество: 2 },
    ]);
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

describe("Договоры контрагента за прежним пределом в 100 записей", () => {
  const contracts = "Catalog_ДоговорыКонтрагентов";
  function setupContracts() {
    const store = baseStore();
    const base = store[contracts]![0]!;
    store[contracts] = Array.from({ length: 101 }, (_, i) => ({
      ...base,
      Ref_Key: id(5000 + i),
      Description: "Условия " + i,
      НомерДоговора: String(i),
      ДатаДоговора: "2026-01-01T00:00:00",
    }));
    store[contracts]![100] = {
      ...base,
      Ref_Key: key,
      Description: "Особые условия",
      НомерДоговора: "201",
      ДатаДоговора: "2026-04-20T09:00:00",
    };
    store.Document_РеализацияТоваровУслуг = [];
    const f = fake1C({ store, printOnCreate: false });
    f.conn.behavior.maxRows = 100;
    return f;
  }
  const args = { ...invoice, lines: [{ ref: id(11), kind: "service", price: 100, quantity: 1 }] };
  it.each([
    [key, "Ref_Key eq"],
    ["№ 201", "НомерДоговора eq"],
    ["Особые условия", "Description eq"],
    ["20.04.2026", "ДатаДоговора ge"],
    ["№ 201 от 2026-04-20", "ДатаДоговора le"],
  ])("ищет %s одним отбором владельца по ключу", async (contract, condition) => {
    const f = setupContracts();
    const preview = await f.quick({ ...args, contract });
    expect(preview.structuredContent, text(preview)).toMatchObject({ ready: true, contract: { ref: key } });
    const queries = f.gets
      .filter((p) => p.startsWith(contracts + "?"))
      .map((p) => decodeURIComponent(p))
      .filter((p) => p.includes("Owner_Key eq"));
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain(condition);
    expect(queries[0]).toContain("Организация_Key eq");
  });
  it.each(["quick_sale", "quick_invoice"])(
    "%s выбирает реквизиты договора, даже если у основного совпало название",
    async (suffix) => {
      const f = setupContracts();
      const stale = f.store[contracts]![0]!;
      const contract = "№ 201 от 20.04.2026";
      stale.Description = contract;
      f.store.Catalog_Контрагенты![0]!.ОсновнойДоговорКонтрагента_Key = stale.Ref_Key;
      const tool = "write.sales." + suffix;
      const pre = await f.call(tool, { ...args, contract });
      expect(pre.structuredContent, text(pre)).toMatchObject({ ready: true, contract: { ref: key } });
      const saved = await f.call(tool, {
        ...args,
        contract,
        confirm: true,
        operationId: pre.structuredContent!.operationId,
      });
      expect(saved.isError, text(saved)).toBeFalsy();
      expect(f.posts[0]!.body.ДоговорКонтрагента_Key).toBe(key);
    },
  );

  it("обычный документ подбирает договор по номеру за первой сотней", async () => {
    const f = setupContracts();
    const result = await withDefaultContract(f.conn, "Document_РеализацияТоваровУслуг", {
      Контрагент_Key: BUYER,
      Организация_Key: ORG,
      ДоговорКонтрагента_Key: "№ 201",
      Date: "2026-10-08T10:00:00",
    });
    expect(result.payload.ДоговорКонтрагента_Key).toBe(key);
    const queries = f.gets.filter((p) => p.startsWith(contracts + "?"));
    expect(queries).toHaveLength(1);
    expect(decodeURIComponent(queries[0]!)).toContain("НомерДоговора eq");
  });

  it("для автоматического выбора видит последний договор, подтверждение не создаёт нового", async () => {
    const f = setupContracts();
    const preview = await f.quick(args);
    expect(preview.structuredContent, text(preview)).toMatchObject({ ready: true, contract: { ref: key } });
    const saved = await f.quick({
      ...args,
      confirm: true,
      operationId: preview.structuredContent!.operationId,
    });
    expect(saved.isError, text(saved)).toBeFalsy();
    expect(f.posts.map((p) => p.set)).toEqual(["Document_СчетНаОплатуПокупателю"]);
    expect(f.posts[0]!.body.ДоговорКонтрагента_Key).toBe(key);
  });
});
