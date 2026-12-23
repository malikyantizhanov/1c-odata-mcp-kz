import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "../src/mcp/server.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ODataError, fromHttpStatus, isUniqueViolation } from "../src/odata/errors.js";
import { commandDifferences } from "../src/odata/write-verification.js";
import { loadMetadata } from "../src/odata/metadata.js";
import { withWriteOperation } from "../src/odata/write-operation-context.js";
import { baseStore, BIN, BUYER, fake1C, type Row } from "./support/fake-1c.js";

afterEach(() => vi.unstubAllGlobals());

const catalog = "Catalog_Склады";
const document = "Document_СчетНаОплатуПокупателю";

// Оставляем настоящими клиент, разбор HTTP и журнал. Подменяем только транспорт.
function transport(handler: (path: string, init: RequestInit) => Response | Promise<Response>) {
  const f = fake1C({
    store: { [catalog]: [], [document]: [], ChartOfAccounts_Типовой: [] },
    entities: {
      [document]: {
        properties: [
          { name: "Date", type: "Edm.DateTime" },
          { name: "СуммаДокумента", type: "Edm.Decimal" },
          { name: "Товары", type: "Collection(StandardODATA." + document + "_Товары_RowType)" },
        ],
      },
      [document + "_Товары"]: {
        properties: [
          { name: "Содержание", type: "Edm.String" },
          { name: "Номенклатура", type: "Edm.String" },
          ...["Цена", "Количество", "Сумма"].map((name) => ({ name, type: "Edm.Decimal" })),
        ],
      },
    },
  });
  const client = f.conn.client;
  vi.mocked(client.request).mockRestore();
  vi.mocked(Reflect.get(client, "send")).mockRestore();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    handler(
      decodeURIComponent(new URL(url).pathname.split("/").slice(-2).join("/") + new URL(url).search),
      init,
    ),
  );
  return { ...f, client };
}

const duplicate = (code: string, value: string, status = 500) =>
  Response.json({ "odata.error": { code, message: { value } } }, { status });

