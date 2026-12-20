import { describe, expect, it, vi } from "vitest";
import { prepareRest } from "../src/core/prepare/rest.js";
import { describeResource } from "../src/core/describe.js";
import { loadMetadata } from "../src/odata/metadata.js";
import { baseStore, BUYER, KZT, ORG, SERVICE, SERVICE_NAME, fake1C, id } from "./support/fake-1c.js";
import type { ODataClient } from "../src/odata/client.js";
import { documentFields, guideFor } from "../src/core/prepare/document-fields.js";
import { checkDraft } from "../src/core/prepare/draft-check.js";
import { fieldValuesView } from "../src/core/prepare/field-values-view.js";
import { Lookups } from "../src/core/prepare/lookups.js";

const purchases = "Document_ПоступлениеТоваровУслуг";
const outgoing = "Document_ПлатежноеПоручениеИсходящее";
const base = {
  Ref_Key: "Guid",
  DataVersion: "String",
  Number: "String",
  Date: "DateTime",
  Posted: "Boolean",
  DeletionMark: "Boolean",
  Организация_Key: "Guid",
  ВалютаДокумента_Key: "Guid",
  Контрагент_Key: "Guid",
  ВидОперации: "String",
  СуммаДокумента: "Double",
};
const row = {
  Ref_Key: "Guid",
  LineNumber: "Int64",
  Номенклатура_Key: "Guid",
  Количество: "Double",
  Цена: "Double",
  Сумма: "Double",
  Содержание: "String",
};
const props = (obj: Record<string, string>) =>
  Object.entries(obj)
    .map(
      ([k, t]) =>
        '<Property Name="' +
        k +
        '" Type="Edm.' +
        t +
        '" Nullable="' +
        (k !== "Ref_Key" && k !== "LineNumber") +
        '"/>',
    )
    .join("");
const en = (key: string, values: string[]) =>
  '<EnumType Name="' + key + '">' + values.map((v) => '<Member Name="' + v + '"/>').join("") + "</EnumType>";
function xml(set: string) {
  const table = set === purchases ? "Услуги" : "ПеречислениеЗаработнойПлаты";
  const rt = set + "_" + table + "_RowType";
  return (
    '<Edmx><DataServices><Schema Namespace="StandardODATA">' +
    '<EntityType Name="' +
    set +
    '"><Key><PropertyRef Name="Ref_Key"/></Key>' +
    props({
      ...base,
      КратностьВзаиморасчетов: "Int64",
      КурсВзаиморасчетов: "Double",
      СуммаВключаетНДС: "Boolean",
      КодНазначенияПлатежа: "String",
    }) +
    '<Property Name="ОграниченнаяЦена" Type="Edm.Decimal" Precision="5" Scale="2"/>' +
    '<Property Name="' +
    table +
    '" Type="Collection(StandardODATA.' +
    rt +
    ')"/>' +
    '<Property Name="Автор_Key" Type="Edm.Guid"/></EntityType>' +
    '<ComplexType Name="' +
    rt +
    '">' +
    props(row) +
    "</ComplexType>" +
    en("ВидыОперацийППИсходящее", [
      "ПеречислениеЗаработнойПлаты",
      "ОплатаПоставщику",
      "ВозвратДенежныхСредствПокупателю",
      "НеизвестнаяОперация",
    ]) +
    en("ВидыОперацийПоступлениеТоваровУслуг", ["Услуги", "Товары"]) +
    '<EntityContainer><EntitySet Name="' +
    set +
    '" EntityType="StandardODATA.' +
    set +
    '"/></EntityContainer></Schema></DataServices></Edmx>'
  );
}
const day = "2026-12-17";
async function setup(target = "purchases") {
  const set = target === "purchases" ? purchases : outgoing;
  const s = baseStore();
  s[set] = [];
  const f = fake1C({ store: s, readOnly: true, honorSelect: true });
  const live = await loadMetadata({ getText: async () => xml(set) } as unknown as ODataClient);
  const meta = await f.conn.getMetadata();
  meta.entities.set(set, live.entities.get(set)!);
  meta.enumTypes = live.enumTypes!;
  meta.rowTypes = live.rowTypes!;
  vi.mocked(f.conn.getMetadata).mockResolvedValue(meta);
  const info = await describeResource(target, f.conn);
  const fields = (draft: Record<string, unknown>) => documentFields(meta, info, set, "create", draft);
  const prepare = (draft: Record<string, unknown>) =>
    prepareRest(f.conn, { target, organization: ORG, date: day, draft });
  return { ...f, meta, info, fields, prepare };
}

