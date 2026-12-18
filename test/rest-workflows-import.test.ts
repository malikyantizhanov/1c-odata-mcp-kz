/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  FileOperationStore,
  MemoryOperationStore,
  type OperationStore,
} from "../src/core/operation-store.js";
import type { ToolCaller } from "../src/core/reports.js";
import { REST_TOOL_WRITES } from "../src/core/workflows.js";
import { buildOpenApi } from "../src/rest/openapi.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { EDVS, ITEMS, SOURCES, VS } from "../src/tools/edvs-plan.js";
import { ITEM, RECEIPT } from "../src/tools/import-goods.js";
import { args as kitArgs, balance, first, fixture, wh } from "./support/edvs.js";
import { ORG, type Row } from "./support/fake-1c.js";
import { copyArgs, importBase, receiptArgs, vsRef } from "./support/snt-import.js";

/**
 * Сценарии PLAN2 PR 5 через механизм PR 3 на подставной 1С с настоящими MCP-инструментами:
 * import-receipt (write.purchase.create_import_receipt; новые артикулы — needs_input с действием copy-import-item),
 * действие POST /v1/catalogs/items/actions/copy-import-item (write.catalog.copy_import_item) и kitting-edvs
 * (read.warehouse.prepare_kitting_edvs → write.warehouse.create_kitting_edvs; инструмент вне ветки повтора server.ts —
 * повтор confirm только по журналу, без второй записи).
 */

const RECEIPT_TOOL = "write.purchase.create_import_receipt";
const COPY_TOOL = "write.catalog.copy_import_item";
const PREPARE = "read.warehouse.prepare_kitting_edvs";
const KIT_TOOL = "write.warehouse.create_kitting_edvs";
const STATUS = "write.operation.status";
const BACKEND = { configured: true, authorized: true };
const ITEMS_ACTION = "/v1/catalogs/items/actions/copy-import-item";