describe("создание по ключу предпросмотра", () => {
  it.each([
    [500, "-1", "Нарушено условие уникальности данных"],
    [500, "-1", ""],
    [500, "other", "duplicate key value violates unique constraint"],
    [400, "other", "Нарушено условие уникальности данных"],
    [409, "", ""],
  ] as const)("HTTP %i, код %s, %s → GET именно по назначенной ссылке", async (status, code, message) => {
    const id = randomUUID();
    const payload = { Description: "Test", Ref_Key: randomUUID() };
    let key: string | undefined;
    const requests: string[] = [];
    const { client } = transport((path, init) => {
      requests.push(String(init.method));
      if (init.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({ ...payload, Ref_Key: key });
        return duplicate(code, message, status);
      }
      expect(path).toContain(catalog + "(guid'" + key + "')");
      return Response.json({ ...payload, Ref_Key: key });
    });
    await withWriteOperation(id, "hash", async () => {
      await client.prepareCreate(catalog, payload);
      key = (await client.operationEntry(id))!.refKey;
      expect(key).toBeTruthy();
      expect(key).not.toBe(payload.Ref_Key);
      expect(await client.create(catalog, payload)).toMatchObject({ Ref_Key: key, _create_reconciled: true });
      expect(await client.create(catalog, payload)).toMatchObject({
        Ref_Key: key,
        _operation_replayed: true,
      });
      expect(requests).toEqual(["POST", "GET"]);
    });
  });

  it.each(["duplicate", "empty", "lost"])(
    "создание папки через MCP, %s и повтор operationId",
    async (mode) => {
      const tool = "write.entity.create_folder";
      const args = { entitySet: catalog, name: "Test", raw: true };
      const sent: Row[] = [];
      const { call, client } = transport((path, init) => {
        if (init.method === "POST") {
          sent.push(JSON.parse(String(init.body)));
          if (mode === "lost") throw new TypeError("socket closed");
          return mode === "duplicate" ? duplicate("-1", "") : Response.json({});
        }
        if (!sent.length) return Response.json({ value: [] });
        expect(path).toContain(catalog + "(guid'" + sent[0]!.Ref_Key + "')");
        return Response.json(sent[0]);
      });
      const operationId = (await call(tool, args)).structuredContent?.operationId as string;
      const key = (await client.operationEntry(operationId))!.refKey;
      const confirm = () => call(tool, { ...args, operationId, confirm: true });
      const created = await confirm();
      expect(created.structuredContent, JSON.stringify(created.content)).toMatchObject({
        created: true,
        existing: true,
        reconciled: true,
        ref: key,
      });
      expect((await confirm()).structuredContent).toMatchObject({ replayed: true, ref: key });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.Ref_Key).toBe(key);
    },
  );

  it("прямой вызов клиента тоже сверяет POST по переданной ссылке", async () => {
    const key = randomUUID();
    const { client } = transport((path, init) => {
      if (init.method === "POST") return duplicate("-1", "");
      expect(path).toContain(catalog + "(guid'" + key + "')");
      return Response.json({ Ref_Key: key });
    });
    expect(await client.create(catalog, { Ref_Key: key })).toMatchObject({
      Ref_Key: key,
      _create_reconciled: true,
    });
  });

  it("тот же operationId во втором журнале не создаёт ещё одну папку", async () => {
    const first = fake1C();
    const other = fake1C({ store: first.store });
    const tool = "write.entity.create_folder";
    const args = { entitySet: "Catalog_Номенклатура", name: "test" };
    const operationId = String((await first.call(tool, args)).structuredContent?.operationId);
    const key = (await first.conn.client.operationEntry(operationId))!.refKey;
    const confirm = { ...args, operationId, confirm: true };
    const request = vi.mocked(first.conn.client.request);
    const perform = request.getMockImplementation()!;
    let offline = false;
    request.mockImplementation(async (...params) => {
      if (!offline) {
        const result = await perform(...params);
        if (params[1] !== "POST") return result;
        offline = true;
      }
      throw new ODataError({ kind: "timeout", message: "offline" });
    });
    expect((await first.call(tool, confirm)).isError).toBe(true);
    expect((await other.call(tool, confirm)).isError).toBe(true);
    await other.call(tool, { ...args, operationId });
    expect((await other.conn.client.operationEntry(operationId))?.refKey).toBe(key);
    expect((await other.call(tool, confirm)).structuredContent).toMatchObject({ reconciled: true, ref: key });
    expect(first.posts).toHaveLength(1);
    expect(other.posts).toHaveLength(0);
  });

  it.each(["owner-412", "lost-create", "lost-main"])(
    "журнал хранит назначение основного счёта %s",
    async (mode) => {
      const store = baseStore();
      store.Catalog_Банки![0]!.IsFolder = false;
      const f = fake1C({ store });
      const name = "write.counterparty.create_bank_account";
      const input = {
        ownerRef: BUYER,
        accountNumber: "TEST-1",
        bik: store.Catalog_Банки![0]!.БИК,
        makeMain: true,
      };
      const preview = await f.call(name, input);
      const operationId = String(preview.structuredContent?.operationId);
      const savedRef = (await f.conn.client.operationEntry(operationId))?.refKey;
      expect(savedRef).toBeTruthy();
      const http = vi.mocked(f.conn.client.request);
      const perform = http.getMockImplementation()!;
      let offline = false;
      http.mockImplementation(async (...params) => {
        const method = params[1];
        if (mode === "owner-412" && method === "PATCH")
          throw new ODataError({ kind: "bad_request", status: 412, message: "412" });
        if (!offline) {
          const r = await perform(...params);
          offline =
            (mode === "lost-create" && method === "POST") || (mode === "lost-main" && method === "PATCH");
          if (!offline) return r;
        }
        throw new ODataError({ kind: "timeout", message: "offline" });
      });
      const confirm = () => f.call(name, { ...input, confirm: true, operationId });
      const first = await confirm();
      expect(first.isError).toBe(true);
      if (mode === "lost-create") {
        expect(first.structuredContent).toMatchObject({
          unknown: true,
          outcome: "outcome_unknown",
          operationId,
        });
        expect(JSON.stringify(first.content)).toMatch(/неизвест/i);
      }
      expect(first.structuredContent).not.toHaveProperty("ref");
      offline = false;
      const replay = await confirm();
      const status = await f.call("write.operation.status", { operationId });
      if (mode === "lost-main") {
        expect(status.structuredContent).toMatchObject({ status: "found_reconciled", ref: savedRef });
        expect((await confirm()).structuredContent).toMatchObject({ replayed: true, ref: savedRef });
      } else {
        for (const res of [replay, status]) {
          expect(res.isError).toBe(true);
          expect(res.structuredContent).toMatchObject({
            outcome: "incomplete",
            incomplete: true,
            savedRef,
            operationSteps: [{ name: "makeMain", state: mode === "lost-create" ? "prepared" : "rejected" }],
          });
          expect(res.structuredContent).not.toHaveProperty("ref");
        }
      }
      expect(f.posts).toHaveLength(1);
      expect(f.patches).toHaveLength(mode === "lost-main" ? 1 : 0);
    },
  );

  it.each(["invoice", "sale"])("quick_%s сверяет договор по общему operationId", async (kind) => {
    const setup = () => {
      const store = baseStore();
      store.Catalog_ДоговорыКонтрагентов = [];
      store.Document_РеализацияТоваровУслуг = [];
      return fake1C({ store, printOnCreate: false });
    };
    const f = setup();
    const tool = "write.sales.quick_" + kind;
    const args = {
      buyer: BIN,
      date: "2026-10-08",
      lines: [{ name: "New service", kind: "service", quantity: 1, price: 47 }],
    };
    const preview = await f.call(tool, args);
    const operationId = String(preview.structuredContent?.operationId);
    const keys = async (db: ReturnType<typeof setup>) => {
      const plan = await db.conn.client.operationEntry(operationId);
      return Promise.all(
        plan!.operationSteps!.map(async (s) => (await db.conn.client.operationEntry(s.operationId!))?.refKey),
      );
    };
    const other = fake1C({ store: f.store, printOnCreate: false });
    await other.call(tool, { ...args, operationId });
    const assigned = await keys(f);
    expect(new Set(assigned).size).toBe(3);
    expect(await keys(other)).toEqual(assigned);
    const http = vi.mocked(f.conn.client.request);
    const perform = http.getMockImplementation()!;
    let offline = false;
    http.mockImplementation(async (...params) => {
      if (!offline) {
        const result = await perform(...params);
        if (params[1] !== "POST") return result;
        offline = true;
      }
      throw new ODataError({ kind: "timeout", message: "offline" });
    });
    const confirm = () => f.call(tool, { ...args, operationId, confirm: true });
    const r = await confirm();
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ outcome: "outcome_unknown", incomplete: true, operationId });
    expect(JSON.stringify(r.content)).not.toMatch(/ничего не создано/i);
    offline = false;
    for (const res of [await f.call("write.operation.status", { operationId }), await confirm()]) {
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        outcome: "incomplete",
        incomplete: true,
        savedRef: assigned[0],
        operationSteps: [
          { name: "contract", state: "succeeded" },
          { state: "prepared" },
          { state: "prepared" },
        ],
      });
      expect(res.structuredContent).not.toHaveProperty("ref");
    }
    expect(f.posts.map((s) => s.set)).toEqual(["Catalog_ДоговорыКонтрагентов"]);
  });

  it("копирование не обрезает время и продолжение комментария", async () => {
    const source = {
      Ref_Key: randomUUID(),
      DeletionMark: false,
      Posted: false,
      Комментарий: "2026-11-10T11:00 первая партия",
    };
    const f = fake1C({ store: { [document]: [source] } });
    const tool = "write.document.copy_document";
    const args = { entitySet: document, ref: source.Ref_Key };
    const preview = await f.call(tool, args);
    expect(preview.structuredContent?.payload).toMatchObject({ Комментарий: source.Комментарий });
    source.Комментарий = "2026-11-10T18:00 другая партия";
    expect(
      (await f.call(tool, { ...args, operationId: preview.structuredContent?.operationId, confirm: true }))
        .isError,
    ).toBe(true);
    expect(f.posts).toHaveLength(0);
  });

  it("после HTTP 409 без доступного GET отложенная сверка проверяет содержимое", async () => {
    let key: string | undefined;
    let online = false;
    let posts = 0;
    const { call } = transport((_path, init) => {
      if (init.method === "POST") {
        posts++;
        key = JSON.parse(String(init.body)).Ref_Key;
        return duplicate("", "", 409);
      }
      if (!key) return Response.json({ value: [] });
      if (!online) throw new TypeError("offline");
      return Response.json({ Ref_Key: key, IsFolder: true, Description: "Other" });
    });
    const tool = "write.entity.create_folder";
    const args = { entitySet: catalog, name: "Planned" };
    const operationId = (await call(tool, args)).structuredContent!.operationId;
    const confirm = () => call(tool, { ...args, operationId, confirm: true });
    const first = await confirm();
    expect(first.structuredContent).toMatchObject({ operationId, unknown: true, outcome: "outcome_unknown" });
    online = true;
    for (const result of [await call("write.operation.status", { operationId }), await confirm()]) {
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        outcome: "creation_conflict",
        unknown: true,
        targetRef: key,
        differingFields: ["Description"],
      });
      expect(result.structuredContent).not.toHaveProperty("ref");
    }
    expect(posts).toBe(1);
  });

  it("не выдаёт код -1 за успех без совпадающего объекта", async () => {
    expect(isUniqueViolation(fromHttpStatus(500, "", "unrelated"))).toBe(false);
    const { client } = transport((_path, init) =>
      init.method === "POST" ? duplicate("-1", "") : Response.json({ Ref_Key: randomUUID() }),
    );
    const id = randomUUID();
    await withWriteOperation(id, "hash", async () => {
      await client.prepareCreate(document, {});
      await expect(client.create(document, {})).rejects.toThrow(/неизвестен/);
      expect((await client.operationEntry(id))?.state).toBe("outcome_unknown");
    });
  });

  it.each([false, true])("потерян POST, первая запись видна сразу = %s", async (visible) => {
    const rows = new Map<string, Row>();
    const keys: string[] = [];
    const { client } = transport((path, init) => {
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body));
        keys.push(body.Ref_Key);
        if (keys.length === 1) {
          if (visible) rows.set(body.Ref_Key, body);
          throw new TypeError("socket closed");
        }
        // Первый запрос дошёл между проверкой и повторным POST.
        rows.set(keys[0]!, { ...body, Ref_Key: keys[0] });
        if (rows.has(body.Ref_Key)) return duplicate("-1", "Нарушено условие уникальности данных");
        rows.set(body.Ref_Key, body);
        return Response.json(body);
      }
      const found = rows.get(/guid'([^']+)'/.exec(path)?.[1] ?? "");
      return found ? Response.json(found) : new Response(null, { status: 404 });
    });
    const id = randomUUID();
    await withWriteOperation(id, "hash", async () => {
      await client.prepareCreate(document, {});
      const key = (await client.operationEntry(id))!.refKey;
      if (!visible) {
        await expect(client.create(document, {})).rejects.toThrow(/неизвестен/);
        expect(await client.operationSettled(id, "hash")).toBeUndefined();
      }
      expect(await client.create(document, {})).toMatchObject({ Ref_Key: key, _create_reconciled: true });
      expect(await client.operationSettled(id, "hash")).toMatchObject({ result: { Ref_Key: key } });
      expect(keys).toEqual(visible ? [key] : [key, key]);
      expect(rows.size).toBe(1);
    });
  });
});

