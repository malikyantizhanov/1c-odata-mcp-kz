import { expect, it } from "vitest";
import { prepareRest } from "../src/core/prepare/rest.js";
import { baseStore, fake1C, id, ORG, BUYER, SERVICE_NAME, VAT16 } from "./support/fake-1c.js";
import { availableVatChoices } from "../src/tools/write-kz.js";
const other = id(780);

function setup() {
  const s = baseStore();
  s.Catalog_Организации![0]!.НомерСвидетельстваПоНДС = "54321";
  const initial = s.Catalog_СтавкиНДС!.find((r) => r.Ref_Key === VAT16)!;
  Object.assign(initial, { Code: "A", Ставка: 16 });
  s.Catalog_СтавкиНДС!.push(
    { Ref_Key: other, Description: "16 %", Code: "B", Ставка: 16, DeletionMark: false },
    { Ref_Key: id(781), Description: "16%", Code: "C", Ставка: 16, DeletionMark: true },
    { Ref_Key: id(782), Description: "16%", Code: "D", Ставка: 12, DeletionMark: false },
    { Ref_Key: id(783), Description: "16%", Code: "E", Ставка: 16 },
  );
  const f = fake1C({ store: s, readOnly: true, honorSelect: true });
  const run = (rows: Record<string, unknown>[]) =>
    prepareRest(f.conn, {
      target: "quick-invoice",
      organization: ORG,
      date: "2026-12-01",
      draft: {
        buyer: BUYER,
        lines: rows.map((fields) => ({
          name: SERVICE_NAME,
          quantity: 1,
          price: 42,
          vatRate: "16%",
          ...fields,
        })),
      },
    });
  return { f, run };
}

it("одна ставка и разные ссылки: в вариантах только действующие с согласованным числом", async () => {
  const { f } = setup();
  const options = await availableVatChoices(f.conn, ["16%", "0%"]);
  expect(options.get("16%")?.map((v) => v.code)).toEqual(["A", "B"]);
  expect(options.get("0%")).toEqual([]);
  expect(f.gets.filter((u) => u.includes("Catalog_СтавкиНДС"))).toHaveLength(1);
});
it("не подставляет последнюю ставку, если не хватает первичных данных для выбора", async () => {
  const { f, run } = setup();
  const pending = await run([{}]);
  expect(pending).toMatchObject({
    ready: false,
    questions: expect.arrayContaining([
      expect.objectContaining({
        field: "lines[0].vat_rate",
        options: expect.arrayContaining([
          expect.objectContaining({ id: VAT16, label: expect.stringContaining("A") }),
          expect.objectContaining({ id: other, label: expect.stringContaining("B") }),
        ]),
      }),
    ]),
    fieldOptions: expect.arrayContaining([
      expect.objectContaining({ path: "/draft/lines/0/vatRateRef", value: VAT16 }),
      expect.objectContaining({ path: "/draft/lines/0/vatRateRef", value: other }),
    ]),
  });
  expect(pending.writeWith).toBeUndefined();
  expect(f.posts).toHaveLength(0);
});
it("оставляет две разные проверенные ссылки одного процента в своих строках", async () => {
  const { run } = setup();
  const prepared = await run([{ vatRateRef: VAT16 }, { vatRateRef: other }]);
  expect(prepared.questions).toEqual([]);
  expect(prepared).toMatchObject({
    ready: true,
    writeWith: {
      args: {
        lines: [
          { vatRate: "16%", vatRateRef: VAT16 },
          { vatRate: "16%", vatRateRef: other },
        ],
      },
    },
  });
});
it.each([id(781), id(782), id(783), id(784)])("не принимает недоступную ставку %s", async (v) => {
  const { run } = setup();
  const prepared = await run([{ vatRateRef: v }]);
  expect(prepared.ready).toBe(false);
  expect(prepared).not.toHaveProperty("writeWith");
  expect(prepared).toMatchObject({
    validationIssues: expect.arrayContaining([
      expect.objectContaining({ path: "/draft/lines/0/vatRateRef" }),
    ]),
  });
});
