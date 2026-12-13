import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import {
  currentCreateGuard,
  fingerprintWriteInput,
  withWriteOperation,
} from "../src/odata/write-operation-context.js";
import { EDVS, ITEMS, KIT, SOURCES, rows, type Plan } from "../src/tools/edvs-plan.js";
import { args, fixture, READ, WRITE } from "./support/edvs.js";
import { fake1C, id, type Row } from "./support/fake-1c.js";

type Fake = ReturnType<typeof fixture>;

function success(result: CallToolResult) {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as Row;
}

async function preview(f: Fake) {
  const { plan } = success(await f.call(READ, args)) as { plan: Plan };
  const { operationId } = success(await f.call(WRITE, { ...args, plan }));
  return { ...args, plan, operationId: String(operationId), confirm: true };
}

const documents = (f: Fake) =>
  f.store[EDVS]!.filter((row) => row.ДокументОснование === args.basisRef && !row.DeletionMark);
const status = async (f: Fake, operationId: string) =>
  success(await f.call("write.operation.status", { operationId }));

function restart(f: Fake) {
  const next = fake1C({ store: f.store, honorSelect: true });
  // New server, client and journal object, with the same remote store and on-disk journal.
  next.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
  return { ...next, kit: f.kit, history: f.history };
}

it("a failed read inside the final create guard sends no POST and the original card can be retried", async () => {
  const f = fixture();
  const req = await preview(f);
  const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
  let failed = false;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    if (!failed && currentCreateGuard() && params[0].startsWith(KIT + "(")) {
      failed = true;
      throw new ODataError({ kind: "timeout", message: "Таймаут чтения комплектации" });
    }
    return http(...params);
  });
  expect((await f.call(WRITE, req)).isError).toBe(true);
  expect(failed).toBe(true);
  expect(f.posts).toHaveLength(0);
  expect(await f.conn.client.operationEntry(req.operationId)).toMatchObject({
    state: "rejected",
    errorKind: "request_not_forwarded",
  });
  expect(await status(f, req.operationId)).toMatchObject({
    status: "rejected",
  });
  const next = restart(f);
  expect(success(await next.call(WRITE, req))).toMatchObject({ posted: false });
  expect(documents(next)).toHaveLength(1);
  expect([...f.actions, ...next.actions]).toEqual([]);
  expect(await status(next, req.operationId)).toMatchObject({ status: "succeeded" });
});

it.each([false, true])("unknown document POST across restart, remote write applied = %s", async (applied) => {
  const f = fixture();
  const req = await preview(f);
  const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    if (params[0].startsWith(EDVS + "?") && params[1] === "POST") {
      if (applied) await http(...params);
      throw new ODataError({ kind: "timeout", message: "Связь прервалась" });
    }
    return http(...params);
  });
  const result = await f.call(WRITE, req);
  if (applied) expect(success(result)).toMatchObject({ posted: false });
  else expect(result.isError).toBe(true);
  expect(await f.conn.client.operationEntry(req.operationId)).toMatchObject({
    state: applied ? "succeeded" : "outcome_unknown",
  });
  const next = restart(f);
  expect(await status(next, req.operationId)).toMatchObject({
    status: applied ? "succeeded" : "not_found",
  });
  for (let i = 0; i < 2; i++) {
    expect(success(await next.call(WRITE, req))).toMatchObject({ posted: false });
  }
  expect([...f.posts, ...next.posts].map((p) => p.set)).toEqual([EDVS, SOURCES]);
  expect(documents(next)).toHaveLength(1);
  expect([...f.actions, ...next.actions]).toEqual([]);
  expect(await status(next, req.operationId)).toMatchObject({
    status: "succeeded",
    ref: documents(next)[0]!.Ref_Key,
  });
});