const version = (value: bigint) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(value);
  return bytes.toString("base64");
};

const start = 2n ** 60n;
const ref = randomUUID();
const change = { entitySet: catalog, ref, fields: { Description: "After" }, confirm: true, raw: true };
const edit = "write.entity.update_entity";

describe("проверка версии после записи", () => {
  it("игнорирование If-Match и два изменения → конфликт, даже если наши поля совпали", async () => {
    const row = { Ref_Key: ref, DataVersion: version(start), Code: "A", Description: "Before" };
    let tag: string | null = null;
    const { call } = transport((_path, init) => {
      if (init.method === "PATCH") {
        tag = new Headers(init.headers).get("If-Match");
        Object.assign(row, change.fields, { DataVersion: version(start + 2n), Code: "B" });
      }
      return Response.json(row);
    });
    const result = await call(edit, change);
    expect(tag).toBe('W/"' + version(start) + '"');
    expect(result.isError).toBe(true);
    expect(result.structuredContent).not.toHaveProperty("ref");
    expect(result.structuredContent).toMatchObject({
      outcome: "applied_with_conflict",
      done: false,
      verified: false,
      dataVersionBefore: version(start),
      dataVersionAfter: version(start + 2n),
      differingFields: ["Code"],
    });
  });

  it("ETag без DataVersion не доказывает отсутствие конфликта", async () => {
    const { call } = transport((_path, init) =>
      Response.json({ Ref_Key: ref }, { headers: { ETag: init.method === "PATCH" ? '"b"' : '"a"' } }),
    );
    const r = await call(edit, change);
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ outcome: "outcome_unknown", versionCheck: "unavailable" });
    expect(r.structuredContent?.updated).not.toBe(true);
  });

  it("не перечисляет отсутствующие поля короткого ответа PATCH как изменённые", async () => {
    let sent = false;
    const { call } = transport((_path, init) => {
      if (init.method === "PATCH") {
        sent = true;
        return Response.json({ DataVersion: version(start + 2n) });
      }
      if (sent) throw new TypeError("offline");
      return Response.json({ Ref_Key: ref, DataVersion: version(start), Code: "A" });
    });
    expect((await call(edit, change)).structuredContent).toMatchObject({
      outcome: "applied_with_conflict",
      differingFields: [],
      comparisonIncomplete: true,
    });
  });

  it.each(["normal", "empty", "lost"])("PATCH %s, +1 ровно один раз", async (mode) => {
    const row = { Ref_Key: ref, DataVersion: version(start), Description: "Before" };
    const requests: string[] = [];
    const { call } = transport((_path, init) => {
      requests.push(String(init.method));
      if (init.method === "PATCH") {
        Object.assign(row, JSON.parse(String(init.body)), { DataVersion: version(start + 1n) });
        if (mode === "lost") throw new TypeError("socket closed");
        if (mode === "empty") return new Response(null, { status: 204 });
      }
      return Response.json(row);
    });
    const r = await call(edit, change);
    expect(r.structuredContent).toMatchObject({
      outcome: "applied",
      updated: true,
      dataVersionBefore: version(start),
      dataVersionAfter: version(start + 1n),
      ...(mode === "lost" ? { reconciled: true } : {}),
    });
    // Одна отправка и одно контрольное чтение по GUID: чтение, уже сделанное после записи, не повторяется.
    expect(requests).toEqual(["GET", "PATCH", "GET"]);
    expect(r.structuredContent?.verification).toMatchObject({ status: "matched" });
  });

  it.each(["unchanged", "different", "opaque", "unavailable"])(
    "после обрыва результат неизвестен (%s)",
    async (mode) => {
      let sent = 0;
      const { call } = transport((_path, init) => {
        if (init.method === "PATCH") {
          sent++;
          throw new TypeError("socket closed");
        }
        if (mode === "unavailable" && sent) throw new TypeError("offline");
        return Response.json({
          Ref_Key: ref,
          DataVersion: mode === "opaque" ? "bad" : version(start + BigInt(mode === "unchanged" ? 0 : sent)),
          Description: mode === "different" ? "Other" : "After",
        });
      });
      const r = await call(edit, change);
      expect(r.isError).toBe(true);
      expect(r.structuredContent).not.toHaveProperty("ref");
      expect(r.structuredContent).toMatchObject({ outcome: "outcome_unknown", done: false });
      expect(sent).toBe(1);
    },
  );

  it.each([true, false])("потеря ответа на действие, Posted = %s", async (post) => {
    let sent = 0;
    const { call } = transport((path, init) => {
      if (init.method === "POST") {
        expect(path).toContain(post ? "/Post?" : "/Unpost?");
        sent++;
        throw new TypeError("socket closed");
      }
      return Response.json({
        Ref_Key: ref,
        Posted: sent ? post : !post,
        DataVersion: version(start + BigInt(sent)),
      });
    });
    const r = await call("write.document.post_document", {
      entitySet: document,
      ref,
      post,
      confirm: true,
      raw: true,
    });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      outcome: "applied",
      reconciled: true,
      done: true,
      posted: post,
    });
    expect(r.structuredContent?.http).toBeUndefined();
    expect(sent).toBe(1);
  });

  it("при конфликте проведения сверяет также реквизиты документа", async () => {
    let sent = false;
    const { call } = transport((path, init) => {
      if (init.method === "POST") {
        sent = true;
        return new Response(null, { status: 204 });
      }
      const doc: Row = { Ref_Key: ref, Posted: sent, DataVersion: version(start + (sent ? 2n : 0n)) };
      if (!path.includes("$select")) doc.Комментарий = sent ? "other" : "original";
      return Response.json(doc);
    });
    const result = await call("write.document.post_document", {
      entitySet: document,
      ref,
      post: true,
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: "applied_with_conflict",
      differingFields: ["Комментарий"],
    });
  });

  it.each(["conflict", "lost"])("не объявляет проведение завершённым при %s", async (mode) => {
    let sent = 0;
    const { call } = transport((_path, init) => {
      if (init.method === "POST") {
        sent++;
        if (mode === "lost") throw new TypeError("socket closed");
        return new Response(null, { status: 204 });
      }
      return Response.json({
        Ref_Key: ref,
        Posted: false,
        DataVersion: version(start + BigInt(sent) * (mode === "lost" ? 1n : 2n)),
      });
    });
    const result = await call("write.document.post_document", {
      entitySet: document,
      ref,
      post: true,
      confirm: true,
      raw: true,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).not.toHaveProperty("ref");
    expect(result.structuredContent).toMatchObject({
      outcome: mode === "lost" ? "outcome_unknown" : "applied_with_conflict",
      done: false,
      posted: false,
      differingFields: ["Posted"],
    });
    expect(sent).toBe(1);
  });

  it("412 без тела — отказ, без утверждения о версии и без повтора", async () => {
    const methods: string[] = [];
    const { call } = transport((_path, init) => {
      methods.push(String(init.method));
      return init.method === "PATCH"
        ? new Response(null, { status: 412 })
        : Response.json({ DataVersion: version(start) });
    });
    const result = await call(edit, change);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("412");
    expect(methods).toEqual(["GET", "PATCH"]);
  });
});

