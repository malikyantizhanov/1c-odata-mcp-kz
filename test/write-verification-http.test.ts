import { expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";

import { baseStore, BUYER, ORG, SERVICE_NAME, fake1C, id } from "./support/fake-1c.js";

const invoice = "Document_СчетНаОплатуПокупателю";
const sourceRef = id(780);
const args = { entitySet: invoice, ref: sourceRef };
function source() {
  const store = baseStore();
  store[invoice] = [
    {
      Ref_Key: sourceRef,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      Number: "00328",
      Posted: false,
      СуммаДокумента: 400,
      Комментарий: "old",
      DataVersion: "AAAAAAAAAAA=",
    },
  ];
  return fake1C({
    store,
    entities: {
      [invoice]: {
        class: "document",
        properties: [
          { name: "СуммаДокумента", type: "Edm.Decimal" },
          { name: "Комментарий", type: "Edm.String" },
        ],
        navigations: [],
      },
    },
  });
}
const update = "write.document.update_document";
it.each(["lost", "late", "normal", "same", "short"])("PATCH Decimal comparison %s", async (mode) => {
  const f = source();
  f.conn.behavior.legacyEditConfirm = false;
  const input = { ...args, fields: { СуммаДокумента: 200 } };
  const pre = await f.call(update, input);
  expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
  const r = vi.mocked(f.conn.client.request);
  const send = r.getMockImplementation()!;
  let sent = false;
  r.mockImplementation(async (...req) => {
    if ((mode === "short" || mode === "late") && sent)
      throw new ODataError({ kind: "timeout", message: "read timed out" });
    const out = await send(...req);
    if (req[1] === "PATCH") {
      sent = true;
      const row = f.store[invoice]![0]!;
      row.СуммаДокумента = mode === "short" ? 250 : mode === "same" ? 200 : "200.00";
      if (mode === "lost" || mode === "late" || mode === "same")
        throw new ODataError({ kind: "timeout", message: "lost" });
      if (mode === "short") return { Ref_Key: sourceRef, DataVersion: row.DataVersion };
      return { ...row };
    }
    return out;
  });
  const result = await f.call(update, {
    ...input,
    confirm: true,
    operationId: pre.structuredContent!.operationId,
  });
  expect(f.patches).toHaveLength(1);
  if (mode === "late") {
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ outcome: "outcome_unknown" });
    sent = false;
    const status = await f.call("write.operation.status", {
      operationId: pre.structuredContent!.operationId,
    });
    expect(status.structuredContent).toMatchObject({ outcome: "applied", reconciled: true });
    expect(f.patches).toHaveLength(1);
  } else if (mode === "short") {
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: "applied",
      incomplete: true,
      comparisonIncomplete: true,
    });
    expect(result.structuredContent?.problem).toContain("Фактические поля не проверены");
    const status = await f.call("write.operation.status", {
      operationId: pre.structuredContent!.operationId,
    });
    expect(status.structuredContent).toMatchObject({ incomplete: true, comparisonIncomplete: true });
  } else expect(result.structuredContent?.outcome, JSON.stringify(result.structuredContent)).toBe("applied");
});

it.each(["short", "unavailable", "full", "lost", "same"])(
  "verified dependent quick invoice contract POST %s",
  async (mode) => {
    const store = baseStore();
    store.Catalog_ДоговорыКонтрагентов = [];
    const db = fake1C({ store, printOnCreate: false });
    const vals = {
      buyer: BUYER,
      date: "2026-10-08",
      lines: [{ name: SERVICE_NAME, quantity: 1, price: 42, kind: "service" }],
    };
    const pre = await db.quick(vals);
    expect(pre.structuredContent?.ready, JSON.stringify(pre.content)).toBe(true);
    const request = vi.mocked(db.conn.client.request);
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (...req) => {
      if (mode === "unavailable" && db.posts.length && (req[1] ?? "GET") === "GET")
        throw new ODataError({ kind: "timeout", message: "verification timed out" });
      const out = await original(...req);
      if (req[1] === "POST" && req[0].startsWith("Catalog_ДоговорыКонтрагентов") && mode !== "same") {
        const saved = store.Catalog_ДоговорыКонтрагентов!.at(-1)!;
        saved.Owner_Key = id(994);
        if (mode === "lost") throw new ODataError({ kind: "timeout", message: "lost" });
        if (mode === "short" || mode === "unavailable") return { Ref_Key: saved.Ref_Key };
        return { ...saved };
      }
      return out;
    });
    const r = await db.quick({ ...vals, confirm: true, operationId: pre.structuredContent!.operationId });
    expect(db.posts[0]?.set).toBe("Catalog_ДоговорыКонтрагентов");
    if (mode === "same") expect(r.structuredContent?.created, JSON.stringify(r.content)).toBe(true);
    else {
      expect(
        db.posts.map((p) => p.set),
        JSON.stringify(r.structuredContent),
      ).toEqual(["Catalog_ДоговорыКонтрагентов"]);
      expect(r.isError).toBe(true);
      if (mode === "unavailable") expect(r.structuredContent).toMatchObject({ unknown: true });
    }
  },
);

it("C replay through SDK, same connection, omitted default database", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createServer } = await import("../src/mcp/server.js");
  const f = source();
  f.conn.behavior.legacyEditConfirm = true;
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1" });
  const server = createServer({
    db: () => f.conn,
    defaultName: "default",
    databases: () => [{ name: "default", isDefault: true }],
  } as never);
  await server.connect(s);
  await client.connect(c);
  try {
    const input = { ...args, fields: { Комментарий: "approved" } };
    const call = (values: Record<string, unknown>) => client.callTool({ name: update, arguments: values });
    const plan = await call({ ...input, database: "default" });
    expect(plan.isError, JSON.stringify(plan.content)).toBeFalsy();
    const first = await call({ ...input, database: "default", confirm: true });
    expect(first.isError, JSON.stringify(first.content)).toBeFalsy();
    const retry = await call({ ...input, confirm: true });
    expect(f.patches, JSON.stringify([first.structuredContent, retry.structuredContent])).toHaveLength(1);
  } finally {
    await client.close();
    await server.close();
  }
});
