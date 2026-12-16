import { describe, expect, it, vi } from "vitest";
import { fromHttpStatus } from "../src/odata/errors.js";
import { buildQuery, contains, exactNameTerms } from "../src/odata/query.js";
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
  Code: String(i),
  НаименованиеПолное: "",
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
describe("Сравнение строк в БК КЗ", () => {
  const message = "Нельзя сравнивать поля неограниченной длины и поля несовместимых типов.";

  it.each([catalog, "Catalog_Контрагенты"])(
    "1С отклоняет всё условие с неограниченным полем в %s",
    async (set) => {
      const f = fake1C({ store: { ...baseStore(), [set]: [item(8000, { Description: "Кабель" })] } });
      const read = (filter: string) => f.conn.client.getCollection(set + buildQuery({ filter }));
      const short = "Description eq 'кабель'";
      expect((await read(short)).value).toHaveLength(1);
      await expect(read(short + " or НаименованиеПолное eq 'Кабель'")).rejects.toMatchObject({
        status: 500,
        message: expect.stringContaining(message),
      });
      expect(
        (await read(contains("НаименованиеПолное", "НаименованиеПолное eq 'Кабель'"))).value,
      ).toHaveLength(0);
    },
  );

  it("только стандартные короткие поля допускают eq, кавычки экранируются", () => {
    for (const field of ["Description", "Code", "Number"])
      expect(exactNameTerms(field, "O'K")[0]).toBe(field + " eq 'O''K'");
    for (const field of ["НаименованиеПолное", "Артикул", "Примечание"])
      expect(exactNameTerms(field, "O'K")[0]).toBe("substringof('O''K', " + field + ")");
  });

  it("отказ сравнения Description повторяет только чтение и сохраняет точный выбор", async () => {
    const f = setup([
      item(7000, { Description: "Кабель удлинённый" }),
      item(8000, { Description: "Кабель" }),
    ]);
    const body = JSON.stringify({
      "odata.error": {
        code: "-1",
        message: { value: message + " ( sourceAlias.Description ) = ( &fc_param1 )" },
      },
    });
    const error = fromHttpStatus(500, catalog, body);
    expect(error.retryable).toBe(false);
    f.failGetOn((path) =>
      path.startsWith(catalog + "?") && path.includes("Description eq") ? error : undefined,
    );
    const pre = await f.quick(invoice);
    expect(pre.structuredContent, text(pre)).toMatchObject({ ready: true, lines: [{ ref: key }] });
    const result = await f.quick({
      ...invoice,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    expect(result.isError, text(result)).toBeFalsy();
    expect(f.gets.some((q) => q.includes("substringof('Кабель', Description)"))).toBe(true);
    expect(f.posts.map((p) => p.set)).toEqual(["Document_СчетНаОплатуПокупателю"]);
  });

  it("при ошибке Code меняет только этот терм и сверяет код целиком", async () => {
    const f = fake1C({
      store: { ...baseStore(), [security]: [item(8000, { Code: "A10", НаименованиеПолное: "Облигация" })] },
    });
    const args = { name: "Акция", code: "A1" };
    f.failGetOn((q) =>
      q.includes("Code eq 'A1'")
        ? fromHttpStatus(500, security, message + " ( sourceAlias.Code )")
        : undefined,
    );
    const pre = await f.call("write.catalog.create_security", args);
    expect(pre.isError, text(pre)).toBeFalsy();
    const queries = f.gets.filter((p) => p.startsWith(security + "?"));
    expect(queries.some((q) => q.includes("Description eq") && q.includes("substringof('A1', Code)"))).toBe(
      true,
    );
    expect(queries.join(" ")).not.toContain("НаименованиеПолное eq");
    f.store[security]!.push(item(8001, { Code: "A1" }));
    const result = await f.call("write.catalog.create_security", {
      ...args,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    expect(text(result)).toContain("Дубль не создаём");
    expect(f.posts).toHaveLength(0);
  });

  it("другая ошибка 500 не разрешает создание и не меняет способ отбора", async () => {
    const f = setup([]);
    f.failGetOn((q) =>
      q.startsWith(catalog + "?") && q.includes("Description eq") ? fromHttpStatus(500, catalog) : undefined,
    );
    expect((await f.quick(invoice)).isError).toBe(true);
    expect(f.gets.filter((q) => q.startsWith(catalog + "?"))).toHaveLength(1);
    expect(f.posts).toHaveLength(0);
  });
});

describe("Номенклатура за первой тысячей подсказок", () => {
  it.each(["Description", "НаименованиеПолное"])("сначала точное совпадение по %s", async (field) => {
    const f = setup([...many(), item(8000, { [field]: "КАБЕЛЬ" })]);
    const preview = await f.quick(invoice);
    expect(preview.structuredContent, text(preview)).toMatchObject({ ready: true, lines: [{ ref: key }] });
    const filter = f.gets
      .filter((p) => p.startsWith(catalog + "?"))
      .map((p) => decodeURIComponent(p))
      .find((p) => p.includes("Description eq"));
    expect(filter).not.toContain("НаименованиеПолное eq");
    for (const name of ["Кабель", "кабель", "КАБЕЛЬ"])
      expect(filter).toContain("substringof('" + name + "', НаименованиеПолное)");
    const result = await f.quick({
      ...invoice,
      confirm: true,
      operationId: preview.structuredContent!.operationId,
    });
    expect(result.isError, text(result)).toBeFalsy();
    expect(f.posts.map((p) => p.set)).toEqual(["Document_СчетНаОплатуПокупателю"]);
  });

  it("вариант написания из полного списка требует явной ссылки", async () => {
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

  it.each(["quick_sale", "quick_invoice"])(
    "%s создаёт после проверки 1001 похожей позиции, не повторяя новую услугу",
    async (suffix) => {
      const f = fake1C({
        store: { ...baseStore(), [catalog]: many(), Document_РеализацияТоваровУслуг: [] },
        printOnCreate: false,
      });
      const line = { name: "Кабель", price: 100, quantity: 1, kind: "service", createNew: true };
      const tool = "write.sales." + suffix;
      const args = { ...invoice, lines: [line, { ...line, price: 500 }] };
      const pre = await f.call(tool, args);
      expect(pre.structuredContent, text(pre)).toMatchObject({ ready: true });
      expect(text(pre)).not.toContain("неполный");
      expect((await f.call(tool, { ...args, confirm: true })).isError).toBe(true);
      expect(f.posts).toHaveLength(0);
      const saved = await f.call(tool, {
        ...args,
        confirm: true,
        operationId: pre.structuredContent!.operationId,
      });
      expect(saved.isError, text(saved)).toBeFalsy();
      expect(f.posts.filter((p) => p.set === catalog)).toHaveLength(1);
      const refs = (f.posts.at(-1)!.body.Услуги as Row[]).map((row) => row.Номенклатура_Key);
      expect(refs).toEqual([f.posts[0]!.body.Ref_Key, f.posts[0]!.body.Ref_Key]);
    },
  );

  it.each([
    ["Кабель", "кАБеЛЬ"],
    ["Расчет", "Расчёт"],
    ["Кабель питания", "Кабель   питания"],
    ['Кабель "А"', "Кабель «А»"],
  ])("новое полное название за первой тысячей — %s", async (name, variant) => {
    const rows = many().map((r) => ({ ...r, Description: name + " " + r.Ref_Key }));
    const f = setup(rows);
    const args = { ...invoice, lines: [{ ...invoice.lines[0], name, createNew: true }] };
    const pre = await f.quick(args);
    expect(pre.structuredContent, text(pre)).toMatchObject({ ready: true });
    f.store[catalog]!.push(item(8000, { НаименованиеПолное: variant }));
    const saved = await f.quick({ ...args, confirm: true, operationId: pre.structuredContent!.operationId });
    expect(saved.isError, text(saved)).toBe(true);
    expect(f.posts).toHaveLength(0);
  });

  it("проверяет обе ссылки одного вида, даже если вторая за пределами десяти вариантов", async () => {
    const f = setup(
      Array.from({ length: 11 }, (_, i) =>
        item(2000 + i, { НаименованиеПолное: "Кабель  питания", Услуга: i > 0 && i < 10 }),
      ),
    );
    f.conn.behavior.maxRows = 1;
    f.conn.behavior.pageSize = 2;
    const r = await f.quick({ ...invoice, lines: [{ ...invoice.lines[0], name: "Кабель питания" }] });
    expect(r.structuredContent).toMatchObject({
      ready: false,
      choices: [{ options: [{ ref: id(2000) }, { ref: id(2010) }] }],
    });
  });

  it("кавычки вокруг слова не скрывают вторую ссылку, одиночный знак дюйма сохраняется", async () => {
    const f = setup([
      item(8000, { Description: "Экран дисплея" }),
      item(8001, { Description: "«Экран» дисплея" }),
      item(8002, { Description: 'Экран 10"' }),
    ]);
    const args = (name: string) => ({ ...invoice, lines: [{ ...invoice.lines[0], name }] });
    const pre = await f.quick(args("Экран дисплея"));
    expect(pre.structuredContent, text(pre)).toMatchObject({
      ready: false,
      choices: [{ options: [{ ref: id(8000) }, { ref: id(8001) }] }],
    });
    const other = await f.quick({
      ...invoice,
      lines: [{ ...invoice.lines[0], name: "Экран 10", createNew: true }],
    });
    expect(other.structuredContent).toMatchObject({ ready: true, lines: [{ action: "создать" }] });
  });

  it("при смене кавычек между частями быстрого запроса итоговое чтение находит полное название", async () => {
    const name = "Услуга «" + "сопровождение ".repeat(30) + "системы»";
    const f = setup([]);
    const args = { ...invoice, lines: [{ ...invoice.lines[0], name }] };
    const pre = await f.quick(args);
    expect(pre.structuredContent?.ready).toBe(true);
    const hit: Row = item(8000, { НаименованиеПолное: name.replace(/[«»]/g, '"') });
    f.store[catalog]!.push(hit);
    const request = vi.mocked(f.conn.client.request);
    const send = request.getMockImplementation()!;
    let changed = false;
    request.mockImplementation(async (...p) => {
      const result = await send(...p);
      const q = decodeURIComponent(p[0]);
      if (!changed && q.includes("substringof('" + name + "', НаименованиеПолное)")) {
        expect(q).not.toContain("substringof('" + String(hit.НаименованиеПолное) + "', НаименованиеПолное)");
        hit.НаименованиеПолное = name;
        changed = true;
      }
      return result;
    });
    const saved = await f.quick({ ...args, operationId: pre.structuredContent!.operationId, confirm: true });
    expect(changed).toBe(true);
    expect(saved.isError).toBe(true);
    expect(f.posts).toHaveLength(0);
  });

  it("20 000 кандидатов проверены полностью, ещё один до подтверждения останавливает запись", async () => {
    const f = setup(many(20_000));
    f.conn.behavior.pageSize = 5000;
    f.conn.behavior.maxRows = 10;
    const args = { ...invoice, lines: [{ ...invoice.lines[0], createNew: true }] };
    const pre = await f.quick(args);
    expect(pre.structuredContent, text(pre)).toMatchObject({ ready: true });
    f.store[catalog]!.push(item(30000));
    const saved = await f.quick({ ...args, operationId: pre.structuredContent!.operationId, confirm: true });
    expect(saved.isError).toBe(true);
    expect(text(saved)).toMatch(/Проверка дублей неполная.*20000/);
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
    const checks = () =>
      f.gets.filter((q) => q.startsWith(catalog + "?") && decodeURIComponent(q).includes("Description eq"));
    expect(checks()).toHaveLength(1);
    const button = { ...args, confirm: true, operationId: pre.structuredContent!.operationId };
    const saved = await f.call(tool, button);
    expect(saved.structuredContent, text(saved)).toMatchObject({ created: true });
    expect((await f.call(tool, button)).isError).toBeFalsy();
    expect(checks()).toHaveLength(2);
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
  const make = () => {
    const rows = many(201).map(({ Ref_Key, Code, Description, DeletionMark }) => ({
      Ref_Key,
      Code,
      Description,
      DeletionMark,
    }));
    return fake1C({ store: { ...baseStore(), [security]: rows } });
  };
  it("ограничиваются только варианты после полной проверки", async () => {
    const f = make();
    const preview = await f.call(tool, args);
    expect(text(preview)).not.toContain("неполный");
    expect(f.gets.filter((q) => q.startsWith(security + "?")).join(" ")).not.toContain("НаименованиеПолное");
    expect(text(preview)).toContain("Кабель 2009");
    expect(text(preview)).not.toContain("Кабель 2010");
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
  it("смена полного наименования после предпросмотра за первыми 200 подсказками", async () => {
    const name = 'Счет "А"';
    const rows = many(201).map((r) => ({
      ...r,
      Description: name + " " + r.Ref_Key,
      НаименованиеПолное: "",
    }));
    const f = fake1C({ store: { ...baseStore(), [security]: rows }, honorSelect: true });
    const pre = await f.call(tool, { name });
    expect(pre.isError, text(pre)).toBeFalsy();
    const filters = f.gets.filter((q) => q.startsWith(security + "?")).join(" ");
    expect(filters).toContain("substringof('" + name + "', НаименованиеПолное)");
    expect(filters).not.toContain("НаименованиеПолное eq");
    rows[200]!.НаименованиеПолное = " сЧЁт   «А» ";
    const saved = await f.call(tool, {
      name,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    expect(text(saved)).toContain("Дубль не создаём");
    expect(f.posts).toHaveLength(0);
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

describe("Создание по имени в справочнике", () => {
  it.each([
    ["write.catalog.create_nomenclature", catalog, { isService: true }, { Услуга: true }],
    ["write.counterparty.create_counterparty", "Catalog_Контрагенты", {}, {}],
    ["write.entity.create_folder", catalog, { entitySet: catalog }, { IsFolder: true }],
    [
      "write.counterparty.create_contact_person",
      "Catalog_КонтактныеЛица",
      { ownerRef: BUYER },
      {
        ОбъектВладелец: BUYER,
        ОбъектВладелец_Type: "StandardODATA.Catalog_Контрагенты",
      },
    ],
  ] as const)(
    "%s проверяет совпадения до записи, включая последнюю страницу",
    async (tool, set, input, fields) => {
      const rows = many(4).map((r) => ({ ...r, ...fields }));
      const f = fake1C({ store: { ...baseStore(), [set]: rows }, honorSelect: true });
      f.conn.behavior.pageSize = 2;
      const args = { name: 'Кабель "Е"', ...input };
      const pre = await f.call(tool, args);
      expect(pre.structuredContent?.operationId, text(pre)).toBeTruthy();
      const field = tool === "write.counterparty.create_counterparty" ? "НаименованиеПолное" : "Description";
      rows.push({ ...rows[0]!, Ref_Key: key, [field]: "каБель   «Ё»" });
      const saved = await f.call(tool, {
        ...args,
        operationId: pre.structuredContent!.operationId,
        confirm: true,
      });
      expect(text(saved)).toContain("Дубль не создаём");
      expect(f.posts).toHaveLength(0);
    },
  );

  it("явное создание сверяет оба названия и различает услугу и товар", async () => {
    const f = setup([item(8000, { НаименованиеПолное: "Расчёт   по договору" })]);
    const args = { name: "Расчет", fullName: "Расчет по договору" };
    const tool = "write.catalog.create_nomenclature";
    expect(text(await f.call(tool, args))).toContain("Дубль не создаём");
    const pre = await f.call(tool, { ...args, isService: true });
    expect(pre.isError, text(pre)).toBeFalsy();
  });

  it("одинаковые папки у разных родителей и контакты других владельцев не мешают", async () => {
    const name = "Тест";
    const f = fake1C({
      store: {
        ...baseStore(),
        [catalog]: [item(8000, { Description: name, IsFolder: true, Parent_Key: id(8001) })],
        Catalog_КонтактныеЛица: [
          {
            Ref_Key: key,
            Description: name,
            ОбъектВладелец: id(8001),
            ОбъектВладелец_Type: "StandardODATA.Catalog_Контрагенты",
          },
        ],
      },
    });
    const folder = await f.call("write.entity.create_folder", { entitySet: catalog, name });
    expect(folder.isError, text(folder)).toBeFalsy();
    const contact = await f.call("write.counterparty.create_contact_person", { name, ownerRef: BUYER });
    expect(contact.isError, text(contact)).toBeFalsy();
  });

  it("ошибка чтения страницы до POST останавливает запись", async () => {
    const f = setup([]);
    const tool = "write.catalog.create_nomenclature";
    const name = "Тест";
    const pre = await f.call(tool, { name });
    const request = vi.mocked(f.conn.client.request);
    const run = request.getMockImplementation()!;
    request.mockImplementation(async (...p) => {
      if (p[0].startsWith(catalog + "?") && decodeURIComponent(p[0]).includes("substringof"))
        throw new Error("offline");
      return run(...p);
    });
    const saved = await f.call(tool, {
      name,
      operationId: pre.structuredContent!.operationId,
      confirm: true,
    });
    expect(saved.isError).toBe(true);
    expect(saved.structuredContent?.unknown).not.toBe(true);
    expect(f.posts).toHaveLength(0);
  });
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
    ["№ 201", "substringof('201', НомерДоговора)"],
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
    expect(decodeURIComponent(queries[0]!)).toContain("substringof('201', НомерДоговора)");
  });

  // «Последний по дате» больше не подставляется (решение владельца «по договорам предлагай выбор») — без основного
  // договора план просит выбрать; основной договор за первой сотней находится и подставляется.
  it("основной договор за первой сотней подставляется, без основного — выбор; подтверждение не создаёт нового", async () => {
    const f = setupContracts();
    const ask = await f.quick(args);
    expect(ask.structuredContent, text(ask)).toMatchObject({
      ready: false,
      choices: [{ field: "contract" }],
    });
    f.store.Catalog_Контрагенты![0]!.ОсновнойДоговорКонтрагента_Key = key;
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