describe("MCP REST • схема подготовки из опубликованной 1С", () => {
  it("читаются реквизиты строк без отдельного EntitySet, служебные поля не предлагаются", async () => {
    const f = await setup();
    const guide = guideFor(f.fields({}));
    expect(guide.tables[0]?.columns.map((c) => c.input)).toEqual([
      "Номенклатура_Key",
      "Количество",
      "Цена",
      "Сумма",
      "Содержание",
    ]);
    expect(guide.tables[0]?.columns[0]).toMatchObject({ kind: "reference", target: "Catalog_Номенклатура" });
    expect(guide.header.find((h) => h.onec === "КратностьВзаиморасчетов")).toMatchObject({
      kind: "integer",
      edm: "Edm.Int64",
    });
    expect(guide.header.find((h) => h.onec === "ОграниченнаяЦена")).toMatchObject({
      kind: "decimal",
      precision: 5,
      scale: 2,
    });
    expect(guide.header.find((h) => h.onec === "СуммаДокумента")).toMatchObject({
      kind: "decimal",
      edm: "Edm.Double",
    });
    expect(guide.header.map((p) => p.onec)).not.toEqual(
      expect.arrayContaining(["Автор_Key", "Posted", "DeletionMark"]),
    );
    expect(
      guide.header.some((p) =>
        ["Ref_Key", "Автор_Key", "Posted", "DeletionMark", "DataVersion"].includes(p.onec),
      ),
    ).toBe(false);
  });
  it("сохраняет дроби и КНП с начальным нулём и привязывает значение к точной строке", async () => {
    const f = await setup();
    const fields = f.fields({});
    const draft = {
      amount: "1 100,00",
      КратностьВзаиморасчетов: "100",
      КурсВзаиморасчетов: "521,0035",
      КодНазначенияПлатежа: "015",
      services: [{ name: SERVICE, quantity: "0,75", price: "10,05" }],
    };
    const checked = checkDraft(fields, draft);
    expect(checked.issues).toEqual([]);
    const view = fieldValuesView(
      fields,
      new Lookups(f.conn, await f.conn.available(), 5, day, true),
      [],
      [],
      checked.draft,
      day,
      true,
    );
    expect(view).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "decimal", display: "1100.00", edm: "Edm.Double" }),
        expect.objectContaining({ kind: "decimal", display: "521.0035" }),
        expect.objectContaining({ kind: "integer", display: "100", edm: "Edm.Int64" }),
        expect.objectContaining({ kind: "string", display: "015" }),
        expect.objectContaining({ path: "/draft/tables/Услуги/0/Количество", display: "0.75" }),
        expect.objectContaining({ path: "/draft/tables/Услуги/0/Цена", display: "10.05" }),
      ]),
    );
    expect(draft.services[0]!.quantity).toBe("0,75");
  });
  it.each([
    [{ СуммаДокумента: "1,011" }, "scale"],
    [{ amount: true }, "invalid_type"],
    [{ КодНазначенияПлатежа: 15 }, "invalid_type"],
    [{ КодНазначенияПлатежа: "15" }, "invalid_code"],
    [{ КратностьВзаиморасчетов: "1,25" }, "invalid_type"],
    [{ ОграниченнаяЦена: "8.123" }, "invalid_type"],
    [{ ОграниченнаяЦена: "1000.00" }, "invalid_type"],
    [{ СуммаВключаетНДС: "false" }, "invalid_type"],
    [{ Автор_Key: id(34) }, "read_only"],
    [{ Posted: true }, "read_only"],
    [{ amount: 10, fields: { СуммаДокумента: 11 } }, "conflict"],
    [{ services: [{ name: SERVICE, quantity: true }] }, "invalid_type"],
    [{ services: [{ ЦенаUSD: 123 }] }, "unknown_field"],
    [{ ВидОперации: "ВозвратПоставщику" }, "invalid_choice"],
  ])("не выпускает команду при нарушении %j", async (bad, code) => {
    const f = await setup();
    const result = await f.prepare(bad);
    expect(result).toMatchObject({
      ready: false,
      actions: [],
      validationIssues: expect.arrayContaining([expect.objectContaining({ code })]),
    });
    expect(result).not.toHaveProperty("writeWith");
    expect(result).toHaveProperty("fieldGuide");
    expect(f.gets).toEqual([]);
  });
  it("операция ограничивает таблицы, варианты берутся из текущего перечисления", async () => {
    const f = await setup("payment-orders-outgoing");
    const guide = guideFor(f.fields({ operation: "ОплатаПоставщику" }));
    expect(guide.header.find((h) => h.onec === "ВидОперации")?.allowedValues?.sort()).toEqual([
      "ВозвратДенежныхСредствПокупателю",
      "ОплатаПоставщику",
      "ПеречислениеЗаработнойПлаты",
    ]);
    expect(guide.tables).toEqual([]);
    expect(
      await f.prepare({ operation: "ОплатаПоставщику", tables: { ПеречислениеЗаработнойПлаты: [{}] } }),
    ).toMatchObject({
      ready: false,
      validationIssues: [expect.objectContaining({ code: "unknown_table" })],
    });
  });
  it("в команде остаются только проверенные данные, поля модели не идут в документ", async () => {
    const f = await setup();
    const payload = {
      supplier: BUYER,
      currency: KZT,
      ВидОперации: "Услуги",
      services: [{ name: SERVICE_NAME, quantity: "0,5", price: "25,50" }],
    };
    const result = await f.prepare(payload);
    expect(result.questions).toEqual([]);
    expect(result).toMatchObject({
      ready: true,
      writeWith: {
        args: {
          tables: { Услуги: [{ Номенклатура_Key: SERVICE, Количество: 0.5, Цена: 25.5, Сумма: 12.75 }] },
        },
      },
    });
    expect(result).toMatchObject({
      fieldOptions: expect.arrayContaining([
        expect.objectContaining({ value: SERVICE, path: "/draft/tables/Услуги/0/Номенклатура_Key" }),
      ]),
    });
    expect(JSON.stringify(result.writeWith)).not.toMatch(
      /fieldGuide|fieldOptions|fieldValues|similarDocuments|documentHistory/,
    );
  });
});

