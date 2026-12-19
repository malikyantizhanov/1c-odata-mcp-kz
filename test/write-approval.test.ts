import { expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { baseStore, BUYER, CONTRACT, ORG, fake1C, id, type Row } from "./support/fake-1c.js";
import { parseBehavior } from "../src/config/env.js";

const invoice = "Document_СчетНаОплатуПокупателю";
const copy = "write.document.copy_document";
const sourceRef = id(780);
const args = { entitySet: invoice, ref: sourceRef };

function source() {
  const store = baseStore();
  store[invoice] = [
    {
      Ref_Key: sourceRef,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      Number: "00328",
      Posted: false,
      СуммаДокумента: 400,
      Комментарий: "old",
      DataVersion: "AAAAAAAAAAA=",
    },
  ];
  return fake1C({ store });
}
it.each(["contract", "contract-owner", "original", "unchanged"])("copy revalidates %s", async (mode) => {
  const f = source();
  const plan = await f.call(copy, args);
  const shown = plan.structuredContent!.payload as Row;
  expect(shown.ДоговорКонтрагента_Key, JSON.stringify(plan.content)).toBe(CONTRACT);
  const contract = f.store.Catalog_ДоговорыКонтрагентов![0]!;
  if (mode === "contract") contract.DeletionMark = true;
  if (mode === "contract-owner") contract.Owner_Key = id(998);
  if (mode === "original") f.store[invoice]![0]!.Комментарий = "new";
  const result = await f.call(copy, {
    ...args,
    operationId: plan.structuredContent!.operationId,
    confirm: true,
  });
  if (mode === "unchanged") {
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(f.posts[0]!.body).toMatchObject(shown);
    return;
  }
  const fresh = await f.call(copy, args);
  expect(fresh.isError, JSON.stringify(fresh.content)).toBeFalsy();
  if (mode !== "original")
    expect(fresh.structuredContent!.payload).not.toMatchObject({ ДоговорКонтрагента_Key: CONTRACT });
  expect(
    f.posts.map((p) => p.body.ДоговорКонтрагента_Key),
    JSON.stringify(result.structuredContent),
  ).toEqual([]);
});

it.each(["with-ID", "without-ID", "strict-without-ID", "retry"])("header edit %s", async (mode) => {
  const f = source();
  const tool = "write.document.update_document";
  f.conn.behavior.legacyEditConfirm = parseBehavior(
    mode === "strict-without-ID" ? { ODATA_LEGACY_EDIT_CONFIRM: "false" } : {},
  ).behavior.legacyEditConfirm;
  const input = { ...args, fields: { Комментарий: "approved" } };
  const before = await f.call(tool, input);
  expect(before.isError, JSON.stringify(before.content)).toBeFalsy();
  const operationId = before.structuredContent!.operationId;
  const row = f.store[invoice]![0]!;
  row.Комментарий = "newer";
  row.DataVersion = "AAAAAAAAAAE=";
  const confirm = () =>
    f.call(tool, { ...input, ...(mode === "with-ID" ? { operationId } : {}), confirm: true });
  const result = await confirm();
  expect(result.isError).toBe(true);
  if (mode === "retry") expect((await confirm()).isError).toBe(true);
  expect(f.patches).toHaveLength(0);
  expect(row.Комментарий).toBe("newer");
});

it.each(["implicit", "prepared", "concurrent"])("протокол C выполняет PATCH один раз (%s)", async (mode) => {
  const f = source(),
    tool = "write.document.update_document";
  const input = { ...args, fields: { Комментарий: "approved" } };
  const prepared =
    mode === "prepared" ? (await f.call(tool, input)).structuredContent?.operationId : undefined;
  const other = fake1C({ store: f.store });
  other.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
  const confirm = (worker: typeof f) => worker.call(tool, { ...input, confirm: true });
  const [first, again] =
    mode === "concurrent"
      ? await Promise.all([confirm(f), confirm(other)])
      : [await confirm(f), await confirm(other)];
  expect(f.patches.length + other.patches.length).toBe(1);
  expect(first.structuredContent?.operationId).toBeTruthy();
  if (prepared) expect(first.structuredContent?.operationId).toBe(prepared);
  expect(again.structuredContent?.operationId).toBe(first.structuredContent?.operationId);
  if (mode !== "concurrent") expect(again.structuredContent?.replayed).toBe(true);
});

it.each(["strict", "legacy", "lost"])("PATCH returns a different field at version +1, %s", async (mode) => {
  const f = source();
  f.conn.behavior.legacyEditConfirm = mode === "legacy";
  const tool = "write.document.update_document";
  const input = { ...args, fields: { Комментарий: "approved" } };
  const plan = await f.call(tool, input);
  expect(plan.isError).toBeFalsy();
  const request = vi.mocked(f.conn.client.request);
  const send = request.getMockImplementation()!;
  const row = f.store[invoice]![0]!;
  request.mockImplementation(async (...req) => {
    const result = await send(...req);
    if (req[1] === "PATCH") {
      // A handler in 1C replaced the submitted field within the very same write.
      row.Комментарий = "different";
      if (mode === "lost") throw new ODataError({ kind: "timeout", message: "lost" });
      return { ...row };
    }
    return result;
  });
  const r = await f.call(tool, {
    ...input,
    confirm: true,
    ...(mode === "legacy" ? {} : { operationId: plan.structuredContent!.operationId }),
  });
  expect(f.patches).toHaveLength(1);
  expect(row).toMatchObject({ Комментарий: "different", DataVersion: "AAAAAAAAAAE=" });
  expect(r.isError, JSON.stringify(r.structuredContent)).toBe(true);
  if (mode !== "lost")
    expect(r.structuredContent).toMatchObject({
      outcome: "applied",
      differingFields: ["Комментарий"],
      unknown: true,
    });
});
it.each(["bik", "owner", "main", "same"])("bank before confirm %s", async (mode) => {
  const store = baseStore();
  const bank = store.Catalog_Банки![0]!;
  bank.IsFolder = false;
  const owner = store.Catalog_Контрагенты![0]!;
  owner.ОсновнойБанковскийСчет_Key = id(400);
  const f = fake1C({ store });
  const tool = "write.counterparty.create_bank_account";
  const input = { ownerRef: BUYER, accountNumber: "TEST-01", bik: bank.БИК, makeMain: true };
  const plan = await f.call(tool, input);
  expect(plan.isError, JSON.stringify(plan.content)).toBeFalsy();
  if (mode === "bik") bank.Ref_Key = id(966);
  if (mode === "main") owner.ОсновнойБанковскийСчет_Key = id(401);
  if (mode === "owner") owner.DeletionMark = true;
  if (mode === "main" || mode === "owner") owner.DataVersion = "AAAAAAAAAAE=";
  const result = await f.call(tool, {
    ...input,
    operationId: plan.structuredContent!.operationId,
    confirm: true,
  });
  if (mode === "same") {
    expect(result.structuredContent?.setAsMain, JSON.stringify(result.content)).toBe(true);
    expect(f.patches).toHaveLength(1);
  } else {
    expect(f.patches, JSON.stringify(result.structuredContent)).toHaveLength(0);
    expect(f.posts).toHaveLength(0);
  }
});

it.each(["response", "short", "lost", "unchanged"])(
  "makeMain if 1C persisted another owner, %s",
  async (mode) => {
    const store = baseStore();
    const bank = store.Catalog_Банки![0]!;
    bank.IsFolder = false;
    const owner = store.Catalog_Контрагенты![0]!;
    owner.ОсновнойБанковскийСчет_Key = id(400);
    const other = id(995);
    store.Catalog_Контрагенты!.push({ ...owner, Ref_Key: other, Description: "Другой контрагент" });
    const f = fake1C({ store });
    const tool = "write.counterparty.create_bank_account";
    const input = { ownerRef: BUYER, accountNumber: "TEST-02", bik: bank.БИК, makeMain: true };
    const plan = await f.call(tool, input);
    expect(plan.isError).toBeFalsy();
    const request = vi.mocked(f.conn.client.request);
    const send = request.getMockImplementation()!;
    request.mockImplementation(async (...req) => {
      const result = await send(...req);
      if (req[1] === "POST" && mode !== "unchanged") {
        const saved = store.Catalog_БанковскиеСчета!.at(-1)!;
        saved.Owner = other;
        if (mode === "lost") throw new ODataError({ kind: "timeout", message: "response lost" });
        if (mode === "short") return { Ref_Key: saved.Ref_Key };
        return { ...saved };
      }
      return result;
    });
    const r = await f.call(tool, {
      ...input,
      confirm: true,
      operationId: plan.structuredContent!.operationId,
    });
    expect(f.posts).toHaveLength(1);
    const actual = store.Catalog_БанковскиеСчета!.at(-1)!;
    expect(actual.Owner).toBe(mode === "unchanged" ? BUYER : other);
    if (mode === "unchanged") {
      expect(owner.ОсновнойБанковскийСчет_Key).toBe(actual.Ref_Key);
      expect(r.isError).toBeFalsy();
    } else {
      expect(owner.ОсновнойБанковскийСчет_Key, JSON.stringify(r.structuredContent)).toBe(id(400));
      expect(f.patches).toHaveLength(0);
      expect(r.isError).toBe(true);
    }
  },
);

const esfRef = id(604),
  invoiceRef = id(605);
const link = "write.esf.link_invoice";
function esfFixture() {
  const common = {
    Date: "2026-10-07T00:00:00",
    DeletionMark: false,
    Posted: true,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    СуммаДокумента: 100,
    DataVersion: "AAAAAAAAAAA=",
  };
  return fake1C({
    store: {
      Document_ЭСФ: [
        {
          ...common,
          Ref_Key: esfRef,
          Number: "000007",
          Направление: "Входящий",
          Статус: "Доставленный",
          Состояние: "ПринятОтПоставщика",
          РегистрационныйНомер: "ESF-1-20261007-1",
          СчетФактура: "",
          СчетФактура_Type: "StandardODATA.Undefined",
        },
      ],
      Document_СчетФактураПолученный: [{ ...common, Ref_Key: invoiceRef, Number: "000006" }],
      Document_СчетФактураВыданный: [],
      Catalog_ДоговорыКонтрагентов: [],
      InformationRegister_АктуальныеЭСФ: [],
      InformationRegister_ИсторияЭСФ: [],
      InformationRegister_ОчередьОтправкиЭСФ: [],
      InformationRegister_АктуальныеЭСФПоПервичнымДокументам: [],
    },
  });
}
it.each([
  "other-sum",
  "other-number",
  "unposted-invoice",
  "other-party",
  "other-ESF",
  "no-ID",
  "changed-repost",
  "same",
])("strict ESF link checks %s", async (mode) => {
  const f = esfFixture();
  f.conn.behavior.legacyEditConfirm = false;
  const input = { esfRef, invoiceRef, repost: true };
  const before = await f.call(link, input);
  expect(before.isError, JSON.stringify(before.content)).toBeFalsy();
  const inv = f.store.Document_СчетФактураПолученный![0]!;
  const esf = f.store.Document_ЭСФ![0]!;
  if (mode === "other-sum") inv.СуммаДокумента = 250;
  if (mode === "other-number") inv.Number = "000099";
  if (mode === "unposted-invoice") inv.Posted = false;
  if (mode === "other-party") inv.Контрагент_Key = id(501);
  if (mode === "other-ESF" || mode === "changed-repost") esf.DataVersion = "AAAAAAAAAAE=";
  if (mode === "changed-repost") esf.Posted = false;
  if (["other-sum", "other-number", "unposted-invoice", "other-party"].includes(mode))
    inv.DataVersion = "AAAAAAAAAAE=";
  if (["other-sum", "other-number", "unposted-invoice"].includes(mode)) {
    const now = await f.call(link, input);
    expect(now.isError).toBeFalsy();
    const visible = (r: Row) => [r.checks, r.changes, r.warnings];
    expect(visible(now.structuredContent!)).not.toEqual(visible(before.structuredContent!));
  }
  const result = await f.call(link, {
    ...input,
    repost: mode !== "changed-repost",
    confirm: true,
    ...(mode === "no-ID" ? {} : { operationId: before.structuredContent!.operationId }),
  });
  if (mode === "same") {
    expect(result.structuredContent?.verified, JSON.stringify(result.content)).toBe(true);
    expect(f.actions).toHaveLength(2);
  } else {
    expect([...f.actions, ...f.patches.map((p) => p.set)], JSON.stringify(result.structuredContent)).toEqual(
      [],
    );
    expect(result.isError).toBe(true);
  }
});

it("не затирает смену основного счёта во время POST", async () => {
  const f = fake1C();
  const owner = f.store.Catalog_Контрагенты![0]!;
  const bank = f.store.Catalog_Банки![0]!;
  bank.IsFolder = false;
  const tool = "write.counterparty.create_bank_account";
  const input = { ownerRef: BUYER, accountNumber: "TEST-04", bik: bank.БИК, makeMain: true };
  const plan = await f.call(tool, input);
  const request = vi.mocked(f.conn.client.request),
    run = request.getMockImplementation()!;
  request.mockImplementation(async (...args) => {
    const out = await run(...args);
    if (args[1] === "POST") owner.ОсновнойБанковскийСчет_Key = id(404);
    return out;
  });
  const result = await f.call(tool, {
    ...input,
    operationId: plan.structuredContent!.operationId,
    confirm: true,
  });
  expect(f.posts).toHaveLength(1);
  expect(f.patches).toHaveLength(0);
  expect(owner.ОсновнойБанковскийСчет_Key).toBe(id(404));
  expect(result.structuredContent).toMatchObject({
    unknown: true,
    incomplete: true,
    savedRef: f.posts[0]!.body.Ref_Key,
  });
});

it("после таймаута повторный POST тоже требует прежних реквизитов владельца", async () => {
  const f = fake1C();
  const bank = f.store.Catalog_Банки![0]!;
  bank.IsFolder = false;
  const tool = "write.counterparty.create_bank_account";
  const input = { ownerRef: BUYER, accountNumber: "TEST-05", bik: bank.БИК, makeMain: true };
  const plan = await f.call(tool, input);
  const confirm = () =>
    f.call(tool, { ...input, operationId: plan.structuredContent!.operationId, confirm: true });
  f.failOn(() => new ODataError({ kind: "timeout", message: "lost" }));
  expect((await confirm()).structuredContent?.unknown).toBe(true);
  f.failOn(() => undefined);
  f.store.Catalog_Контрагенты![0]!.ОсновнойБанковскийСчет_Key = id(409);
  expect((await confirm()).structuredContent).toMatchObject({
    unknown: true,
    operationId: plan.structuredContent!.operationId,
  });
  expect(f.posts).toHaveLength(0);
  expect(f.patches).toHaveLength(0);
});
