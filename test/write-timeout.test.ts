import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Behavior, ConnectionConfig } from "../src/config/env.js";
import { ODataClient } from "../src/odata/client.js";

/**
 * Запись не повторяется, поэтому истёкший таймаут даёт «исход неизвестен», хотя холодная 1cfresh часто дописывает
 * документ позже. На тестовой базе акт сверки создался, а 25 с не хватило (11.12.2026). У записи свой, более
 * длинный таймаут; чтение — прежний.
 */
const behavior = (over: Partial<Behavior> = {}): Behavior => ({
  timeoutMs: 60,
  retries: 0,
  pageSize: 100,
  maxRows: 1_000,
  analyticsMaxRows: 1_000,
  readOnly: false,
  writeOperationMarker: false,
  writeJournalDir: mkdtempSync(join(tmpdir(), "1c-write-timeout-")),
  printDir: tmpdir(),
  metadataCache: undefined,
  ...over,
});
const conn: ConnectionConfig = {
  name: "buh",
  baseUrl: "https://1cfresh.kz/a/ea20/1/odata/standard.odata/",
  username: "u",
  password: "p",
  writable: true,
};

/** 1С отвечает через delayMs; отмена запроса (таймаут клиента) обрывает ожидание. */
function slow1C(delayMs: number): void {
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(
        () => resolve(new Response(JSON.stringify({ Ref_Key: "x" }), { status: 200 })),
        delayMs,
      );
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("таймаут записи длиннее таймаута чтения", () => {
  it("запись дожидается медленной 1С, чтение с тем же временем ответа — таймаут", async () => {
    slow1C(150);
    const client = new ODataClient(conn, behavior({ writeTimeoutMs: 1_000 }));
    await expect(
      client.request("Document_АктСверкиВзаиморасчетов", "POST", { Date: "2026-12-11" }),
    ).resolves.toEqual({
      Ref_Key: "x",
    });
    await expect(client.request("Document_АктСверкиВзаиморасчетов", "GET")).rejects.toMatchObject({
      kind: "timeout",
    });
  });

  it("без writeTimeoutMs запись живёт по таймауту чтения; меньше таймаута чтения он не бывает", async () => {
    slow1C(150);
    await expect(new ODataClient(conn, behavior()).request("Document_X", "POST", {})).rejects.toMatchObject({
      kind: "timeout",
    });
    slow1C(150);
    await expect(
      new ODataClient(conn, behavior({ timeoutMs: 1_000, writeTimeoutMs: 10 })).request(
        "Document_X",
        "POST",
        {},
      ),
    ).resolves.toEqual({ Ref_Key: "x" });
  });
});

import { trackWrite } from "../src/odata/write-dispatch.js";
import { fail, guard, ok } from "../src/tools/_shared.js";

describe("граница отправки записи в 1С", () => {
  it("различает параллельные вызовы и учитывает запись даже при потере ответа", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("disconnected");
    });
    const client = new ODataClient(conn, behavior());
    const calls = ["POST", "PATCH", "DELETE", "action", "GET", "none"];
    const results = await Promise.all(
      calls.map((op) =>
        trackWrite(() =>
          guard("write.test", async () => {
            await Promise.resolve();
            if (op === "none") return fail("no input");
            if (op === "action") await client.actionRaw("Document_Test/Post");
            else await client.request("Document_Test", op);
            return ok({});
          }),
        ),
      ),
    );
    expect(results.map((r) => r.structuredContent?.writeAttempted)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
  });
  it("проверка до отправки и ошибка следующего шага дают разные исходы", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    const client = new ODataClient(conn, behavior());
    const rejected = await trackWrite(() =>
      guard("write.test", async () => {
        await new ODataClient(conn, behavior({ readOnly: true })).request("Document_Test", "POST");
        return ok({});
      }),
    );
    expect(rejected.structuredContent?.writeAttempted).toBe(false);
    const partial = await trackWrite(async () => {
      await guard("write.test", async () => ok(await client.request("Document_Test", "PATCH", {})));
      return guard("write.test", async () => fail("next step"));
    });
    expect(partial.structuredContent?.writeAttempted).toBe(true);
    const uncertain = await trackWrite(async () => ({
      ...fail("retry"),
      structuredContent: { unknown: true },
    }));
    expect(uncertain.structuredContent).toEqual({ unknown: true, writeAttempted: false });
  });
});
