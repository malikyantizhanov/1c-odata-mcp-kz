import { expect, it, vi } from "vitest";
import type { Connection } from "../src/context.js";
import { documentHistory } from "../src/core/prepare/document-history.js";
import type { EntityMeta, MetaProperty } from "../src/types/odata.js";

type Row = Record<string, unknown>;

const gid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = gid(1);
const CUR = gid(2);
const CUR2 = gid(22);
const PARTY = gid(3);
const CONTRACT = gid(4);
const ITEM = gid(5);
const STORE = gid(6);
const PERSON = gid(7);
const CARD = gid(8);
const TYPICAL = gid(9);
const DOCREF = gid(10);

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

const baseFields: Array<[string, string]> = [
  ["Ref_Key", "Edm.Guid"],
  ["Number", "Edm.String"],
  ["Date", "Edm.DateTime"],
  ["Posted", "Edm.Boolean"],
  ["DeletionMark", "Edm.Boolean"],
  ["Организация_Key", "Edm.Guid"],
];

const CASH = "Document_РасходныйКассовыйОрдер";
const CASH_META = metaFor(
  CASH,
  [
    ...baseFields,
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["ВидОперации", "Edm.String"],
    ["СуммаДокумента", "Edm.Double"],
    ["Касса_Key", "Edm.Guid"],
    ["Контрагент", "Edm.String"],
    ["Контрагент_Type", "Edm.String"],
    ["ДокументОснование", "Edm.String"],
    ["ДокументОснование_Type", "Edm.String"],
    ["Основание", "Edm.String"],
  ],
  ["РасшифровкаПлатежа"],
);

const OPBUH = "Document_ОперацияБух";
const OPBUH_META = metaFor(
  OPBUH,
  [
    ...baseFields,
    ["Содержание", "Edm.String"],
    ["СуммаОперации", "Edm.Double"],
    ["ТиповаяОперация_Key", "Edm.Guid"],
    ["СторнируемыйДокумент", "Edm.String"],
    ["СторнируемыйДокумент_Type", "Edm.String"],
  ],
  ["ТаблицаРегистровНакопления"],
);

const ACT = "Document_АктСверкиВзаиморасчетов";
const ACT_META = metaFor(
  ACT,
  [
    ...baseFields,
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
  ],
  ["ПоДаннымОрганизации", "СписокСчетов"],
);

const PAYSLIP = "Document_ЗарплатаКВыплатеОрганизаций";
const PAYSLIP_META = metaFor(
  PAYSLIP,
  [...baseFields, ["ПодразделениеОрганизации_Key", "Edm.Guid"]],
  ["Зарплата"],
);

const ATTORNEY = "Document_Доверенность";
const ATTORNEY_META = metaFor(
  ATTORNEY,
  [
    ...baseFields,
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
    ["ФизЛицо_Key", "Edm.Guid"],
    ["ПоДокументу", "Edm.String"],
  ],
  ["Товары"],
);

const ESF = "Document_ЭСФ";
const ESF_META = metaFor(
  ESF,
  [
    ...baseFields,
    ["Валюта_Key", "Edm.Guid"],
    ["Контрагент_Key", "Edm.Guid"],
    ["СчетФактура", "Edm.String"],
    ["СчетФактура_Type", "Edm.String"],
  ],
  ["Товары"],
);

