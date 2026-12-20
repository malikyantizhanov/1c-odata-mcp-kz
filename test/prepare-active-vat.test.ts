import { describe, expect, it } from "vitest";
import { availableVatRates, vatRateRefs } from "../src/tools/write-kz.js";
import { NotPublishedError } from "../src/odata/publication.js";
import { fake1C, id, type Row } from "./support/fake-1c.js";

/** Синтетика:GUID и названия выдуманы, клиентских данных нет. */
const VAT16 = id(901);
const VAT0 = id(902);
const VAT12 = id(903);
const EMPTY = "00000000-0000-0000-0000-000000000000";

const row = (over: Row): Row => ({ DeletionMark: false, IsFolder: false, ...over });

function vatConn(rows: Row[]) {
  return fake1C({ store: { Catalog_СтавкиНДС: rows }, honorSelect: true });
}

describe("availableVatRates: только действующие ставки одним чтением", () => {
  it("ключи — точные входные коды, значения — GUID; без запросов на ставку", async () => {
    const f = vatConn([
      row({ Ref_Key: VAT16, Description: "16%" }),
      row({ Ref_Key: VAT0, Description: "без НДС" }),
    ]);
    const res = await availableVatRates(f.conn, ["НДС16", "БезНДС"]);
    expect([...res.entries()]).toEqual([
      ["НДС16", VAT16],
      ["БезНДС", VAT0],
    ]);
    expect(f.gets.filter((g) => g.startsWith("Catalog_СтавкиНДС"))).toHaveLength(1);
    const same = await vatRateRefs(f.conn, ["НДС16", "БезНДС"]);
    expect([...same.entries()]).toEqual([...res.entries()]);
    expect(f.gets.filter((g) => g.startsWith("Catalog_СтавкиНДС")).slice(1)).toHaveLength(1);
  });

  it("повторы одного GUID с совпадающими названиями — не неоднозначность", async () => {
    const f = vatConn([
      row({ Ref_Key: VAT16, Description: "16%" }),
      row({ Ref_Key: VAT16, Description: "НДС16" }),
      row({ Ref_Key: VAT16, Description: "16%" }),
      row({ Ref_Key: VAT0, Description: "без НДС" }),
    ]);
    await expect(availableVatRates(f.conn, ["16%"])).resolves.toEqual(new Map([["16%", VAT16]]));
    await expect(vatRateRefs(f.conn, ["без НДС"])).resolves.toEqual(new Map([["без НДС", VAT0]]));
  });

  it("два действующих с одним именем и разными GUID — неоднозначно", async () => {
    const other = id(904);
    const f = vatConn([
      row({ Ref_Key: VAT16, Description: "16%" }),
      row({ Ref_Key: other, Description: "НДС16" }),
    ]);
    await expect(availableVatRates(f.conn, ["16%"])).rejects.toThrow(/Несколько действующих/);
    await expect(vatRateRefs(f.conn, ["16 %"])).rejects.toThrow(/Несколько действующих/);
  });

  it("удалено/группа/неизвестно/без GUID/противоречивый id не подходят", async () => {
    const conflict = id(910);
    const f = vatConn([
      row({ Ref_Key: VAT16, Description: "16%" }),
      row({ Ref_Key: VAT12, Description: "12%", DeletionMark: true }),
      row({ Ref_Key: id(911), Description: "10%", IsFolder: true }),
      row({ Ref_Key: id(912), Description: "5%", DeletionMark: null }),
      row({ Ref_Key: "", Description: "16%" }),
      row({ Ref_Key: EMPTY, Description: "16%" }),
      row({ Ref_Key: id(913), Description: "   " }),
      row({ Ref_Key: conflict, Description: "5%" }),
      row({ Ref_Key: conflict, Description: "5%", DeletionMark: true }),
    ]);
    await expect(availableVatRates(f.conn, ["16%"])).resolves.toEqual(new Map([["16%", VAT16]]));
    await expect(availableVatRates(f.conn, ["12%"])).rejects.toThrow(/не найдена в справочнике/);
    await expect(availableVatRates(f.conn, ["10%"])).rejects.toThrow(/не найдена в справочнике/);
    await expect(availableVatRates(f.conn, ["5%"])).rejects.toThrow(/не найдена в справочнике/);
    await expect(vatRateRefs(f.conn, ["12%"])).rejects.toThrow(/не найдена в справочнике/);
  });

  it("усечённая выборка — отказ вместо неполных ссылок", async () => {
    const many: Row[] = [
      row({ Ref_Key: VAT16, Description: "16%" }),
      row({ Ref_Key: VAT0, Description: "без НДС" }),
    ];
    for (let i = 0; i < 199; i++) many.push(row({ Ref_Key: id(1000 + i), Description: `Ставка ${i}` }));
    const f = vatConn(many);
    await expect(availableVatRates(f.conn, ["16%"])).rejects.toThrow(/неполностью/);
    await expect(vatRateRefs(f.conn, ["16%"])).rejects.toThrow(/неполностью/);
  });

  it("различия публикации справочника — NotPublishedError", async () => {
    const f = fake1C({ store: {}, honorSelect: true });
    await expect(availableVatRates(f.conn, ["16%"])).rejects.toBeInstanceOf(NotPublishedError);
    await expect(vatRateRefs(f.conn, ["16%"])).rejects.toBeInstanceOf(NotPublishedError);
  });

  it("отклонённое чтение пробрасывается без подмены ссылок", async () => {
    const f = vatConn([row({ Ref_Key: VAT16, Description: "16%" })]);
    f.failGetOn(() => new Error("чтение отклонено"));
    await expect(availableVatRates(f.conn, ["16%"])).rejects.toThrow(/чтение отклонено/);
  });
});
