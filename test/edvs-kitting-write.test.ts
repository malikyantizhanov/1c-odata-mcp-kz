import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { productSource } from "../src/tools/edvs-kitting.js";
import { EDVS, SOURCES, VS, ZERO, rows, type Plan } from "../src/tools/edvs-plan.js";
import { args, emulatePosting, fixture, READ, second, WRITE } from "./support/edvs.js";
import { id, type Row } from "./support/fake-1c.js";

type Fake = ReturnType<typeof fixture>;

function success(response: CallToolResult) {
  expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
  return response.structuredContent as Row;
}

async function preview(f: Fake) {
  const { plan } = success(await f.call(READ, args)) as { plan: Plan };
  const { operationId } = success(await f.call(WRITE, { ...args, plan }));
  return { ...args, plan, operationId: String(operationId), confirm: true };
}

const forBasis = (f: Fake) => f.store[EDVS]!.filter((d) => d.ДокументОснование === args.basisRef);

describe("Состояние ЭДВС в подставной 1С при подтверждении", () => {
  it("учитывает расход другим документом после времени карточки", async () => {
    const f = fixture();
    emulatePosting(f, true);
    const original = f.store[VS + "/Balance"]!;
    const read = f.conn.client.getCollection.bind(f.conn.client);
    const expenseTime = new Date(Date.parse(args.date + "Z") + 60_000).toISOString().slice(0, 19);
    let consumed = false;
    vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path) => {
      if (path.startsWith(VS + "/Balance")) {
        const period = /Period=datetime'([^']+)'/.exec(path)?.[1];
        const spentByPeriod = consumed && (!period || period > expenseTime);
        f.store[VS + "/Balance"] = spentByPeriod
          ? original.filter((b) => b.ИсточникПроисхождения_Key !== second)
          : original;
      }
      return read(path);
    });
    const request = await preview(f);
    consumed = true;
    const reply = await f.call(WRITE, request);
    expect(JSON.stringify(reply.content)).toMatch(/ЭСФ № 003, стр. 2, 3: нужно 1, на виртуальном складе 0/);
    expect({ posted: reply.structuredContent?.posted === true, documents: forBasis(f).length }).toEqual({
      posted: false,
      documents: 0,
    });
  });

  it("учитывает исправленный остаток со временем до карточки", async () => {
    const f = fixture();
    const request = await preview(f);
    f.store[VS + "/Balance"] = f.store[VS + "/Balance"]!.filter(
      (r) => r.ИсточникПроисхождения_Key !== second,
    );
    const reply = await f.call(WRITE, request);
    expect(reply.isError).toBe(true);
    expect(forBasis(f)).toHaveLength(0);
  });

  it("при одновременной ручной записи у основания остаётся один ЭДВС", async () => {
    const f = fixture();
    emulatePosting(f, true);
    const request = await preview(f);
    const write = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (set, body) => {
      expect(set).toBe(EDVS);
      f.store[EDVS]!.push({
        ...structuredClone(request.plan.document),
        Ref_Key: id(8011),
        Number: "MAN-A",
        Posted: false,
        DeletionMark: false,
      });
      return write(set, body);
    });
    const existing = success(await f.call(WRITE, request));
    expect(existing).toMatchObject({
      existing: true,
      created: false,
      number: "MAN-A",
      posted: false,
      verified: false,
      ref: id(8011),
      date: request.plan.document.Date,
    });
    expect(f.actions).toHaveLength(0);
    expect(forBasis(f).map((r) => r.Number)).toEqual(["MAN-A"]);
  });

  it("ручная запись внутри POST оставляет свой ЭДВС непроведённым и называет оба документа в первой строке", async () => {
    const f = fixture();
    emulatePosting(f, true);
    const request = await preview(f);
    const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
    vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
      const result = await http(...params);
      if (params[0].startsWith(EDVS + "?") && params[1] === "POST") {
        f.store[EDVS]!.push({
          ...structuredClone(request.plan.document),
          Ref_Key: id(8060),
          Number: "MAN-B",
          Posted: false,
        });
      }
      return result;
    });
    const response = await f.call(WRITE, request);
    expect(response.isError).toBe(true);
    const message = response.content[0]!;
    const firstLine = message.type === "text" && message.text.split("\n")[0];
    expect(firstLine).toMatch(/несколько ЭДВС.*MAN-B/);
    for (const document of forBasis(f))
      expect(firstLine).toContain(String(document.Number || document.Ref_Key));
    expect(forBasis(f)).toHaveLength(2);
    expect(forBasis(f).every((d) => !d.Posted)).toBe(true);
    expect(f.actions).toEqual([]);
  });

  it("пометка ручного ЭДВС на удаление освобождает основание", async () => {
    const f = fixture();
    emulatePosting(f, true);
    f.store[EDVS]!.unshift({
      ...f.history,
      Ref_Key: id(8061),
      ДокументОснование: args.basisRef,
      DeletionMark: true,
    });
    const request = await preview(f);
    expect(success(await f.call(WRITE, request))).toMatchObject({ posted: true, verified: true });
    expect(forBasis(f).filter((d) => !d.DeletionMark)).toHaveLength(1);
  });

  it("между первым Post и перепроведением остаток выбранной строки ЭСФ исчерпан", async () => {
    const f = fixture();
    emulatePosting(f, false);
    const request = await preview(f);
    const patch = f.conn.client.patch.bind(f.conn.client);
    vi.spyOn(f.conn.client, "patch").mockImplementationOnce(async (path, body) => {
      const result = await patch(path, body);
      f.store[VS + "/Balance"] = f.store[VS + "/Balance"]!.filter(
        (b) => b.ИсточникПроисхождения_Key !== second,
      );
      return result;
    });
    const reply = await f.call(WRITE, request);
    expect(JSON.stringify(reply.content)).toMatch(/ЭСФ № 003, стр. 2, 3: нужно 1, на виртуальном складе 0/);
    expect(f.actions).toEqual([EDVS + "/Post", EDVS + "/Unpost"]);
    expect(forBasis(f)[0]!.Posted).toBe(false);
  });

  it("статус повторно сверяет факт проведения и движения в 1С", async () => {
    const f = fixture();
    emulatePosting(f, true);
    const request = await preview(f);
    const status = async () =>
      success(await f.call("write.operation.status", { operationId: request.operationId }));
    expect(success(await f.call(WRITE, request))).toMatchObject({
      saved: true,
      posted: true,
      verified: true,
    });
    expect(await status()).toMatchObject({ status: "succeeded", saved: true, posted: true, verified: true });
    f.store[VS + "_RecordType"]!.pop();
    expect(await status()).toMatchObject({
      status: "posted_unverified",
      saved: true,
      posted: true,
      verified: false,
    });
    forBasis(f)[0]!.Posted = false;
    expect(await status()).toMatchObject({ status: "saved", posted: false, verified: false });
  });

  it.each([EDVS, SOURCES])(
    "повтор после потери ответа на создание %s продолжает тот же ЭДВС",
    async (set) => {
      const f = fixture();
      emulatePosting(f, false);
      const request = await preview(f);
      // Потеря ответа внутри HTTP, после применения POST, до записи succeeded в настоящий журнал.
      const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
      let dropped = false;
      vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
        const result = await http(...params);
        if (!dropped && params[0].startsWith(set + "?") && params[1] === "POST") {
          dropped = true;
          throw new ODataError({ kind: "timeout", message: "Нет ответа после создания" });
        }
        return result;
      });
      expect((await f.call(WRITE, request)).isError).toBe(true);
      expect(dropped).toBe(true);
      if (set === EDVS) {
        expect((await f.conn.client.operationEntry(request.operationId))?.state).toBe("outcome_unknown");
        expect(forBasis(f)[0]!.Posted).toBeFalsy();
      } else {
        expect(rows(forBasis(f)[0]!.Товары)[0]!.ИсточникПроисхождения_Key).toBe(ZERO);
      }
      const result = success(await f.call(WRITE, request));
      expect(result).toMatchObject({ posted: true, verified: true, ref: forBasis(f)[0]!.Ref_Key });
      expect(f.posts.map((w) => w.set)).toEqual([EDVS, SOURCES]);
    },
  );

  it("повтор после сбоя второго проведения проводит тот же документ с тем же источником", async () => {
    const f = fixture();
    emulatePosting(f, false);
    const request = await preview(f);
    let postCalls = 0;
    f.failOn((op) =>
      op === EDVS + "/Post" && ++postCalls === 2 ? new Error("Сбой второго проведения") : undefined,
    );
    expect((await f.call(WRITE, request)).isError).toBe(true);
    const doc = forBasis(f)[0]!;
    expect(doc.Posted).toBe(false);
    const source = rows(doc.Товары)[0]!.ИсточникПроисхождения_Key;
    expect(source).not.toBe(ZERO);
    for (let i = 0; i < 2; i++) {
      expect(success(await f.call(WRITE, request))).toMatchObject({
        posted: true,
        verified: true,
        ref: doc.Ref_Key,
      });
    }
    expect(rows(doc.Товары)[0]!.ИсточникПроисхождения_Key).toBe(source);
    expect(f.posts.map((w) => w.set)).toEqual([EDVS, SOURCES]);
  });

  it("перед перепроведением сверяет основание после сбоя отмены проведения", async () => {
    const f = fixture();
    emulatePosting(f, false);
    const request = await preview(f);
    f.failOn((op) => (op === EDVS + "/Unpost" ? new Error("Не удалось снять проведение") : undefined));
    expect((await f.call(WRITE, request)).isError).toBe(true);
    expect(forBasis(f)[0]!.Posted).toBe(true);
    expect(rows(forBasis(f)[0]!.Товары)[0]!.ИсточникПроисхождения_Key).toBe(ZERO);
    const previous = f.actions.length;
    f.failOn(undefined);
    f.kit.Posted = false;
    const reply = await f.call(WRITE, request);
    expect({
      verified: reply.structuredContent?.verified === true,
      actions: f.actions.slice(previous),
    }).toEqual({ verified: false, actions: [] });
  });

  it("успешный ответ Post без изменения Posted не объявляет документ проведённым", async () => {
    const f = fixture();
    const request = await preview(f);
    vi.spyOn(f.conn.client, "action").mockResolvedValue({});
    const reply = await f.call(WRITE, request);
    expect(reply.isError).toBe(true);
    expect(reply.structuredContent?.verified).not.toBe(true);
    expect(forBasis(f)[0]!.Posted).toBeFalsy();
  });

  it("отказ 1С в создании источника допускает продолжение после устранения причины", async () => {
    const f = fixture();
    emulatePosting(f, false);
    const request = await preview(f);
    f.failOn((set) =>
      set === SOURCES
        ? new ODataError({ kind: "bad_request", status: 400, message: "Запись источника отклонена" })
        : undefined,
    );
    expect((await f.call(WRITE, request)).isError).toBe(true);
    const doc = forBasis(f)[0]!;
    expect(rows(doc.Товары)[0]!.ИсточникПроисхождения_Key).toBe(ZERO);
    f.failOn(undefined);
    const retry = await f.call(WRITE, request);
    const fresh = success(await f.call(WRITE, { ...args, plan: request.plan }));
    const another = await f.call(WRITE, { ...request, operationId: fresh.operationId });
    expect(forBasis(f)).toHaveLength(1);
    expect(success(retry)).toMatchObject({ posted: true, verified: true, ref: doc.Ref_Key });
    expect([retry, another].some((reply) => reply.structuredContent?.verified === true)).toBe(true);
  });

  it("журнал отличает создание черновика от завершения операции создания и проведения", async () => {
    const f = fixture();
    const request = await preview(f);
    f.failOn((op) => (op === EDVS + "/Post" ? new Error("Отказ в проведении") : undefined));
    expect((await f.call(WRITE, request)).isError).toBe(true);
    expect(forBasis(f)[0]!.Posted).toBeFalsy();
    const status = success(await f.call("write.operation.status", { operationId: request.operationId }));
    expect(status.status).not.toBe("succeeded");
    expect(status).toMatchObject({ status: "saved", saved: true, posted: false, verified: false });
  });

  it.each([true, false])(
    "одноимённый источник другой партии остаётся у своего документа при автозаполнении %s",
    async (auto) => {
      const f = fixture();
      emulatePosting(f, auto);
      const request = await preview(f);
      const other = {
        Ref_Key: id(8012),
        ...productSource({ Ref_Key: id(8013) }, rows(request.plan.document.Товары)[0]!),
      };
      f.store[SOURCES]!.push(other);
      for (const reply of [await f.call(WRITE, request), await f.call(WRITE, request)]) {
        expect(success(reply)).toMatchObject({ posted: true, verified: true });
      }
      const doc = forBasis(f)[0]!;
      const product = rows(doc.Товары)[0]!;
      const owned = f.store[SOURCES]!.filter((s) => s.ДокументПартии === doc.Ref_Key);
      expect(owned).toHaveLength(1);
      expect(product.ИсточникПроисхождения_Key).toBe(owned[0]!.Ref_Key);
      expect(product.ИсточникПроисхождения_Key).not.toBe(other.Ref_Key);
      expect(f.posts.map((w) => w.set)).toEqual(auto ? [EDVS] : [EDVS, SOURCES]);
    },
  );

  it("оба подтверждения одной карточки дают один документ", async () => {
    const f = fixture();
    emulatePosting(f, true);
    const request = await preview(f);
    const replies = await Promise.all([f.call(WRITE, request), f.call(WRITE, request)]);
    expect(replies.some((r) => r.structuredContent?.verified === true)).toBe(true);
    expect(success(await f.call(WRITE, request)).ref).toBe(forBasis(f)[0]!.Ref_Key);
    expect(forBasis(f)).toHaveLength(1);
  });
});
