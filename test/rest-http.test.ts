import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decode } from "@toon-format/toon";
import { Duplex, PassThrough } from "node:stream";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "undici";
import type { Behavior } from "../src/config/env.js";
import { buildHttpServer } from "../src/http.js";
import { ConnectionPool } from "../src/http/pool.js";
import { logger } from "../src/logger.js";
import { MAX_BODY_BYTES, restOptionsFrom, secretEquals } from "../src/rest/http.js";

/**
 * REST /v1 в общем HTTP-режиме: включается ODATA_REST_ENABLED, та же аутентификация (Bearer MCP_HTTP_TOKEN), тот же
 * пул подключений (X-OneC-Connection), ошибки — problem+json, отчёты — через инструменты чтения в памяти процесса,
 * confirm — только токеном бэкенда (X-Confirm-Token), секреты не попадают в лог.
 */

const TOKEN = "t".repeat(32);
const CONFIRM = "c".repeat(40);

const behavior: Behavior = {
  timeoutMs: 5_000,
  retries: 0,
  pageSize: 100,
  maxRows: 1_000,
  analyticsMaxRows: 10_000,
  readOnly: true,
  writeOperationMarker: false,
  writeJournalDir: join(tmpdir(), `1c-rest-journal-${process.pid}`),
  printDir: join(tmpdir(), `1c-rest-print-${process.pid}`),
  metadataCache: undefined,
  safeNetwork: false,
  printToDisk: false,
};

