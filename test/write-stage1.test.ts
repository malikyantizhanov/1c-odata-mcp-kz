import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { logger } from "../src/logger.js";
import { BUYER, CONTRACT, ORG, SERVICE, baseStore, fake1C, id, type Row } from "./support/fake-1c.js";

/**
 * Этап 1 плана REST, запись: правка проведённого — 409 document_posted со шагами до разбора полей; английские и
 * camelCase-имена полей (content, vatRate, qty, amount) принимаются с предупреждением; неизвестное поле —
 * unknown_field с подсказкой; 404 по GUID — где ссылка найдена; пустой регистр контактов — без «404» в логе.
 */

const SALE = "Document_РеализацияТоваровУслуг";
const ROW = `${SALE}_Услуги`;
const DOC = id(904);
const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const text = (r: CallToolResult) => r.content.map((c) => ("text" in c ? c.text : "")).join("\n");

function setup(posted = false) {
  const store = baseStore();
  store[SALE] = [
    {
      Ref_Key: DOC,
      Number: "00000000018",
      Date: "2026-10-08T15:00:00",
      Posted: posted,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      СуммаДокумента: 1000,
      Комментарий: "",
      Товары: [],
      Услуги: [
        {
          LineNumber: "1",
          Номенклатура_Key: SERVICE,
          Содержание: "",
          Количество: 1,
          Цена: 1000,
          Сумма: 1000,
        },
      ],
    },
  ];
  const str = (name: string) => ({ name, type: "Edm.String" });
  return fake1C({
    store,
    entities: {
      [SALE]: {
        properties: [
          ...[
            "Ref_Key",
            "Number",
            "Posted",
            "DeletionMark",
            "Организация_Key",
            "Контрагент_Key",
            "Комментарий",
          ].map(str),
          { name: "Date", type: "Edm.DateTime" },
          { name: "ДоговорКонтрагента_Key", type: "Edm.Guid" },
          { name: "СуммаДокумента", type: "Edm.Double" },
          { name: "Услуги", type: `Collection(StandardODATA.${ROW}_RowType)` },
          { name: "Товары", type: `Collection(StandardODATA.${SALE}_Товары_RowType)` },
        ],
      },
      [ROW]: {
        properties: ["LineNumber", "Номенклатура_Key", "Содержание", "Количество", "Цена", "Сумма"].map(str),
      },
    },
  });
}

describe("правка проведённого документа", () => {
  it("409 document_posted со шагами — раньше ошибки имени поля; 1С не меняется", async () => {
    const f = setup(true);
    const r = await f.call("write.document.update_document", {
      entitySet: SALE,
      ref: DOC,
      fields: { НетТакогоПоля: 1, counterparty: "Неизвестный контрагент" },
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Документ проведён");
    expect(sc(r).error).toMatchObject({
      code: "document_posted",
      status: 409,
      useTool: "write.document.post_document",
    });
    expect(sc(r).error.steps.map((s: Row) => [s.tool, (s.args as Row | undefined)?.post])).toEqual([
      ["write.document.post_document", false],
      ["write.document.update_document", undefined],
      ["write.document.post_document", true],
    ]);
    expect(f.patches).toHaveLength(0);
  });
});

describe("английские и camelCase-имена полей записи", () => {
  it("content, qty, unitPrice, amount, comment → реквизиты 1С с предупреждением", async () => {
    const f = setup();
    const r = await f.call("write.document.update_document", {
      entitySet: SALE,
      ref: DOC,
      fields: { comment: "ZZ-TEST" },
      tables: {
        services: [
          { line_number: 1, nomenclature: SERVICE, content: "Работы", qty: 2, unitPrice: 500, amount: 1000 },
        ],
      },
    });
    expect(r.isError, text(r)).toBeFalsy();
    const row = sc(r).fields.Услуги[0];
    expect(row).toMatchObject({ Содержание: "Работы", Количество: 2, Цена: 500, Сумма: 1000 });
    expect(sc(r).fields.Комментарий).toBe("ZZ-TEST");
    const fixed = (sc(r).warnings as Row[]).map((w) => [w.from, w.to]);
    expect(fixed).toEqual(
      expect.arrayContaining([
        ["content", "Содержание"],
        ["qty", "Количество"],
        ["unitPrice", "Цена"],
        ["amount", "Сумма"],
      ]),
    );
  });

  it("регистр реквизита: «комментарий» → Комментарий; неизвестное поле — unknown_field с подсказкой", async () => {
    const f = setup();
    const ok = await f.call("write.document.update_document", {
      entitySet: SALE,
      ref: DOC,
      fields: { комментарий: "ZZ-TEST" },
    });
    expect(ok.isError, text(ok)).toBeFalsy();
    expect(sc(ok).fields.Комментарий).toBe("ZZ-TEST");

    const bad = await f.call("write.document.update_document", {
      entitySet: SALE,
      ref: DOC,
      fields: { Коментарий: "x" },
    });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("нет полей Коментарий");
    expect(sc(bad).error).toMatchObject({
      code: "unknown_field",
      param: "Коментарий",
      suggestion: "Комментарий",
    });
  });
});

describe("404 по GUID", () => {
  it("get_document: ссылка из другого вида документа — подсказка, где она найдена", async () => {
    const f = setup();
    f.store["Document_СчетНаОплатуПокупателю"] = [
      { Ref_Key: id(905), Number: "1", Date: "2026-10-01T00:00:00" },
    ];
    const r = await f.call("read.document.get_document", { entitySet: SALE, ref: id(905) });
    expect(r.isError).toBe(true);
    expect(sc(r).error).toMatchObject({
      code: "object_not_found",
      suggestion: "Document_СчетНаОплатуПокупателю",
      useTool: "read.document.get_document",
      status: 404,
    });
    expect(text(r)).toContain("найден в Document_СчетНаОплатуПокупателю");
  });
});

describe("пустой регистр контактной информации", () => {
  it("нет записи по ключу — undefined без предупреждения «odata error» в логе", async () => {
    const f = setup();
    const warn = vi.spyOn(logger, "warn");
    const row = await f.conn.client.findEntity(
      "InformationRegister_КонтактнаяИнформация(Объект='x',Тип='Адрес',Вид='y')?$format=json",
    );
    expect(row).toBeUndefined();
    expect(warn.mock.calls.filter(([, msg]) => msg === "odata error")).toHaveLength(0);
    warn.mockRestore();
  });
});
