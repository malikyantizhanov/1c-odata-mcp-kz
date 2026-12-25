/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileOperationStore,
  MemoryOperationStore,
  type OperationStore,
} from "../src/core/operation-store.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, SERVICE, type Store } from "./support/fake-1c.js";

/**
 * REST post/unpost после правки документа (баг 0.7.71): stateless-dedupe по отпечатку без Idempotency-Key
 * возвращал старый PREVIEW со старым basisVersion, а confirm — 412 version_mismatch.
 * Новый preview после изменения объекта обязан нести свежий basisVersion и новый operationId; повтор с тем же
 * явным Idempotency-Key — прежнюю операцию; устаревший confirm — 412 + failed без записи в 1С.
 * Всё на подставной 1С (fake-1c: DataVersion растёт на PATCH/Post/Unpost), только локально.
 */

let storeKind: "memory" | "file" = "memory";
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function newStore(now: () => number): OperationStore {
  if (storeKind === "memory") return new MemoryOperationStore({ now });
  const dir = mkdtempSync(join(tmpdir(), "rest-post-stale-"));
  dirs.push(dir);
  const store = new FileOperationStore(dir, { now });
  void store.init().then(() => store.close());
  return store;
}

const SALES = "Document_РеализацияТоваровУслуг";
const DOC = { draft: id(701), posted: id(702) };
const BACKEND = { configured: true, authorized: true };

