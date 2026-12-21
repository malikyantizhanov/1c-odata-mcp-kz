import { expect, it, vi } from "vitest";
import type { Connection } from "../src/context.js";
import { latestInvoiceVat, vatHistory } from "../src/core/prepare/vat-history.js";
import type { EntityMeta, MetaProperty } from "../src/types/odata.js";

type Row = Record<string, unknown>;

// Только синтетика: SCHEMA-примеры GUID, без клиентских данных.
const gid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = gid(1);
const CP = gid(2);
const CUR = gid(3);
const ITEM = gid(4);
const RATE_A = gid(5);
const RATE_B = gid(6);
const RATE_FOREIGN = gid(7);
const EMPTY = "00000000-0000-0000-0000-000000000000";

const SALES = "Document_РеализацияТоваровУслуг";

function metaFor(
  tables: string[] = ["Товары", "Услуги"],
  fields: Array<[string, string]> = [
    ["Ref_Key", "Edm.Guid"],
    ["Date", "Edm.DateTime"],
    ["Posted", "Edm.Boolean"],
    ["DeletionMark", "Edm.Boolean"],
    ["Организация_Key", "Edm.Guid"],
    ["Контрагент_Key", "Edm.Guid"],
    ["ВалютаДокумента_Key", "Edm.Guid"],
  ],
): EntityMeta {
  const properties: MetaProperty[] = [
    ...fields.map(([name, type]): MetaProperty => ({ name, type, nullable: true })),
    ...tables.map((name): MetaProperty => ({
      name,
      type: `Collection(StandardODATA.${SALES}_${name}_RowType)`,
      nullable: true,
    })),
  ];
  return {
    entitySet: SALES,
    properties,
    entityType: SALES,
    class: "document",
    shortName: "РеализацияТоваровУслуг",
    keys: ["Ref_Key"],
    navigations: [],
  };
}

function setup(metas: EntityMeta[], values: Row[] = [], nextLink = false) {
  const page: Row = nextLink ? { value: values, "odata.nextLink": `${SALES}?$skip=40` } : { value: values };
  const getCollection = vi.fn(async (_path: string) => page);
  const rowTypes = new Map(
    ["Товары", "Услуги"].map((table) => [
      SALES + "_" + table + "_RowType",
      ["СтавкаНДС_Key", "Номенклатура_Key"].map((name) => ({ name, type: "Edm.Guid", nullable: true })),
    ]),
  );
  const getMetadata = vi.fn(async () => ({
    entities: new Map(metas.map((m) => [m.entitySet, m])),
    rowTypes,
  }));
  const conn = { client: { getCollection }, getMetadata } as unknown as Connection;
  return { conn, getCollection, getMetadata };
}

const paramsOf = (call: string): URLSearchParams => new URL(call, "http://internal.invalid").searchParams;

const sourceOf = (lines: Row[] = [{ item: ITEM, kind: "goods", candidates: [RATE_A, RATE_B] }]) => ({
  organization: ORG,
  counterparty: CP,
  currency: CUR,
  date: "2026-12-10T12:00:00",
  lines: lines as { item: string; kind: "service" | "goods"; candidates: string[] }[],
});

const salesDoc = (ref: string, changes: Row = {}): Row => ({
  Ref_Key: ref,
  Date: "2026-11-01T12:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: CP,
  ВалютаДокумента_Key: CUR,
  Товары: [],
  Услуги: [],
  ...changes,
});

const goodsRow = (rate: unknown, item = ITEM): Row => ({ Номенклатура_Key: item, СтавкаНДС_Key: rate });
const serviceRow = (rate: unknown, item = ITEM): Row => ({ Номенклатура_Key: item, СтавкаНДС_Key: rate });

it("не делает запросов без строк, области, при одном кандидате и пустом GUID", async () => {
  const empty = await vatHistory({} as Connection, { ...sourceOf(), lines: [] });
  expect(empty).toEqual([]);

  const noScope = setup([metaFor()]);
  const badOrg = await vatHistory(noScope.conn, {
    ...sourceOf(),
    organization: "",
  });
  expect(badOrg).toEqual([{ counts: { [RATE_A]: 0, [RATE_B]: 0 }, complete: false }]);
  const badDate = await vatHistory(noScope.conn, { ...sourceOf(), date: "не дата" });
  expect(badDate[0]?.complete).toBe(false);
  expect(noScope.getCollection).not.toHaveBeenCalled();
  expect(noScope.getMetadata).not.toHaveBeenCalled();

  const single = setup([metaFor()]);
  const one = await vatHistory(single.conn, sourceOf([{ item: ITEM, kind: "goods", candidates: [RATE_A] }]));
  expect(one).toEqual([{ counts: { [RATE_A]: 0 }, complete: true }]);
  const emptyItem = await vatHistory(
    single.conn,
    sourceOf([{ item: EMPTY, kind: "goods", candidates: [RATE_A, RATE_B] }]),
  );
  expect(emptyItem[0]?.complete).toBe(true);
  expect(emptyItem[0]?.confirmed).toBeUndefined();
  expect(single.getCollection).not.toHaveBeenCalled();
  expect(single.getMetadata).not.toHaveBeenCalled();
});

