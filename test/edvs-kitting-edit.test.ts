import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { EDVS, ESF, ITEMS, SOURCES, VS, ZERO, rows, type Plan } from "../src/tools/edvs-plan.js";
import { args, fixture, first, READ, second, wh, WRITE } from "./support/edvs.js";
import { id, type Row } from "./support/fake-1c.js";

type Fake = ReturnType<typeof fixture>;
function data(result: CallToolResult) {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as Row;
}
async function prepare(f: Fake, extra: Row = {}) {
  const result = data(await f.call(READ, { ...args, ...extra }));
  expect(result.status).toBe("ready");
  return result.plan as Plan;
}
async function approve(f: Fake, plan: Plan) {
  const input = { ...args, plan };
  const preview = data(await f.call(WRITE, input));
  expect(preview.payload).toMatchObject(plan.document);
  return f.call(WRITE, { ...input, operationId: preview.operationId, confirm: true });
}

it("две проверенные партии с достаточным остатком можно распределить вручную до сохранения", async () => {
  const f = fixture();
  for (const r of f.store[VS + "/Balance"]!) r.КоличествоBalance = 5;
  const suggested = await prepare(f);
  const original = rows(suggested.document.ИсходныеТовары)[0]!;
  const field = "lot_" + original.Товар + "_" + original.ЕдиницаИзмерения_Key;
  const alternate = await prepare(f, { lotChoices: { [field]: first } });
  const other = rows(alternate.document.ИсходныеТовары)[0]!;
  expect([original.ИсточникПроисхождения_Key, other.ИсточникПроисхождения_Key]).toEqual([second, first]);
  const edited = structuredClone(suggested);
  edited.document.ИсходныеТовары = [
    { ...original, LineNumber: 1, Количество: 2, Сумма: 66.67 },
    { ...other, LineNumber: 2, Количество: 1, Сумма: 33.34 },
  ];
  edited.batches = [suggested.batches[0]!, alternate.batches[0]!];
  expect(edited.document.ОбщаяСуммаИсходныхТоваров).toBe(100.01);
  const result = await approve(f, edited);
  expect(data(result)).toMatchObject({ created: true, posted: false });
  const saved = f.store[EDVS]!.find((doc) => doc.ДокументОснование === args.basisRef)!;
  expect(saved.ИсходныеТовары).toEqual(edited.document.ИсходныеТовары);
  expect(f.actions).toHaveLength(0);
});

it("GTIN, сообщённый бухгалтером для одной строки выпуска, сохраняется в черновике и источнике", async () => {
  const f = fixture();
  const plan = await prepare(f);
  const product = rows(plan.document.Товары)[0]!;
  expect(product.GTIN).toBe("");
  product.GTIN = "0000000000017";
  const result = data(await approve(f, plan));
  expect(result.posted).toBe(false);
  const doc = f.store[EDVS]!.find((r) => r.Ref_Key === result.ref)!;
  expect(rows(doc.Товары)[0]!.GTIN).toBe(product.GTIN);
  expect(f.store[SOURCES]!.find((s) => s.Ref_Key === result.productSourceRef)?.GTIN).toBe(product.GTIN);
});

// Both components exist in the item directory, with a real invoice line and available stock.
// The two valid default plans let us request an addition or removal without fabricating a lot.
function spareComponent(f: Fake) {
  const component = id(81011),
    source = id(81012);
  const master = f.store[ITEMS]![1]!;
  const oldSource = f.store[SOURCES]![0]!;
  f.store[ITEMS]!.push({ ...master, Ref_Key: component, Description: "Дополнительная деталь" });
  f.store[SOURCES]!.push({ ...oldSource, Ref_Key: source, Номенклатура: component });
  const balance = f.store[VS + "/Balance"]![0]!;
  f.store[VS + "/Balance"]!.push({
    ...balance,
    Номенклатура: component,
    ИсточникПроисхождения_Key: source,
    КоличествоBalance: 5,
  });
  const invoice = f.store[ESF]![0]!;
  rows(invoice.Товары).push({
    ...rows(invoice.Товары)[0],
    LineNumber: 4,
    ИсточникПроисхождения_Key: source,
    ТоварНаименование: "Дополнительная деталь",
  });
  const parts = rows(f.kit.Комплектующие);
  const postings = f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]!;
  return {
    add() {
      parts.push({ ...parts[0], Номенклатура_Key: component, Количество: 1 });
      postings.push({ ...postings[0], ExtDimensionCr1: component, КоличествоCr: 1, Сумма: 8 });
    },
    remove() {
      parts.pop();
      postings.pop();
    },
  };
}

