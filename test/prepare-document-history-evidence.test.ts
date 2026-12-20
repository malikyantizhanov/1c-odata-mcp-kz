import { expect, it, vi } from "vitest";
import type { Connection } from "../src/context.js";
import { documentHistory } from "../src/core/prepare/document-history.js";
import type { EntityMeta, MetaProperty } from "../src/types/odata.js";

type Row = Record<string, unknown>;

const gid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = gid(1);
const ORG2 = gid(101);
const CUR = gid(2);
const CUR2 = gid(102);
const PARTY = gid(3);
const OTHER = gid(103);
const CONTRACT_A = gid(4);
const CONTRACT_B = gid(104);
const ITEM = gid(5);
const RATE_20 = gid(6);
const RATE_12 = gid(106);
const ACCOUNT = gid(7);

const SALES = "Document_РеализацияТоваровУслуг";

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
    ["СуммаВключаетНДС", "Edm.Boolean"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ДоговорКонтрагента_Key", "Edm.Guid"],
    ["СтавкаНДС_Key", "Edm.Guid"],
    ["СчетДоходовБУ_Key", "Edm.Guid"],
  ],
  ["Товары"],
);

function setup(metas: EntityMeta[], values: Row[] | { value: Row[]; next: string }) {
  const page = Array.isArray(values)
    ? { value: values }
    : { value: values.value, "@odata.nextLink": values.next };
  const getCollection = vi.fn(async (_path: string) => page);
  const getMetadata = vi.fn(async () => ({ entities: new Map(metas.map((m) => [m.entitySet, m])) }));
  const conn = { client: { getCollection }, getMetadata } as unknown as Connection;
  return { conn, getCollection };
}

const source: Row = {
  Date: "2026-12-10T12:00:00",
  Организация_Key: ORG,
  ВалютаДокумента_Key: CUR,
  ВидОперации: "Товары",
  Контрагент_Key: PARTY,
  ДоговорКонтрагента_Key: CONTRACT_A,
  Товары: [{ Номенклатура_Key: ITEM, Количество: 1, Цена: 100 }],
};

const doc = (n: number, changes: Row = {}): Row => ({
  Ref_Key: gid(n),
  Number: String(n),
  Date: "2026-12-01T12:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  ВалютаДокумента_Key: CUR,
  ВидОперации: "Товары",
  СуммаДокумента: 100,
  Контрагент_Key: PARTY,
  ДоговорКонтрагента_Key: CONTRACT_A,
  СтавкаНДС_Key: RATE_20,
  Товары: [{ Номенклатура_Key: ITEM, СтавкаНДС_Key: RATE_20, СчетУчетаБУ_Key: ACCOUNT }],
  ...changes,
});

const evidenceOf = (result: Awaited<ReturnType<typeof documentHistory>>) => {
  expect(result?.counterpartyEvidence).toBeDefined();
  return result!.counterpartyEvidence!;
};

it("поток чужих свежих документов не смешивается: только своя организация и сторона", async () => {
  const flood: Row[] = Array.from({ length: 40 }, (_, i) =>
    doc(200 + i, {
      Date: "2026-12-09T12:00:00",
      Контрагент_Key: OTHER,
      ДоговорКонтрагента_Key: CONTRACT_B,
      СтавкаНДС_Key: RATE_12,
    }),
  );
  const ours = [
    doc(90, { ДоговорКонтрагента_Key: CONTRACT_A }),
    doc(91, { Date: "2026-11-20T12:00:00", ДоговорКонтрагента_Key: CONTRACT_A }),
    // Чужой договор у того же контрагента — виден отдельно, единогласия нет.
    doc(92, { Date: "2026-11-10T12:00:00", ДоговорКонтрагента_Key: CONTRACT_B }),
  ];
  const { conn, getCollection } = setup([SALES_META], [...flood, ...ours]);
  const result = await documentHistory(conn, SALES, source);
  // Сводка не делает новых запросов: один запрос проведённых, как раньше.
  expect(getCollection).toHaveBeenCalledTimes(1);
  const evidence = evidenceOf(result);
  expect(evidence.examined).toBe(3);
  expect(evidence.organizationRef).toBe(ORG);
  expect(evidence.counterpartyRef).toBe(PARTY);
  expect(evidence.counterpartyRole).toBe("Контрагент_Key");
  expect(evidence.status).toBe("mixed");
  expect(evidence.confirmedContract).toBeUndefined();
  expect(evidence.contracts).toEqual([
    { ref: CONTRACT_A, documents: 2 },
    { ref: CONTRACT_B, documents: 1 },
  ]);
  // Чужая ставка и чужие договоры в сводку не попали.
  expect(evidence.vatRates).toEqual([{ ref: RATE_20, documents: 3 }]);
  expect(evidence.contracts.some((c) => [OTHER, RATE_12].includes(c.ref))).toBe(false);
  expect(evidence.note).toMatch(/расходятся|бухгалтер/);
});