const SALES = "Document_РеализацияТоваровУслуг";
const FILES = "Catalog_РеализацияТоваровУслугПрисоединенныеФайлы";
const FILE_CONTENT = Buffer.from("%PDF-1.4\nСинтетический файл\n");
const ROW = {
  Ref_Key: "00000000-0000-4000-8000-000000000701",
  Number: "00000000002",
  Date: "2026-11-02T10:00:00",
  Posted: true,
  DeletionMark: false,
  СуммаДокумента: 2000,
};
const prop = (name: string, type = "Edm.String") => `<Property Name="${name}" Type="${type}"/>`;
const METADATA = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
<edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
<Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
<EntityType Name="Catalog_Организации"><Key><PropertyRef Name="Ref_Key"/></Key>${prop("Ref_Key", "Edm.Guid")}${prop("Description")}</EntityType>
<EntityType Name="${SALES}"><Key><PropertyRef Name="Ref_Key"/></Key>${prop("Ref_Key", "Edm.Guid")}${prop("Number")}${prop("Date", "Edm.DateTime")}${prop("Posted", "Edm.Boolean")}${prop("DeletionMark", "Edm.Boolean")}${prop("СуммаДокумента", "Edm.Decimal")}</EntityType>
<EntityType Name="${FILES}"><Key><PropertyRef Name="Ref_Key"/></Key>${prop("Ref_Key", "Edm.Guid")}${prop("Description")}</EntityType>
<EntityType Name="ChartOfAccounts_Типовой"><Key><PropertyRef Name="Ref_Key"/></Key>${prop("Ref_Key", "Edm.Guid")}</EntityType>
<EntityContainer Name="EnterpriseV8" m:IsDefaultEntityContainer="true">
<EntitySet Name="Catalog_Организации" EntityType="StandardODATA.Catalog_Организации"/>
<EntitySet Name="${SALES}" EntityType="StandardODATA.${SALES}"/>
<EntitySet Name="${FILES}" EntityType="StandardODATA.${FILES}"/>
<EntitySet Name="ChartOfAccounts_Типовой" EntityType="StandardODATA.ChartOfAccounts_Типовой"/>
</EntityContainer>
</Schema>
</edmx:DataServices>
</edmx:Edmx>`;

const header = (c: Record<string, unknown>) => Buffer.from(JSON.stringify(c)).toString("base64url");
const ALICE = {
  id: "alice-rest",
  baseUrl: "https://a.1cfresh.kz/a/ea/1/odata/standard.odata/",
  username: "Алия",
  password: "пароль-rest-секрет",
  label: "ТОО Альфа",
};

const url = "http://rest.invalid";
const pool = new ConnectionPool(behavior);
const calls: Array<{ url: string; auth: string | null }> = [];

function serverWith(
  rest?: { enabled: boolean; confirmToken?: string; maxUploadBytes?: number },
  mcp?: boolean,
) {
  const server = buildHttpServer({
    token: TOKEN,
    pool,
    ...(rest ? { rest } : {}),
    ...(mcp === undefined ? {} : { mcp }),
  });
  server.keepAliveTimeout = 0;
  return new Agent({
    connect(_options, ready) {
      const request = new PassThrough();
      const response = new PassThrough();
      server.emit("connection", Duplex.from({ readable: request, writable: response }));
      const client = Duplex.from({ readable: response, writable: request });
      queueMicrotask(() => ready(null, client as Socket));
    },
  });
}

const enabled = serverWith({ enabled: true, confirmToken: CONFIRM });
const noConfirm = serverWith({ enabled: true });
const disabled = serverWith();
const smallUpload = serverWith({ enabled: true, confirmToken: CONFIRM, maxUploadBytes: 1_000 });
const restOnly = serverWith({ enabled: true, confirmToken: CONFIRM }, false);
afterAll(() => Promise.all([enabled, noConfirm, disabled, smallUpload, restOnly].map((d) => d.destroy())));
afterEach(() => vi.unstubAllGlobals());

let dispatcher = enabled;
let sale: Record<string, unknown>;
beforeEach(() => {
  dispatcher = enabled;
  sale = ROW;
  calls.length = 0;
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const u = String(input);
    if (u.startsWith(url)) return real(input, { ...init, dispatcher } as RequestInit);
    calls.push({ url: u, auth: new Headers(init?.headers).get("authorization") });
    if (u.endsWith("$metadata")) return new Response(METADATA, { status: 200 });
    const decoded = decodeURIComponent(u);
    if (decoded.includes(FILES))
      return Response.json({
        Description: "Файл.pdf",
        Расширение: "pdf",
        Размер: FILE_CONTENT.length,
        ФайлХранилище_Base64Data: FILE_CONTENT.toString("base64"),
      });
    const value = decoded.includes(SALES) ? [sale] : [];
    return new Response(JSON.stringify({ value }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
});

const AUTH = { Authorization: `Bearer ${TOKEN}` };
const CONN = { ...AUTH, "X-OneC-Connection": header(ALICE) };

describe("REST GET content negotiation", () => {
  const path = `${url}/v1/documents/sales?from=2026-11-01&to=2026-11-30`;
  function stableBody(response: Response, body: Record<string, unknown>) {
    const { asOf, traceId, ...data } = body;
    expect(asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(traceId).toBe(response.headers.get("x-trace-id"));
    return data;
  }

  it("encodes all JSON data exactly, including strings with leading zeros, nested values and Unicode", async () => {
    const mixed = {
      строка: "00042",
      empty: "",
      nullable: null,
      items: [
        null,
        "",
        "000001",
        0,
        false,
        true,
        42.375,
        -10.01,
        1e-100,
        9007199254740991,
        {},
        [],
        "Кириллица\n漢字 💡",
      ],
    };
    sale = { ...ROW, Пример: mixed };
    const json = await fetch(path, { headers: CONN });
    const toon = await fetch(path, { headers: { ...CONN, Accept: "text/toon" } });
    expect(json.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(toon.status).toBe(200);
    expect(toon.headers.get("content-type")).toBe("text/toon; charset=utf-8");
    for (const response of [json, toon]) expect(response.headers.get("vary")).toBe("Accept");
    const expected = await json.json();
    expect(expected.data[0]).toMatchObject({
      number: ROW.Number,
      amount: ROW.СуммаДокумента,
      posted: true,
      attributes: { Пример: mixed },
    });
    const encoded = await toon.text();
    expect(Number(toon.headers.get("content-length"))).toBe(Buffer.byteLength(encoded));
    expect(stableBody(toon, decode(encoded) as Record<string, unknown>)).toStrictEqual(
      stableBody(json, expected),
    );
  });

  it.each([
    ["*/*", "application/json"],
    ["text/*", "application/json"],
    ["text/toon;q=0, text/*;q=1", "application/json"],
    ["text/toon;q=0.4, application/json;q=0.8", "application/json"],
    ["text/toon;q=0.9, application/json;q=0.6", "text/toon"],
    ["text/toon;q=0.9, application/*;q=0.8", "text/toon"],
    ["text/toon;q=0.5, application/json;q=0, */*;q=1", "text/toon"],
    ["text/toon;q=bogus", "application/json"],
  ])("honors Accept: %s", async (accept, type) => {
    const response = await fetch(`${url}/v1`, { headers: { ...AUTH, Accept: accept } });
    expect(response.headers.get("content-type")).toBe(`${type}; charset=utf-8`);
    expect(response.headers.get("vary")).toBe("Accept");
    await response.text();
  });

  it("keeps the complete JSON body when TOON cannot represent a JSON string", async () => {
    sale = { ...ROW, Пример: "\ud800" };
    const json = await fetch(path, { headers: CONN });
    const response = await fetch(path, { headers: { ...CONN, Accept: "text/toon" } });
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("vary")).toBe("Accept");
    expect(stableBody(response, await response.json())).toStrictEqual(stableBody(json, await json.json()));
  });

  it("negotiates preparation and keeps journal GET, the OpenAPI file, HEAD, errors and binary downloads unchanged", async () => {
    const headers = { ...CONN, Accept: "text/toon" };
    const prep = await fetch(`${url}/v1/prepare`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ target: "items", draft: { name: "Стол" } }),
    });
    expect(prep.status).toBe(200);
    expect(prep.headers.get("content-type")).toBe("text/toon; charset=utf-8");
    expect(decode(await prep.text())).toHaveProperty("ready");
    for (const route of ["/v1/operations", "/v1/%6fperations", "/v1/openapi.json"]) {
      const response = await fetch(url + route, { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      await response.json();
    }
    const head = await fetch(path, { method: "HEAD", headers });
    expect(head.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await head.text()).toBe("");
    for (const response of [
      await fetch(path, { headers: { Accept: "text/toon" } }),
      await fetch(`${url}/v1/documents/sales?vatRate=16`, { headers }),
    ]) {
      expect(response.headers.get("content-type")).toBe("application/problem+json; charset=utf-8");
      await response.json();
    }
    const file = await fetch(
      `${url}/v1/documents/sales/${ROW.Ref_Key}/attachments/${ROW.Ref_Key}?filesCatalog=${FILES}`,
      { headers },
    );
    expect(file.status, file.ok ? undefined : await file.clone().text()).toBe(200);
    expect(file.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(FILE_CONTENT);
  });
});

describe("REST /v1 в общем HTTP-режиме", () => {
  it("выключен по умолчанию: /v1 — 404, как любой неизвестный путь", async () => {
    dispatcher = disabled;
    const res = await fetch(`${url}/v1`, { headers: AUTH });
    expect(res.status).toBe(404);
  });

  it("та же аутентификация, что /mcp: без ключа — 401 problem+json", async () => {
    const res = await fetch(`${url}/v1/documents/sales`);
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(await res.json()).toMatchObject({ code: "unauthorized", status: 401 });
    expect((await fetch(`${url}/v1`, { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
  });

  it("POST /v1/prepare работает с заголовком подключения без разрешения на запись", async () => {
    const res = await fetch(url + "/v1/prepare", {
      method: "POST",
      headers: { ...CONN, "Content-Type": "application/json" },
      body: JSON.stringify({ target: "items", draft: { name: "Стол" } }),
    });
    expect(await res.json()).toMatchObject({
      ready: true,
      writeWith: { rest: { method: "POST", path: "/v1/workflows/create-item" } },
    });
    expect(res.status).toBe(200);
  });
  it("индекс без подключения; данные без X-OneC-Connection — 400", async () => {
    const index = await fetch(`${url}/v1`, { headers: AUTH });
    expect(index.status).toBe(200);
    expect(((await index.json()) as { version: string }).version).toBe("v1");
    const noConn = await fetch(`${url}/v1/documents/sales`, { headers: AUTH });
    expect(noConn.status).toBe(400);
    expect(await noConn.json()).toMatchObject({ code: "malformed_request" });
    const badConn = await fetch(`${url}/v1/documents/sales`, {
      headers: { ...AUTH, "X-OneC-Connection": header({ ...ALICE, baseUrl: "http://a.kz/odata/" }) },
    });
    expect(badConn.status).toBe(400);
  });

  it("список документов по учётке из заголовка; секретов нет ни в ответе, ни в логе", async () => {
    const info = vi.spyOn(logger, "info");
    const res = await fetch(`${url}/v1/documents/sales?from=2026-11-01&to=2026-11-30`, {
      headers: { ...CONN, "X-Confirm-Token": CONFIRM },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-trace-id")).toBeTruthy();
    const text = await res.text();
    const body = JSON.parse(text) as { data: Array<{ id: string }>; appliedFilters: Record<string, unknown> };
    expect(body.data.map((d) => d.id)).toEqual([ROW.Ref_Key]);
    expect(body.appliedFilters).toMatchObject({ from: "2026-11-01", to: "2026-11-30" });
    const basic = `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString("base64")}`;
    expect(calls.find((c) => decodeURIComponent(c.url).includes(SALES))?.auth).toBe(basic);
    expect(text).not.toContain(ALICE.password);
    await new Promise((r) => setTimeout(r, 10));
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain("rest request");
    for (const secret of [TOKEN, CONFIRM, ALICE.password, header(ALICE)])
      expect(logged).not.toContain(secret);
    info.mockRestore();
  });

  it("неизвестный фильтр — 422 problem+json; отчёт не-GET — 405 с Allow", async () => {
    const bad = await fetch(`${url}/v1/documents/sales?vatRate=16`, { headers: CONN });
    expect(bad.status).toBe(422);
    expect(bad.headers.get("content-type")).toContain("application/problem+json");
    expect(await bad.json()).toMatchObject({ code: "unknown_filter", field: "vatRate" });
    const post = await fetch(`${url}/v1/reports/debtors`, { method: "POST", headers: CONN, body: "{}" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
  });

  it("системный ресурс — через инструмент чтения того же процесса (in-memory MCP)", async () => {
    const res = await fetch(`${url}/v1/system/databases`, { headers: CONN });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { source: { tool: string }; data: { databases: unknown[] } };
    expect(body.source.tool).toBe("read.system.list_databases");
    expect(body.data.databases).toEqual([{ name: "c_alice-rest", label: "ТОО Альфа", isDefault: true }]);
  });

  it("confirm: только X-Confirm-Token = ODATA_REST_CONFIRM_TOKEN; без токена в окружении — 403 confirm_disabled", async () => {
    const path = `${url}/v1/operations/op-1/confirm`;
    const wrong = await fetch(path, {
      method: "POST",
      headers: { ...AUTH, "X-Confirm-Token": "x".repeat(40) },
    });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toMatchObject({ code: "forbidden_scope" });
    // Верный токен пропускает к операции; такой операции нет — 404 (операции живут в памяти процесса).
    const right = await fetch(path, { method: "POST", headers: { ...CONN, "X-Confirm-Token": CONFIRM } });
    expect(right.status).toBe(404);
    expect(await right.json()).toMatchObject({ code: "operation_not_found" });
    const withBody = await fetch(path, {
      method: "POST",
      headers: { ...CONN, "X-Confirm-Token": CONFIRM, "Content-Type": "application/json" },
      body: JSON.stringify({ comment: "подмена данных" }),
    });
    expect(withBody.status).toBe(400);
    dispatcher = noConfirm;
    const off = await fetch(path, { method: "POST", headers: { ...AUTH, "X-Confirm-Token": CONFIRM } });
    expect(off.status).toBe(403);
    expect(await off.json()).toMatchObject({ code: "confirm_disabled" });
  });
});

describe("REST /v1: тело записи по HTTP", () => {
  it("не JSON — 400, больше 1 МБ — 413, массив вместо объекта — 400; тело и заголовки записи не в логе", async () => {
    const info = vi.spyOn(logger, "info");
    const post = (body: string, extra: Record<string, string> = {}) =>
      fetch(`${url}/v1/documents/sales`, {
        method: "POST",
        headers: { ...CONN, "Content-Type": "application/json", ...extra },
        body,
      });
    const broken = await post("{не json");
    expect(broken.status).toBe(400);
    expect(await broken.json()).toMatchObject({ code: "malformed_request" });
    const big = await post(JSON.stringify({ comment: "x".repeat(MAX_BODY_BYTES) }));
    expect(big.status).toBe(413);
    expect(await big.json()).toMatchObject({ code: "payload_too_large" });
    const array = await post(JSON.stringify([{ comment: "ZZ-TEST" }]), { "Idempotency-Key": "secret-key-1" });
    expect(array.status).toBe(400);
    expect(await array.json()).toMatchObject({ code: "malformed_request" });
    await new Promise((r) => setTimeout(r, 10));
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain("rest request");
    expect(logged).not.toContain("ZZ-TEST");
    expect(logged).not.toContain("secret-key-1");
    info.mockRestore();
  });

  it("вложение (PLAN2 PR 9): у POST …/attachments тело больше 1 МБ принимается, сверх потолка файла — 413", async () => {
    const info = vi.spyOn(logger, "info");
    const pdf = Buffer.concat([Buffer.from("%PDF-1.4\nZZ-TEST-FILE\n"), Buffer.alloc(1_500_000, 0x20)]);
    const attach = (size: number) =>
      fetch(`${url}/v1/documents/sales/${ROW.Ref_Key}/attachments`, {
        method: "POST",
        headers: { ...CONN, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "ZZ-TEST.pdf",
          contentBase64: pdf.subarray(0, size).toString("base64"),
        }),
      });
    const big = await attach(pdf.length);
    // Тело (2 МБ base64) прочитано целиком: дальше — проверки записи (база только для чтения, нет справочника файлов).
    expect(big.status).not.toBe(413);
    expect((await big.json()).code).not.toBe("payload_too_large");
    dispatcher = smallUpload;
    const over = await attach(5_000);
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ code: "payload_too_large" });
    await new Promise((r) => setTimeout(r, 10));
    expect(JSON.stringify(info.mock.calls)).not.toContain(pdf.subarray(0, 300).toString("base64"));
    info.mockRestore();
  });
});

describe("настройки REST", () => {
  it("ODATA_REST_ENABLED и ODATA_REST_CONFIRM_TOKEN: длина и отличие от ключа /mcp", () => {
    expect(restOptionsFrom({}, TOKEN)).toEqual({ enabled: false });
    expect(restOptionsFrom({ ODATA_REST_ENABLED: "true" }, TOKEN)).toEqual({ enabled: true });
    expect(restOptionsFrom({ ODATA_REST_ENABLED: "1", ODATA_REST_CONFIRM_TOKEN: CONFIRM }, TOKEN)).toEqual({
      enabled: true,
      confirmToken: CONFIRM,
    });
    expect(() => restOptionsFrom({ ODATA_REST_CONFIRM_TOKEN: "short" }, TOKEN)).toThrow(/24/);
    expect(() => restOptionsFrom({ ODATA_REST_CONFIRM_TOKEN: TOKEN }, TOKEN)).toThrow(/MCP_HTTP_TOKEN/);
    expect(restOptionsFrom({ ODATA_REST_MAX_UPLOAD_BYTES: "5000000" }, TOKEN)).toEqual({
      enabled: false,
      maxUploadBytes: 5_000_000,
    });
    expect(() => restOptionsFrom({ ODATA_REST_MAX_UPLOAD_BYTES: "10000001" }, TOKEN)).toThrow(
      /ODATA_REST_MAX_UPLOAD_BYTES/,
    );
  });

  it("сравнение токенов — в постоянное время и только полное совпадение", () => {
    expect(secretEquals(CONFIRM, CONFIRM)).toBe(true);
    expect(secretEquals(CONFIRM.slice(1), CONFIRM)).toBe(false);
    expect(secretEquals(undefined, CONFIRM)).toBe(false);
  });
});

describe("ODATA_MCP_ENABLED=false", () => {
  const headers = {
    Authorization: `Bearer ${TOKEN}`,
    "X-OneC-Connection": header(ALICE),
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const list = { method: "POST", headers, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' };

  it("закрывает /mcp и оставляет REST с описаниями инструментов", async () => {
    dispatcher = restOnly;
    const mcp = await fetch(`${url}/mcp`, list);
    expect(mcp.status).toBe(404);
    const tools = await fetch(`${url}/v1/tools`, { headers });
    expect(tools.status).toBe(200);
    const body = (await tools.json()) as { tools: { name: string }[] };
    expect(body.tools.map((t) => t.name)).toContain("onec.request");
    expect((await fetch(`${url}/v1/documents/sales?limit=1`, { headers })).status).toBe(200);
  });

  it("по умолчанию /mcp открыт: выкладка коннектора не ломает прежний backend", async () => {
    expect((await fetch(`${url}/mcp`, list)).status).toBe(200);
  });
});

describe("POST /v1/tools/{имя}", () => {
  const headers = { ...CONN, "Content-Type": "application/json" };
  const tool = (name: string, args: unknown, extra: Record<string, string> = {}) =>
    fetch(`${url}/v1/tools/${name}`, {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify(args),
    });

  it("отвечает тем же, что вызов по MCP, и работает при закрытом /mcp", async () => {
    const args = { entitySet: SALES, ref: ROW.Ref_Key };
    const rpc = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { ...headers, Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read.document.get_document", arguments: args },
      }),
    });
    const expected = ((await rpc.json()) as { result: Record<string, unknown> }).result;
    dispatcher = restOnly;
    const res = await tool("read.document.get_document", args);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-connector-version")).toMatch(/^\d+\.\d+\.\d+/);
    const got = (await res.json()) as Record<string, unknown>;
    expect(got.isError).toBe(expected.isError);
    expect(got.structuredContent).toStrictEqual(expected.structuredContent);
    expect(got.content).toStrictEqual(expected.content);
  });

  it("отказ инструмента — ответ, а не сбой связи; чужой инструмент не вызвать", async () => {
    const bad = await tool("read.document.get_document", { entitySet: "Document_Нет" });
    expect(bad.status).toBe(200);
    expect(((await bad.json()) as { isError?: boolean }).isError).toBe(true);
    const closed = await tool("write.document.post_document", {}, { "X-Confirm-Token": CONFIRM });
    expect(closed.status).toBe(200);
    expect(((await closed.json()) as { isError?: boolean }).isError).toBe(true);
  });

  it("пишущий инструмент — только с токеном подтверждения, без подключения и с чужим телом — отказ", async () => {
    expect((await tool("write.document.post_document", {})).status).toBe(403);
    expect(
      (await tool("write.document.post_document", {}, { "X-Confirm-Token": "x".repeat(40) })).status,
    ).toBe(403);
    expect((await tool("read.document.get_document", [1])).status).toBe(400);
    const res = await fetch(`${url}/v1/tools/read.document.get_document`, { method: "POST", headers: AUTH });
    expect(res.status).toBe(400);
    expect((await fetch(`${url}/v1/tools/read.document.get_document`, { headers })).status).toBe(404);
  });
});
