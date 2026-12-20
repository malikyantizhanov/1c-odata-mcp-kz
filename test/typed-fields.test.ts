import { describe, expect, it } from "vitest";
import { loadMetadata } from "../src/odata/metadata.js";
import {
  collectionRowType,
  fieldKindOf,
  isSystemManagedField,
  typedFields,
  validateTypedValue,
  type TypedField,
} from "../src/core/prepare/typed-fields.js";
import type { MetadataMap } from "../src/types/odata.js";

/** Синтетика: выдуманный документ «ТестПродажа», строки — ComplexType без EntitySet. */

const GUID = "11111111-1111-4111-8111-111111111111";
const SET = "Document_ТестПродажа";

const xml = `<Edmx><DataServices><Schema>
  <EnumType Name="ВидыОперацийТест"><Member Name="Товары"/><Member Name="Услуги"/></EnumType>
  <EntityType Name="TestSale">
    <Key><PropertyRef Name="Ref_Key" /></Key>
    <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false" />
    <Property Name="DataVersion" Type="Edm.String" />
    <Property Name="Number" Type="Edm.String" MaxLength="9" />
    <Property Name="Date" Type="Edm.DateTime" Nullable="false" />
    <Property Name="DeletionMark" Type="Edm.Boolean" />
    <Property Name="Posted" Type="Edm.Boolean" Nullable="false" />
    <Property Name="Автор_Key" Type="Edm.Guid" Nullable="false" />
    <Property Name="Организация_Key" Type="Edm.Guid" Nullable="false" />
    <Property Name="СуммаДокумента" Type="Edm.Double" />
    <Property Name="СуммаТочная" Type="Edm.Decimal" Precision="15" Scale="2" />
    <Property Name="КратностьВзаиморасчетов" Type="Edm.Int64" />
    <Property Name="КодНазначенияПлатежа" Type="Edm.String" MaxLength="3" />
    <Property Name="БИН" Type="Edm.String" MaxLength="12" />
    <Property Name="ВидОперации" Type="StandardODATA.ВидыОперацийТест" Nullable="true" />
    <Property Name="ВидУчета" Type="Edm.String" />
    <Property Name="Сделка" Type="Edm.String" />
    <Property Name="Сделка_Type" Type="Edm.String" />
    <Property Name="Товары" Type="Collection(StandardODATA.Document_ТестПродажа_Товары_RowType)" />
    <Property Name="Комментарий" Type="Edm.String" MaxLength="Max" />
  </EntityType>
  <ComplexType Name="Document_ТестПродажа_Товары_RowType">
    <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false" />
    <Property Name="LineNumber" Type="Edm.Int64" Nullable="false" />
    <Property Name="Номенклатура_Key" Type="Edm.Guid" Nullable="false" />
    <Property Name="Количество" Type="Edm.Double" />
    <Property Name="Цена" Type="Edm.Decimal" Precision="15" Scale="2" />
    <Property Name="Сделка_Type" Type="Edm.String" />
  </ComplexType>
  <EntityContainer><EntitySet Name="${SET}" EntityType="StandardODATA.TestSale" /></EntityContainer>
</Schema></DataServices></Edmx>`;

const metaOf = (text: string): Promise<MetadataMap> => loadMetadata({ getText: async () => text } as never);

const fieldOf = (meta: MetadataMap, name: string): TypedField => {
  const schema = typedFields(meta, SET);
  const f = schema.header.find((h) => h.name === name);
  if (!f) throw new Error(`нет поля ${name}`);
  return f;
};