describe("PATCH заменяет табличную часть целиком", () => {
  const initial = () => ({
    Ref_Key: ref,
    Posted: false,
    DataVersion: version(start),
    Товары: ["A", "B", "C"].map((label, i) => ({
      LineNumber: i + 1,
      Номенклатура: randomUUID(),
      Количество: 2,
      Цена: 5,
      Сумма: 9,
      Содержание: label,
      СчетУчета_Key: randomUUID(),
    })),
  });
  const remove = "write.document.update_document";
  const args = {
    entitySet: document,
    ref,
    fields: { СуммаДокумента: 18 },
    tables: { Товары: [{ LineNumber: 1 }, { LineNumber: 3 }] },
    raw: true,
  };

  it.each(["opaque", "missing", "conflict", "offline"])(
    "MCP останавливает клиента и сохраняет исход %s",
    async (mode) => {
      const doc: Row = initial();
      if (mode === "opaque") doc.DataVersion = "opaque";
      if (mode === "missing") delete doc.DataVersion;
      let count = 0;
      const { conn } = transport((_path, init) => {
        if (init.method === "PATCH") {
          count++;
          Object.assign(doc, JSON.parse(String(init.body)));
          if (mode === "conflict") doc.DataVersion = version(start + 2n);
        }
        if (mode === "offline" && count) throw new TypeError("offline");
        return Response.json(doc);
      });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const server = createServer({ db: () => conn, defaultName: "default", databases: () => [] } as never);
      const client = new Client({ name: "test", version: "1" });
      await server.connect(b);
      await client.connect(a);
      const invoke = async (name: string, input: Row) =>
        (await client.callTool({ name, arguments: input })) as CallToolResult;
      try {
        const operationId = (await invoke(remove, args)).structuredContent?.operationId;
        const commit = () => invoke(remove, { ...args, operationId, confirm: true });
        for (const r of [
          await commit(),
          await commit(),
          await invoke("write.operation.status", { operationId }),
        ]) {
          expect(r.isError).toBe(true);
          expect(r.content[0]).toMatchObject({ text: expect.stringMatching(/Не продолжайте/) });
          expect(r.structuredContent).not.toHaveProperty("ref");
          expect(r.structuredContent?.unknown).toBe(true);
          expect(r.structuredContent).toMatchObject({
            operationId,
            done: false,
            verified: false,
            targetRef: ref,
            outcome: mode === "conflict" ? "applied_with_conflict" : "outcome_unknown",
            ...(["missing", "opaque"].includes(mode) ? { versionCheck: "unavailable" } : {}),
          });
        }
        expect(count).toBe(1);
      } finally {
        await client.close();
        await server.close();
      }
    },
  );

  it.each(["changed", "same", "no-token", "legacy"])(
    "update_document сверяет версию и сохраняет суммы при правке текста %s",
    async (mode) => {
      const doc = initial();
      const old = doc.Товары.map((r) => ({ ...r, СуммаНДС: 1 }));
      doc.Товары = old;
      const f = fake1C({
        store: { [document]: [doc], ChartOfAccounts_Типовой: [] },
        entities: {
          [document]: {
            properties: [
              { name: "Товары", type: "Collection(StandardODATA." + document + "_Товары_RowType)" },
            ],
          },
          [document + "_Товары"]: { properties: [{ name: "Содержание", type: "Edm.String" }] },
        },
      });
      const name = "write.document.update_document";
      const input = {
        entitySet: document,
        ref,
        tables: { Товары: old.map((r) => ({ Содержание: r.LineNumber === 2 ? "new" : r.Содержание })) },
      };
      if (mode === "no-token") f.conn.behavior.legacyEditConfirm = false;
      const pre = await f.call(name, input);
      expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
      if (mode === "changed") doc.DataVersion = version(start + 1n);
      const res = await f.call(name, {
        ...input,
        operationId:
          mode === "no-token" || mode === "legacy" ? undefined : pre.structuredContent?.operationId,
        confirm: true,
      });
      if (mode === "same" || mode === "legacy") {
        expect(res.structuredContent?.outcome).toBe("applied");
        expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
        expect(f.patches[0]!.body.Товары).toEqual(old.map((r, i) => ({ ...r, ...input.tables.Товары[i] })));
      } else {
        expect(res.isError).toBe(true);
        expect(f.patches).toHaveLength(0);
      }
    },
  );

  it.each(["remove", "add"])("%s сохраняет остальные строки, скидки и счета", async (mode) => {
    const doc = initial();
    const original = structuredClone(doc.Товары);
    const bodies: Row[] = [];
    const { call } = transport((_path, init) => {
      if (init.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        Object.assign(doc, body, { DataVersion: version(start + 1n) });
        throw new TypeError("socket closed");
      }
      return Response.json(doc);
    });
    const tool = remove;
    const input =
      mode === "add"
        ? {
            entitySet: document,
            ref,
            fields: { СуммаДокумента: 37 },
            tables: {
              Товары: [
                { LineNumber: 1 },
                { LineNumber: 2 },
                { LineNumber: 3 },
                { Номенклатура: randomUUID(), Количество: 1, Цена: 10, Сумма: 10 },
              ],
            },
            raw: true,
          }
        : args;
    const preview = await call(tool, input);
    const operationId = preview.structuredContent?.operationId;
    const confirm = { ...input, confirm: true, operationId };
    const result = await call(tool, confirm);
    expect(result.structuredContent, JSON.stringify(result.content)).toMatchObject({
      updated: true,
      outcome: "applied",
      reconciled: true,
      operationId,
    });
    expect(doc.Товары).toHaveLength(mode === "add" ? 4 : 2);
    const kept = mode === "add" ? original : [original[0], { ...original[2], LineNumber: 2 }];
    expect(doc.Товары.slice(0, kept.length)).toEqual(kept);
    expect(bodies[0]?.СуммаДокумента).toBe(mode === "add" ? 37 : 18);
    expect((await call(tool, confirm)).structuredContent).toMatchObject({ replayed: true });
    expect(bodies).toHaveLength(1);
  });

  it("скачок версии не превращается в успех при повторе или проверке статуса", async () => {
    const doc = initial();
    let writes = 0;
    const { call } = transport((_path, init) => {
      if (init.method === "PATCH") {
        writes++;
        Object.assign(doc, JSON.parse(String(init.body)), { DataVersion: version(start + 2n) });
        doc.Товары[0]!.Цена = 12;
      }
      return Response.json(doc);
    });
    const operationId = (await call(remove, args)).structuredContent?.operationId;
    const confirmed = { ...args, operationId, confirm: true };
    for (const r of [
      await call(remove, confirmed),
      await call(remove, confirmed),
      await call("write.operation.status", { operationId }),
    ]) {
      expect(r.isError).toBe(true);
      expect(r.structuredContent).not.toHaveProperty("ref");
      expect(r.structuredContent).toMatchObject({
        outcome: "applied_with_conflict",
        operationId,
        differingFields: ["Товары[1].Цена"],
      });
      expect(r.structuredContent?.updated).not.toBe(true);
    }
    expect(writes).toBe(1);
  });

  it("отложенная сверка находит изменение шапки по хешам исходной карточки", async () => {
    const doc = { ...initial(), Number: "A" };
    let hidden = false;
    const { call } = transport((_path, init) => {
      if (init.method === "PATCH") {
        Object.assign(doc, JSON.parse(String(init.body)), { DataVersion: version(start + 2n), Number: "B" });
        hidden = true;
      }
      if (hidden) throw new TypeError("offline");
      return Response.json(doc);
    });
    const operationId = (await call(remove, args)).structuredContent?.operationId;
    const r = await call(remove, { ...args, operationId, confirm: true });
    expect(r.structuredContent?.outcome).toBe("outcome_unknown");
    hidden = false;
    expect((await call("write.operation.status", { operationId })).structuredContent).toMatchObject({
      outcome: "applied_with_conflict",
      differingFields: ["Number"],
    });
  });

  it.each([true, false])(
    "после обрыва сверяет версию и содержимое строк, наблюдалось расхождение на новой версии %s",
    async (changed) => {
      const doc = initial();
      let saved: Row | undefined;
      const { call, client } = transport((_path, init) => {
        if (init.method === "PATCH") {
          saved = JSON.parse(String(init.body));
          if (changed) {
            doc.Товары.pop();
            doc.DataVersion = version(start + 1n);
          }
          throw new TypeError("socket closed");
        }
        return Response.json(doc);
      });
      const operationId = String((await call(remove, args)).structuredContent?.operationId);
      const result = await call(remove, { ...args, operationId, confirm: true });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).not.toHaveProperty("ref");
      expect(result.structuredContent?.outcome).toBe("outcome_unknown");
      expect((await call("write.operation.status", { operationId })).structuredContent?.status).toBe(
        "outcome_unknown",
      );
      const entry = await client.operationEntry(operationId);
      expect(JSON.stringify(entry?.check)).not.toContain(doc.Товары[0]!.Номенклатура);
      Object.assign(doc, saved, { DataVersion: version(start + 1n) });
      const late = await call("write.operation.status", { operationId });
      if (changed) {
        // При той же новой версии уже видели удаление другой строки.
        expect(result.structuredContent?.differingFields).toContain("Товары[2].Номенклатура");
        const replay = await call(remove, { ...args, operationId, confirm: true });
        for (const answer of [late, replay]) {
          expect(answer.isError).toBe(true);
          expect(answer.structuredContent).toMatchObject({
            outcome: "outcome_unknown",
            differingFields: result.structuredContent!.differingFields,
          });
        }
      } else {
        expect(late.structuredContent).toMatchObject({ status: "found_reconciled", outcome: "applied" });
      }
    },
  );

  it("не удаляет другую строку при изменении версии между планом и подтверждением", async () => {
    const doc = initial();
    const requests: string[] = [];
    const { call } = transport((_path, init) => {
      requests.push(String(init.method));
      return Response.json(doc);
    });
    const operationId = (await call(remove, args)).structuredContent?.operationId;
    doc.DataVersion = version(start + 1n);
    doc.Товары.reverse();
    const r = await call(remove, { ...args, operationId, confirm: true });
    expect(r.isError).toBe(true);
    expect(requests).not.toContain("PATCH");
  });
});

