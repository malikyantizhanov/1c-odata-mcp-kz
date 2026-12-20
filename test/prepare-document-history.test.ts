import { expect, it, vi } from "vitest";
import type { Connection } from "../src/context.js";
import { documentHistory, isDocumentHistorySet } from "../src/core/prepare/document-history.js";
import type { EntityMeta, MetaProperty } from "../src/types/odata.js";

type Row = Record<string, unknown>;

const gid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = gid(1);
const CUR = gid(2);
const PARTY = gid(3);
const CONTRACT = gid(4);
const ITEM = gid(5);
const STORE = gid(6);

const SALES = "Document_РеализацияТоваровУслуг";
const PURCHASE = "Document_ПоступлениеТоваровУслуг";
const CASH = "Document_РасходныйКассовыйОрдер";
const PAYROLL = "Document_НачислениеЗарплатыРаботникамОрганизаций";
const ATTORNEY = "Document_Доверенность";
const BANK = "Document_ПлатежноеПоручениеИсходящее";

function metaFor(entitySet: string, fields: Array<[string, string]>, tables: string[] = []): EntityMeta {
  const properties: MetaProperty[] = [
    ...fields.map(([name, type]): MetaProperty => ({ name, type, nullable: true })),
    ...tables.map((name): MetaProperty => ({
      name,
      type: `Collection(StandardODATA.${name})`,
      nullable: true,
    })),
  ];
  return {
    entitySet,
    properties,
    entityType: entitySet,
    class: "document",
    shortName: entitySet,
    keys: ["Ref_Key"],
    navigations: [],
  };
}

