/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  FileOperationStore,
  MemoryOperationStore,
  type OperationStore,
} from "../src/core/operation-store.js";
import { writeToolsFor } from "../src/core/operations.js";
import { getResource } from "../src/core/registry/index.js";
import { logger } from "../src/logger.js";
import { ODataError } from "../src/odata/errors.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, SERVICE, type Store } from "./support/fake-1c.js";

/**
 * REST /v1 запись (этап 4) на подставной 1С: любой мутирующий запрос — предпросмотр (202, operationId), записывает
 * только confirm с токеном бэкенда (DECISIONS #3); сценарий create → preview → confirm → post → patch проведённого
 * 409 → repost → delete-пометка; повторный confirm и потерянный ответ 1С — без дубля; incomplete при сбое
 * проведения (DECISIONS #6); Idempotency-Key; права записи как у MCP (writable, READ_ONLY, ODATA_HTTP_WRITE_TOOLS);
 * корректировка долга — только предпросмотр (#11); суммы зарплаты не пишутся; зачёт аванса — только явно.
 */

/** Все сценарии — на обеих реализациях хранилища операций (PLAN2 PR 1): в памяти и журнал на диске. */
let storeKind: "memory" | "file" = "memory";
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function newStore(now: () => number): OperationStore {
  if (storeKind === "memory") return new MemoryOperationStore({ now });
  const dir = mkdtempSync(join(tmpdir(), "rest-ops-"));
  dirs.push(dir);
  const store = new FileOperationStore(dir, { now });
  void store.init().then(() => store.close());
  return store;
}

const SALES = "Document_РеализацияТоваровУслуг";
const ACCRUALS = "Document_НачислениеЗарплатыРаботникамОрганизаций";
const DOC = { posted: id(700), draft: id(701), accrual: id(800), adjustment: id(810) };
const BACKEND = { configured: true, authorized: true };

function sale(ref: string, number: string, posted: boolean) {
  return {
    Ref_Key: ref,
    Number: number,
    Date: `2026-11-${number.padStart(2, "0")}T10:00:00`,
    Posted: posted,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    СуммаДокумента: 1000,
    ВалютаДокумента_Key: KZT,
    Комментарий: "",
    Товары: [{ LineNumber: "1", Номенклатура_Key: SERVICE, Количество: 1, Цена: 1000, Сумма: 1000 }],
  };
}

function makeStore(): Store {
  const store = baseStore();
  store[SALES] = [sale(DOC.posted, "1", true), sale(DOC.draft, "2", false)];
  store[ACCRUALS] = [
    {
      Ref_Key: DOC.accrual,
      Number: "1",
      Date: "2026-11-30T00:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Начисления: [],
    },
  ];
  store.Document_КорректировкаДолга = [
    {
      Ref_Key: DOC.adjustment,
      Number: "1",
      Date: "2026-11-30T00:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ВидОперации: "СписаниеЗадолженности",
      Комментарий: "",
    },
  ];
  return store;
}