it("подтверждает ставку двумя реализациями одним строгим GET", async () => {
  const { conn, getCollection } = setup(
    [metaFor()],
    [
      salesDoc(gid(90), { Товары: [goodsRow(RATE_A)] }),
      salesDoc(gid(91), { Товары: [goodsRow(RATE_A), { Номенклатура_Key: gid(50), СтавкаНДС_Key: RATE_B }] }),
      salesDoc(gid(92), { Posted: false, Товары: [goodsRow(RATE_A)] }),
      salesDoc(gid(93), { Контрагент_Key: gid(60), Товары: [goodsRow(RATE_A)] }),
      salesDoc(gid(94), { Товары: [{ Номенклатура_Key: gid(61), СтавкаНДС_Key: RATE_A }] }),
    ],
  );
  const [entry] = await vatHistory(conn, sourceOf());
  expect(entry).toEqual({ confirmed: RATE_A, counts: { [RATE_A]: 2, [RATE_B]: 0 }, complete: true });
  expect(getCollection).toHaveBeenCalledTimes(1);
  const params = paramsOf(getCollection.mock.calls[0]![0]);
  expect(getCollection.mock.calls[0]![0].startsWith(SALES)).toBe(true);
  expect(params.get("$filter")).toContain(`Организация_Key eq guid'${ORG}'`);
  expect(params.get("$filter")).toContain(`Контрагент_Key eq guid'${CP}'`);
  expect(params.get("$filter")).toContain(`ВалютаДокумента_Key eq guid'${CUR}'`);
  expect(params.get("$filter")).toContain("Posted eq true");
  expect(params.get("$filter")).toContain("DeletionMark eq false");
  expect(params.get("$filter")).toContain("Date lt datetime'2026-12-10T12:00:00'");
  expect(params.get("$filter")).toContain("Date ge datetime'");
  expect(params.get("$select")).toContain("Товары");
  expect(params.get("$orderby")).toBe("Date desc");
  const top = Number(params.get("$top"));
  expect(top).toBeGreaterThanOrEqual(30);
  expect(top).toBeLessThanOrEqual(50);
});

it("чужой ref и разнобой между документами блокируют автовыбор", async () => {
  const foreign = setup(
    [metaFor()],
    [
      salesDoc(gid(90), { Товары: [goodsRow(RATE_A)] }),
      salesDoc(gid(91), { Товары: [goodsRow(RATE_A)] }),
      salesDoc(gid(92), { Товары: [goodsRow(RATE_FOREIGN)] }),
    ],
  );
  const [blocked] = await vatHistory(foreign.conn, sourceOf());
  expect(blocked?.confirmed).toBeUndefined();
  expect(blocked?.complete).toBe(true);
  expect(blocked?.counts).toEqual({ [RATE_A]: 2, [RATE_B]: 0 });

  const split = setup(
    [metaFor()],
    [salesDoc(gid(90), { Товары: [goodsRow(RATE_A)] }), salesDoc(gid(91), { Товары: [goodsRow(RATE_B)] })],
  );
  const [torn] = await vatHistory(split.conn, sourceOf());
  expect(torn?.confirmed).toBeUndefined();
  expect(torn?.complete).toBe(true);
  expect(torn?.counts).toEqual({ [RATE_A]: 1, [RATE_B]: 1 });
});

it("неоднозначный документ с двумя ставками по позиции блокирует выбор", async () => {
  const { conn } = setup(
    [metaFor()],
    [
      salesDoc(gid(90), { Товары: [goodsRow(RATE_A)] }),
      salesDoc(gid(91), { Товары: [goodsRow(RATE_A), goodsRow(RATE_B)] }),
      salesDoc(gid(92), { Товары: [goodsRow(RATE_A)] }),
    ],
  );
  const [entry] = await vatHistory(conn, sourceOf());
  expect(entry?.confirmed).toBeUndefined();
  expect(entry?.complete).toBe(true);
  expect(entry?.counts).toEqual({ [RATE_A]: 2, [RATE_B]: 0 });
});