it("два единогласных документа подтверждают договор, ставку и счёт", async () => {
  const { conn, getCollection } = setup(
    [SALES_META],
    [
      doc(90, { СчетДоходовБУ_Key: ACCOUNT, СуммаВключаетНДС: true }),
      doc(91, { Date: "2026-11-20T12:00:00", СчетДоходовБУ_Key: ACCOUNT, СуммаВключаетНДС: true }),
    ],
  );
  const result = await documentHistory(conn, SALES, source);
  expect(getCollection).toHaveBeenCalledTimes(1);
  const evidence = evidenceOf(result);
  expect(evidence.status).toBe("confirmed");
  expect(evidence.confirmedContract).toBe(CONTRACT_A);
  expect(evidence.confirmedVatRate).toBe(RATE_20);
  expect(evidence.confirmedAccount).toBe(ACCOUNT);
  expect(evidence.vatIncluded).toEqual({ included: 2, excluded: 0 });
  // TOON без потерь: только JSON-примитивы.
  expect(JSON.parse(JSON.stringify(evidence))).toEqual(evidence);
  expect(result?.similarDocuments.length).toBeGreaterThan(0);
});

it("один документ — single без подтверждений, не для автоподстановки", async () => {
  const { conn } = setup([SALES_META], [doc(90)]);
  const evidence = evidenceOf(await documentHistory(conn, SALES, source));
  expect(evidence.status).toBe("single");
  expect(evidence.examined).toBe(1);
  expect(evidence.confirmedContract).toBeUndefined();
  expect(evidence.confirmedVatRate).toBeUndefined();
  expect(evidence.confirmedAccount).toBeUndefined();
  expect(evidence.note).toMatch(/один раз|вторым документом/);
});

it("нет данных именно этого контрагента — явное absent без чужих сведений", async () => {
  const { conn } = setup(
    [SALES_META],
    [doc(90, { Контрагент_Key: OTHER, ДоговорКонтрагента_Key: CONTRACT_B, СтавкаНДС_Key: RATE_12 })],
  );
  const result = await documentHistory(conn, SALES, source);
  const evidence = evidenceOf(result);
  expect(evidence.status).toBe("absent");
  expect(evidence.examined).toBe(0);
  expect(evidence.contracts).toEqual([]);
  expect(evidence.vatRates).toEqual([]);
  expect(evidence.note).toMatch(/именно этого контрагента/);
  expect(result?.documentHistory.status).toBe("none");
});

it("исключает удалённые, будущие, чужую организацию/валюту/операцию, текущую ссылку", async () => {
  const current = gid(999);
  const rows = [
    doc(90, { ДоговорКонтрагента_Key: CONTRACT_A }),
    doc(91, { Date: "2026-12-10T12:00:00", ДоговорКонтрагента_Key: CONTRACT_A }), // та же секунда — будущее
    doc(92, { Date: "2026-12-10T11:59:59", ДоговорКонтрагента_Key: CONTRACT_A }), // раньше в тот же день — годится
    doc(93, { DeletionMark: true }),
    doc(94, { Posted: false }),
    doc(95, { Организация_Key: ORG2 }),
    doc(96, { ВалютаДокумента_Key: CUR2 }),
    doc(97, { ВидОперации: "Услуги" }),
    { ...doc(98), Ref_Key: current },
  ];
  const withRef = { ...source, Ref_Key: current };
  const { conn } = setup([SALES_META], rows);
  const evidence = evidenceOf(await documentHistory(conn, SALES, withRef));
  expect(evidence.examined).toBe(2);
  expect(evidence.status).toBe("confirmed");
  expect(evidence.confirmedContract).toBe(CONTRACT_A);
});

it("без стороны в источнике — absent, чужие стороны не подмешиваются", async () => {
  const noParty = { ...source };
  delete noParty.Контрагент_Key;
  delete noParty.ДоговорКонтрагента_Key;
  delete noParty.Товары;
  const { conn, getCollection } = setup([SALES_META], [doc(90), doc(91)]);
  const result = await documentHistory(conn, SALES, { ...noParty, ВидОперации: "Товары" });
  expect(getCollection).toHaveBeenCalledTimes(1);
  const evidence = evidenceOf(result);
  expect(evidence.status).toBe("absent");
  expect(evidence.examined).toBe(0);
  expect(evidence.note).toMatch(/нет стороны/);
});

it("предел выборки запрещает подтверждения: partial без confirmed", async () => {
  const full = Array.from({ length: 50 }, (_, i) =>
    doc(200 + i, { Date: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T12:00:00` }),
  );
  const { conn } = setup([SALES_META], { value: full, next: "Document_РеализацияТоваровУслуг?$skip=50" });
  const evidence = evidenceOf(await documentHistory(conn, SALES, source));
  expect(evidence.complete).toBe(false);
  expect(evidence.examined).toBe(50);
  expect(evidence.status).toBe("partial");
  expect(evidence.confirmedContract).toBeUndefined();
  expect(evidence.confirmedVatRate).toBeUndefined();
});

it("select ограничен опубликованными полями, новых запросов ради сводки нет", async () => {
  const { conn, getCollection } = setup([SALES_META], [doc(90), doc(91, { Date: "2026-11-20T12:00:00" })]);
  await documentHistory(conn, SALES, source);
  expect(getCollection).toHaveBeenCalledTimes(1);
  const params = new URL(getCollection.mock.calls[0]![0], "http://internal.invalid").searchParams;
  const select = params.get("$select") ?? "";
  expect(select).toContain("СтавкаНДС_Key");
  expect(select).toContain("Товары");
  expect(select).not.toContain("СчетУчетаБУ_Key");
  expect(select).not.toContain("СчетДоходовНУ_Key");
});
