import { expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { EDVS, ESF, ITEMS, SOURCES, VS, ZERO, rows, type Plan } from "../src/tools/edvs-plan.js";
import { args, fixture, first, READ, WRITE } from "./support/edvs.js";
import { id, type Row } from "./support/fake-1c.js";

function data(response: CallToolResult): Row {
  expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
  return response.structuredContent as Row;
}

it("отрицательный ответ на просьбу подтвердить беспартионное списание требует уточнения", async () => {
  const f = fixture();
  f.store[VS + "/Balance"]!.length = 0;
  const master = f.store[ITEMS]![1]!;
  master.ПризнакУчетаНаВиртуальномСкладе = null;
  master.DataVersion = "stock-sample";
  const first = data(await f.call(READ, args));
  const q = rows(first.choices).find((x) => x.field === "edvs_tracking_" + master.Ref_Key)!;
  expect(q.question).toContain("подтвердите");
  const yes = data(await f.call(READ, { ...args, answers: { [q.field]: "подтверждаю расход без партии" } }));
  expect(yes.status).toBe("ready");
  expect(rows(yes.plan.document.ИсходныеТовары)[0]?.ИсточникПроисхождения_Key).toBe(ZERO);
  const negative = { ...args, answers: { [q.field]: "нет" } };
  const no = data(await f.call(READ, negative));
  expect(no.status).toBe("review");
  expect(rows(no.choices).map((question) => question.field)).toEqual([
    "edvs_stock_" + master.Ref_Key + "_" + rows(f.kit.Комплектующие)[0]!.ЕдиницаИзмерения_Key,
  ]);
  const rejected = await f.call(WRITE, { ...negative, plan: yes.plan });
  expect(rejected.isError).toBe(true);
  expect(master.ПризнакУчетаНаВиртуальномСкладе).toBeNull();
  expect(f.patches).toEqual([]);
  expect(f.posts).toEqual([]);
});

it("при достаточном остатке с непригодным источником можно выбрать существующую замену", async () => {
  const f = fixture();
  const old = f.store[ITEMS]![1]!;
  const sku = id(95122),
    source = id(95123);
  const alternative = { ...old, Ref_Key: sku, Description: "Учебная замена" };
  f.store[ITEMS]!.push(alternative);
  const existing = f.store[SOURCES]![0]!;
  f.store[SOURCES]!.push({ ...existing, Ref_Key: source, Номенклатура: sku });
  const inventory = f.store[VS + "/Balance"]!;
  inventory.push({
    ...inventory[0],
    Номенклатура: sku,
    ИсточникПроисхождения_Key: source,
    КоличествоBalance: 5,
  });
  rows(f.store[ESF]![0]!.Товары).push({
    ...rows(f.store[ESF]![0]!.Товары)[0],
    LineNumber: 9,
    ИсточникПроисхождения_Key: source,
    ТоварНаименование: alternative.Description,
  });
  for (const s of f.store[SOURCES]!) if (s.Номенклатура === old.Ref_Key) s.DeletionMark = true;
  const unit = rows(f.kit.Комплектующие)[0]!.ЕдиницаИзмерения_Key;
  const answers = {
    ["edvs_stock_" + old.Ref_Key + "_" + unit]: alternative.Description,
    ["edvs_quantity_" + old.Ref_Key + "_" + unit]: "3",
  };
  const originallyPositive = inventory.filter((r) => r.Номенклатура === old.Ref_Key);
  const question = data(await f.call(READ, args));
  expect(
    rows(question.choices).some(
      (q) => q.field === "edvs_stock_" + old.Ref_Key + "_" + unit && q.allow_custom,
    ),
  ).toBe(true);
  const display = data(await f.call(READ, { ...args, answers }));
  // Positive control: after those unusable balances are zeroed, the very same substitute and answers work.
  for (const r of originallyPositive) r.КоличествоBalance = 0;
  const control = data(await f.call(READ, { ...args, answers }));
  expect(control.status).toBe("ready");
  expect(rows(control.plan.document.ИсходныеТовары)[0]).toMatchObject({
    Товар: sku,
    Количество: 3,
    ИсточникПроисхождения_Key: source,
  });
  expect(display.status, JSON.stringify(display)).toBe("ready");
});

it("текст ЭСФ со строкой и ссылка зачисляют расход на одну партию", async () => {
  const f = fixture();
  f.store[ESF]![0]!.Number = "A-X";
  for (const r of f.store[VS + "/Balance"]!) r.КоличествоBalance = 5;
  const normal = data(await f.call(READ, args)).plan as Plan;
  const item = rows(normal.document.ИсходныеТовары)[0]!;
  const field = "lot_" + item.Товар + "_" + item.ЕдиницаИзмерения_Key;
  const fromText = data(await f.call(READ, { ...args, lotChoices: { [field]: "ЭСФ № A-X, строка 1" } })).plan;
  const fromLink = data(await f.call(READ, { ...args, lotChoices: { [field]: first } })).plan;
  expect(fromText).toEqual(fromLink);
  const input = { ...args, lotChoices: { [field]: "ЭСФ № A-X, строка 1" }, plan: fromText };
  const pre = data(await f.call(WRITE, input));
  const done = data(await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true }));
  expect(
    rows(f.store[EDVS]!.find((d) => d.Ref_Key === done.ref)!.ИсходныеТовары)[0]?.ИсточникПроисхождения_Key,
  ).toBe(first);
});