it("одного документа мало, пустая выборка — complete без confirmed", async () => {
  const one = setup([metaFor()], [salesDoc(gid(90), { Товары: [goodsRow(RATE_A)] })]);
  const [single] = await vatHistory(one.conn, sourceOf());
  expect(single).toEqual({ counts: { [RATE_A]: 1, [RATE_B]: 0 }, complete: true });

  const none = setup([metaFor()], []);
  const [blank] = await vatHistory(none.conn, sourceOf());
  expect(blank).toEqual({ counts: { [RATE_A]: 0, [RATE_B]: 0 }, complete: true });
});

it("усечение выборки запрещает confirmed даже при двух согласившихся", async () => {
  const { conn } = setup(
    [metaFor()],
    [salesDoc(gid(90), { Товары: [goodsRow(RATE_A)] }), salesDoc(gid(91), { Товары: [goodsRow(RATE_A)] })],
    true,
  );
  const [entry] = await vatHistory(conn, sourceOf());
  expect(entry?.confirmed).toBeUndefined();
  expect(entry?.complete).toBe(false);
  expect(entry?.counts).toEqual({ [RATE_A]: 2, [RATE_B]: 0 });
});

it("цензура ставки одного дубля делает выборку неполной", async () => {
  const { conn } = setup(
    [metaFor()],
    [
      salesDoc(gid(90), { Товары: [goodsRow(RATE_A)] }),
      salesDoc(gid(91), { Товары: [{ Номенклатура_Key: ITEM }] }),
    ],
  );
  const [entry] = await vatHistory(conn, sourceOf());
  expect(entry?.confirmed).toBeUndefined();
  expect(entry?.complete).toBe(false);
  expect(entry?.counts).toEqual({ [RATE_A]: 1, [RATE_B]: 0 });
});

it("цензура через activeDocuments исключает спорный id целиком", async () => {
  const { conn } = setup(
    [metaFor()],
    [
      { ...salesDoc(gid(90)), Товары: [goodsRow(RATE_A)] },
      { ...salesDoc(gid(90)), DeletionMark: true, Товары: [goodsRow(RATE_A)] },
      salesDoc(gid(91), { Товары: [goodsRow(RATE_A)] }),
    ],
  );
  const [entry] = await vatHistory(conn, sourceOf());
  // Спорный Ref_Key снят обеими строками — остался один документ.
  expect(entry?.confirmed).toBeUndefined();
  expect(entry?.counts).toEqual({ [RATE_A]: 1, [RATE_B]: 0 });
  expect(entry?.complete).toBe(true);
});

it("товары и услуги не смешиваются, лишние таблицы не запрашиваются", async () => {
  const { conn, getCollection } = setup(
    [metaFor()],
    [
      salesDoc(gid(90), { Услуги: [serviceRow(RATE_A)] }),
      salesDoc(gid(91), { Услуги: [serviceRow(RATE_A)] }),
    ],
  );
  const [goods, service] = await vatHistory(
    conn,
    sourceOf([
      { item: ITEM, kind: "goods", candidates: [RATE_A, RATE_B] },
      { item: ITEM, kind: "service", candidates: [RATE_A, RATE_B] },
    ]),
  );
  expect(goods).toEqual({ counts: { [RATE_A]: 0, [RATE_B]: 0 }, complete: true });
  expect(service).toEqual({ confirmed: RATE_A, counts: { [RATE_A]: 2, [RATE_B]: 0 }, complete: true });
  expect(getCollection).toHaveBeenCalledTimes(1);

  const onlyGoods = setup([metaFor()], [salesDoc(gid(90), { Товары: [goodsRow(RATE_A)] })]);
  await vatHistory(onlyGoods.conn, sourceOf([{ item: ITEM, kind: "goods", candidates: [RATE_A, RATE_B] }]));
  const select = paramsOf(onlyGoods.getCollection.mock.calls[0]![0]).get("$select") ?? "";
  expect(select).toContain("Товары");
  expect(select).not.toContain("Услуги");
});

