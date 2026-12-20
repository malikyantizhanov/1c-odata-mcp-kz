import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, fake1C, id, KZT, ORG, BUYER } from "./support/fake-1c.js";

const sources = [
  ["e-docs/e-invoices", "Document_ЭСФ", "СчетФактура", "Document_СчетФактураПолученный"],
  [
    "documents/vat-invoices-received",
    "Document_СчетФактураПолученный",
    "ДокументОснование",
    "Document_ПоступлениеТоваровУслуг",
  ],
  [
    "documents/vat-invoices-issued",
    "Document_СчетФактураВыданный",
    "ДокументОснование",
    "Document_РеализацияТоваровУслуг",
  ],
] as const;

for (const [resource, entity, key, type] of sources) {
  async function list(published: boolean) {
    const store = baseStore();
    const link = { [key]: id(5004), [key + "_Type"]: "StandardODATA." + type };
    const more =
      entity === "Document_ЭСФ"
        ? { Направление: "Входящий", Статус: "Принят", РегистрационныйНомер: "SYNTH-EX-92" }
        : {};
    const doc = {
      Ref_Key: id(5003),
      Number: "D-02",
      Date: "2026-12-04T00:00:00",
      Posted: true,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      СуммаДокумента: 180,
      ВалютаДокумента_Key: KZT,
      ...link,
      ...more,
    };
    store[entity] = [doc, { ...doc, Ref_Key: id(5005), DeletionMark: true }];
    const properties = Object.keys(doc)
      .filter((name) => published || name !== key + "_Type")
      .map((name) => ({ name }));
    const f = fake1C({ store, honorSelect: true, entities: { [entity]: { properties } } });
    const resp = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "GET", path: "/v1/" + resource },
    );
    expect(resp.status).toBe(200);
    expect(f.posts).toHaveLength(0);
    const rows = (resp.body as { data: { id: string; attributes?: Record<string, unknown> }[] }).data;
    expect(rows.map((x) => x.id)).toEqual([id(5003)]);
    return { attributes: rows[0]?.attributes ?? {}, link, more };
  }
  it(resource + " exposes the typed document link in a regular list", async () => {
    const { attributes, link, more } = await list(true);
    expect(attributes).toMatchObject({ ...link, ...more });
  });
  it(resource + " never treats an untyped reference as the complete relationship", async () => {
    const { attributes } = await list(false);
    expect(attributes).not.toHaveProperty(key + "_Type");
    expect(attributes).not.toHaveProperty(key);
  });
}