function sale(ref: string, num: string, posted: boolean) {
  return {
    Ref_Key: ref,
    Number: num,
    Date: `2026-11-${num}T10:00:00`,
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
  store[SALES] = [sale(DOC.draft, "01", false), sale(DOC.posted, "02", true)];
  return store;
}

function setup() {
  const store = makeStore();
  const headerOf = (row: Record<string, unknown>) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]))
      .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
  const f = fake1C({
    store,
    writable: true,
    honorSelect: true,
    entities: {
      [SALES]: {
        properties: [
          ...headerOf(store[SALES]![0]!),
          { name: "Товары", type: `Collection(StandardODATA.${SALES}_Товары_RowType)` },
        ],
      },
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
  return { f, store, operations, ctx, call, tick: (ms: number) => void (now += ms) };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const postedOf = (store: Store, ref: string) => store[SALES]!.find((r) => r.Ref_Key === ref)!.Posted;

describe.each(["memory", "file"] as const)("проведение после правки: хранилище %s", (kind) => {
  beforeEach(() => {
    storeKind = kind;
    vi.useRealTimers();
  });

  it("проведение читает документ до записи, сразу после и в конце — ни разу лишнего", async () => {
    const { f, call } = setup();
    const preview = body(await call("POST", `/v1/documents/sales/${DOC.draft}/actions/post`));
    const get = vi.spyOn(f.conn.client, "getEntity");
    const done = body(await call("POST", `/v1/operations/${preview.operationId}/confirm`));
    expect(done).toMatchObject({ outcome: "applied", posted: true });
    const reads = get.mock.calls.map(([path]) => path).filter((path) => path.startsWith(SALES));
    expect(reads).toHaveLength(3);
    expect(reads.every((path) => !path.includes("$select"))).toBe(true);
  });

  it("предпросмотр подключения «только чтение» не достаётся карточке с правом записи", async () => {
    const { f, store, call } = setup();
    const path = `/v1/documents/sales/${DOC.draft}/actions/post`;
    f.conn.cfg.writable = false;
    const looked = body(await call("POST", path));
    expect(looked).toMatchObject({ status: "preview", writable: false });
    f.conn.cfg.writable = true;
    const card = body(await call("POST", path));
    expect(card).toMatchObject({ status: "preview", writable: true });
    expect(card.operationId).not.toBe(looked.operationId);
    // Повтор того же пишущего запроса по-прежнему отдаёт ту же операцию.
    expect(body(await call("POST", path))).toMatchObject({ operationId: card.operationId, replayed: true });
    expect(body(await call("POST", `/v1/operations/${card.operationId}/confirm`))).toMatchObject({
      posted: true,
    });
    expect(postedOf(store, DOC.draft)).toBe(true);
  });

  it("post после правки — новый preview со свежей basisVersion; старый confirm — 412 без записи", async () => {
    const { f, store, call } = setup();
    const post = (req: Partial<RestRequest> = {}) =>
      call("POST", `/v1/documents/sales/${DOC.draft}/actions/post`, req);

    // 1. Первый шаг: preview проведения (21:53:32 в прод-сценарии).
    const first = await post();
    expect(first.status).toBe(202);
    const p1 = body(first);
    expect(p1).toMatchObject({ status: "preview", kind: "action" });
    expect(p1.basisVersion).toMatch(/^W\//);
    expect(p1.replayed).toBeUndefined();

    // 2. Без изменений — тот же предпросмотр (stateless-dedupe жив).
    const same = body(await post());
    expect(same).toMatchObject({
      operationId: p1.operationId,
      replayed: true,
      basisVersion: p1.basisVersion,
    });

    // 3. Правка документа «через другую карточку»: версия в 1С уходит вперёд.
    const editRes = await call("PATCH", `/v1/documents/sales/${DOC.draft}`, {
      body: { comment: "правка времени" },
    });
    expect(editRes.status).toBe(202);
    const edit = body(editRes);
    expect(body(await call("POST", `/v1/operations/${edit.operationId}/confirm`))).toMatchObject({
      outcome: "applied",
    });
    expect(postedOf(store, DOC.draft)).toBe(false);

    // 4. Новая просьба провести (21:55:45) — НОВЫЙ preview со свежей версией, а не старый operationId.
    const second = await post();
    expect(second.status).toBe(202);
    const p2 = body(second);
    expect(p2.operationId).not.toBe(p1.operationId);
    expect(p2.replayed).toBeUndefined();
    expect(p2.basisVersion).toMatch(/^W\//);
    expect(p2.basisVersion).not.toBe(p1.basisVersion);

    // 5. Старый preview не тронут мутацией: всё ещё preview со старой версией.
    expect(body(await call("GET", `/v1/operations/${p1.operationId}`))).toMatchObject({
      status: "preview",
      basisVersion: p1.basisVersion,
    });

    // 6. Устаревшее согласие отклоняется: 412 version_mismatch + failed, 1С не изменили.
    const stale = await call("POST", `/v1/operations/${p1.operationId}/confirm`);
    expect(stale.status).toBe(412);
    expect(body(stale)).toMatchObject({ code: "version_mismatch" });
    expect(body(await call("GET", `/v1/operations/${p1.operationId}`))).toMatchObject({
      status: "failed",
      problem: { code: "version_mismatch" },
    });
    expect(postedOf(store, DOC.draft)).toBe(false);
    expect(f.actions).toEqual([]);

    // 7. Свежее согласие пишет ровно показанное: документ проведён один раз.
    const done = await call("POST", `/v1/operations/${p2.operationId}/confirm`);
    expect(body(done)).toMatchObject({ outcome: "applied", posted: true });
    expect(postedOf(store, DOC.draft)).toBe(true);
    expect(f.actions).toEqual([`${SALES}/Post`]);
  });

  it("Idempotency-Key: повтор с тем же ключом — та же операция даже после правки объекта", async () => {
    const { call } = setup();
    const key = { headers: { idempotencyKey: "post-dedupe-k1" } };
    const path = `/v1/documents/sales/${DOC.draft}/actions/post`;
    const a = body(await call("POST", path, key));
    expect(a.replayed).toBeUndefined();
    const b = body(await call("POST", path, key));
    expect(b).toMatchObject({ operationId: a.operationId, replayed: true });
    // Правка уводит версию, но явный ключ — настоящая идемпотентность: та же операция, не новая.
    const edit = body(
      await call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "правка" } }),
    );
    await call("POST", `/v1/operations/${edit.operationId}/confirm`);
    const c = body(await call("POST", path, key));
    expect(c).toMatchObject({ operationId: a.operationId, basisVersion: a.basisVersion });
  });

  it("unpost после правки проведённого — новый preview; старый confirm — 412", async () => {
    const { f, store, call } = setup();
    const unpost = () => call("POST", `/v1/documents/sales/${DOC.posted}/actions/unpost`);

    const u1 = body(await unpost());
    expect(u1.basisVersion).toMatch(/^W\//);
    // Правка проведённого — одной операцией repost (unpost → правка → post).
    const edit = body(
      await call("PATCH", `/v1/documents/sales/${DOC.posted}`, {
        query: { postedPolicy: "repost" },
        body: { comment: "правка проведённого" },
      }),
    );
    expect(body(await call("POST", `/v1/operations/${edit.operationId}/confirm`))).toMatchObject({
      outcome: "applied",
      posted: true,
    });

    const u2 = body(await unpost());
    expect(u2.operationId).not.toBe(u1.operationId);
    expect(u2.replayed).toBeUndefined();
    expect(u2.basisVersion).not.toBe(u1.basisVersion);

    const stale = await call("POST", `/v1/operations/${u1.operationId}/confirm`);
    expect(stale.status).toBe(412);
    expect(body(stale)).toMatchObject({ code: "version_mismatch" });

    expect(body(await call("POST", `/v1/operations/${u2.operationId}/confirm`))).toMatchObject({
      outcome: "applied",
      posted: false,
    });
    expect(postedOf(store, DOC.posted)).toBe(false);
    expect(f.actions).toEqual([`${SALES}/Unpost`, `${SALES}/Post`, `${SALES}/Unpost`]);
  });
});
