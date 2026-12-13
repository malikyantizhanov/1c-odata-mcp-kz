import { describe, expect, it, vi } from "vitest";
import { type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { EDVS, ITEMS, SOURCES, VS, ZERO, rows, type Plan } from "../src/tools/edvs-plan.js";
import { kzGuide, kzFlowPostingWarnings } from "../src/tools/kz-flow.js";
import { KZ_DOCUMENTS } from "../src/tools/write-kz.js";
import { id, ORG, type Row } from "./support/fake-1c.js";
import {
  READ,
  WRITE,
  args,
  wh,
  first,
  second,
  sender,
  balance,
  fixture,
  automaticSource,
} from "./support/edvs.js";

function data(result: CallToolResult) {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as Row;
}
describe("ЭДВС по комплектации", () => {
  it("записывает и изменяет черновик, проведение доступно бухгалтеру в 1С", async () => {
    const f = fixture();
    const fields = { ТипФормы: "Детализация", ВидДетализации: "Комплектация", Организация_Key: ORG };
    expect(KZ_DOCUMENTS).toContain(EDVS);
    expect(kzGuide({ entitySet: EDVS })[0]).toMatchObject({ block: "склад", noPostings: true });
    expect(kzFlowPostingWarnings(EDVS, [])).toEqual([]);
    const create = { entitySet: EDVS, fields, date: args.date };
    expect((await f.call("write.document.create_document", create)).isError).toBe(true);
    const { plan } = data(await f.call(READ, args));
    const preview = data(await f.call(WRITE, { ...args, plan }));
    const doc = data(await f.call(WRITE, { ...args, plan, confirm: true, operationId: preview.operationId }));
    expect(doc.ref).toBeTruthy();
    const change = { entitySet: EDVS, ref: doc.ref, fields: { ВидДетализации: "Комплектация" } };
    const edit = "write.document.update_document";
    const { operationId } = data(await f.call(edit, change));
    const patch = data(await f.call(edit, { ...change, operationId, confirm: true }));
    expect(patch.updated).toBe(true);
    const posted = await f.call("write.document.post_document", {
      entitySet: EDVS,
      ref: doc.ref,
      post: true,
      confirm: true,
    });
    expect(posted.isError).toBe(true);
    expect(f.actions).toEqual([]);
  });
  it("подбирает на момент документа в единице комплектации и сохраняет копейки", async () => {
    const f = fixture();
    const { plan } = data(await f.call(READ, args)) as { plan: Plan };
    expect(
      rows(plan.document.ИсходныеТовары).map((r) => [
        r.ИсточникПроисхождения_Key,
        r.Количество,
        r.Цена,
        r.Сумма,
      ]),
    ).toEqual([
      [second, 1, 33.34, 33.34],
      [first, 2, 33.34, 66.67],
    ]);
    expect(plan.batches.map((b) => b.lines)).toEqual([[2, 3], [1]]);
    expect(plan.document).toMatchObject({
      ...sender,
      ДатаИсходногоДокумента: "2026-06-01T00:00:00",
      ОбщаяСуммаТоваров: 100.01,
    });
    expect(f.gets.some((p) => p.includes("Balance(Period=datetime'" + args.date + "'"))).toBe(true);
    expect(f.posts).toHaveLength(0);
  });
  it("независимо округляет обе партии на полкопейки и суммирует каждую таблицу", async () => {
    const f = fixture();
    rows(f.kit.Комплектующие)[0]!.Количество = 2;
    const posting = f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]![0]!;
    Object.assign(posting, { КоличествоCr: 2, Сумма: 0.05 });
    f.store[VS + "/Balance"] = [balance(first, 1), balance(second, 1)];
    const { plan } = data(await f.call(READ, args)) as { plan: Plan };
    expect(rows(plan.document.ИсходныеТовары).map((r) => r.Сумма)).toEqual([0.03, 0.03]);
    expect(plan.document).toMatchObject({ ОбщаяСуммаИсходныхТоваров: 0.06, ОбщаяСуммаТоваров: 0.05 });
  });
  it.each([true, false])(
    "заполняет черновик с источником изделия при автозаполнении %s",
    async (automatic) => {
      const f = fixture();
      if (automatic) automaticSource(f);
      const { plan } = data(await f.call(READ, args));
      const request = { ...args, plan };
      const preview = data(await f.call(WRITE, request));
      expect(f.posts).toHaveLength(0);
      const confirm = { ...request, operationId: preview.operationId, confirm: true };
      const result = data(await f.call(WRITE, confirm));
      expect(result).toMatchObject({ created: true, posted: false, productSourceRef: expect.any(String) });
      expect(f.posts.map((p) => p.set)).toEqual(automatic ? [EDVS] : [EDVS, SOURCES]);
      const repeat = data(await f.call(WRITE, confirm));
      expect(repeat).toMatchObject({ existing: true, ref: result.ref, posted: false });
      expect(f.actions).toEqual([]);
      expect(f.gets.some((path) => path.startsWith(VS + "_RecordType"))).toBe(false);
      expect(f.store[EDVS]!.filter((d) => d.ДокументОснование === args.basisRef)).toHaveLength(1);
      expect(f.store[SOURCES]).toHaveLength(3);
      expect(data(await f.call(READ, args))).toMatchObject({
        status: "existing",
        documents: [{ Number: result.number }],
      });
    },
  );
  it("заполняет первый ЭДВС по выбранному ВС и классификаторам", async () => {
    const f = fixture();
    f.store[EDVS] = [];
    const result = data(await f.call(READ, { ...args, warehouseRef: wh }));
    expect(result).toMatchObject({
      status: "ready",
      plan: {
        document: {
          ...sender,
          Товары: [
            {
              ТоварНаименование: "Изделие",
              КодТНВЭД: "1234567890",
              ЕдиницаИзмеренияКод: "796",
              СтранаПроисхожденияТовараКод: "KZ",
            },
          ],
        },
      },
    });
    expect(f.posts).toHaveLength(0);
  });
  it("использует источник, который 1С создала при записи без ссылки в строке", async () => {
    const f = fixture();
    automaticSource(f, false);
    const { plan } = data(await f.call(READ, args));
    const { operationId } = data(await f.call(WRITE, { ...args, plan }));
    expect(data(await f.call(WRITE, { ...args, plan, operationId, confirm: true }))).toMatchObject({
      productSourceRef: id(741),
    });
    expect(f.posts.map((p) => p.set)).toEqual([EDVS]);
    expect(rows(f.store[EDVS]!.at(-1)!.Товары)[0]!.ИсточникПроисхождения_Key).toBe(id(741));
  });
  it("повторяет после сбоя заполнения строки без второго документа или партии", async () => {
    const f = fixture();
    vi.spyOn(f.conn.client, "patch").mockRejectedValueOnce(new Error("Сбой записи строки изделия"));
    const { plan } = data(await f.call(READ, args));
    const { operationId } = data(await f.call(WRITE, { ...args, plan }));
    const confirm = { ...args, plan, operationId, confirm: true };
    expect(JSON.stringify((await f.call(WRITE, confirm)).content)).toContain("Сбой записи строки");
    expect(data(await f.call(WRITE, confirm))).toMatchObject({ created: true, posted: false });
    expect(f.posts.map((p) => p.set)).toEqual([EDVS, SOURCES]);
  });
  it("останавливает подтверждение при изменении остатка", async () => {
    const f = fixture();
    const { plan } = data(await f.call(READ, args));
    const preview = data(await f.call(WRITE, { ...args, plan }));
    f.store[VS + "/Balance"]![1]!.ЕдиницаИзмерения_Key = id(725);
    const res = await f.call(WRITE, { ...args, plan, confirm: true, operationId: preview.operationId });
    expect(JSON.stringify(res.content)).toMatch(/нужно 3, на виртуальном складе 2/);
    expect(f.posts).toHaveLength(0);
  });
  it("показывает склад при отсутствии образца, проверяет проведение и удаление", async () => {
    const f = fixture();
    f.store[EDVS] = [];
    expect(data(await f.call(READ, args))).toMatchObject({ status: "warehouse", warehouses: [{ ref: wh }] });
    const meta = await f.conn.getMetadata();
    const entities = new Map(meta.entities);
    entities.delete("Catalog_ВиртуальныеСклады");
    vi.spyOn(f.conn, "getMetadata").mockResolvedValue({ ...meta, entities });
    expect(data(await f.call(READ, args))).toMatchObject({ status: "warehouse", warehouses: [] });
    expect(data(await f.call(READ, { ...args, warehouse: "Выбранный склад" }))).toMatchObject({
      status: "review",
    });
    f.kit.Posted = false;
    expect(data(await f.call(READ, args))).toMatchObject({ status: "review" });
    f.kit.Posted = true;
    f.kit.DeletionMark = true;
    expect(data(await f.call(READ, args))).toMatchObject({ status: "review" });
    expect(f.posts).toHaveLength(0);
  });
  it("не покрывает нехватку пустой партией, признаёт подтверждённый внепартионный расход", async () => {
    const f = fixture();
    f.store[ITEMS]![1]!.ПризнакУчетаНаВиртуальномСкладе = false;
    f.store[VS + "/Balance"] = [balance(first, 1)];
    expect(data(await f.call(READ, args))).toMatchObject({
      status: "review",
      message: expect.stringContaining("нужно 3"),
    });
    f.store[VS + "/Balance"] = [];
    const { plan } = data(await f.call(READ, args)) as { plan: Plan };
    expect(rows(plan.document.ИсходныеТовары)[0]).toMatchObject({
      ИсточникПроисхождения_Key: ZERO,
      Количество: 3,
    });
    expect(plan.batches).toEqual([{ ref: "", number: "", lines: [] }]);
  });
});