it("две по отдельности доступные строки проверяются против общего остатка одного источника", async () => {
  const f = fixture();
  const plan = data(await f.call(READ, args)).plan as Plan;
  const inputs = rows(plan.document.ИсходныеТовары);
  const index = inputs.findIndex((r) => r.ИсточникПроисхождения_Key === first);
  expect(index).toBeGreaterThanOrEqual(0);
  const balance = f.store[VS + "/Balance"]!.find(
    (r) => r.ИсточникПроисхождения_Key === first,
  )!.КоличествоBalance;
  expect(balance).toBe(2);
  expect(inputs.map((r) => r.Количество).sort()).toEqual([1, 2]);
  const origin = inputs[index]!;
  plan.document.ИсходныеТовары = inputs.map((r) => ({
    ...origin,
    LineNumber: r.LineNumber,
    Количество: r.Количество,
    Сумма: r.Сумма,
  }));
  plan.batches = inputs.map(() => plan.batches[index]!);
  const refused = await f.call(WRITE, { ...args, plan });
  expect(refused.isError).toBe(true);
  const reason = JSON.stringify(refused.content);
  expect(reason).toContain("3");
  expect(reason).toMatch(/остат|расход|на виртуальном складе/u);
  expect(f.patches).toEqual([]);
  expect(f.posts).toEqual([]);
});

function inAnotherUnit() {
  const f = fixture(),
    sku = f.store[ITEMS]![1]!,
    part = rows(f.kit.Комплектующие)[0]!,
    other = id(95132);
  f.store.Catalog_КлассификаторЕдиницИзмерения!.push({
    Ref_Key: other,
    Code: "006",
    Description: "Учебная единица",
  });
  for (const b of f.store[VS + "/Balance"]!)
    Object.assign(b, { ЕдиницаИзмерения_Key: other, КоличествоBalance: 20 });
  const group = sku.Ref_Key + "_" + part.ЕдиницаИзмерения_Key;
  return { f, sku, part, other, field: "edvs_stock_" + group, amount: "edvs_quantity_" + group };
}

it.each([
  ["1", 1],
  ["12", 12],
  ["коэффициент 0,5", 1.5],
])("подтверждённый бухгалтером пересчёт %s сохраняет количество и стоимость", async (value, expected) => {
  const { f, other, field, amount } = inAnotherUnit();
  const q = data(await f.call(READ, { ...args, answers: { [field]: other } })).choices.find(
    (r: Row) => r.field === amount,
  );
  expect(q).toMatchObject({ input_type: "number", allow_custom: true, options: [] });
  expect(q.question).toContain("коэффициент");
  const answers = { [field]: other, [amount]: String(value) };
  const result = data(await f.call(READ, { ...args, answers }));
  expect(result.status).toBe("ready");
  const input = { ...args, answers, plan: result.plan },
    pre = data(await f.call(WRITE, input));
  const saved = data(await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true }));
  const document = f.store[EDVS]!.find((r) => r.Ref_Key === saved.ref)!;
  expect(rows(document.ИсходныеТовары).reduce((n, r) => n + Number(r.Количество), 0)).toBe(expected);
  expect(document.ОбщаяСуммаТоваров).toBe(100.01);
});