it.each(["цена", "количество", "добавить комплектующее", "убрать комплектующее"])(
  "явная правка «%s» сохраняется либо вызывает адресное уточнение о расхождении с основанием",
  async (change) => {
    const f = fixture();
    const spare = spareComponent(f);
    const one = await prepare(f);
    spare.add();
    const two = await prepare(f);
    expect(rows(two.document.ИсходныеТовары)).toHaveLength(rows(one.document.ИсходныеТовары).length + 1);
    if (change !== "убрать комплектующее") spare.remove();
    const approved = structuredClone(change === "добавить комплектующее" ? two : one);
    if (change === "цена" || change === "количество") {
      const doc = approved.document;
      const inputs = rows(doc.ИсходныеТовары);
      if (change === "количество") inputs[1]!.Количество = 1;
      for (const r of inputs) {
        if (change === "цена") r.Цена = 34;
        r.Сумма = Number(r.Цена) * Number(r.Количество);
      }
      const total = Math.round(inputs.reduce((sum, r) => sum + Number(r.Сумма), 0) * 100) / 100;
      doc.ОбщаяСуммаТоваров = doc.ОбщаяСуммаИсходныхТоваров = total;
      const product = rows(doc.Товары)[0]!;
      Object.assign(product, {
        Сумма: total,
        Цена: Math.round((total * 100) / Number(product.Количество)) / 100,
      });
    }
    const result = await approve(f, approved);
    if (change === "цена" || change === "количество")
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    if (result.isError) {
      expect(JSON.stringify(result.content)).not.toContain("Изменились партии, реквизиты или стоимость");
      expect(JSON.stringify(result.content)).toMatch(/детал|комплектующ|количеств|цен[ауы]/i);
      expect(f.posts).toHaveLength(0);
    } else {
      const saved = f.store[EDVS]!.find((d) => d.Ref_Key === data(result).ref)!;
      expect(saved.ИсходныеТовары).toEqual(approved.document.ИсходныеТовары);
    }
  },
);

it("новый запрос по основанию показывает незаполненный источник уже записанного черновика", async () => {
  const f = fixture();
  const plan = await prepare(f);
  f.failOn((set) =>
    set === SOURCES
      ? new ODataError({ kind: "bad_request", status: 400, message: "Источник отклонён" })
      : undefined,
  );
  const failed = await approve(f, plan);
  expect(failed.isError).toBe(true);
  const saved = f.store[EDVS]!.find((doc) => doc.ДокументОснование === args.basisRef)!;
  expect(rows(saved.Товары)[0]?.ИсточникПроисхождения_Key).toBe(ZERO);
  const next = await f.call(READ, args);
  const response = data(next);
  expect(response.status).toBe("existing");
  expect(JSON.stringify([next.content, response])).toMatch(/источник|productSourceRef|incomplete/i);
});

it("отсутствующий у нового изделия ТН ВЭД открывает вопрос, допускающий ввод кода", async () => {
  const f = fixture();
  f.history.Товары = [];
  f.store[ITEMS]![0]!.КодТНВЭД = "";
  const result = data(await f.call(READ, args));
  expect(JSON.stringify(result)).toMatch(/ТН\s*ВЭД/);
  expect(result.choices ?? result.missing ?? result.questions, JSON.stringify(result)).toBeTruthy();
  expect(f.posts).toHaveLength(0);
});

it("для первого ЭДВС после выбора склада можно уточнить отсутствующий адрес отправителя", async () => {
  const f = fixture();
  f.store[EDVS]!.length = 0;
  const contacts = f.store.InformationRegister_КонтактнаяИнформация!;
  const previous = contacts.splice(0);
  const firstRead = data(await f.call(READ, args));
  expect(firstRead).toMatchObject({ status: "warehouse", warehouses: [{ ref: wh }] });
  const withWarehouse = { ...args, warehouseRef: wh };
  const missing = data(await f.call(READ, withWarehouse));
  contacts.push(...previous);
  expect(data(await f.call(READ, withWarehouse)).status).toBe("ready");
  expect(f.posts).toHaveLength(0);
  const questions = missing.choices ?? missing.missing ?? missing.questions;
  expect(questions, JSON.stringify(missing)).toBeTruthy();
  expect(JSON.stringify(questions)).toMatch(/адрес/i);
});