const INVOICE = "Document_СчетФактураВыданный";
const INVOICE_META = metaFor(
  INVOICE,
  [
    ...baseFields,
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["Контрагент_Key", "Edm.Guid"],
    ["Поставщик_Key", "Edm.Guid"],
    ["Покупатель_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
  ],
  ["Товары"],
);

const DUALCUR = "Document_ДвеВалюты";
const DUALCUR_META = metaFor(
  DUALCUR,
  [...baseFields, ["ВалютаДокумента_Key", "Edm.Guid"], ["Валюта_Key", "Edm.Guid"]],
  [],
);

function setup(metas: EntityMeta[], values: Row[] = []) {
  const getCollection = vi.fn(async (_path: string) => ({ value: values }));
  const getMetadata = vi.fn(async () => ({ entities: new Map(metas.map((m) => [m.entitySet, m])) }));
  const conn = { client: { getCollection }, getMetadata } as unknown as Connection;
  return { conn, getCollection, getMetadata };
}

const paramsOf = (call: string): URLSearchParams => new URL(call, "http://internal.invalid").searchParams;

const orgSource: Row = { Date: "2026-12-10T12:00:00", Организация_Key: ORG };

it("ВидОперации не идёт в фильтр OData, сравнивается локально", async () => {
  const source: Row = {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    ВидОперации: "Товары",
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
  };
  const same: Row = {
    Ref_Key: gid(90),
    Date: "2026-12-01T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    ВидОперации: "Товары",
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
  };
  const otherOp: Row = { ...same, Ref_Key: gid(91), ВидОперации: "Услуги" };
  const meta = metaFor("Document_РеализацияТоваровУслуг", [
    ...baseFields,
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["ВидОперации", "Edm.String"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
  ]);
  const { conn, getCollection } = setup([meta], [otherOp, same]);
  const result = await documentHistory(conn, "Document_РеализацияТоваровУслуг", source);
  const filter = paramsOf(getCollection.mock.calls[0]![0]).get("$filter") ?? "";
  expect(filter).not.toContain("ВидОперации");
  expect(result?.similarDocuments.map((d) => d.id)).toEqual([gid(90)]);
  expect(result?.similarDocuments[0]).toMatchObject({ deleted: false, operation: "Товары" });
  expect(result?.similarDocuments[0]?.matchReasons).toContain("Тот же вид операции");
});

it("удалённый источник — явный отказ без запросов", async () => {
  const { conn, getCollection } = setup([CASH_META], []);
  const result = await documentHistory(conn, CASH, {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    DeletionMark: true,
    Контрагент_Key: PARTY,
  });
  expect(result?.documentHistory.status).toBe("none");
  expect(result?.documentHistory.needsChoice).toBe(false);
  expect(result?.similarDocuments).toEqual([]);
  expect(result?.documentHistory.reason).toMatch(/удаление/);
  expect(getCollection).not.toHaveBeenCalled();
});

it("конфликт валют и слоёв черновика — отказ без запросов", async () => {
  const dual = setup([DUALCUR_META], []);
  const curConflict = await documentHistory(dual.conn, DUALCUR, {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Валюта_Key: CUR2,
    Контрагент_Key: PARTY,
  });
  expect(curConflict?.documentHistory.status).toBe("insufficient_context");
  expect(curConflict?.documentHistory.reason).toMatch(/валют/);
  expect(dual.getCollection).not.toHaveBeenCalled();

  const layered = setup([CASH_META], []);
  const layerConflict = await documentHistory(layered.conn, CASH, {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    fields: { Контрагент_Key: gid(100) },
  });
  expect(layerConflict?.documentHistory.status).toBe("insufficient_context");
  expect(layerConflict?.documentHistory.reason).toMatch(/противоречив/);
  expect(layered.getCollection).not.toHaveBeenCalled();
});

it("составное поле без ссылочного _Type не считается ссылкой", async () => {
  const refVariant: Row = {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Касса_Key: STORE,
    Контрагент: PARTY,
    Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
  };
  const candidate: Row = {
    Ref_Key: gid(90),
    Date: "2026-12-01T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    Касса_Key: STORE,
    Контрагент: PARTY,
    Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
    РасшифровкаПлатежа: [],
  };
  const textVariant: Row = { ...candidate, Ref_Key: gid(91), Контрагент_Type: "Edm.String" };
  const { conn } = setup([CASH_META], [textVariant, candidate]);
  const result = await documentHistory(conn, CASH, refVariant);
  expect(result?.similarDocuments.map((d) => d.id)).toEqual([gid(90)]);
  expect(result?.similarDocuments[0]).toMatchObject({
    deleted: false,
    counterpartyRole: "Контрагент",
    counterpartyRef: PARTY,
  });

  const textSource: Row = { ...refVariant, Контрагент: "Иванова", Контрагент_Type: "Edm.String" };
  const { conn: conn2 } = setup([CASH_META], [candidate]);
  const textResult = await documentHistory(conn2, CASH, textSource);
  expect(textResult?.similarDocuments).toEqual([]);
  expect(textResult?.documentHistory.status).toBe("none");
});

it("ссылки в строках акта сверки читаются через _Type, списки не запрашиваются", async () => {
  const line = (doc: string, type: string): Row => ({
    Дата: "2026-11-01T00:00:00",
    Документ: doc,
    Документ_Type: type,
    Договор_Key: CONTRACT,
    Дебет: 10,
    Кредит: 0,
  });
  const bigTable = Array.from({ length: 100 }, (_, i) =>
    line(i === 5 ? DOCREF : gid(500 + i), "StandardODATA.Document_ПоступлениеТоваровУслуг"),
  );
  const source: Row = {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    ПоДаннымОрганизации: [line(DOCREF, "StandardODATA.Document_ПоступлениеТоваровУслуг")],
  };
  const candidate: Row = {
    Ref_Key: gid(90),
    Number: "12",
    Date: "2026-11-20T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    ПоДаннымОрганизации: bigTable,
    СписокСчетов: [{ Счет_Key: gid(600) }],
  };
  const { conn, getCollection } = setup([ACT_META], [candidate]);
  const result = await documentHistory(conn, ACT, source);
  expect(result?.similarDocuments).toHaveLength(1);
  const doc = result!.similarDocuments[0]!;
  expect(doc.basisRef).toBeNull();
  expect(doc.basisRefs).toContain(DOCREF);
  expect(doc.lineCount).toBe(100);
  expect(doc).toMatchObject({ deleted: false });
  const select = paramsOf(getCollection.mock.calls[0]![0]).get("$select") ?? "";
  expect(select).toContain("ПоДаннымОрганизации");
  expect(select).not.toContain("СписокСчетов");
});

it("текстовый вариант документа в строках не совпадает со ссылочным", async () => {
  const source: Row = {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    ПоДаннымОрганизации: [
      { Дата: "2026-11-01", Документ: DOCREF, Документ_Type: "StandardODATA.Document_СчетФактураВыданный" },
    ],
  };
  const candidate: Row = {
    Ref_Key: gid(90),
    Date: "2026-11-20T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    ПоДаннымОрганизации: [{ Дата: "2026-11-01", Документ: DOCREF, Документ_Type: "Edm.String" }],
  };
  const { conn } = setup([ACT_META], [candidate]);
  const result = await documentHistory(conn, ACT, source);
  expect(result?.similarDocuments).toEqual([]);
});

it("операция бухгалтерии находится по типовой операции без стороны и валюты", async () => {
  const source: Row = {
    ...orgSource,
    Содержание: "Закрытие счёта",
    СуммаОперации: 500,
    ТиповаяОперация_Key: TYPICAL,
  };
  const candidate: Row = {
    Ref_Key: gid(90),
    Number: "Б-1",
    Date: "2026-11-30T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Содержание: "Другое содержание",
    СуммаОперации: 700,
    ТиповаяОперация_Key: TYPICAL,
    ТаблицаРегистровНакопления: [{ Имя: "Взаиморасчеты" }],
  };
  const { conn, getCollection } = setup([OPBUH_META], [candidate]);
  const result = await documentHistory(conn, OPBUH, source);
  expect(result?.similarDocuments).toHaveLength(1);
  expect(result?.similarDocuments[0]).toMatchObject({ deleted: false, currencyRef: null });
  expect(result?.similarDocuments[0]?.matchReasons).toContain("типовая операция");
  const filter = paramsOf(getCollection.mock.calls[0]![0]).get("$filter") ?? "";
  expect(filter).toContain("Posted eq true");
  expect(filter).not.toContain("Валюта");
});

it("зарплата к выплате: только количества строк, без персональных данных", async () => {
  const source: Row = { ...orgSource, ПодразделениеОрганизации_Key: gid(70) };
  const candidate: Row = {
    Ref_Key: gid(90),
    Date: "2026-11-30T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ПодразделениеОрганизации_Key: gid(70),
    Зарплата: [
      { Физлицо_Key: PERSON, НомерКартСчета_Key: CARD, СуммаКВыплате: 100 },
      { Физлицо_Key: gid(71), НомерКартСчета_Key: gid(72), СуммаКВыплате: 200 },
    ],
  };
  const { conn, getCollection } = setup([PAYSLIP_META], [candidate]);
  const result = await documentHistory(conn, PAYSLIP, source);
  expect(result?.similarDocuments).toHaveLength(1);
  const doc = result!.similarDocuments[0]!;
  expect(doc.personalLineCounts).toEqual({ Зарплата: 2 });
  expect(doc.currencyRef).toBeNull();
  expect(doc).toMatchObject({ deleted: false });
  const dumped = JSON.stringify(result);
  expect(dumped).not.toContain(PERSON);
  expect(dumped).not.toContain(CARD);
  expect(dumped).not.toContain(gid(71));
  const filter = paramsOf(getCollection.mock.calls[0]![0]).get("$filter") ?? "";
  expect(filter).not.toContain("Валюта");
});

it("доверенность не выносит ФизЛицо шапки в ответ", async () => {
  const source: Row = {
    ...orgSource,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    ФизЛицо_Key: PERSON,
    ПоДокументу: "Счёт 12",
  };
  const candidate: Row = {
    Ref_Key: gid(90),
    Date: "2026-11-05T10:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    ФизЛицо_Key: PERSON,
    ПоДокументу: "Счёт 12",
    Товары: [],
  };
  const { conn } = setup([ATTORNEY_META], [candidate]);
  const result = await documentHistory(conn, ATTORNEY, source);
  expect(result?.similarDocuments).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain(PERSON);
});

it("эсф фильтруется по Валюта_Key, счёт-фактура — по роли поставщика", async () => {
  const esfSource: Row = { ...orgSource, Валюта_Key: CUR, Контрагент_Key: PARTY };
  const esfCandidate: Row = {
    Ref_Key: gid(90),
    Date: "2026-11-01T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Валюта_Key: CUR,
    Контрагент_Key: PARTY,
    Товары: [],
  };
  const esf = setup([ESF_META], [esfCandidate]);
  const esfResult = await documentHistory(esf.conn, ESF, esfSource);
  expect(esfResult?.similarDocuments.map((d) => d.id)).toEqual([gid(90)]);
  const esfFilter = paramsOf(esf.getCollection.mock.calls[0]![0]).get("$filter") ?? "";
  expect(esfFilter).toContain(`Валюта_Key eq guid'${CUR}'`);

  const invSource: Row = {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    Поставщик_Key: gid(80),
    Покупатель_Key: gid(81),
    ДоговорКонтрагента_Key: CONTRACT,
  };
  const full: Row = {
    Ref_Key: gid(91),
    Date: "2026-11-01T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    Поставщик_Key: gid(80),
    Покупатель_Key: gid(81),
    ДоговорКонтрагента_Key: CONTRACT,
    Товары: [],
  };
  const missingRole: Row = { ...full, Ref_Key: gid(92), Покупатель_Key: gid(82) };
  const inv = setup([INVOICE_META], [missingRole, full]);
  const invResult = await documentHistory(inv.conn, INVOICE, invSource);
  expect(invResult?.similarDocuments.map((d) => d.id)).toEqual([gid(91)]);
  expect(invResult?.similarDocuments[0]).toMatchObject({ deleted: false });
  const invFilter = paramsOf(inv.getCollection.mock.calls[0]![0]).get("$filter") ?? "";
  expect(invFilter).toContain(`Покупатель_Key eq guid'${gid(81)}'`);
});

it("сломанный ответ без ссылок и дат — unavailable, а не none", async () => {
  const source: Row = {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Касса_Key: STORE,
    Контрагент: "Ромашка",
    Основание: "Оплата",
  };
  const broken = setup([CASH_META], [{ junk: 1 }, "строка", null]);
  const result = await documentHistory(broken.conn, CASH, source);
  expect(result?.documentHistory.status).toBe("unavailable");
  expect(result?.similarDocuments).toEqual([]);

  const partial = setup(
    [CASH_META],
    [
      { junk: 2 },
      {
        Ref_Key: gid(90),
        Date: "2026-12-01T12:00:00",
        Posted: true,
        DeletionMark: false,
        Организация_Key: ORG,
        ВалютаДокумента_Key: CUR,
        Касса_Key: STORE,
        Основание: "Оплата",
        РасшифровкаПлатежа: [{ ДоговорКонтрагента_Key: CONTRACT }],
      },
    ],
  );
  const partialResult = await documentHistory(partial.conn, CASH, {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Касса_Key: STORE,
    Основание: "Оплата",
    РасшифровкаПлатежа: [{ ДоговорКонтрагента_Key: CONTRACT }],
  });
  expect(partialResult?.similarDocuments.map((d) => d.id)).toEqual([gid(90)]);
  expect((partialResult?.documentHistory.limitations ?? []).join(" ")).toMatch(/неподходящих/);
});

it("регулярные виды без операции и стороны: списание и счёт на оплату", async () => {
  const writeOffMeta = metaFor(
    "Document_СписаниеТоваров",
    [...baseFields, ["Склад_Key", "Edm.Guid"], ["ПричинаСписания", "Edm.String"]],
    ["Товары", "ИнвентаризационнаяКомиссия"],
  );
  const writeOffSource: Row = {
    ...orgSource,
    Склад_Key: STORE,
    Товары: [{ Номенклатура_Key: ITEM, Количество: 2 }],
  };
  const writeOffCandidate: Row = {
    Ref_Key: gid(93),
    Date: "2026-11-15T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Склад_Key: STORE,
    Товары: [{ Номенклатура_Key: ITEM, Количество: 1 }],
    ИнвентаризационнаяКомиссия: [{ ФизЛицо_Key: PERSON }],
  };
  const writeOff = setup([writeOffMeta], [writeOffCandidate]);
  const writeOffResult = await documentHistory(writeOff.conn, "Document_СписаниеТоваров", writeOffSource);
  expect(writeOffResult?.similarDocuments).toHaveLength(1);
  expect(writeOffResult?.similarDocuments[0]).toMatchObject({
    deleted: false,
    currencyRef: null,
    nomenclatureRefs: [ITEM],
  });
  expect(writeOffResult?.similarDocuments[0]?.personalLineCounts).toEqual({
    ИнвентаризационнаяКомиссия: 1,
  });
  expect(JSON.stringify(writeOffResult)).not.toContain(PERSON);

  const billMeta = metaFor(
    "Document_СчетНаОплатуПокупателю",
    [
      ...baseFields,
      ["ВалютаДокумента_Key", "Edm.Guid"],
      ["Контрагент_Key", "Edm.Guid"],
      ["ДоговорКонтрагента_Key", "Edm.Guid"],
      ["Склад_Key", "Edm.Guid"],
      ["ТипЦен_Key", "Edm.Guid"],
    ],
    ["Товары", "Услуги"],
  );
  const billSource: Row = {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    Товары: [{ Номенклатура_Key: ITEM }],
  };
  const billCandidate: Row = {
    Ref_Key: gid(94),
    Number: "101",
    Date: "2026-11-10T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    Склад_Key: STORE,
    Товары: [{ Номенклатура_Key: ITEM }],
  };
  const bill = setup([billMeta], [billCandidate]);
  const billResult = await documentHistory(bill.conn, "Document_СчетНаОплатуПокупателю", billSource);
  expect(billResult?.similarDocuments.map((d) => d.id)).toEqual([gid(94)]);
  expect(billResult?.similarDocuments[0]).toMatchObject({ deleted: false, operation: null });
  const billFilter = paramsOf(bill.getCollection.mock.calls[0]![0]).get("$filter") ?? "";
  expect(billFilter).not.toContain("ВидОперации");
});

it("без Posted в публикации проведение не проверяется, но приоритет не теряется", async () => {
  const meta = metaFor(
    "Document_ОперацияБух",
    (OPBUH_META.properties.filter((p) => p.name !== "Posted") as MetaProperty[]).map(
      (p): [string, string] => [p.name, p.type],
    ),
    ["ТаблицаРегистровНакопления"],
  );
  const source: Row = { ...orgSource, ТиповаяОперация_Key: TYPICAL };
  const candidate: Row = {
    Ref_Key: gid(90),
    Date: "2026-11-30T12:00:00",
    DeletionMark: false,
    Организация_Key: ORG,
    ТиповаяОперация_Key: TYPICAL,
    ТаблицаРегистровНакопления: [],
  };
  const { conn, getCollection } = setup([meta], [candidate]);
  const result = await documentHistory(conn, "Document_ОперацияБух", source);
  expect(result?.documentHistory.status).toBe("found");
  expect(result?.similarDocuments[0]).toMatchObject({ deleted: false, posted: null });
  expect(result?.documentHistory.scope).toMatchObject({ postedVerified: false });
  const filter = paramsOf(getCollection.mock.calls[0]![0]).get("$filter") ?? "";
  expect(filter).not.toContain("Posted");
});

const BILL = "Document_СчетНаОплатуПокупателю";
const BILL_META = metaFor(
  BILL,
  [
    ...baseFields,
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
    ["Склад_Key", "Edm.Guid"],
    ["ТипЦен_Key", "Edm.Guid"],
  ],
  ["Товары", "Услуги", "ОС"],
);

const SUPPLIER_BILL = "Document_СчетНаОплатуПоставщика";
const SUPPLIER_BILL_META = metaFor(
  SUPPLIER_BILL,
  [
    ...baseFields,
    ["ВалютаДокумента_Key", "Edm.Guid"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
    ["НомерВходящегоДокумента", "Edm.String"],
    ["ДатаВходящегоДокумента", "Edm.DateTime"],
  ],
  ["Товары", "Услуги", "ОС"],
);

const billSource: Row = {
  ...orgSource,
  ВалютаДокумента_Key: CUR,
  Контрагент_Key: PARTY,
  ДоговорКонтрагента_Key: CONTRACT,
  Товары: [{ Номенклатура_Key: ITEM }],
};

const billDraft = (ref: string, changes: Row = {}): Row => ({
  Ref_Key: ref,
  Number: "77",
  Date: "2026-11-05T10:00:00",
  Posted: false,
  DeletionMark: false,
  Организация_Key: ORG,
  ВалютаДокумента_Key: CUR,
  Контрагент_Key: PARTY,
  ДоговорКонтрагента_Key: CONTRACT,
  Товары: [{ Номенклатура_Key: ITEM }],
  ...changes,
});

/** Первая выборка — проведённые, вторая — непроведённые. */
function setupTwo(metas: EntityMeta[], posted: unknown[], drafts: unknown[]) {
  const getCollection = vi.fn(async (path: string) =>
    decodeURIComponent(path).includes("Posted eq false") ? { value: drafts } : { value: posted },
  );
  const getMetadata = vi.fn(async () => ({ entities: new Map(metas.map((m) => [m.entitySet, m])) }));
  const conn = { client: { getCollection }, getMetadata } as unknown as Connection;
  return { conn, getCollection };
}

it("счёт покупателю без проведённых: непроведённые — только справка", async () => {
  const good = billDraft(gid(90));
  const { conn, getCollection } = setupTwo(
    [BILL_META],
    [],
    [
      good,
      billDraft(gid(91), { Posted: true }),
      { ...billDraft(gid(92)), Posted: undefined },
      billDraft(gid(93), { Posted: null }),
      billDraft(gid(94), { DeletionMark: true }),
      billDraft(gid(95), { Date: "2026-12-20T10:00:00" }),
      billDraft(gid(96), { Контрагент_Key: gid(300), ДоговорКонтрагента_Key: gid(301) }),
      billDraft(gid(97), { Товары: [{ Номенклатура_Key: gid(302) }] }),
      billDraft(gid(98)),
    ],
  );
  const result = await documentHistory(conn, BILL, { ...billSource, Ref_Key: gid(98) });
  expect(getCollection).toHaveBeenCalledTimes(2);
  const first = paramsOf(getCollection.mock.calls[0]![0]).get("$filter") ?? "";
  const second = paramsOf(getCollection.mock.calls[1]![0]).get("$filter") ?? "";
  expect(first).toContain("Posted eq true");
  expect(second).toContain("Posted eq false");
  expect(second).toContain("DeletionMark eq false");
  expect(second).toContain(`Организация_Key eq guid'${ORG}'`);
  expect(result?.similarDocuments).toEqual([]);
  expect(result?.relatedDrafts).toHaveLength(1);
  expect(result?.relatedDrafts[0]).toMatchObject({
    id: gid(90),
    entitySet: BILL,
    deleted: false,
    posted: false,
    counterpartyRef: PARTY,
    contractRef: CONTRACT,
    nomenclatureRefs: [ITEM],
  });
  expect(result?.relatedDrafts[0]?.referenceNote).toMatch(/не перенос/);
  expect(result?.relatedDrafts[0]?.matchReasons).toContain("Та же сторона");
  expect(result?.documentHistory).toMatchObject({ status: "none", needsChoice: false });
  expect(result?.documentHistory.scope).toMatchObject({ draftsFound: 1, found: 0 });
  const wording = (result?.documentHistory.limitations ?? []).join(" ");
  expect(wording).toMatch(/справочн/);
  expect(wording).toMatch(/не переносятся/);
});

it("счёт поставщика и алиас счёта покупателю тоже дают справку", async () => {
  const supSource: Row = {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    НомерВходящегоДокумента: "ВХ-9",
    ДатаВходящегоДокумента: "2026-11-01",
    Товары: [{ Номенклатура_Key: ITEM }],
  };
  const supDraft: Row = {
    ...billDraft(gid(90)),
    НомерВходящегоДокумента: "ВХ-9",
    ДатаВходящегоДокумента: "2026-11-01",
  };
  const sup = setupTwo([SUPPLIER_BILL_META], [], [supDraft]);
  const supResult = await documentHistory(sup.conn, SUPPLIER_BILL, supSource);
  expect(supResult?.relatedDrafts.map((d) => d.id)).toEqual([gid(90)]);
  expect(supResult?.relatedDrafts[0]).toMatchObject({ posted: false, incomingNumber: "ВХ-9" });
  expect(supResult?.relatedDrafts[0]?.referenceNote).toMatch(/не перенос/);

  const alias = setupTwo([{ ...BILL_META, entitySet: "Document_СчетПокупателю" }], [], [billDraft(gid(91))]);
  const aliasResult = await documentHistory(alias.conn, "Document_СчетПокупателю", billSource);
  expect(aliasResult?.relatedDrafts.map((d) => d.id)).toEqual([gid(91)]);
  expect(aliasResult?.similarDocuments).toEqual([]);
});

it("проведённые предпочитаются: при них второго запроса нет", async () => {
  const posted = { ...billDraft(gid(90)), Posted: true };
  const { conn, getCollection } = setupTwo([BILL_META], [posted], [billDraft(gid(91))]);
  const result = await documentHistory(conn, BILL, billSource);
  expect(getCollection).toHaveBeenCalledTimes(1);
  expect(result?.similarDocuments.map((d) => d.id)).toEqual([gid(90)]);
  expect(result?.similarDocuments[0]).toMatchObject({ posted: true });
  expect(result?.relatedDrafts).toEqual([]);
  expect(result?.documentHistory.status).toBe("found");
  expect(result?.documentHistory.scope).toMatchObject({ draftsFound: 0 });
});

it("другие виды непроведённые не подбирают", async () => {
  const salesMeta = metaFor(
    "Document_РеализацияТоваровУслуг",
    [
      ...baseFields,
      ["ВалютаДокумента_Key", "Edm.Guid"],
      ["ВидОперации", "Edm.String"],
      ["Контрагент_Key", "Edm.Guid"],
      ["ДоговорКонтрагента_Key", "Edm.Guid"],
    ],
    ["Товары"],
  );
  const source: Row = {
    ...orgSource,
    ВалютаДокумента_Key: CUR,
    ВидОперации: "Товары",
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    Товары: [{ Номенклатура_Key: ITEM }],
  };
  const unposted: Row = {
    Ref_Key: gid(90),
    Date: "2026-11-05T10:00:00",
    Posted: false,
    DeletionMark: false,
    Организация_Key: ORG,
    ВалютаДокумента_Key: CUR,
    ВидОперации: "Товары",
    Контрагент_Key: PARTY,
    ДоговорКонтрагента_Key: CONTRACT,
    Товары: [{ Номенклатура_Key: ITEM }],
  };
  const { conn, getCollection } = setup([salesMeta], [unposted]);
  const result = await documentHistory(conn, "Document_РеализацияТоваровУслуг", source);
  expect(getCollection).toHaveBeenCalledTimes(1);
  expect(result?.similarDocuments).toEqual([]);
  expect(result?.relatedDrafts).toEqual([]);
  expect(result?.documentHistory.status).toBe("none");
});

it("неподтверждённое проведение — не черновик; без Posted второй запрос не идёт", async () => {
  const noConfirm = setupTwo(
    [BILL_META],
    [],
    [
      { ...billDraft(gid(90)), Posted: undefined },
      { ...billDraft(gid(91)), Posted: null },
      { ...billDraft(gid(92)), Posted: "false" },
    ],
  );
  const result = await documentHistory(noConfirm.conn, BILL, billSource);
  expect(result?.relatedDrafts).toEqual([]);
  expect(result?.similarDocuments).toEqual([]);
  expect(result?.documentHistory.status).toBe("none");
  expect(result?.documentHistory.scope).toMatchObject({ draftsFound: 0 });

  const metaNoPosted = metaFor(
    BILL,
    (BILL_META.properties.filter((p) => p.name !== "Posted") as MetaProperty[]).map((p): [string, string] => [
      p.name,
      p.type,
    ]),
    ["Товары", "Услуги", "ОС"],
  );
  const single = setup([metaNoPosted], []);
  const singleResult = await documentHistory(single.conn, BILL, billSource);
  expect(single.getCollection).toHaveBeenCalledTimes(1);
  expect(singleResult?.relatedDrafts).toEqual([]);
  expect(singleResult?.documentHistory.status).toBe("none");
});

it("сомнительная выборка — отказ от справки", async () => {
  const rows = Array.from({ length: 50 }, (_, i) => billDraft(gid(200 + i), { Контрагент_Key: gid(300) }));
  const limited = setupTwo([BILL_META], rows, [billDraft(gid(90))]);
  const limitedResult = await documentHistory(limited.conn, BILL, billSource);
  expect(limitedResult?.documentHistory.status).toBe("insufficient_context");
  expect(limitedResult?.relatedDrafts).toEqual([]);
  expect(limited.getCollection).toHaveBeenCalledTimes(1);

  const broken = setupTwo([BILL_META], [{ junk: 1 }, null], [billDraft(gid(90))]);
  const brokenResult = await documentHistory(broken.conn, BILL, billSource);
  expect(brokenResult?.documentHistory.status).toBe("unavailable");
  expect(brokenResult?.relatedDrafts).toEqual([]);
  expect(broken.getCollection).toHaveBeenCalledTimes(1);
});

it("эсф: составной Товар участвует в сравнении номенклатуры", async () => {
  const refLot: Row = {
    ...orgSource,
    Валюта_Key: CUR,
    Контрагент_Key: PARTY,
    Товары: [{ Товар: ITEM, Товар_Type: "StandardODATA.Catalog_Номенклатура" }],
  };
  const candidate: Row = {
    Ref_Key: gid(90),
    Number: "5",
    Date: "2026-11-01T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Валюта_Key: CUR,
    Контрагент_Key: PARTY,
    Товары: [{ Товар: ITEM, Товар_Type: "StandardODATA.Catalog_Номенклатура" }],
  };
  const { conn } = setup([ESF_META], [candidate]);
  const result = await documentHistory(conn, ESF, refLot);
  expect(result?.similarDocuments.map((d) => d.id)).toEqual([gid(90)]);
  expect(result?.similarDocuments[0]).toMatchObject({ nomenclatureRefs: [ITEM] });
  expect(result?.similarDocuments[0]?.matchReasons).toContain("номенклатура");

  const textRow = setup(
    [ESF_META],
    [{ ...candidate, Ref_Key: gid(91), Товары: [{ Товар: ITEM, Товар_Type: "Edm.String" }] }],
  );
  const textResult = await documentHistory(textRow.conn, ESF, refLot);
  expect(textResult?.similarDocuments).toEqual([]);
  expect(textResult?.relatedDrafts).toEqual([]);
});

it("комплектация: номенклатура шапки участвует в сравнении", async () => {
  const ITEM2 = gid(11);
  const ITEM3 = gid(12);
  const kitMeta = metaFor(
    "Document_КомплектацияНоменклатуры",
    [...baseFields, ["Склад_Key", "Edm.Guid"], ["Номенклатура_Key", "Edm.Guid"]],
    ["Комплектующие"],
  );
  const source: Row = {
    ...orgSource,
    Склад_Key: STORE,
    Номенклатура_Key: ITEM,
    Комплектующие: [{ Номенклатура_Key: ITEM2 }],
  };
  const same: Row = {
    Ref_Key: gid(90),
    Number: "К-1",
    Date: "2026-11-15T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Склад_Key: STORE,
    Номенклатура_Key: ITEM,
    Комплектующие: [{ Номенклатура_Key: ITEM2 }],
  };
  const otherProduct: Row = { ...same, Ref_Key: gid(91), Номенклатура_Key: ITEM3 };
  const { conn } = setup([kitMeta], [otherProduct, same]);
  const result = await documentHistory(conn, "Document_КомплектацияНоменклатуры", source);
  // Оба пересекаются по строкам, но полное совпадение (включая шапку) — только у same.
  expect(result?.similarDocuments.map((d) => d.id)).toEqual([gid(90), gid(91)]);
  expect(result?.similarDocuments[0]?.nomenclatureRefs).toContain(ITEM);
  expect(result?.similarDocuments[0]?.differences).toBeNull();
  expect(result?.similarDocuments[1]?.differences).toContain("Другой состав номенклатуры");
  expect(result?.relatedDrafts).toEqual([]);
});
