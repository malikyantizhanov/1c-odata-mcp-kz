import { describe, it, expect, vi } from "vitest";
import { classify, loadMetadata } from "../src/odata/metadata.js";
import { fake1C } from "./support/fake-1c.js";

it("describe_entity публикует только числовой MaxLength из EDMX", async () => {
  const set = "Catalog_Test";
  const xml = `<Edmx><DataServices><Schema>
    <EntityType Name="Test">
      <Property Name="Code" Type="Edm.String" MaxLength="025" />
      <Property Name="Empty" Type="Edm.String" MaxLength="0" />
      <Property Name="Description" Type="Edm.String" MaxLength="Max" />
      <Property Name="Comment" Type="Edm.String" />
    </EntityType>
    <EntityContainer><EntitySet Name="${set}" EntityType="StandardODATA.Test" /></EntityContainer>
  </Schema></DataServices></Edmx>`;
  const db = fake1C();
  const meta = await loadMetadata({ getText: async () => xml } as never);
  const fields = [
    { name: "Code", maxLength: 25 },
    { name: "Empty", maxLength: 0 },
    { name: "Description" },
    { name: "Comment" },
  ].map((p) => ({ ...p, type: "Edm.String", nullable: true }));
  expect(meta.entities.get(set)?.properties).toStrictEqual(fields);
  vi.mocked(db.conn.getMetadata).mockResolvedValue(meta);
  const res = await db.call("read.schema.describe_entity", { entitySet: set });
  expect(res.structuredContent?.fields).toStrictEqual(fields);
});

describe("classify — класс объекта по префиксу EntitySet", () => {
  it("Catalog_ → catalog + shortName", () => {
    expect(classify("Catalog_Контрагенты")).toEqual({ class: "catalog", shortName: "Контрагенты" });
  });
  it("Document_ → document", () => {
    expect(classify("Document_РеализацияТоваровУслуг").class).toBe("document");
  });
  it("AccountingRegister_ → accountingRegister", () => {
    expect(classify("AccountingRegister_Типовой").class).toBe("accountingRegister");
  });
  it("неизвестный префикс → other (имя как есть)", () => {
    expect(classify("Foo_Bar")).toEqual({ class: "other", shortName: "Foo_Bar" });
  });
});
