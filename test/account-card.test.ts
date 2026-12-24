import { describe, it, expect } from "vitest";
import type { Connection } from "../src/context.js";
import { ODataError } from "../src/odata/errors.js";
import { accountCard } from "../src/tools/account-card.js";

const REG = "AccountingRegister_Типовой";
const CHART = "ChartOfAccounts_Типовой";
const A1030 = "00000000-0000-0000-0000-000000001030";
const A1010 = "00000000-0000-0000-0000-000000001010";
const KASPI = "b7b719ee-a0b1-11ef-aee9-18c04dc17c0c";
const HALYK = "7e5c0c27-a0c7-11ef-aee9-18c04dc17c0c";
const ORG = "a3e17720-0000-0000-0000-000000000001";

function fakeConn(records: Array<Record<string, unknown>>, balances: unknown[] | Error = []) {
  const paths: string[] = [];
  const client = {
    async getCollection(path: string): Promise<{ value: unknown[] }> {
      paths.push(decodeURIComponent(path));
      if (path.startsWith(CHART))
        return { value: [{ Ref_Key: A1030, Code: "1030", Description: "Деньги на счетах" }] };
      if (path.includes("/Balance")) {
        if (balances instanceof Error) throw balances;
        return { value: /\$skip=[1-9]/.test(path) ? [] : balances };
      }
      const skip = Number(/\$skip=(\d+)/.exec(path)?.[1] ?? 0);
      return { value: skip ? [] : records };
    },
  };
  const conn = {
    client,
    behavior: { analyticsMaxRows: 100000, pageSize: 500, maxRows: 1000 },
    available: async () => new Set([REG, CHART]),
  } as unknown as Connection;
  return { conn, paths };
}

const rec = (
  recorder: string,
  period: string,
  sum: number,
  side: { dr?: [string, string]; cr?: [string, string] },
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  Recorder: recorder,
  Recorder_Type: "StandardODATA.Document_СписаниеСРасчетногоСчета",
  Period: period,
  Active: true,
  Организация_Key: ORG,
  Сумма: sum,
  AccountDr_Key: side.dr?.[0] ?? A1010,
  ExtDimensionDr1: side.dr?.[1] ?? "",
  AccountCr_Key: side.cr?.[0] ?? A1010,
  ExtDimensionCr1: side.cr?.[1] ?? "",
  ...extra,
});

