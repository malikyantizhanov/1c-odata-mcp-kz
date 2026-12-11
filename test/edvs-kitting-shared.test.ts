import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";
import { draftArgs, importBase, receiptArgs } from "./support/snt-import.js";

function success(reply: CallToolResult) {
  expect(reply.isError, JSON.stringify(reply.content)).toBeFalsy();
  return reply.structuredContent as Row;
}

const ordinary = (entitySet: string) => {
  const store = baseStore();
  store[entitySet] = [
    {
      Ref_Key: id(8700),
      Number: "TEST-A",
      Date: "2026-01-01T12:00:00",
      Организация_Key: ORG,
      Posted: false,
      DeletionMark: false,
      Комментарий: "Образец",
    },
  ];
  return {
    f: fake1C({ store }),
    args: {
      entitySet,
      date: "2026-05-01",
      fields: { Комментарий: "Тест" },
    },
  };
};

const generic = "write.document.create_document";
const cases = [
  { name: "счёт на оплату", tool: generic, build: () => ordinary("Document_СчетНаОплатуПокупателю") },
  { name: "реализация", tool: generic, build: () => ordinary("Document_РеализацияТоваровУслуг") },
  {
    name: "платёжное поручение",
    tool: generic,
    build: () => ordinary("Document_ПлатежноеПоручениеИсходящее"),
  },
  {
    name: "поступление",
    tool: "write.purchase.create_import_receipt",
    build: () => ({ f: importBase(), args: receiptArgs }),
  },
  { name: "СНТ", tool: "write.snt.create_import_draft", build: () => ({ f: importBase(), args: draftArgs }) },
];

it.each(cases)("$name preserves preview, confirmed creation, replay and status", async ({ tool, build }) => {
  const { f, args } = build();
  const pre = success(await f.call(tool, args));
  const operationId = String(pre.operationId);
  expect(f.posts).toHaveLength(0);
  expect(success(await f.call("write.operation.status", { operationId })).status).toBe("prepared");
  const confirm = { ...args, operationId, confirm: true };
  const created = success(await f.call(tool, confirm));
  expect(created.ref).toBeTruthy();
  expect(f.posts).toHaveLength(1);
  const repeat = success(await f.call(tool, confirm));
  expect(repeat).toMatchObject({ ref: created.ref, replayed: true });
  const state = success(await f.call("write.operation.status", { operationId }));
  expect(state).toMatchObject({ status: "succeeded", ref: created.ref });
  expect(state).not.toHaveProperty("edvsVerified");
  expect(await f.conn.client.operationEntry(operationId)).not.toHaveProperty("edvs");
  expect(f.posts).toHaveLength(1);
});

it.each(cases)("$name recovers its own reference after a lost creation response", async ({ tool, build }) => {
  const { f, args } = build();
  const pre = success(await f.call(tool, args));
  const operationId = String(pre.operationId);
  const confirm = { ...args, operationId, confirm: true };
  const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
  let interrupted = false;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    const reply = await http(...params);
    if (!interrupted && params[1] === "POST" && params[0].startsWith("Document_")) {
      interrupted = true;
      throw new ODataError({ kind: "timeout", message: "Потерян ответ на запись" });
    }
    return reply;
  });
  await f.call(tool, confirm);
  expect(interrupted).toBe(true);
  expect(f.posts).toHaveLength(1);
  const remote = f.posts[0]!.body.Ref_Key;
  expect(remote).toBeTruthy();
  const readback = success(await f.call("write.operation.status", { operationId }));
  expect(["succeeded", "found_reconciled"]).toContain(readback.status);
  expect(readback.ref).toBe(remote);
  expect(success(await f.call(tool, confirm))).toMatchObject({ ref: remote, replayed: true });
  expect(f.posts).toHaveLength(1);
});
