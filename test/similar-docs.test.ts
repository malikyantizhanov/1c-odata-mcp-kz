import { describe, expect, it, vi } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { baseStore, fake1C, id, KZT, ORG } from "./support/fake-1c.js";

/** similar-docs для массива: тот же ответ, что по одному, и столько же запросов к 1С, сколько для одного. */

type Row = Record<string, unknown>;

const SALES = "Document_РеализацияТоваровУслуг";
const LINES = `${SALES}_Товары`;
const PAY = "Document_ПлатежноеПоручениеИсходящее";
const SPLIT = `${PAY}_РасшифровкаПлатежа`;
const sales = "/v1/documents/sales/similar-docs";
const payments = "/v1/documents/payment-orders-outgoing/similar-docs";
const party = (n: number): string => id(9_000 + n);
const at = (minutes: number): string =>
  new Date(Date.UTC(2026, 5, 1) + minutes * 60_000).toISOString().slice(0, 19);

const props = (row: Row, tables: Record<string, string>) => ({
  properties: [
    ...Object.entries(row).map(([name, value]) => ({
      name,
      type:
        name === "Date"
          ? "Edm.DateTime"
          : name.endsWith("_Key")
            ? "Edm.Guid"
            : typeof value === "boolean"
              ? "Edm.Boolean"
              : typeof value === "number"
                ? "Edm.Double"
                : "Edm.String",
    })),
    ...Object.entries(tables).map(([name, set]) => ({
      name,
      type: `Collection(StandardODATA.${set}_RowType)`,
    })),
  ],
  navigations: [],
});

const sale = (n: number, buyer: string, minutes: number): Row => ({
  Ref_Key: id(n),
  Number: String(n),
  Date: at(minutes),
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: buyer,
  ВалютаДокумента_Key: KZT,
  ВидОперации: "ПродажаКомиссия",
  СуммаДокумента: 100 + n,
});

const payment = (n: number, buyer: string, minutes: number): Row => ({
  ...sale(n, buyer, minutes),
  СчетОрганизации_Key: id(77),
  ВидОперации: "ОплатаПоставщику",
  НазначениеПлатежа: "Оплата за сопровождение бухгалтерии",
  СуммаДокумента: 500,
});

/** Документы — новые первыми, как отдаёт 1С при $orderby=Date desc. */
function setup(docs: Row[], pays: Row[] = []) {
  const newest = (rows: Row[]) => [...rows].sort((a, b) => String(b.Date).localeCompare(String(a.Date)));
  const line = (doc: Row) => ({ Ref_Key: doc.Ref_Key, LineNumber: "1", Номенклатура_Key: id(55) });
  const split = (doc: Row) => ({ Ref_Key: doc.Ref_Key, LineNumber: "1", СуммаПлатежа: 500 });
  const f = fake1C({
    store: {
      ...baseStore(),
      [SALES]: newest(docs),
      [LINES]: docs.map(line),
      [PAY]: newest(pays),
      [SPLIT]: pays.map(split),
    },
    entities: {
      [SALES]: props(sale(1, party(1), 0), { Товары: LINES }),
      [LINES]: props(line({ Ref_Key: id(1) }), {}),
      [PAY]: props(payment(1, party(1), 0), { РасшифровкаПлатежа: SPLIT }),
      [SPLIT]: props(split({ Ref_Key: id(1) }), {}),
    } as never,
  });
  const reads = vi.spyOn(f.conn.client, "getCollection");
  const paths = () => reads.mock.calls.map(([path]) => decodeURIComponent(path));
  const send = async (path: string, ids?: unknown, query: Record<string, string> = {}) => {
    reads.mockClear();
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      ids === undefined ? { method: "GET", path, query } : { method: "POST", path, body: { ids } },
    );
    return { status: res.status, body: res.body as Row & { data: Row[]; notes: string[] } };
  };
  const example = (body: Row, ref: unknown) => (body.examples as Row[]).find((e) => e.id === ref);
  return { ...f, paths, send, example };
}

/** n покупателей: у каждого два прошлых документа и один новый (источник). */
function world(n: number) {
  const docs: Row[] = [];
  for (let b = 0; b < n; b++)
    docs.push(
      sale(1_000 + b, party(b), b),
      sale(2_000 + b, party(b), 5_000 + b),
      sale(3_000 + b, party(b), 10_000 + b),
    );
  return docs;
}

const similarIds = (item: Row): unknown[] =>
  ((item.similarDocuments ?? item.similarPayments) as Row[]).map((d) => d.id);