it("согласованное добавление и удаление реальной позиции сохраняется даже при другом составе комплектации", async () => {
  for (const addition of [true, false]) {
    const f = fixture(),
      spare = spareComponent(f);
    const one = await prepare(f);
    spare.add();
    const two = await prepare(f);
    if (addition) spare.remove();
    const original = addition ? one : two,
      edited = structuredClone(addition ? two : one);
    edited.basisVersion = original.basisVersion;
    const checked = data(await f.call(READ, { ...args, proposedPlan: edited }));
    expect(checked.status).toBe("ready");
    expect(checked.plan).toEqual(edited);
    const done = data(await approve(f, edited));
    expect(done.created).toBe(true);
    expect(f.store[EDVS]!.find((d) => d.Ref_Key === done.ref)!.ИсходныеТовары).toEqual(
      edited.document.ИсходныеТовары,
    );
  }
});

it.each(["сумма", "GTIN", "остаток", "подмена источника", "поле 1С"])(
  "предпросмотр проверяет правку до подтверждения: %s",
  async (change) => {
    const f = fixture(),
      plan = await prepare(f),
      input = rows(plan.document.ИсходныеТовары)[0]!;
    if (change === "сумма") input.Сумма = 0;
    else if (change === "GTIN") rows(plan.document.Товары)[0]!.GTIN = "123";
    else if (change === "остаток") {
      plan.document.ИсходныеТовары = rows(plan.document.ИсходныеТовары).map((r) => ({
        ...input,
        LineNumber: r.LineNumber,
        Количество: r.Количество,
        Сумма: r.Сумма,
      }));
      plan.batches = plan.batches.map(() => plan.batches[0]!);
    } else if (change === "подмена источника") input.НомерЗаявленияВРамкахТС = "SYNTHETIC";
    else plan.document.DeletionMark = true;
    expect((await f.call(WRITE, { ...args, plan })).isError).toBe(true);
    expect(f.posts).toEqual([]);
    expect(f.patches).toEqual([]);
  },
);

it("подмена согласованных правок старым operationId не подтверждает изменённую цену", async () => {
  const f = fixture(),
    plan = await prepare(f);
  const preview = data(await f.call(WRITE, { ...args, plan }));
  rows(plan.document.Товары)[0]!.GTIN = "0000000000017";
  expect(
    (await f.call(WRITE, { ...args, plan, operationId: preview.operationId, confirm: true })).isError,
  ).toBe(true);
  expect(f.posts).toEqual([]);
});

it("фискальный код из формы записывается в справочник и в ЭДВС только по подтверждению", async () => {
  const f = fixture(),
    master = f.store[ITEMS]![0]!;
  Object.assign(master, { КодТНВЭД: "", DataVersion: "synthetic-v1" });
  const q = data(await f.call(READ, args)).choices.find((item: Row) =>
    String(item.field).startsWith("edvs_tn_"),
  );
  const input = { ...args, answers: { [q.field]: "1200000000" } };
  const plan = await prepare(f, { answers: input.answers });
  expect(plan.catalogChanges).toEqual([
    { item: master.Ref_Key, name: master.Description, field: "КодТНВЭД", value: "1200000000" },
  ]);
  const preview = data(await f.call(WRITE, { ...input, plan }));
  expect(preview.catalogChanges).toEqual(plan.catalogChanges);
  expect(f.patches).toEqual([]);
  expect(master.КодТНВЭД).toBe("");
  const done = data(await f.call(WRITE, { ...input, plan, operationId: preview.operationId, confirm: true }));
  expect(done.created).toBe(true);
  expect(master.КодТНВЭД).toBe("1200000000");
  expect(rows(f.store[EDVS]!.find((r) => r.Ref_Key === done.ref)!.Товары)[0]!.КодТНВЭД).toBe("1200000000");
});

it.each([undefined, "9900000001"])(
  "ответ для пустого кода на дату не предписывает запись в отдельное поле справочника (%s)",
  async (nativeCode) => {
    const f = fixture();
    const master = f.store[ITEMS]![0]!;
    master.DataVersion = "sample-version";
    if (nativeCode) master.КодТНВЭД = nativeCode;
    else delete master.КодТНВЭД;
    const register = "InformationRegister_СведенияОНоменклатуреГСВС";
    const meta = await f.conn.getMetadata();
    vi.spyOn(f.conn, "getMetadata").mockResolvedValue({
      ...meta,
      entities: new Map(meta.entities).set(register, {
        ...meta.entities.get(ITEMS)!,
        entitySet: register,
        class: "informationRegister",
        properties: ["Period", "Номенклатура_Key", "КодТНВЭД"].map((name) => ({
          name,
          type: "Edm.String",
          nullable: true,
        })),
      }),
    });
    f.store[register] = [{ Номенклатура_Key: master.Ref_Key, Period: args.date, КодТНВЭД: "" }];
    const question = data(await f.call(READ, args)).choices.find((q: Row) => q.field.startsWith("edvs_tn_"));
    const input = { ...args, answers: { [question.field]: "1200000000" } };
    const plan = await prepare(f, { answers: input.answers });
    expect(plan.catalogChanges ?? []).toEqual([]);
    const preview = data(await f.call(WRITE, { ...input, plan }));
    const result = data(
      await f.call(WRITE, { ...input, plan, operationId: preview.operationId, confirm: true }),
    );
    expect(rows(f.store[EDVS]!.find((doc) => doc.Ref_Key === result.ref)!.Товары)[0]!.КодТНВЭД).toBe(
      "1200000000",
    );
    expect(master.КодТНВЭД).toBe(nativeCode);
    expect(f.patches.some((patch) => patch.set === ITEMS)).toBe(false);
  },
);

