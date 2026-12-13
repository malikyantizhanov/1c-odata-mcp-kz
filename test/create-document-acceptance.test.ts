import { describe, expect, it } from "vitest";
import { baseStore, BUYER, CONTRACT, fake1C, id, ORG, type Row } from "./support/fake-1c.js";

const create = "write.document.create_document";
const payment = "Document_ПлатежноеПоручениеИсходящее";
const section = "РасшифровкаПлатежа";
const accountField = "СчетУчетаРасчетовСКонтрагентомБУ";
const account = id(791);
const sampleRef = id(792);
const slot = (n: number) => "СубконтоДтБУ" + n;
const typed = (n: number, type: string, ref: string) => ({
  [slot(n)]: ref,
  [slot(n) + "_Type"]: "StandardODATA." + type,
});
const field = (name: string, type = "Edm.String") => ({ name, type });
const date = "2026-09-07";
function setup(set = payment, sample?: Row) {
  const store = baseStore();
  store[set] = sample ? [{ ...sample, Ref_Key: sampleRef, Posted: true, DeletionMark: false }] : [];
  store.ChartOfAccounts_Типовой = [{ Ref_Key: account, Code: "1210", Description: "Счёт расчётов" }];
  const navigations = [
    { name: "Контрагент", toType: "Catalog_Контрагенты", collection: false },
    { name: accountField, toType: "ChartOfAccounts_Типовой", collection: false },
  ];
  const properties = [
    ...["СуммаДокумента", "СуммаНДС", "СуммаПлатежа"].map((name) => field(name, "Edm.Decimal")),
    ...["Контрагент", "ДоговорКонтрагента", "Сотрудник", "ФизЛицо", accountField].map((name) =>
      field(name + "_Key", "Edm.Guid"),
    ),
    field("ДокументРасчетовСКонтрагентом"),
    field("ДокументРасчетовСКонтрагентом_Type"),
    ...[1, 2, 3, 4, 5, 6].flatMap((n) => [field(slot(n)), field(slot(n) + "_Type")]),
  ];
  return fake1C({
    store,
    honorSelect: true,
    entities: {
      [set]: {
        entitySet: set,
        class: "document",
        navigations,
        properties: [
          ...properties,
          field("Date", "Edm.DateTime"),
          field("Организация_Key", "Edm.Guid"),
          field(section, "Collection(StandardODATA." + set + "_" + section + "_RowType)"),
        ],
      },
      [set + "_" + section]: {
        entitySet: set + "_" + section,
        properties: [...properties, field("LineNumber", "Edm.Int64")],
        navigations,
      },
    },
  });
}
const inputs = (set = payment) => ({
  entitySet: set,
  date,
  fields: { Организация_Key: ORG, Контрагент_Key: BUYER, СуммаДокумента: 10000, СуммаНДС: 0 },
  tables: { [section]: [{ СуммаПлатежа: 4000 }, { СуммаПлатежа: 6000 }] },
});
const preview = async (f: ReturnType<typeof setup>, args: Row) => {
  const result = await f.call(create, args);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const data = result.structuredContent!;
  expect(data.operationId).toBeTruthy();
  return {
    payload: data.payload as Row,
    notes: String(data.notes),
    confirm: () => f.call(create, { ...args, confirm: true, operationId: data.operationId }),
  };
};

describe("Аналитика платёжного документа по образцу", () => {
  it("оставляет настройки, а ссылки на участников и расчёты берёт из нового документа или пропускает", async () => {
    const personal = {
      ...typed(1, "Catalog_Контрагенты", id(801)),
      ...typed(2, "Catalog_ДоговорыКонтрагентов", id(802)),
      ...typed(3, "Document_РеализацияТоваровУслуг", id(803)),
      ...typed(4, "Catalog_ФизическиеЛица", id(804)),
      ...typed(5, "Catalog_Сотрудники", id(805)),
    };
    const setupSlot = typed(6, "Catalog_СтатьиЗатрат", id(806));
    const f = setup(payment, { ...personal, ...setupSlot, [section]: [{ ...personal, ...setupSlot }] });
    const a = inputs();
    const first = {
      ...a.tables[section][0],
      ДоговорКонтрагента_Key: CONTRACT,
      ФизЛицо_Key: id(811),
      Сотрудник_Key: id(812),
      ДокументРасчетовСКонтрагентом: id(813),
      ДокументРасчетовСКонтрагентом_Type: "StandardODATA.Document_РеализацияТоваровУслуг",
    };
    const card = await preview(f, {
      ...a,
      sampleRef,
      tables: { [section]: [first, { ...a.tables[section][1], Контрагент_Key: id(814) }] },
    });
    const expected = { ...typed(1, "Catalog_Контрагенты", BUYER), ...setupSlot };
    expect(card.payload).toMatchObject(expected);
    for (const n of [2, 3, 4, 5]) {
      expect(card.payload).not.toHaveProperty(slot(n));
      expect(card.payload).not.toHaveProperty(slot(n) + "_Type");
    }
    const lines = card.payload[section] as Row[];
    expect(lines[0]).toMatchObject({
      ...expected,
      ...typed(2, "Catalog_ДоговорыКонтрагентов", CONTRACT),
      ...typed(3, "Document_РеализацияТоваровУслуг", id(813)),
      ...typed(4, "Catalog_ФизическиеЛица", id(811)),
      ...typed(5, "Catalog_Сотрудники", id(812)),
    });
    expect(lines[1]).toMatchObject({ ...setupSlot, ...typed(1, "Catalog_Контрагенты", id(814)) });
    expect(card.notes).toContain(slot(1));
    expect(card.notes).toContain(slot(3));
    expect(card.notes).toContain(section);
    const saved = await card.confirm();
    expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.body).toMatchObject(card.payload);
    for (const n of [801, 802, 803, 804, 805]) expect(JSON.stringify(f.posts)).not.toContain(id(n));
  });
  it("при смене контрагента в строке не подставляет договор шапки и пропускает ссылку без типа", async () => {
    const f = setup(payment, {
      [section]: [{ ...typed(1, "Catalog_ДоговорыКонтрагентов", id(820)), [slot(2)]: id(821) }],
    });
    const a = inputs();
    const card = await preview(f, {
      ...a,
      sampleRef,
      fields: { ...a.fields, ДоговорКонтрагента_Key: CONTRACT },
      tables: { [section]: [a.tables[section][0], { ...a.tables[section][1], Контрагент_Key: id(814) }] },
    });
    const lines = card.payload[section] as Row[];
    expect(lines[0]).toMatchObject(typed(1, "Catalog_ДоговорыКонтрагентов", CONTRACT));
    expect(lines[1]).not.toHaveProperty(slot(1));
    expect(lines[0]).not.toHaveProperty(slot(2));
    expect(card.notes).toContain("не указан вид субконто");
  });

  it("не меняет явно выбранное субконто и не переносит сотрудника при отсутствии текущего", async () => {
    const sample = {
      ...typed(1, "Catalog_Контрагенты", id(820)),
      ...typed(2, "Catalog_СотрудникиОрганизаций", id(821)),
    };
    const f = setup(payment, sample);
    const a = inputs();
    const explicit = typed(1, "Catalog_Контрагенты", id(822));
    const card = await preview(f, { ...a, sampleRef, fields: { ...a.fields, ...explicit } });
    expect(card.payload).toMatchObject(explicit);
    expect(card.payload).not.toHaveProperty(slot(2));
    expect(card.notes).toContain(slot(2));
  });
});
