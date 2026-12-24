/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileOperationStore,
  MemoryOperationStore,
  type OperationStore,
} from "../src/core/operation-store.js";
import type { ToolCaller } from "../src/core/reports.js";
import { KZ_WRITE_TOOLS } from "../src/tools/write-kz.js";
import { REST_TOOL_WRITES, VAT_NOTE } from "../src/core/workflows.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { buildOpenApi } from "../src/rest/openapi.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, ORG, SERVICE_NAME, type Store } from "./support/fake-1c.js";

/**
 * Сценарии REST /v1 через проверенный MCP-инструмент (PLAN2 PR 3, DECISIONS2 #4–#6) на подставной 1С:
 * POST /v1/workflows/quick-invoice — предпросмотр write.sales.quick_invoice (в 1С ничего не пишется) → операция вида
 * tool (202); confirm токеном бэкенда — тот же инструмент с confirm=true и его operationId: сверка карточки, групповая
 * запись и повтор без дубля — у журнала инструмента. Не хватает данных — 200 needs_input без операции; batchKey и поля
 * сервера — 422; данные в 1С изменились — 412; потерянный ответ — outcome_unknown и повтор без второй записи.
 */

const QUICK = "write.sales.quick_invoice";
const INVOICES = "Document_СчетНаОплатуПокупателю";
const BACKEND = { configured: true, authorized: true };
const PATH = "/v1/workflows/quick-invoice";

