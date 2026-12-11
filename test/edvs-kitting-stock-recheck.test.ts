import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";
import { EDVS, ESF, ITEMS, SOURCES, VS, rows, type Plan } from "../src/tools/edvs-plan.js";
import { args, fixture, first, READ, WRITE } from "./support/edvs.js";
import { id, type Row } from "./support/fake-1c.js";

function data(result: CallToolResult): Row {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as Row;
}

it.each(["ссылка", "текст"])(
  "партия по номеру и строке ЭСФ доходит в сохранённую строку: %s",
  async (via) => {
    const f = fixture();
    const invoice = f.store[ESF]![0]!;
    invoice.Number = "Учебная-А";
    for (const balance of f.store[VS + "/Balance"]!) balance.КоличествоBalance = 5;
    const part = rows(f.kit.Комплектующие)[0]!;
    const field = "lot_" + part.Номенклатура_Key + "_" + part.ЕдиницаИзмерения_Key;
    const missing = data(
      await f.call(READ, { ...args, lotChoices: { [field]: "ЭСФ № Учебная-А, строка 9" } }),
    );
    expect(missing.status).toBe("review");
    expect(f.posts).toEqual([]);
    const request = {
      ...args,
      lotChoices: { [field]: via === "ссылка" ? first : "ЭСФ № Учебная-А, строка 1" },
    };
    const result = data(await f.call(READ, request));
    expect(result.status).toBe("ready");
    expect(result.plan.batches[0]).toMatchObject({ ref: invoice.Ref_Key, lines: [1] });
    const input = { ...request, plan: result.plan };
    const pre = data(await f.call(WRITE, input));
    const written = data(await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true }));
    const saved = f.store[EDVS]!.find((d) => d.Ref_Key === written.ref)!;
    expect(saved.Posted).toBe(false);
    expect(rows(saved.ИсходныеТовары)).toHaveLength(1);
    expect(rows(saved.ИсходныеТовары)[0]).toMatchObject({ ИсточникПроисхождения_Key: first, Количество: 3 });
  },
);

function replacement() {
  const f = fixture();
  const original = f.store[ITEMS]![1]!;
  const sku = id(96011),
    origin = id(96012),
    batch = id(96013);
  f.store[ITEMS]!.push({ ...original, Ref_Key: sku, Description: "Опора для замены" });
  const balance = f.store[VS + "/Balance"]![0]!;
  for (const row of f.store[VS + "/Balance"]!) row.КоличествоBalance = 0;
  f.store[VS + "/Balance"]!.push({
    ...balance,
    Номенклатура: sku,
    ИсточникПроисхождения_Key: origin,
    ДокументПартии: batch,
    КоличествоBalance: 4,
  });
  f.store[SOURCES]!.push({
    ...f.store[SOURCES]![0],
    Ref_Key: origin,
    Номенклатура: sku,
    ДокументПартии: batch,
  });
  const sample = f.store[ESF]![0]!;
  const invoice = {
    ...sample,
    Ref_Key: batch,
    Number: "УЧ-ЗАМ",
    DeletionMark: false,
    Posted: true,
    Товары: [
      {
        ...rows(sample.Товары)[0],
        LineNumber: 1,
        ИсточникПроисхождения_Key: origin,
        ТоварНаименование: "Опора для замены",
      },
    ],
  };
  f.store[ESF]!.push(invoice);
  const group = original.Ref_Key + "_" + balance.ЕдиницаИзмерения_Key;
  const request = {
    ...args,
    answers: { ["edvs_stock_" + group]: "Опора для замены", ["edvs_quantity_" + group]: "3" },
  };
  return { f, request, invoice, sku, origin };
}

