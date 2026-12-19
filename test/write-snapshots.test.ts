import { randomUUID } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { importBase, receiptArgs } from "./support/snt-import.js";
import { parseConfig } from "../src/config/env.js";
import { WriteOperationJournal } from "../src/odata/write-journal.js";
import { docDate } from "../src/odata/kz-time.js";
import {
  newCreateId,
  withPreviewClock,
  fingerprintWriteInput,
} from "../src/odata/write-operation-context.js";
import { baseStore, BUYER, fake1C, id, SERVICE, type Row } from "./support/fake-1c.js";

async function legacyFile(f: ReturnType<typeof fake1C>, id: string) {
  const root = f.conn.behavior.writeJournalDir;
  const path = join(root, (await readdir(root))[0]!, id + ".json");
  const entry = JSON.parse(await readFile(path, "utf8"));
  entry.version = 1;
  for (const key of [
    "command",
    "viewHash",
    "dateFields",
    "derivedRef",
    "importKey",
    "importClaim",
    "sourceHash",
  ])
    delete entry[key];
  await writeFile(path, JSON.stringify(entry));
}

const invoice = "write.sales.create_invoice";
const folder = "write.entity.create_folder";
const folderSet = "Catalog_Номенклатура";
const start = Date.parse("2026-11-30T18:59:59.950Z");
afterEach(() => vi.useRealTimers());

it.each([1, 60])("время счёта покупателю берётся из снимка через %i с, включая полночь", async (delay) => {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const f = fake1C({ store: baseStore() });
  const input = {
    counterpartyRef: BUYER,
    lines: [{ nomenclatureRef: SERVICE, quantity: 1, price: 100, vatRate: "без НДС" }],
    sumIncludesVat: false,
    ...(delay === 1 ? { date: "2026-11-02" } : {}),
  };
  const preview = await f.call(invoice, input);
  const { operationId, payload } = preview.structuredContent!;
  const shown = delay === 1 ? "2026-11-02T23:59:59" : "2026-11-30T23:59:59";
  expect(payload).toMatchObject({ Date: shown, Контрагент_Key: BUYER });
  vi.setSystemTime(start + delay * 1000);
  const worker = fake1C({ store: f.store });
  worker.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
  const result = await worker.call(invoice, { ...input, operationId, confirm: true });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(worker.posts[0]!.body).toEqual({ ...(payload as Row), Ref_Key: result.structuredContent!.ref });
});

it("договор без заданной даты использует день предпросмотра в Алматы", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const f = fake1C();
  const tool = "write.catalog.create_contract";
  const args = { counterpartyRef: BUYER, kind: "СПокупателем" };
  const { operationId, payload } = (await f.call(tool, args)).structuredContent!;
  expect(payload).toMatchObject({ ДатаДоговора: "2026-11-30T00:00:00" });
  vi.setSystemTime(start + 60_000);
  const result = await f.call(tool, { ...args, operationId, confirm: true });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(f.posts[0]!.body).toMatchObject(payload as Row);
});

it.each(["version", "delivery", "unchanged"])("источник копии сверяется со снимком %s", async (mode) => {
  const entitySet = "Document_СчетНаОплатуПокупателю";
  const source = {
    Ref_Key: id(201),
    DeletionMark: false,
    Posted: false,
    DataVersion: "AAAAAAAAAAA=",
    ДатаДоставки: "2026-11-10T11:00:00",
  };
  const f = fake1C({ store: { [entitySet]: [source] } });
  const tool = "write.document.copy_document";
  const input = { entitySet, ref: source.Ref_Key };
  const { operationId, payload } = (await f.call(tool, input)).structuredContent!;
  expect(payload).toMatchObject({ ДатаДоставки: source.ДатаДоставки });
  if (mode === "version") source.DataVersion = "AAAAAAAAAAE=";
  if (mode === "delivery") source.ДатаДоставки = "2026-11-10T18:00:00";
  const r = await f.call(tool, { ...input, operationId, confirm: true });
  if (mode === "unchanged") {
    expect(r.isError).toBeFalsy();
    expect(f.posts[0]!.body).toMatchObject({ ДатаДоставки: "2026-11-10T11:00:00" });
  } else {
    expect(r.isError).toBe(true);
    expect(f.posts).toHaveLength(0);
  }
});