describe("accountCard", () => {
  it("остаток отбора на начало и конец: выплата на оборот не закрывает весь долг", async () => {
    const PETROV = "11111111-0000-0000-0000-000000000001";
    const OTHER = "11111111-0000-0000-0000-000000000002";
    const { conn, paths } = fakeConn(
      [
        rec("a1", "2026-08-31T10:00:00", 301173, { cr: [A1030, PETROV] }),
        rec("a1", "2026-08-31T10:00:00", 49668, { dr: [A1030, PETROV] }),
        rec("p1", "2026-08-17T10:00:00", 100000, { dr: [A1030, PETROV] }),
        rec("p2", "2026-09-11T10:00:00", 71375, { dr: [A1030, PETROV] }),
      ],
      [
        { Account_Key: A1030, ExtDimension1: PETROV, СуммаBalanceDr: 0, СуммаBalanceCr: 80130 },
        { Account_Key: A1030, ExtDimension1: OTHER, СуммаBalanceDr: 500, СуммаBalanceCr: 0 },
      ],
    );
    const p = { account: "3350", from: "2026-08-01", to: "2026-12-24", limit: 20, org: ORG };
    const card = await accountCard(conn, { ...p, subconto: PETROV });
    expect(card.opening).toEqual({ side: "debit", amount: 0 });
    expect(card.closing).toEqual({ side: "credit", amount: 80130 });
    expect(card.lastBySubconto[0]).toMatchObject({
      subconto: PETROV,
      closing: { side: "credit", amount: 80130 },
    });
    expect((await accountCard(conn, p)).closing).toEqual({ side: "credit", amount: 79630 });
    expect(paths.some((x) => x.includes("Balance(Period=datetime'2026-12-25T00:00:00')"))).toBe(true);
  });

  it("остаток не прочитался — карточка без него, а не с нулём", async () => {
    const { conn } = fakeConn(
      [rec("d1", "2026-10-20T10:00:00", 5, { cr: [A1030, KASPI] })],
      new Error("нет таблицы"),
    );
    const card = await accountCard(conn, { account: "1030", from: "2026-10-01", to: "2026-11-13", limit: 5 });
    expect(card.rows).toHaveLength(1);
    expect(card).not.toHaveProperty("closing");
    expect(card.lastBySubconto[0]).not.toHaveProperty("closing");
  });

  it("последняя операция по банковскому счёту: отбор по субконто, по документам, новые первыми", async () => {
    const { conn, paths } = fakeConn([
      rec("d1", "2026-10-20T10:00:00", 50000, { cr: [A1030, KASPI] }, { Содержание: "Оплата поставщику" }),
      rec("d2", "2026-11-03T12:00:00", 1950, { cr: [A1030, KASPI] }, { Содержание: "Комиссия банка" }),
      rec("d3", "2026-11-10T09:00:00", 700000, { dr: [A1030, HALYK] }), // другой счёт — не наш
      rec("d4", "2026-11-01T09:00:00", 120000, { dr: [A1030, KASPI] }),
      rec("d5", "2026-11-05T09:00:00", 999, { cr: [A1030, KASPI] }, { Active: false }), // неактивная запись
      rec(
        "d6",
        "2026-11-12T09:00:00",
        5,
        { cr: [A1030, KASPI] },
        { Организация_Key: "ffffffff-0000-0000-0000-000000000000" },
      ),
    ]);
    const card = await accountCard(conn, {
      account: "1030",
      from: "2026-10-01",
      to: "2026-11-13",
      limit: 20,
      org: ORG,
      subconto: KASPI,
    });
    expect(card.lastDate).toBe("2026-11-03");
    expect(card.rows.map((r) => r.documentRef)).toEqual(["d2", "d4", "d1"]);
    expect(card.rows[0]).toMatchObject({
      credit: 1950,
      debit: 0,
      content: "Комиссия банка",
      documentType: "Document_СписаниеСРасчетногоСчета",
    });
    expect(card.rows[1]).toMatchObject({ debit: 120000, credit: 0 });
    const reg = paths.find((p) => p.startsWith(REG)) ?? "";
    expect(reg).toContain(
      "RecordsWithExtDimensions(StartPeriod=datetime'2026-10-01T00:00:00',EndPeriod=datetime'2026-11-13T23:59:59')",
    );
    expect(reg).toContain(
      `$filter=(AccountDr_Key eq guid'${A1030}' or AccountCr_Key eq guid'${A1030}') and Организация_Key eq guid'${ORG}'`,
    );
  });

  it("база не принимает отбор движений — период целиком, результат тот же, второй раз не пробуем", async () => {
    const { conn, paths } = fakeConn([
      rec("d1", "2026-10-20T10:00:00", 10, { cr: [A1030, KASPI] }),
      rec("d2", "2026-10-21T10:00:00", 20, {}), // другой счёт — отбор остаётся и здесь
    ]);
    const read = conn.client.getCollection.bind(conn.client);
    conn.client.getCollection = (async (path: string) => {
      if (path.includes("RecordsWithExtDimensions") && path.includes("$filter")) {
        paths.push("отказ");
        throw new ODataError({
          kind: "server",
          status: 500,
          message: "Операция не разрешена в предложении ГДЕ",
        });
      }
      return read(path);
    }) as typeof conn.client.getCollection;
    const p = { account: "1030", from: "2026-10-01", to: "2026-11-13", limit: 5, org: ORG };
    expect((await accountCard(conn, p)).rows.map((r) => r.documentRef)).toEqual(["d1"]);
    expect((await accountCard(conn, p)).rows.map((r) => r.documentRef)).toEqual(["d1"]);
    expect(paths.filter((x) => x === "отказ")).toHaveLength(1);
  });

  it("сбой площадки не выдаётся за запрет отбора", async () => {
    const { conn } = fakeConn([]);
    const read = conn.client.getCollection.bind(conn.client);
    conn.client.getCollection = (async (path: string) => {
      if (path.includes("RecordsWithExtDimensions"))
        throw new ODataError({ kind: "unavailable", status: 503, message: "недоступно" });
      return read(path);
    }) as typeof conn.client.getCollection;
    await expect(
      accountCard(conn, { account: "1030", from: "2026-10-01", to: "2026-11-13", limit: 5 }),
    ).rejects.toThrow("недоступно");
  });

  it("валютный платёж и курсовая разница под одним документом — основное движение (списание), а не курсовая", async () => {
    const USD = "aaaa0004-0000-0000-0000-000000000000";
    const { conn } = fakeConn([
      rec("p155", "2026-11-04T12:00:00", 12238020, { cr: [A1030, USD] }, { ВалютнаяСуммаCr: 27000 }),
      rec("p155", "2026-11-04T12:00:00", 60556.89, { dr: [A1030, USD] }), // курсовая разница — тем же документом
      rec("p100", "2026-10-01T12:00:00", 500, { dr: [A1030, USD] }),
    ]);
    const card = await accountCard(conn, {
      account: "1030",
      from: "2026-10-01",
      to: "2026-11-13",
      limit: 5,
      org: ORG,
    });
    expect(card.lastBySubconto[0]).toMatchObject({
      subconto: USD,
      date: "2026-11-04",
      documentRef: "p155",
      side: "credit",
      amount: 12238020,
      currencyAmount: 27000,
      lastDebitDate: "2026-11-04",
      lastCreditDate: "2026-11-04",
    });
  });

  it("без субконто — все движения счёта; limit ограничивает число документов", async () => {
    const { conn } = fakeConn([
      rec("d1", "2026-10-20T10:00:00", 10, { cr: [A1030, KASPI] }),
      rec("d3", "2026-11-10T09:00:00", 20, { dr: [A1030, HALYK] }),
    ]);
    const card = await accountCard(conn, { account: "1030", from: "2026-10-01", to: "2026-11-13", limit: 1 });
    expect(card.rows.map((r) => r.documentRef)).toEqual(["d3"]);
    expect(card.documents).toBe(2);
    // по всем банковским счетам сразу: последняя операция по каждому
    expect(card.lastBySubconto).toEqual([
      expect.objectContaining({
        subconto: HALYK,
        date: "2026-11-10",
        side: "debit",
        amount: 20,
        lastDebitDate: "2026-11-10",
      }),
      expect.objectContaining({
        subconto: KASPI,
        date: "2026-10-20",
        side: "credit",
        amount: 10,
        lastCreditDate: "2026-10-20",
      }),
    ]);
  });

  it("порядок ответа 1С не меняет карточку: при равном времени последним остаётся тот же документ", async () => {
    const at = "2026-09-30T23:59:59";
    const records = [
      rec("b", at, 0.1, { dr: [A1030, KASPI] }, { LineNumber: "2", Содержание: "Вторая строка" }),
      rec("b", at, 0.2, { dr: [A1030, KASPI] }, { LineNumber: "1", Содержание: "Первая строка" }),
      rec("a", at, 0.3, { cr: [A1030, KASPI] }, { LineNumber: "1", Содержание: "Списание" }),
      rec("c", "2026-09-01T00:00:00", 5, { dr: [A1030, KASPI] }, { LineNumber: "1" }),
    ];
    const p = { account: "1030", from: "2026-09-01", to: "2026-09-30", limit: 20 };
    const closing = [{ Account_Key: A1030, ExtDimension1: KASPI, СуммаBalanceDr: 5, СуммаBalanceCr: 0 }];
    const straight = await accountCard(fakeConn(records, closing).conn, p);
    const reversed = await accountCard(fakeConn([...records].reverse(), closing).conn, p);
    expect(reversed).toEqual(straight);
    expect(straight.rows.map((r) => [r.documentRef, r.content])).toEqual([
      ["a", "Списание"],
      ["b", "Первая строка"],
      ["c", undefined],
    ]);
    expect(straight.lastBySubconto[0]!.documentRef).toBe("a");
    expect(straight.opening).toEqual({ side: "debit", amount: 0 });
  });

  it("неверный субконто и период наоборот — понятные ошибки", async () => {
    const { conn } = fakeConn([]);
    await expect(
      accountCard(conn, {
        account: "1030",
        from: "2026-10-01",
        to: "2026-11-13",
        limit: 5,
        subconto: "kaspi",
      }),
    ).rejects.toThrow(/GUID/);
    await expect(
      accountCard(conn, { account: "1030", from: "2026-12-01", to: "2026-11-13", limit: 5 }),
    ).rejects.toThrow(/наоборот/);
  });
});