describe("Реквизиты, зависящие от операции и конкретного документа", () => {
  async function prepareBank(draft: Record<string, unknown>) {
    const f = await setup("payment-orders-outgoing");
    const parent = f.meta.entities.get(outgoing)!;
    const name = outgoing + "_РасшифровкаПлатежа_RowType";
    parent.properties.push({
      name: "РасшифровкаПлатежа",
      type: "Collection(StandardODATA." + name + ")",
      nullable: true,
    });
    f.meta.rowTypes!.set(name, [
      { name: "ДоговорКонтрагента_Key", type: "Edm.Guid", nullable: true },
      { name: "СуммаПлатежа", type: "Edm.Double", nullable: true },
    ]);
    return f.prepare({
      counterparty: BUYER,
      currency: KZT,
      operation: "ВозвратДенежныхСредствПокупателю",
      amount: "100,75",
      ...draft,
    });
  }
  it("короткий ввод договора в шапку переносится только в единственную расшифровку с точной суммой", async () => {
    const draft = { contract: id(3) };
    const data = await prepareBank(draft);
    expect(data.questions).toEqual([]);
    expect(data).toMatchObject({
      ready: true,
      writeWith: {
        args: {
          tables: {
            РасшифровкаПлатежа: [
              {
                ДоговорКонтрагента_Key: id(3),
                СуммаПлатежа: 100.75,
              },
            ],
          },
        },
      },
    });
    expect(data).toMatchObject({
      fieldValues: expect.arrayContaining([
        expect.objectContaining({
          path: "/draft/tables/РасшифровкаПлатежа/0/СуммаПлатежа",
          display: "100.75",
          kind: "decimal",
        }),
      ]),
    });
    expect(draft).toEqual({ contract: id(3) });
  });
  it.each([
    [[{ СуммаПлатежа: 50 }, { СуммаПлатежа: 50.75 }], "allocation_required"],
    [[{ СуммаПлатежа: 100 }], "allocation_mismatch"],
    [[{ ДоговорКонтрагента_Key: id(125) }], "conflict"],
  ])("не угадывает договор в расшифровке %j", async (lines, code) => {
    const data = await prepareBank({ contract: id(3), tables: { РасшифровкаПлатежа: lines } });
    expect(data).toMatchObject({
      ready: false,
      validationIssues: [expect.objectContaining({ code, path: "/draft/contract" })],
    });
    expect(data).not.toHaveProperty("writeWith");
  });
  it("допустимые взносы зависят от фонда и опубликованного перечисления", async () => {
    const set = "Document_ОПВПеречислениеВФонды";
    const store = baseStore();
    store[set] = [];
    const f = fake1C({
      store,
      entities: { [set]: { properties: [{ name: "ВидОперации", type: "Edm.String" }] } },
    });
    const meta = await f.conn.getMetadata();
    meta.enumTypes = new Map([
      [
        "ВидыОперацийОПВПеречислениеВФонды",
        [
          "ПеречислениеОбязательныхПенсионныхВзносов",
          "ПеречислениеОбязательныхПрофессиональныхПенсионныхВзносов",
        ],
      ],
    ]);
    for (const target of ["pension-transfers", "fund-transfer"]) {
      const result = await prepareRest(f.conn, {
        target,
        organization: ORG,
        date: day,
        draft: { fund: "opv", kind: "so" },
      });
      expect(result).toMatchObject({
        ready: false,
        target: { entitySet: set },
        validationIssues: [expect.objectContaining({ code: "invalid_choice" })],
        fieldGuide: {
          header: expect.arrayContaining([
            expect.objectContaining({ input: "fund", allowedValues: ["opv"] }),
            expect.objectContaining({ input: "kind", allowedValues: ["opv", "oppv"] }),
          ]),
        },
      });
      expect(result).not.toHaveProperty("writeWith");
    }
  });
});

