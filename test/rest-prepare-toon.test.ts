import { createHash } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decode } from "@toon-format/toon";
import { Duplex, PassThrough } from "node:stream";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "undici";
import type { Behavior } from "../src/config/env.js";
import { buildHttpServer } from "../src/http.js";
import { ConnectionPool } from "../src/http/pool.js";
import {
  BIN,
  BUYER,
  CONTRACT,
  ORG,
  SERVICE_NAME,
  baseStore,
  id,
  matches,
  type Store,
} from "./support/fake-1c.js";

/**
 * POST /v1/prepare с Accept: text/toon — опциональный TOON-ответ, как у GET (только подготовка, метод чтения).
 * Реальный HTTP-сервер + локальная имитация 1С без внешней сети: fetch подменён — $metadata и выборки отдаёт
 * синтетический store (фильтры $filter считает matches() из test/support/fake-1c), записи в 1С быть не должно.
 * Все данные синтетические: выдуманные номера, комментарии и GUID вида id(n).
 */

const TOKEN = "t".repeat(32);
const CONFIRM = "c".repeat(40);

const behavior: Behavior = {
  timeoutMs: 5_000,
  retries: 0,
  pageSize: 100,
  maxRows: 1_000,
  analyticsMaxRows: 10_000,
  readOnly: false,
  writeOperationMarker: false,
  writeJournalDir: join(tmpdir(), `1c-prepare-toon-journal-${process.pid}`),
  printDir: join(tmpdir(), `1c-prepare-toon-print-${process.pid}`),
  metadataCache: undefined,
  safeNetwork: false,
  printToDisk: false,
};

const INVOICES = "Document_СчетНаОплатуПокупателю";

function makeStore(): Store {
  const store = baseStore();
  store[INVOICES] = [
    {
      Ref_Key: id(901),
      Number: "00000000125",
      Date: "2026-10-10T00:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      СуммаДокумента: 140,
      Комментарий: "Заявка № 39, срочно",
      Услуги: [
        { LineNumber: 1, Содержание: "Аренда, офис", Количество: 1, Цена: 70, Сумма: 70 },
        { LineNumber: 2, Содержание: "Аренда, склад", Количество: 1, Цена: 70, Сумма: 70 },
      ],
    },
  ];
  return store;
}

const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function edmType(set: string, name: string, sample: unknown): string {
  if (Array.isArray(sample)) return `Collection(StandardODATA.${set}_${name}_RowType)`;
  if (typeof sample === "boolean") return "Edm.Boolean";
  if (typeof sample === "number") return "Edm.Decimal";
  if (name === "Date" || name.startsWith("Дата")) return "Edm.DateTime";
  if (typeof sample === "string" && GUID_RE.test(sample)) return "Edm.Guid";
  return "Edm.String";
}

function metadataXml(store: Store): string {
  const sets = [...Object.keys(store), "ChartOfAccounts_Типовой"];
  const types = sets
    .map((set) => {
      const rows = store[set] ?? [];
      const names = [...new Set([...rows.flatMap((r) => Object.keys(r)), "Ref_Key"])];
      const sampleOf = (name: string) => rows.map((r) => r[name]).find((v) => v !== undefined && v !== null);
      const props = names
        .map((name) => `<Property Name="${name}" Type="${edmType(set, name, sampleOf(name))}"/>`)
        .join("");
      return `<EntityType Name="${set}"><Key><PropertyRef Name="Ref_Key"/></Key>${props}</EntityType>`;
    })
    .join("");
  const containers = sets
    .map((set) => `<EntitySet Name="${set}" EntityType="StandardODATA.${set}"/>`)
    .join("");
  return `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
<edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
<Schema Namespace="StandardODATA" xmlns="http://schemas.microsoft.com/ado/2009/11/edm">
${types}
<EntityContainer Name="EnterpriseV8" m:IsDefaultEntityContainer="true">
${containers}
</EntityContainer>
</Schema>
</edmx:DataServices>
</edmx:Edmx>`;
}

