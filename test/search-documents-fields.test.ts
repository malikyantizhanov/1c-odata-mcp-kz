import { describe, expect, it } from "vitest";
import { BUYER, ORG, baseStore, fake1C, id } from "./support/fake-1c.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** search_documents: отбор по назначению, виду операции, сумме «до», доп. поля и постранично (rag-buh 13.11.2026:
 * агенту — «запрос списка документов по чему угодно»; 370 оплат Mybuh.kz без открытия каждого документа). */

const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const PP = "Document_ПлатежноеПоручениеВходящее";

const pp = (n: number, sum: number, purpose: string, op = "ОплатаПокупателя") => ({
  Ref_Key: id(500 + n),
  Number: String(n).padStart(11, "0"),
  Date: `2026-10-${String(10 + n).padStart(2, "0")}T10:00:00`,
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  СуммаДокумента: sum,
  НазначениеПлатежа: purpose,
  ВидОперации: op,
  Комментарий: "",
});

const docs = () => {
  const store = baseStore();
  store[PP] = [
    pp(1, 14900, "Счет на оплату № 22664 от 22.10.2026, Доступ по подписке"),
    pp(2, 149000, "Счет на оплату № 22700, тариф Pro"),
    pp(3, 5000, "Возврат займа", "ПрочиеРасчетыСКонтрагентами"),
  ];
  return fake1C({ store });
};

describe("search_documents: поля и отборы", () => {
  it("назначение содержит + вид операции + сумма «до»", async () => {
    const f = docs();
    const byPurpose = sc(
      await f.call("read.document.search_documents", { entitySet: PP, purposeContains: "Счет на оплату" }),
    );
    expect(byPurpose["rows"].map((r: { amount: number }) => r["amount"]).sort()).toEqual([14900, 149000]);
    const byOp = sc(
      await f.call("read.document.search_documents", {
        entitySet: PP,
        operationKind: "ОплатаПокупателя",
        maxAmount: 20000,
      }),
    );
    expect(byOp["rows"].map((r: { amount: number }) => r["amount"])).toEqual([14900]);
  });

  it("fields: значения шапки и название контрагента рядом со ссылкой", async () => {
    const f = docs();
    const res = sc(
      await f.call("read.document.search_documents", {
        entitySet: PP,
        purposeContains: "22664",
        fields: ["Контрагент_Key", "НазначениеПлатежа", "НетТакогоПоля"],
      }),
    );
    const [row] = res["rows"];
    expect(row["fields"]["НазначениеПлатежа"]).toContain("22664");
    expect(row["fields"]["Контрагент_Key"]).toBe(BUYER);
    expect(typeof row["counterparty"]).toBe("string");
    expect(res["filterNotes"].join(" ")).toContain("НетТакогоПоля");
  });

  it("itemRef: документы, в строках товаров или услуг которых есть номенклатура, — новые первыми", async () => {
    const PURCHASE = "Document_ПоступлениеТоваровУслуг";
    const [rent, water] = [id(801), id(802)];
    const receipt = (n: number, services: string[], goods: string[] = []) => ({
      ...pp(n, n * 100, ""),
      Услуги: services.map((ref, i) => ({ LineNumber: String(i + 1), Номенклатура_Key: ref })),
      Товары: goods.map((ref, i) => ({ LineNumber: String(i + 1), Номенклатура_Key: ref })),
    });
    const receipts = [
      receipt(1, [rent]),
      receipt(2, [water]),
      receipt(3, [], [rent]),
      receipt(4, [rent, water]),
    ];
    const store = baseStore();
    store[PURCHASE] = receipts;
    const part = (table: "Услуги" | "Товары") =>
      receipts.flatMap((d) => d[table].map((row) => ({ Ref_Key: d.Ref_Key, ...row })));
    store[`${PURCHASE}_Услуги`] = part("Услуги");
    store[`${PURCHASE}_Товары`] = part("Товары");
    const row = { properties: ["Ref_Key", "LineNumber", "Номенклатура_Key"].map((name) => ({ name })) };
    const f = fake1C({
      store,
      entities: {
        [PURCHASE]: {
          properties: [
            ...[
              "Ref_Key",
              "Number",
              "Date",
              "Posted",
              "DeletionMark",
              "СуммаДокумента",
              "Контрагент_Key",
            ].map((name) => ({ name })),
            ...["Услуги", "Товары"].map((name) => ({
              name,
              type: `Collection(StandardODATA.${PURCHASE}_${name}_RowType)`,
            })),
          ],
        },
        [`${PURCHASE}_Услуги`]: row,
        [`${PURCHASE}_Товары`]: row,
      },
    });
    const found = async (itemRef: string) =>
      sc(await f.call("read.document.search_documents", { entitySet: PURCHASE, itemRef }))
        .rows.map((r: { ref: string }) => r.ref)
        .sort();
    expect(await found(rent)).toEqual([id(501), id(503), id(504)]);
    expect(await found(water)).toEqual([id(502), id(504)]);
    expect(await found(id(803))).toEqual([]);
    // В документе нет строк с номенклатурой — отказ, а не все документы.
    const none = await docs().call("read.document.search_documents", { entitySet: PP, itemRef: rent });
    expect(none.isError).toBe(true);
  });

  it("постранично: nextOffset, пока есть следующие", async () => {
    const f = docs();
    const first = sc(await f.call("read.document.search_documents", { entitySet: PP, limit: 2 }));
    expect(first["rows"]).toHaveLength(2);
    expect(first["truncated"]).toBe(true);
    expect(first["nextOffset"]).toBe(2);
    const second = sc(await f.call("read.document.search_documents", { entitySet: PP, limit: 2, offset: 2 }));
    expect(second["rows"]).toHaveLength(1);
    expect(second["truncated"]).toBe(false);
    expect(second["nextOffset"]).toBeUndefined();
  });
});

it("отличает неподдерживаемые отборы от отсутствующих полей результата", async () => {
  const store = baseStore();
  const entitySet = "Document_ТестовыйДокумент";
  store[entitySet] = [{ Ref_Key: id(980), Number: "1", Date: "2026-10-01T10:00:00", Posted: true }];
  const f = fake1C({ store });
  const result = sc(
    await f.call("read.document.search_documents", {
      entitySet,
      counterpartyRef: BUYER,
      operationKind: "Возврат",
      fields: ["Комментарий"],
    }),
  );
  expect(result["unsupportedFilters"]).toEqual(["Контрагент", "ВидОперации"]);
  expect(result["filterNotes"].join(" ")).toContain("Комментарий");
});
