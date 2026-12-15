import { expect, it, vi } from "vitest";
import { completePreview } from "../src/tools/readable-result.js";
import { readPreviewReferences } from "../src/tools/preview-references.js";
import { fake1C, id, BANK_ACC, baseStore, BUYER, type Row } from "./support/fake-1c.js";

const payout = "write.document.create_document";
const paymentSet = "Document_ПлатежноеПоручениеИсходящее";
const supplierBank = id(891);
const input = {
  entitySet: paymentSet,
  date: "2026-10-08",
  fields: {
    СуммаДокумента: 15000,
    Контрагент_Key: BUYER,
    СчетОрганизации_Key: BANK_ACC,
    СчетКонтрагента_Key: supplierBank,
  },
};
function payment(store = baseStore()) {
  store[paymentSet] = [];
  const cols = ["СчетОрганизации", "СчетКонтрагента", "Контрагент", "Организация"].map((name) => ({
    name,
    toType:
      name === "Контрагент"
        ? "Catalog_Контрагенты"
        : name === "Организация"
          ? "Catalog_Организации"
          : "Catalog_БанковскиеСчета",
    collection: false,
  }));
  return fake1C({
    store,
    honorSelect: true,
    entities: {
      [paymentSet]: {
        class: "document",
        properties: [
          ...cols.map((c) => ({ name: c.name + "_Key", type: "Edm.Guid" })),
          { name: "СуммаДокумента", type: "Edm.Decimal" },
          { name: "Date", type: "Edm.DateTime" },
        ],
        navigations: cols,
      },
    },
  });
}
it.each(["supplier", "supplier-account-number", "own-account-number", "same", "description", "order"])(
  "payout checks what was displayed %s",
  async (mode) => {
    const store = baseStore();
    const supplier = store.Catalog_Контрагенты!.find((r) => r.Ref_Key === BUYER)!;
    supplier.НаименованиеПолное = "SupplierOriginal";
    const account = {
      ...store.Catalog_БанковскиеСчета![0]!,
      Owner: BUYER,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      Ref_Key: supplierBank,
      Description: "Payment account",
      НомерСчета: "TEST-01",
    };
    store.Catalog_БанковскиеСчета!.push(account);
    const f = payment(store);
    const before = await f.call(payout, input);
    expect(before.isError, JSON.stringify(before.content)).toBeFalsy();
    expect(before.structuredContent!.view).toBeDefined();
    const id = before.structuredContent!.operationId;
    if (mode === "supplier") supplier.НаименованиеПолное = "SupplierChanged";
    if (mode === "description") account.Description = "Something else";
    if (mode === "supplier-account-number") account.НомерСчета = "TEST-02";
    if (mode === "own-account-number") store.Catalog_БанковскиеСчета![0]!.НомерСчета = "TEST-03";
    if (mode === "supplier" || mode.includes("account-number")) {
      const current = await f.call(payout, input);
      expect(current.structuredContent?.references).not.toEqual(before.structuredContent?.references);
      if (mode === "supplier") {
        expect(JSON.stringify(before.content)).toContain("SupplierOriginal");
        expect(JSON.stringify(current.content)).toContain("SupplierChanged");
        expect(JSON.stringify(current.content)).not.toContain("SupplierOriginal");
      }
      expect((await f.call(payout, { ...input, operationId: id })).isError).toBe(true);
    }
    const button = mode === "order" ? Object.fromEntries(Object.entries(input).reverse()) : input;
    const result = await f.call(payout, { ...button, confirm: true, operationId: id });
    if (mode === "same" || mode === "order") {
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      expect(f.posts).toHaveLength(1);
    } else
      expect(
        f.posts.map((p) => p.set),
        JSON.stringify(result.structuredContent),
      ).toEqual([]);
  },
);

