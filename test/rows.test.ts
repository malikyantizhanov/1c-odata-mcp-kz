import { describe, it, expect } from "vitest";
import { kzInvoiceRows, type KzInvoiceLine } from "../src/tools/write-kz.js";
import { baseStore, fake1C, id, SERVICE, SERVICE_NAME, UNIT, VAT16, VAT_NONE } from "./support/fake-1c.js";

const itemRef = id(310);
function fixture() {
  const store = baseStore();
  store.Catalog_Номенклатура!.push({
    Ref_Key: itemRef,
    Description: "Материалы",
    Услуга: false,
    БазоваяЕдиницаИзмерения_Key: UNIT,
  });
  return fake1C({ store });
}
const item = (over: Partial<KzInvoiceLine> = {}): KzInvoiceLine => ({
  nomenclatureRef: itemRef,
  quantity: 2,
  price: 58,
  vatRate: "16%",
  ...over,
});
const service = (over: Partial<KzInvoiceLine> = {}): KzInvoiceLine =>
  item({ nomenclatureRef: SERVICE, vatRate: "без НДС", ...over });
describe("Строки счёта в базе РК", () => {
  it("разделяет товары и услуги, нумерует раздельно, ставки задаёт ссылками", async () => {
    const { conn } = fixture();
    const data = await kzInvoiceRows(
      conn,
      [service(), item(), service({ content: "Сопровождение" }), item({ quantity: 3 })],
      true,
    );
    expect(data.services).toMatchObject([
      {
        LineNumber: 1,
        Номенклатура_Key: SERVICE,
        Содержание: SERVICE_NAME,
        СтавкаНДС_Key: VAT_NONE,
        СуммаНДС: 0,
      },
      { LineNumber: 2, Содержание: "Сопровождение", Сумма: 116 },
    ]);
    expect(data.goods).toMatchObject([
      {
        LineNumber: 1,
        Номенклатура_Key: itemRef,
        ЕдиницаИзмерения_Key: UNIT,
        Коэффициент: 1,
        СтавкаНДС_Key: VAT16,
        СуммаНДС: 16,
        Сумма: 116,
      },
      { LineNumber: 2, Сумма: 174, СуммаНДС: 24 },
    ]);
    expect(data.total).toBe(522);
    for (const row of [...data.services, ...data.goods]) {
      expect(row).not.toHaveProperty("СтавкаНДС");
      expect(row).not.toHaveProperty("СчетУчета_Key");
    }
  });

  it.each([true, false])(
    "сохраняет точную сумму строк, НДС сверху или внутри, sumIncludesVat=%s",
    async (included) => {
      const { conn } = fixture();
      const result = await kzInvoiceRows(
        conn,
        [item({ quantity: 3, price: 33.333 }), service({ price: 0.11, quantity: 3 })],
        included,
      );
      expect(result.goods[0]).toMatchObject({ Сумма: 100, СуммаНДС: included ? 13.79 : 16 });
      expect(result.services[0]).toMatchObject({ Сумма: 0.33, СуммаНДС: 0 });
      expect(result.total).toBe(included ? 100.33 : 116.33);
    },
  );

  it("без НДС не добавляет ставку и не требует справочник", async () => {
    const { conn, gets } = fixture();
    const result = await kzInvoiceRows(conn, [service({ content: "Новая строка" })], false);
    expect(result.withVat).toBe(false);
    expect(result.services[0]).toMatchObject({ Содержание: "Новая строка", СуммаНДС: 0 });
    expect(result.services[0]).not.toHaveProperty("СтавкаНДС_Key");
    expect(gets.some((p) => p.includes("СтавкиНДС"))).toBe(false);
  });
  it("не теряет строку при неизвестной ссылке на номенклатуру", async () => {
    const f = fixture();
    await expect(
      kzInvoiceRows(f.conn, [service(), item({ nomenclatureRef: id(389) })], true),
    ).rejects.toThrow(/Номенклатура не найдена/);
    expect(f.posts).toHaveLength(0);
  });
  it("не подставляет налог по умолчанию при отсутствующей ставке", async () => {
    const { conn } = fixture();
    await expect(kzInvoiceRows(conn, [item({ vatRate: "12%" })], true)).rejects.toThrow(/Ставки НДС/);
  });
});
