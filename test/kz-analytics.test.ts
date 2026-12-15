import { describe, expect, it } from "vitest";
import { baseStore, fake1C, id, ORG, type Store } from "./support/fake-1c.js";

const ip = "ИндивидуальныйПредпринимательАдвокатЧастныйНотариус";
const countries = "Catalog_КлассификаторСтранМира";
const parties = "Catalog_Контрагенты";
const all = { from: "2026-11-01", to: "2026-11-30", groupBy: "total" };
const sales = "Document_РеализацияТоваровУслуг";
const purchases = "Document_ПоступлениеТоваровУслуг";
const payments = "Document_ПлатежноеПоручениеИсходящее";
const method = (kind: string) => "read.analytics.get_" + kind + "_breakdown";

function dataset(): Store {
  const store = baseStore();
  store[countries] = [
    { Ref_Key: id(50), Code: "398", КодАльфа2: "KZ", DeletionMark: false },
    { Ref_Key: id(51), Code: "643", КодАльфа2: "RU", DeletionMark: false },
    { Ref_Key: id(52), Code: "   ", КодАльфа2: "", DeletionMark: false },
    { Ref_Key: id(53), Code: "840", КодАльфа2: "US", DeletionMark: true },
  ];
  const party = (suffix: number) => ({
    Ref_Key: id(100 + suffix),
    ЮрФизЛицо: "ЮрЛицо",
    [ip]: false,
    СтранаРезидентства_Key: id(50),
    ГосударственноеУчреждение: false,
    DeletionMark: false,
    IsFolder: false,
  });
  store[parties] = [
    party(1),
    { ...party(2), ЮрФизЛицо: "ФизЛицо", [ip]: true },
    { ...party(3), ЮрФизЛицо: "ФизЛицо" },
    { ...party(4), СтранаРезидентства_Key: id(51) },
    { ...party(5), ГосударственноеУчреждение: true },
    { ...party(6), СтранаРезидентства_Key: id(52) },
    { ...party(7), СтранаРезидентства_Key: "00000000-0000-0000-0000-000000000000" },
    { ...party(8), СтранаРезидентства_Key: id(53) },
    { ...party(9), DeletionMark: true, ГосударственноеУчреждение: true },
    { ...party(10), IsFolder: true, СтранаРезидентства_Key: id(51) },
  ];
  for (const table of [sales, purchases, payments]) {
    const row = (n: number) => ({
      Ref_Key: id(200 + n),
      Организация_Key: ORG,
      Posted: true,
      DeletionMark: false,
      Контрагент_Key: id(100 + n),
      СуммаДокумента: n * 100.23,
      Date: "2026-11-14T11:00:00",
      ДоговорКонтрагента_Key: id(300 + n),
    });
    store[table] = [
      ...Array.from({ length: 10 }, (_, i) => row(i + 1)),
      { ...row(2), Ref_Key: id(310), Date: "2026-12-01T00:00:00" },
      { ...row(2), Ref_Key: id(311), Posted: false },
      { ...row(2), Ref_Key: id(312), DeletionMark: true },
    ];
  }
  return store;
}

describe.each(["sales", "purchases", "payments"])("Казахстанский справочник контрагентов — %s", (report) => {
  it.each([
    ["ЮрЛицо", 6, 3107.13],
    ["ИП", 1, 200.46],
    ["ФизЛицо", 1, 300.69],
    ["Нерезидент", 1, 400.92],
    ["Госорган", 1, 501.15],
  ] as const)("отбор %s проверяет число документов и итог", async (kind, count, total) => {
    const f = fake1C({ store: dataset(), honorSelect: true });
    const r = await f.call(method(report), {
      ...all,
      counterpartyKind: kind,
      ...(report === "payments" ? { direction: "out" } : { limit: 20 }),
    });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      documents: count,
      filters: { counterpartyKind: kind, counterpartyCount: count },
      [report === "payments" ? "outflow" : "total"]: total,
    });
    expect(f.gets.join(" ")).not.toMatch(
      /ЮридическоеФизическоеЛицо|НаименованиеНерезидентаРус|ВидГосударственногоОргана/,
    );
    expect(f.posts).toHaveLength(0);
  });

  it("не приравнивает отсутствие реквизита к отсутствию операций", async () => {
    const store = dataset();
    for (const r of store[parties]!) delete r[ip];
    const f = fake1C({ store });
    const result = await f.call(method(report), { ...all, counterpartyKind: "ИП" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(ip);
    expect(f.gets.some((q) => q.startsWith("Document_"))).toBe(false);
  });
  it("не игнорирует отсутствующий справочник", async () => {
    const store = dataset();
    delete store[parties];
    const f = fake1C({ store });
    const result = await f.call(method(report), { ...all, counterpartyKind: "ЮрЛицо" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Контрагенты");
  });
  it("не игнорирует одновременный отбор по ссылке и виду лица", async () => {
    const f = fake1C({ store: dataset() });
    const result = await f.call(method(report), { ...all, counterpartyRef: id(101), counterpartyKind: "ИП" });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(result.structuredContent?.documents).toBe(0);
  });
});

it("нерезиденты — при отсутствии классификатора сообщает о невозможности проверки", async () => {
  const store = dataset();
  delete store[countries];
  const r = await fake1C({ store }).call(method("sales"), { ...all, counterpartyKind: "Нерезидент" });
  expect(r.isError).toBe(true);
  expect(JSON.stringify(r.content)).toContain("КлассификаторСтранМира");
});

it("для плательщика с составной ссылкой тип проверяется по карточке", async () => {
  const store = dataset();
  store[payments] = store[payments]!.map(({ Контрагент_Key, ...doc }) => ({
    ...doc,
    Контрагент: Контрагент_Key,
    Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
  }));
  const r = await fake1C({ store, honorSelect: true }).call(method("payments"), {
    ...all,
    counterpartyKind: "ИП",
    direction: "out",
  });
  expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
  expect(r.structuredContent).toMatchObject({ documents: 1, outflow: 200.46 });
});