let storeKind: "memory" | "file" = "memory";
const dirs: string[] = [];
const files: FileOperationStore[] = [];
afterAll(() => {
  for (const s of files) s.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const input = {
  buyer: BUYER,
  date: "2026-10-08",
  lines: [{ name: SERVICE_NAME, quantity: 1, price: 47, kind: "service" }],
};

function newStore(now: () => number, dir?: string): OperationStore {
  if (storeKind === "memory" && !dir) return new MemoryOperationStore({ now });
  const root = dir ?? mkdtempSync(join(tmpdir(), "rest-workflows-"));
  if (!dir) dirs.push(root);
  const store = new FileOperationStore(root, { now });
  files.push(store);
  return store;
}

/** Обрыв на границе REST ↔ инструмент: before — до вызова, after — инструмент отработал, ответ потерян. */
type Drop = "before" | "after" | undefined;

function setup(opts: { store?: Store; writable?: boolean } = {}) {
  const f = fake1C({
    printOnCreate: false,
    ...(opts.store ? { store: opts.store } : {}),
    ...(opts.writable === false ? { writable: false } : {}),
  });
  const real = toolWriteCaller(f.conn);
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let drop: Drop;
  const caller: ToolCaller = async (name, args) => {
    calls.push({ name, args });
    if (name === QUICK && args.confirm === true && drop) {
      const mode = drop;
      drop = undefined;
      if (mode === "before") throw new Error("socket hang up");
      await real(name, args);
      throw new Error("Request timed out");
    }
    return real(name, args);
  };
  let now = Date.now();
  let operations = newStore(() => now);
  const dir = operations instanceof FileOperationStore ? dirs.at(-1) : undefined;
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
    f,
    calls,
    call,
    preview: (body: unknown = input, extra: Partial<RestContext> = {}, req: Partial<RestRequest> = {}) =>
      call("POST", PATH, { body, ...req }, extra),
    confirm: (op: string, extra: Partial<RestContext> = {}) =>
      call("POST", `/v1/operations/${op}/confirm`, {}, extra),
    dropNext: (mode: Drop) => {
      drop = mode;
    },
    restart: async () => {
      operations = newStore(() => now, dir);
      await (operations as FileOperationStore).init();
    },
    tick: (ms: number) => {
      now += ms;
    },
  };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const invoicePosts = (f: ReturnType<typeof fake1C>) => f.posts.filter((p) => p.set === INVOICES);

describe.each(["memory", "file"] as const)("хранилище операций: %s", (kind) => {
  beforeEach(() => {
    storeKind = kind;
  });
  suite(kind);
});

function suite(kind: "memory" | "file"): void {
  describe("REST /v1/workflows/quick-invoice", () => {
    it("carries explicit VAT-on-top pricing from /prepare through the workflow preview", async () => {
      const store = baseStore();
      store.Catalog_Организации![0]!.НомерСвидетельстваПоНДС = "0012345";
      const { f, call, preview } = setup({ store });
      const preparation = await call("POST", "/v1/prepare", {
        body: { target: "quick-invoice", draft: { ...input, sumIncludesVat: false } },
      });
      expect(preparation.status, JSON.stringify(preparation.body)).toBe(200);
      expect(body(preparation)).toMatchObject({
        ready: true,
        writeWith: { args: { sumIncludesVat: false }, rest: { body: { sumIncludesVat: false } } },
      });
      const res = await preview(body(preparation).writeWith.rest.body);
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(body(res).card.summary).toMatchObject({
        sumIncludesVat: false,
        totals: { withVat: true, total: 54.52 },
      });
      expect(invoicePosts(f)).toEqual([]);
    });

    it.each([
      { vatPayer: true, inputMode: undefined, expectedMode: true, total: 10_000 },
      { vatPayer: true, inputMode: false, expectedMode: false, total: 11_600 },
      { vatPayer: false, inputMode: true, expectedMode: false, total: 10_000 },
    ])("returns the prepared invoice VAT flag for $vatPayer / $inputMode", async (scenario) => {
      const store = baseStore();
      if (scenario.vatPayer) store.Catalog_Организации![0]!.НомерСвидетельстваПоНДС = "0012345";
      const { f, preview, confirm } = setup({ store });
      const res = await preview({
        ...input,
        ...(scenario.inputMode === undefined ? {} : { sumIncludesVat: scenario.inputMode }),
        lines: [{ ...input.lines[0], price: 10_000 }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const draft = body(res);
      expect(draft.card.summary).toMatchObject({
        sumIncludesVat: scenario.expectedMode,
        totals: { withVat: scenario.vatPayer, total: scenario.total },
      });
      expect(invoicePosts(f)).toEqual([]);
      expect((await confirm(draft.operationId)).status).toBe(201);
      expect(invoicePosts(f)).toHaveLength(1);
      expect(invoicePosts(f)[0]!.body).toMatchObject({
        УчитыватьНДС: scenario.vatPayer,
        СуммаВключаетНДС: scenario.expectedMode,
      });
    });

    it("предпросмотр → 202 операция tool (в 1С ничего); confirm → 201 и Location счёта; повтор — replayed без второй записи", async () => {
      const { f, calls, preview, confirm, call } = setup();
      const res = await preview();
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p).toMatchObject({
        status: "preview",
        kind: "tool",
        resource: "quick-invoice",
        writable: true,
        equivalentTools: [QUICK],
        card: {
          title: "Счёт на оплату покупателю: создать (без проведения)",
          steps: [
            {
              n: 1,
              op: "create",
              method: "POST",
              path: "/v1/documents/customer-invoices",
              title: "Счёт на оплату покупателю (без проведения)",
            },
          ],
          organization: { id: ORG, source: "single" },
          summary: {
            buyer: { ref: BUYER },
            contract: { ref: CONTRACT },
            totals: { total: 47 },
          },
          possibleDuplicates: [],
        },
      });
      expect(p.card.notes).toContain(VAT_NOTE);
      expect(p.plannedId).toBe(p.card.steps[0].plannedId);
      expect(p.location).toBe(`/v1/documents/customer-invoices/${p.plannedId}`);
      // operationId инструмента и его аргументы в ответ не попадают: подтверждает только REST confirm.
      expect(JSON.stringify(p)).not.toMatch(/"operationId":"[0-9a-f]{8}-/);
      expect(f.posts).toEqual([]);
      expect(calls.map((c) => [c.name, c.args.confirm ?? false])).toEqual([[QUICK, false]]);
      expect(calls[0]!.args).toMatchObject({ ...input, organization: ORG });

      const done = await confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      const d = body(done);
      expect(d).toMatchObject({
        status: "applied",
        outcome: "applied",
        replayed: false,
        resource: "quick-invoice",
        id: p.plannedId,
        location: `/v1/documents/customer-invoices/${p.plannedId}`,
        posted: false,
        data: {
          invoice: { ref: p.plannedId, total: 47, posted: false },
          ids: [{ step: "invoice", resource: "customer-invoices", id: p.plannedId }],
          print: [{ form: "invoice", path: `/v1/documents/customer-invoices/${p.plannedId}/print/invoice` }],
        },
      });
      expect(done.headers.Location).toBe(`/v1/documents/customer-invoices/${p.plannedId}`);
      expect(invoicePosts(f)).toHaveLength(1);
      expect(invoicePosts(f)[0]!.body).toMatchObject({ Ref_Key: p.plannedId, Posted: false });
      // confirm — тот же инструмент с теми же аргументами, confirm=true и operationId его предпросмотра.
      const confirmed = calls.at(-1)!;
      expect(confirmed.name).toBe(QUICK);
      expect(confirmed.args).toMatchObject({ ...calls[0]!.args, confirm: true });
      expect(typeof confirmed.args.operationId).toBe("string");

      const again = await confirm(p.operationId);
      expect(again.status).toBe(201);
      expect(body(again)).toMatchObject({ replayed: true, id: p.plannedId });
      expect(invoicePosts(f)).toHaveLength(1);
      const state = await call("GET", `/v1/operations/${p.operationId}`);
      expect(body(state)).toMatchObject({ status: "applied", kind: "tool", result: { id: p.plannedId } });
    });

    it("результат совпадает с прямым MCP-вызовом quick_invoice на тех же данных", async ({
      onTestFinished,
    }) => {
      // Оба пути добавляют к дате счёта текущее время, вплоть до секунды.
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const rest = setup();
      const p = body(await rest.preview());
      await rest.confirm(p.operationId);
      const direct = fake1C({ printOnCreate: false });
      const plan = await direct.call(QUICK, { ...input, organization: ORG });
      await direct.call(QUICK, {
        ...input,
        organization: ORG,
        confirm: true,
        operationId: plan.structuredContent!.operationId,
      });
      const strip = (b: Record<string, unknown>) => {
        const { Ref_Key: _ref, ...rest } = b;
        return rest;
      };
      expect(rest.f.posts.map((x) => x.set)).toEqual(direct.posts.map((x) => x.set));
      expect(strip(invoicePosts(rest.f)[0]!.body)).toEqual(strip(invoicePosts(direct)[0]!.body));
    });

    it("договор и номенклатура создаются шагами с plannedId; ids шагов в результате", async () => {
      const store = baseStore();
      store.Catalog_ДоговорыКонтрагентов = [];
      const { f, preview, confirm } = setup({ store });
      const res = await preview({ ...input, lines: [{ name: "Новая услуга ZZ-TEST", price: 10 }] });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p.card.steps.map((s: any) => [s.path, typeof s.plannedId])).toEqual([
        ["/v1/catalogs/contracts", "string"],
        ["/v1/catalogs/items", "string"],
        ["/v1/documents/customer-invoices", "string"],
      ]);
      expect(p.changes.map((c: any) => c.text)).toEqual([
        "Создать: Договор «Договор б/н»",
        "Создать: Услуга «Новая услуга ZZ-TEST»",
        "Создать: Счёт на оплату покупателю (без проведения)",
      ]);
      const done = await confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(f.posts.map((x) => [x.set, x.body.Ref_Key])).toEqual([
        ["Catalog_ДоговорыКонтрагентов", p.card.steps[0].plannedId],
        ["Catalog_Номенклатура", p.card.steps[1].plannedId],
        [INVOICES, p.card.steps[2].plannedId],
      ]);
      expect(body(done).data.ids).toEqual([
        {
          step: "contract",
          resource: "contracts",
          id: p.card.steps[0].plannedId,
          location: `/v1/catalogs/contracts/${p.card.steps[0].plannedId}`,
        },
        {
          step: "nomenclature:0",
          resource: "items",
          id: p.card.steps[1].plannedId,
          location: `/v1/catalogs/items/${p.card.steps[1].plannedId}`,
        },
        {
          step: "invoice",
          resource: "customer-invoices",
          id: p.plannedId,
          location: `/v1/documents/customer-invoices/${p.plannedId}`,
        },
      ]);
    });

    it.each(["buyer-bin", "contract-number"])(
      "данные в 1С изменились между предпросмотром и confirm (%s) — 412, в 1С ничего не ушло",
      async (mode) => {
        const { f, preview, confirm } = setup();
        const p = body(await preview());
        if (mode === "buyer-bin")
          f.store.Catalog_Контрагенты![0]!.ИдентификационныйКодЛичности = "9".repeat(12);
        else f.store.Catalog_ДоговорыКонтрагентов![0]!.НомерДоговора = "R-200";
        const res = await confirm(p.operationId);
        expect(res.status, JSON.stringify(res.body)).toBe(412);
        expect(body(res)).toMatchObject({
          code: "version_mismatch",
          operationStatus: "failed",
          writeAttempted: false,
        });
        expect(body(res).detail).toMatch(/новый предпросмотр/);
        expect(f.posts).toEqual([]);
        const again = await confirm(p.operationId);
        expect(again.status).toBe(412);
        expect(body(again).replayed).toBe(true);
        expect(f.posts).toEqual([]);
      },
    );

    it("потерянный ответ инструмента → outcome_unknown; повтор confirm досверяет журнал — без второй записи", async () => {
      const { f, calls, preview, confirm, dropNext } = setup();
      const p = body(await preview());
      dropNext("after");
      const lost = await confirm(p.operationId);
      expect(lost.status, JSON.stringify(lost.body)).toBe(200);
      expect(body(lost)).toMatchObject({
        status: "outcome_unknown",
        outcome: "outcome_unknown",
        retryable: true,
        problem: { code: "outcome_unknown" },
      });
      expect(body(lost).instruction).toMatch(new RegExp(p.plannedId));
      expect(invoicePosts(f)).toHaveLength(1);

      const retry = await confirm(p.operationId);
      expect(retry.status, JSON.stringify(retry.body)).toBe(201);
      expect(body(retry)).toMatchObject({ status: "applied", id: p.plannedId, reconciled: true });
      expect(invoicePosts(f)).toHaveLength(1);
      // Сначала статус по журналу инструмента, затем confirm (квитанция из журнала, без записи).
      expect(calls.slice(-2).map((c) => c.name)).toEqual(["write.operation.status", QUICK]);
    });

    it("чтение статуса сценария находит документ по журналу инструмента и ничего не пишет", async () => {
      const { f, calls, call, preview, confirm, dropNext } = setup();
      const p = body(await preview());
      dropNext("after");
      expect(body(await confirm(p.operationId)).status).toBe("outcome_unknown");
      calls.length = 0;
      const seen = body(await call("GET", `/v1/operations/${p.operationId}`));
      expect(seen).toMatchObject({
        status: "applied",
        result: { outcome: "applied", id: p.plannedId, posted: false, reconciled: true },
      });
      expect(calls.map((c) => c.name)).toEqual(["write.operation.status"]);
      expect(invoicePosts(f)).toHaveLength(1);
    });

    it("журнал инструмента потерян: документ находит назначенная ссылка, а её отсутствие ничего не закрывает", async () => {
      const noJournal: Partial<RestContext> = {
        callWriteTool: async () => ({ content: [], structuredContent: { status: "not_in_journal" } }),
      };
      const { f, call, preview, confirm, dropNext, tick } = setup();
      const read = async (id: string) => body(await call("GET", `/v1/operations/${id}`, {}, noJournal));
      const lost = body(await preview());
      dropNext("before");
      await confirm(lost.operationId);
      tick(15 * 60_000);
      expect((await read(lost.operationId)).status).toBe("outcome_unknown");
      const p = body(await preview());
      dropNext("after");
      await confirm(p.operationId);
      expect(await read(p.operationId)).toMatchObject({ status: "applied", result: { id: p.plannedId } });
      expect(invoicePosts(f)).toHaveLength(1);
    });

    /** 1С сохранила документ, но часть полей записала по-своему. */
    const storedDifferently = (
      f: ReturnType<typeof fake1C>,
      change: (row: Record<string, unknown>) => void,
    ) => {
      const http = vi.mocked(f.conn.client.request);
      const send = http.getMockImplementation()!;
      http.mockImplementation(async (...req) => {
        const out = await send(...req);
        if (req[1] !== "POST" || !String(req[0]).startsWith(INVOICES)) return out;
        const row = f.store[INVOICES]!.at(-1)!;
        change(row);
        return structuredClone(row);
      });
    };

    /** Версия до исправления документ не перечитывала: операция оставалась неизвестной. */
    const withoutStatus = (f: ReturnType<typeof fake1C>): Partial<RestContext> => {
      const real = toolWriteCaller(f.conn);
      return {
        callWriteTool: async (name, args) =>
          name === "write.operation.status" ? { isError: true, content: [] } : real(name, args),
      };
    };

    it("документ записан с отличием: исход известен, поле названо, второй записи нет", async () => {
      const { f, call, preview, confirm } = setup();
      storedDifferently(f, (row) => (row.СуммаДокумента = 999));
      const p = body(await preview());
      const done = await confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(body(done).instruction).toMatch(/записан в 1С.*СуммаДокумента.*Создавать заново не нужно/);
      const difference = {
        status: "applied_with_conflict",
        outcome: "applied_with_conflict",
        id: p.plannedId,
        reconciled: true,
        verification: { status: "different", objects: [{ ref: p.plannedId, status: "different" }] },
      };
      expect(body(done)).toMatchObject(difference);
      expect(body(done).verification.objects[0].differences).toContainEqual(
        expect.objectContaining({ field: "СуммаДокумента", actual: 999 }),
      );
      const { id: _id, status: _status, ...result } = difference;
      expect(body(await call("GET", `/v1/operations/${p.operationId}`))).toMatchObject({
        status: "applied_with_conflict",
        result: { ...result, id: p.plannedId },
      });
      expect(invoicePosts(f)).toHaveLength(1);
    });

    it("прежняя запись, закрытая расхождением как неизвестная, выясняется чтением статуса", async () => {
      const { f, call, preview, confirm } = setup();
      storedDifferently(f, (row) => (row.СуммаДокумента = 999));
      const p = body(await preview());
      expect(body(await confirm(p.operationId, withoutStatus(f))).status).toBe("outcome_unknown");
      f.store[INVOICES]!.at(-1)!.СуммаДокумента = 47; // бухгалтер исправил документ в 1С
      expect(body(await call("GET", `/v1/operations/${p.operationId}`))).toMatchObject({
        status: "applied",
        result: { id: p.plannedId, reconciled: true },
      });
      expect(invoicePosts(f)).toHaveLength(1);
    });

    it("документ с отличием потом удалили из 1С: операция закрыта, новый предпросмотр возможен", async () => {
      const { f, call, preview, confirm } = setup();
      storedDifferently(f, (row) => (row.СуммаДокумента = 999));
      const p = body(await preview());
      await confirm(p.operationId, withoutStatus(f));
      f.store[INVOICES]!.pop();
      expect(body(await call("GET", `/v1/operations/${p.operationId}`))).toMatchObject({
        status: "failed",
        problem: { code: "not_written", detail: expect.stringContaining("сейчас его в 1С нет") },
      });
      expect(invoicePosts(f)).toHaveLength(1);
    });

    it("сценарий не ушёл в 1С: через 15 минут чтение статуса закрывает операцию", async () => {
      const { f, call, preview, confirm, dropNext, tick } = setup();
      const p = body(await preview());
      dropNext("before");
      await confirm(p.operationId);
      expect(body(await call("GET", `/v1/operations/${p.operationId}`)).status).toBe("outcome_unknown");
      tick(15 * 60_000);
      expect(body(await call("GET", `/v1/operations/${p.operationId}`))).toMatchObject({
        status: "failed",
        problem: { code: "not_written" },
      });
      expect(f.posts).toEqual([]);
    });

    it("обрыв до вызова инструмента → outcome_unknown; повтор: журнал — prepared, запись одна", async () => {
      const { f, preview, confirm, dropNext } = setup();
      const p = body(await preview());
      dropNext("before");
      const lost = await confirm(p.operationId);
      expect(body(lost).status).toBe("outcome_unknown");
      expect(f.posts).toEqual([]);
      const retry = await confirm(p.operationId);
      expect(retry.status, JSON.stringify(retry.body)).toBe(201);
      expect(invoicePosts(f)).toHaveLength(1);
    });

    it("не хватает данных (DECISIONS2 #5) — 200 needs_input с вариантами и вопросами, операции нет", async () => {
      const { f, preview, call } = setup();
      const res = await preview({ ...input, buyer: "TRADE" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const b = body(res);
      expect(b).toMatchObject({
        status: "needs_input",
        resource: "quick-invoice",
        path: PATH,
        choices: [{ field: "buyer", options: [{ ref: BUYER }] }],
        questions: [{ field: "buyer" }],
      });
      expect(b.questions[0].text).toMatch(/buyer/);
      expect(b.hint).toMatch(/операции нет/);
      expect(b.operationId).toBeUndefined();
      const ops = await call("GET", "/v1/operations");
      expect(body(ops).data).toEqual([]);
      expect(f.posts).toEqual([]);
    });

    it("договоров «С покупателем» нет, есть «Прочее» — 200 needs_input с договорами и вариантом «создать», операции нет", async () => {
      const s = baseStore();
      const base = s["Catalog_ДоговорыКонтрагентов"]![0]!;
      s["Catalog_ДоговорыКонтрагентов"] = [
        { ...base, Ref_Key: id(901), Description: "24-T", НомерДоговора: "24-T", ВидДоговора: "Прочее" },
        { ...base, Ref_Key: id(902), Description: "Без договора", НомерДоговора: "", ВидДоговора: "Прочее" },
      ];
      s["Catalog_Контрагенты"]![0]!["ОсновнойДоговорКонтрагента_Key"] = id(901);
      const { f, preview, call } = setup({ store: s });
      const res = await preview();
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const b = body(res);
      expect(b).toMatchObject({
        status: "needs_input",
        choices: [
          {
            field: "contract",
            options: [
              { ref: id(901), kind: "Прочее", main: true },
              { ref: id(902), kind: "Прочее" },
              { action: "create", name: "Договор б/н", contract: "б/н" },
            ],
          },
        ],
      });
      expect(b.operationId).toBeUndefined();
      expect(body(await call("GET", "/v1/operations")).data).toEqual([]);
      // Ответ «б/н» — предпросмотр с созданием «Договор б/н».
      const create = await preview({ ...input, contract: "б/н" });
      expect(create.status, JSON.stringify(create.body)).toBe(202);
      expect(body(create).card.summary.contract).toMatchObject({ name: "Договор б/н" });
      expect(f.posts).toEqual([]);
    });

    it.each([
      ["batchKey", "b-1", /DECISIONS2 #6/],
      ["confirm", true, /X-Confirm-Token/],
      ["operationId", "6b221382-e634-83bf-a934-9a24fffd71e7", /назначает сервер/],
      ["database", "default", /X-OneC-Connection/],
      ["outputDir", "x", /print/],
      ["comment", "ZZ-TEST", /нет/],
    ])("поле %s в теле — 422 unknown_field, инструмент не вызывается", async (field, value, why) => {
      const { calls, preview } = setup();
      const res = await preview({ ...input, [field]: value });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(body(res)).toMatchObject({ code: "unknown_field", field });
      expect(body(res).detail).toMatch(why);
      expect(body(res).allowedValues).toContain("buyer");
      expect(body(res).allowedValues).not.toContain("batchKey");
      expect(calls).toEqual([]);
    });

    it("неверные значения — 422 invalid_value; нет тела — 400; параметры запроса — 422", async () => {
      const { calls, preview, call } = setup();
      const empty = await preview({ ...input, lines: [] });
      expect(empty.status).toBe(422);
      expect(body(empty)).toMatchObject({ code: "invalid_value", field: "lines" });
      const price = await preview({ ...input, lines: [{ name: "x", price: -1 }] });
      expect(body(price)).toMatchObject({ code: "invalid_value", field: "lines.0.price" });
      const none = await call("POST", PATH);
      expect(none.status).toBe(400);
      const query = await call("POST", PATH, { body: input, query: { dryRun: "true" } });
      expect(body(query)).toMatchObject({ code: "unknown_filter" });
      expect(calls).toEqual([]);
    });

    it("шлюз onec.request: предпросмотр — да; confirm — 403 всегда", async () => {
      const { f, preview, confirm } = setup();
      const res = await preview(input, { channel: "gateway", confirm: undefined });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const denied = await confirm(body(res).operationId, { channel: "gateway" });
      expect(denied.status).toBe(403);
      expect(body(denied).code).toBe("forbidden_scope");
      const noToken = await confirm(body(res).operationId, {
        confirm: { configured: true, authorized: false },
      });
      expect(noToken.status).toBe(403);
      expect(f.posts).toEqual([]);
    });

    it("инструмента нет в ODATA_HTTP_WRITE_TOOLS — writeBlocked и 403 write_not_allowed; есть — запись", async () => {
      const blocked = setup();
      const others = new Set(["write.document.create_document"]);
      const res = await blocked.preview(input, { writeTools: others });
      expect(res.status).toBe(202);
      expect(body(res)).toMatchObject({ writable: false, writeBlocked: { code: "write_not_allowed" } });
      expect(body(res).writeBlocked.reason).toMatch(QUICK);
      const denied = await blocked.confirm(body(res).operationId, { writeTools: others });
      expect(denied.status).toBe(403);
      expect(body(denied).code).toBe("write_not_allowed");
      expect(blocked.f.posts).toEqual([]);

      const allowed = setup();
      const ok = await allowed.preview(input, { writeTools: new Set([QUICK]) });
      const done = await allowed.confirm(body(ok).operationId, { writeTools: new Set([QUICK]) });
      expect(done.status, JSON.stringify(done.body)).toBe(201);
    });

    it("база только для чтения — предпросмотр с writeBlocked, confirm 403", async () => {
      const { f, preview, confirm } = setup({ writable: false });
      const res = await preview();
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(body(res)).toMatchObject({ writable: false, writeBlocked: { code: "database_read_only" } });
      const denied = await confirm(body(res).operationId);
      expect(denied.status).toBe(403);
      expect(body(denied).code).toBe("database_read_only");
      expect(f.posts).toEqual([]);
    });

    it("X-Organization — организация сценария (поле тела важнее); неизвестная — 422", async () => {
      const { calls, preview } = setup();
      const res = await preview(input, { organizationHeader: "Aru Market ИП" });
      expect(body(res).card.organization).toMatchObject({ id: ORG, source: "header" });
      expect(calls[0]!.args.organization).toBe(ORG);
      const wrong = await preview({ ...input, organization: "Нет такой" });
      expect(wrong.status).toBe(422);
      expect(body(wrong).code).toBe("ref_not_found");
    });

    it("Idempotency-Key: тот же запрос — та же операция без второго вызова инструмента; другой — 422", async () => {
      const { calls, preview } = setup();
      const key = { headers: { idempotencyKey: "wf-1" } };
      const first = await preview(input, {}, key);
      const again = await preview(input, {}, key);
      expect(body(again)).toMatchObject({ operationId: body(first).operationId, replayed: true });
      expect(calls).toHaveLength(1);
      const other = await preview({ ...input, date: "2026-10-09" }, {}, key);
      expect(other.status).toBe(422);
      expect(body(other).code).toBe("idempotency_key_reused");
    });

    it("отменённый предпросмотр не подтверждается; истёкший — 410", async () => {
      const { f, preview, confirm, call, tick } = setup();
      const a = body(await preview());
      expect((await call("POST", `/v1/operations/${a.operationId}/cancel`)).status).toBe(200);
      expect((await confirm(a.operationId)).status).toBe(409);
      const b = body(await preview({ ...input, date: "2026-10-09" }));
      tick(31 * 60_000);
      expect((await confirm(b.operationId)).status).toBe(410);
      expect(f.posts).toEqual([]);
    });

    it("copy документа передаёт ссылку из пути; GET сценария — 405", async () => {
      const { call, calls } = setup();
      await call("POST", `/v1/documents/sales/${id(30)}/actions/copy`, { body: {} });
      expect(calls[0]).toMatchObject({
        name: "write.document.copy_document",
        args: { ref: id(30), entitySet: "Document_РеализацияТоваровУслуг" },
      });
      const get = await call("GET", PATH);
      expect(get.status).toBe(405);
    });

    if (kind === "file")
      it("перезапуск коннектора между предпросмотром и confirm (журнал на диске) — confirm и повтор без дубля", async () => {
        const { f, preview, confirm, restart } = setup();
        const p = body(await preview());
        await restart();
        const done = await confirm(p.operationId);
        expect(done.status, JSON.stringify(done.body)).toBe(201);
        await restart();
        const again = await confirm(p.operationId);
        expect(body(again)).toMatchObject({ replayed: true, id: p.plannedId });
        expect(invoicePosts(f)).toHaveLength(1);
      });

    if (kind === "file")
      it("в файле операции нет открытых аргументов инструмента и его operationId (всё — в зашифрованной части)", async () => {
        const { calls, preview } = setup();
        const p = body(await preview({ ...input, buyerName: "ZZ-TEST открытое имя" }));
        const dir = dirs.at(-1)!;
        const text = readFileSync(join(dir, `${p.operationId}.json`), "utf8");
        const open = JSON.parse(text) as Record<string, unknown>;
        expect(open).toMatchObject({ kind: "tool", resource: "quick-invoice", plannedId: p.plannedId });
        expect(text).not.toMatch(/ZZ-TEST открытое имя/);
        expect(text).not.toMatch(BUYER);
        expect(text).not.toMatch(String(calls[0]!.args.organization));
        expect(text).not.toMatch(SERVICE_NAME);
      });
  });
}

describe("REST /v1/workflows: безопасность и самоописание", () => {
  it("пишущий вызывающий: только REST_TOOL_WRITES; прочие инструменты (запись и чтение) — отказ до вызова", async () => {
    expect([...REST_TOOL_WRITES].sort()).toEqual(
      [
        "read.warehouse.prepare_kitting_edvs",
        ...KZ_WRITE_TOOLS.filter(
          (t) =>
            ![
              "write.document.create_document",
              "write.document.update_document",
              "write.document.update_document_lines",
              "write.document.post_document",
              "write.entity.mark_for_deletion",
              "write.entity.update_entity",
            ].includes(t),
        ),
      ].sort(),
    );
    const f = fake1C({ printOnCreate: false });
    const call = toolWriteCaller(f.conn);
    for (const name of [
      "write.document.create_document",
      "write.entity.mark_for_deletion",
      "read.document.print_invoice",
      "onec.request",
    ])
      await expect(call(name, {})).rejects.toThrow(/недоступен сценариям REST/);
    const status = await call("write.operation.status", {
      operationId: "6b221382-e634-83bf-a934-9a24fffd71e7",
    });
    expect(status.content.length).toBeGreaterThan(0);
  });

  it("маршруты чтения пишущий вызывающий не получают: отчёт без вызывающего чтения — 500, а не запись", async () => {
    const f = fake1C({ printOnCreate: false });
    let used = 0;
    const res = await dispatch(
      {
        conn: f.conn,
        channel: "http",
        callWriteTool: async () => {
          used++;
          throw new Error("не должен вызываться");
        },
      },
      { method: "GET", path: "/v1/reports/inventory" },
    );
    expect(res.status).toBe(500);
    expect(body(res).detail).toMatch(/Инструменты чтения недоступны/);
    expect(used).toBe(0);
  });

  it("схема /v1/schema/quick-invoice и OpenAPI: тело — аргументы инструмента без полей сервера", async () => {
    const res = await dispatch({ channel: "http" }, { method: "GET", path: "/v1/schema/quick-invoice" });
    const s = body(res);
    expect(s).toMatchObject({
      tool: QUICK,
      result: { resource: "customer-invoices", printForms: ["invoice"] },
    });
    expect(Object.keys(s.body.properties)).toEqual(
      expect.arrayContaining(["buyer", "lines", "organization", "contract", "paymentCode"]),
    );
    for (const k of ["batchKey", "confirm", "operationId", "database", "outputDir"]) {
      expect(s.body.properties[k]).toBeUndefined();
      expect(s.forbiddenFields[k]).toEqual(expect.any(String));
    }
    expect(s.body.required).toEqual(expect.arrayContaining(["buyer", "lines"]));
    const doc = buildOpenApi() as any;
    const op = doc.paths[PATH].post;
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(["200", "202", "403", "412", "422"]));
    expect(op.requestBody.content["application/json"].schema.properties.batchKey).toBeUndefined();
    // Все сценарии подключены (PLAN2 PR 3–5): в контракте каждый сценарий из реестра.
    expect(doc.paths["/v1/workflows/import-receipt"].post.operationId).toBe("workflow_import_receipt");
    expect(doc.components.schemas.Operation.properties.kind.enum).toContain("tool");
  });
});
