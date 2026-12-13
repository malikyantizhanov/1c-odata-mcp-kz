import { expect, it, vi } from "vitest";
import { EMPTY_GUID } from "../src/odata/guid.js";
import { ODataError } from "../src/odata/errors.js";
import { expectedFields } from "../src/odata/write-verification.js";
import { withWriteOperation } from "../src/odata/write-operation-context.js";

import { baseStore, BUYER, ORG, SERVICE_NAME, fake1C, id } from "./support/fake-1c.js";

const invoice = "Document_СчетНаОплатуПокупателю";
const sourceRef = id(780);
const args = { entitySet: invoice, ref: sourceRef };
function source() {
  const store = baseStore();
  store[invoice] = [
    {
      Ref_Key: sourceRef,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      Number: "00328",
      Posted: false,
      СуммаДокумента: 400,
      Комментарий: "old",
      DataVersion: "AAAAAAAAAAA=",
    },
  ];
  return fake1C({
    store,
    entities: {
      [invoice]: {
        class: "document",
        properties: [
          { name: "СуммаДокумента", type: "Edm.Decimal" },
          { name: "Комментарий", type: "Edm.String" },
          { name: "ДатаОплаты", type: "Edm.DateTime" },
          { name: "Склад_Key", type: "Edm.Guid" },
          { name: "Склад", type: "Edm.Guid" },
          { name: "Владелец", type: "Edm.String" },
          { name: "Владелец_Type", type: "Edm.String" },
        ],
        navigations: [],
      },
    },
  });
}
const update = "write.document.update_document";
it.each(["lost", "late", "normal", "same", "short"])("PATCH Decimal comparison %s", async (mode) => {
  const f = source();
  f.conn.behavior.legacyEditConfirm = false;
  const input = { ...args, fields: { СуммаДокумента: 200 } };
  const pre = await f.call(update, input);
  expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
  const r = vi.mocked(f.conn.client.request);
  const send = r.getMockImplementation()!;
  let sent = false;
  r.mockImplementation(async (...req) => {
    if ((mode === "short" || mode === "late") && sent)
      throw new ODataError({ kind: "timeout", message: "read timed out" });
    const out = await send(...req);
    if (req[1] === "PATCH") {
      sent = true;
      const row = f.store[invoice]![0]!;
      row.СуммаДокумента = mode === "short" ? 250 : mode === "same" ? 200 : "200.00";
      if (mode === "lost" || mode === "late" || mode === "same")
        throw new ODataError({ kind: "timeout", message: "lost" });
      if (mode === "short") return { Ref_Key: sourceRef, DataVersion: row.DataVersion };
      return { ...row };
    }
    return out;
  });
  const result = await f.call(update, {
    ...input,
    confirm: true,
    operationId: pre.structuredContent!.operationId,
  });
  expect(f.patches).toHaveLength(1);
  if (mode === "late") {
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ outcome: "outcome_unknown" });
    sent = false;
    const status = await f.call("write.operation.status", {
      operationId: pre.structuredContent!.operationId,
    });
    expect(status.structuredContent).toMatchObject({ outcome: "applied", reconciled: true });
    expect(f.patches).toHaveLength(1);
  } else if (mode === "short") {
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: "applied",
      incomplete: true,
      comparisonIncomplete: true,
    });
    expect(result.structuredContent?.problem).toContain("Фактические поля не проверены");
    const status = await f.call("write.operation.status", {
      operationId: pre.structuredContent!.operationId,
    });
    expect(status.structuredContent).toMatchObject({ incomplete: true, comparisonIncomplete: true });
  } else expect(result.structuredContent?.outcome, JSON.stringify(result.structuredContent)).toBe("applied");
});

