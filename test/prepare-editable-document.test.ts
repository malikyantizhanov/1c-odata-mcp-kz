import { describe, expect, it, vi } from "vitest";
import { editableDocument } from "../src/core/prepare/editable-document.js";
import { baseStore, fake1C, id } from "./support/fake-1c.js";

const G = (n: number) => id(700 + n);
const PP = "Document_ПлатежноеПоручениеИсходящее";
const SALE = "Document_РеализацияТоваровУслуг";

const p = (name: string, type: string) => ({ name, type });

function paymentFake() {
  const store = baseStore();
  store[PP] = [];
  const f = fake1C({
    store,
    entities: {
      [PP]: {
        navigations: [],
        properties: [
          p("Ref_Key", "Edm.Guid"),
          p("DataVersion", "Edm.String"),
          p("Number", "Edm.String"),
          p("Date", "Edm.DateTime"),
          p("DeletionMark", "Edm.Boolean"),
          p("Posted", "Edm.Boolean"),
          p("Организация_Key", "Edm.Guid"),
          p("Контрагент_Key", "Edm.Guid"),
          p("ВалютаДокумента_Key", "Edm.Guid"),
          p("НазначениеПлатежа", "Edm.String"),
          p("Комментарий", "Edm.String"),
          p("СуммаДокумента", "Edm.Double"),
          p("КодНазначенияПлатежа", "Edm.String"),
          p("ВидОперации", "Edm.String"),
          p("СчетОрганизации_Key", "Edm.Guid"),
          p("Автор_Key", "Edm.Guid"),
          p("РучнаяКорректировка", "Edm.Boolean"),
          p("УдалитьСтарыйРеквизит", "Edm.String"),
          p("РасшифровкаПлатежа", `Collection(StandardODATA.${PP}_РасшифровкаПлатежа_RowType)`),
        ],
      },
      [`${PP}_РасшифровкаПлатежа`]: {
        navigations: [],
        properties: [
          p("Ref_Key", "Edm.Guid"),
          p("LineNumber", "Edm.String"),
          p("ДоговорКонтрагента_Key", "Edm.Guid"),
          p("СуммаПлатежа", "Edm.Double"),
          p("СтавкаНДС_Key", "Edm.Guid"),
          p("УдалитьСтроку", "Edm.String"),
        ],
      },
    },
  });
  vi.spyOn(f.conn.client, "getText").mockResolvedValue("<edmx:Edmx/>");
  return f;
}

function saleFake() {
  const store = baseStore();
  store[SALE] = [];
  const f = fake1C({
    store,
    entities: {
      [SALE]: {
        navigations: [],
        properties: [
          p("Ref_Key", "Edm.Guid"),
          p("DataVersion", "Edm.String"),
          p("Number", "Edm.String"),
          p("Date", "Edm.DateTime"),
          p("DeletionMark", "Edm.Boolean"),
          p("Posted", "Edm.Boolean"),
          p("Организация_Key", "Edm.Guid"),
          p("Контрагент_Key", "Edm.Guid"),
          p("ДоговорКонтрагента_Key", "Edm.Guid"),
          p("ВалютаДокумента_Key", "Edm.Guid"),
          p("Комментарий", "Edm.String"),
          p("СуммаДокумента", "Edm.Double"),
          p("ВидОперации", "Edm.String"),
          p("Услуги", `Collection(StandardODATA.${SALE}_Услуги_RowType)`),
        ],
      },
      [`${SALE}_Услуги`]: {
        navigations: [],
        properties: [
          p("Ref_Key", "Edm.Guid"),
          p("LineNumber", "Edm.String"),
          p("Номенклатура_Key", "Edm.Guid"),
          p("Количество", "Edm.Double"),
          p("Цена", "Edm.Double"),
          p("Сумма", "Edm.Double"),
        ],
      },
    },
  });
  vi.spyOn(f.conn.client, "getText").mockResolvedValue("<edmx:Edmx/>");
  return f;
}

const paymentRow = (): Record<string, unknown> => ({
  Ref_Key: G(1),
  Number: "SYN-0001",
  Date: "2026-11-01T00:00:00",
  DeletionMark: false,
  Posted: false,
  Организация_Key: G(10),
  Контрагент_Key: G(11),
  НазначениеПлатежа: "Синтетическое назначение ТЕСТ-1",
  СуммаДокумента: 1000,
  ВидОперации: "ОплатаПоставщику",
  РасшифровкаПлатежа: [{ Ref_Key: G(1), LineNumber: "1", ДоговорКонтрагента_Key: G(12), СуммаПлатежа: 1000 }],
});