it("замена позиции по названию подтверждает строку ЭСФ, единицу, количество и стоимость", async () => {
  const f = fixture();
  spareComponent(f);
  for (const row of f.store[VS + "/Balance"]!)
    if (row.Номенклатура === f.store[ITEMS]![1]!.Ref_Key) row.КоличествоBalance = 0;
  const start = data(await f.call(READ, args)),
    field = start.choices.find((q: Row) => String(q.field).startsWith("edvs_stock_")).field;
  const answers: Record<string, string> = { [field]: "заменить на Дополнительная деталь" };
  const amount = data(await f.call(READ, { ...args, answers }));
  expect(amount.status).toBe("review");
  const q = amount.choices.find((row: Row) => String(row.field).startsWith("edvs_quantity_"));
  answers[q.field] = "2";
  const plan = await prepare(f, { answers });
  const row = rows(plan.document.ИсходныеТовары)[0]!;
  expect(row).toMatchObject({ Товар: id(81011), Количество: 2, Сумма: 100.01 });
  expect(plan.batches[0]!.lines).toEqual([4]);
  const p = data(await f.call(WRITE, { ...args, answers, plan }));
  expect(
    data(await f.call(WRITE, { ...args, answers, plan, operationId: p.operationId, confirm: true })).created,
  ).toBe(true);
});

it("смена проводки после согласованной правки GTIN требует снова посмотреть цену", async () => {
  const f = fixture(),
    plan = await prepare(f);
  rows(plan.document.Товары)[0]!.GTIN = "0000000000017";
  const input = { ...args, plan },
    pre = data(await f.call(WRITE, input));
  f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]![0]!.Сумма = 225;
  const changed = await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true });
  expect(changed.isError).toBe(true);
  expect(changed.structuredContent?.needsNewCard).toBe(true);
  expect(f.posts).toEqual([]);
  expect(f.patches).toEqual([]);
});

it("ссылка и свободное название ЭСФ со строкой выбирают одну физическую партию", async () => {
  const f = fixture();
  for (const r of f.store[VS + "/Balance"]!) r.КоличествоBalance = 5;
  const plan = await prepare(f),
    line = rows(plan.document.ИсходныеТовары)[0]!;
  const field = "lot_" + line.Товар + "_" + line.ЕдиницаИзмерения_Key;
  for (const answer of [first, "возьми по ЭСФ № 003, строка 1"]) {
    const picked = await prepare(f, { lotChoices: { [field]: answer } });
    expect(rows(picked.document.ИсходныеТовары)[0]?.ИсточникПроисхождения_Key).toBe(first);
    expect(picked.batches[0]!.lines).toEqual([1]);
  }
  const mismatch = data(await f.call(READ, { ...args, lotChoices: { [field]: "по ЭСФ № 003, строка 99" } }));
  expect(mismatch.status).toBe("review");
  expect(mismatch.choices[0].field).toBe(field);
  expect(f.posts).toEqual([]);
});

it("не смешивает уже подтверждённую цену с отсутствующей суммой проводки", async () => {
  const f = fixture();
  f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]!.length = 0;
  const q = data(await f.call(READ, args)).choices.find((q: Row) => String(q.field).startsWith("edvs_cost_"));
  const answers = { [q.field]: "99,90" };
  const plan = await prepare(f, { answers });
  expect(plan.document.ОбщаяСуммаТоваров).toBe(99.9);
  const pre = data(await f.call(WRITE, { ...args, answers, plan }));
  expect(f.posts).toHaveLength(0);
  expect(
    data(await f.call(WRITE, { ...args, answers, plan, operationId: pre.operationId, confirm: true }))
      .created,
  ).toBe(true);
});
