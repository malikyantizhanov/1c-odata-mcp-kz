import { describe, expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { dispatch } from "../src/rest/router.js";
import { baseStore, fake1C, id, ORG } from "./support/fake-1c.js";

/** POST /v1/read: много списков целиком за один вызов, без страниц и без запроса на каждый объект. */

type Row = Record<string, unknown>;
const PAY = "Document_ПлатежноеПоручениеИсходящее";
const PARTIES = "Catalog_Контрагенты";

const pay = (n: number, day: string, deleted = false): Row => ({
  Ref_Key: id(n),
  Number: String(n),
  Date: `${day}T10:00:00`,
  DeletionMark: deleted,
  Организация_Key: ORG,
  Контрагент_Key: id(5_000 + (n % 700)),
  СуммаДокумента: n,
  РасшифровкаПлатежа: [{ Ref_Key: id(n), LineNumber: "1", СуммаПлатежа: n }],
  "Организация@navigationLinkUrl": "x",
});
const props = (row: Row) => ({
  properties: Object.entries(row)
    .filter(([name]) => !name.includes("@"))
    .map(([name, v]) => ({
      name,
      type:
        name === "Date"
          ? "Edm.DateTime"
          : name.endsWith("_Key")
            ? "Edm.Guid"
            : Array.isArray(v)
              ? `Collection(StandardODATA.${PAY}_${name}_RowType)`
              : typeof v === "boolean"
                ? "Edm.Boolean"
                : typeof v === "number"
                  ? "Edm.Double"
                  : "Edm.String",
    })),
  navigations: [],
});

function setup(
  pays: Row[] = [
    pay(1, "2026-11-30"),
    pay(2, "2026-12-01"),
    pay(3, "2026-12-31"),
    pay(4, "2026-12-05", true),
  ],
) {
  const f = fake1C({
    store: { ...baseStore(), [PAY]: pays },
    entities: { [PAY]: props(pay(1, "2026-12-01")) } as never,
  });
  const calls = vi.spyOn(f.conn.client, "getCollection");
  const read = async (reads: unknown, channel: "http" | "gateway" = "http") => {
    calls.mockClear();
    const res = await dispatch(
      { conn: f.conn, channel },
      { method: "POST", path: "/v1/read", body: { reads } },
    );
    return {
      status: res.status,
      body: res.body as {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        data: Record<string, any>;
        code?: string;
        param?: string;
      },
    };
  };
  return { ...f, calls, read };
}

describe("POST /v1/read", () => {
  it("читает несколько списков целиком: по одному запросу на список, документы — с таблицами", async () => {
    const f = setup();
    const { status, body } = await f.read([
      { key: "pays", entity: PAY, where: { Организация_Key: ORG }, from: "2026-12-01", to: "2026-12-31" },
      { key: "parties", entity: PARTIES, select: ["Ref_Key", "Description", "НетТакогоПоля"] },
    ]);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.data.pays.rows.map((r: Row) => r.Number)).toEqual(["2", "3"]);
    expect(body.data.pays).toMatchObject({ count: 2, complete: true });
    expect(body.data.pays.rows[0].РасшифровкаПлатежа).toEqual([{ LineNumber: "1", СуммаПлатежа: 2 }]);
    expect(Object.keys(body.data.pays.rows[0]).some((k) => k.includes("@"))).toBe(false);
    expect(body.data.parties).toMatchObject({ complete: true, missingFields: ["НетТакогоПоля"] });
    expect(f.calls).toHaveBeenCalledTimes(2);
  });

  it("сотни ссылок — несколько запросов, а не запрос на каждую; строки не теряются и не повторяются", async () => {
    const f = setup(Array.from({ length: 700 }, (_, n) => pay(n, "2026-12-02")));
    const { body } = await f.read([
      {
        key: "pays",
        entity: PAY,
        where: { Контрагент_Key: Array.from({ length: 700 }, (_, n) => id(5_000 + n)) },
      },
    ]);
    expect(new Set(body.data.pays.rows.map((r: Row) => r.Ref_Key)).size).toBe(700);
    expect(body.data.pays.count).toBe(700);
    expect(f.calls.mock.calls.length).toBeLessThan(15);
  });

  it("последние N — только с сортировкой; неполный список помечен", async () => {
    const f = setup();
    const last = await f.read([{ key: "p", entity: PAY, sort: "-Date", top: 1, includeDeleted: true }]);
    expect(last.body.data.p).toMatchObject({ count: 1, complete: false });
    // Порядок даёт сама 1С: проверяем, что он запрошен.
    expect(decodeURIComponent(f.calls.mock.calls[0]![0])).toContain("$orderby=Date desc&$top=1");
    expect((await f.read([{ key: "p", entity: PAY, top: 1 }])).status).toBe(422);
  });

  it("сбой одного списка не отменяет остальные и не выдаётся за пустой", async () => {
    const f = setup();
    const { body } = await f.read([
      { key: "none", entity: "Document_НетТакого" },
      { key: "ok", entity: PARTIES },
    ]);
    expect(body.data.none.error.code).toBe("object_not_published");
    expect(body.data.none.rows).toBeUndefined();
    expect(body.data.ok.complete).toBe(true);
    f.calls.mockRejectedValueOnce(new ODataError("1С не ответила", { kind: "timeout" } as never));
    const broken = await f.read([{ key: "p", entity: PAY }]);
    expect(broken.body.data.p.error).toBeTruthy();
  });

  it("пустой массив значений — пустой список без запроса к 1С", async () => {
    const f = setup();
    const { body } = await f.read([{ key: "p", entity: PAY, where: { Контрагент_Key: [] } }]);
    expect(body.data.p).toMatchObject({ rows: [], count: 0, complete: true });
    expect(f.calls).not.toHaveBeenCalled();
  });

  it.each([
    [[{ key: "p", entity: PAY, where: { НетПоля: "1" } }], "reads.p.where"],
    [
      [{ key: "p", entity: PAY, where: { Организация_Key: "x' or 1 eq 1" } }],
      "reads.p.where.Организация_Key",
    ],
    [[{ key: "p", entity: PAY, from: "01.12.2026" }], "reads[0].from"],
    [
      [
        { key: "p", entity: PAY },
        { key: "p", entity: PAY },
      ],
      "reads[1].key",
    ],
    [[{ key: "p", entity: PAY, filter: "1 eq 1" }], "reads[0].filter"],
    [[], "reads"],
  ])("ошибочный запрос отклоняется с именем поля: %#", async (reads, param) => {
    const f = setup();
    const res = await f.read(reads);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain(param);
    expect(f.calls).not.toHaveBeenCalled();
  });

  it("модели недоступно", async () => {
    expect((await setup().read([{ key: "p", entity: PAY }], "gateway")).status).toBe(404);
  });
});