function setup(opts: { writable?: boolean; readOnly?: boolean; store?: Store } = {}) {
  const store = opts.store ?? makeStore();
  const collection = (set: string, table: string) => ({
    name: table,
    type: `Collection(StandardODATA.${set}_${table}_RowType)`,
  });
  const headerOf = (row: Record<string, unknown>) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]))
      .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
  const f = fake1C({
    store,
    writable: opts.writable ?? true,
    readOnly: opts.readOnly ?? false,
    honorSelect: true,
    entities: {
      [SALES]: { properties: [...headerOf(store[SALES]![0]!), collection(SALES, "Товары")] },
      [ACCRUALS]: { properties: [...headerOf(store[ACCRUALS]![0]!), collection(ACCRUALS, "Начисления")] },
    },
  });
  let now = Date.parse("2026-12-16T10:00:00Z");
  const operations = newStore(() => now);
  const ctx = (extra: Partial<RestContext> = {}): RestContext => ({
    conn: f.conn,
    channel: "http",
    confirm: BACKEND,
    operations,
    ...extra,
  });
  const call = (
    method: string,
    path: string,
    req: Partial<RestRequest> = {},
    extra: Partial<RestContext> = {},
  ): Promise<RestResponse> => dispatch(ctx(extra), { method, path, ...req });
  const confirm = (opId: string, extra: Partial<RestContext> = {}) =>
    call("POST", `/v1/operations/${opId}/confirm`, {}, extra);
  return {
    f,
    store,
    operations,
    ctx,
    call,
    confirm,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const salesRow = (store: Store, ref: string) => store[SALES]!.find((r) => r.Ref_Key === ref)!;

describe.each(["memory", "file"] as const)("хранилище операций: %s", (kind) => {
  beforeEach(() => {
    storeKind = kind;
  });
  suite();
});

function suite(): void {
  describe("REST /v1 запись: сценарий create → confirm → post → 409 → repost → delete", () => {
    it("весь путь документа на подставной 1С: предпросмотр ничего не пишет, confirm пишет ровно план", async () => {
      const { f, store, call, confirm } = setup();

      // 1. Создание — только предпросмотр.
      const created = await call("POST", "/v1/documents/sales", {
        body: { counterparty: BUYER, contract: CONTRACT, comment: "ZZ-TEST" },
      });
      expect(created.status).toBe(202);
      const preview = body(created);
      expect(preview).toMatchObject({
        status: "preview",
        resource: "sales",
        kind: "create",
        writable: true,
        card: { steps: [{ n: 1, op: "create", method: "POST" }] },
        confirm: { method: "POST", path: `/v1/operations/${preview.operationId}/confirm`, by: "backend" },
      });
      expect(preview.card.title).toMatch(/черновик, без проведения/);
      expect(preview.card.notes.join(" ")).toMatch(/непроведённым/);
      expect(preview.plannedId).toMatch(/^[0-9a-f-]{36}$/);
      expect(preview.payload).toMatchObject({ Ref_Key: preview.plannedId, Комментарий: "ZZ-TEST" });
      expect(preview.changes).toEqual(expect.arrayContaining([{ field: "Комментарий", to: "ZZ-TEST" }]));
      expect(created.headers.Location).toBe(`/v1/operations/${preview.operationId}`);
      expect(f.posts).toEqual([]);
      expect(body(await call("GET", `/v1/operations/${preview.operationId}`))).toMatchObject({
        status: "preview",
        plannedId: preview.plannedId,
      });

      // 2. Confirm — документ создан непроведённым с назначенной ссылкой; повтор не создаёт дубль.
      const done = await confirm(preview.operationId);
      expect(done.status).toBe(201);
      const docId = preview.plannedId as string;
      expect(done.headers.Location).toBe(`/v1/documents/sales/${docId}`);
      expect(body(done)).toMatchObject({
        status: "applied",
        outcome: "applied",
        id: docId,
        posted: false,
        replayed: false,
      });
      expect(f.posts).toHaveLength(1);
      expect(salesRow(store, docId)).toMatchObject({ Комментарий: "ZZ-TEST" });
      expect(salesRow(store, docId).Posted).toBeUndefined();
      const replay = await confirm(preview.operationId);
      expect(replay.status).toBe(201);
      expect(body(replay)).toMatchObject({ outcome: "applied", id: docId, replayed: true });
      expect(f.posts).toHaveLength(1);
      expect(store[SALES]!.filter((r) => r.Ref_Key === docId)).toHaveLength(1);

      // 3. Проведение — отдельная операция и отдельное согласие.
      const post = await call("POST", `/v1/documents/sales/${docId}/actions/post`);
      expect(post.status).toBe(202);
      expect(body(post).changes).toEqual([{ field: "Posted", from: false, to: true }]);
      expect(salesRow(store, docId).Posted).toBeUndefined();
      expect(body(await confirm(body(post).operationId))).toMatchObject({ outcome: "applied", posted: true });
      expect(f.actions).toEqual([`${SALES}/Post`]);

      // 4. Правка проведённого — 409 document_posted со шагами REST и альтернативой.
      const patch409 = await call("PATCH", `/v1/documents/sales/${docId}`, {
        body: { comment: "ZZ-TEST правка" },
      });
      expect(patch409.status).toBe(409);
      expect(body(patch409)).toMatchObject({
        code: "document_posted",
        restSteps: [
          { method: "POST", path: `/v1/documents/sales/${docId}/actions/unpost` },
          { method: "PATCH", path: `/v1/documents/sales/${docId}` },
          { method: "POST", path: `/v1/documents/sales/${docId}/actions/post` },
        ],
        alternative: { query: "postedPolicy=repost" },
      });

      // 5. postedPolicy=repost — одна операция, одно согласие, три шага в предпросмотре.
      const repost = await call("PATCH", `/v1/documents/sales/${docId}`, {
        query: { postedPolicy: "repost" },
        body: { comment: "ZZ-TEST правка" },
      });
      expect(repost.status).toBe(202);
      const rp = body(repost);
      expect(rp.card.steps.map((s: any) => s.op)).toEqual(["unpost", "patch", "post"]);
      expect(rp.card).toMatchObject({ repost: true, temporarilyUnposted: true });
      expect(rp.card.notes.join(" ")).toMatch(/временно будет непроведён/);
      expect(rp.changes).toEqual([{ field: "Комментарий", from: "ZZ-TEST", to: "ZZ-TEST правка" }]);
      expect(rp.basisVersion).toMatch(/^W\//);
      const reposted = await confirm(rp.operationId);
      expect(reposted.status).toBe(200);
      expect(body(reposted)).toMatchObject({ outcome: "applied", posted: true });
      expect(f.actions).toEqual([`${SALES}/Post`, `${SALES}/Unpost`, `${SALES}/Post`]);
      expect(salesRow(store, docId)).toMatchObject({ Комментарий: "ZZ-TEST правка", Posted: true });

      // 6. DELETE проведённого — 409; после unpost — пометка на удаление, объект остаётся в 1С.
      expect((await call("DELETE", `/v1/documents/sales/${docId}`)).status).toBe(409);
      await confirm(body(await call("POST", `/v1/documents/sales/${docId}/actions/unpost`)).operationId);
      const del = await call("DELETE", `/v1/documents/sales/${docId}`);
      expect(del.status).toBe(202);
      expect(body(del).card.steps).toEqual([
        expect.objectContaining({ op: "mark-deleted", method: "PATCH" }),
      ]);
      expect(body(await confirm(body(del).operationId))).toMatchObject({ outcome: "applied", deleted: true });
      expect(salesRow(store, docId)).toMatchObject({ DeletionMark: true });
      expect(f.patches.at(-1)).toMatchObject({ ref: docId, body: { DeletionMark: true } });

      // 7. Повторный DELETE — 200 alreadyMarked, без операции и без записи.
      const again = await call("DELETE", `/v1/documents/sales/${docId}`);
      expect(again.status).toBe(200);
      expect(body(again)).toMatchObject({ status: "already_applied", alreadyMarked: true });
      expect(body(again).operationId).toBeUndefined();
    });

    it("repost: проведение не прошло — outcome incomplete, posted:false и инструкция; повтор не проводит снова", async () => {
      const { f, store, call, confirm } = setup();
      const op = body(
        await call("PATCH", `/v1/documents/sales/${DOC.posted}`, {
          query: { postedPolicy: "repost" },
          body: { comment: "ZZ-TEST" },
        }),
      ).operationId;
      f.failOn((set) =>
        set === `${SALES}/Post`
          ? new ODataError({ kind: "bad_request", status: 400, message: "Не удалось провести документ" })
          : undefined,
      );
      const res = await confirm(op);
      expect(res.status).toBe(200);
      expect(body(res)).toMatchObject({ status: "incomplete", outcome: "incomplete", posted: false });
      expect(body(res).steps.map((s: any) => s.status)).toEqual(["done", "done", "failed"]);
      expect(body(res).instruction).toMatch(/не провёлся/);
      expect(salesRow(store, DOC.posted)).toMatchObject({ Posted: false, Комментарий: "ZZ-TEST" });
      const again = await confirm(op);
      expect(body(again)).toMatchObject({ outcome: "incomplete", replayed: true });
      expect(f.actions).toEqual([`${SALES}/Unpost`]);
    });
  });

  describe("REST /v1 запись: исправления по живому прогону на Aru Market", () => {
    /** Как 1С на Aru Market: строка табличной части без LineNumber в POST/PATCH — 500 «внутренняя ошибка OData». */
    function strictLines(f: ReturnType<typeof setup>["f"]) {
      const request = f.conn.client.request as unknown as MockInstance<(...a: unknown[]) => Promise<unknown>>;
      const real = request.getMockImplementation()!;
      request.mockImplementation((...a: unknown[]) => {
        const sent = a[2] as Record<string, unknown> | undefined;
        const unnumbered =
          (a[1] === "POST" || a[1] === "PATCH") &&
          sent &&
          Object.values(sent).some(
            (v) =>
              Array.isArray(v) && v.some((row) => row && typeof row === "object" && row.LineNumber == null),
          );
        return unnumbered
          ? Promise.reject(
              new ODataError({
                kind: "server",
                status: 500,
                message: "Внутренняя ошибка OData",
                deterministic: true,
              }),
            )
          : real(...a);
      });
    }
    const line = (n: number) => ({ Номенклатура_Key: SERVICE, Количество: n, Цена: 100, Сумма: 100 * n });

    it("POST с табличной частью без LineNumber: строки нумеруются «1», «2» — 1С принимает (201)", async () => {
      const { f, store, call, confirm } = setup();
      strictLines(f);
      const res = await call("POST", "/v1/documents/sales", {
        body: { counterparty: BUYER, comment: "ZZ-TEST", tables: { Товары: [line(1), line(2)] } },
      });
      expect(res.status).toBe(202);
      const p = body(res);
      expect(p.payload.Товары.map((r: any) => r.LineNumber)).toEqual(["1", "2"]);
      expect(p.card.warnings.map((w: any) => w.code)).not.toContain("lines_renumbered");
      const done = await confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(salesRow(store, p.plannedId).Товары).toEqual([
        expect.objectContaining({ LineNumber: "1", Количество: 1 }),
        expect.objectContaining({ LineNumber: "2", Количество: 2 }),
      ]);
    });

    it("PATCH с заменой табличной части: свои LineNumber клиента перенумеровываются по порядку с предупреждением", async () => {
      const { f, store, call, confirm } = setup();
      strictLines(f);
      const res = await call("PATCH", `/v1/documents/sales/${DOC.draft}`, {
        body: { tables: { Товары: [{ ...line(3), LineNumber: 5 }, line(4)] } },
      });
      expect(res.status).toBe(202);
      const p = body(res);
      expect(p.payload.Товары.map((r: any) => r.LineNumber)).toEqual(["1", "2"]);
      expect(p.card.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "lines_renumbered", param: "tables.Товары" }),
        ]),
      );
      expect((await confirm(p.operationId)).status).toBe(200);
      expect(salesRow(store, DOC.draft).Товары).toEqual([
        expect.objectContaining({ LineNumber: "1", Количество: 3 }),
        expect.objectContaining({ LineNumber: "2", Количество: 4 }),
      ]);
    });

    it("PUT с табличными частями: строки тоже нумеруются", async () => {
      const { f, store, call, confirm } = setup();
      strictLines(f);
      const etag = (await call("GET", `/v1/documents/sales/${DOC.draft}`)).headers.ETag!;
      const row = salesRow(store, DOC.draft);
      const attributes = Object.fromEntries(
        Object.entries(row).filter(
          ([k, v]) => !Array.isArray(v) && !["Ref_Key", "DataVersion", "Posted", "DeletionMark"].includes(k),
        ),
      );
      const res = await call("PUT", `/v1/documents/sales/${DOC.draft}`, {
        body: { attributes, tables: { Товары: [line(7)] } },
        headers: { ifMatch: etag },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(body(res).payload.Товары).toEqual([expect.objectContaining({ LineNumber: "1", Количество: 7 })]);
      expect((await confirm(body(res).operationId)).status).toBe(200);
      expect(salesRow(store, DOC.draft).Товары).toEqual([expect.objectContaining({ LineNumber: "1" })]);
    });

    it("plannedId — UUID версии 1 (как ссылки 1С и Ref_Key MCP)", async () => {
      const { call } = setup();
      const p = body(await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER } }));
      expect(p.plannedId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(p.payload.Ref_Key).toBe(p.plannedId);
    });

    it("type в problem+json — документация этого репозитория, не апстрима", async () => {
      const { call } = setup();
      const res = await call("PATCH", `/v1/documents/sales/${DOC.posted}`, { body: { comment: "x" } });
      expect(body(res).type).toBe(
        "https://github.com/malikyantizhanov/1c-odata-mcp-kz/blob/main/docs/REST.md#document_posted",
      );
    });
  });

  describe("REST /v1 запись: действие «провести» без эффекта", () => {
    it("1С ответила 2xx, а Posted не изменился — 409 post_not_applied, а не «исход неизвестен»", async () => {
      const { f, store, call, confirm } = setup();
      const op = body(await call("POST", `/v1/documents/sales/${DOC.draft}/actions/post`)).operationId;
      const request = f.conn.client.request as unknown as MockInstance<(...a: unknown[]) => Promise<unknown>>;
      const real = request.getMockImplementation()!;
      request.mockImplementation((...a: unknown[]) =>
        a[1] === "POST" && String(a[0]).includes("/Post") ? Promise.resolve({}) : real(...a),
      );
      const res = await confirm(op);
      expect(res.status).toBe(409);
      expect(body(res)).toMatchObject({ code: "post_not_applied", operationStatus: "failed", posted: false });
      expect(salesRow(store, DOC.draft).Posted).toBe(false);
    });
  });

  describe("REST /v1 запись: повтор и потерянный ответ — без дубля", () => {
    const lost = () => new ODataError({ kind: "timeout", message: "1С не ответила вовремя" });

    it("ответ 1С потерян, документ создан — confirm досверяет по назначенной ссылке (201, без второго POST)", async () => {
      const { f, store, call, confirm } = setup();
      const p = body(
        await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER, comment: "ZZ-TEST" } }),
      );
      // 1С записала документ (ровно команду предпросмотра), но ответ не дошёл.
      f.failOn((set) => {
        if (set !== SALES) return undefined;
        store[SALES]!.push({ ...p.payload, Number: "9", DeletionMark: false });
        f.failOn(undefined);
        return lost();
      });
      const res = await confirm(p.operationId);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(body(res)).toMatchObject({ outcome: "applied", id: p.plannedId });
      expect(store[SALES]!.filter((r) => r.Ref_Key === p.plannedId)).toHaveLength(1);
    });

    it("ответ потерян, документа нет — outcome_unknown; повторный confirm сверяет и отправляет с той же ссылкой", async () => {
      const { f, store, call, confirm } = setup();
      const p = body(
        await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER, comment: "ZZ-TEST" } }),
      );
      f.failOn((set) => (set === SALES ? lost() : undefined));
      const unknown = await confirm(p.operationId);
      expect(unknown.status).toBe(200);
      expect(body(unknown)).toMatchObject({
        status: "outcome_unknown",
        outcome: "outcome_unknown",
        retryable: true,
      });
      expect(body(unknown).instruction).toMatch(/Не создавайте заново/);
      expect(body(await call("GET", `/v1/operations/${p.operationId}`))).toMatchObject({
        status: "outcome_unknown",
      });
      // Отмена после неизвестного исхода запрещена: запись могла дойти.
      expect((await call("POST", `/v1/operations/${p.operationId}/cancel`)).status).toBe(409);
      f.failOn(undefined);
      const retried = await confirm(p.operationId);
      expect(retried.status).toBe(201);
      expect(body(retried)).toMatchObject({ outcome: "applied", id: p.plannedId });
      expect(f.posts.map((x) => x.body.Ref_Key)).toEqual([p.plannedId]);
      expect(store[SALES]!.filter((r) => r.Ref_Key === p.plannedId)).toHaveLength(1);
      expect(body(await confirm(p.operationId))).toMatchObject({ replayed: true });
      expect(f.posts).toHaveLength(1);
    });

    it("исход неизвестен, а 1С дописала документ позже — повторный confirm находит его и не отправляет второй раз", async () => {
      const { f, store, call, confirm } = setup();
      const p = body(
        await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER, comment: "ZZ-TEST" } }),
      );
      f.failOn((set) => (set === SALES ? lost() : undefined));
      expect(body(await confirm(p.operationId)).status).toBe("outcome_unknown");
      f.failOn(undefined);
      store[SALES]!.push({ ...sale(p.plannedId, "9", false), Комментарий: "ZZ-TEST" });
      const res = await confirm(p.operationId);
      expect(res.status).toBe(201);
      expect(body(res)).toMatchObject({ outcome: "applied", id: p.plannedId, reconciled: true });
      expect(f.posts).toEqual([]);
      expect(store[SALES]!.filter((r) => r.Ref_Key === p.plannedId)).toHaveLength(1);
    });

    it("чтение статуса само находит записанный документ: без confirm и без второй записи", async () => {
      const { f, store, call, confirm } = setup();
      const p = body(
        await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER, comment: "ZZ-TEST" } }),
      );
      f.failOn((set) => (set === SALES ? lost() : undefined));
      expect(body(await confirm(p.operationId)).status).toBe("outcome_unknown");
      f.failOn(undefined);
      store[SALES]!.push({ ...sale(p.plannedId, "9", false), Комментарий: "ZZ-TEST" });
      const seen = await call("GET", `/v1/operations/${p.operationId}`);
      expect(body(seen)).toMatchObject({
        status: "applied",
        result: { outcome: "applied", id: p.plannedId, posted: false, reconciled: true },
      });
      expect(f.posts).toEqual([]);
      expect(body(await confirm(p.operationId))).toMatchObject({ id: p.plannedId, replayed: true });
      expect(f.posts).toEqual([]);
    });

    it("документа нет: через 15 минут чтение статуса закрывает операцию, поздний confirm ничего не пишет", async () => {
      const { f, call, confirm, tick } = setup();
      const p = body(
        await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER, comment: "ZZ-TEST" } }),
      );
      f.failOn((set) => (set === SALES ? lost() : undefined));
      await confirm(p.operationId);
      f.failOn(undefined);
      tick(14 * 60_000);
      expect(body(await call("GET", `/v1/operations/${p.operationId}`)).status).toBe("outcome_unknown");
      tick(60_000);
      const closed = body(await call("GET", `/v1/operations/${p.operationId}`));
      expect(closed).toMatchObject({ status: "failed", problem: { code: "not_written" } });
      expect(body(await confirm(p.operationId))).toMatchObject({ code: "not_written", replayed: true });
      expect(f.posts).toEqual([]);
    });

    it("1С не отвечает на чтение — исход остаётся неизвестным и через сутки", async () => {
      const { f, call, confirm, tick } = setup();
      const p = body(
        await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER, comment: "ZZ-TEST" } }),
      );
      f.failOn((set) => (set === SALES ? lost() : undefined));
      await confirm(p.operationId);
      vi.spyOn(f.conn.client, "readAssigned").mockRejectedValue(lost());
      tick(24 * 60 * 60_000);
      expect(body(await call("GET", `/v1/operations/${p.operationId}`)).status).toBe("outcome_unknown");
    });

    it("правка: исход неизвестен, а поля уже записаны — повторный confirm подтверждает без второго PATCH", async () => {
      const { f, store, call, confirm } = setup();
      const p = body(
        await call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "ZZ-TEST" } }),
      );
      // PATCH документа уходит в 1С, ответ теряется (подставная 1С не умеет failOn для PATCH — подменяем запрос).
      const request = f.conn.client.request as unknown as MockInstance<(...a: unknown[]) => Promise<unknown>>;
      const real = request.getMockImplementation()!;
      let failing = true;
      request.mockImplementation((...a: unknown[]) =>
        failing && a[1] === "PATCH" ? Promise.reject(lost()) : real(...a),
      );
      expect(body(await confirm(p.operationId)).status).toBe("outcome_unknown");
      failing = false;
      expect(f.patches).toEqual([]);
      // 1С на самом деле применила правку (версия +1, поле записано).
      const row = salesRow(store, DOC.draft);
      row.Комментарий = "ZZ-TEST";
      row.DataVersion = Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]).toString("base64");
      const res = await confirm(p.operationId);
      expect(body(res)).toMatchObject({ status: "applied", outcome: "applied", reconciled: true });
      expect(f.patches.filter((x) => x.ref === DOC.draft)).toEqual([]);
    });

    it("параллельные confirm одной операции — одна запись в 1С", async () => {
      const { f, call, confirm } = setup();
      const p = body(
        await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER, comment: "ZZ-TEST" } }),
      );
      const [a, b] = await Promise.all([confirm(p.operationId), confirm(p.operationId)]);
      expect([a.status, b.status]).toEqual([201, 201]);
      expect([body(a).replayed, body(b).replayed].sort()).toEqual([false, true]);
      expect(f.posts).toHaveLength(1);
    });
  });

  describe("REST /v1 операции: подтверждение, отмена, срок, идемпотентность", () => {
    it("confirm — только токен бэкенда: шлюз агента, нет токена, неверный токен — 403 и операция не тронута", async () => {
      const { f, call, confirm } = setup();
      const op = body(
        await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER } }),
      ).operationId;
      const gateway = await confirm(op, { channel: "gateway" });
      expect(body(gateway)).toMatchObject({ status: 403, code: "forbidden_scope" });
      expect(body(await confirm(op, { confirm: { configured: false, authorized: false } }))).toMatchObject({
        status: 403,
        code: "confirm_disabled",
      });
      expect(body(await confirm(op, { confirm: { configured: true, authorized: false } }))).toMatchObject({
        status: 403,
        code: "forbidden_scope",
      });
      expect(f.posts).toEqual([]);
      expect(body(await call("GET", `/v1/operations/${op}`)).status).toBe("preview");
      // Тело confirm не принимается: подменить данные между предпросмотром и подтверждением нельзя.
      const swapped = await call("POST", `/v1/operations/${op}/confirm`, { body: { comment: "другое" } });
      expect(swapped.status).toBe(400);
    });

    it("cancel: предпросмотр отменён — confirm 409; повтор cancel — 200; выполненную операцию отменить нельзя", async () => {
      const { f, call, confirm } = setup();
      const op = body(
        await call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "x" } }),
      ).operationId;
      const cancelled = await call("POST", `/v1/operations/${op}/cancel`);
      expect(body(cancelled)).toMatchObject({ status: "cancelled" });
      expect(body(await call("POST", `/v1/operations/${op}/cancel`))).toMatchObject({ replayed: true });
      expect(body(await confirm(op))).toMatchObject({ status: 409, code: "operation_conflict" });
      expect(f.patches).toEqual([]);
      const other = body(
        await call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "y" } }),
      ).operationId;
      await confirm(other);
      expect(body(await call("POST", `/v1/operations/${other}/cancel`))).toMatchObject({
        status: 409,
        code: "operation_conflict",
      });
    });

    it("срок предпросмотра истёк — 410 operation_expired; статус expired", async () => {
      const { f, call, confirm, tick, operations } = setup();
      const op = body(
        await call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "x" } }),
      ).operationId;
      tick(operations.opts.previewTtlMs + 1000);
      expect(body(await confirm(op))).toMatchObject({ status: 410, code: "operation_expired" });
      expect(body(await call("GET", `/v1/operations/${op}`)).status).toBe("expired");
      expect(f.patches).toEqual([]);
    });

    it("Idempotency-Key: тот же запрос — тот же предпросмотр; другой запрос с тем же ключом — 422", async () => {
      const { call, confirm } = setup();
      const req = { body: { counterparty: BUYER, comment: "ZZ-TEST" }, headers: { idempotencyKey: "k-1" } };
      const first = body(await call("POST", "/v1/documents/sales", req));
      const second = await call("POST", "/v1/documents/sales", req);
      expect(second.status).toBe(202);
      expect(body(second)).toMatchObject({ operationId: first.operationId, replayed: true });
      const reused = await call("POST", "/v1/documents/sales", {
        ...req,
        body: { counterparty: BUYER, comment: "другое" },
      });
      expect(reused.status).toBe(422);
      expect(body(reused)).toMatchObject({ code: "idempotency_key_reused", operationId: first.operationId });
      // После подтверждения тот же ключ отдаёт результат, а не новый предпросмотр.
      await confirm(first.operationId);
      const after = await call("POST", "/v1/documents/sales", req);
      expect(after.status).toBe(200);
      expect(body(after)).toMatchObject({
        status: "applied",
        replayed: true,
        result: { outcome: "applied" },
      });
      expect(
        (await call("POST", "/v1/documents/sales", { ...req, headers: { idempotencyKey: "плохой ключ" } }))
          .status,
      ).toBe(400);
    });

    it("без ключа тот же запрос в течение 10 минут — прежний предпросмотр; позже — новый", async () => {
      const { call, tick } = setup();
      const req = { body: { comment: "ZZ-TEST" } };
      const a = body(await call("PATCH", `/v1/documents/sales/${DOC.draft}`, req));
      const b = body(await call("PATCH", `/v1/documents/sales/${DOC.draft}`, req));
      expect(b).toMatchObject({ operationId: a.operationId, replayed: true });
      tick(11 * 60_000);
      const c = body(await call("PATCH", `/v1/documents/sales/${DOC.draft}`, req));
      expect(c.operationId).not.toBe(a.operationId);
    });

    it("операции видны только своему подключению; список с отбором по статусу; неизвестный параметр — 422", async () => {
      const { call, ctx } = setup();
      const op = body(
        await call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "x" } }),
      ).operationId;
      const list = body(await call("GET", "/v1/operations", { query: { status: "preview" } }));
      expect(list.data.map((o: any) => o.operationId)).toEqual([op]);
      expect(list.data[0]).toMatchObject({ resource: "sales", kind: "patch", status: "preview" });
      expect((await call("GET", "/v1/operations", { query: { vatRate: "1" } })).status).toBe(422);
      const stranger = setup();
      const foreign = await dispatch(
        { ...ctx(), conn: stranger.f.conn },
        { method: "GET", path: `/v1/operations/${op}` },
      );
      expect(foreign.status).toBe(404);
    });
  });

  describe("REST /v1 запись: права и правила предметной области", () => {
    it("база без writable: предпросмотр есть (writable:false, причина), confirm — 403 database_read_only", async () => {
      const store = makeStore();
      const rw = setup({ store });
      const op = body(await rw.call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "x" } }));
      expect(op.writable).toBe(true);
      // Тот же адрес и логин, но запись у подключения выключена (writable:false в X-OneC-Connection).
      const ro = setup({ store, writable: false });
      const res = await rw.confirm(op.operationId, { conn: ro.f.conn });
      expect(body(res)).toMatchObject({ status: 403, code: "database_read_only" });
      expect(body(await rw.call("GET", `/v1/operations/${op.operationId}`)).status).toBe("preview");
      const preview = body(
        await ro.call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "y" } }),
      );
      expect(preview).toMatchObject({ writable: false, writeBlocked: { code: "database_read_only" } });
      expect(ro.f.patches).toEqual([]);
      const readOnly = setup({ readOnly: true });
      const blocked = body(
        await readOnly.call("POST", "/v1/documents/sales", { body: { counterparty: BUYER } }),
      );
      expect(blocked.writeBlocked.code).toBe("database_read_only");
      expect(blocked.writeBlocked.reason).toMatch(/READ_ONLY/);
    });

    it("белый список ODATA_HTTP_WRITE_TOOLS действует и в REST: нет инструмента — write_not_allowed", async () => {
      const { f, call, confirm } = setup();
      const onlyPost = { writeTools: new Set(["write.document.post_document"]) };
      const create = body(
        await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER } }, onlyPost),
      );
      expect(create.writeBlocked).toMatchObject({ code: "write_not_allowed" });
      expect(body(await confirm(create.operationId, onlyPost))).toMatchObject({
        status: 403,
        code: "write_not_allowed",
      });
      expect(f.posts).toEqual([]);
      const post = body(await call("POST", `/v1/documents/sales/${DOC.draft}/actions/post`, {}, onlyPost));
      expect(post.writable).toBe(true);
      expect(body(await confirm(post.operationId, onlyPost))).toMatchObject({
        outcome: "applied",
        posted: true,
      });
      expect(writeToolsFor({ kind: "create" }, getResource("counterparties")!)).toContain(
        "write.counterparty.create_counterparty",
      );
      expect(writeToolsFor({ kind: "delete" }, getResource("sales")!)).toEqual([
        "write.entity.mark_for_deletion",
      ]);
    });

    it("корректировка долга (DECISIONS #11): предпросмотр есть, confirm — 403 write_disabled, в 1С ничего", async () => {
      const { f, call, confirm } = setup();
      const res = await call("POST", "/v1/documents/debt-adjustments", {
        body: { counterparty: BUYER, comment: "ZZ-TEST" },
      });
      expect(res.status).toBe(202);
      expect(body(res)).toMatchObject({ writable: false, writeBlocked: { code: "write_disabled" } });
      expect(body(res).card.notes.join(" ")).toMatch(/manual-entries/);
      expect(body(await confirm(body(res).operationId))).toMatchObject({
        status: 403,
        code: "write_disabled",
      });
      expect(f.posts).toEqual([]);
      expect(
        (await call("PATCH", `/v1/documents/debt-adjustments/${DOC.adjustment}`, { body: { comment: "x" } }))
          .status,
      ).toBe(405);
    });

    it("зачёт аванса 3510 → 1210 — только с явным offsetAdvance:true (и предупреждением); автозачёта нет", async () => {
      const { call } = setup();
      const implicit = await call("POST", "/v1/documents/debt-adjustments", {
        body: { counterparty: BUYER, ВидОперации: "ЗачетАвансаПокупателя" },
      });
      expect(implicit.status).toBe(422);
      expect(body(implicit)).toMatchObject({ code: "offset_requires_consent", field: "offsetAdvance" });
      const explicit = await call("POST", "/v1/documents/debt-adjustments", {
        body: { counterparty: BUYER, ВидОперации: "ЗачетАвансаПокупателя", offsetAdvance: true },
      });
      expect(explicit.status).toBe(202);
      expect(body(explicit).card.warnings.map((w: any) => w.code)).toContain("advance_offset");
      expect(body(explicit).payload.offsetAdvance).toBeUndefined();
    });

    it("зарплата: суммы расчётной части не пишутся (422 calculated_by_1c), calculate — вне коннектора (501)", async () => {
      const { f, call } = setup();
      const sums = await call("PATCH", `/v1/payroll/accruals/${DOC.accrual}`, {
        body: { tables: { Начисления: [{ Сотрудник_Key: id(5), Результат: 500000 }] } },
      });
      expect(sums.status).toBe(422);
      expect(body(sums).code).toBe("calculated_by_1c");
      const calc = await call("POST", `/v1/payroll/accruals/${DOC.accrual}/actions/calculate`);
      expect(body(calc)).toMatchObject({ status: 501, code: "external_action" });
      expect(f.patches).toEqual([]);
    });

    it("ETag: GET отдаёт W/DataVersion; чужой If-Match — 412; PUT без If-Match — 428; правка после предпросмотра — 412 при confirm", async () => {
      const { f, call, confirm } = setup();
      const got = await call("GET", `/v1/documents/sales/${DOC.draft}`);
      const etag = got.headers.ETag!;
      expect(etag).toMatch(/^W\//);
      const stale = await call("PATCH", `/v1/documents/sales/${DOC.draft}`, {
        body: { comment: "x" },
        headers: { ifMatch: 'W/"AAAAAAAAAAk="' },
      });
      expect(body(stale)).toMatchObject({ status: 412, code: "version_mismatch" });
      expect(
        body(await call("PUT", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "x" } })),
      ).toMatchObject({
        status: 428,
        code: "precondition_required",
      });
      const op = body(
        await call("PATCH", `/v1/documents/sales/${DOC.draft}`, {
          body: { comment: "ZZ-TEST" },
          headers: { ifMatch: etag },
        }),
      ).operationId;
      // Кто-то изменил документ между предпросмотром и подтверждением.
      await confirm(
        body(await call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "другое" } }))
          .operationId,
      );
      const res = await confirm(op);
      expect(body(res)).toMatchObject({ status: 412, code: "version_mismatch", operationStatus: "failed" });
      expect(body(await confirm(op))).toMatchObject({ status: 412, replayed: true });
      expect(f.patches.filter((x) => x.ref === DOC.draft)).toHaveLength(1);
    });

    it("неизвестное поле записи — 422 unknown_field; лишний параметр — 422; справочник только для чтения — 405", async () => {
      const { call } = setup();
      expect(
        body(await call("POST", "/v1/documents/sales", { body: { counterparty: BUYER, vatRateX: 1 } })),
      ).toMatchObject({
        status: 422,
        code: "unknown_field",
      });
      expect(
        (
          await call("PATCH", `/v1/documents/sales/${DOC.draft}`, {
            body: { comment: "x" },
            query: { force: "1" },
          })
        ).status,
      ).toBe(422);
      expect((await call("POST", "/v1/catalogs/vat-rates", { body: { name: "12%" } })).status).toBe(405);
      // Имя 1С в пути записи принимается (точный алиас) — с предупреждением в карточке.
      const alias = await call("PATCH", `/v1/documents/РеализацияТоваровУслуг/${DOC.draft}`, {
        body: { comment: "ZZ-TEST" },
      });
      expect(alias.status).toBe(202);
      expect(body(alias)).toMatchObject({ resource: "sales" });
      expect(body(alias).card.warnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "autocorrected", to: "sales" })]),
      );
    });

    it("журнал: строка rest operation без тела записи и без секретов подключения", async () => {
      const info = vi.spyOn(logger, "info");
      const { call, confirm } = setup();
      const op = body(
        await call("POST", "/v1/documents/sales", {
          body: { counterparty: BUYER, comment: "ZZ-TEST-тайна" },
        }),
      );
      await confirm(op.operationId);
      const rows = info.mock.calls.filter((c) => c[1] === "rest operation");
      const logged = JSON.stringify(rows);
      expect(logged).toContain(op.operationId);
      expect(logged).toContain('"status":"applied"');
      expect(logged).not.toContain("ZZ-TEST-тайна");
      for (const [fields] of rows) expect(Object.keys(fields as object)).not.toContain("payload");
      info.mockRestore();
    });
  });
}
