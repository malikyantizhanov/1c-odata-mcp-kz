import { describe, expect, it } from "vitest";
import {
  forgetReads,
  READ_SCOPE_LIMIT,
  scopedRead,
  withReadScope,
  withWriteReads,
} from "../src/odata/read-scope.js";

/**
 * Чтения одного вызова prepare: одинаковый GET — один раз (каждому своя копия ответа), не больше 5 запросов к 1С
 * одновременно, ошибка не кэшируется; вне scope и для другого клиента — как раньше.
 */

const tick = () => new Promise((r) => setTimeout(r, 1));

function fakeClient() {
  let active = 0;
  let peak = 0;
  const calls: string[] = [];
  const read = (path: string) => async () => {
    calls.push(path);
    active++;
    peak = Math.max(peak, active);
    await tick();
    active--;
    if (path.includes("fail")) throw new Error("404");
    return { value: [{ path }] };
  };
  return { calls, read, peak: () => peak };
}

describe("read-scope", () => {
  it("одинаковый путь — один запрос, копия каждому; одновременно не больше 5", async () => {
    const client = {};
    const c = fakeClient();
    const { value, requests, peak } = await withReadScope(client, async () => {
      const same = await Promise.all(
        [1, 2, 3].map(() => scopedRead(client, "Catalog_A", c.read("Catalog_A"))),
      );
      (same[0] as { value: unknown[] }).value.push("изменено");
      const again = await scopedRead(client, "Catalog_A", c.read("Catalog_A"));
      const many = await Promise.all(
        Array.from({ length: 20 }, (_, i) => scopedRead(client, `Catalog_B${i}`, c.read(`Catalog_B${i}`))),
      );
      return { same, again, many };
    });
    expect(c.calls.filter((p) => p === "Catalog_A")).toHaveLength(1);
    expect(value.again).toEqual({ value: [{ path: "Catalog_A" }] });
    expect(value.many).toHaveLength(20);
    expect(requests).toBe(21);
    expect(peak).toBeLessThanOrEqual(READ_SCOPE_LIMIT);
    expect(c.peak()).toBeLessThanOrEqual(READ_SCOPE_LIMIT);
  });

  it("ошибка не кэшируется; вне scope и для другого клиента — без кэша и очереди", async () => {
    const client = {};
    const c = fakeClient();
    await withReadScope(client, async () => {
      await expect(scopedRead(client, "fail", c.read("fail"))).rejects.toThrow("404");
      await expect(scopedRead(client, "fail", c.read("fail"))).rejects.toThrow("404");
      await scopedRead({}, "Catalog_X", c.read("Catalog_X"));
      await scopedRead({}, "Catalog_X", c.read("Catalog_X"));
    });
    await scopedRead(client, "Catalog_Y", c.read("Catalog_Y"));
    await scopedRead(client, "Catalog_Y", c.read("Catalog_Y"));
    expect(c.calls).toEqual(["fail", "fail", "Catalog_X", "Catalog_X", "Catalog_Y", "Catalog_Y"]);
  });

  it("функция записи: справочник читается один раз, документ и регистр — каждый раз из 1С", async () => {
    const client = {};
    const c = fakeClient();
    const twice = async (path: string) => {
      await scopedRead(client, path, c.read(path));
      await scopedRead(client, path, c.read(path));
    };
    await withWriteReads(client, async () => {
      await twice("Catalog_Договоры?a=1");
      await twice(encodeURIComponent("ChartOfAccounts_Типовой") + "?a=1");
      await twice("Document_ЭСФ(guid'1')?$format=json");
      await twice("InformationRegister_ОчередьОтправки?a=1");
    });
    const seen = (part: string) => c.calls.filter((p) => decodeURIComponent(p).startsWith(part)).length;
    expect([
      seen("Catalog_"),
      seen("ChartOfAccounts_"),
      seen("Document_"),
      seen("InformationRegister_"),
    ]).toEqual([1, 1, 2, 2]);
  });

  it("после записи прочитанное раньше читается заново: и во вложенной области, и в соседней", async () => {
    const client = {};
    const c = fakeClient();
    const read = () => scopedRead(client, "Catalog_A", c.read("Catalog_A"));
    await withWriteReads(client, async () => {
      await read();
      await withReadScope(client, async () => {
        await read();
        forgetReads(client, "Document_ЭСФ");
        await read();
      });
      const inner = c.calls.length;
      await read();
      expect(c.calls.length).toBe(inner + 1);
    });
    await withWriteReads({}, () => read());
  });
});
