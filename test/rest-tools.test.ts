import { describe, expect, it } from "vitest";
import { sharedToolSchemas } from "../src/rest/tool-caller.js";
import { dispatch, type RestContext } from "../src/rest/router.js";
import { fake1C } from "./support/fake-1c.js";

/** Описания инструментов по REST: без MCP-сессии и без возможности вызвать инструмент. */

function setup() {
  const f = fake1C();
  const tools = sharedToolSchemas(f.conn, new Set(["write.document.post_document"]));
  const call = (path: string, method = "GET", extra: Partial<RestContext> = {}) =>
    dispatch({ conn: f.conn, channel: "http", tools, ...extra }, { method, path });
  return { ...f, call };
}

describe("GET /v1/tools", () => {
  it("отдаёт отфильтрованный реестр: чтения, REST-шлюз и разрешённая запись", async () => {
    const res = await setup().call("/v1/tools");
    const body = res.body as { server: { version: string }; tools: { name: string; inputSchema: object }[] };
    const names = body.tools.map((t) => t.name);
    expect(res.status).toBe(200);
    expect(body.server.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(names).toEqual(
      expect.arrayContaining(["read.document.get_document", "onec.request", "write.document.post_document"]),
    );
    expect(names).not.toContain("write.document.create_document");
    expect(body.tools[0]!.inputSchema).toBeTypeOf("object");
  });

  it("инструмент этим маршрутом не вызвать, модели он закрыт", async () => {
    const s = setup();
    expect((await s.call("/v1/tools", "POST")).status).toBe(405);
    expect((await s.call("/v1/tools/write.document.post_document", "POST")).status).toBe(405);
    expect((await s.call("/v1/tools/read.document.get_document")).status).toBe(404);
    expect((await s.call("/v1/tools", "GET", { channel: "gateway" })).status).toBe(404);
    expect(s.posts).toHaveLength(0);
  });
});
