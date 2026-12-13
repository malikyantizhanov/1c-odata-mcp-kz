import { expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ODataError } from "../src/odata/errors.js";
import { EDVS, ITEMS, SOURCES, VS, ZERO, rows, type Plan } from "../src/tools/edvs-plan.js";
import { args, fixture, READ, WRITE } from "./support/edvs.js";
import { id, type Row } from "./support/fake-1c.js";

function data(response: CallToolResult): Row {
  expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
  return response.structuredContent as Row;
}

const goods = "Catalog_ГСВС";
const secondGs = id(95114);
const secondCode = "03.14-1234567890";

function newProduct() {
  const f = fixture();
  const master = f.store[ITEMS]![0]!;
  const related = f.store[goods]![0]!;
  const prior = rows(f.history.Товары)[0]!;
  const sku = id(95111);
  Object.assign(master, {
    ГСВС_Key: ZERO,
    КодТНВЭД: "",
    DataVersion: "AAAAAAAAAAA=",
    Description: "Опора учебная новая",
    Parent_Key: id(95112),
  });
  f.history.Товары = [{ ...prior, Товар: sku, ТоварНаименование: "Опора учебная стандартная" }];
  f.store[ITEMS]!.push({
    Ref_Key: sku,
    Description: "Опора учебная стандартная",
    Parent_Key: master.Parent_Key,
    КодТНВЭД: prior.КодТНВЭД,
    ГСВС_Key: related.Ref_Key,
    DeletionMark: false,
  });
  f.store[goods]!.push({
    Ref_Key: secondGs,
    СоставнойКод: secondCode,
    Description: "Опора учебная специальная",
    DeletionMark: false,
  });
  return {
    f,
    master,
    prior,
    related,
    noGtin: { ["edvs_gtin_" + master.Ref_Key]: "без GTIN" },
    tnField: "edvs_tn_" + master.Ref_Key,
    gsField: "edvs_goods_" + master.Ref_Key,
  };
}

it("вопросы нового изделия предлагают коды похожей позиции из той же группы номенклатуры", async () => {
  const { f, prior, related, tnField, gsField, noGtin } = newProduct();
  const first = data(await f.call(READ, args));
  const tn = rows(first.choices).find((q) => q.field === tnField)!;
  const gs = rows(first.choices).find((q) => q.field === gsField)!;
  expect(tn.allow_custom && gs.allow_custom).toBe(true);
  const stillOpen = data(
    await f.call(READ, { ...args, answers: { [tnField]: prior.КодТНВЭД, [gsField]: related.Ref_Key } }),
  );
  expect(rows(stillOpen.choices).map((q) => q.field)).toEqual(Object.keys(noGtin));
  const control = data(
    await f.call(READ, {
      ...args,
      answers: { ...noGtin, [tnField]: prior.КодТНВЭД, [gsField]: related.Ref_Key },
    }),
  );
  expect(control.status).toBe("ready");
  expect(f.patches).toEqual([]);
  expect.soft(rows(tn.options).map((o) => o.value)).toContain(prior.КодТНВЭД);
  expect(rows(gs.options).map((o) => o.value)).toContain(related.Ref_Key);
  expect(rows(tn.options).find((o) => o.value === prior.КодТНВЭД)?.label).toContain("как у изделия");
  expect(rows(gs.options).find((o) => o.value === related.Ref_Key)?.label).toContain(
    "Опора учебная стандартная",
  );
});

it("ищет по подстроке кода страны и ГСВС, выбирает полное совпадение", async () => {
  const { f, prior, gsField, tnField, noGtin } = newProduct();
  f.store[goods]!.unshift({ Ref_Key: id(95115), СоставнойКод: "9" + secondCode });
  const answers = { ...noGtin, [tnField]: prior.КодТНВЭД, [gsField]: secondCode };
  const reply = data(await f.call(READ, { ...args, answers }));
  expect(reply.status).toBe("ready");
  expect(rows((reply.plan as Plan).document.Товары)[0]!.ГСВС_Key).toBe(secondGs);
  expect(f.gets.some((q) => q.includes("substringof('KZ', КодАльфа2)"))).toBe(true);
  expect(f.gets.some((q) => q.includes("substringof('" + secondCode + "', СоставнойКод)"))).toBe(true);
});

