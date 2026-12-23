import { afterEach, expect, it, vi } from "vitest";
import { Connection } from "../src/context.js";
import { parseConfig } from "../src/config/env.js";

afterEach(() => vi.unstubAllGlobals());

function client(hedgeMs: string) {
  const cfg = parseConfig({
    ODATA_BASE_URL: "https://example.test/base/odata/standard.odata/",
    ODATA_USERNAME: "u",
    ODATA_PASSWORD: "p",
    READ_ONLY: "false",
    ODATA_RETRIES: "0",
    ODATA_HEDGE_MS: hedgeMs,
  });
  return new Connection({ ...cfg.connections[0]!, writable: true }, cfg.behavior).client;
}

it("чтение после тишины дублируется, запись — никогда", async () => {
  const seen: string[] = [];
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    seen.push(init.method ?? "GET");
    const slow = seen.length === 1 ? 5_000 : 1;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve(new Response('{"value":[]}', { status: 200 })), slow);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  });
  await client("20").getCollection("Catalog_A");
  expect(seen).toEqual(["GET", "GET"]);

  seen.length = 0;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    seen.push(init.method ?? "GET");
    await new Promise((r) => setTimeout(r, 80));
    return new Response("{}", { status: 200 });
  });
  await client("20").request("Document_A", "POST", {});
  expect(seen).toEqual(["POST"]);
});