it.each(["", null])("an explicitly cleared GTIN (%s) stays empty on both tables", async (empty) => {
  const f = fixture();
  const register = "InformationRegister_СведенияОНоменклатуреГСВС";
  const item = f.store[ITEMS]![0]!;
  const old = "0000000000024";
  rows(f.history.Товары)[0]!.GTIN = old;
  item.GTIN = empty;
  const part = f.store[ITEMS]![1]!;
  part.GTIN = old;
  for (const source of f.store[SOURCES]!) source.GTIN = old;
  const meta = await f.conn.getMetadata();
  const properties = ["Period", "Номенклатура_Key", "GTIN"].map((name) => ({
    name,
    type: "Edm.String",
    nullable: true,
  }));
  vi.spyOn(f.conn, "getMetadata").mockResolvedValue({
    ...meta,
    entities: new Map(meta.entities).set(register, {
      ...meta.entities.get(ITEMS)!,
      class: "informationRegister",
      entitySet: register,
      properties,
    }),
  });
  f.store[register] = [
    { Номенклатура_Key: item.Ref_Key, Period: "2026-05-01T00:00:00", GTIN: old },
    { Номенклатура_Key: item.Ref_Key, Period: "2026-06-01T00:00:00", GTIN: empty },
    { Номенклатура_Key: part.Ref_Key, Period: "2026-06-01T00:00:00", GTIN: empty },
  ];
  const result = success(await f.call(READ, args));
  expect(result.status).toBe("ready");
  const doc = (result.plan as Plan).document;
  expect(rows(doc.Товары)[0]!.GTIN).toBe("");
  expect(rows(doc.ИсходныеТовары).map((r) => r.GTIN)).toEqual(["", ""]);
  delete item.GTIN;
  f.store[register] = [];
  const absent = success(await f.call(READ, args));
  expect(rows((absent.plan as Plan).document.Товары)[0]!.GTIN).toBe(old);
});

it("a late original POST and its retry with the same reference leave one EDVS", async () => {
  const f = fixture();
  const req = await preview(f);
  const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
  let late: (() => Promise<unknown>) | undefined;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    if (params[0].startsWith(EDVS + "?") && params[1] === "POST") {
      late = () => http(...params);
      throw new ODataError({ kind: "timeout", message: "Ответ не получен" });
    }
    return http(...params);
  });
  expect((await f.call(WRITE, req)).isError).toBe(true);
  expect(documents(f)).toHaveLength(0);
  const next = restart(f);
  const retried = vi.mocked(next.conn.client.request).getMockImplementation()!;
  vi.mocked(next.conn.client.request).mockImplementation(async (...params) => {
    if (late && params[0].startsWith(EDVS + "?") && params[1] === "POST") {
      await late();
      late = undefined;
    }
    return retried(...params);
  });
  const firstAnswer = await next.call(WRITE, req);
  expect(documents(next)).toHaveLength(1);
  expect([...f.actions, ...next.actions]).toEqual([]);
  expect(success(firstAnswer)).toMatchObject({ posted: false, ref: documents(f)[0]!.Ref_Key });
  expect(success(await next.call(WRITE, req))).toMatchObject({ posted: false });
  expect([...f.posts, ...next.posts].map((p) => p.set)).toEqual([EDVS, SOURCES]);
});

it("two independent confirmations create exactly one draft and one linked product source", async () => {
  const f = fixture();
  const other = fake1C({ store: f.store, honorSelect: true });
  const second = { ...other, kit: f.kit, history: f.history };
  const [a, b] = await Promise.all([preview(f), preview(second)]);
  const both = await Promise.all([f.call(WRITE, a), second.call(WRITE, b)]);
  expect(both.some((result) => !result.isError)).toBe(true);
  const [doc] = documents(f);
  expect(documents(f)).toHaveLength(1);
  expect(doc!.Posted).toBe(false);
  const source = rows(doc!.Товары)[0]!.ИсточникПроисхождения_Key;
  expect(f.store[SOURCES]!.filter((s) => s.ДокументПартии === doc!.Ref_Key).map((s) => s.Ref_Key)).toEqual([
    source,
  ]);
  for (const result of [await f.call(WRITE, a), await second.call(WRITE, b)]) {
    expect(success(result)).toMatchObject({ existing: true, ref: doc!.Ref_Key, posted: false });
  }
  expect([...f.posts, ...second.posts].map((p) => p.set).sort()).toEqual([EDVS, SOURCES].sort());
  expect([...f.actions, ...second.actions]).toEqual([]);
});

it.each(["async reject", "synchronous throw"])("create guard fails before transport: %s", async (mode) => {
  const f = fixture();
  const operationId = randomUUID();
  const hash = fingerprintWriteInput(WRITE, args);
  const key = id(8613);
  const body = { Ref_Key: key };
  const error = new Error("Не удалось проверить остаток");
  const guard = () => {
    if (mode === "synchronous throw") throw error;
    return Promise.reject(error);
  };
  await withWriteOperation(operationId, hash, () =>
    f.conn.client.prepareCreate(EDVS, body, {
      refKey: key,
    }),
  );
  await expect(
    withWriteOperation(operationId, hash, () => f.conn.client.create(EDVS, body), guard),
  ).rejects.toThrow();
  expect(f.posts).toHaveLength(0);
  expect(await f.conn.client.operationEntry(operationId)).toMatchObject({
    state: "rejected",
    errorKind: "request_not_forwarded",
  });
});