it("сверяет строки по LineNumber; округление — по Scale из EDM, без него — до копеек", async () => {
  const metadata = await loadMetadata({
    getText: async () =>
      '<Edmx><DataServices><Schema Namespace="StandardODATA">' +
      '<EntityType Name="Head"><Property Name="Number" Type="Edm.String"/><Property Name="Total" Type="Edm.Decimal" Precision="12"/></EntityType>' +
      '<EntityType Name="Line"><Property Name="Price" Type="Edm.Decimal" Scale="2"/></EntityType>' +
      '<EntityContainer><EntitySet Name="Document_Test" EntityType="StandardODATA.Head"/>' +
      '<EntitySet Name="Document_Test_Items" EntityType="StandardODATA.Line"/></EntityContainer></Schema></DataServices></Edmx>',
  } as never);
  const expected = {
    Number: "001",
    Total: "200",
    Items: [
      { LineNumber: 1, Price: 2.005 },
      { LineNumber: 2, Price: "-2.005" },
    ],
  };
  const read = {
    Number: "001",
    Total: "200.00",
    Items: [
      { LineNumber: "2", Price: -2.01 },
      { LineNumber: 1, Price: "2.01" },
    ],
  };
  const diff = (values: Row) =>
    commandDifferences("Document_Test", expected, { ...read, ...values }, metadata);
  expect(diff({})).toEqual([]);
  expect(diff({ Number: "1", Total: "200.001" })).toEqual(["Number", "Total"]);
  expect(diff({ Items: read.Items.map((r, i) => ({ ...r, LineNumber: i + 1 })) })).toContain(
    "Items[1].Price",
  );
  expect(diff({ Items: [read.Items[0], read.Items[0]] })).toContain("Items");
  // Scale не опубликован (так в базах БК КЗ): до копеек 1С округляет сама — это тот же документ, другая цена — нет.
  expect(commandDifferences("Document_Test", expected, read)).not.toContain("Items[1].Price");
  const other = { ...read, Items: [read.Items[0]!, { LineNumber: 1, Price: "2.02" }] };
  expect(commandDifferences("Document_Test", expected, other)).toContain("Items[1].Price");
});