describe("точность собранных реквизитов", () => {
  it("проверяет размер целой части Decimal(5,2), даже когда число пришло без точки", async () => {
    const f = await setup();
    const bad = await f.prepare({ ОграниченнаяЦена: 1000 });
    expect(bad).toMatchObject({
      ready: false,
      validationIssues: [expect.objectContaining({ code: "invalid_type" })],
    });
    expect(checkDraft(f.fields({}), { ОграниченнаяЦена: "999.99" }).issues).toEqual([]);
  });
  it("рассчитывает сумму услуг в сотых, в том числе 1.005 при количестве 1", async () => {
    const f = await setup();
    const result = await f.prepare({
      supplier: BUYER,
      currency: KZT,
      ВидОперации: "Услуги",
      services: [
        { name: SERVICE_NAME, quantity: 1, price: 1.005 },
        { name: SERVICE_NAME, quantity: "1,25", price: "2,34" },
      ],
    });
    expect(result).toMatchObject({
      ready: true,
      writeWith: {
        args: { fields: { СуммаДокумента: 3.94 }, tables: { Услуги: [{ Сумма: 1.01 }, { Сумма: 2.93 }] } },
      },
    });
  });
});

describe("Смешанный документ сохраняет порядок и роль каждой строки", () => {
  function mixed() {
    const store = baseStore();
    store.Catalog_Номенклатура!.push({
      Ref_Key: id(701),
      Description: "Комплект",
      Услуга: false,
      DeletionMark: false,
      IsFolder: false,
    });
    const f = fake1C({ store, readOnly: true, honorSelect: true });
    return (draft: Record<string, unknown>) =>
      prepareRest(f.conn, {
        target: "customer-invoices",
        date: day,
        organization: ORG,
        draft: { buyer: BUYER, ...draft },
      });
  }
  it.each([true, false])("услуга первой %s", async (first) => {
    const invoice = mixed();
    const services = [{ name: SERVICE_NAME, quantity: "0,75", price: 300 }],
      goods = [{ name: "Комплект", quantity: 2, price: 1200 }];
    const submitted = first ? { services, goods } : { goods, services };
    const answer = await invoice(submitted);
    expect(answer.questions).toEqual([]);
    const service = { ref: SERVICE, kind: "service", quantity: 0.75, price: 300 };
    const product = { ref: id(701), kind: "goods", quantity: 2, price: 1200 };
    const ordered = first ? [service, product] : [product, service];
    expect(answer.writeWith?.args).toMatchObject({ lines: ordered });
    expect(answer).toMatchObject({
      fieldOptions: expect.arrayContaining(
        ordered.map((item, index) =>
          expect.objectContaining({ path: "/draft/lines/" + index + "/ref", value: item.ref }),
        ),
      ),
    });
    expect(services[0]?.quantity).toBe("0,75");
  });
  it("возвращает конфликт, если строки заданы двумя разными представлениями", async () => {
    const invoice = mixed();
    const result = await invoice({
      goods: [{ name: "Комплект", price: 10 }],
      lines: [{ name: "Одна строка", price: 11 }],
    });
    expect(result).toMatchObject({
      ready: false,
      validationIssues: expect.arrayContaining([expect.objectContaining({ code: "conflict" })]),
    });
    expect(result.writeWith).toBeUndefined();
  });
  it("привязывает подсказки к правильному разделу независимо от порядка таблиц метаданных", async () => {
    const f = await setup();
    const name = purchases + "_Товары_RowType";
    f.meta.entities
      .get(purchases)!
      .properties.unshift({ name: "Товары", type: "Collection(StandardODATA." + name + ")", nullable: true });
    const columns = f.meta.rowTypes!.get(purchases + "_Услуги_RowType")!;
    f.meta.rowTypes!.set(
      name,
      columns.map((col) => ({ ...col })),
    );
    f.store.Catalog_Номенклатура!.push({
      Ref_Key: id(701),
      Description: "Комплект",
      Услуга: false,
      DeletionMark: false,
      IsFolder: false,
    });
    const result = await f.prepare({
      supplier: BUYER,
      currency: KZT,
      services: [{ name: SERVICE_NAME, quantity: 0.5, price: 10 }],
      goods: [{ name: "Комплект", quantity: 1, price: 4 }],
    });
    expect(result).toMatchObject({
      ready: true,
      fieldOptions: expect.arrayContaining([
        expect.objectContaining({ path: "/draft/tables/Услуги/0/Номенклатура_Key", value: SERVICE }),
        expect.objectContaining({ path: "/draft/tables/Товары/0/Номенклатура_Key", value: id(701) }),
      ]),
    });
  });
  it("не объявляет чужую или удалённую ставку доступной в конкретной базе", async () => {
    const store = baseStore();
    store.Catalog_СтавкиНДС!.push({ Ref_Key: id(722), Description: "12%", DeletionMark: true });
    const f = fake1C({ store, honorSelect: true });
    const run = (vatRate: string) =>
      prepareRest(f.conn, {
        target: "customer-invoices",
        organization: ORG,
        date: day,
        draft: {
          buyer: BUYER,
          lines: [{ name: SERVICE_NAME, price: 100, vatRate }],
        },
      });
    const rejected = await run("12%");
    expect(rejected).toMatchObject({
      ready: false,
      validationIssues: expect.arrayContaining([expect.objectContaining({ code: "unverified_rate" })]),
    });
    const accepted = await run("без НДС");
    expect(accepted).toMatchObject({
      fieldGuide: {
        tables: [
          {
            columns: expect.arrayContaining([
              expect.objectContaining({ input: "vatRate", allowedValues: ["без НДС", "16%"] }),
            ]),
          },
        ],
      },
    });
    expect(
      f.gets.filter((url) => url.startsWith("Catalog_СтавкиНДС")).every((url) => !url.includes("IsFolder")),
    ).toBe(true);
  });
});

