import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fromHttpStatus, isUniqueViolation } from "../src/odata/errors.js";
import { withWriteOperation } from "../src/odata/write-operation-context.js";
import { fake1C, type Row } from "./support/fake-1c.js";

afterEach(() => vi.unstubAllGlobals());

const catalog = "Catalog_Склады";
const document = "Document_СчетНаОплатуПокупателю";

// Оставляем настоящими клиент, разбор HTTP и журнал. Подменяем только транспорт.
function transport(handler: (path: string, init: RequestInit) => Response | Promise<Response>) {
  const f = fake1C({ store: { [catalog]: [], [document]: [], ChartOfAccounts_Хозрасчетный: [] } });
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
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      outcome: "applied_with_conflict",
      done: false,
      verified: false,
      dataVersionBefore: version(start),
      dataVersionAfter: version(start + 2n),
      differingFields: ["Code"],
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
    expect(requests).toEqual(mode === "normal" ? ["GET", "PATCH"] : ["GET", "PATCH", "GET"]);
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
      expect(r.isError).toBeFalsy();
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