it.each(["folder", "bank"])(
  "совпадение ключа в двух журналах не подтверждает другую команду %s",
  async (kind) => {
    const store = baseStore();
    store.Catalog_Банки![0]!.IsFolder = false;
    const second = id(970);
    store.Catalog_Контрагенты!.push({ Ref_Key: second, Description: "Second", DeletionMark: false });
    const a = fake1C({ store }),
      b = fake1C({ store });
    const tool = kind === "folder" ? folder : "write.counterparty.create_bank_account";
    const first =
      kind === "folder"
        ? { entitySet: folderSet, name: "First" }
        : { ownerRef: BUYER, accountNumber: "TEST-1", bik: store.Catalog_Банки![0]!.БИК, makeMain: false };
    const other =
      kind === "folder"
        ? { entitySet: folderSet, name: "Second" }
        : { ...first, ownerRef: second, accountNumber: "TEST-2", makeMain: true };
    const operationId = (await a.call(tool, first)).structuredContent!.operationId;
    const secondPlan = await b.call(tool, { ...other, operationId });
    expect(secondPlan.isError).toBeFalsy();
    const result = await a.call(tool, { ...first, operationId, confirm: true });
    expect(result.isError).toBeFalsy();
    const confirm = () => b.call(tool, { ...other, operationId, confirm: true });
    for (const r of [
      await confirm(),
      await confirm(),
      await b.call("write.operation.status", { operationId }),
    ]) {
      expect(r.isError).toBe(true);
      expect(r.structuredContent).not.toHaveProperty("ref");
      expect(r.structuredContent).toMatchObject({
        outcome: "creation_conflict",
        targetRef: result.structuredContent!.ref,
        differingFields: expect.arrayContaining([kind === "folder" ? "Description" : "Owner"]),
      });
    }
    expect(b.posts).toHaveLength(0);
    expect(b.patches).toHaveLength(0);
    expect(
      store.Catalog_Контрагенты!.find((r) => r.Ref_Key === second)?.ОсновнойБанковскийСчет_Key,
    ).toBeUndefined();
  },
);

it("потерянный ответ старой версии сверяется только с прежней ссылкой", async () => {
  const a = fake1C(),
    b = fake1C({ store: a.store });
  const j = new WriteOperationJournal(a.conn.behavior.writeJournalDir, a.conn.cfg.name, a.conn.cfg.baseUrl);
  const operationId = randomUUID(),
    ref = randomUUID();
  const args = { entitySet: folderSet, name: "test" };
  const hash = fingerprintWriteInput(folder, { ...args, confirm: false });
  const payload = { Description: args.name, IsFolder: true };
  await j.prepare(operationId, folderSet, payload, hash, ref);
  await expect(
    j.execute(operationId, folderSet, payload, hash, async () => {
      a.store[folderSet]!.push({ ...payload, Ref_Key: ref });
      throw Error("lost");
    }),
  ).rejects.toThrow();
  await legacyFile(a, operationId);
  for (const confirm of [false, true]) {
    const attempt = await b.call(folder, { ...args, operationId, confirm });
    expect(attempt.isError).toBe(true);
    expect(attempt.structuredContent).toMatchObject({
      operationId,
      outcome: "outcome_unknown",
      unknown: true,
    });
  }
  expect(b.posts).toHaveLength(0);
  expect((await a.call("write.operation.status", { operationId })).structuredContent).toMatchObject({
    status: "found_reconciled",
    ref,
  });
  expect(a.store[folderSet]!.filter((r) => r.Ref_Key === ref)).toHaveLength(1);
});

it("детерминированная ссылка из журнала без снимка требует ручной сверки", async () => {
  const f = fake1C();
  const journal = new WriteOperationJournal(
    f.conn.behavior.writeJournalDir,
    f.conn.cfg.name,
    f.conn.cfg.baseUrl,
  );
  const operationId = randomUUID();
  const ref = journal.creationRef(operationId, folderSet);
  const payload = { Description: "preview", IsFolder: true };
  await journal.prepare(operationId, folderSet, payload, "old", ref);
  await expect(
    journal.execute(operationId, folderSet, payload, "old", async () => {
      throw Error("lost");
    }),
  ).rejects.toThrow();
  await legacyFile(f, operationId);
  f.store[folderSet]!.push({ ...payload, Description: "different", Ref_Key: ref });
  for (let i = 0; i < 2; i++) {
    const result = await f.call("write.operation.status", { operationId });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ operationId, unknown: true, targetRef: ref });
    expect(result.structuredContent).not.toHaveProperty("ref");
  }
});