it.each(["Владелец", "Владелец_Type"])("PATCH сохраняет расхождение по полю %s", async (field) => {
  const f = source();
  const input = { ...args, fields: { Владелец: BUYER, Владелец_Type: "StandardODATA.Catalog_Контрагенты" } };
  const pre = await f.call(update, input);
  expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
  const operationId = pre.structuredContent!.operationId;
  const request = vi.mocked(f.conn.client.request);
  const send = request.getMockImplementation()!;
  request.mockImplementation(async (...req) => {
    const out = await send(...req);
    if (req[1] !== "PATCH") return out;
    const row = f.store[invoice]![0]!;
    row[field] = field === "Владелец" ? "" : "StandardODATA.Catalog_Организации";
    return { ...row };
  });
  const confirm = () => f.call(update, { ...input, confirm: true, operationId });
  for (const result of [
    await confirm(),
    await f.call("write.operation.status", { operationId }),
    await confirm(),
  ]) {
    expect(result.structuredContent).toMatchObject({ incomplete: true, differingFields: [field] });
  }
  expect(f.patches).toHaveLength(1);
});

it("статус распознаёт старый отпечаток null по типу ссылки без _Key", async () => {
  const f = source();
  const client = f.conn.client;
  const operationId = id(711);
  const key = { ref: sourceRef };
  const fields = { Склад: null };
  const version = String(f.store[invoice]![0]!.DataVersion);
  await withWriteOperation(operationId, "previous", async () => {
    await client.prepareCreate(invoice, key, { fields, withRefKey: false });
    const send = async () => {
      await client.patch(invoice + "(guid'" + sourceRef + "')", fields);
      throw new ODataError({ kind: "timeout", message: "lost" });
    };
    // До нормализации пустых ссылок в журнал попадал отпечаток исходного null.
    const check = {
      kind: "fields" as const,
      ref: sourceRef,
      normalized: true,
      version,
      fields: expectedFields(fields),
    };
    await expect(client.editOnce(invoice, key, fields, send, check)).rejects.toThrow();
  });
  expect(f.patches).toHaveLength(1);
  const result = await f.call("write.operation.status", { operationId });
  expect(result.structuredContent).toMatchObject({ outcome: "applied", reconciled: true });
  expect(f.patches).toHaveLength(1);
});

it.each(["", EMPTY_GUID])("PATCH передаёт вариант Edm.String буквально (%j)", async (value) => {
  const f = source();
  const fields = { Владелец: value, Владелец_Type: "Edm.String" };
  const input = { ...args, fields };
  const pre = await f.call(update, input);
  expect(pre.structuredContent?.fields).toMatchObject(fields);
  const result = await f.call(update, {
    ...input,
    confirm: true,
    operationId: pre.structuredContent!.operationId,
  });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(f.patches[0]!.body).toMatchObject(fields);
});