it("при пересчёте показывает название исходной единицы, у которой в классификаторе нет кода", async () => {
  const f = fixture();
  const part = rows(f.kit.Комплектующие)[0]!;
  const original = f.store.Catalog_КлассификаторЕдиницИзмерения![0]!;
  original.Description = "Упаковка большая";
  original.Code = "";
  const other = { Ref_Key: id(96613), Code: "796", Description: "Штука" };
  f.store.Catalog_КлассификаторЕдиницИзмерения!.push(other);
  for (const balance of f.store[VS + "/Balance"]!) {
    balance.ЕдиницаИзмерения_Key = other.Ref_Key;
    balance.КоличествоBalance = 20;
  }
  const key = part.Номенклатура_Key + "_" + part.ЕдиницаИзмерения_Key;
  const result = data(await f.call(READ, { ...args, answers: { ["edvs_stock_" + key]: other.Ref_Key } }));
  const q = rows(result.choices).find((choice) => choice.field === "edvs_quantity_" + key);
  expect(q?.input_type).toBe("number");
  expect(q?.question).toContain(original.Description);
  expect(q?.question).not.toContain(original.Ref_Key);
});

it.each(["нет строки", "пометка удаления"])(
  "изменение ЭСФ замены после предпросмотра требует новой карточки: %s",
  async (change) => {
    const { f, request, invoice, sku, origin } = replacement();
    const checked = data(await f.call(READ, request));
    expect(checked.status).toBe("ready");
    const plan = checked.plan as Plan;
    expect(rows(plan.document.ИсходныеТовары)[0]).toMatchObject({
      Товар: sku,
      ИсточникПроисхождения_Key: origin,
      Количество: 3,
    });
    const input = { ...request, plan };
    const pre = data(await f.call(WRITE, input));
    if (change === "нет строки") invoice.Товары.length = 0;
    else invoice.DeletionMark = true;
    const result = await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true });
    const spent = f.store[EDVS]!.filter((doc) => doc.ДокументОснование === args.basisRef).flatMap((doc) =>
      rows(doc.ИсходныеТовары),
    );
    expect(spent.filter((r) => r.ИсточникПроисхождения_Key === origin)).toEqual([]);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ needsNewCard: true });
    expect(f.posts).toEqual([]);
    expect(f.patches).toEqual([]);
    expect(f.actions).toEqual([]);
  },
);

it.each(["0", "0,5", "1", "2"])(
  "сохраняет указанную часть остатка и заменяет ровно недостающее: %s",
  async (literal) => {
    const { f, sku } = replacement();
    const part = rows(f.kit.Комплектующие)[0]!;
    const group = part.Номенклатура_Key + "_" + part.ЕдиницаИзмерения_Key;
    const stock = "edvs_stock_" + group;
    f.store[VS + "/Balance"]![0]!.КоличествоBalance = 2;
    const decision = rows(data(await f.call(READ, args)).choices).find((q) => q.field === stock);
    expect(decision).toMatchObject({ allow_custom: true, input_type: "number", min: 0, max: 2 });
    const kept = Number(literal.replace(",", "."));
    const rest = Number(part.Количество) - kept;
    const answers = {
      [stock]: literal,
      ["edvs_replacement_" + group]: sku,
      ["edvs_quantity_" + group]: String(rest),
    };
    const request = { ...args, answers };
    const plan = data(await f.call(READ, request)).plan as Plan;
    const input = { ...request, plan };
    const pre = data(await f.call(WRITE, input));
    const done = data(await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true }));
    const doc = f.store[EDVS]!.find((d) => d.Ref_Key === done.ref)!;
    const lines = rows(doc.ИсходныеТовары);
    expect(
      lines
        .filter((r) => r.Товар === part.Номенклатура_Key)
        .reduce((sum, r) => sum + Number(r.Количество), 0),
    ).toBe(kept);
    expect(lines.filter((r) => r.Товар === sku).reduce((sum, r) => sum + Number(r.Количество), 0)).toBe(rest);
    expect(doc.ОбщаяСуммаТоваров).toBe(100.01);
    expect(f.actions).toEqual([]);
  },
);
