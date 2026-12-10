import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import { Connection, ServerContext } from "../src/context.js";
import type { Behavior, ConnectionConfig } from "../src/config/env.js";
import {
  NotPublishedError,
  ensurePublished,
  publicationHelp,
  requireEntity,
  similarPublished,
} from "../src/odata/publication.js";
import { guard, ok } from "../src/tools/_shared.js";

describe("вежливый фоллбэк публикации", () => {
  it("publicationHelp называет объект и путь в «Состав OData»", () => {
    const txt = publicationHelp([{ label: "Справочник «Контрагенты»", candidates: ["Catalog_Контрагенты"] }]);
    expect(txt).toContain("Контрагенты");
    expect(txt).toContain("Состав");
  });
  it("NotPublishedError несёт список недостающих объектов", () => {
    const e = new NotPublishedError([{ label: "X", candidates: ["Y"] }]);
    expect(e.missing).toHaveLength(1);
    expect(e.name).toBe("NotPublishedError");
  });
});

describe("неизвестное имя объекта — похожие опубликованные", () => {
  const published = new Set([
    "Document_ОплатаОтПокупателяПлатежнойКартой",
    "Document_ОплатаОтПокупателяПлатежнойКартой_РасшифровкаПлатежа",
    "Document_ПлатежноеПоручениеВходящее",
    "Document_ПриходныйКассовыйОрдер",
    "Catalog_Номенклатура",
    "Catalog_ВидыНоменклатуры",
    "Catalog_ДоговорыЭквайринга",
  ]);
  const help = (entitySet: string): string => {
    try {
      ensurePublished(published, entitySet);
    } catch (e) {
      expect(e).toBeInstanceOf(NotPublishedError);
      return publicationHelp((e as NotPublishedError).missing);
    }
    throw new Error("ожидался отказ");
  };

  it("имя из БП РФ → вид базы РК (прод 09.12.2026: «нет доступа к оплатам картами»)", () => {
    expect(similarPublished(published, "Document_ОплатаПлатежнойКартой")).toEqual([
      "Document_ОплатаОтПокупателяПлатежнойКартой",
    ]);
    const txt = help("Document_ОплатаПлатежнойКартой");
    expect(txt).toContain("вероятно, имя неточное");
    expect(txt).toContain("Похожие опубликованные: Document_ОплатаОтПокупателяПлатежнойКартой.");
    expect(txt).toContain("Состав");
    expect(txt).not.toContain("Эти объекты 1С не опубликованы");
  });

  it("ближе по смыслу — раньше; другой класс и табличные части — только к своим", () => {
    expect(similarPublished(published, "Catalog_Номенклатуры")).toEqual([
      "Catalog_Номенклатура",
      "Catalog_ВидыНоменклатуры",
    ]);
    expect(similarPublished(published, "Document_Номенклатура")).toEqual([]);
    expect(similarPublished(published, "Document_ОплатаПлатежнойКартой_РасшифровкаПлатежа")).toEqual([
      "Document_ОплатаОтПокупателяПлатежнойКартой_РасшифровкаПлатежа",
    ]);
  });

  it("ничего похожего — прежняя подсказка про «Состав OData»", () => {
    expect(similarPublished(published, "Document_СписаниеСРасчетногоСчета")).toEqual([]);
    expect(help("Document_СписаниеСРасчетногоСчета")).toContain("Эти объекты 1С не опубликованы в OData");
  });
});

describe("отказ «не опубликовано» по устаревшей карте $metadata", () => {
  const edmx = (sets: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
<edmx:DataServices xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" m:DataServiceVersion="3.0">
<Schema xmlns="http://schemas.microsoft.com/ado/2009/11/edm" Namespace="StandardODATA">
${sets.map((s) => `<EntityType Name="${s}"><Key><PropertyRef Name="Ref_Key"/></Key><Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/></EntityType>`).join("\n")}
<EntityContainer Name="Container" m:IsDefaultEntityContainer="true">
${sets.map((s) => `<EntitySet Name="${s}" EntityType="StandardODATA.${s}"/>`).join("\n")}
</EntityContainer></Schema></edmx:DataServices></edmx:Edmx>`;
  const REG = "InformationRegister_СчетаУчетаРасчетовСКонтрагентами";

  function setup() {
    const cfg: ConnectionConfig = {
      name: "default",
      baseUrl: "https://example.test/base/odata/standard.odata/",
      username: "u",
      password: "p",
      writable: false,
    };
    const behavior = {
      timeoutMs: 1000,
      retries: 0,
      pageSize: 100,
      maxRows: 1000,
      analyticsMaxRows: 1000,
      readOnly: true,
      writeJournalDir: join(tmpdir(), "unused-journal"),
      printDir: join(tmpdir(), "unused-print"),
      writeOperationMarker: false,
      metadataCache: undefined,
    } satisfies Behavior;
    const conn = new Connection(cfg, behavior);
    const ctx = ServerContext.forConnection(conn);
    let sets = ["Catalog_Контрагенты"];
    const getText = vi.spyOn(conn.client, "getText").mockImplementation(async () => edmx(sets));
    vi.spyOn(conn.client, "getCollection").mockImplementation(async () => ({
      value: sets.map((name) => ({ name, url: name })),
    }));
    const tool = (name: string) =>
      guard(name, async () => {
        const c = ctx.db();
        return ok({ set: await requireEntity(c, [REG], "Регистр сведений") });
      });
    return { conn, getText, tool, publish: (s: string) => (sets = [...sets, s]) };
  }

  afterEach(() => vi.restoreAllMocks());

  it("объект опубликовали после загрузки карты — чтение перечитывает $metadata и выполняется", async () => {
    const t = setup();
    await t.conn.getMetadata(); // карта загружена до публикации
    t.publish(REG);
    const res = await t.tool("read.register.get_information_register");
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({ set: REG });
    expect(t.getText).toHaveBeenCalledTimes(2);
  });

  it("объект и правда не опубликован — прежняя подсказка, $metadata заново не качается", async () => {
    const t = setup();
    await t.conn.getMetadata();
    const res = await t.tool("read.register.get_information_register");
    expect(res.isError).toBe(true);
    expect(res.content[0]).toMatchObject({ text: expect.stringContaining("не опубликованы в OData") });
    expect(t.getText).toHaveBeenCalledTimes(1);
  });

  it("запись — карта обновлена, но сама операция не повторяется", async () => {
    const t = setup();
    await t.conn.getMetadata();
    t.publish(REG);
    const res = await t.tool("write.document.create_document");
    expect(res.isError).toBe(true);
    expect(res.content[0]).toMatchObject({ text: expect.stringContaining("Повторите операцию") });
    expect((await t.conn.getMetadata()).entities.has(REG)).toBe(true);
  });
});