it.each([null, "", EMPTY_GUID])(
  "показывает очистку ссылки %j и восстанавливает Undefined шапки",
  async (empty) => {
    const f = source();
    const owner = { Владелец: "", Владелец_Type: "StandardODATA.Undefined" };
    Object.assign(f.store[invoice]![0]!, owner, { Склад_Key: id(710) });
    const input = { ...args, fields: { Склад_Key: empty, Владелец: null } };
    const pre = await f.call(update, input);
    expect(pre.structuredContent?.view).toMatchObject({
      changes: [{ name: "Склад_Key", from: { value: id(710) }, to: { value: empty } }],
    });
    const result = await f.call(update, {
      ...input,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(f.patches[0]!.body).toMatchObject({ ...owner, Склад_Key: empty });
  },
);

it("после потери PATCH статус сверяет пустые ссылки по журналу без повторной записи", async () => {
  const f = source();
  const fields = { Склад_Key: null, Владелец: null, Владелец_Type: "StandardODATA.Undefined" };
  const input = { ...args, fields };
  const pre = await f.call(update, input);
  expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
  const operationId = String(pre.structuredContent!.operationId);
  const zero = "00000000-0000-0000-0000-000000000000";
  const same = await withWriteOperation(operationId, "review", () =>
    f.conn.client.previewCommand(invoice, { ...fields, Склад_Key: "", Владелец: zero }),
  );
  expect(same).toEqual(pre.structuredContent!.fields);
  const request = vi.mocked(f.conn.client.request);
  const send = request.getMockImplementation()!;
  const timeout = new ODataError({ kind: "timeout", message: "lost" });
  request.mockImplementation(async (...req) => {
    if (f.patches.length) throw timeout;
    const out = await send(...req);
    if (req[1] !== "PATCH") return out;
    Object.assign(f.store[invoice]![0]!, { Склад_Key: "", Владелец: zero });
    throw timeout;
  });
  const lost = await f.call(update, { ...input, confirm: true, operationId });
  expect(lost.structuredContent?.outcome).toBe("outcome_unknown");
  const worker = fake1C({ store: f.store });
  worker.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
  const status = await worker.call("write.operation.status", { operationId });
  expect(status.structuredContent).toMatchObject({ outcome: "applied", reconciled: true });
  expect(f.patches).toHaveLength(1);
  expect(worker.patches).toHaveLength(0);
});

it("сравнивает пересобранную команду с точностью сохранённой даты", async () => {
  const f = source();
  const midnight = "2026-10-08T00:00:00";
  const fields = { ДатаОплаты: midnight, Комментарий: midnight };
  const pre = await f.call(update, { ...args, fields });
  const operationId = String(pre.structuredContent!.operationId);
  const fresh = { ...fields, ДатаОплаты: "2026-10-08T12:00:00" };
  const compare = (row: typeof fields) =>
    withWriteOperation(operationId, "review", () => f.conn.client.previewCommand(invoice, row));
  expect(await compare(fresh)).toEqual(fields);
  const next = { ...fields, ДатаОплаты: "2026-10-09T00:00:00" };
  expect(await compare(next)).toEqual(next);
  const text = { ...fresh, Комментарий: fresh.ДатаОплаты };
  expect(await compare(text)).toEqual(text);
});

it("сверяет точное время снимка, когда командой дата не передавалась", async () => {
  const f = source();
  const doc = f.store[invoice]![0]!;
  const before = { ...doc, ДатаОплаты: "2026-10-08T00:00:00" };
  doc.ДатаОплаты = "2026-10-08T12:34:56";
  await expect(
    f.conn.client.action(invoice + "(guid'" + sourceRef + "')/Post", before),
  ).rejects.toMatchObject({ report: { differingFields: ["ДатаОплаты"], incomplete: true } });
});

it.each(["normal", "lost", "late"])("сверяет день PATCH при ответе %s", async (mode) => {
  const f = source();
  const input = { ...args, fields: { ДатаОплаты: "2026-10-08T00:00:00" } };
  const operationId = (await f.call(update, input)).structuredContent!.operationId;
  const request = vi.mocked(f.conn.client.request);
  const send = request.getMockImplementation()!;
  const timeout = new ODataError({ kind: "timeout", message: "lost" });
  let unavailable = false;
  request.mockImplementation(async (...req) => {
    if (unavailable) throw timeout;
    const out = await send(...req);
    if (req[1] !== "PATCH") return out;
    const row = f.store[invoice]![0]!;
    row.ДатаОплаты = "2026-10-08T23:59:59";
    unavailable = mode === "late";
    if (mode !== "normal") throw timeout;
    return { ...row };
  });
  let result = await f.call(update, { ...input, confirm: true, operationId });
  if (mode === "late") {
    expect(result.structuredContent?.outcome).toBe("outcome_unknown");
    unavailable = false;
    result = await f.call("write.operation.status", { operationId });
  }
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(result.structuredContent?.outcome).toBe("applied");
  expect(f.patches).toHaveLength(1);
});

it("quick_invoice сверяет день нового договора и счёта при создании в полночь", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-07T19:00:00Z") });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const store = baseStore();
  store.Catalog_ДоговорыКонтрагентов = [];
  const set = "Catalog_ДоговорыКонтрагентов";
  const db = fake1C({
    store,
    printOnCreate: false,
    entities: {
      [set]: { properties: [{ name: "ДатаДоговора", type: "Edm.DateTime" }] },
      [invoice]: { properties: [{ name: "Date", type: "Edm.DateTime" }] },
    },
  });
  const input = {
    buyer: BUYER,
    date: "2026-10-08",
    lines: [{ name: SERVICE_NAME, quantity: 1, price: 42, kind: "service" }],
  };
  const operationId = (await db.quick(input)).structuredContent!.operationId;
  const request = vi.mocked(db.conn.client.request);
  const send = request.getMockImplementation()!;
  request.mockImplementation(async (...req) => {
    const out = await send(...req);
    if (req[1] === "POST") {
      const contract = req[0].startsWith(set);
      const saved = store[contract ? set : invoice]!.at(-1)!;
      saved[contract ? "ДатаДоговора" : "Date"] = "2026-10-08T13:14:15";
      return saved;
    }
    return out;
  });
  const result = await db.quick({ ...input, confirm: true, operationId });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(db.posts.map((p) => p.set)).toEqual([set, invoice]);
  expect(db.posts[0]!.body.ДатаДоговора).toBe("2026-10-08T00:00:00");
  expect(db.posts[1]!.body).toMatchObject({
    Date: "2026-10-08T00:00:00",
    ДоговорКонтрагента_Key: store[set]![0]!.Ref_Key,
  });
});

it.each(["short", "unavailable", "full", "lost", "same"])(
  "verified dependent quick invoice contract POST %s",
  async (mode) => {
    const store = baseStore();
    store.Catalog_ДоговорыКонтрагентов = [];
    const db = fake1C({ store, printOnCreate: false });
    const vals = {
      buyer: BUYER,
      date: "2026-10-08",
      lines: [{ name: SERVICE_NAME, quantity: 1, price: 42, kind: "service" }],
    };
    const pre = await db.quick(vals);
    expect(pre.structuredContent?.ready, JSON.stringify(pre.content)).toBe(true);
    const request = vi.mocked(db.conn.client.request);
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (...req) => {
      if (mode === "unavailable" && db.posts.length && (req[1] ?? "GET") === "GET")
        throw new ODataError({ kind: "timeout", message: "verification timed out" });
      const out = await original(...req);
      if (req[1] === "POST" && req[0].startsWith("Catalog_ДоговорыКонтрагентов") && mode !== "same") {
        const saved = store.Catalog_ДоговорыКонтрагентов!.at(-1)!;
        saved.Owner_Key = id(994);
        if (mode === "lost") throw new ODataError({ kind: "timeout", message: "lost" });
        if (mode === "short" || mode === "unavailable") return { Ref_Key: saved.Ref_Key };
        return { ...saved };
      }
      return out;
    });
    const r = await db.quick({ ...vals, confirm: true, operationId: pre.structuredContent!.operationId });
    expect(db.posts[0]?.set).toBe("Catalog_ДоговорыКонтрагентов");
    if (mode === "same") expect(r.structuredContent?.created, JSON.stringify(r.content)).toBe(true);
    else {
      expect(
        db.posts.map((p) => p.set),
        JSON.stringify(r.structuredContent),
      ).toEqual(["Catalog_ДоговорыКонтрагентов"]);
      expect(r.isError).toBe(true);
      if (mode === "unavailable") expect(r.structuredContent).toMatchObject({ unknown: true });
    }
  },
);

it("C replay through SDK, same connection, omitted default database", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createServer } = await import("../src/mcp/server.js");
  const f = source();
  f.conn.behavior.legacyEditConfirm = true;
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1" });
  const server = createServer({
    db: () => f.conn,
    defaultName: "default",
    databases: () => [{ name: "default", isDefault: true }],
  } as never);
  await server.connect(s);
  await client.connect(c);
  try {
    const input = { ...args, fields: { Комментарий: "approved" } };
    const call = (values: Record<string, unknown>) => client.callTool({ name: update, arguments: values });
    const plan = await call({ ...input, database: "default" });
    expect(plan.isError, JSON.stringify(plan.content)).toBeFalsy();
    const first = await call({ ...input, database: "default", confirm: true });
    expect(first.isError, JSON.stringify(first.content)).toBeFalsy();
    const retry = await call({ ...input, confirm: true });
    expect(f.patches, JSON.stringify([first.structuredContent, retry.structuredContent])).toHaveLength(1);
  } finally {
    await client.close();
    await server.close();
  }
});