describe("разбор метаданных: точность, перечисления, ComplexType без EntitySet", () => {
  it("читает Precision/Scale/MaxLength/Nullable и EnumType", async () => {
    const meta = await metaOf(xml);
    const props = meta.entities.get(SET)?.properties ?? [];
    const byName = new Map(props.map((p) => [p.name, p]));
    expect(byName.get("СуммаТочная")).toMatchObject({ precision: 15, scale: 2, nullable: true });
    expect(byName.get("Организация_Key")).toMatchObject({ type: "Edm.Guid", nullable: false });
    expect(byName.get("Number")).toMatchObject({ maxLength: 9 });
    expect(byName.get("Комментарий")).not.toHaveProperty("maxLength");
    expect(byName.get("ВидОперации")).toMatchObject({ enumType: "ВидыОперацийТест" });
    expect(meta.enumTypes?.get("ВидыОперацийТест")).toEqual(["Товары", "Услуги"]);
  });

  it("даёт строки ComplexType без EntitySet вложенной сущности", async () => {
    const meta = await metaOf(xml);
    expect(meta.entities.has(`${SET}_Товары`)).toBe(false);
    const rows = meta.rowTypes?.get("Document_ТестПродажа_Товары_RowType") ?? [];
    expect(rows.map((r) => r.name)).toEqual([
      "Ref_Key",
      "LineNumber",
      "Номенклатура_Key",
      "Количество",
      "Цена",
      "Сделка_Type",
    ]);
    expect(rows.find((r) => r.name === "Цена")).toMatchObject({ type: "Edm.Decimal", scale: 2 });
  });

  it("сумма Double без Scale/Precision — как в живой базе", async () => {
    const meta = await metaOf(xml);
    expect(fieldOf(meta, "СуммаДокумента")).toMatchObject({ kind: "double" });
    expect(fieldOf(meta, "СуммаДокумента")).not.toHaveProperty("scale");
    expect(fieldOf(meta, "СуммаДокумента")).not.toHaveProperty("precision");
    expect(validateTypedValue(fieldOf(meta, "СуммаДокумента"), 100)).toMatchObject({ ok: true });
    expect(validateTypedValue(fieldOf(meta, "СуммаДокумента"), 100.5)).toMatchObject({ ok: true });
  });
});