it("общая квитанция быстрого счёта сохраняет поля конфликта после обрыва POST", async () => {
  const f = fake1C({ printOnCreate: false });
  const tool = "write.sales.quick_invoice";
  const input = {
    buyer: BUYER,
    date: "2026-10-08",
    lines: [{ name: "New service", kind: "service", quantity: 1, price: 47 }],
  };
  const operationId = (await f.call(tool, input)).structuredContent!.operationId;
  const request = vi.mocked(f.conn.client.request);
  const send = request.getMockImplementation()!;
  request.mockImplementation(async (...p) => {
    const out = await send(...p);
    if (p[1] === "POST" && p[0].startsWith(document)) {
      f.store[document]!.at(-1)!.СуммаДокумента = 999;
      throw new ODataError({ kind: "timeout", message: "lost" });
    }
    return out;
  });
  const confirm = () => f.call(tool, { ...input, operationId, confirm: true });
  for (const r of [
    await confirm(),
    await confirm(),
    await f.call("write.operation.status", { operationId }),
  ]) {
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({
      unknown: true,
      operationId,
      outcome: "creation_conflict",
      targetRef: f.posts.at(-1)!.body.Ref_Key,
      differingFields: ["СуммаДокумента"],
    });
  }
  expect(f.posts.filter((p) => p.set === document)).toHaveLength(1);
});
