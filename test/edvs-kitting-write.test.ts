import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { productSource } from "../src/tools/edvs-kitting.js";
import { EDVS, SOURCES, VS, ZERO, rows, type Plan } from "../src/tools/edvs-plan.js";
import { args, automaticSource, fixture, READ, second, WRITE } from "./support/edvs.js";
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

  it.each([false, true])("ручной ЭДВС с Posted=%s найден перед POST: создан только он", async (posted) => {
    const f = fixture();
    const request = await preview(f);
    const write = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (set, body) => {
      expect(set).toBe(EDVS);
      f.store[EDVS]!.push({
        ...structuredClone(request.plan.document),
        Ref_Key: id(8011),
        Number: "MAN-A",
        Posted: posted,
        DeletionMark: false,
      });
      return write(set, body);
    });
    const existing = success(await f.call(WRITE, request));
    expect(existing).toMatchObject({
      existing: true,
      created: false,
      number: "MAN-A",
      posted,
      ref: id(8011),
      date: request.plan.document.Date,
    });
    expect(f.posts).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
    expect(f.actions).toHaveLength(0);
    expect(forBasis(f).map((r) => r.Number)).toEqual(["MAN-A"]);
  });

  it("ручная запись внутри POST оставляет свой ЭДВС непроведённым и называет оба документа в первой строке", async () => {
    const f = fixture();
    const request = await preview(f);
    const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
    vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
      const result = await http(...params);
      if (params[0].startsWith(EDVS + "?") && params[1] === "POST") {
        f.store[EDVS]!.push({
          ...structuredClone(request.plan.document),
          Ref_Key: id(8060),
          Number: "MAN-B",
          Posted: true,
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
    expect(
      forBasis(f)
        .filter((d) => d.Posted)
        .map((d) => d.Number),
    ).toEqual(["MAN-B"]);
    expect(f.posts.map((p) => p.set)).toEqual([EDVS]);
    expect(f.patches).toEqual([]);
    expect((await f.call(WRITE, request)).isError).toBe(true);
    expect(forBasis(f)).toHaveLength(2);
    expect(f.actions).toEqual([]);
  });

  it("при сбое источника называет оба ЭДВС, если бухгалтер успел записать второй", async () => {
    const f = fixture();
    const req = await preview(f);
    f.failOn((set) => {
      if (set !== SOURCES) return;
      f.store[EDVS]!.push({
        ...structuredClone(req.plan.document),
        Ref_Key: id(8068),
        Number: "MAN-C",
        Posted: true,
      });
      return new ODataError({ kind: "bad_request", message: "Источник отклонён" });
    });
    const reply = await f.call(WRITE, req);
    expect(reply.isError).toBe(true);
    const msg = reply.content[0]!;
    expect(msg.type).toBe("text");
    const firstLine = msg.type === "text" && msg.text.split("\n")[0];
    const docs = forBasis(f);
    expect(docs).toHaveLength(2);
    for (const doc of docs) expect(firstLine).toContain(doc.Number);
    expect(docs.map((d) => d.Posted)).toEqual([false, true]);
    expect(f.posts.map((p) => p.set)).toEqual([EDVS]);
    expect(f.actions).toEqual([]);
  });

  it("пометка ручного ЭДВС на удаление освобождает основание", async () => {
    const f = fixture();
    f.store[EDVS]!.unshift({
      ...f.history,
      Ref_Key: id(8061),
      ДокументОснование: args.basisRef,
      DeletionMark: true,
    });
    const request = await preview(f);
    expect(success(await f.call(WRITE, request))).toMatchObject({ posted: false });
    expect(forBasis(f).filter((d) => !d.DeletionMark)).toHaveLength(1);
  });

  it.each([EDVS, SOURCES])(
    "при потере ответа на создание %s и недоступной сверке повтор продолжает тот же ЭДВС",
    async (set) => {
      const f = fixture();
      const request = await preview(f);
      // Потеря ответа внутри HTTP, после применения POST, до записи succeeded в настоящий журнал.
      const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
      let dropped = false;
      vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
        if (dropped && params[0].startsWith(set + "(guid'"))
          throw new ODataError({ kind: "timeout", message: "Сверка недоступна" });
        const result = await http(...params);
        if (!dropped && params[0].startsWith(set + "?") && params[1] === "POST") {
          dropped = true;
          throw new ODataError({ kind: "timeout", message: "Нет ответа после создания" });
        }
        return result;
      });
      expect((await f.call(WRITE, request)).isError).toBe(true);
      expect(dropped).toBe(true);
      vi.mocked(f.conn.client.request).mockImplementation(http);
      if (set === EDVS) {
        expect((await f.conn.client.operationEntry(request.operationId))?.state).toBe("outcome_unknown");
        expect(forBasis(f)[0]!.Posted).toBe(false);
      } else {
        expect(rows(forBasis(f)[0]!.Товары)[0]!.ИсточникПроисхождения_Key).toBe(ZERO);
      }
      const result = success(await f.call(WRITE, request));
      expect(result).toMatchObject({ posted: false, created: true, ref: forBasis(f)[0]!.Ref_Key });
      expect(f.posts.map((w) => w.set)).toEqual([EDVS, SOURCES]);
    },
  );

  it("отказ 1С в создании источника допускает продолжение после устранения причины", async () => {
    const f = fixture();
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
    expect(success(retry)).toMatchObject({ posted: false, created: true, ref: doc.Ref_Key });
    expect(success(another)).toMatchObject({ existing: true, ref: doc.Ref_Key });
    expect(f.actions).toEqual([]);
    expect(f.posts.map((p) => p.set)).toEqual([EDVS, SOURCES]);
  });

  it.each([true, false])(
    "одноимённый источник другой партии остаётся у своего документа при автозаполнении %s",
    async (auto) => {
      const f = fixture();
      if (auto) automaticSource(f);
      const request = await preview(f);
      const other = {
        Ref_Key: id(8012),
        ...productSource({ Ref_Key: id(8013) }, rows(request.plan.document.Товары)[0]!),
      };
      f.store[SOURCES]!.push(other);
      for (const reply of [await f.call(WRITE, request), await f.call(WRITE, request)]) {
        expect(success(reply)).toMatchObject({ posted: false });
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
    const request = await preview(f);
    const replies = await Promise.all([f.call(WRITE, request), f.call(WRITE, request)]);
    expect(replies.some((r) => r.structuredContent?.created === true)).toBe(true);
    expect(success(await f.call(WRITE, request)).ref).toBe(forBasis(f)[0]!.Ref_Key);
    expect(forBasis(f)).toHaveLength(1);
  });

  it("повтор после ручного проведения и отмены только читает фактический документ", async () => {
    const f = fixture();
    const req = await preview(f);
    const result = success(await f.call(WRITE, req));
    expect(result).toMatchObject({ created: true, posted: false });
    const [doc] = forBasis(f);
    const patches = f.patches.length;
    for (const posted of [true, false]) {
      Object.assign(doc!, { Posted: posted, Комментарий: "Правка бухгалтера" });
      expect(success(await f.call(WRITE, req))).toMatchObject({ existing: true, posted, ref: result.ref });
      expect(forBasis(f)).toHaveLength(1);
      expect(doc).toMatchObject({ Posted: posted, Комментарий: "Правка бухгалтера" });
    }
    expect(f.actions).toEqual([]);
    expect(f.patches).toHaveLength(patches);
    expect(f.posts.map((p) => p.set)).toEqual([EDVS, SOURCES]);
    expect(success(await f.call("write.operation.status", { operationId: req.operationId }))).toMatchObject({
      status: "succeeded",
      ref: result.ref,
    });
  });

  it("ручная правка во время заполнения источника остаётся в черновике", async () => {
    const f = fixture();
    const req = await preview(f);
    const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
    vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
      const result = await http(...params);
      if (params[0].startsWith(SOURCES + "?") && params[1] === "POST") {
        const doc = forBasis(f)[0]!;
        doc.Товары = [{ ...rows(doc.Товары)[0], GTIN: "0000000000031" }];
      }
      return result;
    });
    expect((await f.call(WRITE, req)).isError).toBe(true);
    expect(rows(forBasis(f)[0]!.Товары)[0]).toMatchObject({
      GTIN: "0000000000031",
      ИсточникПроисхождения_Key: ZERO,
    });
    expect(f.patches).toEqual([]);
    expect(f.actions).toEqual([]);
  });

  it("устаревшее состояние комплектации непосредственно перед созданием блокирует запись", async () => {
    const f = fixture();
    const req = await preview(f);
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (set, body) => {
      f.kit.Posted = false;
      return create(set, body);
    });
    const result = await f.call(WRITE, req);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("не проведена");
    expect(f.posts).toEqual([]);
    expect(f.actions).toEqual([]);
  });

  it("изменившаяся до записи стоимость требует согласовать новую карточку", async () => {
    const f = fixture();
    const req = await preview(f);
    f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]![0]!.Сумма = 202;
    expect((await f.call(WRITE, req)).isError).toBe(true);
    expect(f.posts).toEqual([]);
  });
});
