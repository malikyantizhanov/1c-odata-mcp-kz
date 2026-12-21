/** Синтетические документы по номеру. Увидеть различия до чтения одной карточки. */
import { describe, expect, it } from "vitest";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";

const kinds = [
  ["payment-orders-outgoing", "Document_ПлатежноеПоручениеИсходящее"],
  ["payment-orders-incoming", "Document_ПлатежноеПоручениеВходящее"],
  ["bank-payments", "Document_ПлатежныйОрдерСписаниеДенежныхСредств"],
  ["bank-receipts", "Document_ПлатежныйОрдерПоступлениеДенежныхСредств"],
] as const;
const primary = id(250);
const secondary = id(251);
const another = id(252);
const payment = (i: number, operation: string, destination: string, extra: Row = {}) => ({
  Ref_Key: id(400 + i),
  Number: "ПБ-000871",
  Date: 2026 - i + "-06-18T09:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  ВидОперации: operation,
  НазначениеПлатежа: "Тестовое основание " + i,
  СчетОрганизации_Key: primary,
  СчетКонтрагента_Key: destination,
  СуммаДокумента: 1250 + i,
  НомерВходящегоДокумента: "00747",
  ДатаВходящегоДокумента: 2026 - i + "-06-17T11:10:00",
  РасшифровкаПлатежа: [{ Сумма: 1250 + i }],
  ...extra,
});
function setup(resource: string, set: string, rows: Row[]) {
  const store = baseStore();
  store[set] = rows;
  const f = fake1C({ store, honorSelect: true, readOnly: true });
  async function read(query: Row) {
    const response = await f.call("onec.request", {
      method: "GET",
      path: "/v1/documents/" + resource,
      query: { organization: ORG, ...query },
    });
    const envelope = response.structuredContent as {
      status: number;
      body: {
        data: Array<{ id: string; number: string; date: string; attributes?: Row; tables?: unknown }>;
        page: { complete: boolean; nextCursor?: string };
      };
    };
    expect(envelope.status, JSON.stringify(envelope)).toBe(200);
    const chunk = response.content[0];
    if (chunk?.type !== "text") throw new Error("missing model text");
    const visible = JSON.parse(chunk.text.replace(/^HTTP 200\n/, ""));
    expect(visible.data ?? visible.body.data).toEqual(envelope.body.data);
    expect(f.actions).toEqual([]);
    expect(f.patches).toEqual([]);
    expect(f.posts).toEqual([]);
    return envelope.body;
  }
  return { f, read };
}

describe.each(kinds)("%s numbered payments", (resource, set) => {
  const incoming = resource === "payment-orders-incoming" || resource === "bank-receipts";
  const operation = incoming ? "ОплатаПокупателя" : "ПереводНаДругойСчет";
  const other = incoming ? "ВозвратДенежныхСредствПоставщиком" : "ОплатаПоставщику";
  it("exposes both accounts and purpose for each active candidate without silently choosing one", async () => {
    const { read, f } = setup(resource, set, [
      payment(0, operation, secondary),
      payment(1, other, another),
      payment(2, operation, another),
      payment(3, operation, secondary, { DeletionMark: true }),
      payment(4, operation, another, { Организация_Key: id(812) }),
      payment(5, operation, another, { Number: "ПБ-008711", НомерВходящегоДокумента: "747" }),
    ]);
    const got = await read({ number: "871" });
    expect(got.data).toHaveLength(3);
    for (const i of [0, 1, 2]) {
      const d = got.data.find((row) => row.id === id(400 + i));
      expect(d).toMatchObject({
        number: "ПБ-000871",
        date: 2026 - i + "-06-18T09:00:00",
        attributes: {
          ВидОперации: i === 1 ? other : operation,
          НазначениеПлатежа: "Тестовое основание " + i,
          СчетОрганизации_Key: primary,
          СчетКонтрагента_Key: i === 0 ? secondary : another,
        },
      });
      expect(d?.tables).toBeUndefined();
    }
    // Number triggers a distinct totals scan. Only the list should fetch the extra attributes.
    const reads = f.gets.filter((path) => path.startsWith(set + "?"));
    expect(reads.filter((path) => decodeURIComponent(path).includes("СчетКонтрагента_Key"))).toHaveLength(1);
    expect(got).toMatchObject({ totals: { count: 3, complete: true } });
    expect(f.gets.some((path) => path.startsWith(set + "("))).toBe(false);
    const filtered = await read({ number: "871", operationKind: operation, purpose: "основание 2" });
    expect(filtered.data.map((d) => d.id)).toEqual([id(402)]);
    const bank = await read({ incomingNumber: "00747", incomingDate: "2026-06-17" });
    expect(bank.data.map((d) => d.id)).toEqual([id(400)]);
    expect(bank.data[0]?.attributes).toMatchObject({
      ВидОперации: operation,
      СчетКонтрагента_Key: secondary,
    });
  });
  it("preserves cursor paging and alternate published account names", async () => {
    const docs = [0, 1].map((i) => {
      const row: Row = payment(i, operation, secondary);
      delete row.СчетОрганизации_Key;
      delete row.СчетКонтрагента_Key;
      row.БанковскийСчетОрганизации_Key = primary;
      row.БанковскийСчетКонтрагента_Key = i ? secondary : another;
      return row;
    });
    const { read } = setup(resource, set, docs);
    const first = await read({ numbers: "871,880", limit: 1 });
    expect(first.page.complete).toBe(false);
    const second = await read({ numbers: "871,880", limit: 1, cursor: first.page.nextCursor });
    expect(second.page.complete).toBe(true);
    const rows = [...first.data, ...second.data];
    expect(new Set(rows.map((d) => d.id))).toEqual(new Set([id(400), id(401)]));
    for (const d of rows)
      expect(d.attributes).toMatchObject({
        БанковскийСчетОрганизации_Key: primary,
        БанковскийСчетКонтрагента_Key: d.id === id(401) ? secondary : another,
      });
  });
  it("keeps broad reads and explicit fields compact, omits unavailable properties", async () => {
    const { read } = setup(resource, set, [payment(0, operation, another)]);
    for (const request of [{}, { number: "871", fields: "Number" }]) {
      const { data } = await read(request);
      expect(data[0]?.attributes?.ВидОперации).toBeUndefined();
      expect(data[0]?.attributes?.СчетКонтрагента_Key).toBeUndefined();
    }
    const bare = {
      Ref_Key: id(10),
      Number: "89",
      Date: "2027-05-01T00:00:00",
      DeletionMark: false,
      Организация_Key: ORG,
    };
    const sparse = setup(resource, set, [bare]);
    expect((await sparse.read({ number: "89" })).data[0]?.id).toBe(id(10));
    expect(sparse.f.gets.join(" ")).not.toContain("СчетКонтрагента");
  });
});
