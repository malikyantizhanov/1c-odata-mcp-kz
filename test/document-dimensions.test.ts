import { describe, expect, it, vi } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch } from "../src/rest/router.js";
import { assertReferenceValues } from "../src/odata/ref-values.js";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";

const documentSet = "Document_СписаниеТоваров";
const chart = "ChartOfAccounts_Типовой";
const kinds = "ChartOfCharacteristicTypes_ВидыСубконтоТиповые";
const expense = "Catalog_СтатьиЗатрат";
const department = "Catalog_ПодразделенияОрганизаций";
const slot = "СубконтоЗатратБУ1";
const row = {
  СчетЗатратБУ_Key: id(714),
  [slot]: id(402),
  СубконтоЗатратБУ1_Type: "StandardODATA." + expense,
  СубконтоЗатратБУ2: id(403),
  СубконтоЗатратБУ2_Type: "StandardODATA." + department,
};
const payload = (values: Row) => ({ Организация_Key: ORG, Товары: [values] });
function setup() {
  const store = baseStore();
  store[documentSet] = [
    {
      ...payload({ ...row, LineNumber: "1" }),
      Ref_Key: id(990),
      Date: "2026-01-01T00:00:00",
      Number: "23",
      Posted: false,
      DeletionMark: false,
    },
  ];
  store[chart] = [
    {
      Ref_Key: id(714),
      Code: "X15",
      DeletionMark: false,
      ExtDimensionTypes: [
        { LineNumber: "2", ExtDimensionType_Key: id(502) },
        { LineNumber: "1", ExtDimensionType_Key: id(501) },
      ],
    },
  ];
  store[kinds] = [
    {
      Ref_Key: id(501),
      Description: "Группа расходов",
      DeletionMark: false,
      ValueType: { Types: ["CatalogRef.СтатьиЗатрат"] },
    },
    {
      Ref_Key: id(502),
      Description: "Подразделение компании",
      DeletionMark: false,
      ValueType: { Types: ["CatalogRef.ПодразделенияОрганизаций"] },
    },
  ];
  store[expense] = [
    { Ref_Key: id(402), Description: "Прочие расходы", DeletionMark: false, IsFolder: false },
  ];
  store[department] = [{ Ref_Key: id(403), Description: "Склад", DeletionMark: false, Owner_Key: ORG }];
  const typed = (name: string) => ({ name, type: name.endsWith("_Key") ? "Edm.Guid" : "Edm.String" });
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [documentSet]: {
        entitySet: documentSet,
        properties: [
          ...["Ref_Key", "Number", "Date", "Posted", "DeletionMark", "Организация_Key"].map(typed),
          { name: "Товары", type: "Collection(StandardODATA." + documentSet + "_Товары_RowType)" },
        ],
      },
      [documentSet + "_Товары"]: { properties: ["LineNumber", ...Object.keys(row)].map(typed) },
      [department]: {
        properties: ["Ref_Key", "Description", "Owner_Key", "DeletionMark"].map(typed),
        navigations: [{ name: "Owner", toType: "Catalog_Организации", collection: false }],
      },
    },
  });
  const check = (vs: Row) => assertReferenceValues(f.conn, documentSet, payload(vs));
  const operations = new MemoryOperationStore();
  const ctx = {
    conn: f.conn,
    channel: "http" as const,
    confirm: { configured: true, authorized: true },
    operations,
  };
  return { store, f, check, ctx };
}
describe("аналитика документа сверяется с типами конкретного счёта", () => {
  it("составной тип перечисления не заменяет ссылку на статью в REST preview", async () => {
    const { ctx, f } = setup();
    vi.spyOn(f.conn.client, "getText").mockResolvedValue(
      '<Schema Namespace="StandardODATA"><EnumType Name="КатегорииЗатрат"><Member Name="ПрочиеРасходы" /></EnumType></Schema>',
    );
    const body = payload({
      ...row,
      [slot]: "ПрочиеРасходы",
      СубконтоЗатратБУ1_Type: "StandardODATA.КатегорииЗатрат",
    });
    const r = await dispatch(ctx, { method: "POST", path: "/v1/documents/write-offs", body });
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(JSON.stringify(r.body)).toContain("Catalog_СтатьиЗатрат");
    expect(f.posts).toEqual([]);
  });
  it("две ссылки из опубликованных типов проходят независимо от порядка строк плана", async () => {
    const { check } = setup();
    await expect(check({ ...row })).resolves.toBeUndefined();
  });
  it("при ссылочном типе принимает только ссылку", async () => {
    const { check } = setup();
    await expect(check({ ...row, [slot]: "ВидРасхода" })).rejects.toThrow(/ссылк/);
  });
  it.each(["DeletionMark", "IsFolder"])("отклоняет %s в справочнике", async (key) => {
    const { check, store } = setup();
    store[expense]![0]![key] = true;
    await expect(check({ ...row })).rejects.toThrow(/групп|удален/);
  });
  it("проверяет принадлежность подразделения данной организации", async () => {
    const { check, store } = setup();
    store[department]![0]!.Owner_Key = id(774);
    await expect(check({ ...row })).rejects.toThrow(/другой организации/);
  });
  it("в другой конфигурации разрешает перечисление, если оно действительно поддерживается", async () => {
    const { check, store } = setup();
    store[kinds]![0]!.ValueType = { Types: ["EnumRef.КатегорииЗатрат", "CatalogRef.СтатьиЗатрат"] };
    await expect(
      check({ ...row, [slot]: "ПрочиеРасходы", СубконтоЗатратБУ1_Type: "StandardODATA.КатегорииЗатрат" }),
    ).resolves.toBeUndefined();
  });
  it("пустой необязательный слот оставляет пустым", async () => {
    const { check } = setup();
    await expect(check({ ...row, [slot]: "", СубконтоЗатратБУ1_Type: "" })).resolves.toBeUndefined();
  });
  it("при правке одной ячейки учитывает существующий счёт строки", async () => {
    const { ctx, f } = setup();
    const res = await dispatch(ctx, {
      method: "PATCH",
      path: "/v1/documents/write-offs/" + id(990) + "/lines/Товары/1",
      body: { [slot]: id(403), СубконтоЗатратБУ1_Type: "StandardODATA." + department },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toContain(expense);
    expect(f.patches).toEqual([]);
  });
  it("не переносит справочники между двумя счетами или соединениями", async () => {
    const x = setup(),
      y = setup();
    y.store[kinds]![0]!.ValueType = { Types: ["CatalogRef.ПодразделенияОрганизаций"] };
    await expect(x.check({ ...row })).resolves.toBeUndefined();
    await expect(y.check({ ...row })).rejects.toThrow(/не подходит/);
  });
  it("нельзя использовать ссылку из другого справочника под правильным именем типа", async () => {
    const { check } = setup();
    await expect(check({ ...row, [slot]: id(403) })).rejects.toThrow(/не найдена|не найден/);
  });
});
