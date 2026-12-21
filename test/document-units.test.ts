import { describe, expect, it } from "vitest";
import { fillDocumentUnits } from "../src/core/document-units.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch } from "../src/rest/router.js";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";
import type { OnecBody } from "../src/core/mapping.js";

const parent = "Document_ПоступлениеТоваровУслуг";
const child = "Document_ЗаявлениеОВвозеТоваровИУплатеКосвенныхНалогов";
const unit = "Catalog_КлассификаторЕдиницИзмерения";
const sku = "Catalog_Номенклатура";
const row = { Номенклатура_Key: id(901), Количество: 2.125 };
const typed = (name: string) => ({
  name,
  type:
    name.endsWith("_Key") || name === "Ref_Key"
      ? "Edm.Guid"
      : name === "Posted" || name === "DeletionMark"
        ? "Edm.Boolean"
        : "Edm.Double",
});
const nav = (name: string, toType: string) => ({ name, toType, collection: false });
function fixture() {
  const store = baseStore();
  store[unit] = [
    { Ref_Key: id(902), Description: "кг", DeletionMark: false },
    { Ref_Key: id(903), Description: "коробка", DeletionMark: false },
  ];
  store[sku] = [
    {
      Ref_Key: id(901),
      Description: "Товар",
      DeletionMark: false,
      Услуга: false,
      БазоваяЕдиницаИзмерения_Key: id(902),
    },
  ];
  store[parent] = [
    {
      Ref_Key: id(904),
      Организация_Key: ORG,
      DeletionMark: false,
      Posted: false,
      Товары: [{ ...row, ЕдиницаИзмерения_Key: id(903), Коэффициент: 2.5 }],
    },
  ];
  store[child] = [];
  const part = {
    properties: [
      "Номенклатура_Key",
      "ЕдиницаИзмерения_Key",
      "Коэффициент",
      "Количество",
      "ДокументОснование_Key",
      "LineNumber",
    ].map(typed),
    navigations: [nav("Номенклатура", sku), nav("ЕдиницаИзмерения", unit), nav("ДокументОснование", parent)],
  };
  const header = (type: string) => ({
    entitySet: type,
    properties: [
      ...["Ref_Key", "Организация_Key", "DeletionMark", "Posted", "ДокументОснование_Key"].map(typed),
      { name: "Товары", type: "Collection(StandardODATA." + type + "_Товары_RowType)" },
    ],
    navigations: [nav("ДокументОснование", parent)],
  });
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [parent]: header(parent),
      [child]: header(child),
      [parent + "_Товары"]: part,
      [child + "_Товары"]: part,
      [sku]: {
        properties: Object.keys(store[sku]![0]!).map(typed),
        navigations: [nav("БазоваяЕдиницаИзмерения", unit)],
      },
    },
  });
  const prepare = async (args: Row = {}, type = child, basis = true) => {
    const mapped: OnecBody = {
      fields: { Организация_Key: ORG, ...(basis ? { ДокументОснование_Key: id(904) } : {}) },
      tables: { Товары: [{ ...row, ...args }] },
    };
    const notes = await fillDocumentUnits(f.conn, type, mapped);
    return { item: mapped.tables.Товары![0]!, notes };
  };
  return { f, store, prepare };
}
describe("единица в документе из строки основания или активной номенклатуры", () => {
  it("берёт фактическую единицу основания и дробный коэффициент без изменения количества", async () => {
    const { prepare } = fixture();
    const x = await prepare();
    expect(x.item).toEqual({ ...row, ЕдиницаИзмерения_Key: id(903), Коэффициент: 2.5 });
    expect(x.notes.join(" ")).toContain("основани");
  });
  it("без основания использует базовую единицу и коэффициент 1", async () => {
    const { prepare } = fixture();
    const x = await prepare({}, parent, false);
    expect(x.item).toEqual({ ...row, ЕдиницаИзмерения_Key: id(902), Коэффициент: 1 });
  });
  it.each(["source", "sku", "unit", "org", "different item", "ambiguous"])(
    "пропускает неподходящие значения %s",
    async (test) => {
      const { prepare, store } = fixture();
      const s = store[parent]![0]!;
      if (test === "source") s.DeletionMark = true;
      if (test === "org") s.Организация_Key = id(999);
      if (test === "sku") store[sku]![0]!.DeletionMark = true;
      if (test === "unit") store[unit]![1]!.DeletionMark = true;
      if (test === "different item") s.Товары[0].Номенклатура_Key = id(820);
      if (test === "ambiguous") s.Товары.push({ ...s.Товары[0], Коэффициент: 2 });
      expect((await prepare()).item).toEqual(row);
    },
  );
  it("не заменяет явно изменённое или очищенное значение", async () => {
    const { prepare } = fixture();
    for (const user of [
      { ЕдиницаИзмерения_Key: id(902) },
      { Коэффициент: 3 },
      { ЕдиницаИзмерения_Key: null },
      { Коэффициент: 0 },
    ])
      expect((await prepare(user)).item).toEqual({ ...row, ...user });
  });
  it("тип единицы строки и справочник основания должны совпадать", async () => {
    const { f, prepare } = fixture();
    const m = await f.conn.getMetadata();
    const p = m.entities.get(parent + "_Товары")!;
    p.navigations = p.navigations.map((x) =>
      x.name === "ЕдиницаИзмерения" ? { ...x, toType: "Catalog_ПрочиеЕдиницы" } : x,
    );
    expect((await prepare()).item).toEqual(row);
  });
  it("в REST-предпросмотре единица и коэффициент попадают в подписываемую строку до подтверждения", async () => {
    const { f } = fixture();
    const res = await dispatch(
      {
        conn: f.conn,
        channel: "http",
        confirm: { configured: true, authorized: true },
        operations: new MemoryOperationStore(),
      },
      {
        method: "POST",
        path: "/v1/documents/import-declarations",
        body: { Организация_Key: ORG, ДокументОснование_Key: id(904), Товары: [row] },
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toMatchObject({
      payload: { Товары: [{ ...row, ЕдиницаИзмерения_Key: id(903), Коэффициент: 2.5 }] },
    });
    expect(f.posts).toEqual([]);
  });
});