it("после ответа на ТН ВЭД форма предлагает ГСВС с этим кодом из справочника", async () => {
  const { f, prior, tnField, gsField, noGtin } = newProduct();
  const next = data(await f.call(READ, { ...args, answers: { ...noGtin, [tnField]: prior.КодТНВЭД } }));
  expect(next.choices.map((q: Row) => q.field)).toEqual([gsField]);
  // The catalog contains two exact TN suffixes; the accountant can choose either.
  expect(rows(next.choices[0].options).map((o) => o.value)).toContain(secondGs);
  expect(rows(next.choices[0].options).find((o) => o.value === secondGs)?.label).toContain(
    "по ТН ВЭД " + prior.КодТНВЭД,
  );
});

it("подтверждение меняет только названные поля номенклатуры и создаёт один непроведённый ЭДВС", async () => {
  const { f, master, prior, related, tnField, gsField, noGtin } = newProduct();
  const others = structuredClone(f.store[ITEMS]!.slice(1));
  const sample = structuredClone(f.history);
  const answers = { ...noGtin, [tnField]: prior.КодТНВЭД, [gsField]: related.Ref_Key };
  const plan = data(await f.call(READ, { ...args, answers })).plan as Plan;
  const pre = data(await f.call(WRITE, { ...args, answers, plan }));
  expect(pre.catalogChanges).toEqual([
    { item: master.Ref_Key, name: master.Description, field: "КодТНВЭД", value: prior.КодТНВЭД },
    { item: master.Ref_Key, name: master.Description, field: "ГСВС_Key", value: related.Ref_Key },
  ]);
  expect(f.posts).toEqual([]);
  expect(f.patches).toEqual([]);
  expect(master.ГСВС_Key).toBe(ZERO);
  const confirm = { ...args, answers, plan, operationId: pre.operationId, confirm: true };
  const done = data(await f.call(WRITE, confirm));
  expect(data(await f.call(WRITE, confirm)).ref).toBe(done.ref);
  expect(done).toMatchObject({ created: true, posted: false });
  expect(f.store[ITEMS]!.slice(1)).toEqual(others);
  expect(f.history).toEqual(sample);
  expect(master).toMatchObject({ КодТНВЭД: prior.КодТНВЭД, ГСВС_Key: related.Ref_Key });
  expect(f.patches.filter((p) => p.set === ITEMS)).toHaveLength(1);
  expect(f.posts.filter((p) => p.set === EDVS)).toHaveLength(1);
  expect(f.actions).toEqual([]);
});

it("смена согласованного ГСВС не оставляет прежний код в записи для справочника", async () => {
  const { f, master, related, prior, gsField, tnField, noGtin } = newProduct();
  const answers = { ...noGtin, [tnField]: prior.КодТНВЭД, [gsField]: related.Ref_Key };
  const plan = data(await f.call(READ, { ...args, answers })).plan as Plan;
  const row = rows(plan.document.Товары)[0]!;
  Object.assign(row, { ГСВС_Key: secondGs, СоставнойКодГСВС: secondCode });
  const changed = data(await f.call(READ, { ...args, answers, proposedPlan: plan }));
  expect(changed.status).toBe("ready");
  expect(f.patches).toEqual([]);
  const approved = changed.plan as Plan;
  expect(approved.catalogChanges?.find((c) => c.field === "ГСВС_Key")?.value).toBe(secondGs);
  const rawPreview = data(await f.call(WRITE, { ...args, answers, plan }));
  expect(rawPreview.plan.catalogChanges).toEqual(approved.catalogChanges);
  const input = { ...args, answers, plan: approved };
  const pre = data(await f.call(WRITE, input));
  const done = data(await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true }));
  const saved = f.store[EDVS]!.find((d) => d.Ref_Key === done.ref)!;
  const product = rows(saved.Товары)[0]!;
  expect(product.ГСВС_Key).toBe(secondGs);
  expect(f.store[SOURCES]!.find((s) => s.Ref_Key === done.productSourceRef)?.ГСВС_Key).toBe(secondGs);
  // The backend renders the catalog row using the product's newly selected code.
  expect(master.ГСВС_Key).toBe(product.ГСВС_Key);
});

