import { describe, expect, it, vi } from "vitest";
import { baseStore, fake1C, BUYER, SERVICE_NAME, id, ORG, type Row } from "./support/fake-1c.js";
const batchKey = "test-run";
const date = "2026-10-08";

describe.each(["quick_invoice", "quick_sale"])("пачка %s", (suffix) => {
  const name = "write.sales." + suffix;
  const set =
    suffix === "quick_invoice" ? "Document_СчетНаОплатуПокупателю" : "Document_РеализацияТоваровУслуг";
  function fixture() {
    const store = baseStore();
    store[set] = [];
    const f = fake1C({ store, printOnCreate: false, honorSelect: true });
    const preview = async (price: number, key?: string) => {
      const input = {
        buyer: BUYER,
        date,
        lines: [{ name: SERVICE_NAME, quantity: 1, price, kind: "service" }],
        ...(key ? { batchKey: key } : {}),
      };
      const plan = await f.call(name, input);
      expect(plan.structuredContent?.ready, JSON.stringify(plan.content)).toBe(true);
      return { ...input, operationId: plan.structuredContent!.operationId, confirm: true };
    };
    return { f, store, preview };
  }
  it("десять карточек до первой записи, общий покупатель и день", async () => {
    const { f, preview } = fixture();
    const batch = [];
    for (let i = 0; i < 10; i++) batch.push(await preview(100 + Math.floor(i / 2), batchKey));
    for (const [index, button] of batch.entries()) {
      const receipt = await f.call(name, button);
      expect(receipt.structuredContent?.created, JSON.stringify(receipt.content)).toBe(true);
      expect(receipt.structuredContent?.possibleDuplicates).toEqual([]);
      const related = (receipt.structuredContent?.batchDocuments ?? []) as Row[];
      expect(related.map((row) => row.ref).sort()).toEqual(
        f.posts
          .slice(0, index)
          .map((p) => p.body.Ref_Key)
          .sort(),
      );
    }
    expect(f.posts).toHaveLength(10);
    expect((await f.call(name, batch[0]!)).structuredContent?.replayed).toBe(true);
    expect(f.posts).toHaveLength(10);
  }, 20000);
  it.each(["без ключа", "иная пачка", "вручную", "другая карточка", "подмена ключа"])(
    "требует нового согласия — %s",
    async (mode) => {
      const { f, store, preview } = fixture();
      const button = await preview(102, mode === "без ключа" ? undefined : batchKey);
      if (mode === "вручную") {
        store[set]!.push({
          Ref_Key: id(921),
          Number: "9",
          Date: date + "T12:01:01",
          Контрагент_Key: BUYER,
          Организация_Key: ORG,
          СуммаДокумента: 102,
          DeletionMark: false,
          Posted: false,
        });
      } else if (mode === "подмена ключа") button.batchKey = "second";
      else
        expect(
          (await f.call(name, await preview(101, mode === "иная пачка" ? "second" : undefined))).isError,
        ).toBeFalsy();
      const count = f.posts.length;
      expect((await f.call(name, button)).isError).toBe(true);
      expect(f.posts).toHaveLength(count);
    },
  );
  it.each(["итог и строки", "только строка", "добавлена таблица", "время", "пометка удаления"])(
    "возвращает в проверку документ пачки после изменения — %s",
    async (mode) => {
      const { f, store, preview } = fixture();
      const one = await preview(100, batchKey);
      const two = await preview(200, batchKey);
      expect((await f.call(name, one)).structuredContent?.created).toBe(true);
      const saved = store[set]![0]!;
      const line = (saved.Услуги as Row[])[0]!;
      if (mode === "итог и строки") {
        saved.СуммаДокумента = 200;
        line.Сумма = line.Цена = 200;
        const fresh = await f.call(name, { ...two, confirm: false, operationId: undefined });
        expect(fresh.structuredContent?.possibleDuplicates).toHaveLength(1);
      } else if (mode === "только строка") line.Количество = 2;
      else if (mode === "добавлена таблица") saved.Товары = [{ LineNumber: 1, Сумма: 200 }];
      else if (mode === "время")
        saved.Date = date + (String(saved.Date).endsWith("T23:59:59") ? "T12:00:00" : "T23:59:59");
      else saved.DeletionMark = true;
      const restarted = fake1C({ store, honorSelect: true, printOnCreate: false });
      restarted.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
      const result = await restarted.call(name, two);
      expect(result.isError, JSON.stringify(result.structuredContent)).toBe(true);
      expect(restarted.posts).toHaveLength(0);
    },
  );
  it("проверяет связь по постоянному журналу после перезапуска", async () => {
    const { f, store, preview } = fixture();
    const first = await preview(100, batchKey);
    const second = await preview(101, batchKey);
    await f.call(name, first);
    const next = fake1C({ store, printOnCreate: false });
    next.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
    const receipt = await next.call(name, second);
    expect(receipt.structuredContent?.batchDocuments).toEqual([
      expect.objectContaining({ ref: f.posts[0]!.body.Ref_Key, total: 100 }),
    ]);
    expect(next.posts).toHaveLength(1);
  });
  it("показанный документ пачки остаётся в предупреждении", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { f, preview } = fixture();
      const first = await preview(103, batchKey);
      await f.call(name, first);
      const second = await preview(103, batchKey);
      const receipt = await f.call(name, second);
      expect(receipt.structuredContent?.possibleDuplicates).toHaveLength(1);
      expect(receipt.structuredContent?.batchDocuments).toBeUndefined();
      expect(f.posts).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
