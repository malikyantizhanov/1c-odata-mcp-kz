import { describe, expect, it } from "vitest";
import type { ODataClient } from "../src/odata/client.js";
import { fetchAll, fetchByKeys, pageOrder } from "../src/odata/pagination.js";
import { id } from "./support/fake-1c.js";

/** 1С без $orderby: каждая страница начинается не там, где кончилась прежняя, — строки повторяются, часть теряется. */
const client = (total: number, seen: string[] = []) =>
  ({
    getCollection: (path: string) => {
      seen.push(decodeURIComponent(path));
      const q = new URLSearchParams(path.split("?")[1]);
      const skip = Number(q.get("$skip") ?? 0);
      const from = q.get("$orderby") ? skip : Math.floor(skip / 2);
      const size = Math.max(0, Math.min(Number(q.get("$top")), total - skip));
      return Promise.resolve({
        value: Array.from({ length: size }, (_, n) => ({ Ref_Key: id(from + n + 1) })),
      });
    },
  }) as unknown as ODataClient;

describe("Чтение набора страницами", () => {
  it.each([
    ["Catalog_Контрагенты", "Ref_Key"],
    ["ChartOfAccounts_Типовой", "Ref_Key"],
    ["Document_ПоступлениеТоваровУслуг", "Ref_Key"],
    ["Document_ПоступлениеТоваровУслуг_Услуги", "Ref_Key,LineNumber"],
    ["DocumentJournal_ЖурналОпераций", undefined],
    ["InformationRegister_ЦеныНоменклатуры", undefined],
    ["AccountingRegister_Типовой/Balance()", undefined],
    ["AccountingRegister_Типовой_RecordType", undefined],
  ])("%s — порядок %s", (set, order) => expect(pageOrder(set)).toBe(order));

  it("отдаёт каждую строку справочника ровно один раз", async () => {
    const { rows, truncated } = await fetchAll(client(23), "Catalog_Контрагенты", {}, 5, 1000);
    expect(truncated).toBe(false);
    expect(rows).toHaveLength(23);
    expect(new Set(rows.map((r) => r.Ref_Key)).size).toBe(23);
  });

  it("не меняет порядок, который задал вызов, и не сортирует единственную страницу", async () => {
    const seen: string[] = [];
    await fetchAll(client(3, seen), "Catalog_Контрагенты", { orderby: "Description" }, 5, 1000);
    await fetchAll(client(3, seen), "Catalog_Контрагенты", {}, 20, 20);
    expect(seen[0]).toContain("$orderby=Description");
    expect(seen[1]).not.toContain("$orderby");
  });

  it("продолжает чужую страницу в том же порядке", async () => {
    const seen: string[] = [];
    await fetchAll(client(30, seen), "Catalog_Контрагенты", { skip: 20 }, 20, 20);
    expect(seen[0]).toContain("$orderby=Ref_Key");
  });

  it("по ссылкам читает одной страницей без порядка", async () => {
    const seen: string[] = [];
    await fetchByKeys(client(2, seen), "Catalog_Контрагенты", [id(1), id(2)]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain("$orderby");
  });
});