it("payout supplier change through MCP SDK after name cache expires", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createServer } = await import("../src/mcp/server.js");
  const f = payment();
  const supplier = f.store.Catalog_Контрагенты!.find((row) => row.Ref_Key === BUYER)!;
  supplier.НаименованиеПолное = "BeforeSDK";
  f.store.Catalog_БанковскиеСчета!.push({
    ...f.store.Catalog_БанковскиеСчета![0]!,
    Ref_Key: supplierBank,
    Description: "Supplier account",
    НомерСчета: "TEST-02",
    Owner: BUYER,
    Owner_Type: "StandardODATA.Catalog_Контрагенты",
  });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "review", version: "1" });
  const server = createServer({
    db: () => f.conn,
    defaultName: "default",
    databases: () => [{ name: "default", isDefault: true }],
  } as never);
  await server.connect(s);
  await client.connect(c);
  const clock = vi.spyOn(Date, "now");
  try {
    const call = (values: Record<string, unknown>) =>
      client.callTool({ name: payout, arguments: { ...input, ...values } });
    const first = await call({ confirm: false });
    const operationId = (first.structuredContent as Row)?.operationId;
    expect(first.isError, JSON.stringify(first.content)).toBeFalsy();
    expect(JSON.stringify(first.content)).toContain("BeforeSDK");
    supplier.НаименованиеПолное = "AfterSDK";
    clock.mockReturnValue(Date.now() + 11 * 60_000);
    const current = await call({ confirm: false, operationId });
    expect(current.isError).toBe(true);
    const fresh = await call({ confirm: false });
    expect(JSON.stringify(fresh.content)).toContain("AfterSDK");
    expect(fresh.structuredContent).not.toEqual(first.structuredContent);
    const result = await call({ confirm: true, operationId });
    expect(
      f.posts.map((p) => p.set),
      JSON.stringify(result.structuredContent),
    ).toEqual([]);
  } finally {
    clock.mockRestore();
    await client.close();
    await server.close();
  }
});
it.each(["same", "name", "account", "owner", "bin"])(
  "KZ payment account under the same key %s",
  async (mode) => {
    const store = baseStore(),
      set = "Document_ПлатежноеПоручениеИсходящее";
    store[set] = [];
    const cp = store.Catalog_Контрагенты!.find((x) => x.Ref_Key === BUYER)!;
    const acc = {
      ...store.Catalog_БанковскиеСчета![0]!,
      Description: "Основной получателя",
      НомерСчета: "TEST-01",
      Owner: BUYER,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      Ref_Key: id(712),
    };
    store.Catalog_БанковскиеСчета!.push(acc);
    const nav = ["СчетОрганизации", "СчетКонтрагента", "Контрагент", "Организация"].map((name) => ({
      name,
      toType:
        name === "Контрагент"
          ? "Catalog_Контрагенты"
          : name === "Организация"
            ? "Catalog_Организации"
            : "Catalog_БанковскиеСчета",
      collection: false,
    }));
    const db = fake1C({
      store,
      honorSelect: true,
      entities: {
        [set]: {
          class: "document",
          properties: [
            ...nav.map((n) => ({ name: n.name + "_Key", type: "Edm.Guid" })),
            { name: "СуммаДокумента", type: "Edm.Decimal" },
            { name: "Date", type: "Edm.DateTime" },
          ],
          navigations: nav,
        },
      },
    });
    const name = "write.document.create_document",
      values = {
        entitySet: set,
        date: "2026-11-18",
        fields: {
          СуммаДокумента: 100,
          Контрагент_Key: BUYER,
          СчетОрганизации_Key: store.Catalog_БанковскиеСчета![0]!.Ref_Key,
          СчетКонтрагента_Key: acc.Ref_Key,
        },
      };
    const pre = await db.call(name, values);
    expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
    expect(JSON.stringify(pre.structuredContent?.view)).toContain(acc.Description);
    expect(pre.structuredContent?.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ref: BUYER, taxId: cp.ИдентификационныйКодЛичности }),
        expect.objectContaining({ ref: acc.Ref_Key, owner: BUYER, accountNumber: acc.НомерСчета }),
      ]),
    );
    if (mode === "account") acc.НомерСчета = "TEST-02";
    if (mode === "name") acc.Description = "Другое описание";
    if (mode === "owner") acc.Owner = id(713);
    if (mode === "bin") cp.ИдентификационныйКодЛичности = "9".repeat(12);
    const after = await db.call(name, {
      ...values,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    if (mode === "same") expect(after.isError, JSON.stringify(after.content)).toBeFalsy();
    else
      expect(
        db.posts.map((p) => p.set),
        JSON.stringify(after.structuredContent),
      ).toEqual([]);
  },
);

it("uses full reads once per preview and rejects inconsistent reads before approval", async () => {
  const f = payment();
  const set = "Catalog_Контрагенты";
  const supplier = f.store[set]!.find((r) => r.Ref_Key === BUYER)!;
  supplier.НаименованиеПолное = "Original";
  const read = () => f.conn.client.getEntity(set + "(guid'" + BUYER + "')?$format=json");
  const calls = vi.mocked(f.conn.client.request);
  const preview = (change: boolean) =>
    completePreview(f.conn, async () => {
      await read();
      const references = await readPreviewReferences(f.conn, new Map([[set, new Set([BUYER])]]));
      if (change) {
        supplier.НаименованиеПолное = "Changed";
        await read();
      }
      return {
        content: [],
        structuredContent: { dryRun: true, name: references.get(set + "/" + BUYER)?.name },
      };
    });
  calls.mockClear();
  expect((await preview(false)).structuredContent).toMatchObject({ name: "Original" });
  expect(calls).toHaveBeenCalledTimes(1);
  await expect(preview(true)).rejects.toThrow(/изменились/);
  expect((await preview(false)).structuredContent).toMatchObject({ name: "Changed" });
});
