/* eslint-disable @typescript-eslint/no-explicit-any -- inspect both REST envelopes and the public MCP preview */
import { describe, it, expect } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { connKeyOf } from "../src/core/operations.js";
import { withPreviewClock } from "../src/odata/write-operation-context.js";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";

const ORDERS = [
  ["bank-receipts", "Document_ПлатежныйОрдерПоступлениеДенежныхСредств"],
  ["bank-payments", "Document_ПлатежныйОрдерСписаниеДенежныхСредств"],
] as const;
const INSTRUCTIONS = [
  ["payment-orders-incoming", "Document_ПлатежноеПоручениеВходящее"],
  ["payment-orders-outgoing", "Document_ПлатежноеПоручениеИсходящее"],
] as const;
const DAY = "2027-03-07";
const MIDNIGHT = DAY + "T00:00:00";
const EXACT = DAY + "T11:22:33";
const NOW = Date.parse("2027-04-29T09:01:48Z");
const MARK = (NOW / 1000).toString(16) + "abcdef8000000000000000000000000";
const WHEN = DAY + "T14:01:48";
const HEADER = [
  { name: "Ref_Key", type: "Edm.Guid" },
  { name: "DataVersion" },
  { name: "Number" },
  { name: "Date", type: "Edm.DateTime" },
  { name: "Posted", type: "Edm.Boolean" },
  { name: "DeletionMark", type: "Edm.Boolean" },
  { name: "Организация_Key", type: "Edm.Guid" },
  { name: "СуммаДокумента", type: "Edm.Double" },
  { name: "Комментарий", type: "Edm.String" },
  { name: "ВидОперации", type: "Edm.String" },
  { name: "Оплачено", type: "Edm.Boolean" },
  { name: "ДатаВыписки", type: "Edm.DateTime" },
  { name: "ДатаВходящегоДокумента", type: "Edm.DateTime" },
];
function fixture(resource: string, set: string, change?: (v: Row) => void) {
  const store = baseStore();
  const rows: Row[] = [];
  store[set] = rows;
  const push = rows.push.bind(rows);
  if (change)
    rows.push = (...xs) =>
      push(
        ...xs.map((v) => {
          const saved = { ...v };
          change(saved);
          return saved;
        }),
      );
  const f = fake1C({
    store,
    writable: true,
    honorSelect: true,
    entities: { [set]: { properties: HEADER, navigations: [] } },
  });
  const operations = new MemoryOperationStore({ now: () => NOW });
  const ctx = {
    conn: f.conn,
    channel: "http" as const,
    confirm: { configured: true, authorized: true },
    operations,
    callWriteTool: toolWriteCaller(f.conn),
  };
  const path = "/v1/documents/" + resource;
  const call = async (method: string, url: string, body?: Row) => {
    const result = await withPreviewClock(MARK, () =>
      dispatch(ctx, { method, path: url, ...(body ? { body } : {}) }),
    );
    return { status: result.status, body: result.body as Record<string, any> };
  };
  const create = async (fields: Row, date: string | undefined = DAY) =>
    call("POST", path, { date, attributes: fields });
  const confirm = (op: string) => call("POST", "/v1/operations/" + op + "/confirm");
  const inspect = (op: string) => call("GET", "/v1/operations/" + op);
  return { f, rows, path, call, create, confirm, inspect, operations };
}

