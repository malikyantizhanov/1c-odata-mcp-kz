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

describe("неточное имя объекта — похожие опубликованные, а не «нет доступа»", () => {
  const available = new Set([
    "Document_ОплатаОтПокупателяПлатежнойКартой",
    "Document_ОплатаОтПокупателяПлатежнойКартой_Оплата",
    "Document_ПлатежноеПоручениеВходящее",
    "Catalog_ВидыОплатОрганизаций",
  ]);

  it("имя из другой конфигурации → похожее опубликованное и текст без «добавьте в Состав»", () => {
    expect(similarPublished(available, "Document_ОплатаПлатежнойКартой")).toEqual([
      "Document_ОплатаОтПокупателяПлатежнойКартой",
    ]);
    let err: unknown;
    try {
      ensurePublished(available, "Document_ОплатаПлатежнойКартой");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(NotPublishedError);
    const txt = publicationHelp((err as NotPublishedError).missing);
    expect(txt).toContain("Document_ОплатаОтПокупателяПлатежнойКартой");
    expect(txt).toContain("не отказ в доступе");
    expect(txt).not.toContain("Состав");
  });

  it("табличная часть ищется среди табличных частей; непохожее — прежний текст про «Состав OData»", () => {
    expect(similarPublished(available, "Document_ОплатаПлатежнойКартой_Оплата")).toEqual([
      "Document_ОплатаОтПокупателяПлатежнойКартой_Оплата",
    ]);
    expect(similarPublished(available, "Document_АвансовыйОтчет")).toEqual([]);
    expect(similarPublished(available, "Catalog_Оплата")).toEqual([]);
    const txt = publicationHelp([
      { label: "Document_АвансовыйОтчет", candidates: ["Document_АвансовыйОтчет"] },
    ]);
    expect(txt).toContain("Состав");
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