it("при отказе создания ЭДВС запись в справочник ещё не начинается", async () => {
  const { f, master, prior, related, tnField, gsField, noGtin } = newProduct();
  const answers = { ...noGtin, [tnField]: prior.КодТНВЭД, [gsField]: related.Ref_Key };
  const plan = data(await f.call(READ, { ...args, answers })).plan as Plan;
  const input = { ...args, answers, plan };
  const pre = data(await f.call(WRITE, input));
  f.failOn((set) =>
    set === EDVS
      ? new ODataError({ kind: "bad_request", status: 400, message: "1С отклонила запись документа" })
      : undefined,
  );
  const result = await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true });
  expect(result.isError).toBe(true);
  expect(f.store[EDVS]!.filter((d) => d.ДокументОснование === args.basisRef)).toEqual([]);
  expect(master.ГСВС_Key).toBe(ZERO);
  expect(master.КодТНВЭД).toBe("");
  expect(JSON.stringify(result.content)).toContain("Запись в справочник номенклатуры ещё не начиналась");
  expect(f.patches.filter((p) => p.set === ITEMS)).toEqual([]);
});

it("при частичном отказе справочника называет сохранённые поля, повтор продолжает тот же черновик", async () => {
  const { f, master, prior, related, tnField, gsField, noGtin } = newProduct();
  const component = f.store[ITEMS]![1]!;
  f.store[VS + "/Balance"]!.length = 0;
  Object.assign(component, { ПризнакУчетаНаВиртуальномСкладе: null, DataVersion: "AAAAAAAAAAA=" });
  const answers = {
    ...noGtin,
    [tnField]: prior.КодТНВЭД,
    [gsField]: related.Ref_Key,
    ["edvs_tracking_" + component.Ref_Key]: "без партии",
  };
  const plan = data(await f.call(READ, { ...args, answers })).plan as Plan;
  expect(plan.catalogChanges).toHaveLength(3);
  const input = { ...args, answers, plan },
    pre = data(await f.call(WRITE, input)),
    button = { ...input, operationId: pre.operationId, confirm: true };
  const remote = vi.mocked(f.conn.client.request).getMockImplementation()!;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    if (params[1] === "PATCH" && params[0].includes(ITEMS) && params[0].includes(component.Ref_Key))
      throw new ODataError({ kind: "bad_request", status: 400, message: "Отказ изменения учёта" });
    return remote(...params);
  });
  const rejected = await f.call(WRITE, button);
  expect(rejected.isError).toBe(true);
  const text = JSON.stringify(rejected.content);
  for (const value of [
    master.Description,
    "КодТНВЭД пусто → " + prior.КодТНВЭД,
    "ГСВС_Key пусто → " + related.Ref_Key,
    component.Description,
    "ПризнакУчетаНаВиртуальномСкладе пусто → false",
  ])
    expect(text).toContain(value);
  expect(
    (await f.call("write.operation.status", { operationId: pre.operationId })).structuredContent,
  ).toMatchObject({ status: "unverifiable", incomplete: true, savedRef: expect.any(String) });
  vi.mocked(f.conn.client.request).mockImplementation(remote);
  const done = data(await f.call(WRITE, button));
  expect(f.posts.filter((p) => p.set === EDVS)).toHaveLength(1);
  expect(component.ПризнакУчетаНаВиртуальномСкладе).toBe(false);
  expect(data(await f.call("write.operation.status", { operationId: pre.operationId })).status).toBe(
    "succeeded",
  );
  expect(data(await f.call(WRITE, button)).ref).toBe(done.ref);
  expect(f.patches.filter((p) => p.set === ITEMS)).toHaveLength(2);
});

it("GTIN нового изделия берётся из ответа бухгалтера и не копируется у похожей позиции", async () => {
  const { f, master, prior, related, tnField, gsField } = newProduct();
  const other = f.store[ITEMS]!.at(-1)!;
  other.GTIN = "0000000000024";
  const field = "edvs_gtin_" + master.Ref_Key;
  const start = data(await f.call(READ, args));
  expect(rows(start.choices).find((q) => q.field === field)).toMatchObject({ allow_custom: true });
  const answers = { [tnField]: prior.КодТНВЭД, [gsField]: related.Ref_Key, [field]: "0000000000017" };
  const preview = data(await f.call(READ, { ...args, answers }));
  expect(preview.status).toBe("ready");
  const input = { ...args, answers, plan: preview.plan };
  const pre = data(await f.call(WRITE, input));
  const saved = data(await f.call(WRITE, { ...input, operationId: pre.operationId, confirm: true }));
  expect(rows(f.store[EDVS]!.find((r) => r.Ref_Key === saved.ref)!.Товары)[0]!.GTIN).toBe(answers[field]);
  expect(f.store[SOURCES]!.find((r) => r.Ref_Key === saved.productSourceRef)!.GTIN).toBe(answers[field]);
});