describe.each(ORDERS)("%s statement date is a separate field", (resource, set) => {
  it.each([
    [DAY, MIDNIGHT],
    [MIDNIGHT, MIDNIGHT],
    [EXACT, EXACT],
    ["2027-02-15", "2027-02-15T00:00:00"],
    ["2027-02-21T22:43:20", "2027-02-21T22:43:20"],
    ["", ""],
    [null, null],
    ["0001-01-01T00:00:00", "0001-01-01T00:00:00"],
  ] as const)("preserves %s independently of Date", async (input, output) => {
    const { create, confirm, f } = fixture(resource, set);
    const p = await create({ ДатаВыписки: input, Оплачено: true, ДатаВходящегоДокумента: "2027-02-22" });
    expect(p.status, JSON.stringify(p.body)).toBe(202);
    expect(p.body.payload).toMatchObject({
      Date: WHEN,
      ДатаВыписки: output,
      ДатаВходящегоДокумента: "2027-02-22",
      Оплачено: true,
      Posted: false,
    });
    expect(f.posts).toHaveLength(0);
    const done = await confirm(p.body.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts[0]?.body).toEqual(p.body.payload);
    if (input && !input.startsWith("0001"))
      expect(done.body.data.statementDateCheck).toEqual({
        expected: output,
        actual: output,
        status: "matched",
      });
    else expect(done.body.data).not.toHaveProperty("statementDateCheck");
    expect(f.actions).toHaveLength(0);
  });
  it.each([true, false, undefined])("keeps the requested paid marker %s independent", async (paid) => {
    const { call, path, confirm, f } = fixture(resource, set);
    const p = await call("POST", path, {
      date: EXACT,
      ДатаВыписки: DAY,
      ...(paid === undefined ? {} : { Оплачено: paid }),
    });
    expect(p.body.payload).toMatchObject({ Date: EXACT, ДатаВыписки: MIDNIGHT, Posted: false });
    const done = await confirm(p.body.operationId);
    expect(done.body.data.statementDateCheck.status).toBe("matched");
    if (paid === undefined) {
      expect(f.posts[0]?.body).not.toHaveProperty("Оплачено");
      expect(done.body.data).not.toHaveProperty("paidCheck");
    } else {
      expect(f.posts[0]?.body.Оплачено).toBe(paid);
      expect(done.body.data.paidCheck).toMatchObject({ expected: paid, actual: paid, status: "matched" });
    }
    const missing = await call("POST", path, { date: DAY, Комментарий: "Нет реквизита" });
    expect(missing.body.payload).not.toHaveProperty("ДатаВыписки");
    expect(missing.body.payload).not.toHaveProperty("Оплачено");
  });
  it("does not invent a document date when only the statement date is supplied", async () => {
    const { call, path } = fixture(resource, set);
    const p = await call("POST", path, { attributes: { ДатаВыписки: DAY } });
    expect(p.body.payload).not.toHaveProperty("Date");
    expect(p.body.payload.ДатаВыписки).toBe(MIDNIGHT);
  });
  it("does not silently accept a POST echo when 1C resets the time", async () => {
    const { create, confirm, inspect, f } = fixture(resource, set, (v) => {
      v.ДатаВыписки = MIDNIGHT;
    });
    const p = await create({ ДатаВыписки: EXACT, Оплачено: false });
    const done = await confirm(p.body.operationId);
    expect(done.body).toMatchObject({
      status: "applied_with_conflict",
      outcome: "applied_with_conflict",
      id: p.body.plannedId,
      data: {
        paidCheck: { status: "matched", expected: false, actual: false },
        statementDateCheck: { expected: EXACT, actual: MIDNIGHT, status: "different" },
        differingFields: ["ДатаВыписки"],
        actualValues: { ДатаВыписки: MIDNIGHT },
        attributes: { ДатаВыписки: MIDNIGHT },
      },
    });
    expect(done.body.instruction).toMatch(/дата выписки/i);
    expect((await inspect(p.body.operationId)).body.result.data).toEqual(done.body.data);
    expect((await confirm(p.body.operationId)).body.replayed).toBe(true);
    expect(f.posts).toHaveLength(1);
  });
  it("retains all independently observed mismatches", async () => {
    const { create, confirm, f } = fixture(resource, set, (v) => {
      v.Оплачено = false;
      v.Posted = true;
      v.ДатаВыписки = "0001-01-01T00:00:00";
    });
    const p = await create({ ДатаВыписки: EXACT, Оплачено: true });
    const d = await confirm(p.body.operationId);
    expect(d.body).toMatchObject({
      status: "applied_with_conflict",
      posted: true,
      data: {
        paidCheck: { expected: true, actual: false, status: "different", statementDate: null },
        statementDateCheck: { expected: EXACT, actual: null, status: "different" },
        differingFields: ["Оплачено", "Posted", "ДатаВыписки"],
        actualValues: { Оплачено: false, Posted: true, ДатаВыписки: "0001-01-01T00:00:00" },
      },
    });
    expect(d.body.instruction).toMatch(/Оплачено/);
    expect(d.body.instruction).toMatch(/проведен/i);
    expect(d.body.instruction).toMatch(/дата выписки/i);
    expect(f.posts).toHaveLength(1);
  });
  it.each([DAY, DAY + "T11:22", DAY + "T11:22:33Z", DAY + "T11:22:33.7", "2027-02-31T11:22:33", undefined])(
    "does not prove seconds from %s",
    async (actual) => {
      const { create, confirm } = fixture(resource, set, (v) => {
        if (actual === undefined) delete v.ДатаВыписки;
        else v.ДатаВыписки = actual;
      });
      const p = await create({ ДатаВыписки: EXACT });
      const d = await confirm(p.body.operationId);
      expect(d.body.status).toBe("incomplete");
      expect(d.body.data.statementDateCheck).toEqual({ expected: EXACT, status: "unverified" });
      expect(d.body.data).not.toHaveProperty("paidCheck");
      expect(d.body.data.comparisonIncomplete).toBe(true);
    },
  );
  it("uses the assigned id for recovery and does not repeat a changed write", async () => {
    const { f, create, rows, confirm, operations } = fixture(resource, set);
    const p = await create({ ДатаВыписки: EXACT });
    await operations.update(p.body.operationId, connKeyOf(f.conn), (entry) => {
      entry.status = "outcome_unknown";
    });
    rows.push({ Ref_Key: p.body.plannedId, ДатаВыписки: MIDNIGHT, Posted: false, DeletionMark: false });
    const result = await confirm(p.body.operationId);
    expect(result.body).toMatchObject({
      status: "applied_with_conflict",
      reconciled: true,
      data: { statementDateCheck: { status: "different" } },
    });
    expect(f.posts).toHaveLength(0);
  });
  it("missing GET yields incomplete, no echoed flags and no resubmission", async () => {
    const { f, create, confirm } = fixture(resource, set);
    const p = await create({ ДатаВыписки: DAY, Оплачено: true });
    f.conn.client.readAssigned = async () => {
      throw Error("synthetic");
    };
    const d = await confirm(p.body.operationId);
    expect(d.body).toMatchObject({
      status: "incomplete",
      data: {
        comparisonIncomplete: true,
        paidCheck: { expected: true, status: "unverified" },
        statementDateCheck: { expected: MIDNIGHT, status: "unverified" },
      },
    });
    expect(d.body.data.attributes).not.toHaveProperty("ДатаВыписки");
    expect(d.body.data.attributes).not.toHaveProperty("Оплачено");
    expect(d.body).not.toHaveProperty("posted");
    await confirm(p.body.operationId);
    expect(f.posts).toHaveLength(1);
  });
  it("preserves midnight through the actual prepare → POST contract", async () => {
    const { f, call, confirm } = fixture(resource, set);
    const kind =
      resource === "bank-receipts"
        ? "ПрочееПоступлениеБезналичныхДенежныхСредств"
        : "ПрочееСписаниеБезналичныхДенежныхСредств";
    const a = await call("POST", "/v1/prepare", {
      target: resource,
      date: DAY,
      organization: ORG,
      draft: { ДатаВыписки: DAY, Оплачено: true, СуммаДокумента: 81.21, ВидОперации: kind },
    });
    expect(a.body.ready, JSON.stringify(a.body.questions)).toBe(true);
    const { args, rest } = a.body.writeWith;
    expect(args.fields.ДатаВыписки).toBe(MIDNIGHT);
    expect(rest.body.ДатаВыписки).toBe(MIDNIGHT);
    const p = await call(rest.method, rest.path, rest.body);
    expect(p.body.payload.ДатаВыписки).toBe(MIDNIGHT);
    expect((await confirm(p.body.operationId)).body.data.statementDateCheck.status).toBe("matched");
    expect(f.posts).toHaveLength(1);
  });
  it.each([DAY, EXACT])("preserves date %s via the registered MCP create tool", async (stamp) => {
    const { f } = fixture(resource, set);
    const args = { entitySet: set, date: DAY, fields: { ДатаВыписки: stamp, Оплачено: false } };
    const p = await f.call("write.document.create_document", args);
    const preview = p.structuredContent as Record<string, any>;
    expect(p.isError, JSON.stringify(p.content)).toBeFalsy();
    expect(preview.payload.ДатаВыписки).toBe(stamp === DAY ? MIDNIGHT : stamp);
    const done = await f.call("write.document.create_document", {
      ...args,
      operationId: preview.operationId,
      confirm: true,
    });
    expect(done.isError, JSON.stringify(done.content)).toBeFalsy();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.body.ДатаВыписки).toBe(preview.payload.ДатаВыписки);
    expect(f.posts[0]?.body.Оплачено).toBe(false);
  });
});
describe.each(INSTRUCTIONS)("%s retains the instruction contract", (resource, set) => {
  it.each([DAY, MIDNIGHT, EXACT])("keeps .71 for %s", async (value) => {
    const { create, confirm } = fixture(resource, set);
    const p = await create({ ДатаВыписки: value, Оплачено: true });
    expect(p.body.payload.Date).toBe(WHEN);
    expect(p.body.payload.ДатаВыписки).toBe(value === EXACT ? EXACT : WHEN);
    expect((await confirm(p.body.operationId)).body.data).not.toHaveProperty("statementDateCheck");
  });
});

