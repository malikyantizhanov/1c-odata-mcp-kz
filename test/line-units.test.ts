import { describe, expect, it } from "vitest";
import { fillLineUnits } from "../src/tools/line-units.js";

/** Прод 09.12.2026, Probudget, поступление № 197: строки ТМЗ без единицы и с «К» = 0 — 1С не провела документ. */

const DOC = "Document_ПоступлениеТоваровУслуг";
const KM = "00000000-0000-4000-8000-0000000000a1";
const PCS = "00000000-0000-4000-8000-0000000000a2";
const WIRE = "00000000-0000-4000-8000-0000000000b1";
const NO_UNIT = "00000000-0000-4000-8000-0000000000b2";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const prop = (name: string, type = "Edm.String") => ({ name, type, nullable: true });

const em = {
  entitySet: DOC,
  properties: [
    prop("Товары", `Collection(StandardODATA.${DOC}_Товары_RowType)`),
    prop("Услуги", `Collection(StandardODATA.${DOC}_Услуги_RowType)`),
  ],
  navigations: [],
};
const conn = () => {
  const reads: string[] = [];
  return {
    reads,
    getMetadata: async () => ({
      entities: new Map([
        [
          `${DOC}_Товары`,
          {
            entitySet: `${DOC}_Товары`,
            properties: ["Номенклатура_Key", "ЕдиницаИзмерения_Key", "Коэффициент", "Количество"].map((n) =>
              prop(n),
            ),
            navigations: [],
          },
        ],
        [
          `${DOC}_Услуги`,
          { entitySet: `${DOC}_Услуги`, properties: [prop("Номенклатура_Key")], navigations: [] },
        ],
      ]),
    }),
    client: {
      getEntity: async (path: string) => {
        reads.push(path);
        if (path.includes(WIRE)) return { Ref_Key: WIRE, БазоваяЕдиницаИзмерения_Key: KM };
        if (path.includes(NO_UNIT)) return { Ref_Key: NO_UNIT, БазоваяЕдиницаИзмерения_Key: EMPTY };
        throw new Error("not found");
      },
    },
  };
};

describe("fillLineUnits", () => {
  it("строка без единицы и с К = 0 — базовая единица номенклатуры и К = 1; номенклатура читается один раз", async () => {
    const c = conn();
    const { payload, notes } = await fillLineUnits(c as never, em as never, {
      Товары: [
        { Номенклатура_Key: WIRE, ЕдиницаИзмерения_Key: EMPTY, Коэффициент: 0, Количество: 3.54 },
        { Номенклатура_Key: WIRE, Количество: 3.537 },
        { Номенклатура_Key: WIRE, ЕдиницаИзмерения_Key: KM, Коэффициент: 0, Количество: 1 },
      ],
      Услуги: [{ Номенклатура_Key: WIRE }],
    });
    expect(payload["Товары"]).toEqual([
      { Номенклатура_Key: WIRE, ЕдиницаИзмерения_Key: KM, Коэффициент: 1, Количество: 3.54 },
      { Номенклатура_Key: WIRE, ЕдиницаИзмерения_Key: KM, Коэффициент: 1, Количество: 3.537 },
      { Номенклатура_Key: WIRE, ЕдиницаИзмерения_Key: KM, Коэффициент: 1, Количество: 1 },
    ]);
    expect(payload["Услуги"]).toEqual([{ Номенклатура_Key: WIRE }]); // без колонок единицы — не трогаем
    expect(c.reads).toHaveLength(1);
    expect(notes.join(" ")).toMatch(/подставлены из базовой единицы номенклатуры: Товары: строки 1, 2, 3/);
  });

  it("заданные единица и К не меняются; чужая единица без К и номенклатура без базовой — заметка, без угадывания", async () => {
    const c = conn();
    const rows = [
      { Номенклатура_Key: WIRE, ЕдиницаИзмерения_Key: PCS, Коэффициент: 1000 },
      { Номенклатура_Key: WIRE, ЕдиницаИзмерения_Key: PCS, Коэффициент: 0 },
      { Номенклатура_Key: NO_UNIT },
      { Количество: 1 },
    ];
    const { payload, notes } = await fillLineUnits(c as never, em as never, { Товары: rows });
    expect(payload["Товары"]).toEqual(rows);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/Коэффициент единицы не заполнен \(Товары, строка 2; Товары, строка 3\)/);
  });
});
