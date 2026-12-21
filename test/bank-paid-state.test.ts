import { describe, expect, it } from "vitest";
import { connKeyOf } from "../src/core/operations.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext, type RestRequest } from "../src/rest/router.js";
import { baseStore, fake1C } from "./support/fake-1c.js";

const SET = "Document_ПлатежныйОрдерПоступлениеДенежныхСредств";
type RecordRow = Record<string, unknown>;
const KINDS = [
  ["bank-receipts", SET],
  ["bank-payments", "Document_ПлатежныйОрдерСписаниеДенежныхСредств"],
  ["payment-orders-incoming", "Document_ПлатежноеПоручениеВходящее"],
  ["payment-orders-outgoing", "Document_ПлатежноеПоручениеИсходящее"],
];

function harness(
  set: string,
  policy: "asSent" | "invert" | "missing" | "echo" | "empty" | "foreign" | "posted" = "asSent",
) {
  const store = baseStore();
  const rows: RecordRow[] = [];
  store[set] = rows;
  const write = rows.push.bind(rows);
  rows.push = (...created) =>
    write(
      ...created.map((input) => {
        // A synthetic 1C registration handler may revise the boolean. The POST response can echo the command.
        const stored = policy === "echo" ? { ...input } : input;
        if (policy === "invert" || policy === "echo") {
          stored.Оплачено = !stored.Оплачено;
          stored.ДатаВыписки ??= "0001-01-01T00:00:00";
        }
        if (policy === "missing") delete stored.Оплачено;
        if (policy === "empty") stored.Оплачено = null;
        if (policy === "posted") stored.Posted = true;
        if (policy === "foreign") stored.DeletionMark = true;
        return stored;
      }),
    );
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [set]: {
        properties: [
          { name: "Ref_Key", type: "Edm.Guid" },
          { name: "DataVersion" },
          { name: "Number" },
          { name: "Date", type: "Edm.DateTime" },
          { name: "DeletionMark", type: "Edm.Boolean" },
          { name: "Posted", type: "Edm.Boolean" },
          { name: "ВидОперации" },
          { name: "СуммаДокумента", type: "Edm.Double" },
          { name: "Комментарий" },
          { name: "Оплачено", type: "Edm.Boolean" },
          { name: "ДатаВыписки", type: "Edm.DateTime" },
        ],
      },
    },
  });
  const operations = new MemoryOperationStore();
  const ctx: RestContext = {
    conn: f.conn,
    channel: "http",
    confirm: { configured: true, authorized: true },
    operations,
  };
  const call = async (method: string, path: string, req: Partial<RestRequest> = {}) => {
    const r = await dispatch(ctx, { method, path, ...req });
    return { ...r, body: r.body as RecordRow };
  };
  return { f, rows, call, operations };
}
const attributes = (paid?: boolean) => ({
  ВидОперации: "ОплатаПокупателя",
  СуммаДокумента: 72.55,
  ...(paid === undefined ? {} : { Оплачено: paid }),
});