describe.each(ORDERS)("%s sample and copy boundaries", (resource, set) => {
  function source(f: ReturnType<typeof fixture>) {
    const ref = id(744);
    f.rows.push({
      Ref_Key: ref,
      Date: "2027-02-17T14:41:00",
      Posted: true,
      DeletionMark: false,
      Number: "37",
      Организация_Key: ORG,
      СуммаДокумента: 85,
      Оплачено: true,
      ДатаВыписки: "2027-02-17T00:00:00",
      ВидОперации:
        resource === "bank-receipts"
          ? "ПрочееПоступлениеБезналичныхДенежныхСредств"
          : "ПрочееСписаниеБезналичныхДенежныхСредств",
    });
    return ref;
  }
  it("a normal accounting sample never supplies its previous paid status or statement", async () => {
    const fx = fixture(resource, set);
    const sampleRef = source(fx);
    const p = await fx.f.call("write.document.create_document", {
      entitySet: set,
      sampleRef,
      date: DAY,
      fields: { СуммаДокумента: 85 },
    });
    const preview = p.structuredContent as Record<string, any>;
    expect(p.isError, JSON.stringify(p.content)).toBeFalsy();
    expect(preview.payload).not.toHaveProperty("Оплачено");
    expect(preview.payload).not.toHaveProperty("ДатаВыписки");
  });
  it.each([undefined, false, true])(
    "does not copy stale status across different document days (%s)",
    async (paid) => {
      const fx = fixture(resource, set);
      const sourceRef = source(fx);
      const fields = paid === undefined ? {} : { Оплачено: paid, ...(paid ? { ДатаВыписки: DAY } : {}) };
      const preview = await fx.call("POST", fx.path + "/" + sourceRef + "/actions/copy", {
        date: DAY,
        fields,
      });
      expect(preview.status, JSON.stringify(preview.body)).toBe(202);
      const proposed = preview.body.card.summary.payload;
      if (paid === undefined) expect(proposed).not.toHaveProperty("Оплачено");
      else expect(proposed.Оплачено).toBe(paid);
      if (!paid) expect(proposed).not.toHaveProperty("ДатаВыписки");
      else expect(proposed.ДатаВыписки).toBe(MIDNIGHT);
      const done = await fx.confirm(preview.body.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(fx.f.posts).toHaveLength(1);
      expect(fx.f.posts[0]?.body.ДатаВыписки).toBe(proposed.ДатаВыписки);
      expect(fx.f.posts[0]?.body.Оплачено).toBe(proposed.Оплачено);
    },
  );
  it("preserves the source's statement stamp for a same-day exact copy", async () => {
    const fx = fixture(resource, set);
    const sourceRef = source(fx);
    const p = await fx.call("POST", fx.path + "/" + sourceRef + "/actions/copy", { date: "2027-02-17" });
    expect(p.status, JSON.stringify(p.body)).toBe(202);
    expect(p.body.card.summary.payload).toMatchObject({
      Оплачено: true,
      ДатаВыписки: "2027-02-17T00:00:00",
      Posted: false,
    });
  });
  it("an MCP create with a changed explicit time must return a reconciliation issue", async () => {
    const { f } = fixture(resource, set, (v) => {
      v.ДатаВыписки = MIDNIGHT;
    });
    const args = { entitySet: set, date: DAY, fields: { ДатаВыписки: EXACT, Оплачено: false } };
    const p = await f.call("write.document.create_document", args);
    const op = (p.structuredContent as Record<string, any>).operationId;
    const done = await f.call("write.document.create_document", { ...args, operationId: op, confirm: true });
    expect(done.isError, JSON.stringify(done)).toBe(true);
    expect(JSON.stringify(done)).toContain("ДатаВыписки");
    expect(f.posts).toHaveLength(1);
  });
});

describe.each(ORDERS)("%s independent readback of a changed copy", (resource, set) => {
  it("never hides the reset of an explicitly requested statement time behind a full POST echo", async () => {
    const { f, rows, call, path, confirm } = fixture(resource, set, (row) => {
      if (row.Ref_Key !== id(666)) row.ДатаВыписки = MIDNIGHT;
    });
    rows.push({
      Ref_Key: id(666),
      Date: "2027-02-17T14:41:00",
      Posted: true,
      DeletionMark: false,
      Number: "84",
      Организация_Key: ORG,
      СуммаДокумента: 85,
      Оплачено: false,
      ВидОперации:
        resource === "bank-receipts"
          ? "ПрочееПоступлениеБезналичныхДенежныхСредств"
          : "ПрочееСписаниеБезналичныхДенежныхСредств",
    });
    const p = await call("POST", path + "/" + id(666) + "/actions/copy", {
      date: DAY,
      fields: { ДатаВыписки: EXACT },
    });
    expect(p.status, JSON.stringify(p.body)).toBe(202);
    expect(p.body.card.summary.payload.ДатаВыписки).toBe(EXACT);
    const d = await confirm(p.body.operationId);
    expect(d.body.status, JSON.stringify(d.body)).not.toBe("applied");
    expect(JSON.stringify(d.body)).toMatch(/ДатаВыписки|выписки/);
    await confirm(p.body.operationId);
    expect(f.posts).toHaveLength(1);
  });
});

describe.each(INSTRUCTIONS)("%s original precision", (resource, set) => {
  it.each([
    [EXACT, MIDNIGHT, MIDNIGHT],
    [EXACT, DAY, EXACT],
    [DAY, MIDNIGHT, WHEN],
    [DAY, DAY, WHEN],
    [EXACT, "2027-02-15T00:00:00", "2027-02-15T00:00:00"],
  ] as const)(
    "distinguishes document %s from statement %s in REST and MCP",
    async (date, stamp, expected) => {
      const { f, create } = fixture(resource, set);
      const args = { entitySet: set, date, fields: { ДатаВыписки: stamp, Оплачено: true } };
      const p = await create(args.fields, date);
      expect(p.body.payload.ДатаВыписки).toBe(expected);
      const m = await withPreviewClock(MARK, () => f.call("write.document.create_document", args));
      const raw = m.structuredContent as Record<string, any>;
      expect(m.isError, JSON.stringify(m.content)).toBeFalsy();
      expect(raw.payload.ДатаВыписки).toBe(date === DAY ? raw.payload.Date : expected);
      expect(f.posts).toHaveLength(0);
    },
  );
});