it("в JSON нет открытой команды, при потере ключа отправки нет", async () => {
  const f = fake1C();
  const input = { entitySet: folderSet, name: "private-preview-value" };
  const operationId = (await f.call(folder, input)).structuredContent!.operationId;
  const root = f.conn.behavior.writeJournalDir;
  const dir = join(root, (await readdir(root))[0]!);
  const raw = await readFile(join(dir, String(operationId) + ".json"), "utf8");
  expect(raw).not.toContain(input.name);
  expect(JSON.parse(raw).command).toEqual(expect.any(String));
  await rm(join(dir, ".snapshot-key"));
  const result = await f.call(folder, { ...input, operationId, confirm: true });
  expect(result.isError).toBe(true);
  expect(f.posts).toHaveLength(0);
});

it("поддержку старого подтверждения можно отключить в конфигурации", () => {
  const env = { ODATA_BASE_URL: "https://example.invalid/", ODATA_USERNAME: "test", ODATA_PASSWORD: "test" };
  expect(parseConfig(env).behavior.legacyEditConfirm).toBe(true);
  expect(parseConfig({ ...env, ODATA_LEGACY_EDIT_CONFIRM: "false" }).behavior.legacyEditConfirm).toBe(false);
});

it.each(["folder", "import", "edit"])(
  "подготовленную операцию v1 нужно согласовать заново (%s)",
  async (kind) => {
    const entitySet = "Document_СчетНаОплатуПокупателю";
    const f =
      kind === "edit"
        ? fake1C({ store: { [entitySet]: [{ Ref_Key: id(421), Комментарий: "before", Posted: false }] } })
        : importBase();
    const [tool, input] =
      kind === "import"
        ? (["write.purchase.create_import_receipt", receiptArgs] as const)
        : kind === "edit"
          ? ([
              "write.document.update_document",
              { entitySet, ref: id(421), fields: { Комментарий: "after" } },
            ] as const)
          : ([folder, { entitySet: folderSet, name: "First" }] as const);
    const first = await f.call(tool, input);
    expect(first.isError, JSON.stringify(first.content)).toBeFalsy();
    const operationId = String(first.structuredContent!.operationId);
    await legacyFile(f, operationId);
    expect((await f.call("write.operation.status", { operationId })).structuredContent).toMatchObject({
      status: "prepared",
      needsNewCard: true,
    });
    for (const confirm of [false, true]) {
      const attempt = await f.call(tool, { ...input, operationId, confirm });
      expect(attempt.isError, JSON.stringify(attempt.content)).toBe(true);
      expect(JSON.stringify(attempt.content)).toMatch(/предпросмотр/);
    }
    expect(f.posts).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
    const next = await f.call(tool, input);
    expect(next.isError).toBeFalsy();
    expect(next.structuredContent!.operationId).not.toBe(operationId);
  },
);

it("параллельные подтверждения сохраняют время своего предпросмотра при переходе года", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-31T18:59:59.990Z") });
  const first = newCreateId();
  vi.setSystemTime(Date.now() + 61000);
  const times = await Promise.all(
    [first, newCreateId()].map((id) =>
      withPreviewClock(id, async () => {
        await Promise.resolve();
        return docDate();
      }),
    ),
  );
  expect(times).toEqual(["2026-12-31T23:59:59", "2027-01-01T00:01:00"]);
});

it.each([true, undefined, null, "false", 0])(
  "copies require an explicit active source (%j)",
  async (marker) => {
    const entitySet = "Document_СчетНаОплатуПокупателю";
    const source = { Ref_Key: id(8211), Posted: true, DeletionMark: marker };
    const f = fake1C({ store: { [entitySet]: [source] } });
    const result = await f.call("write.document.copy_document", { entitySet, ref: source.Ref_Key });
    expect(result.isError).toBe(true);
    // MCP may keep an attempt ID in its failure journal. It cannot authorize a copy.
    expect(result.structuredContent?.payload).toBeUndefined();
    if (result.structuredContent?.operationId) {
      const second = await f.call("write.document.copy_document", {
        entitySet,
        ref: source.Ref_Key,
        confirm: true,
        operationId: result.structuredContent.operationId,
      });
      expect(second.isError).toBe(true);
    }
    expect(f.posts).toHaveLength(0);
  },
);
