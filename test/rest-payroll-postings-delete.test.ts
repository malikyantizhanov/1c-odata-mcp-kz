import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { getResource } from "../src/core/registry/index.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { baseStore, fake1C, id, ORG, type Store } from "./support/fake-1c.js";

/**
 * DELETE /v1/payroll/payroll-postings/{id} — только мягкая пометка DeletionMark
 * непроведённого черновика Document_ОтражениеЗарплатыВРеглУчете (как у прочих
 * расчётных документов: accruals/deductions/social-tax-calculations).
 * Синтетика: подставная 1С, без сети и без клиентских данных.
 */

const POSTINGS = "Document_ОтражениеЗарплатыВРеглУчете";
const DRAFT = id(901);
const POSTED = id(902);
const MARKED = id(903);
const BACKEND = { configured: true, authorized: true };

function posting(ref: string, posted: boolean, deleted: boolean) {
  return {
    Ref_Key: ref,
    Number: "1",
    Date: "2026-11-30T00:00:00",
    Posted: posted,
    DeletionMark: deleted,
    Организация_Key: ORG,
    ПериодРегистрации: "2026-11-01T00:00:00",
    ОтражениеВУчете: [],
  };
}

function makeStore(): Store {
  const store = baseStore();
  store[POSTINGS] = [
    posting(DRAFT, false, false),
    posting(POSTED, true, false),
    posting(MARKED, false, true),
  ];
  return store;
}

function setup(store: Store = makeStore()) {
  const f = fake1C({ store, writable: true, honorSelect: true });
  const operations = new MemoryOperationStore({ now: () => Date.parse("2026-12-16T10:00:00Z") });
  const ctx = (): RestContext => ({ conn: f.conn, channel: "http", confirm: BACKEND, operations });
  const call = (method: string, path: string, req: Partial<RestRequest> = {}): Promise<RestResponse> =>
    dispatch(ctx(), { method, path, ...req });
  const confirm = (opId: string): Promise<RestResponse> => call("POST", `/v1/operations/${opId}/confirm`);
  return { f, store, call, confirm };
}

const row = (store: Store, ref: string) => store[POSTINGS]!.find((r) => r.Ref_Key === ref)!;

describe("DELETE payroll-postings — мягкая пометка непроведённого черновика", () => {
  it("реестр разрешает delete наравне с прочими расчётными документами", () => {
    for (const name of ["accruals", "deductions", "social-tax-calculations", "payroll-postings"])
      expect(getResource(name)!.methods, name).toContain("delete");
  });

  it("непроведённый черновик: предпросмотр не мутирует, confirm ставит DeletionMark, объект остаётся в 1С", async () => {
    const { f, store, call, confirm } = setup();
    const patchesBefore = f.patches.length;
    const del = await call("DELETE", `/v1/payroll/payroll-postings/${DRAFT}`);
    expect(del.status, JSON.stringify(del.body)).toBe(202);
    expect(del.body).toMatchObject({ status: "preview", kind: "delete", resource: "payroll-postings" });
    const preview = del.body as { card: { steps: unknown[] }; operationId: string };
    expect(preview.card.steps).toEqual([expect.objectContaining({ op: "mark-deleted", method: "PATCH" })]);
    // Dry-run: предпросмотр ничего не пишет.
    expect(f.patches).toHaveLength(patchesBefore);
    expect(row(store, DRAFT).DeletionMark).toBe(false);
    const done = await confirm(preview.operationId);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ outcome: "applied", deleted: true, id: DRAFT });
    expect(row(store, DRAFT)).toMatchObject({ DeletionMark: true });
    expect(f.patches.at(-1)).toMatchObject({ ref: DRAFT, body: { DeletionMark: true } });
    // Нет физического удаления: строка на месте.
    expect(store[POSTINGS]!.filter((r) => r.Ref_Key === DRAFT)).toHaveLength(1);
  });

  it("проведённый — 409 без распроведения; уже помеченный — 200 alreadyMarked без записи", async () => {
    const { f, store, call } = setup();
    const denied = await call("DELETE", `/v1/payroll/payroll-postings/${POSTED}`);
    expect(denied.status).toBe(409);
    expect(denied.body).toMatchObject({ code: "document_posted" });
    expect(row(store, POSTED).Posted).toBe(true);
    expect(row(store, POSTED).DeletionMark).toBe(false);
    const patchesBefore = f.patches.length;
    const again = await call("DELETE", `/v1/payroll/payroll-postings/${MARKED}`);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ status: "already_applied", alreadyMarked: true });
    expect(f.patches).toHaveLength(patchesBefore);
  });

  it("неизвестный GUID — 404, чужой If-Match — 412 без мутации", async () => {
    const { f, call } = setup();
    const missing = await call("DELETE", `/v1/payroll/payroll-postings/${id(999)}`);
    expect(missing.status).toBe(404);
    const etag = (await call("GET", `/v1/payroll/payroll-postings/${DRAFT}`)).headers.ETag as string;
    expect(etag).toMatch(/^W\//);
    const patchesBefore = f.patches.length;
    const stale = await call("DELETE", `/v1/payroll/payroll-postings/${DRAFT}`, {
      headers: { ifMatch: 'W/"AAAAAAAAAAk="' },
    });
    expect(stale.status).toBe(412);
    expect(stale.body).toMatchObject({ code: "version_mismatch" });
    expect(f.patches).toHaveLength(patchesBefore);
  });
});