const saleRow = (): Record<string, unknown> => ({
  Ref_Key: G(2),
  Number: "SYN-0002",
  Date: "2026-11-02T00:00:00",
  DeletionMark: false,
  Posted: false,
  Организация_Key: G(10),
  Контрагент_Key: G(11),
  ДоговорКонтрагента_Key: G(13),
  Комментарий: "Синтетический комментарий ТЕСТ-2",
  СуммаДокумента: 250.5,
  ВидОперации: "Услуги",
  Услуги: [
    { Ref_Key: G(2), LineNumber: "1", Номенклатура_Key: G(14), Количество: 2, Цена: 125.25, Сумма: 250.5 },
  ],
});

const BAD_PATH = /Ref_Key|LineNumber|_Type|DataVersion|Posted|DeletionMark|Удалить|Автор|РучнаяКорректировка/;

describe("editableDocument: указатель редактируемых реквизитов", () => {
  it("платёжка: договор только в строках, шапка отдельно от таблицы", async () => {
    const f = paymentFake();
    const before = f.gets.length;
    const res = await editableDocument(f.conn, PP, paymentRow());
    expect(res).toBeDefined();
    expect(f.gets.length).toBe(before);
    const paths = res!.editableFields.map((x) => x.path);
    expect(paths).toContain("/draft/tables/РасшифровкаПлатежа/*/ДоговорКонтрагента_Key");
    expect(paths.every((x) => !x.includes("Договор") || x.includes("/tables/"))).toBe(true);
    expect(paths.some((x) => /Организация|organization/i.test(x))).toBe(false);
    expect(paths.some((x) => /ВидОперации|operation/i.test(x))).toBe(false);
    expect(paths.some((x) => BAD_PATH.test(x))).toBe(false);
    for (const x of res!.editableFields) {
      expect(x.label.trim().length).toBeGreaterThan(0);
      expect(["enum", "reference", "decimal", "integer", "string", "boolean", "date"]).toContain(x.kind);
      expect(x.edm === null || typeof x.edm === "string").toBe(true);
      expect(x.path.startsWith("/draft/")).toBe(true);
    }
    const firstTable = paths.findIndex((x) => x.includes("/tables/"));
    const lastHeader = paths.reduce((n, x, i) => (!x.includes("/tables/") ? i : n), -1);
    expect(firstTable).toBeGreaterThan(lastHeader);
    expect(res!.editRules.length).toBeGreaterThanOrEqual(1);
    expect(res!.editRules.length).toBeLessThanOrEqual(3);
    expect(res!.editRules.join(" ")).toContain("РасшифровкаПлатежа");
  });

  it("реализация: отличающаяся форма — договор в шапке, строки услуг", async () => {
    const f = saleFake();
    const res = await editableDocument(f.conn, SALE, saleRow());
    expect(res).toBeDefined();
    const paths = res!.editableFields.map((x) => x.path);
    expect(paths).toContain("/draft/contract");
    expect(paths).toContain("/draft/tables/Услуги/*/Номенклатура_Key");
    expect(paths.some((x) => /Организация|ВидОперации|operation/i.test(x))).toBe(false);
    expect(paths.some((x) => BAD_PATH.test(x))).toBe(false);
    const firstTable = paths.findIndex((x) => x.includes("/tables/"));
    expect(firstTable).toBeGreaterThan(0);
    expect(paths.slice(0, firstTable).every((x) => !x.includes("/tables/"))).toBe(true);
    expect(res!.editRules.length).toBeGreaterThanOrEqual(1);
    expect(res!.editRules.length).toBeLessThanOrEqual(3);
    expect(res!.editRules.join(" ")).toContain("Услуги");
  });

  it("воздерживается: чужая сущность, нет patch, помечен, неизвестная схема", async () => {
    const f = paymentFake();
    await expect(editableDocument(f.conn, "Catalog_Контрагенты", paymentRow())).resolves.toBeUndefined();
    await expect(
      editableDocument(f.conn, "Document_КорректировкаДолга", { ...paymentRow(), DeletionMark: false }),
    ).resolves.toBeUndefined();
    await expect(
      editableDocument(f.conn, PP, { ...paymentRow(), DeletionMark: true }),
    ).resolves.toBeUndefined();
    await expect(editableDocument(f.conn, "Document_Несуществующий", paymentRow())).resolves.toBeUndefined();
    const bare = fake1C({ store: baseStore() });
    vi.spyOn(bare.conn.client, "getText").mockResolvedValue("<edmx:Edmx/>");
    await expect(editableDocument(bare.conn, PP, paymentRow())).resolves.toBeUndefined();
  });
});