describe("typedFields: схема, системные поля, подсказки", () => {
  it("header — точные роды, tables — строки из ComplexType", async () => {
    const meta = await metaOf(xml);
    const schema = typedFields(meta, SET);
    expect(schema.unknown).toBe(false);
    const kinds = new Map(schema.header.map((h) => [h.name, h.kind]));
    expect(kinds.get("Ref_Key")).toBe("guid");
    expect(kinds.get("СуммаТочная")).toBe("decimal");
    expect(kinds.get("СуммаДокумента")).toBe("double");
    expect(kinds.get("КратностьВзаиморасчетов")).toBe("integer");
    expect(kinds.get("Date")).toBe("datetime");
    expect(kinds.get("Posted")).toBe("boolean");
    expect(kinds.get("ВидОперации")).toBe("enum");
    expect(kinds.get("ВидУчета")).toBe("string");
    expect(kinds.get("Товары")).toBeUndefined();
    expect(schema.header.find((h) => h.name === "ВидОперации")?.allowedValues).toEqual(["Товары", "Услуги"]);
    expect(schema.tables.map((t) => t.name)).toEqual(["Товары"]);
    expect(schema.tables[0]?.rowType).toBe("Document_ТестПродажа_Товары_RowType");
    expect(schema.tables[0]?.fields.map((f) => f.name)).toContain("Номенклатура_Key");
  });

  it("системные поля недоступны: ключи, флаги, Автор_Key", async () => {
    const meta = await metaOf(xml);
    const schema = typedFields(meta, SET);
    const edit = new Map(schema.header.map((h) => [h.name, h.editable]));
    for (const name of ["Ref_Key", "DataVersion", "Posted", "DeletionMark", "Автор_Key", "Сделка_Type"])
      expect(edit.get(name)).toBe(false);
    expect(edit.get("Организация_Key")).toBe(true);
    expect(edit.get("СуммаДокумента")).toBe(true);
    const rows = schema.tables[0]?.fields ?? [];
    expect(rows.find((f) => f.name === "LineNumber")?.editable).toBe(false);
    expect(rows.find((f) => f.name === "Номенклатура_Key")?.editable).toBe(true);
    expect(isSystemManagedField("Posted")).toBe(true);
    expect(isSystemManagedField("Автор_Key")).toBe(true);
    expect(isSystemManagedField("Организация_Key")).toBe(false);
    expect(fieldKindOf({ name: "Товары", type: "Collection(StandardODATA.X_RowType)" })).toBe("collection");
    expect(collectionRowType("Collection(StandardODATA.X_RowType)")).toBe("X_RowType");
  });

  it("stripNs не путает нестандартные типы с Edm", () => {
    expect(fieldKindOf({ name: "A", type: "Namespace.Integer" })).not.toBe("integer");
    expect(fieldKindOf({ name: "A", type: "Unknown" })).toBe("unknown");
    expect(fieldKindOf({ name: "A", type: "Edm.Guid" })).toBe("guid");
    expect(fieldKindOf({ name: "A", type: "StandardODATA.Catalog_Контрагенты" })).toBe("reference");
  });

  it("неизвестный набор — unknown без исключений", async () => {
    const meta = await metaOf(xml);
    expect(typedFields(meta, "Document_НетТакого")).toEqual({
      entitySet: "Document_НетТакого",
      unknown: true,
      header: [],
      tables: [],
    });
  });

  it("подсказки KZ_FLOW — только своим полям, строгий enum не подменяют", async () => {
    const flow = await metaOf(`<Edmx><DataServices><Schema>
      <EntityType Name="Sale"><Property Name="ВидОперации" Type="Edm.String" /></EntityType>
      <EntityContainer><EntitySet Name="Document_РеализацияТоваровУслуг" EntityType="StandardODATA.Sale" /></EntityContainer>
    </Schema></DataServices></Edmx>`);
    const schema = typedFields(flow, "Document_РеализацияТоваровУслуг");
    const op = schema.header.find((h) => h.name === "ВидОперации");
    expect(op?.allowedValues).toBeUndefined();
    expect(op?.hints?.length).toBeGreaterThan(0);
    expect(validateTypedValue(op!, "Товары и услуги")).toEqual({ ok: true, normalized: "Товары и услуги" });
  });

  it("значение шапки не подставляется одноимённому полю другой таблицы", async () => {
    const meta = await metaOf(`<Edmx><DataServices><Schema>
      <EntityType Name="Sale">
        <Property Name="ВидОперации" Type="Edm.String" />
        <Property Name="Товары" Type="Collection(StandardODATA.Sale_RowType)" />
      </EntityType>
      <ComplexType Name="Sale_RowType"><Property Name="ВидОперации" Type="Edm.String" /></ComplexType>
      <EntityContainer><EntitySet Name="Document_РеализацияТоваровУслуг" EntityType="StandardODATA.Sale" /></EntityContainer>
    </Schema></DataServices></Edmx>`);
    const schema = typedFields(meta, "Document_РеализацияТоваровУслуг");
    expect(schema.header.find((h) => h.name === "ВидОперации")?.hints?.length).toBeGreaterThan(0);
    expect(schema.tables[0]?.fields.find((f) => f.name === "ВидОперации")?.hints).toBeUndefined();
  });

  it("TRANSFERS не добавляет таблиц", async () => {
    const funds = await metaOf(`<Edmx><DataServices><Schema>
      <EntityType Name="Opv"><Property Name="ПенсионныеВзносы" Type="Collection(StandardODATA.Opv_RowType)" /></EntityType>
      <ComplexType Name="Opv_RowType"><Property Name="Взнос" Type="Edm.Double" /></ComplexType>
      <EntityContainer><EntitySet Name="Document_ОПВПеречислениеВФонды" EntityType="StandardODATA.Opv" /></EntityContainer>
    </Schema></DataServices></Edmx>`);
    const schema = typedFields(funds, "Document_ОПВПеречислениеВФонды");
    expect(schema.tables.map((t) => t.name)).toEqual(["ПенсионныеВзносы"]);
    expect(schema.tables[0]?.transferFund).toBe("opv");
    expect(schema.tables[0]?.fields.map((f) => f.name)).toEqual(["Взнос"]);
  });
});

