/* eslint-disable @typescript-eslint/no-explicit-any -- разбор ответов тестового REST-маршрутизатора */
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { describe, it, expect } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch } from "../src/rest/router.js";
import { payrollPostRefusal } from "../src/tools/payroll-sums.js";
import { baseStore, fake1C, id, ORG } from "./support/fake-1c.js";

const period = "2026-07-01T00:00:00";
const date = "2026-07-28T11:31:19";
const cases = [
  ["social-transfers", "Document_СОПеречислениеВФонды", "ПериодРегистрации", "СоциальныеОтчисления", "so"],
  ["pension-transfers", "Document_ОПВПеречислениеВФонды", "ПериодРегистрации", "ПенсионныеВзносы", "opv"],
  ["payout-statements", "Document_ЗарплатаКВыплатеОрганизаций", "ПериодНачисленияЗарплаты", "Зарплата", ""],
] as const;
const confirm = { configured: true, authorized: true };
describe.each(cases)("%s", (resource, set, month, table, fund) => {
  const path = "/v1/payroll/" + resource;
  const setup = (postedType = "Edm.Boolean") => {
    const store = baseStore();
    store[set] = [];
    const register = fund
      ? "AccumulationRegister_" + (fund === "opv" ? "ОПВ" : "СО") + "РасчетыСФондами"
      : "AccumulationRegister_ВзаиморасчетыСРаботникамиОрганизаций";
    store[register] = [];
    store[register + "/Balance"] = [];
    const header = {
      Ref_Key: "Edm.Guid",
      Number: "Edm.String",
      Date: "Edm.DateTime",
      DataVersion: "Edm.Binary",
      Posted: postedType,
      DeletionMark: "Edm.Boolean",
      Организация_Key: "Edm.Guid",
      [month]: "Edm.DateTime",
      СуммаДокумента: "Edm.Decimal",
      Комментарий: "Edm.String",
      ...(fund
        ? {
            Контрагент_Key: "Edm.Guid",
            ВидПлатежа: "Edm.String",
            ВидОперации: "Edm.String",
            СпособРасчетаСуммКПеречислению: "Edm.String",
          }
        : { СпособВыплаты: "Edm.String", СпособРасчетаСуммКВыплате: "Edm.String" }),
      [table]: "Collection(StandardODATA." + set + "_" + table + "_RowType)",
    };
    const entities = {
      [set]: { properties: Object.entries(header).map(([name, type]) => ({ name, type })) },
      [set + "_" + table]: { properties: [{ name: "Сумма", type: "Edm.Decimal" }] },
    };
    const f = fake1C({ store, entities, writable: true, honorSelect: true });
    const operations = new MemoryOperationStore({ now: () => Date.parse("2026-07-28T07:00:00Z") });
    const call = async (method: string, path: string, req = {}) => {
      const r = await dispatch(
        { conn: f.conn, channel: "http", confirm, operations, callWriteTool: toolWriteCaller(f.conn) },
        { method, path, ...req },
      );
      return { status: r.status, body: r.body as Record<string, any> };
    };
    const commit = (op: string) => call("POST", "/v1/operations/" + op + "/confirm");
    return { f, call, commit, store };
  };
  const fields = { Date: date, Организация_Key: ORG, [month]: period };
  it("bare draft → confirm → soft-delete → already marked, no POST action or recipient", async () => {
    const { f, call, commit, store } = setup();
    const create = await call("POST", path, { body: fields });
    expect(create.status, JSON.stringify(create.body)).toBe(202);
    const { operationId, plannedId, payload } = create.body;
    expect(payload).toEqual({ ...fields, Ref_Key: plannedId, Posted: false });
    expect(create.body.card.steps.map((s: any) => s.op)).toEqual(["create"]);
    expect(f.posts).toHaveLength(0);
    const written = await commit(operationId);
    expect(written.status, JSON.stringify(written.body)).toBe(201);
    expect(f.posts).toEqual([{ set, body: payload }]);
    const url = path + "/" + plannedId;
    const read = await call("GET", url);
    expect(read.body.data).toMatchObject({ id: plannedId, posted: false });
    expect(store[set]?.[0]).toMatchObject(payload);
    const stale = await call("DELETE", url, { headers: { ifMatch: 'W/"AAAAAAAAAAk="' } });
    expect(stale.status).toBe(412);
    const deleted = await call("DELETE", url);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(202);
    expect(deleted.body.card.steps.map((s: any) => s.op)).toEqual(["mark-deleted"]);
    expect(f.patches).toHaveLength(0);
    const confirmed = await commit(deleted.body.operationId);
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body).toMatchObject({ outcome: "applied", deleted: true, id: plannedId });
    expect(f.patches).toEqual([{ set, ref: plannedId, body: { DeletionMark: true } }]);
    expect(store[set]).toHaveLength(1);
    expect(store[set]?.[0]).toMatchObject({ ...payload, DeletionMark: true });
    const already = await call("DELETE", url);
    expect(already.body.alreadyMarked).toBe(true);
    expect((await call("POST", url + "/actions/post")).body.code).toBe("deletion_marked");
    expect(f.patches).toHaveLength(1);
    expect(f.actions).toHaveLength(0);
  });
  const draftDoc = (amount = 0) => ({
    ...fields,
    Ref_Key: id(310),
    Number: "17",
    Posted: false,
    DeletionMark: false,
    СуммаДокумента: 0,
    [table]: [{ LineNumber: "1", Сумма: amount }],
  });
  const url = path + "/" + id(310);
  it("preserves the standard workflow and refuses a zero balance without creating a draft", async () => {
    const { f, call } = setup();
    const prep = await call("POST", "/v1/prepare", {
      body: { target: resource, date: date.slice(0, 10), organization: ORG, draft: { period: "2026-07" } },
    });
    expect(prep.status).toBe(200);
    const { rest } = prep.body.writeWith;
    expect(rest.path).toBe("/v1/workflows/" + (fund ? "fund-transfer" : "payroll-statement"));
    const result = await call("POST", rest.path, { body: rest.body });
    expect(result.status, JSON.stringify(result.body)).toBe(422);
    expect(result.body.detail).toMatch(/нет суммы|нет долга|нечего|не найдено|сумма 0/i);
    expect(result.body.operationId).toBeUndefined();
    expect(f.posts).toEqual([]);
  });
  it("refuses after GET on zero rows, header only or entirely empty, like MCP", async () => {
    const { f, call, store } = setup();
    const row = draftDoc();
    store[set]!.push(row);
    for (const amountRows of [row[table], [], undefined]) {
      row[table] = amountRows;
      expect(payrollPostRefusal(set, row)).toBeTruthy();
      const result = await call("POST", url + "/actions/post");
      expect(result.status).toBe(422);
      expect(result.body.code).toBe("payroll_amounts_missing");
      expect(result.body.operationId).toBeUndefined();
    }
    expect(f.actions).toEqual([]);
    expect(f.patches).toEqual([]);
    expect(f.posts).toEqual([]);
  });
  it("on untyped Posted never relies on the database posting default", async () => {
    const { f, call } = setup("Edm.String");
    const r = await call("POST", path, { body: fields });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("unposted_draft_unavailable");
    expect(f.posts).toHaveLength(0);
  });
  it.each(["header", "row"])("accepts an actual amount in the %s, protects posted drafts", async (source) => {
    const { f, call, commit, store } = setup();
    const row = draftDoc(source === "row" ? 321.09 : 0);
    if (source === "header") row.СуммаДокумента = 838.73;
    store[set]!.push(row);
    const preview = await call("POST", url + "/actions/post");
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(f.actions).toHaveLength(0);
    const done = await commit(preview.body.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.posted).toBe(true);
    expect(f.actions).toEqual([set + "/Post"]);
    expect((await call("DELETE", url)).body.code).toBe("document_posted");
    expect(f.patches).toEqual([]);
  });
  it("revalidates current amounts on confirm even if the row no longer has its amount", async () => {
    const { f, call, commit, store } = setup();
    const row = draftDoc(799.44);
    store[set]!.push(row);
    const preview = await call("POST", url + "/actions/post");
    expect(preview.status).toBe(202);
    row[table] = [];
    const result = await commit(preview.body.operationId);
    expect(result.status, JSON.stringify(result.body)).toBe(422);
    expect(result.body.code).toBe("payroll_amounts_missing");
    expect(f.actions).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
  });
  it("repost validates the changed document before unpost", async () => {
    const { f, call, store } = setup();
    store[set]!.push({ ...draftDoc(12.25), Posted: true });
    const query = { postedPolicy: "repost" };
    const changed = await call("PATCH", url, { query, body: { [table]: [] } });
    expect(changed.body.code, JSON.stringify(changed.body)).toBe("payroll_amounts_missing");
    const line = await call("DELETE", url + "/lines/" + table + "/1", { query });
    expect(line.body.code, JSON.stringify(line.body)).toBe("payroll_amounts_missing");
    const nonzero = await call("PATCH", url, { query, body: { Комментарий: "ok" } });
    expect(nonzero.status, JSON.stringify(nonzero.body)).toBe(202);
    expect(f.actions).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
  });
});