it("переводит потребность в базовую единицу по коэффициенту комплектации", async () => {
  const { f, sku, part, other, field } = inAnotherUnit();
  part.Коэффициент = 4;
  sku.БазоваяЕдиницаИзмерения_Key = other;
  const result = data(await f.call(READ, { ...args, answers: { [field]: other } }));
  expect(result.status).toBe("ready");
  expect(rows(result.plan.document.ИсходныеТовары).reduce((n, r) => n + Number(r.Количество), 0)).toBe(12);
  expect(result.plan.document.ОбщаяСуммаТоваров).toBe(100.01);
});

it("частичный остаток требует замену остатка потребности и сохраняет стоимость полного выпуска", async () => {
  const f = fixture(),
    sku = f.store[ITEMS]![1]!,
    part = rows(f.kit.Комплектующие)[0]!;
  const alt = id(95220),
    src = id(95221),
    unit = part.ЕдиницаИзмерения_Key,
    group = sku.Ref_Key + "_" + unit;
  const inventory = f.store[VS + "/Balance"]!;
  for (const row of inventory) row.КоличествоBalance = row.ИсточникПроисхождения_Key === first ? 2 : 0;
  f.store[ITEMS]!.push({ ...sku, Ref_Key: alt, Description: "Вставка учебная" });
  f.store[SOURCES]!.push({ ...f.store[SOURCES]![0], Ref_Key: src, Номенклатура: alt });
  inventory.push({
    ...inventory[0],
    Номенклатура: alt,
    ИсточникПроисхождения_Key: src,
    КоличествоBalance: 4,
  });
  rows(f.store[ESF]![0]!.Товары).push({
    ...rows(f.store[ESF]![0]!.Товары)[0],
    LineNumber: 5,
    ИсточникПроисхождения_Key: src,
  });
  const answers: Record<string, string> = { ["edvs_stock_" + group]: "2" };
  const partial = data(await f.call(READ, { ...args, answers }));
  expect(partial.status).toBe("review");
  expect(partial.choices[0].question).toContain("оставшихся 1");
  answers["edvs_replacement_" + group] = "Вставка учебная";
  answers["edvs_quantity_" + group] = "1";
  const agreed = data(await f.call(READ, { ...args, answers }));
  expect(agreed.status).toBe("ready");
  const input = { ...args, answers, plan: agreed.plan },
    pre = data(await f.call(WRITE, input));
  const key = data(await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true })).ref;
  const saved = f.store[EDVS]!.find((r) => r.Ref_Key === key)!;
  expect(rows(saved.ИсходныеТовары).map((r) => [r.Товар, r.Количество, r.Сумма])).toEqual([
    [sku.Ref_Key, 2, 66.67],
    [alt, 1, 33.34],
  ]);
  expect(saved.ОбщаяСуммаТоваров).toBe(100.01);
});

it.each([true, false])(
  "коэффициент упаковки относится к своему товару (совпадает владелец: %s)",
  async (own) => {
    const { f, sku, part, other, field, amount } = inAnotherUnit();
    sku.БазоваяЕдиницаИзмерения_Key = part.ЕдиницаИзмерения_Key;
    const packaging = f.store.Catalog_КлассификаторЕдиницИзмерения!.find((u) => u.Ref_Key === other)!;
    Object.assign(packaging, { Owner_Key: own ? sku.Ref_Key : id(95230), Коэффициент: 2 });
    const result = data(await f.call(READ, { ...args, answers: { [field]: other } }));
    if (own) {
      expect(result.status).toBe("ready");
      expect(rows(result.plan.document.ИсходныеТовары).reduce((n, r) => n + Number(r.Количество), 0)).toBe(
        1.5,
      );
    } else {
      expect(result.status).toBe("review");
      expect(rows(result.choices).find((q) => q.field === amount)).toMatchObject({
        options: [],
        input_type: "number",
      });
    }
  },
);
