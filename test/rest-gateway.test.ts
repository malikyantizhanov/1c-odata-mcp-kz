/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp/server.js";
import { KZ_WRITE_TOOLS } from "../src/tools/write-kz.js";
import { sharedToolFilter } from "../src/http.js";
import { baseStore, BUYER, fake1C, id, KZT, ORG } from "./support/fake-1c.js";

/**
 * MCP-шлюз REST (DECISIONS #2): onec.request(method, path, query, body) и onec.schema(path) поверх того же
 * маршрутизатора /v1. Подтвердить запись через шлюз нельзя (DECISIONS #3). Старые инструменты и полный перечень
 * KZ_WRITE_TOOLS не меняются.
 */

const SALES = "Document_РеализацияТоваровУслуг";

async function connect() {
  const store = baseStore();
  store[SALES] = [
    {
      Ref_Key: id(700),
      Number: "1",
      Date: "2026-11-01T10:00:00",
      Posted: true,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      СуммаДокумента: 1000,
      ВалютаДокумента_Key: KZT,
    },
  ];
  const f = fake1C({ store });
  const server = createServer({
    db: () => f.conn,
    defaultName: "default",
    databases: () => [{ name: "default", isDefault: true }],
  } as never);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return { client, f };
}

type Result = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: any };

describe("MCP-шлюз REST /v1", () => {
  it("onec.request GET: тот же конверт, что HTTP; неизвестный фильтр — isError с problem+json", async () => {
    const { client } = await connect();
    const res = (await client.callTool({
      name: "onec.request",
      arguments: { method: "get", path: "/v1/documents/sales", query: { from: "2026-11-01", limit: 10 } },
    })) as Result;
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.status).toBe(200);
    expect(res.structuredContent.body.data.map((d: { id: string }) => d.id)).toEqual([id(700)]);
    expect(res.structuredContent.body.totals).toMatchObject({ count: 1, complete: true });
    expect(res.content[0]!.text).toMatch(/^HTTP 200\n/);
    const bad = (await client.callTool({
      name: "onec.request",
      arguments: { path: "documents/sales", query: { vatRate: "16" } },
    })) as Result;
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({
      status: 422,
      body: { code: "unknown_filter" },
      error: { code: "unknown_filter", status: 422 },
    });
    // Фильтр прямо в пути не теряется молча: он проверяется так же (путь без /v1 тоже принимается).
    const inline = (await client.callTool({
      name: "onec.request",
      arguments: { path: "/documents/sales?vatRate=16" },
    })) as Result;
    expect(inline.structuredContent).toMatchObject({ status: 422, body: { code: "unknown_filter" } });
    const inlineOk = (await client.callTool({
      name: "onec.request",
      arguments: { path: "/v1/documents/sales?from=2026-12-01" },
    })) as Result;
    expect(inlineOk.structuredContent.body).toMatchObject({
      data: [],
      appliedFilters: { from: "2026-12-01" },
    });
    await client.close();
  });

  it("запись через шлюз — только предпросмотр (202); подтвердить её через шлюз нельзя никогда (403)", async () => {
    const { client, f } = await connect();
    const create = (await client.callTool({
      name: "onec.request",
      arguments: {
        method: "POST",
        path: "/v1/documents/sales",
        body: { counterparty: BUYER },
        idempotencyKey: "gw-1",
      },
    })) as Result;
    expect(create.isError, JSON.stringify(create.structuredContent)).toBeFalsy();
    expect(create.structuredContent.status).toBe(202);
    const preview = create.structuredContent.body;
    expect(preview).toMatchObject({ status: "preview", resource: "sales", kind: "create" });
    expect(preview.operationId).toMatch(/^op_/);
    expect(f.posts).toEqual([]);
    // Тот же Idempotency-Key — тот же предпросмотр.
    const again = (await client.callTool({
      name: "onec.request",
      arguments: {
        method: "POST",
        path: "/v1/documents/sales",
        body: { counterparty: BUYER },
        idempotencyKey: "gw-1",
      },
    })) as Result;
    expect(again.structuredContent.body).toMatchObject({ operationId: preview.operationId, replayed: true });
    const confirm = (await client.callTool({
      name: "onec.request",
      arguments: { method: "POST", path: `/v1/operations/${preview.operationId}/confirm` },
    })) as Result;
    expect(confirm.isError).toBe(true);
    expect(confirm.structuredContent.body).toMatchObject({ status: 403, code: "forbidden_scope" });
    const status = (await client.callTool({
      name: "onec.request",
      arguments: { path: `/v1/operations/${preview.operationId}` },
    })) as Result;
    expect(status.structuredContent.body).toMatchObject({ status: "preview" });
    // Проведённый документ — 409 со шагами и альтернативой postedPolicy=repost.
    const posted = (await client.callTool({
      name: "onec.request",
      arguments: { method: "PATCH", path: `/v1/documents/sales/${id(700)}`, body: { comment: "x" } },
    })) as Result;
    expect(posted.structuredContent.body).toMatchObject({ status: 409, code: "document_posted" });
    expect(f.posts).toEqual([]);
    expect(f.patches).toEqual([]);
    await client.close();
  });

  it("отчёт через шлюз вызывает инструмент того же сервера (database прокидывается)", async () => {
    const { client } = await connect();
    const res = (await client.callTool({
      name: "onec.request",
      arguments: { path: "/v1/system/databases" },
    })) as Result;
    expect(res.structuredContent.body).toMatchObject({
      source: { tool: "read.system.list_databases" },
      data: { databases: [{ name: "default", isDefault: true }] },
    });
    await client.close();
  });

  it("onec.schema: индекс, группа, ресурс по русскому имени; неизвестный — 404", async () => {
    const { client } = await connect();
    const index = (await client.callTool({ name: "onec.schema", arguments: {} })) as Result;
    expect(index.structuredContent.body.groups.length).toBeGreaterThan(5);
    const group = (await client.callTool({
      name: "onec.schema",
      arguments: { path: "/v1/documents" },
    })) as Result;
    expect(
      group.structuredContent.body.resources.find((r: { name: string }) => r.name === "sales"),
    ).toMatchObject({
      published: true,
    });
    const res = (await client.callTool({ name: "onec.schema", arguments: { path: "Реализация" } })) as Result;
    expect(res.structuredContent.body).toMatchObject({ name: "sales", entitySet: SALES });
    const none = (await client.callTool({ name: "onec.schema", arguments: { path: "НетТакого" } })) as Result;
    expect(none.isError).toBe(true);
    expect(none.structuredContent.status).toBe(404);
    await client.close();
  });

  it("имена и аннотации: onec.* — только чтение; в общем HTTP-режиме опубликованы; KZ_WRITE_TOOLS прежний", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    const request = tools.find((t) => t.name === "onec.request")!;
    expect(request.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.find((t) => t.name === "onec.schema")).toBeDefined();
    expect(sharedToolFilter("onec.request")).toBe(true);
    expect(KZ_WRITE_TOOLS).toHaveLength(47);
    expect(KZ_WRITE_TOOLS.some((t) => t.startsWith("onec."))).toBe(false);
    await client.close();
  });
});