const SALES_META = metaFor(
  SALES,
  [
    ["Ref_Key", "Edm.Guid"],
    ["Number", "Edm.String"],
    ["Date", "Edm.DateTime"],
    ["Posted", "Edm.Boolean"],
    ["DeletionMark", "Edm.Boolean"],
    ["Организация_Key", "Edm.Guid"],
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["ВидОперации", "Edm.String"],
    ["СуммаДокумента", "Edm.Decimal"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
    ["Склад_Key", "Edm.Guid"],
  ],
  ["Товары"],
);

const PURCHASE_META = metaFor(
  PURCHASE,
  [
    ["Ref_Key", "Edm.Guid"],
    ["Number", "Edm.String"],
    ["Date", "Edm.DateTime"],
    ["Posted", "Edm.Boolean"],
    ["DeletionMark", "Edm.Boolean"],
    ["Организация_Key", "Edm.Guid"],
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["ВидОперации", "Edm.String"],
    ["СуммаДокумента", "Edm.Decimal"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
    ["НомерВходящегоДокумента", "Edm.String"],
    ["ДатаВходящегоДокумента", "Edm.DateTime"],
  ],
  ["Товары", "Услуги"],
);

const CASH_META = metaFor(
  CASH,
  [
    ["Ref_Key", "Edm.Guid"],
    ["Number", "Edm.String"],
    ["Date", "Edm.DateTime"],
    ["Posted", "Edm.Boolean"],
    ["DeletionMark", "Edm.Boolean"],
    ["Организация_Key", "Edm.Guid"],
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["ВидОперации", "Edm.String"],
    ["СуммаДокумента", "Edm.Decimal"],
    ["Касса_Key", "Edm.Guid"],
    ["Контрагент", "Edm.String"],
    ["Основание", "Edm.String"],
  ],
  ["РасшифровкаПлатежа"],
);

const PAYROLL_META = metaFor(
  PAYROLL,
  [
    ["Ref_Key", "Edm.Guid"],
    ["Date", "Edm.DateTime"],
    ["Posted", "Edm.Boolean"],
    ["DeletionMark", "Edm.Boolean"],
    ["Организация_Key", "Edm.Guid"],
    ["ПодразделениеОрганизации_Key", "Edm.Guid"],
    ["ВидРасчета_Key", "Edm.Guid"],
  ],
  ["Начисления"],
);

const ATTORNEY_META = metaFor(
  ATTORNEY,
  [
    ["Ref_Key", "Edm.Guid"],
    ["Number", "Edm.String"],
    ["Date", "Edm.DateTime"],
    ["Posted", "Edm.Boolean"],
    ["DeletionMark", "Edm.Boolean"],
    ["Организация_Key", "Edm.Guid"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
    ["ПоДокументу", "Edm.String"],
    ["Сделка", "Edm.String"],
  ],
  ["Товары"],
);

function setup(metas: EntityMeta[], values: Row[] = []) {
  const getCollection = vi.fn(async (_path: string) => ({ value: values }));
  const getMetadata = vi.fn(async () => ({ entities: new Map(metas.map((m) => [m.entitySet, m])) }));
  const conn = { client: { getCollection }, getMetadata } as unknown as Connection;
  return { conn, getCollection, getMetadata };
}

const paramsOf = (call: string): URLSearchParams => new URL(call, "http://internal.invalid").searchParams;

const salesSource = (changes: Row = {}): Row => ({
  Date: "2026-12-10T12:00:00",
  Организация_Key: ORG,
  ВалютаДокумента_Key: CUR,
  ВидОперации: "Товары",
  Контрагент_Key: PARTY,
  ДоговорКонтрагента_Key: CONTRACT,
  Товары: [{ Номенклатура_Key: ITEM, Количество: 2, Цена: 50 }],
  ...changes,
});

function salesRow(ref: string, changes: Row = {}): Row {
  return {
    Ref_Key: ref,
    Number: "77",
    Date: "2026-12-01T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    ВидОперации: "Товары",
    СуммаДокумента: 100,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    Склад_Key: STORE,
    Товары: [{ Номенклатура_Key: ITEM, Количество: 1, Цена: 100 }],
    ...changes,
  };
}

it("находит реализацию одним запросом со строгой областью и отбрасывает мусор локально", async () => {
  const accepted = salesRow(gid(90));
  const { conn, getCollection } = setup(
    [SALES_META],
    [
      salesRow(gid(24), { Posted: false }),
      salesRow(gid(25), { DeletionMark: true }),
      salesRow(gid(26), { Организация_Key: gid(100) }),
      salesRow(gid(27), { ВалютаДокумента_Key: gid(101) }),
      salesRow(gid(28), { Date: "2026-12-10T12:00:01" }),
      salesRow(gid(29), { Контрагент_Key: gid(102) }),
      salesRow(gid(30), { ДоговорКонтрагента_Key: gid(103) }),
      salesRow(gid(31), { Товары: [{ Номенклатура_Key: gid(104) }] }),
      salesRow(gid(32), { ВидОперации: "Услуги" }),
      accepted,
    ],
  );
  const result = await documentHistory(conn, SALES, salesSource());
  expect(getCollection).toHaveBeenCalledTimes(1);
  const params = paramsOf(getCollection.mock.calls[0]![0]);
  expect(params.get("$filter")).toContain(`Организация_Key eq guid'${ORG}'`);
  expect(params.get("$filter")).toContain(`ВалютаДокумента_Key eq guid'${CUR}'`);
  expect(params.get("$filter")).toContain(`Контрагент_Key eq guid'${PARTY}'`);
  expect(params.get("$filter")).toContain("DeletionMark eq false");
  expect(params.get("$filter")).toContain("Posted eq true");
  expect(params.get("$filter")).toContain("Date lt datetime'2026-12-10T12:00:00'");
  expect(params.get("$orderby")).toBe("Date desc");
  expect(params.get("$select")).toContain("Товары");
  expect(result?.similarDocuments).toHaveLength(1);
  expect(result?.similarDocuments[0]).toMatchObject({
    id: gid(90),
    number: "77",
    amount: 100,
    posted: true,
    operation: "Товары",
    counterpartyRole: "Контрагент_Key",
    counterpartyRef: PARTY,
    contractRef: CONTRACT,
    nomenclatureRefs: [ITEM],
    currencyRef: CUR,
    organizationRef: ORG,
  });
  expect(result?.similarDocuments[0]?.matchReasons).toContain("Та же сторона");
  expect(result?.similarDocuments[0]?.comparable).toContain("№ 77");
  expect(result?.documentHistory.status).toBe("found");
  expect(result?.documentHistory.scope).toMatchObject({ examined: 10, found: 1, limited: false });
  const wording = (result?.documentHistory.limitations ?? []).join(" ");
  expect(wording).toMatch(/примеры/);
  expect(wording).not.toMatch(/дубль|дубликат/i);
});

it("не расширяет поиск при сбое и отличает none от нехватки данных", async () => {
  const { conn, getCollection } = setup([SALES_META], []);
  const empty = await documentHistory(conn, SALES, salesSource());
  expect(empty?.documentHistory.status).toBe("none");
  expect(empty?.similarDocuments).toEqual([]);
  expect(getCollection).toHaveBeenCalledTimes(1);

  const noOrg = await documentHistory(conn, SALES, salesSource({ Организация_Key: undefined }));
  expect(noOrg?.documentHistory.status).toBe("insufficient_context");
  const noDate = await documentHistory(conn, SALES, salesSource({ Date: undefined }));
  expect(noDate?.documentHistory.status).toBe("insufficient_context");
  const noCurrency = await documentHistory(conn, SALES, salesSource({ ВалютаДокумента_Key: undefined }));
  expect(noCurrency?.documentHistory.status).toBe("insufficient_context");
  const noContext = await documentHistory(conn, SALES, { Date: "2026-12-10", Организация_Key: ORG });
  expect(noContext?.documentHistory.status).toBe("insufficient_context");
  expect(noContext?.similarDocuments).toEqual([]);
  // Недостаток данных — до запросов к 1С дело не доходит.
  expect(getCollection).toHaveBeenCalledTimes(1);

  getCollection.mockRejectedValueOnce(new Error("Access denied"));
  const failed = await documentHistory(conn, SALES, salesSource());
  expect(failed?.documentHistory.status).toBe("unavailable");
  expect(failed?.similarDocuments).toEqual([]);

  const unknown = await documentHistory(conn, "Document_НеизвестныйВид", salesSource());
  expect(unknown?.documentHistory.status).toBe("unavailable");
});

it("банковские виды отдаёт в payment-history без дублирования", async () => {
  const { conn, getCollection, getMetadata } = setup([SALES_META], [salesRow(gid(90))]);
  expect(isDocumentHistorySet(BANK)).toBe(false);
  expect(isDocumentHistorySet(SALES)).toBe(true);
  expect(await documentHistory(conn, BANK, salesSource())).toBeUndefined();
  expect(getCollection).not.toHaveBeenCalled();
  expect(getMetadata).not.toHaveBeenCalled();
});

it("поступление проверяет входящий номер и дату, конфликт — в differences", async () => {
  const source: Row = {
    Date: "2026-12-10T12:00:00",
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    ВидОперации: "Товары",
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    НомерВходящегоДокумента: "ВХ-5",
    ДатаВходящегоДокумента: "2026-11-20",
    Товары: [{ Номенклатура_Key: ITEM }],
  };
  const base: Row = {
    Ref_Key: gid(40),
    Date: "2026-11-21T10:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    ВидОперации: "Товары",
    СуммаДокумента: 200,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    НомерВходящегоДокумента: "ВХ-5",
    ДатаВходящегоДокумента: "2026-11-20",
    Товары: [{ Номенклатура_Key: ITEM }],
  };
  const { conn } = setup(
    [PURCHASE_META],
    [
      { ...base, Ref_Key: gid(41), НомерВходящегоДокумента: "ВХ-6" },
      { ...base, Ref_Key: gid(42), ДатаВходящегоДокумента: "2026-11-21" },
      base,
    ],
  );
  const result = await documentHistory(conn, PURCHASE, source);
  expect(result?.similarDocuments.map((d) => d.id)).toEqual([gid(40)]);
  expect(result?.similarDocuments[0]).toMatchObject({ incomingNumber: "ВХ-5", incomingDate: "2026-11-20" });
  expect(result?.similarDocuments[0]?.matchReasons).toContain("входящего документа");
});

it("кассовый ордер различает кассы и держит составного контрагента", async () => {
  const source: Row = {
    Date: "2026-12-10T12:00:00",
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    ВидОперации: "ОплатаПоставщику",
    Касса_Key: gid(60),
    Контрагент: PARTY,
    Основание: "Оплата по счёту 7",
    РасшифровкаПлатежа: [{ ДоговорКонтрагента_Key: CONTRACT, СуммаПлатежа: 10 }],
  };
  const same: Row = {
    Ref_Key: gid(61),
    Number: "3",
    Date: "2026-12-02T09:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    ВидОперации: "ОплатаПоставщику",
    СуммаДокумента: 10,
    Касса_Key: gid(60),
    Контрагент: PARTY,
    Основание: "Оплата по счёту 7",
    РасшифровкаПлатежа: [{ ДоговорКонтрагента_Key: CONTRACT, СуммаПлатежа: 10 }],
  };
  const otherCash: Row = { ...same, Ref_Key: gid(62), Касса_Key: gid(63) };
  const { conn } = setup([CASH_META], [same, otherCash]);
  const result = await documentHistory(conn, CASH, source);
  expect(result?.similarDocuments.map((d) => d.id)).toEqual([gid(61), gid(62)]);
  expect(result?.documentHistory).toMatchObject({ status: "found", needsChoice: true });
  expect(result?.documentHistory.scope).toMatchObject({ differingPatterns: 2 });
  const second = result?.similarDocuments.find((d) => d.id === gid(62));
  expect(second?.differences).toContain("касса");
  expect(second?.matchReasons).toContain("Та же сторона");
});

it("зарплата работает без валюты и не выносит персональные строки", async () => {
  const dep = gid(70);
  const calc = gid(71);
  const source: Row = {
    Date: "2026-12-10T12:00:00",
    Организация_Key: ORG,
    ПодразделениеОрганизации_Key: dep,
    ВидРасчета_Key: calc,
  };
  const candidate: Row = {
    Ref_Key: gid(72),
    Number: "Н-1",
    Date: "2026-11-30T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ПодразделениеОрганизации_Key: dep,
    ВидРасчета_Key: calc,
    Начисления: [
      { Физлицо_Key: gid(80), Сотрудник_Key: gid(81), Результат: 100 },
      { Физлицо_Key: gid(82), Сотрудник_Key: gid(83), Результат: 200 },
    ],
  };
  const { conn, getCollection } = setup([PAYROLL_META], [candidate]);
  const result = await documentHistory(conn, PAYROLL, source);
  expect(result?.similarDocuments).toHaveLength(1);
  const doc = result!.similarDocuments[0]!;
  expect(doc.personalLineCounts).toEqual({ Начисления: 2 });
  expect(doc.currencyRef).toBeNull();
  expect(JSON.stringify(doc)).not.toContain(gid(80));
  expect(JSON.stringify(doc)).not.toContain(gid(81));
  expect((result?.documentHistory.limitations ?? []).join(" ")).toMatch(/персональн/i);
  const params = paramsOf(getCollection.mock.calls[0]![0]);
  expect(params.get("$filter")).not.toContain("Валюта");
});

it("доверенность сравнивает основание текстом и не трогает источник", async () => {
  const source: Row = {
    Ref_Key: gid(90),
    Date: "2026-12-10T12:00:00",
    Организация_Key: ORG,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    ПоДокументу: "Счёт 12 от 01.12.2026",
  };
  const candidate: Row = {
    Ref_Key: gid(91),
    Number: "5",
    Date: "2026-11-05T10:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    ПоДокументу: "Счёт 12 от 01.12.2026",
    Товары: [{ НаименованиеТовара: "Бумага" }],
  };
  const { conn } = setup([ATTORNEY_META], [candidate, { ...candidate, Ref_Key: gid(90) }]);
  const result = await documentHistory(conn, ATTORNEY, source);
  expect(result?.similarDocuments.map((d) => d.id)).toEqual([gid(91)]);
  expect(result?.similarDocuments[0]?.matchReasons).toContain("тексту");
  // Свободный текст основания — только сигнал совпадения, в вывод не идёт.
  expect(result?.similarDocuments[0]?.comparable).not.toContain("Счёт 12");
});

it("ограниченная выборка без совпадений — нехватка данных, а не none", async () => {
  const rows = Array.from({ length: 50 }, (_, i) => salesRow(gid(200 + i), { Контрагент_Key: gid(300) }));
  const { conn } = setup([SALES_META], rows);
  const result = await documentHistory(conn, SALES, salesSource());
  expect(result?.documentHistory).toMatchObject({
    status: "insufficient_context",
    needsChoice: true,
    scope: { limited: true, examined: 50, found: 0 },
  });
  expect(result?.similarDocuments).toEqual([]);
});

it("без Posted в публикации работает, но помечает непроверенное проведение", async () => {
  const meta = metaFor(
    SALES,
    (SALES_META.properties.filter((p) => p.name !== "Posted") as MetaProperty[]).map(
      (p): [string, string] => [p.name, p.type],
    ),
    ["Товары"],
  );
  const { conn } = setup([meta], [salesRow(gid(90))]);
  const result = await documentHistory(conn, SALES, salesSource());
  expect(result?.documentHistory.status).toBe("found");
  expect(result?.similarDocuments[0]?.posted).toBeNull();
  expect(result?.documentHistory.scope).toMatchObject({ postedVerified: false });
  expect((result?.documentHistory.limitations ?? []).join(" ")).toMatch(/проведен/);
});

it("limit ограничивает выдачу и фиксируется в области", async () => {
  const rows = [gid(90), gid(91), gid(92)].map((id, i) =>
    salesRow(id, { Date: `2026-12-0${1 + i}T12:00:00` }),
  );
  const { conn } = setup([SALES_META], rows);
  const result = await documentHistory(conn, SALES, salesSource(), 2);
  expect(result?.similarDocuments).toHaveLength(2);
  expect(result?.documentHistory.scope).toMatchObject({ maxResults: 2, found: 3 });
});
