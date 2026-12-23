import { describe, expect, it, vi } from "vitest";
import { balanceByAccounts } from "../src/odata/accounting.js";
import type { Connection } from "../src/context.js";
import { fetchByKeys, KEY_FILTER_BATCH } from "../src/odata/pagination.js";
import { buildQuery, cmp, odataGuid, or } from "../src/odata/query.js";
import { documentNames } from "../src/tools/print-reconciliation.js";
import { baseStore, fake1C, orDepth } from "./support/fake-1c.js";

const guid = (i: number): string => `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`;

/** Клиент, который отвечает строкой на каждую ссылку из $filter и запоминает фильтры запросов. */
function echoClient() {
  const filters: string[] = [];
  const client = {
    getCollection: vi.fn(async (path: string) => {
      const filter = new URLSearchParams(path.slice(path.indexOf("?") + 1)).get("$filter") ?? "";
      filters.push(filter);
      return { value: [...filter.matchAll(/guid'([^']+)'/g)].map((m) => ({ Ref_Key: m[1] })) };
    }),
  };
  return { client, filters };
}

describe("fetchByKeys — ссылки списком пачками", () => {
  it("объекты по Ref_Key — одним запросом, без повторов и пустых, с общим условием", async () => {
    const { client, filters } = echoClient();
    const keys = [...Array.from({ length: 45 }, (_, i) => guid(i + 1)), guid(1), "", undefined];
    const { rows, truncated } = await fetchByKeys(client as never, "Document_X", keys, {
      select: ["Ref_Key"],
      filter: "DeletionMark eq false",
    });
    expect(rows.map((r) => r["Ref_Key"])).toEqual(Array.from({ length: 45 }, (_, i) => guid(i + 1)));
    expect(truncated).toBe(false);
    expect(filters).toHaveLength(1);
    expect(orDepth(filters[0]!)).toBeLessThan(10);
    expect(filters[0]!.endsWith(" and DeletionMark eq false")).toBe(true);
  });

  it("другое поле — по KEY_FILTER_BATCH: чтения регистров не укрупняются", async () => {
    const { client, filters } = echoClient();
    await fetchByKeys(
      client as never,
      "S",
      Array.from({ length: 45 }, (_, i) => guid(i + 1)),
      { field: "Account_Key" },
    );
    expect(filters.map((f) => f.split(" or ").length)).toEqual([20, 20, 5]);
  });

  it("строк больше потолка — обрезает и помечает truncated", async () => {
    const client = { getCollection: vi.fn(async () => ({ value: [{ a: 1 }, { a: 2 }, { a: 3 }] })) };
    const { rows, truncated } = await fetchByKeys(client as never, "S", [guid(1)], {
      field: "Номенклатура_Key",
      maxRows: 2,
    });
    expect(rows).toHaveLength(2);
    expect(truncated).toBe(true);
  });

  it("пустой список — без запросов", async () => {
    const { client } = echoClient();
    expect(await fetchByKeys(client as never, "S", [])).toEqual({ rows: [], truncated: false });
    expect(client.getCollection).not.toHaveBeenCalled();
  });
});

describe("акт сверки: документы строк при сотнях документов одного вида", () => {
  const sales = Array.from({ length: 193 }, (_, i) => ({
    Ref_Key: guid(i + 1),
    Number: String(i + 1).padStart(11, "0"),
    Date: "2026-03-01T12:00:00",
    DeletionMark: false,
  }));
  const store = () => ({ ...baseStore(), Document_РеализацияТоваровУслуг: sales.map((s) => ({ ...s })) });

  it("подставная база, как 1С, не принимает or из 75 ссылок", async () => {
    const { conn } = fake1C({ store: store() });
    const filter = or(...sales.slice(0, 75).map((s) => cmp("Ref_Key", "eq", odataGuid(s.Ref_Key))));
    await expect(
      conn.client.getCollection(`Document_РеализацияТоваровУслуг${buildQuery({ filter })}`),
    ).rejects.toThrow(/вложенности операций/);
  });

  it("193 реализации — номера и даты всех строк", async () => {
    const { conn } = fake1C({ store: store() });
    const names = await documentNames(
      conn,
      sales.map((s) => ({
        Документ: s.Ref_Key,
        Документ_Type: "StandardODATA.Document_РеализацияТоваровУслуг",
      })),
    );
    expect(names.size).toBe(193);
    expect(names.get(guid(193))).toMatch(/ 193 от 01\.03\.2026$/);
  });
});

it("канонизирует регистр и скобки до разбиения на пачки", async () => {
  const { client, filters } = echoClient();
  const key = "abcdef00-0000-0000-0000-000000000001";
  const keys = [key, ...Array.from({ length: 19 }, (_, i) => guid(i)), ` {${key.toUpperCase()}} `];
  const result = await fetchByKeys(client as never, "S", keys);
  expect(filters).toHaveLength(1);
  expect(result.rows.map((r) => r["Ref_Key"])).toEqual(keys.slice(0, 20));
  expect(result.truncated).toBe(false);
});

it("сальдо по 81 счету сохраняет дату, организацию и общий потолок всех пачек", async () => {
  const keys = Array.from({ length: 81 }, (_, i) => guid(i + 1));
  const org = guid(999);
  const paths: string[] = [];
  const conn = {
    available: async () => new Set(["AccountingRegister_Типовой"]),
    behavior: { analyticsMaxRows: keys.length },
    client: {
      getCollection: async (path: string) => {
        paths.push(path);
        const query = new URLSearchParams(path.split("?")[1]);
        const accounts = [...(query.get("$filter") ?? "").matchAll(/Account_Key eq guid'([^']+)'/g)];
        expect(accounts.length).toBeLessThanOrEqual(KEY_FILTER_BATCH);
        expect(query.get("$filter")).toContain(`Организация_Key eq guid'${org}'`);
        const skip = Number(query.get("$skip") ?? 0);
        return {
          value: accounts.slice(skip, skip + Number(query.get("$top"))).map((m) => ({ Account_Key: m[1] })),
        };
      },
    },
  };
  const balances = () => balanceByAccounts(conn as unknown as Connection, keys, org, "2026-10-31");
  expect((await balances()).map((row) => row["Account_Key"])).toEqual(keys);
  expect(paths).toHaveLength(5);
  expect(
    paths.every((path) =>
      path.startsWith("AccountingRegister_Типовой/Balance(Period=datetime'2026-11-01T00:00:00')"),
    ),
  ).toBe(true);
  conn.behavior.analyticsMaxRows--;
  await expect(balances()).rejects.toThrow(/> 80/);
});