it("не выбирает произвольно дату и организацию из разных частей запроса", async () => {
  const f = await setup();
  const result = await f.prepare({ header: { Организация_Key: id(288), Date: "2026-12-18" } });
  expect(result).toMatchObject({
    ready: false,
    validationIssues: expect.arrayContaining([
      expect.objectContaining({ path: "/organization", code: "conflict" }),
      expect.objectContaining({ path: "/date", code: "conflict" }),
    ]),
  });
  expect(result.writeWith).toBeUndefined();
  expect(f.gets).toEqual([]);
});
it("явные реквизиты реализации используют схему самой реализации и не теряют вид операции", async () => {
  const set = "Document_РеализацияТоваровУслуг";
  const store = baseStore();
  store[set] = [];
  const f = fake1C({ store });
  const meta = await f.conn.getMetadata();
  const raw = xml(purchases)
    .replaceAll(purchases, set)
    .replaceAll("ВидыОперацийПоступлениеТоваровУслуг", "ВидыОперацийРеализацияТоваров");
  const live = await loadMetadata({ getText: async () => raw } as unknown as ODataClient);
  meta.entities.set(set, live.entities.get(set)!);
  meta.rowTypes = live.rowTypes!;
  meta.enumTypes = live.enumTypes!;
  const result = await prepareRest(f.conn, {
    target: "sales",
    organization: ORG,
    date: day,
    draft: {
      fields: { ВидОперации: "Услуги", Контрагент_Key: BUYER, ВалютаДокумента_Key: KZT },
      tables: { Услуги: [{ Номенклатура_Key: SERVICE, Количество: "0.5", Цена: 150 }] },
    },
  });
  expect(result.questions).toEqual([]);
  expect(result).toMatchObject({
    ready: true,
    writeWith: {
      args: {
        fields: { ВидОперации: "Услуги", СуммаДокумента: 75 },
        tables: { Услуги: [{ Номенклатура_Key: SERVICE, Сумма: 75 }] },
      },
    },
  });
});

