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
  const f = fake1C({ store: { [catalog]: [], [document]: [] } });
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