describe("validateTypedValue: точные типы", () => {
  it("guid: нормализует регистр, пустой — только при nullable", async () => {
    const meta = await metaOf(xml);
    expect(validateTypedValue(fieldOf(meta, "Организация_Key"), GUID.toUpperCase())).toEqual({
      ok: true,
      normalized: GUID,
    });
    expect(validateTypedValue(fieldOf(meta, "Организация_Key"), "zzz")).toMatchObject({ ok: false });
    expect(validateTypedValue(fieldOf(meta, "Организация_Key"), undefined)).toMatchObject({ ok: false });
    expect(validateTypedValue(fieldOf(meta, "ВидУчета"), "")).toMatchObject({ ok: true });
  });

  it("boolean и datetime: строгие формы, календарь и зона без сдвигов", async () => {
    const meta = await metaOf(xml);
    expect(validateTypedValue(fieldOf(meta, "Posted"), true)).toEqual({ ok: true, normalized: true });
    expect(validateTypedValue(fieldOf(meta, "Posted"), "false")).toEqual({ ok: true, normalized: false });
    expect(validateTypedValue(fieldOf(meta, "Posted"), "да")).toMatchObject({ ok: false });
    expect(validateTypedValue(fieldOf(meta, "Date"), "2026-12-16")).toEqual({
      ok: true,
      normalized: "2026-12-16T00:00:00",
    });
    expect(validateTypedValue(fieldOf(meta, "Date"), "2026-13-01")).toMatchObject({ ok: false });
    expect(validateTypedValue(fieldOf(meta, "Date"), "2026-02-30")).toMatchObject({ ok: false });
    expect(validateTypedValue(fieldOf(meta, "Date"), "2026-12-16T10:00:00+05:00")).toEqual({
      ok: true,
      normalized: "2026-12-16T10:00:00+05:00",
    });
  });

  it("integer: Int64 строкой, дробь и пробелы недопустимы", async () => {
    const meta = await metaOf(xml);
    const qty = fieldOf(meta, "КратностьВзаиморасчетов");
    expect(validateTypedValue(qty, 5)).toEqual({ ok: true, normalized: 5 });
    expect(validateTypedValue(qty, "5")).toEqual({ ok: true, normalized: 5 });
    expect(validateTypedValue(qty, "1")).toEqual({ ok: true, normalized: 1 });
    expect(validateTypedValue(qty, 5.5)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("дробь"),
    });
    expect(validateTypedValue(qty, "5.0")).toMatchObject({ ok: false });
    expect(validateTypedValue(qty, "1 2")).toMatchObject({ ok: false });
    expect(validateTypedValue(qty, "9007199254740993")).toMatchObject({ ok: false });
    const small: TypedField = { ...qty, type: "Edm.Int16", kind: "integer" };
    expect(validateTypedValue(small, 40000)).toMatchObject({ ok: false });
    expect(validateTypedValue(small, 100)).toMatchObject({ ok: true });
  });

  it("decimal: 100.0 явно десятичное, пробелы и 1,23.45 — ошибка", async () => {
    const meta = await metaOf(xml);
    const sum = fieldOf(meta, "СуммаТочная");
    expect(validateTypedValue(sum, 100)).toEqual({ ok: true, normalized: 100 });
    expect(validateTypedValue(sum, "100.00")).toEqual({ ok: true, normalized: "100.00" });
    expect(validateTypedValue(sum, "100.0")).toEqual({ ok: true, normalized: "100.0" });
    expect(validateTypedValue(sum, "10000,50")).toEqual({ ok: true, normalized: "10000.50" });
    expect(validateTypedValue(sum, "1 2")).toMatchObject({ ok: false });
    expect(validateTypedValue(sum, "1,23.45")).toMatchObject({ ok: false });
    expect(validateTypedValue(sum, "100.001")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("scale=2"),
    });
    expect(validateTypedValue(sum, "1e3")).toMatchObject({ ok: false });
    const narrow: TypedField = { ...sum, precision: 5, scale: 2 };
    expect(validateTypedValue(narrow, "123.45")).toMatchObject({ ok: true });
    expect(validateTypedValue(narrow, "1234.56")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("precision=5"),
    });
  });

  it("double: целые и дробные провода, мусор — ошибка", async () => {
    const meta = await metaOf(xml);
    const sum = fieldOf(meta, "СуммаДокумента");
    expect(validateTypedValue(sum, 100)).toMatchObject({ ok: true });
    expect(validateTypedValue(sum, 100.25)).toMatchObject({ ok: true });
    expect(validateTypedValue(sum, "100.25")).toMatchObject({ ok: true, normalized: 100.25 });
    expect(validateTypedValue(sum, "1 2")).toMatchObject({ ok: false });
    expect(validateTypedValue(sum, "1,23.45")).toMatchObject({ ok: false });
  });

  it("строки: maxLength, БИН и КНП с нулями — строки", async () => {
    const meta = await metaOf(xml);
    expect(validateTypedValue(fieldOf(meta, "Number"), "СЧ-1")).toMatchObject({ ok: true });
    expect(validateTypedValue(fieldOf(meta, "Number"), "1234567890")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("maxLength=9"),
    });
    expect(validateTypedValue(fieldOf(meta, "КодНазначенияПлатежа"), "911")).toMatchObject({ ok: true });
    expect(validateTypedValue(fieldOf(meta, "КодНазначенияПлатежа"), "010")).toMatchObject({ ok: true });
    expect(validateTypedValue(fieldOf(meta, "КодНазначенияПлатежа"), "91")).toMatchObject({ ok: false });
    expect(validateTypedValue(fieldOf(meta, "БИН"), "001234567890")).toMatchObject({
      ok: true,
      normalized: "001234567890",
    });
  });

  it("перечисления: строго из EnumType, без него — любая строка", async () => {
    const meta = await metaOf(xml);
    expect(validateTypedValue(fieldOf(meta, "ВидОперации"), "Товары")).toMatchObject({ ok: true });
    const bad = validateTypedValue(fieldOf(meta, "ВидОперации"), "Покупка");
    expect(bad).toMatchObject({ ok: false });
    if (!bad.ok) {
      expect(bad.reason).toContain("Товары, Услуги");
      expect(bad.reason).not.toContain("Покупка");
    }
    expect(validateTypedValue(fieldOf(meta, "ВидУчета"), "ЧтоУгодно")).toMatchObject({ ok: true });
  });

  it("ошибки не возвращают ввод пользователя", async () => {
    const meta = await metaOf(xml);
    const marker = "ВВОД-МАРКЕР-9z9";
    const bad = validateTypedValue(fieldOf(meta, "Организация_Key"), marker);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).not.toContain(marker);
    const badEnum = validateTypedValue(fieldOf(meta, "ВидОперации"), marker);
    expect(badEnum.ok).toBe(false);
    if (!badEnum.ok) expect(badEnum.reason).not.toContain(marker);
  });

  it("табличная часть — массивом строк, системные поля проверяются так же", async () => {
    const meta = await metaOf(xml);
    const schema = typedFields(meta, SET);
    expect(schema.header.find((h) => h.name === "Товары")).toBeUndefined();
    const collection = {
      name: "Товары",
      type: "Collection(StandardODATA.Document_ТестПродажа_Товары_RowType)",
      nullable: true,
    } as TypedField;
    expect(validateTypedValue(collection, [{ a: 1 }])).toMatchObject({ ok: false });
    const ref = schema.header.find((h) => h.name === "Ref_Key")!;
    expect(ref.editable).toBe(false);
    expect(validateTypedValue(ref, "не guid")).toMatchObject({ ok: false });
    expect(validateTypedValue(ref, GUID)).toMatchObject({ ok: true });
  });
});
