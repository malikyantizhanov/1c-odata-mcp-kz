import { describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { correctEntityName, nameSimilarity } from "../src/odata/resource-names.js";
import { baseStore, CONTRACT, fake1C, id } from "./support/fake-1c.js";

/**
 * Этап 1 плана REST: выдуманные агентом имена объектов (inventory.md: СчетНаОплатуПокупателя, Catalog_Договоры,
 * Catalog_Сотрудники, Catalog_ВидыПоступленияНДС, «ё» в Платёжном…) исправляются на опубликованные с отметкой в ответе.
 */

const sc = (r: CallToolResult) => r.structuredContent as Record<string, unknown>;
const text = (r: CallToolResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

describe("каталог алиасов", () => {
  const published = new Set([
    "Document_СчетНаОплатуПокупателю",
    "Document_ПлатежноеПоручениеИсходящее",
    "Catalog_ДоговорыКонтрагентов",
    "Catalog_СотрудникиОрганизаций",
    "ChartOfCharacteristicTypes_НДСВидыПоступления",
    "Document_РеализацияТоваровУслуг",
  ]);

  it("точный алиас и регистр/«ё» — и на записи", () => {
    expect(correctEntityName("Document_СчетНаОплатуПокупателя", published)).toEqual({
      name: "Document_СчетНаОплатуПокупателю",
      match: "alias",
    });
    expect(correctEntityName("Catalog_Договоры", published)?.name).toBe("Catalog_ДоговорыКонтрагентов");
    expect(correctEntityName("Catalog_Сотрудники", published)?.name).toBe("Catalog_СотрудникиОрганизаций");
    expect(correctEntityName("Catalog_ВидыПоступленияНДС", published)?.name).toBe(
      "ChartOfCharacteristicTypes_НДСВидыПоступления",
    );
    expect(correctEntityName("Document_ПлатёжноеПоручениеИсходящее", published)).toEqual({
      name: "Document_ПлатежноеПоручениеИсходящее",
      match: "case",
    });
    expect(correctEntityName("Договоры", published)?.name).toBe("Catalog_ДоговорыКонтрагентов");
  });

  it("параметр-документ не становится справочником", () => {
    expect(correctEntityName("Document_ДоговорКонтрагента", published, { sameClass: true })).toBeUndefined();
    expect(correctEntityName("Document_ДоговорКонтрагента", published)?.name).toBe(
      "Catalog_ДоговорыКонтрагентов",
    );
  });

  it("нечёткое (≥ 0,9) — только если разрешено; опубликованное имя не трогается", () => {
    expect(
      nameSimilarity("Document_РеализацияТоваровУслу", "Document_РеализацияТоваровУслуг"),
    ).toBeGreaterThan(0.9);
    expect(correctEntityName("Document_РеализацияТоваровУслу", published)).toBeUndefined();
    expect(
      correctEntityName("Document_РеализацияТоваровУслу", published, { allowFuzzy: true }),
    ).toMatchObject({
      name: "Document_РеализацияТоваровУслуг",
      match: "fuzzy",
    });
    expect(correctEntityName("Document_Совсем_Другое", published, { allowFuzzy: true })).toBeUndefined();
    expect(correctEntityName("Document_РеализацияТоваровУслуг", published)).toBeUndefined();
  });
});

describe("инструменты: исправление с предупреждением", () => {
  const store = () => {
    const s = baseStore();
    s["Document_СчетНаОплатуПокупателю"] = [
      { Ref_Key: id(800), Number: "7", Date: "2026-11-01T10:00:00", Posted: false, DeletionMark: false },
    ];
    s["Document_РеализацияТоваровУслуг"] = [
      { Ref_Key: id(801), Number: "8", Date: "2026-11-02T10:00:00", Posted: true, DeletionMark: false },
    ];
    return s;
  };

  it("get_document по алиасу: документ прочитан, warnings[] autocorrected", async () => {
    const f = fake1C({ store: store() });
    const r = await f.call("read.document.get_document", {
      entitySet: "СчетНаОплатуПокупателя",
      ref: id(800),
    });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain("Document_СчетНаОплатуПокупателю");
    expect(sc(r)["warnings"]).toEqual([
      expect.objectContaining({
        code: "autocorrected",
        param: "entitySet",
        from: "Document_СчетНаОплатуПокупателя",
        to: "Document_СчетНаОплатуПокупателю",
      }),
    ]);
  });

  it("list_catalog: Catalog_Договоры → Catalog_ДоговорыКонтрагентов", async () => {
    const f = fake1C({ store: store() });
    const r = await f.call("read.catalog.list_catalog", { entitySet: "Catalog_Договоры", query: "" });
    expect(r.isError).toBeFalsy();
    expect(sc(r)).toMatchObject({ entitySet: "Catalog_ДоговорыКонтрагентов" });
    expect((sc(r)["rows"] as Array<{ ref: string }>).map((x) => x.ref)).toContain(CONTRACT);
    expect(sc(r)["warnings"]).toEqual([
      expect.objectContaining({ code: "autocorrected", to: "Catalog_ДоговорыКонтрагентов" }),
    ]);
  });

  it("опечатка на чтении — похожее имя с предупреждением; на записи — ошибка с подсказкой", async () => {
    const f = fake1C({ store: store() });
    const read = await f.call("read.document.search_documents", {
      entitySet: "Document_РеализацияТоваровУслу",
    });
    expect(read.isError).toBeFalsy();
    expect(sc(read)["rows"]).toHaveLength(1);
    expect(sc(read)["warnings"]).toEqual([
      expect.objectContaining({ to: "Document_РеализацияТоваровУслуг" }),
    ]);

    const write = await f.call("write.document.post_document", {
      entitySet: "Document_РеализацияТоваровУслу",
      ref: id(801),
      post: false,
    });
    expect(write.isError).toBe(true);
    expect(sc(write)["error"]).toMatchObject({
      code: "resource_unknown",
      suggestion: "Document_РеализацияТоваровУслуг",
    });
    expect(f.store["Document_РеализацияТоваровУслуг"]![0]!["Posted"]).toBe(true);
  });
});
