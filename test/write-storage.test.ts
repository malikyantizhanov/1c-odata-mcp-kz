import { docDate } from "../src/odata/kz-time.js";
import { cp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { baseStore, BIN, BUYER, fake1C, id } from "./support/fake-1c.js";
import { importBase, receiptArgs } from "./support/snt-import.js";
import { ODataError } from "../src/odata/errors.js";

const folder = "write.entity.create_folder";
const args = { entitySet: "Catalog_Номенклатура", name: "Образец" };
const status = "write.operation.status";
const update = "write.document.update_document";
const docSet = "Document_СчетНаОплатуПокупателю";

async function files(f: ReturnType<typeof fake1C>, operationId: string) {
  const root = f.conn.behavior.writeJournalDir;
  const dir = join(root, (await readdir(root))[0]!);
  const path = join(dir, operationId + ".json");
  const entry = JSON.parse(await readFile(path, "utf8"));
  expect(entry.command).toBeTruthy();
  return {
    dir,
    path,
    entry,
    key: join(dir, ".snapshot-key"),
    save: () => writeFile(path, JSON.stringify(entry)),
  };
}

it.each([
  "cipher",
  "invalid-json",
  "no-key",
  "no-key-or-probe",
  "other-key",
  "short-key",
  "missing-command",
  "empty-command",
  "backup",
])("preview after %s", async (mode) => {
  const f = fake1C();
  const operationId = String((await f.call(folder, args)).structuredContent!.operationId);
  const { entry, path, key, save } = await files(f, operationId);
  const worker = fake1C({ store: f.store });
  if (mode === "backup")
    await cp(f.conn.behavior.writeJournalDir, worker.conn.behavior.writeJournalDir, { recursive: true });
  else worker.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
  if (mode === "no-key" || mode === "no-key-or-probe") await rm(key);
  if (mode === "no-key-or-probe") await rm(key + ".probe");
  if (mode === "other-key" || mode === "short-key")
    await writeFile(key, Buffer.alloc(mode === "other-key" ? 32 : 8));
  if (mode === "invalid-json") await writeFile(path, "{");
  if (mode === "cipher") {
    entry.command = "x" + entry.command.slice(2);
    await save();
  }
  if (mode === "missing-command") {
    delete entry.command;
    await save();
  }
  if (mode === "empty-command") {
    entry.command = "";
    await save();
  }
  const button = { ...args, confirm: true, operationId };
  const result = await worker.call(folder, button);
  if (mode === "backup") {
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    await worker.call(folder, button);
    expect(worker.posts).toHaveLength(1);
    return;
  }
  expect.soft(worker.posts, JSON.stringify(result.structuredContent)).toHaveLength(0);
  expect.soft(result.isError).toBe(true);
  if (worker.posts.length) return;
  expect(JSON.stringify(result.content)).toMatch(/снимок|повреждена/);
  const health = await worker.conn.client.journalSummary();
  expect(health?.snapshotKeyOk).toBe(mode === "invalid-json");
  if (mode === "invalid-json") expect(health?.uncertain).toContain(operationId);
  const next = await worker.call(folder, args);
  expect(next.isError, JSON.stringify(next.content)).toBeFalsy();
  expect(next.structuredContent!.operationId).not.toBe(operationId);
  const ok = await worker.call(folder, { ...button, operationId: next.structuredContent!.operationId });
  expect(ok.isError, JSON.stringify(ok.content)).toBeFalsy();
  expect(worker.posts).toHaveLength(1);
  if (mode === "no-key-or-probe")
    expect((await worker.conn.client.journalSummary())?.snapshotKeyOk).toBe(false);
});

it("lost key restored without another preview allows original confirmation", async () => {
  const f = fake1C();
  const operationId = String((await f.call(folder, args)).structuredContent!.operationId);
  const { dir, key } = await files(f, operationId);
  const original = await readFile(key);
  await rm(key);
  const confirm = () => f.call(folder, { ...args, confirm: true, operationId });
  expect((await confirm()).isError).toBe(true);
  expect((await readdir(dir)).filter((p) => p.endsWith(".lock"))).toEqual([]);
  await writeFile(key, original);
  expect((await f.conn.client.journalSummary())?.snapshotKeyOk).toBe(true);
  expect((await confirm()).isError).toBeFalsy();
  expect(f.posts).toHaveLength(1);
});

it("damaged unrelated entry cannot indefinitely block new imports", async () => {
  const f = importBase();
  const proof = await f.call("write.purchase.create_import_receipt", receiptArgs);
  expect(proof.isError, JSON.stringify(proof.content)).toBeFalsy();
  const ref = id(710);
  f.store[docSet] = [{ Ref_Key: ref, Posted: false, Комментарий: "before" }];
  const meta = await f.conn.getMetadata();
  meta.entities.set(docSet, {
    entitySet: docSet,
    class: "document",
    properties: [{ name: "Комментарий", type: "Edm.String" }],
  } as never);
  const edit = await f.call(update, { entitySet: docSet, ref, fields: { Комментарий: "after" } });
  expect(edit.isError, JSON.stringify(edit.content)).toBeFalsy();
  const { path } = await files(f, String(edit.structuredContent!.operationId));
  await writeFile(path, "{");
  const after = await f.call("write.purchase.create_import_receipt", receiptArgs);
  expect(after.isError, JSON.stringify(after.content)).toBeFalsy();
});

it("lost snapshot of a strict edit must not be treated as a legacy edit", async () => {
  const row = { Ref_Key: id(781), Posted: false, Комментарий: "before" };
  const f = fake1C({ store: { [docSet]: [row] } });
  f.conn.behavior.legacyEditConfirm = false;
  const input = { entitySet: docSet, ref: row.Ref_Key, fields: { Комментарий: "after" } };
  const plan = await f.call(update, input);
  expect(plan.isError, JSON.stringify(plan.content)).toBeFalsy();
  const operationId = String(plan.structuredContent!.operationId);
  const { entry, save } = await files(f, operationId);
  delete entry.command;
  await save();
  const result = await f.call(update, { ...input, operationId, confirm: true });
  expect(f.patches, JSON.stringify(result.structuredContent)).toHaveLength(0);
  expect(result.isError).toBe(true);
});

it.each(["invoice", "sale"])(
  "quick %s checks readability of every command before the first POST",
  async (kind) => {
    const store = baseStore();
    store.Catalog_ДоговорыКонтрагентов = [];
    store.Document_РеализацияТоваровУслуг = [];
    const f = fake1C({ store, printOnCreate: false });
    const tool = "write.sales.quick_" + kind;
    const input = {
      buyer: BIN,
      date: "2026-10-08",
      lines: [{ name: "New service", price: 47, kind: "service", quantity: 1 }],
    };
    const plan = await f.call(tool, input);
    expect(plan.structuredContent?.ready, JSON.stringify(plan.content)).toBe(true);
    const operationId = String(plan.structuredContent!.operationId);
    const steps = (await f.conn.client.operationEntry(operationId))!.operationSteps!;
    expect(steps.length).toBeGreaterThan(1);
    const last = steps.at(-1)!;
    const { entry, save } = await files(f, last.operationId!);
    entry.command = "bad-data";
    await save();
    const result = await f.call(tool, { ...input, operationId, confirm: true });
    expect(result.isError).toBe(true);
    const check = await f.call(status, { operationId });
    expect(
      f.posts.map((p) => p.set),
      JSON.stringify(check.structuredContent),
    ).toEqual([]);
  },
);

it("missing key while reconciling a committed POST does not turn a retry into another object", async () => {
  const f = fake1C();
  const operationId = String((await f.call(folder, args)).structuredContent!.operationId);
  const { key } = await files(f, operationId);
  const original = await readFile(key);
  const request = vi.mocked(f.conn.client.request);
  const run = request.getMockImplementation()!;
  request.mockImplementation(async (...input) => {
    const out = await run(...input);
    if (!f.posts.length) return out;
    throw new ODataError({ kind: "timeout", message: "lost " + !!out });
  });
  const confirm = () => f.call(folder, { ...args, operationId, confirm: true });
  expect((await confirm()).structuredContent?.unknown).toBe(true);
  request.mockImplementation(run);
  await rm(key);
  for (const r of [await confirm(), await f.call(status, { operationId })])
    expect(r.structuredContent).toMatchObject({ unknown: true, operationId });
  await writeFile(key, original);
  expect((await f.call(status, { operationId })).structuredContent?.status).toBe("found_reconciled");
  expect(f.posts).toHaveLength(1);
});

it.each(["unchanged", "damaged-ref"])("restore prepared backup after a commit %s", async (mode) => {
  const a = fake1C();
  const operationId = String((await a.call(folder, args)).structuredContent!.operationId);
  const b = fake1C({ store: a.store });
  await cp(a.conn.behavior.writeJournalDir, b.conn.behavior.writeJournalDir, { recursive: true });
  const { entry, save } = await files(b, operationId);
  const confirm = { ...args, confirm: true, operationId };
  const first = await a.call(folder, confirm);
  expect(first.structuredContent?.ref).toBe(entry.refKey);
  if (mode === "damaged-ref") {
    // A single digit of the saved Ref_Key was corrupted in the backup.
    entry.refKey = (entry.refKey[0] === "1" ? "0" : "1") + entry.refKey.slice(1);
    await save();
  }
  const result = await b.call(folder, confirm);
  const rows = b.store[args.entitySet]!.filter((r) => r.Description === args.name);
  expect(
    rows.map((r) => r.Ref_Key),
    JSON.stringify(result.structuredContent),
  ).toEqual([first.structuredContent?.ref]);
  if (mode === "unchanged") expect(result.structuredContent?.reconciled).toBe(true);
});

it.each(["refKey", "sourceHash", "importKey"])("проверяет привязку команды импорта к %s", async (field) => {
  const f = importBase();
  const tool = "write.purchase.create_import_receipt";
  const plan = await f.call(tool, receiptArgs);
  const operationId = String(plan.structuredContent!.operationId);
  const { entry, save } = await files(f, operationId);
  entry[field] = id(770);
  await save();
  const result = await f.call(tool, { ...receiptArgs, confirm: true, operationId });
  expect(result.isError).toBe(true);
  expect(f.posts).toHaveLength(0);
});

it("повторный предпросмотр поступления отличает тип и значение от формы пустой ссылки", async () => {
  const { WriteOperationJournal } = await import("../src/odata/write-journal.js");
  const f = fake1C();
  const j = new WriteOperationJournal(f.conn.behavior.writeJournalDir, f.conn.cfg.name, f.conn.cfg.baseUrl);
  const first = async (n: number, value: string | null, type = "StandardODATA.Undefined") => {
    const command = { Услуги: [{ СубконтоЗатратБУ1: value, СубконтоЗатратБУ1_Type: type }] };
    await j.prepare(id(n), "Document_ПоступлениеТоваровУслуг", command, "receipt", id(n + 100));
    return j.matchesFirstReceiptPreview(id(n), "receipt");
  };
  expect(await first(110, null)).toBe(true);
  expect(await first(111, "")).toBe(true);
  expect(await first(112, "", "Edm.String")).toBe(false);
  expect(await first(113, id(700))).toBe(false);
});

it.each([0, 1])("identical receipt sample on a newly generated Date, delay in seconds %i", async (delay) => {
  const { WriteOperationJournal } = await import("../src/odata/write-journal.js");
  const f = fake1C();
  const j = new WriteOperationJournal(f.conn.behavior.writeJournalDir, f.conn.cfg.name, f.conn.cfg.baseUrl);
  const set = "Document_ПоступлениеТоваровУслуг";
  const key = "identical";
  const start = Date.parse("2026-11-30T06:01:01.990Z");
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  try {
    const command = { Date: docDate("2026-11-01"), Услуги: [{ ВидУчетаНУ_Key: id(705) }] };
    await j.prepare(id(100), set, command, key, id(900));
    expect(await j.matchesFirstReceiptPreview(id(100), key)).toBe(true);
    vi.setSystemTime(start + 1000 * delay);
    await j.prepare(id(101), set, { ...command, Date: docDate("2026-11-01") }, key, id(901));
    expect(await j.matchesFirstReceiptPreview(id(101), key)).toBe(true);
    const actual = await j.execute(id(100), set, command, key, async (_entry, saved) => saved);
    expect(actual.Date).toBe(command.Date);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["invoice", "sale", "act", "taxInvoice", "contract", "nomenclature:3"])(
  "операция старого плана по родительскому ID, шаг %s",
  async (step) => {
    const { subOperationId, subRequestHash } = await import("../src/tools/quick-steps.js");
    const { fingerprintWriteInput } = await import("../src/odata/write-operation-context.js");
    const f = fake1C({ store: baseStore(), printOnCreate: false });
    const { dir } = (await f.conn.client.journalSummary())!;
    const operationId = id(820);
    const child = subOperationId(operationId, step);
    const tool = "write.sales.quick_invoice";
    const input = { database: "default", buyer: BUYER, lines: [{ name: "Услуга", price: 42 }] };
    const refKey = id(826);
    const record = {
      operationId: child,
      version: 1,
      database: "default",
      entitySet: docSet,
      refKey,
      state: "succeeded",
      result: { Ref_Key: refKey },
      requestHash: subRequestHash(fingerprintWriteInput(tool, input), step),
      payloadHash: "old",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const file = join(dir, child + ".json");
    await writeFile(file, JSON.stringify(record));
    const read = () => f.call(status, { operationId });
    const result = await read();
    if (step === "contract" || step.startsWith("nomenclature")) {
      expect(result.structuredContent).toMatchObject({ status: "uncertain", unknown: true });
    } else {
      expect(result.structuredContent).toMatchObject({ status: "succeeded", ref: refKey, refKey });
    }
    if (step === "invoice") {
      const retry = await f.call(tool, { ...input, confirm: true, operationId });
      expect(retry.structuredContent).toMatchObject({ replayed: true, ref: refKey, operationId });
    }
    await writeFile(file, JSON.stringify({ ...record, state: "outcome_unknown", result: undefined }));
    expect((await read()).structuredContent).toMatchObject({
      status: "uncertain",
      outcome: "outcome_unknown",
      unknown: true,
    });
    const confirm = await f.call(tool, { ...input, confirm: true, operationId });
    expect(confirm.structuredContent).toMatchObject({ unknown: true, operationId });
    expect(f.posts).toHaveLength(0);
  },
);