describe("REST bank receipt flags", () => {
  it.each(KINDS)("preserves explicit false for %s", async (resource, set) => {
    const { f, call } = harness(set!);
    const p = await call("POST", "/v1/documents/" + resource, {
      body: { date: "2026-12-20", attributes: attributes(false) },
    });
    expect(p.status, JSON.stringify(p.body)).toBe(202);
    expect(p.body.payload).toMatchObject({ Оплачено: false, Posted: false });
    const done = await call("POST", "/v1/operations/" + p.body.operationId + "/confirm");
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.body).toMatchObject({ Оплачено: false, Posted: false });
    expect(f.actions).toEqual([]);
  });

  it.each(["invert", "echo", "missing", "empty", "foreign", "posted"] as const)(
    "stops and preserves proof for %s",
    async (policy) => {
      const { f, rows, call } = harness(SET, policy);
      const p = await call("POST", "/v1/documents/bank-receipts", {
        body: { date: "2026-12-20", attributes: attributes(false) },
      });
      expect(p.status).toBe(202);
      const statusPath = "/v1/operations/" + p.body.operationId;
      const done = await call("POST", statusPath + "/confirm");
      const changed = policy === "invert" || policy === "echo";
      const different = changed || policy === "posted";
      const state = different ? "applied_with_conflict" : "incomplete";
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({
        status: state,
        outcome: state,
        id: p.body.plannedId,
        data: { paidCheck: { expected: false, status: different ? "different" : "unverified" } },
      });
      if (changed)
        expect(done.body).toMatchObject({
          posted: false,
          data: {
            paidCheck: { actual: true, statementDate: null },
            actualValues: { Оплачено: true },
            differingFields: ["Оплачено"],
          },
        });
      if (policy === "posted")
        expect(done.body).toMatchObject({ posted: true, data: { differingFields: ["Posted"] } });
      if (!different) expect(done.body).toMatchObject({ data: { comparisonIncomplete: true } });
      expect(done.body.instruction).toMatch(/повторно/);
      expect(f.posts[0]!.body.Оплачено).toBe(false);
      expect(f.gets.some((p) => p.includes(SET))).toBe(true);
      expect(rows).toHaveLength(1);
      const status = await call("GET", statusPath);
      expect(status.body).toMatchObject({
        status: state,
        resource: "bank-receipts",
        result: {
          id: p.body.plannedId,
          outcome: state,
          data: { paidCheck: { expected: false } },
        },
      });
      const repeat = await call("POST", statusPath + "/confirm");
      expect(repeat.body).toMatchObject({ replayed: true, status: state, id: p.body.plannedId });
      expect(f.posts).toHaveLength(1);
      expect(f.patches).toEqual([]);
      expect(f.actions).toEqual([]);
    },
  );
  it("preserves a true request and does not invent a statement date", async () => {
    const { f, call } = harness(SET);
    const p = await call("POST", "/v1/documents/bank-receipts", { body: { attributes: attributes(true) } });
    const done = await call("POST", "/v1/operations/" + p.body.operationId + "/confirm");
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({
      posted: false,
      data: { paidCheck: { status: "matched", expected: true, actual: true } },
    });
    expect(f.posts[0]!.body).toHaveProperty("Оплачено", true);
    expect(f.posts[0]!.body).not.toHaveProperty("ДатаВыписки");
  });
  it("keeps omitted separate from false and does not expand the writes", async () => {
    const { f, call } = harness(SET);
    const p = await call("POST", "/v1/documents/bank-receipts", { body: { attributes: attributes() } });
    const done = await call("POST", "/v1/operations/" + p.body.operationId + "/confirm");
    expect(done.status).toBe(201);
    expect(done.body.data).not.toHaveProperty("paidCheck");
    expect(f.posts[0]!.body).not.toHaveProperty("Оплачено");
  });
  it("treats a failed GET as incomplete, without resubmitting", async () => {
    const { call, f } = harness(SET);
    const p = await call("POST", "/v1/documents/bank-receipts", { body: { attributes: attributes(false) } });
    const path = "/v1/operations/" + p.body.operationId + "/confirm";
    f.conn.client.readAssigned = async () => {
      throw Error("read failed");
    };
    expect((await call("POST", path)).body).toMatchObject({
      status: "incomplete",
      data: { comparisonIncomplete: true },
    });
    expect((await call("POST", path)).body).toMatchObject({ status: "incomplete", replayed: true });
    expect(f.posts).toHaveLength(1);
  });
  it("reconciles the assigned document after interruption without a second POST", async () => {
    const { f, rows, call, operations } = harness(SET);
    const p = await call("POST", "/v1/documents/bank-receipts", { body: { attributes: attributes(false) } });
    const op = String(p.body.operationId);
    await operations.update(op, connKeyOf(f.conn), (entry) => {
      entry.status = "outcome_unknown";
    });
    rows.push({
      Ref_Key: p.body.plannedId,
      Posted: false,
      DeletionMark: false,
      Оплачено: true,
      ДатаВыписки: "2026-12-16T11:58:02",
    });
    expect((await call("POST", "/v1/operations/" + op + "/confirm")).body).toMatchObject({
      status: "applied_with_conflict",
      reconciled: true,
      data: { paidCheck: { actual: true, expected: false, statementDate: "2026-12-16T11:58:02" } },
    });
    expect(f.posts).toHaveLength(0);
  });
});