describe("Применимость касс и операций закрытия месяца", () => {
  it("кассы другой валюты, организации, удалённые и непроверенные не попадают в выбор", async () => {
    const store = baseStore();
    const cash = (n: number, org: string, currency: string) => ({
      Ref_Key: id(n),
      Description: "Касса " + n,
      Owner_Key: org,
      ВалютаДенежныхСредств_Key: currency,
      DeletionMark: false,
    });
    store.Catalog_Кассы = [
      cash(410, ORG, KZT),
      cash(411, id(888), KZT),
      cash(412, ORG, id(820)),
      { ...cash(413, ORG, KZT), DeletionMark: true },
      { ...cash(414, ORG, KZT), DeletionMark: null },
    ];
    const f = fake1C({ store, readOnly: true, honorSelect: true });
    const picker = new Lookups(f.conn, await f.conn.available(), 7, day, true);
    expect((await picker.pick("cash_desk", id(410))).candidates).toEqual([]);
    picker.org = ORG;
    expect((await picker.pick("cash_desk", undefined)).candidates).toEqual([]);
    picker.currencyRef = KZT;
    const choices = await picker.pick("cash_desk", undefined);
    expect(choices.candidates.map((x) => x.guid)).toEqual([id(410)]);
    for (const key of [411, 412, 413, 414])
      expect((await picker.pick("cash_desk", id(key))).guid).toBeUndefined();
  });
  it("закрытие требует выбора хотя бы одной реальной операции и окончания месяца", async () => {
    const store = baseStore(),
      set = "Document_ЗакрытиеМесяца";
    store[set] = [];
    const f = fake1C({
      store,
      entities: {
        [set]: {
          properties: [
            { name: "Date", type: "Edm.DateTime" },
            { name: "Организация_Key", type: "Edm.Guid" },
            { name: "РеформацияБалансаБУ", type: "Edm.Boolean" },
            { name: "АмортизацияОСБУ", type: "Edm.Boolean" },
          ],
        },
      },
    });
    const run = (date: string, draft: Record<string, unknown>) =>
      prepareRest(f.conn, { target: "month-closing", date, organization: ORG, draft });
    const empty = await run(day, {});
    expect(empty).toMatchObject({
      ready: false,
      questions: expect.arrayContaining([
        expect.objectContaining({ field: "operations" }),
        expect.objectContaining({ field: "date" }),
      ]),
    });
    expect((await run("2026-12-31", { РеформацияБалансаБУ: true })).writeWith).toMatchObject({
      args: { fields: { РеформацияБалансаБУ: true } },
    });
  });
});

it("начисление зарплаты использует штатный расчёт за указанный месяц без ручной суммы", async () => {
  const store = baseStore();
  const set = "Document_НачислениеЗарплатыРаботникамОрганизаций";
  store[set] = [];
  const f = fake1C({
    store,
    entities: {
      [set]: {
        properties: [
          { name: "Организация_Key", type: "Edm.Guid" },
          { name: "ПериодРегистрации", type: "Edm.DateTime" },
        ],
      },
    },
  });
  const run = (draft: Record<string, unknown>) =>
    prepareRest(f.conn, { target: "accruals", organization: ORG, draft });
  expect(await run({})).toMatchObject({
    ready: false,
    questions: expect.arrayContaining([expect.objectContaining({ field: "period" })]),
  });
  expect(await run({ period: "2026-15" })).toMatchObject({
    ready: false,
    validationIssues: [expect.objectContaining({ code: "invalid_period" })],
  });
  expect(await run({ period: "2026-09", ПериодРегистрации: "2026-10-01" })).toMatchObject({
    ready: false,
    validationIssues: [expect.objectContaining({ code: "conflict" })],
  });
  expect(
    await prepareRest(f.conn, {
      target: "accruals",
      organization: ORG,
      date: day,
      draft: { period: "2026-10" },
    }),
  ).toMatchObject({
    ready: false,
    validationIssues: [expect.objectContaining({ path: "/date", expected: "2026-10-31" })],
  });
  expect(await run({ ПериодРегистрации: "2026-10-01" })).toMatchObject({
    ready: true,
    date: "2026-10-31",
    writeWith: { rest: { path: "/v1/workflows/payroll" }, args: { period: "2026-10" } },
  });
  expect(await run({ period: "2026-10", tables: { Начисления: [{ Результат: 1250 }] } })).not.toHaveProperty(
    "writeWith",
  );
});