it("границы дат и пустые кандидаты чистятся без запросов к каталогам", async () => {
  const { conn, getCollection } = setup(
    [metaFor()],
    [
      salesDoc(gid(90), { Date: "2026-12-10T12:00:00", Товары: [goodsRow(RATE_A)] }),
      salesDoc(gid(91), { Date: "2025-11-01T12:00:00", Товары: [goodsRow(RATE_A)] }),
      salesDoc(gid(92), { Товары: [goodsRow(RATE_A)] }),
    ],
  );
  const [entry] = await vatHistory(
    conn,
    sourceOf([{ item: ITEM, kind: "goods", candidates: [RATE_A, RATE_A, "", EMPTY, RATE_B] }]),
  );
  // Документ на дату источника и старше 370 дней отсечены локально.
  expect(entry).toEqual({ counts: { [RATE_A]: 1, [RATE_B]: 0 }, complete: true });
  expect(getCollection).toHaveBeenCalledTimes(1);
});

it("ошибка 1С и метаданных не роняет подготовку", async () => {
  const broken = setup([metaFor()], [salesDoc(gid(90), { Товары: [goodsRow(RATE_A)] })]);
  broken.getCollection.mockRejectedValueOnce(new Error("Access denied"));
  const [failed] = await vatHistory(broken.conn, sourceOf());
  expect(failed).toEqual({ counts: { [RATE_A]: 0, [RATE_B]: 0 }, complete: false });

  const noMeta = setup([metaFor()]);
  noMeta.getMetadata.mockRejectedValueOnce(new Error("no meta"));
  const [unavailable] = await vatHistory(noMeta.conn, sourceOf());
  expect(unavailable?.complete).toBe(false);
  expect(noMeta.getCollection).not.toHaveBeenCalled();
});

it("без опубликованных полей запросов нет", async () => {
  const noPosted = setup([
    metaFor(
      ["Товары", "Услуги"],
      [
        ["Ref_Key", "Edm.Guid"],
        ["Date", "Edm.DateTime"],
        ["DeletionMark", "Edm.Boolean"],
        ["Организация_Key", "Edm.Guid"],
        ["Контрагент_Key", "Edm.Guid"],
        ["ВалютаДокумента_Key", "Edm.Guid"],
      ],
    ),
  ]);
  const [entry] = await vatHistory(noPosted.conn, sourceOf());
  expect(entry).toEqual({ counts: { [RATE_A]: 0, [RATE_B]: 0 }, complete: false });
  expect(noPosted.getCollection).not.toHaveBeenCalled();

  const noTable = setup([metaFor(["Товары"])]);
  const [goodsOnly] = await vatHistory(
    noTable.conn,
    sourceOf([{ item: ITEM, kind: "service", candidates: [RATE_A, RATE_B] }]),
  );
  expect(goodsOnly).toEqual({ counts: { [RATE_A]: 0, [RATE_B]: 0 }, complete: false });
  expect(noTable.getCollection).not.toHaveBeenCalled();
});

it("не подтверждает ставку, если у одной реализации пропущена запрошенная таблица или повторён ключ", async () => {
  const a = salesDoc(gid(128), { Товары: [goodsRow(RATE_A)] });
  const b = salesDoc(gid(129), { Товары: [goodsRow(RATE_A)] });
  for (const ambiguous of [salesDoc(gid(130), { Товары: null }), { ...b, Товары: [goodsRow(RATE_B)] }]) {
    const { conn } = setup([metaFor()], [a, b, ambiguous]);
    const [v] = await vatHistory(conn, sourceOf());
    expect(v?.complete).toBe(false);
    expect(v?.confirmed).toBeUndefined();
  }
});

it("uses the last active customer invoice across buyers, including unposted documents", async () => {
  const invoice = "Document_СчетНаОплатуПокупателю";
  const row = (n: number, time: string, rate: string) => ({
    Ref_Key: gid(n),
    Date: time,
    Posted: false,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: gid(n + 100),
    Услуги: [{ СтавкаНДС_Key: rate }],
  });
  const { conn } = setup(
    [{ ...metaFor(), entitySet: invoice }],
    [
      row(20, "2026-12-21T09:00:00", RATE_A),
      row(21, "2026-12-21T10:00:00", RATE_B),
      { ...row(22, "2026-12-21T11:00:00", RATE_A), DeletionMark: true },
      { ...row(23, "2026-12-21T12:00:00", RATE_A), Организация_Key: gid(55) },
      row(24, "2026-12-22T00:00:00", RATE_A),
    ],
  );
  expect(await latestInvoiceVat(conn, ORG, "2026-12-21", [RATE_A, RATE_B])).toBe(RATE_B);
});
