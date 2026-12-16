import { describe, expect, it } from "vitest";
import { getResource, resourcePath } from "../src/core/registry/index.js";
import {
  ARU_PATH,
  attachmentOf,
  guardAttachmentBody,
  isAttachmentPath,
  zzTestPdf,
  guardBase,
  guardCreateBody,
  guardedObjectPath,
  guardObject,
  headerFromTemplate,
  guardRows,
  importReceiptBody,
  isCreatePath,
  isDocument16,
  kzLocalNow,
  LEVEL_A_READS,
  LEVEL_B_READS,
  levelAVerdict,
  ownerIdOf,
  postRefusedByData,
  previousMonth,
  rowFromTemplate,
  SCENARIOS,
  STAND_WRITE_TOOLS,
  workflowGuard,
} from "../src/scripts/live-rest.js";

/**
 * Защиты стенда живых проверок REST (PLAN2 PR 1, DECISIONS2 #11): только база Aru Market, только объекты ZZ-TEST,
 * документ № 16 — никогда. Сам стенд пишет в 1С и в CI не запускается; здесь — его правила.
 */
describe("стенд live-rest: защиты", () => {
  it("пишет только в базу Aru Market (по пути публикации)", () => {
    expect(guardBase(`https://1cfresh.kz${ARU_PATH}/odata/standard.odata/`)).toBeUndefined();
    expect(guardBase("https://1cfresh.kz/a/ea20/999999/odata/standard.odata/")).toMatch(
      /только в тестовую базу/,
    );
    expect(guardBase(`https://evil.example/?x=${ARU_PATH}`)).toMatch(/только в тестовую базу/);
    expect(guardBase("не адрес")).toMatch(/не разбирается/);
  });

  it("создаёт только объекты с ZZ-TEST в комментарии или наименовании", () => {
    expect(guardCreateBody({ comment: "ZZ-TEST live-rest" })).toBeUndefined();
    expect(guardCreateBody({ name: "ZZ-TEST контрагент" })).toBeUndefined();
    expect(guardCreateBody({ comment: "боевой документ" })).toMatch(/ZZ-TEST/);
    expect(guardCreateBody({})).toMatch(/ZZ-TEST/);
  });

  it("правит только ZZ-TEST и никогда — документ № 16", () => {
    expect(guardObject({ number: "0000-000017", comment: "ZZ-TEST x" })).toBeUndefined();
    expect(guardObject({ name: "ZZ-TEST контрагент" })).toBeUndefined();
    expect(guardObject({ attributes: { Комментарий: "ZZ-TEST" } })).toBeUndefined();
    expect(guardObject({ number: "0000-000017", comment: "чужой" })).toMatch(/нет «ZZ-TEST»/);
    expect(guardObject({ number: "0000-000016", comment: "ZZ-TEST" })).toMatch(/№ 16/);
    expect(guardObject({ number: "16", comment: "ZZ-TEST" })).toMatch(/№ 16/);
    expect(guardObject(undefined)).toMatch(/не прочитан/);
    expect(isDocument16(" 00016 ")).toBe(true);
    expect(isDocument16("161")).toBe(false);
  });

  it("правка строк и действия защищают сам объект (перечитывают документ, а не подпуть)", () => {
    const doc = "/v1/documents/sales/00000000-0000-4000-8000-000000000701";
    expect(guardedObjectPath(`${doc}/lines/Услуги/2`)).toBe(doc);
    expect(guardedObjectPath(`${doc}/lines/Услуги`)).toBe(doc);
    expect(guardedObjectPath(`${doc}/actions/post`)).toBe(doc);
    expect(guardedObjectPath(doc)).toBe(doc);
    expect(guardedObjectPath(`${doc}/attachments`)).toBe(doc);
  });

  it("PR 9: вложение — файл «ZZ-TEST» к объекту ZZ-TEST; пометка файла — по пути …/attachments/{fileId}", () => {
    const doc = "/v1/documents/sales/00000000-0000-4000-8000-000000000701";
    const fileId = "11111111-2222-1333-8444-555555555555";
    expect(isAttachmentPath("POST", `${doc}/attachments`)).toBe(true);
    expect(isAttachmentPath("GET", `${doc}/attachments`)).toBe(false);
    expect(isCreatePath("POST", `${doc}/attachments`)).toBe(false);
    expect(guardAttachmentBody({ name: "ZZ-TEST PR9.pdf" })).toBeUndefined();
    expect(guardAttachmentBody({ name: "Счёт клиента.pdf" })).toMatch(/ZZ-TEST/);
    expect(attachmentOf(`${doc}/attachments/${fileId}`)).toEqual({ owner: doc, fileId });
    expect(attachmentOf(doc)).toBeUndefined();
    const pdf = zzTestPdf("ZZ-TEST live-rest 2026-12-16T10:00 (удалить)");
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.toString("latin1")).toContain("ZZ-TEST live-rest");
    expect(pdf.toString("latin1").trimEnd().endsWith("%%EOF")).toBe(true);
    expect(SCENARIOS.map((s) => s.pr)).toContain("PR 9");
    expect(STAND_WRITE_TOOLS).toEqual(
      expect.arrayContaining(["write.entity.update_entity", "write.entity.mark_for_deletion"]),
    );
  });

  it("PR 2: образец реализации (только чтение) → тело создания без номера, даты, проведения и ссылки документа", () => {
    const header = headerFromTemplate({
      id: "x",
      number: "0000-000016",
      date: "2026-12-01T00:00:00",
      posted: true,
      comment: "чужой",
      amount: 1000,
      counterparty: { id: "c1", type: "catalogs/counterparties" },
      contract: null,
      attributes: { Комментарий: "чужой", СуммаВключаетНДС: true, ДокументОснование: "y", Склад_Key: "s1" },
      tableLinks: { Услуги: "…" },
    });
    expect(header).toEqual({
      counterparty: "c1",
      contract: null,
      attributes: { СуммаВключаетНДС: true, Склад_Key: "s1" },
    });
    expect(
      rowFromTemplate({
        LineNumber: "1",
        Ref_Key: "x",
        Сумма: 10,
        "Номенклатура@odata.navigationLinkUrl": "…",
      }),
    ).toEqual({ Сумма: 10 });
  });

  it("PR 3: сценарий — «ZZ-TEST» в каждой строке; счёт — во всех строках; договор — у контрагента ZZ-TEST", () => {
    const line = (name: string, content?: string) => ({ name, ...(content ? { content } : {}) });
    expect(guardCreateBody({ buyer: "x", lines: [line("ZZ-TEST услуга")] })).toBeUndefined();
    expect(guardCreateBody({ buyer: "x", lines: [line("услуга", "ZZ-TEST работа")] })).toBeUndefined();
    expect(guardCreateBody({ buyer: "x", lines: [line("ZZ-TEST услуга"), line("чужая")] })).toMatch(
      /ZZ-TEST/,
    );
    expect(guardCreateBody({ buyer: "x", lines: [] })).toMatch(/ZZ-TEST/);
    expect(guardRows([{ Содержание: "ZZ-TEST live-rest услуга" }])).toBeUndefined();
    expect(guardRows([{ Содержание: "ZZ-TEST a" }, { Содержание: "чужая" }])).toMatch(/нет «ZZ-TEST»/);
    expect(guardRows([])).toMatch(/нет «ZZ-TEST»/);
    expect(guardRows(undefined)).toMatch(/нет «ZZ-TEST»/);
    expect(ownerIdOf({ counterparty: { id: "c1", name: "ZZ-TEST" } })).toBe("c1");
    expect(ownerIdOf({ owner: "c2" })).toBe("c2");
    expect(ownerIdOf({ name: "Договор б/н" })).toBeUndefined();
  });

  it("PR 4: quick-sale — основание только Ref_Key (счёт перечитывается); акт сверки — только контрагент ZZ-TEST по Ref_Key", () => {
    const ref = "00000000-0000-4000-8000-000000000701";
    expect(workflowGuard("/v1/workflows/quick-sale", { basis: ref })).toEqual({
      path: `/v1/documents/customer-invoices/${ref}`,
    });
    expect(workflowGuard("/v1/workflows/quick-sale", { basis: "3" })).toMatchObject({
      refusal: expect.stringMatching(/Ref_Key/),
    });
    // Без основания — обычная проверка тела (ZZ-TEST в каждой строке).
    expect(workflowGuard("/v1/workflows/quick-sale", { buyer: "x", lines: [] })).toBeUndefined();
    expect(workflowGuard("/v1/workflows/reconciliation", { counterparty: ref })).toEqual({
      path: `/v1/catalogs/counterparties/${ref}`,
    });
    expect(workflowGuard("/v1/workflows/reconciliation", { counterparty: "240440007327" })).toMatchObject({
      refusal: expect.stringMatching(/ZZ-TEST/),
    });
    expect(workflowGuard("/v1/workflows/services-receipt", { comment: "ZZ-TEST" })).toBeUndefined();
    expect(previousMonth(new Date("2026-12-16T10:00:00Z"))).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(previousMonth(new Date("2026-01-05T10:00:00Z"))).toEqual({ from: "2025-12-01", to: "2025-12-31" });
  });

  it("PR 5: ЭДВС — только предпросмотр; copy-import-item — создание с ZZ-TEST в наименовании; тело импорта", () => {
    expect(workflowGuard("/v1/workflows/kitting-edvs", { basisRef: "x" })).toMatchObject({
      previewOnly: expect.stringMatching(/только предпросмотр/),
    });
    const copy = "/v1/catalogs/items/actions/copy-import-item";
    expect(isCreatePath("POST", copy)).toBe(true);
    expect(guardCreateBody({ name: "ZZ-TEST товар (ZZT1)", article: "ZZT1" })).toBeUndefined();
    expect(guardCreateBody({ name: "Клапан (200)", article: "200" })).toMatch(/ZZ-TEST/);
    expect(isCreatePath("POST", "/v1/workflows/import-receipt")).toBe(true);
    expect(isCreatePath("POST", "/v1/catalogs/items/actions/create-folder")).toBe(false);
    expect(isCreatePath("POST", "/v1/documents/sales/x/actions/post")).toBe(false);
    expect(isCreatePath("PATCH", "/v1/catalogs/items")).toBe(false);
    const body = importReceiptBody({
      tag: "ZZ-TEST live-rest 2026-12-16T10:00 (удалить)",
      stamp: "ABC",
      date: "2026-12-16",
      supplier: "s1",
      contractNumber: "T-1",
      sampleRef: "i1",
    });
    expect(body).toMatchObject({ invoiceNumber: "ZZ-TEST-ABC", total: 1, supplierRef: "s1" });
    expect(body.organizationRef).toBeUndefined();
    const [row] = body.lines as Array<Record<string, unknown>>;
    expect(row).toMatchObject({ article: "ZZTABC", sampleRef: "i1", quantity: 1, price: 1, amount: 1 });
    expect(String(row!.name)).toMatch(/^ZZ-TEST .*\(ZZTABC\)$/);
    expect(guardCreateBody(body)).toBeUndefined();
    expect(kzLocalNow(new Date("2026-12-16T20:30:00Z"))).toBe("2026-12-17T01:30:00");
  });

  it("PR 6: уровень A читается; 200 или 424 not_published, всё прочее (501) — ошибка", () => {
    expect(LEVEL_A_READS).toHaveLength(16);
    for (const path of LEVEL_A_READS) {
      const r = getResource(path.split("/").pop()!)!;
      expect(resourcePath(r), path).toBe(path);
      expect(r.wave, path).toBe(1);
      expect(r.methods, path).toEqual(expect.arrayContaining(["list", "get"]));
    }
    expect(levelAVerdict(200, undefined)).toBe("published");
    expect(levelAVerdict(424, "not_published")).toBe("not_published");
    expect(levelAVerdict(501, "resource_planned")).toBeUndefined();
    expect(levelAVerdict(424, "other")).toBeUndefined();
    expect(levelAVerdict(500, undefined)).toBeUndefined();
  });

  it("PR 8: уровень B — 55 ресурсов, все читаются (волна 1) и только для чтения; сценарий есть", () => {
    expect(LEVEL_B_READS).toHaveLength(55);
    expect(new Set([...LEVEL_A_READS, ...LEVEL_B_READS]).size).toBe(71);
    for (const path of LEVEL_B_READS) {
      const r = getResource(path.split("/").pop()!)!;
      expect(resourcePath(r), path).toBe(path);
      expect(r.wave, path).toBe(1);
      expect(
        r.methods.every((m) => m === "list" || m === "get"),
        path,
      ).toBe(true);
    }
    expect(SCENARIOS.map((s) => s.pr)).toContain("PR 8");
  });

  it("PR 7: белый список стенда — ценные бумаги и правка справочника есть, ЭДВС нет; отказ 1С по данным", () => {
    expect(STAND_WRITE_TOOLS).toEqual(
      expect.arrayContaining(["write.catalog.create_security", "write.entity.update_entity"]),
    );
    expect(STAND_WRITE_TOOLS).not.toContain("write.warehouse.create_kitting_edvs");
    // Создание ценной бумаги стенда — через «ZZ-TEST» в наименовании, как любого объекта.
    expect(isCreatePath("POST", "/v1/catalogs/securities")).toBe(true);
    expect(guardCreateBody({ name: "ZZ-TEST live-rest PR7 ценная бумага" })).toBeUndefined();
    expect(postRefusedByData(422, "onec_rejected")).toBe(true);
    expect(postRefusedByData(409, "post_not_applied")).toBe(true);
    expect(postRefusedByData(409, "document_posted")).toBe(false);
    expect(postRefusedByData(502, "onec_error")).toBe(false);
  });

  it("сценарии размечены по PR плана; импорт модуля ничего не запускает", () => {
    expect(SCENARIOS.map((s) => s.pr)).toEqual(
      expect.arrayContaining(["PR 1", "PR 2", "PR 3", "PR 4", "PR 5", "PR 6", "PR 7"]),
    );
  });
});