describe("similar-docs для массива документов", () => {
  it("для каждого документа — то же, что одиночный запрос, по порядку массива", async () => {
    const f = setup(world(12));
    const ids = Array.from({ length: 12 }, (_, b) => id(3_000 + b)).reverse();
    const many = await f.send(sales, ids);
    expect(many.status, JSON.stringify(many.body)).toBe(200);
    expect(many.body.data.map((d) => d.id)).toEqual(ids);
    for (const item of many.body.data) {
      const one = await f.send(`/v1/documents/sales/${String(item.id)}/similar-docs`);
      const full = one.body.similarDocuments as Row[];
      expect(similarIds(item)).toEqual(full.map((d) => d.id));
      for (const [i, d] of full.entries()) {
        const { similarity, matchReasons, differences, incomplete, ...doc } = d;
        const shown = (item.similarDocuments as Row[])[i]!;
        expect(shown).toMatchObject({ similarity, matchReasons });
        expect(shown.differences ?? null).toBe(differences);
        expect(shown.incomplete ?? []).toEqual(incomplete);
        // Образец в общем списке — тот же документ, без пустых полей.
        expect(f.example(many.body, d.id)).toEqual(
          Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== null)),
        );
      }
      expect(similarIds(item)).toHaveLength(2);
      expect((item.documentHistory as Row).status).toBe("found");
    }
    expect(f.posts).toHaveLength(0);
  });

  it("запросов к 1С столько же для одного, десяти и пятидесяти документов", async () => {
    const f = setup(world(50));
    const count = async (n: number) => {
      const res = await f.send(
        sales,
        Array.from({ length: n }, (_, b) => id(3_000 + b)),
      );
      expect(res.body.data.every((d) => similarIds(d).length === 2)).toBe(true);
      return f.paths().length;
    };
    const one = await count(1);
    expect(one).toBe(4); // источник и его строки, прошлые документы и их строки
    expect(await count(10)).toBe(one);
    // 100 прошлых и 50 исходных документов: отборы делятся только по длине адреса.
    expect(await count(50)).toBeLessThanOrEqual(one + 2);
  });

  it("активный покупатель не вытесняет редкого: выборка листается, пока у каждого не хватит примеров", async () => {
    const busy = Array.from({ length: 400 }, (_, i) => sale(4_000 + i, party(1), 20_000 + i));
    const rare = [sale(1, party(2), 10), sale(2, party(2), 20)];
    const f = setup([...busy, ...rare, sale(8_001, party(1), 90_000), sale(8_002, party(2), 90_001)]);
    const res = await f.send(sales, [id(8_001), id(8_002)]);
    const [first, second] = res.body.data;
    expect(similarIds(first!)).toHaveLength(10);
    expect((first!.documentHistory as { scope: Row }).scope).toMatchObject({ examined: 50, limited: true });
    expect(similarIds(second!)).toEqual([id(2), id(1)]);
    expect((second!.documentHistory as { scope: Row }).scope).toMatchObject({ examined: 2, limited: false });
    expect(f.paths().filter((p) => p.startsWith(`${SALES}?`) && p.includes("$orderby"))).toHaveLength(2);
  });

  it("платежи с разных счетов — одна выборка, у каждого свой счёт и только более ранние", async () => {
    const pays = Array.from({ length: 6 }, (_, i) => payment(6_000 + i, party(1), i * 100));
    pays.push({ ...payment(6_100, party(1), 50), СчетОрганизации_Key: id(78) });
    pays.push({ ...payment(6_101, party(1), 700), СчетОрганизации_Key: id(78) });
    const f = setup([], pays);
    const res = await f.send(payments, [id(6_005), id(6_001), id(6_000), id(6_101)]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [late, early, first, other] = res.body.data;
    expect(similarIds(late!)).toEqual([6_004, 6_003, 6_002, 6_001, 6_000].map(id));
    expect(similarIds(early!)).toEqual([id(6_000)]);
    expect(similarIds(first!)).toEqual([]);
    expect(similarIds(other!)).toEqual([id(6_100)]);
    // Пять разных образцов у трёх документов и один у четвёртого — каждый в ответе один раз.
    expect((res.body.examples as Row[]).map((e) => e.id).sort()).toEqual(
      [6_000, 6_001, 6_002, 6_003, 6_004, 6_100].map(id),
    );
    expect(f.paths().filter((p) => p.startsWith(`${PAY}?`))).toHaveLength(2);
  });

  it("общие оговорки — один раз в notes, неизвестный документ не мешает остальным", async () => {
    const f = setup(world(3));
    const res = await f.send(sales, [id(3_000), id(12_345), id(3_001)]);
    expect(res.body.data.map((d) => (d.error as Row | undefined)?.code)).toEqual([
      undefined,
      "object_not_found",
      undefined,
    ]);
    expect(res.body.notes.length).toBeGreaterThan(0);
    expect(new Set(res.body.notes).size).toBe(res.body.notes.length);
    expect(JSON.stringify(res.body.data)).not.toContain("limitations");
  });

  it("GET ?ids=a,b — тот же ответ; ошибки ввода названы", async () => {
    const f = setup(world(2));
    const query = { ids: `${id(3_000)}, ${id(3_001)}` };
    const get = await f.send(sales, undefined, query);
    const post = await f.send(sales, [id(3_000), id(3_001)]);
    expect(get.body.data).toEqual(post.body.data);
    expect((await f.send(sales, [])).body).toMatchObject({ status: 422 });
    expect((await f.send(sales, ["не ссылка"])).body).toMatchObject({ status: 422, field: "id" });
    expect(
      (
        await f.send(
          sales,
          Array.from({ length: 101 }, (_, i) => id(i + 1)),
        )
      ).body,
    ).toMatchObject({ status: 422, field: "ids" });
    expect((await f.send("/v1/catalogs/counterparties/similar-docs", [id(1)])).status).toBeGreaterThanOrEqual(
      400,
    );
    expect(f.posts).toHaveLength(0);
  });

  it("сбой прошлых документов — unavailable у каждого, а не ложное «не найдено»", async () => {
    const f = setup(world(3));
    const real = (Object.getPrototypeOf(f.conn.client) as typeof f.conn.client).getCollection.bind(
      f.conn.client,
    );
    vi.spyOn(f.conn.client, "getCollection").mockImplementation((path: string, ...rest) => {
      if (path.includes("$orderby")) return Promise.reject(new Error("таймаут"));
      return real(path, ...rest);
    });
    const res = await dispatch(
      { conn: f.conn, channel: "http" },
      { method: "POST", path: sales, body: { ids: [id(3_000), id(3_001)] } },
    );
    const body = res.body as { data: Row[] };
    expect(body.data.map((d) => (d.documentHistory as Row).status)).toEqual(["unavailable", "unavailable"]);
  });
});
