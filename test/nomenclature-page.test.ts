import { it, expect } from "vitest";
import { baseStore, fake1C, id } from "./support/fake-1c.js";

it("возвращает артикул с ведущими нулями и пропускает удаленные позиции", async () => {
  const set = "Catalog_Номенклатура";
  const items = Array.from({ length: 3 }, (_, i) => ({
    Ref_Key: id(701 + i),
    Description: "Item " + i,
    Артикул: "00" + i,
    DeletionMark: i === 1,
    IsFolder: false,
  }));
  const fields = ["Ref_Key", "Description", "Артикул", "DeletionMark", "IsFolder"].map((name) => ({
    name,
    type: name === "IsFolder" || name === "DeletionMark" ? "Edm.Boolean" : "Edm.String",
  }));
  const f = fake1C({
    store: { ...baseStore(), [set]: items },
    entities: { [set]: { entitySet: set, properties: fields, navigations: [] } },
  });
  const first = await f.call("read.nomenclature.list_nomenclature", { limit: 1 });
  expect(first.structuredContent, JSON.stringify(first.content)).toMatchObject({
    rows: [{ article: "000" }],
    nextOffset: 1,
    truncated: true,
  });
  const next = await f.call("read.nomenclature.list_nomenclature", { limit: 1, offset: 1 });
  expect(next.structuredContent).toMatchObject({ rows: [{ article: "002" }], truncated: false });
});