const dirs: string[] = [];
const files: FileOperationStore[] = [];
afterAll(() => {
  for (const s of files) s.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

type Fake = ReturnType<typeof importBase>;
/** Подмена ответа инструмента на confirm: потерянный ответ (запись дошла) или заданный результат. */
type Intercept = "lost" | ((args: Record<string, unknown>) => Promise<CallToolResult>) | undefined;

function rest(f: Fake, kind: "memory" | "file") {
  const real = toolWriteCaller(f.conn);
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let intercept: Intercept;
  const caller: ToolCaller = async (name, args) => {
    calls.push({ name, args });
    if (name !== STATUS && args.confirm === true && intercept) {
      const mode = intercept;
      intercept = undefined;
      if (mode !== "lost") return mode(args);
      await real(name, args);
      throw new Error("Request timed out");
    }
    return real(name, args);
  };
  const now = Date.now();
  const dir = kind === "file" ? mkdtempSync(join(tmpdir(), "rest-workflows-import-")) : undefined;
  if (dir) dirs.push(dir);
  const open = (): OperationStore => {
    if (!dir) return new MemoryOperationStore({ now: () => now });
    const store = new FileOperationStore(dir, { now: () => now });
    files.push(store);
    return store;
  };
  let operations = open();
  const call = (
    method: string,
    path: string,
    req: Partial<RestRequest> = {},
    extra: Partial<RestContext> = {},
  ): Promise<RestResponse> =>
    dispatch(
      { conn: f.conn, channel: "http", confirm: BACKEND, operations, callWriteTool: caller, ...extra },
      { method, path, ...req },
    );
  return {
    calls,
    call,
    dir,
    post: (path: string, body: unknown, extra: Partial<RestContext> = {}) =>
      call("POST", path, { body }, extra),
    confirm: (op: string, extra: Partial<RestContext> = {}) =>
      call("POST", `/v1/operations/${op}/confirm`, {}, extra),
    interceptNext: (mode: Intercept) => {
      intercept = mode;
    },
    restart: async () => {
      operations = open();
      await (operations as FileOperationStore).init();
    },
  };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const postsTo = (f: Fake, set: string) => f.posts.filter((p) => p.set === set);
const confirmCalls = (r: ReturnType<typeof rest>, tool: string) =>
  r.calls.filter((c) => c.name === tool && c.args.confirm === true);

const IMPORT = "/v1/workflows/import-receipt";
const KITTING = "/v1/workflows/kitting-edvs";
/** Тело REST: организация — из единственной в базе (DECISIONS #7), остальное — как у инструмента. */
const { organizationRef: _org, ...receiptBody } = receiptArgs;
const newArticle = { ...receiptBody, lines: [{ ...receiptBody.lines[0]!, name: "Деталь малая (300)" }] };

for (const kind of ["memory", "file"] as const) {
  describe(`REST /v1/workflows/import-receipt и items/actions/copy-import-item (${kind})`, () => {
    it("предпросмотр → confirm → поступление «Импорт» без проведения; повтор — replayed без второй записи", async () => {
      const f = importBase();
      const r = rest(f, kind);
      const p = await r.post(IMPORT, receiptBody);
      expect(p.status, JSON.stringify(p.body)).toBe(202);
      const op = body(p);
      expect(op).toMatchObject({
        status: "preview",
        kind: "tool",
        resource: "import-receipt",
        plannedId: expect.any(String),
        location: `/v1/documents/purchases/${op.plannedId}`,
        card: {
          title: "Поступление «Импорт» по ТОРГ-12: создать (без проведения)",
          organization: { id: ORG, source: expect.any(String) },
          steps: [{ n: 1, op: "create", path: "/v1/documents/purchases", plannedId: op.plannedId }],
        },
        writable: true,
        equivalentTools: [RECEIPT_TOOL],
      });
      expect(op.card.notes.join(" ")).toMatch(/коннектор их не считает/);
      expect(r.calls.at(-1)!.args).toMatchObject({ organizationRef: ORG, invoiceNumber: "T-2" });
      expect(postsTo(f, RECEIPT)).toHaveLength(0);
      const done = await r.confirm(op.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(done.headers.Location).toBe(`/v1/documents/purchases/${op.plannedId}`);
      expect(body(done)).toMatchObject({
        status: "applied",
        id: op.plannedId,
        posted: false,
        data: { document: { ref: op.plannedId }, currency: "RUB", print: [] },
      });
      const saved = f.store[RECEIPT]!.find((d) => d.Ref_Key === op.plannedId)!;
      expect(saved).toMatchObject({ ВидОперации: "Импорт", НомерВходящегоДокумента: "T-2" });
      expect(saved.Posted === true).toBe(false);
      const again = await r.confirm(op.operationId);
      expect(body(again)).toMatchObject({ replayed: true, id: op.plannedId });
      expect(confirmCalls(r, RECEIPT_TOOL)).toHaveLength(1);
      expect(postsTo(f, RECEIPT)).toHaveLength(1);
      // Та же ТОРГ-12 ещё раз — уже есть: 200 already_applied без операции, второго поступления нет.
      const dup = await r.post(IMPORT, receiptBody);
      expect(dup.status, JSON.stringify(dup.body)).toBe(200);
      expect(body(dup)).toMatchObject({ status: "already_applied", resource: "purchases", id: op.plannedId });
      expect(body(dup).operationId).toBeUndefined();
    });

    it("новый артикул: needs_input с действием copy-import-item → создание товара → новый предпросмотр → поступление", async () => {
      const f = importBase();
      const r = rest(f, kind);
      const asked = await r.post(IMPORT, newArticle);
      expect(asked.status, JSON.stringify(asked.body)).toBe(200);
      expect(body(asked)).toMatchObject({
        status: "needs_input",
        resource: "import-receipt",
        pendingItems: [{ article: "300", name: "Деталь малая (300)", sampleRef: vsRef }],
        actions: [
          {
            method: "POST",
            path: ITEMS_ACTION,
            body: { name: "Деталь малая (300)", article: "300", sampleRef: vsRef },
          },
        ],
      });
      expect(body(asked).hint).toMatch(/copy-import-item/);
      expect(body(asked).operationId).toBeUndefined();
      const p = await r.post(ITEMS_ACTION, body(asked).actions[0].body);
      expect(p.status, JSON.stringify(p.body)).toBe(202);
      const op = body(p);
      expect(op).toMatchObject({
        kind: "tool",
        resource: "items",
        action: "copy-import-item",
        location: `/v1/catalogs/items/${op.plannedId}`,
        card: {
          title: "Номенклатура для импорта по образцу: создать",
          steps: [{ path: "/v1/catalogs/items" }],
        },
        equivalentTools: [COPY_TOOL],
      });
      expect(postsTo(f, ITEM)).toHaveLength(0);
      const done = await r.confirm(op.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(done.headers.Location).toBe(`/v1/catalogs/items/${op.plannedId}`);
      const item = f.store[ITEM]!.find((i) => i.Ref_Key === op.plannedId)!;
      expect(item).toMatchObject({ Артикул: "300", КодТНВЭД: "3922100000" });
      expect(body(await r.confirm(op.operationId))).toMatchObject({ replayed: true });
      expect(postsTo(f, ITEM)).toHaveLength(1);
      // Тот же артикул ещё раз — карточка уже есть: already_applied.
      const twice = await r.post(ITEMS_ACTION, body(asked).actions[0].body);
      expect(body(twice)).toMatchObject({ status: "already_applied", resource: "items", id: op.plannedId });
      // Новый предпросмотр поступления — уже без pendingItems.
      const receipt = await r.post(IMPORT, newArticle);
      expect(receipt.status, JSON.stringify(receipt.body)).toBe(202);
      expect(body(await r.confirm(body(receipt).operationId)).status).toBe("applied");
      const doc = f.store[RECEIPT]!.find((d) => d.Ref_Key === body(receipt).plannedId)!;
      expect((doc.Товары as Row[])[0]).toMatchObject({ Номенклатура_Key: op.plannedId });
    });

    it("курс изменился между предпросмотром и confirm — 412, в 1С ничего не ушло; новый предпросмотр — запись", async () => {
      const f = importBase();
      const r = rest(f, kind);
      const op = body(await r.post(IMPORT, receiptBody));
      f.store.InformationRegister_КурсыВалют![0]!.Курс = 5.9;
      const stale = await r.confirm(op.operationId);
      expect(stale.status, JSON.stringify(stale.body)).toBe(412);
      expect(body(stale)).toMatchObject({ code: "version_mismatch", operationStatus: "failed" });
      expect(postsTo(f, RECEIPT)).toHaveLength(0);
      const fresh = body(await r.post(IMPORT, receiptBody));
      expect(fresh.operationId).not.toBe(op.operationId);
      expect((await r.confirm(fresh.operationId)).status).toBe(201);
      expect(postsTo(f, RECEIPT)).toHaveLength(1);
    });

    it("потерянный ответ → outcome_unknown → повтор досверяет по журналу инструмента, второй записи нет", async () => {
      const f = importBase();
      const r = rest(f, kind);
      const op = body(await r.post(IMPORT, receiptBody));
      r.interceptNext("lost");
      const lost = await r.confirm(op.operationId);
      expect(body(lost)).toMatchObject({ status: "outcome_unknown", retryable: true });
      expect(postsTo(f, RECEIPT)).toHaveLength(1);
      if (kind === "file") await r.restart();
      const again = await r.confirm(op.operationId);
      expect(again.status, JSON.stringify(again.body)).toBe(201);
      expect(body(again)).toMatchObject({ status: "applied", id: op.plannedId, reconciled: true });
      expect(postsTo(f, RECEIPT)).toHaveLength(1);
    });

    it("запрещённые поля — 422; тело — не объект — 400; шлюз: предпросмотр — да, confirm — 403", async () => {
      const f = importBase();
      const r = rest(f, kind);
      for (const field of ["batchKey", "confirm", "operationId", "database"]) {
        const res = await r.post(IMPORT, { ...receiptBody, [field]: field === "confirm" ? true : "x" });
        expect(res.status).toBe(422);
        expect(body(res)).toMatchObject({ code: "unknown_field", field });
      }
      const extra = await r.post(ITEMS_ACTION, { ...copyArgs, comment: "ZZ-TEST" });
      expect(body(extra)).toMatchObject({ status: 422, code: "unknown_field", field: "comment" });
      expect((await r.post(IMPORT, [1])).status).toBe(400);
      const gw = await r.post(IMPORT, receiptBody, { channel: "gateway" });
      expect(gw.status).toBe(202);
      const denied = await r.confirm(body(gw).operationId, { channel: "gateway" });
      expect(denied.status).toBe(403);
      expect(postsTo(f, RECEIPT)).toHaveLength(0);
      expect(r.calls.every((c) => c.args.confirm !== true)).toBe(true);
    });

    it("инструмента нет в ODATA_HTTP_WRITE_TOOLS — предпросмотр writable:false, confirm 403 write_not_allowed", async () => {
      const f = importBase();
      const r = rest(f, kind);
      const writeTools = new Set(["write.sales.quick_invoice"]);
      const p = body(await r.post(ITEMS_ACTION, copyArgs, { writeTools }));
      expect(p).toMatchObject({ writable: false, writeBlocked: { code: "write_not_allowed" } });
      const res = await r.confirm(p.operationId, { writeTools });
      expect(body(res)).toMatchObject({ status: 403, code: "write_not_allowed" });
      expect(postsTo(f, ITEM)).toHaveLength(0);
    });

    if (kind === "file")
      it("в файле операции нет открытых аргументов инструмента (номер ТОРГ-12, артикул)", async () => {
        const f = importBase();
        const r = rest(f, kind);
        const p = body(await r.post(IMPORT, { ...receiptBody, invoiceNumber: "ZZ-TEST-77" }));
        const text = readFileSync(join(r.dir!, `${p.operationId}.json`), "utf8");
        expect(JSON.parse(text)).toMatchObject({ kind: "tool", resource: "import-receipt" });
        expect(text).not.toMatch(/ZZ-TEST-77/);
        expect(text).not.toMatch(/Деталь малая/);
      });
  });

  describe(`REST /v1/workflows/kitting-edvs (${kind})`, () => {
    const { organizationRef: _o, ...kitBody } = kitArgs;

    it("готовый план → 202 с шагами (черновик, источник изделия) → confirm 201; повтор — без вызова инструмента", async () => {
      const f = fixture();
      const r = rest(f, kind);
      const p = await r.post(KITTING, kitBody);
      expect(p.status, JSON.stringify(p.body)).toBe(202);
      const op = body(p);
      expect(op).toMatchObject({
        kind: "tool",
        resource: "kitting-edvs",
        plannedId: expect.any(String),
        location: `/v1/e-docs/virtual-warehouse-docs/${op.plannedId}`,
        card: {
          title: "ЭДВС по комплектации: создать (без проведения)",
          steps: [
            { n: 1, op: "create", path: "/v1/e-docs/virtual-warehouse-docs", plannedId: op.plannedId },
            { n: 2, op: "create", path: "/v1/catalogs/origin-sources" },
          ],
        },
        equivalentTools: [KIT_TOOL],
      });
      expect(r.calls.map((c) => c.name)).toEqual([PREPARE, KIT_TOOL]);
      // Запись — с планом подготовки как есть (basisVersion), организация — подставлена коннектором.
      expect(r.calls[1]!.args).toMatchObject({
        organizationRef: ORG,
        plan: { basisVersion: expect.stringMatching(/^[0-9a-f]{64}$/) },
      });
      expect(f.posts).toHaveLength(0);
      const done = await r.confirm(op.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(body(done)).toMatchObject({
        status: "applied",
        id: op.plannedId,
        posted: false,
        data: { productSourceRef: expect.any(String) },
      });
      expect(f.posts.map((x) => x.set)).toEqual([EDVS, SOURCES]);
      const again = await r.confirm(op.operationId);
      expect(body(again)).toMatchObject({ replayed: true, id: op.plannedId });
      expect(confirmCalls(r, KIT_TOOL)).toHaveLength(1);
      expect(f.store[EDVS]!.filter((d) => d.ДокументОснование === kitArgs.basisRef)).toHaveLength(1);
      // ЭДВС по этой комплектации уже есть — 200 already_applied без операции.
      const existing = await r.post(KITTING, kitBody);
      expect(existing.status, JSON.stringify(existing.body)).toBe(200);
      expect(body(existing)).toMatchObject({
        status: "already_applied",
        resource: "virtual-warehouse-docs",
        id: op.plannedId,
      });
    });

    it("склад не определён → needs_input (вопрос warehouseRef) без операции → ответ → 202", async () => {
      const f = fixture();
      f.store[EDVS] = [];
      const r = rest(f, kind);
      const asked = await r.post(KITTING, kitBody);
      expect(asked.status, JSON.stringify(asked.body)).toBe(200);
      expect(body(asked)).toMatchObject({
        status: "needs_input",
        prepareStatus: "warehouse",
        questions: [{ field: "warehouseRef", answerIn: "warehouseRef", options: [{ value: wh }] }],
      });
      expect(body(asked).operationId).toBeUndefined();
      expect(r.calls.map((c) => c.name)).toEqual([PREPARE]);
      const p = await r.post(KITTING, { ...kitBody, warehouseRef: wh });
      expect(p.status, JSON.stringify(p.body)).toBe(202);
    });

    it("остатки изменились между подготовкой и confirm — 412, ЭДВС не записан", async () => {
      const f = fixture();
      const r = rest(f, kind);
      const op = body(await r.post(KITTING, kitBody));
      f.store[VS + "/Balance"] = [balance(first, 3)];
      const stale = await r.confirm(op.operationId);
      expect(stale.status, JSON.stringify(stale.body)).toBe(412);
      expect(body(stale)).toMatchObject({ code: "version_mismatch" });
      expect(f.posts).toHaveLength(0);
    });

    it("потерянный ответ → outcome_unknown → повтор: исход по журналу, инструмент записи не вызывается", async () => {
      const f = fixture();
      const r = rest(f, kind);
      const op = body(await r.post(KITTING, kitBody));
      r.interceptNext("lost");
      const lost = await r.confirm(op.operationId);
      expect(body(lost)).toMatchObject({ status: "outcome_unknown" });
      const posts = f.posts.length;
      if (kind === "file") await r.restart();
      const again = await r.confirm(op.operationId);
      expect(again.status, JSON.stringify(again.body)).toBe(201);
      expect(body(again)).toMatchObject({ status: "applied", id: op.plannedId, reconciled: true });
      expect(confirmCalls(r, KIT_TOOL)).toHaveLength(1);
      expect(f.posts).toHaveLength(posts);
      expect(f.store[EDVS]!.filter((d) => d.ДокументОснование === kitArgs.basisRef)).toHaveLength(1);
    });

    it("черновик записан, источник изделия — нет: повтор confirm — 409 operation_conflict без повторной отправки", async () => {
      const f = fixture();
      const r = rest(f, kind);
      const op = body(await r.post(KITTING, kitBody));
      const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
      vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
        if (params[0].startsWith(SOURCES + "?") && params[1] === "POST")
          throw Object.assign(new Error("1С отклонила источник"), { status: 400 });
        return http(...params);
      });
      const first = await r.confirm(op.operationId);
      expect(body(first)).toMatchObject({ status: "outcome_unknown" });
      expect(postsTo(f, EDVS)).toHaveLength(1);
      vi.mocked(f.conn.client.request).mockImplementation(http);
      const again = await r.confirm(op.operationId);
      expect(again.status, JSON.stringify(again.body)).toBe(409);
      expect(body(again)).toMatchObject({
        code: "operation_conflict",
        operationStatus: "outcome_unknown",
        resend: false,
      });
      expect(confirmCalls(r, KIT_TOOL)).toHaveLength(1);
      expect(postsTo(f, EDVS)).toHaveLength(1);
      const status = body(await r.call("GET", `/v1/operations/${op.operationId}`));
      expect(status.status).toBe("outcome_unknown");
    });

    it("шлюз: предпросмотр — да, confirm — 403; read-only база — writable:false", async () => {
      const f = fixture();
      const r = rest(f, kind);
      const gw = await r.post(KITTING, kitBody, { channel: "gateway" });
      expect(gw.status).toBe(202);
      expect((await r.confirm(body(gw).operationId, { channel: "gateway" })).status).toBe(403);
      f.conn.cfg.writable = false;
      const ro = body(await r.post(KITTING, { ...kitBody, date: "2026-06-03T12:30:00" }));
      expect(ro).toMatchObject({ writable: false, writeBlocked: { code: "database_read_only" } });
      expect(body(await r.confirm(ro.operationId))).toMatchObject({
        status: 403,
        code: "database_read_only",
      });
      expect(f.posts).toHaveLength(0);
      expect(f.store[ITEMS]).toHaveLength(2);
    });
  });
}

describe("REST PR 5: реестр, схема, OpenAPI", () => {
  it("пишущий вызывающий знает инструменты PR 5 и подготовку ЭДВС; прочее — отказ", async () => {
    expect(REST_TOOL_WRITES).toEqual(
      expect.arrayContaining([RECEIPT_TOOL, COPY_TOOL, KIT_TOOL, PREPARE, STATUS]),
    );
    const f = importBase();
    expect(REST_TOOL_WRITES).toContain("write.snt.create_import_draft");
    await expect(toolWriteCaller(f.conn)("write.unregistered", {})).rejects.toThrow(
      /недоступен сценариям REST/,
    );
  });

  it("схема: тело сценария — аргументы инструмента (организация необязательна), у items — тело действия", async () => {
    const kit = body(await dispatch({ channel: "http" }, { method: "GET", path: "/v1/schema/kitting-edvs" }));
    expect(kit).toMatchObject({ tool: KIT_TOOL, prepareTool: PREPARE });
    expect(kit.body.required).toEqual(expect.arrayContaining(["basisRef", "date"]));
    expect(kit.body.required).not.toContain("organizationRef");
    const imp = body(
      await dispatch({ channel: "http" }, { method: "GET", path: "/v1/schema/import-receipt" }),
    );
    expect(imp.body.required).not.toContain("organizationRef");
    expect(Object.keys(imp.body.properties)).toEqual(
      expect.arrayContaining(["lines", "answers", "lineDecisions"]),
    );
    const items = body(await dispatch({ channel: "http" }, { method: "GET", path: "/v1/schema/items" }));
    const action = items.actions.find((a: any) => a.name === "copy-import-item");
    expect(action).toMatchObject({ collection: true, path: ITEMS_ACTION });
    expect(action.body.required).toEqual(expect.arrayContaining(["name", "article", "sampleRef"]));
    const doc = buildOpenApi() as any;
    for (const path of [IMPORT, KITTING, ITEMS_ACTION])
      expect(Object.keys(doc.paths[path].post.responses)).toEqual(
        expect.arrayContaining(["200", "202", "412"]),
      );
    expect(doc.paths[KITTING].post.description).toMatch(/409 operation_conflict/);
  });
});