const header = (c: Record<string, unknown>) => Buffer.from(JSON.stringify(c)).toString("base64url");
const ALICE = {
  id: "alice-rest",
  baseUrl: "https://1c.test/odata/base-1/",
  username: "Алия",
  password: "пароль-rest-секрет",
  label: "ТОО Альфа",
};

const url = "http://rest.invalid";
const pool = new ConnectionPool(behavior);
const calls1C: Array<{ method: string; url: string }> = [];
let writes1C = 0;
let METADATA = "";

function serverWith() {
  const server = buildHttpServer({ token: TOKEN, pool, rest: { enabled: true, confirmToken: CONFIRM } });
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

const dispatcher = serverWith();
afterAll(() => dispatcher.destroy());

const store = makeStore();

beforeEach(() => {
  calls1C.length = 0;
  writes1C = 0;
  METADATA = metadataXml(store);
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const u = String(input);
    if (u.startsWith(url)) return real(input, { ...init, dispatcher } as RequestInit);
    const method = (init?.method ?? "GET").toUpperCase();
    calls1C.push({ method, url: u });
    if (method !== "GET") {
      writes1C += 1;
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const decoded = decodeURIComponent(u);
    if (decoded.replace(/\?.*$/, "").endsWith("$metadata")) return new Response(METADATA, { status: 200 });
    const path = decoded.split("?")[0]!;
    const query = decoded.includes("?") ? decoded.slice(decoded.indexOf("?") + 1) : "";
    const params = new URLSearchParams(query.replace(/\+/g, "%2B"));
    const set = /\/([^/(?]+?)(?:\(guid'[^']+'\))?$/.exec(path)?.[1] ?? "";
    if (set.endsWith("/SliceLast")) return Response.json({ value: [] });
    const rows = store[set];
    if (!rows)
      return new Response(JSON.stringify({ error: { code: "", message: `Набор ${set} не найден` } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    const key = /\(guid'([^']+)'\)/.exec(path)?.[1];
    if (key) {
      const row = rows.find((r) => r["Ref_Key"] === key);
      if (!row)
        return new Response(JSON.stringify({ error: { code: "", message: `${set}(${key}) не найден` } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      return Response.json({
        ...(set.startsWith("Document_") || set.startsWith("Catalog_")
          ? { DataVersion: Buffer.alloc(8).toString("base64") }
          : {}),
        ...row,
      });
    }
    const all = rows.filter((r) => matches(r, params.get("$filter") ?? undefined));
    const skip = Number(params.get("$skip") ?? 0);
    const top = Number(params.get("$top") ?? all.length);
    return Response.json({ value: all.slice(skip, skip + top) });
  });
});

const AUTH = { Authorization: `Bearer ${TOKEN}` };
const CONN = { ...AUTH, "X-OneC-Connection": header(ALICE) };
const WCONN = { ...AUTH, "X-OneC-Connection": header({ ...ALICE, writable: true }) };

/** Богатый синтетический черновик: дубликат счёта с суммой, кириллицей, запятой и нулями в номере. */
const RICH_DRAFT = {
  target: "quick-invoice",
  date: "2026-10-10",
  draft: { buyer: BIN, lines: [{ name: SERVICE_NAME, quantity: 2, price: 70 }] },
};

const postPrepare = (body: unknown, accept?: string, path = "/v1/prepare") =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      ...CONN,
      "Content-Type": "application/json",
      ...(accept ? { Accept: accept } : {}),
    },
    body: JSON.stringify(body),
  });

/** Сравнение JSON- и TOON-ответов: всё совпадает, кроме переменных метрик (elapsedMs). */
function expectSameExceptMetrics(jsonBody: Record<string, unknown>, toonBody: unknown) {
  const { elapsedMs: _j, ...jsonRest } = jsonBody;
  expect(typeof jsonBody.elapsedMs).toBe("number");
  const toonRecord = toonBody as Record<string, unknown>;
  const { elapsedMs: _t, ...toonRest } = toonRecord;
  expect(typeof toonRecord.elapsedMs).toBe("number");
  expect(toonRest).toStrictEqual(jsonRest);
}

describe("POST /v1/prepare: опциональный text/toon", () => {
  it("по умолчанию отвечает JSON", async () => {
    const res = await postPrepare(RICH_DRAFT);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ready: expect.any(Boolean) });
  });

  it("Accept: text/toon — полный ответ штатным декодером, совпадает с JSON кроме метрик", async () => {
    const json = await postPrepare(RICH_DRAFT);
    const toon = await postPrepare(RICH_DRAFT, "text/toon");
    expect(toon.status).toBe(200);
    expect(toon.headers.get("content-type")).toBe("text/toon; charset=utf-8");
    for (const response of [json, toon]) expect(response.headers.get("vary")).toBe("Accept");
    const jsonBody = (await json.json()) as Record<string, unknown>;
    const encoded = await toon.text();
    expect(Number(toon.headers.get("content-length"))).toBe(Buffer.byteLength(encoded));
    // Штатный декодер разбирает ответ целиком — без потерь, включая кириллицу, суммы, нули в кодах,
    // ссылки-GUID, null, запятые и табличные части.
    const decoded = decode(encoded) as Record<string, unknown>;
    expectSameExceptMetrics(jsonBody, decoded);
    // Точечно: дубликат счёта — номер с нулями, сумма, комментарий с запятой; строки — количества и суммы.
    const duplicates = jsonBody["possibleDuplicates"] as Array<Record<string, unknown>>;
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toMatchObject({ number: "00000000125", amount: 140, posted: false });
    expect(duplicates[0]?.["comment"]).toBe("Заявка № 39, срочно");
    expect((decoded["possibleDuplicates"] as Array<Record<string, unknown>>)[0]).toStrictEqual(duplicates[0]);
    const lines = jsonBody["lines"] as Array<Record<string, unknown>>;
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0]).toMatchObject({ quantity: 2, price: 70 });
    // Ссылки-GUID, запятые и кириллица переживают TOON без потерь.
    const flat = JSON.stringify(jsonBody);
    expect(flat).toContain("00000000-0000-4000-8000-");
    expect(flat).toContain(",");
    expect(flat).toContain("срочно");
    expect(JSON.stringify(decoded)).toContain("00000000-0000-4000-8000-");
    // null тоже без потерь: у items без организации поле organization — null в обоих форматах.
    const itemsBody = { target: "items", draft: { name: "Стол" } };
    const itemsJson = (await (await postPrepare(itemsBody)).json()) as Record<string, unknown>;
    expect(itemsJson["organization"]).toBeNull();
    const itemsToon = decode(await (await postPrepare(itemsBody, "text/toon")).text()) as Record<
      string,
      unknown
    >;
    expect(itemsToon["organization"]).toBeNull();
    expectSameExceptMetrics(itemsJson, itemsToon);
  });

  it("trailing slash /v1/prepare/ тоже negotiates TOON", async () => {
    const toon = await postPrepare(RICH_DRAFT, "text/toon", "/v1/prepare/");
    expect(toon.status).toBe(200);
    expect(toon.headers.get("content-type")).toBe("text/toon; charset=utf-8");
    expect(toon.headers.get("vary")).toBe("Accept");
    const decoded = decode(await toon.text()) as Record<string, unknown>;
    expect(toon.headers.get("X-OneC-Json-Sha256")).toBe(
      createHash("sha256").update(JSON.stringify(decoded)).digest("hex"),
    );
    const jsonBody = (await (await postPrepare(RICH_DRAFT)).json()) as Record<string, unknown>;
    expectSameExceptMetrics(jsonBody, decoded);
  });

  it("q=0 и мусорный q — JSON, но с Vary: Accept", async () => {
    for (const accept of ["text/toon;q=0", "text/toon;q=0.4, application/json;q=0.8", "text/toon;q=bogus"]) {
      const res = await postPrepare(RICH_DRAFT, accept);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("vary")).toBe("Accept");
      await res.json();
    }
    const preferred = await postPrepare(RICH_DRAFT, "text/toon;q=0.9, application/json;q=0.6");
    expect(preferred.headers.get("content-type")).toBe("text/toon; charset=utf-8");
    await preferred.text();
  });

  it("без гарантии обратимости отдаётся JSON", async () => {
    // Одиночный суррогат TOON представить не может — ответ остаётся полным JSON.
    const body = { target: "items", draft: { name: "Стол \ud800" } };
    const json = await postPrepare(body);
    expect(json.status).toBe(200);
    const toon = await postPrepare(body, "text/toon");
    expect(toon.status).toBe(200);
    expect(toon.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(toon.headers.get("vary")).toBe("Accept");
    expectSameExceptMetrics(
      (await json.json()) as Record<string, unknown>,
      (await toon.json()) as Record<string, unknown>,
    );
  });

  it("query у prepare запрещён роутером — 422 problem+json даже с Accept: text/toon", async () => {
    const res = await postPrepare(RICH_DRAFT, "text/toon", "/v1/prepare?limit=7");
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toBe("application/problem+json; charset=utf-8");
    expect(await res.json()).toMatchObject({ code: "unknown_filter" });
  });

  it("подресурсы prepare — 404 problem+json, не TOON", async () => {
    const res = await postPrepare(RICH_DRAFT, "text/toon", "/v1/prepare/extra");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe("application/problem+json; charset=utf-8");
    await res.json();
  });

  it("остальные POST, confirm и ошибки остаются в старом формате", async () => {
    const headers = { ...WCONN, Accept: "text/toon", "Content-Type": "application/json" };
    // Сценарий записи — 202 предпросмотр JSON, не TOON.
    const workflow = await fetch(`${url}/v1/workflows/create-item`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Шкаф, тестовый" }),
    });
    expect(workflow.status).toBe(202);
    expect(workflow.headers.get("content-type")).toBe("application/json; charset=utf-8");
    await workflow.json();
    // Обычная запись коллекции — 202 предпросмотр JSON, не TOON.
    const sales = await fetch(`${url}/v1/catalogs/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Шкаф, тестовый" }),
    });
    expect(sales.status).toBe(202);
    expect(sales.headers.get("content-type")).toBe("application/json; charset=utf-8");
    await sales.json();
    // Confirm несуществующей операции и не-JSON тело — problem+json, не TOON.
    const confirm = await fetch(`${url}/v1/operations/op_nope/confirm`, {
      method: "POST",
      headers: { ...CONN, Accept: "text/toon", "X-Confirm-Token": CONFIRM },
    });
    expect(confirm.status).toBe(404);
    expect(confirm.headers.get("content-type")).toBe("application/problem+json; charset=utf-8");
    await confirm.json();
    const broken = await fetch(`${url}/v1/prepare`, {
      method: "POST",
      headers: { ...CONN, Accept: "text/toon", "Content-Type": "application/json" },
      body: "{не json",
    });
    expect(broken.status).toBe(400);
    expect(broken.headers.get("content-type")).toBe("application/problem+json; charset=utf-8");
    await broken.json();
  });

  it("GET-negotiation не сломана общим send()", async () => {
    const toon = await fetch(`${url}/v1`, { headers: { ...AUTH, Accept: "text/toon" } });
    expect(toon.status).toBe(200);
    expect(toon.headers.get("content-type")).toBe("text/toon; charset=utf-8");
    expect(toon.headers.get("vary")).toBe("Accept");
    const decoded = decode(await toon.text()) as Record<string, unknown>;
    const json = (await (await fetch(`${url}/v1`, { headers: AUTH })).json()) as Record<string, unknown>;
    const { traceId: _t, ...toonRest } = decoded;
    const { traceId: _j, ...jsonRest } = json;
    expect(toonRest).toStrictEqual(jsonRest);
  });

  it("prepare только читает 1С: записей через HTTP не было", async () => {
    await postPrepare(RICH_DRAFT, "text/toon");
    await postPrepare({ target: "items", draft: { name: "Стол" } }, "text/toon");
    expect(calls1C.length).toBeGreaterThan(0);
    expect(writes1C).toBe(0);
  });
});
