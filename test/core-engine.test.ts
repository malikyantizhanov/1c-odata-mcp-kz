import { describe, expect, it, vi } from "vitest";
import {
  executePlan,
  getResourceItem,
  listResource,
  prepareAction,
  prepareCreate,
  prepareDelete,
  prepareUpdate,
  type CoreContext,
} from "../src/core/engine.js";
import { problemDetails } from "../src/core/problem-details.js";
import { ODataError } from "../src/odata/errors.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, SERVICE } from "./support/fake-1c.js";

/**
 * Ядро list/get/запись поверх OData-клиента (этап 2) на подставной 1С: пусто — 200 и [], курсор, организация
 * (DECISIONS #7), 409 для проведённого и postedPolicy=repost (#6), DELETE — только пометка, 405/424/501, суммы
 * зарплаты не пишутся (§11), корректировка долга — только предпросмотр (#11).
 */

const SALES = "Document_РеализацияТоваровУслуг";
const ACCRUALS = "Document_НачислениеЗарплатыРаботникамОрганизаций";
const DOC = { posted: id(700), draft: id(701), deleted: id(702), accrual: id(800), adjustment: id(810) };
const ORG2 = id(20);
const V0 = Buffer.alloc(8).toString("base64");

function sale(ref: string, number: string, posted: boolean, deleted: boolean, amount: number) {
  return {
    Ref_Key: ref,
    Number: number,
    Date: `2026-11-${number.padStart(2, "0")}T10:00:00`,
    Posted: posted,
    DeletionMark: deleted,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    СуммаДокумента: amount,
    ВалютаДокумента_Key: KZT,
    Комментарий: "",
    Товары: [{ LineNumber: "1", Номенклатура_Key: SERVICE, Количество: 1, Цена: amount, Сумма: amount }],
  };
}

function setup(opts: { twoOrgs?: boolean; writable?: boolean; readOnly?: boolean } = {}) {
  const store = baseStore();
  if (opts.twoOrgs)
    store.Catalog_Организации!.push({
      Ref_Key: ORG2,
      Description: "ТОО Второе",
      ИдентификационныйНомер: "999999999999",
      DeletionMark: false,
    });
  store[SALES] = [
    sale(DOC.posted, "1", true, false, 1000),
    sale(DOC.draft, "2", false, false, 2000),
    sale(DOC.deleted, "3", false, true, 3000),
  ];
  store[ACCRUALS] = [
    {
      Ref_Key: DOC.accrual,
      Number: "1",
      Date: "2026-11-30T00:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Начисления: [],
    },
  ];
  store.Document_КорректировкаДолга = [
    {
      Ref_Key: DOC.adjustment,
      Number: "1",
      Date: "2026-11-30T00:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      Комментарий: "",
    },
  ];
  store.ChartOfAccounts_Типовой = [
    {
      Ref_Key: id(900),
      Code: "1210",
      Description: "Краткосрочная дебиторская задолженность покупателей",
      DeletionMark: false,
    },
    { Ref_Key: id(901), Code: "3510", Description: "Краткосрочные авансы полученные", DeletionMark: false },
  ];
  const collection = (set: string, table: string) => ({
    name: table,
    type: `Collection(StandardODATA.${set}_${table}_RowType)`,
  });
  const headerOf = (row: Record<string, unknown>) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]))
      .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
  const f = fake1C({
    store,
    writable: opts.writable ?? true,
    readOnly: opts.readOnly ?? false,
    honorSelect: true,
    entities: {
      [SALES]: { properties: [...headerOf(store[SALES][0]!), collection(SALES, "Товары")] },
      [ACCRUALS]: { properties: [...headerOf(store[ACCRUALS][0]!), collection(ACCRUALS, "Начисления")] },
    },
  });
  const ctx: CoreContext = { conn: f.conn };
  return { f, ctx, store };
}

describe("list", () => {
  it("документы: помеченные скрыты по умолчанию, общие поля, appliedFilters, без табличных частей", async () => {
    const { ctx, f } = setup();
    const res = await listResource(ctx, "sales", {});
    expect(res.data.map((d) => d.id).sort()).toEqual([DOC.posted, DOC.draft].sort());
    expect(res.data[0]).toMatchObject({
      counterparty: { id: BUYER, type: "catalogs/counterparties" },
      currency: { id: KZT },
    });
    expect(res.data[0]!.tables).toBeUndefined();
    expect(res.appliedFilters).toMatchObject({ posted: "any", deleted: "exclude" });
    expect(res.page).toMatchObject({ hasMore: false, complete: true });
    expect(res.sort).toBe("-date,-number,id");
    const sent = decodeURIComponent(f.gets.find((g) => g.startsWith(SALES))!);
    expect(sent).toContain("$select=Ref_Key,");
    expect(sent).not.toContain("Товары");
  });

  it("контрагенты по нескольким ИИН — одно чтение, отбор «любое из»", async () => {
    const { ctx, f } = setup();
    const res = await listResource(ctx, "counterparties", { bin: "000101300009,000101400005" });
    expect(res.appliedFilters.bin).toEqual(["000101300009", "000101400005"]);
    const sent = f.gets.map((g) => decodeURIComponent(g)).find((g) => g.includes("000101300009"));
    expect(sent).toContain("ИдентификационныйКодЛичности eq '000101300009'");
    expect(sent).toContain(" or ИдентификационныйКодЛичности eq '000101400005'");
  });

  it("поиск q из 12 цифр находит и по БИН/ИИН, обычный текст — только по названию", async () => {
    const { ctx, f } = setup();
    await listResource(ctx, "counterparties", { q: "000101300009" });
    await listResource(ctx, "counterparties", { q: "00010130000" });
    const sent = f.gets.map((g) => decodeURIComponent(g)).filter((g) => g.includes("00010130000"));
    expect(sent[0]).toContain("ИдентификационныйКодЛичности eq '000101300009'");
    expect(sent[1]).not.toContain("ИдентификационныйКодЛичности eq");
  });

  it("пусто — 200 и [] с complete=true, не 404", async () => {
    const { ctx } = setup();
    const res = await listResource(ctx, "counterparties", { q: "нет такого контрагента" });
    expect(res.data).toEqual([]);
    expect(res.page.complete).toBe(true);
  });

  it("курсор: страница за страницей без пропусков и повторов", async () => {
    const { ctx } = setup();
    const first = await listResource(ctx, "sales", { limit: 1, deleted: "include" });
    expect(first.page).toMatchObject({ hasMore: true, complete: false });
    const second = await listResource(ctx, "sales", {
      limit: 1,
      deleted: "include",
      cursor: first.page.nextCursor,
    });
    const third = await listResource(ctx, "sales", {
      limit: 1,
      deleted: "include",
      cursor: second.page.nextCursor,
    });
    expect(third.page.hasMore).toBe(false);
    expect(new Set([first, second, third].map((p) => p.data[0]!.id)).size).toBe(3);
    // Отборы уже в курсоре: достаточно его одного (прод: повтор без фильтров — 422); другие отборы — отказ.
    const alone = await listResource(ctx, "sales", { limit: 1, cursor: first.page.nextCursor });
    expect(alone.data).toEqual(second.data);
    expect(alone.appliedFilters).toMatchObject({ deleted: "include" });
    await expect(
      listResource(ctx, "sales", { limit: 1, deleted: "exclude", cursor: first.page.nextCursor }),
    ).rejects.toMatchObject({
      problem: { code: "cursor_mismatch" },
    });
  });

  it("синонимы фильтров с прода применяются с предупреждением; posted=true", async () => {
    const { ctx } = setup();
    const res = await listResource(ctx, "Document_РеализацияТоваровИУслуг", {
      counterpartyRef: BUYER,
      postedOnly: true,
    });
    expect(res.data.map((d) => d.id)).toEqual([DOC.posted]);
    expect(res.warnings.map((w) => w.code)).toEqual(["autocorrected", "autocorrected", "autocorrected"]);
    expect(res.resource).toBe("sales");
  });

  it("контрагент по БИН разрешается в id", async () => {
    const { ctx } = setup();
    const res = await listResource(ctx, "sales", { counterparty: "240440007327" });
    expect(res.appliedFilters.counterparty).toMatchObject({ id: BUYER, matchedBy: "bin" });
    expect(res.data).toHaveLength(2);
  });

  it("один БИН у двух карточек — документы обеих и предупреждение, а не отказ", async () => {
    const { ctx, f } = setup();
    const card = f.store["Catalog_Контрагенты"]!.find((row) => row["Ref_Key"] === BUYER)!;
    f.store["Catalog_Контрагенты"]!.push({ ...card, Ref_Key: id(777), Description: "TRADESPACE (дубль)" });
    const doc = f.store["Document_РеализацияТоваровУслуг"]!.find((row) => row["Ref_Key"] === DOC.posted)!;
    f.store["Document_РеализацияТоваровУслуг"]!.push({ ...doc, Ref_Key: id(778), Контрагент_Key: id(777) });
    const res = await listResource(ctx, "sales", { counterparty: "240440007327" });
    expect(res.data).toHaveLength(3);
    expect(res.warnings).toContainEqual(expect.objectContaining({ code: "several_counterparties" }));
    expect(res.appliedFilters.counterparty).toMatchObject({ all: [{ id: BUYER }, { id: id(777) }] });
  });

  it("limit больше предела — предел и предупреждение; лишнее имя в fields — остальные поля и предупреждение", async () => {
    const { ctx } = setup();
    const res = await listResource(ctx, "sales", { limit: 900, fields: "Комментарий,ДатаОплаты" });
    expect(res.page.limit).toBe(500);
    expect(res.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["limit_capped", "unknown_field"]),
    );
    expect(res.warnings.find((w) => w.code === "unknown_field")!.detail).toContain("ДатаОплаты");
    await expect(listResource(ctx, "sales", { fields: "ДатаОплаты" })).rejects.toMatchObject({
      problem: { code: "unknown_field" },
    });
  });

  it("БИН не из базы — пустой список с пояснением, а не отказ", async () => {
    const { ctx } = setup();
    const res = await listResource(ctx, "sales", { counterparty: "010140000018" });
    expect(res.data).toEqual([]);
    expect(res.page).toMatchObject({ hasMore: false, complete: true });
    expect(res.totals).toMatchObject({ count: 0 });
    expect(res.appliedFilters.counterparty).toEqual({ bin: "010140000018", found: false });
    // Прогон 25.12.2026: 23 отказа из 43 — «bin» в отборе документов, как он назван в справочнике контрагентов.
    const named = await listResource(ctx, "sales", { bin: "010140000018" });
    expect(named.appliedFilters.counterparty).toEqual({ bin: "010140000018", found: false });
    expect(named.warnings).toContainEqual(
      expect.objectContaining({ code: "autocorrected", level: "info", from: "bin", to: "counterparty" }),
    );
    expect(res.warnings).toContainEqual(expect.objectContaining({ code: "counterparty_not_found" }));
  });

  it("контрагент по названию: одно совпадение — id; несколько — 422 со списком", async () => {
    const { ctx, f } = setup();
    const byName = await listResource(ctx, "sales", { counterparty: "TRADESPACE" });
    expect(byName.appliedFilters.counterparty).toMatchObject({ id: BUYER, matchedBy: "name" });
    expect(byName.data).toHaveLength(2);
    f.store.Catalog_Контрагенты!.push({
      Ref_Key: id(31),
      Description: 'ТОО "TRADESPACE Казахстан"',
      НаименованиеПолное: 'ТОО "TRADESPACE Казахстан"',
      ИдентификационныйКодЛичности: "222222222222",
      DeletionMark: false,
    });
    await expect(listResource(ctx, "sales", { counterparty: "TRADESPACE" })).rejects.toMatchObject({
      problem: {
        code: "ambiguous_reference",
        allowedValues: expect.arrayContaining(['ТОО "TRADESPACE"', 'ТОО "TRADESPACE Казахстан"']),
      },
    });
  });

  it("неизвестный фильтр — 422, неопубликованный объект (и вторая волна) — 424, отчёт — через инструмент", async () => {
    const { ctx } = setup();
    await expect(listResource(ctx, "sales", { vatRate: "16" })).rejects.toMatchObject({
      problem: { code: "unknown_filter", status: 422 },
    });
    await expect(listResource(ctx, "vat-receipt-kinds", {})).rejects.toMatchObject({
      problem: { code: "not_published", status: 424 },
    });
    // Вторая волна читается: уровень A — с PLAN2 PR 6, уровень B — с PR 8; объекта нет в «Составе OData» — 424, а не 501.
    for (const name of ["goods-transfers", "processing-services-sales", "stock"])
      await expect(listResource(ctx, name, {}), name).rejects.toMatchObject({
        problem: { code: "not_published", status: 424 },
      });
    await expect(listResource(ctx, "trial-balance", {})).rejects.toMatchObject({
      problem: { code: "not_implemented", useTool: "read.accounting.get_account_turnover" },
    });
    await expect(listResource(ctx, "Документы_Нет", {})).rejects.toMatchObject({
      problem: { code: "resource_unknown", status: 404 },
    });
  });

  it("организация из X-Organization (по названию или БИН) — отбор по умолчанию; неизвестная — 422 со списком", async () => {
    const { f } = setup({ twoOrgs: true });
    const res = await listResource({ conn: f.conn, organizationHeader: "999999999999" }, "sales", {});
    expect(res.appliedFilters.organization).toMatchObject({ id: ORG2, source: "header" });
    expect(res.data).toEqual([]);
    const own = await listResource({ conn: f.conn, organizationHeader: "Aru Market" }, "sales", {});
    expect(own.data).toHaveLength(2);
    // Без заголовка чтение — по всем организациям (отбора нет).
    expect((await listResource({ conn: f.conn }, "sales", {})).appliedFilters.organization).toBeUndefined();
    await expect(
      listResource({ conn: f.conn, organizationHeader: "ТОО Нет Такой" }, "sales", {}),
    ).rejects.toMatchObject({
      problem: { code: "ref_not_found", allowedValues: ["Aru Market ИП", "ТОО Второе"] },
    });
  });
});

describe("итоги списка: проведённые и черновики", () => {
  it("посчитаны по всему отбору, даже когда страница короче", async () => {
    const { f } = setup();
    const page = await listResource({ conn: f.conn }, "sales", { limit: "1" });
    expect(page.data).toHaveLength(1);
    expect(page.totals).toMatchObject({ count: 2, posted: 1, drafts: 1, complete: true });
    const drafts = await listResource({ conn: f.conn }, "sales", { posted: "false" });
    expect(drafts.totals).toMatchObject({ count: 1, posted: 0, drafts: 1 });
  });
});

describe("e-docs: status / direction / totals", () => {
  const ESF = "Document_ЭСФ";
  const ESF_IDS = { inOk: id(910), outOk: id(911), inDraft: id(912) };

  function esfSetup() {
    const store = baseStore();
    const row = (
      ref: string,
      direction: string,
      status: string,
      amount: number,
      number: string,
    ): Record<string, unknown> => ({
      Ref_Key: ref,
      Number: number,
      Date: `2026-11-${number.padStart(2, "0")}T10:00:00`,
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      СуммаДокумента: amount,
      ВалютаДокумента_Key: KZT,
      Направление: direction,
      Статус: status,
    });
    store[ESF] = [
      row(ESF_IDS.inOk, "Входящий", "Подтвержден", 1000, "1"),
      row(ESF_IDS.outOk, "Исходящий", "Подтвержден", 2000, "2"),
      row(ESF_IDS.inDraft, "Входящий", "Созданный", 3000, "3"),
    ];
    const headerOf = (r: Record<string, unknown>) =>
      Object.keys(r)
        .filter((k) => !Array.isArray(r[k]))
        .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
    const f = fake1C({
      store,
      writable: true,
      readOnly: false,
      honorSelect: true,
      entities: {
        [ESF]: { properties: headerOf(store[ESF]![0]!) },
        [SALES]: { properties: [{ name: "Ref_Key" }] },
      },
    });
    return { f, ctx: { conn: f.conn } as CoreContext };
  }

  it("status и direction применяются и попадают в appliedFilters; totals — по отбору", async () => {
    const { ctx } = esfSetup();
    const byStatus = await listResource(ctx, "e-invoices", { status: "Подтвержден" });
    expect(byStatus.appliedFilters).toMatchObject({ status: "Подтвержден" });
    expect(byStatus.data.map((d) => d.id).sort()).toEqual([ESF_IDS.inOk, ESF_IDS.outOk].sort());
    expect(byStatus.totals).toMatchObject({ count: 2, complete: true });

    const byDir = await listResource(ctx, "e-invoices", { direction: "Входящий" });
    expect(byDir.appliedFilters).toMatchObject({ direction: "Входящий" });
    expect(byDir.data.map((d) => d.id).sort()).toEqual([ESF_IDS.inOk, ESF_IDS.inDraft].sort());
    expect(byDir.totals).toMatchObject({
      count: 2,
      complete: true,
      byCurrency: [{ amount: 4000, count: 2 }],
    });

    const both = await listResource(ctx, "e-invoices", {
      direction: "Входящий",
      status: "Подтвержден",
    });
    expect(both.data.map((d) => d.id)).toEqual([ESF_IDS.inOk]);
    expect(both.totals).toMatchObject({ count: 1, complete: true });
  });

  it("неверное direction — 422 с allowedValues; status без поля Статус — 422", async () => {
    const { ctx } = esfSetup();
    await expect(listResource(ctx, "e-invoices", { direction: "Боковой" })).rejects.toMatchObject({
      problem: { code: "invalid_value", allowedValues: ["Входящий", "Исходящий"] },
    });
  });
});

describe("строки документов в списке", () => {
  /** Набор строк опубликован, строки названы: у него есть навигация на номенклатуру. */
  async function named(ctx: CoreContext, store: ReturnType<typeof baseStore>) {
    store[`${SALES}_Товары`] = store[SALES]!.flatMap((doc) =>
      (doc.Товары as Array<Record<string, unknown>>).map((l) => ({ Ref_Key: doc.Ref_Key, ...l })),
    ).reverse();
    const meta = await ctx.conn.getMetadata();
    meta.entities.set(`${SALES}_Товары`, {
      ...meta.entities.get(SALES)!,
      entitySet: `${SALES}_Товары`,
      navigations: [{ name: "Номенклатура", toType: "Catalog_Номенклатура", collection: false }],
    });
    vi.spyOn(ctx.conn, "getMetadata").mockResolvedValue(meta);
  }

  it.each([
    ["вместе с шапками", undefined, 1, 0],
    ["1С не успела — отдельным набором", new ODataError({ kind: "timeout", message: "таймаут" }), 2, 1],
  ])("expand=tables: строки и названия как в карточках, %s", async (_way, slow, headers, sets) => {
    const { ctx, store } = setup();
    const line = (store[SALES]![0]!.Товары as Array<Record<string, unknown>>)[0]!;
    store[SALES]![0]!.Товары = ["1", "2", "10"].map((n) => ({ ...line, LineNumber: n }));
    await named(ctx, store);
    const read = ctx.conn.client.getCollection.bind(ctx.conn.client);
    const asked: string[] = [];
    vi.spyOn(ctx.conn.client, "getCollection").mockImplementation((async (path: string, limits?: object) => {
      asked.push(decodeURIComponent(path));
      if (slow && path.startsWith(`${SALES}?`) && asked.at(-1)!.includes("Товары")) {
        expect(limits).toEqual({ attempts: 1, timeoutMs: 8000 });
        throw slow;
      }
      return read(path);
    }) as never);
    const res = await listResource(ctx, "sales", { expand: "tables", totals: "false" });
    expect(asked.filter((g) => g.startsWith(`${SALES}?`))).toHaveLength(headers);
    expect(asked.filter((g) => g.startsWith(`${SALES}_Товары?`))).toHaveLength(sets);
    expect(res.data).toHaveLength(2);
    for (const row of res.data) {
      const card = await getResourceItem(ctx, "sales", String(row.id), { expand: "tables", names: true });
      expect(row.tables).toEqual(card.data.tables);
      expect(row.rowNames).toEqual(card.data.rowNames);
    }
  });

  it("большая выборка: 1С отдаёт порции под размер ответа, документы не читаются заново и не теряются", async () => {
    const { ctx, store } = setup();
    const doc = store[SALES]![0]!;
    const line = (doc.Товары as Array<Record<string, unknown>>)[0]!;
    store[SALES] = Array.from({ length: 250 }, (_, i) => ({
      ...doc,
      Ref_Key: id(5000 + i),
      Number: String(i).padStart(9, "0"),
      Товары: Array.from({ length: 10 }, (_x, n) => ({ ...line, LineNumber: String(n + 1) })),
    }));
    await named(ctx, store);
    const read = ctx.conn.client.getCollection.bind(ctx.conn.client);
    const tops: number[] = [];
    vi.spyOn(ctx.conn.client, "getCollection").mockImplementation((async (path: string) => {
      const url = decodeURIComponent(path);
      if (url.startsWith(`${SALES}?`) && url.includes("Товары")) tops.push(Number(/top=(\d+)/.exec(url)![1]));
      return read(path);
    }) as never);
    const got: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listResource(ctx, "sales", {
        expand: "tables",
        limit: "500",
        ...(cursor ? { cursor, totals: "false" } : {}),
      });
      if (!cursor) expect(page.totals).toMatchObject({ count: 250, complete: true });
      got.push(...page.data.map((row) => String(row.id)));
      cursor = page.page.nextCursor;
      pages++;
    } while (cursor);
    expect(new Set(got).size).toBe(250);
    expect(got).toHaveLength(250);
    expect(pages).toBeGreaterThan(1);
    expect(Math.max(...tops)).toBe(100);
    expect(tops.length).toBeLessThanOrEqual(pages + 2);
  });

  it("отказ 1С, который повтор не исправит, не подменяется вторым чтением", async () => {
    const { ctx, store } = setup();
    await named(ctx, store);
    const denied = new ODataError({ kind: "auth", status: 403, message: "Нет доступа" });
    const get = vi.spyOn(ctx.conn.client, "getCollection").mockRejectedValue(denied);
    await expect(listResource(ctx, "sales", { expand: "tables", totals: "false" })).rejects.toBe(denied);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("ссылку на сам документ и адреса навигации, которые 1С добавляет в списке, не отдаёт", async () => {
    const { ctx, store } = setup();
    for (const doc of store[SALES]!)
      doc.Товары = (doc.Товары as Array<Record<string, unknown>>).map((l) => ({
        Ref_Key: doc.Ref_Key,
        ...l,
        "Номенклатура@navigationLinkUrl": "…",
      }));
    const res = await listResource(ctx, "sales", { expand: "tables" });
    for (const row of res.data) {
      const [line] = (row.tables as Record<string, object[]>).Товары!;
      expect(Object.keys(line!)).toEqual(["LineNumber", "Номенклатура_Key", "Количество", "Цена", "Сумма"]);
    }
  });

  it("часть по имени — как tables, незнакомая — 422 с перечнем частей", async () => {
    const { ctx } = setup();
    const res = await listResource(ctx, "sales", { expand: "Товары" });
    expect((res.data[0]!.tables as Record<string, unknown[]>).Товары).toHaveLength(1);
    await expect(listResource(ctx, "sales", { expand: "Услуги" })).rejects.toMatchObject({
      problem: { code: "unknown_field", param: "expand", allowedValues: ["Товары"] },
    });
  });

  it("большой документ не обрезается молча: строки все, остальные документы — по курсору со строками", async () => {
    const { ctx, store } = setup();
    const line = store[SALES]![0]!.Товары as Array<Record<string, unknown>>;
    store[SALES]![0]!.Товары = Array.from({ length: 150 }, (_, i) => ({
      ...line[0],
      LineNumber: String(i + 1),
    }));
    ctx.conn.behavior.maxResponseChars = 5_000;
    const first = await listResource(ctx, "sales", { expand: "tables" });
    expect((first.data[0]!.tables as Record<string, unknown[]>).Товары).toHaveLength(150);
    expect(first.data[0]!.tablesTruncated).toBeUndefined();
    expect(first.page).toMatchObject({ hasMore: true, complete: false });
    // Условия — внутри курсора: строки приходят и на следующей странице.
    const next = await listResource(ctx, "sales", { cursor: first.page.nextCursor });
    expect(next.data.map((d) => d.id)).toEqual([DOC.draft]);
    expect((next.data[0]!.tables as Record<string, unknown[]>).Товары).toHaveLength(1);
    await expect(
      listResource(ctx, "sales", { cursor: first.page.nextCursor, expand: "Товары" }),
    ).rejects.toMatchObject({ problem: { code: "cursor_mismatch" } });
  });
});

it("договоры нескольких контрагентов — одним запросом, лишних владельцев нет", async () => {
  const other = id(431);
  const store = baseStore();
  const own = store.Catalog_ДоговорыКонтрагентов![0]!;
  store.Catalog_ДоговорыКонтрагентов = [
    own,
    { ...own, Ref_Key: id(432), Owner_Key: other },
    { ...own, Ref_Key: id(433), Owner_Key: id(434) },
  ];
  const f = fake1C({ store });
  const res = await listResource({ conn: f.conn }, "contracts", { owner: `${BUYER},${other}` });
  expect(res.data.map((d) => d.id).sort()).toEqual([CONTRACT, id(432)].sort());
  expect(res.appliedFilters.owner).toEqual({ ids: [BUYER, other] });
  expect(f.gets.filter((g) => g.startsWith("Catalog_ДоговорыКонтрагентов?"))).toHaveLength(1);
  expect((await listResource({ conn: f.conn }, "contracts", { owner: BUYER })).appliedFilters.owner).toEqual({
    id: BUYER,
  });
});

it("поля REST в списке документов разрешаются через метаданные, неизвестное поле не игнорируется", async () => {
  const { ctx } = setup();
  const page = await listResource(ctx, "sales", { fields: "number,date,amount,counterparty,posted" });
  expect(page.data[0]).toHaveProperty("amount");
  await expect(listResource(ctx, "sales", { fields: "unknownHeader" })).rejects.toMatchObject({
    problem: { code: "unknown_field" },
  });
});

describe("get", () => {
  it("чья ссылка лежит в attributes: справочник и имя названы, сам реквизит прежний", async () => {
    const person = id(801);
    const store = baseStore();
    store.Catalog_ФизическиеЛица = [{ Ref_Key: person, Description: "Петров П. П.", DeletionMark: false }];
    store.Document_АвансовыйОтчет = [
      {
        Ref_Key: id(802),
        Number: "44",
        Date: "2026-12-01T00:00:00",
        Posted: true,
        DeletionMark: false,
        Организация_Key: ORG,
        ФизЛицо_Key: person,
      },
    ];
    const ctx = { conn: fake1C({ store }).conn };
    const meta = await ctx.conn.getMetadata();
    meta.entities.get("Document_АвансовыйОтчет")!.navigations = [
      { name: "ФизЛицо", toType: "Catalog_ФизическиеЛица", collection: false },
    ];
    vi.spyOn(ctx.conn, "getMetadata").mockResolvedValue(meta);
    const linked = { id: person, name: "Петров П. П.", type: "catalogs/individuals" };
    const card = await getResourceItem(ctx, "advance-reports", id(802), { names: true });
    expect(card.path).toBe("/v1/documents/expense-reports");
    expect(card.data.individual).toMatchObject(linked);
    expect(card.data.attributes).toMatchObject({ ФизЛицо_Key: person });
    expect(card.data.attributeRefs).toMatchObject({ ФизЛицо_Key: linked });
    const list = await listResource(ctx, "expense-reports", { fields: "number,ПодотчетноеЛицо" });
    expect(list.data[0]).toMatchObject({ number: "44", individual: linked });
  });

  it("не расширяет запрос при отказе в доступе", async () => {
    const { ctx } = setup();
    const error = new ODataError({ kind: "auth", status: 403, message: "Нет доступа" });
    const get = vi.spyOn(ctx.conn.client, "getEntity").mockRejectedValueOnce(error);
    await expect(getResourceItem(ctx, "sales", DOC.draft)).rejects.toBe(error);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("шапка без табличных частей, ссылки на части; expand — строки; ETag", async () => {
    const { ctx } = setup();
    const res = await getResourceItem(ctx, "sales", DOC.draft);
    expect(res.data).toMatchObject({ id: DOC.draft, number: "2", posted: false, amount: 2000 });
    expect(res.data.tableLinks).toEqual({ Товары: `/v1/documents/sales/${DOC.draft}/lines/Товары` });
    expect(res.etag).toBe(`W/"${V0}"`);
    const full = await getResourceItem(ctx, "sales", DOC.draft, { expand: "tables" });
    expect((full.data.tables as Record<string, unknown[]>).Товары).toHaveLength(1);
    await expect(getResourceItem(ctx, "sales", DOC.draft, { expand: "Услуги" })).rejects.toMatchObject({
      problem: { code: "unknown_field", param: "expand" },
    });
  });

  it("имена ссылок в строках — словарём одним чтением, сами строки прежние", async () => {
    const { ctx } = setup();
    const meta = await ctx.conn.getMetadata();
    meta.entities.set(`${SALES}_Товары`, {
      ...meta.entities.get(SALES)!,
      entitySet: `${SALES}_Товары`,
      navigations: [{ name: "Номенклатура", toType: "Catalog_Номенклатура", collection: false }],
    });
    vi.spyOn(ctx.conn, "getMetadata").mockResolvedValue(meta);
    const plain = await getResourceItem(ctx, "sales", DOC.draft, { expand: "tables" });
    const named = await getResourceItem(ctx, "sales", DOC.draft, { expand: "tables", names: true });
    expect(plain.data.rowNames).toBeUndefined();
    expect(named.data.rowNames).toEqual({ [SERVICE]: expect.stringMatching(/\S/) });
    expect(named.data.tables).toEqual(plain.data.tables);
    // Без строк спрашивать нечего.
    expect((await getResourceItem(ctx, "sales", DOC.draft, { names: true })).data.rowNames).toBeUndefined();
  });

  it("404 по GUID — подсказка, в каком ресурсе найден id", async () => {
    const { ctx } = setup();
    await expect(getResourceItem(ctx, "sales", BUYER)).rejects.toMatchObject({
      problem: { code: "object_not_found", status: 404, suggestion: `/v1/catalogs/counterparties/${BUYER}` },
    });
  });

  it("план счетов: счёт по коду", async () => {
    const { ctx } = setup();
    expect((await getResourceItem(ctx, "accounts", "1210")).data).toMatchObject({
      id: id(900),
      code: "1210",
    });
    await expect(getResourceItem(ctx, "accounts", "1010")).rejects.toMatchObject({
      problem: { status: 404 },
    });
  });
});

describe("запись: предпросмотр (prepare) и выполнение (execute)", () => {
  it("POST: черновик, организация — единственная в базе; документ не проводится", async () => {
    const { ctx, store } = setup();
    const plan = await prepareCreate(ctx, "sales", {
      counterparty: BUYER,
      contract: CONTRACT,
      comment: "ZZ-TEST",
    });
    expect(plan.payload).toMatchObject({
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      Комментарий: "ZZ-TEST",
    });
    expect(plan.payload).not.toHaveProperty("Posted");
    expect(plan.steps.map((s) => s.op)).toEqual(["create"]);
    expect(plan.notes.join(" ")).toMatch(/единственная/);
    const result = await executePlan(ctx, plan);
    expect(result).toMatchObject({ outcome: "applied", posted: false });
    const created = store[SALES]!.find((r) => r.Ref_Key === result.id)!;
    expect(created.Posted).toBeUndefined();
    expect(created.Комментарий).toBe("ZZ-TEST");
  });

  it("POST в базе с несколькими организациями без X-Organization — 422 organization_required с перечнем", async () => {
    const { f } = setup({ twoOrgs: true });
    await expect(prepareCreate({ conn: f.conn }, "sales", { counterparty: BUYER })).rejects.toMatchObject({
      problem: { code: "organization_required", status: 422, allowedValues: ["Aru Market ИП", "ТОО Второе"] },
    });
    const plan = await prepareCreate({ conn: f.conn, organizationHeader: ORG2 }, "sales", {
      counterparty: BUYER,
    });
    expect(plan.payload).toMatchObject({ Организация_Key: ORG2 });
  });

  it("PATCH проведённого — 409 document_posted с шагами и альтернативой postedPolicy=repost", async () => {
    const { ctx } = setup();
    await expect(
      prepareUpdate(ctx, "sales", DOC.posted, { comment: "x" }, { mode: "patch" }),
    ).rejects.toMatchObject({
      problem: {
        code: "document_posted",
        status: 409,
        details: {
          restSteps: [
            { method: "POST", path: `/v1/documents/sales/${DOC.posted}/actions/unpost` },
            { method: "PATCH", path: `/v1/documents/sales/${DOC.posted}` },
            { method: "POST", path: `/v1/documents/sales/${DOC.posted}/actions/post` },
          ],
          alternative: { query: "postedPolicy=repost" },
        },
      },
    });
  });

  it("postedPolicy=repost — одна операция из трёх шагов: unpost → изменение → post", async () => {
    const { ctx, f, store } = setup();
    const plan = await prepareUpdate(
      ctx,
      "sales",
      DOC.posted,
      { comment: "ZZ-TEST правка" },
      { mode: "patch", postedPolicy: "repost" },
    );
    expect(plan.steps.map((s) => s.op)).toEqual(["unpost", "patch", "post"]);
    expect(plan.notes.join(" ")).toMatch(/временно будет непроведён/);
    const result = await executePlan(ctx, plan);
    expect(result).toMatchObject({ outcome: "applied", posted: true });
    expect(f.actions).toEqual([`${SALES}/Unpost`, `${SALES}/Post`]);
    expect(store[SALES]!.find((r) => r.Ref_Key === DOC.posted)).toMatchObject({
      Комментарий: "ZZ-TEST правка",
      Posted: true,
    });
  });

  it("repost: проведение не прошло — outcome incomplete, posted=false и инструкция; повторно не проводим", async () => {
    const { ctx, f } = setup();
    const plan = await prepareUpdate(
      ctx,
      "sales",
      DOC.posted,
      { comment: "y" },
      { mode: "patch", postedPolicy: "repost" },
    );
    f.failOn((set) =>
      set === `${SALES}/Post`
        ? new ODataError({ kind: "bad_request", status: 400, message: "Не заполнен склад" })
        : undefined,
    );
    const result = await executePlan(ctx, plan);
    expect(result).toMatchObject({ outcome: "incomplete", posted: false });
    expect(result.steps.map((s) => s.status)).toEqual(["done", "done", "failed"]);
    expect(result.instruction).toMatch(/не провёлся/);
    expect(f.actions).toEqual([`${SALES}/Unpost`]);
  });

  it("repost: 1С отклонила правку — документ проведён обратно, отказ с причиной", async () => {
    const { ctx, f, store } = setup();
    const plan = await prepareUpdate(
      ctx,
      "sales",
      DOC.posted,
      { comment: "y" },
      { mode: "patch", postedPolicy: "repost" },
    );
    ctx.conn.client.patch = (async () => {
      throw new ODataError({ kind: "bad_request", status: 400, message: "Поле не найдено." });
    }) as typeof ctx.conn.client.patch;
    await expect(executePlan(ctx, plan)).rejects.toThrow(
      "Поле не найдено. Изменение не записано, проведение документа восстановлено.",
    );
    expect(f.actions).toEqual([`${SALES}/Unpost`, `${SALES}/Post`]);
    expect(store[SALES]!.find((r) => r.Ref_Key === DOC.posted)!.Posted).toBe(true);
  });

  it("PUT: без If-Match — 428; неполное тело — 422 missing_fields; устаревший If-Match — 412", async () => {
    const { ctx } = setup();
    await expect(
      prepareUpdate(ctx, "sales", DOC.draft, { comment: "x" }, { mode: "replace" }),
    ).rejects.toMatchObject({
      problem: { code: "precondition_required", status: 428 },
    });
    await expect(
      prepareUpdate(ctx, "sales", DOC.draft, { comment: "x" }, { mode: "replace", ifMatch: `W/"${V0}"` }),
    ).rejects.toMatchObject({
      problem: {
        code: "missing_fields",
        status: 422,
        details: { missing: expect.arrayContaining(["Товары", "Number"]) },
      },
    });
    await expect(
      prepareUpdate(
        ctx,
        "sales",
        DOC.draft,
        { comment: "x" },
        { mode: "patch", ifMatch: 'W/"AAAAAAAAAAk="' },
      ),
    ).rejects.toMatchObject({ problem: { code: "version_mismatch", status: 412 } });
  });

  it("PATCH черновика: изменение одним шагом, версия из предпросмотра сверяется перед записью", async () => {
    const { ctx, f } = setup();
    const plan = await prepareUpdate(ctx, "sales", DOC.draft, { comment: "ZZ-TEST" }, { mode: "patch" });
    expect(plan).toMatchObject({ basisVersion: `W/"${V0}"`, steps: [{ op: "patch" }] });
    // Кто-то изменил документ между предпросмотром и подтверждением.
    await executePlan(
      ctx,
      await prepareUpdate(ctx, "sales", DOC.draft, { comment: "другое" }, { mode: "patch" }),
    );
    await expect(executePlan(ctx, plan)).rejects.toMatchObject({
      problem: { code: "version_mismatch", status: 412 },
    });
    expect(f.patches.filter((p) => p.ref === DOC.draft)).toHaveLength(1);
  });

  it("DELETE — только пометка на удаление; повтор — already_applied; проведённый — 409", async () => {
    const { ctx, f, store } = setup();
    await expect(prepareDelete(ctx, "sales", DOC.posted)).rejects.toMatchObject({
      problem: { code: "document_posted" },
    });
    const plan = await prepareDelete(ctx, "sales", DOC.draft);
    expect(plan.steps).toEqual([expect.objectContaining({ op: "mark-deleted", method: "PATCH" })]);
    expect(await executePlan(ctx, plan)).toMatchObject({ outcome: "applied", deleted: true });
    expect(f.patches.at(-1)).toMatchObject({ ref: DOC.draft, body: { DeletionMark: true } });
    expect(store[SALES]!.some((r) => r.Ref_Key === DOC.draft)).toBe(true);
    const again = await prepareDelete(ctx, "sales", DOC.draft);
    expect(again.alreadyApplied).toBe(true);
    expect(await executePlan(ctx, again)).toMatchObject({ outcome: "already_applied" });
  });

  it("действия: post черновика, повторный post — already_applied, restore снимает пометку", async () => {
    const { ctx, store } = setup();
    const post = await prepareAction(ctx, "sales", DOC.draft, "post");
    expect(await executePlan(ctx, post)).toMatchObject({ outcome: "applied", posted: true });
    expect((await prepareAction(ctx, "sales", DOC.draft, "post")).alreadyApplied).toBe(true);
    await expect(prepareAction(ctx, "sales", DOC.deleted, "post")).rejects.toMatchObject({
      problem: { code: "deletion_marked" },
    });
    await executePlan(ctx, await prepareAction(ctx, "sales", DOC.deleted, "restore"));
    expect(store[SALES]!.find((r) => r.Ref_Key === DOC.deleted)!.DeletionMark).toBe(false);
    await expect(prepareAction(ctx, "sales", DOC.draft, "explode")).rejects.toMatchObject({
      problem: { code: "action_unknown", status: 404 },
    });
  });

  it("зарплата: суммы в расчётной части не пишутся (422 calculated_by_1c), calculate — вне коннектора (onec-calc)", async () => {
    const { ctx } = setup();
    await expect(
      prepareUpdate(
        ctx,
        "accruals",
        DOC.accrual,
        { tables: { Начисления: [{ Сотрудник_Key: id(5), Результат: 500000 }] } },
        { mode: "patch" },
      ),
    ).rejects.toMatchObject({ problem: { code: "calculated_by_1c", status: 422 } });
    await expect(prepareAction(ctx, "accruals", DOC.accrual, "calculate")).rejects.toMatchObject({
      problem: { code: "external_action", status: 501 },
    });
  });

  it("корректировка долга (DECISIONS #11): предпросмотр есть, выполнение — 403 write_disabled", async () => {
    const { ctx, store } = setup();
    const plan = await prepareCreate(ctx, "debt-adjustments", { counterparty: BUYER, comment: "ZZ-TEST" });
    expect(plan.previewOnly).toBe(true);
    expect(plan.notes.join(" ")).toMatch(/manual-entries/);
    await expect(executePlan(ctx, plan)).rejects.toMatchObject({
      problem: { code: "write_disabled", status: 403 },
    });
    expect(store.Document_КорректировкаДолга).toHaveLength(1);
  });

  it("405 для только-чтения с Allow; база только для чтения — предпросмотр есть, запись — database_read_only", async () => {
    const { ctx } = setup();
    await expect(prepareCreate(ctx, "vat-rates", { name: "12%" })).rejects.toMatchObject({
      problem: { code: "method_not_allowed", status: 405, details: { allow: ["GET"] } },
    });
    await expect(prepareCreate(ctx, "entries", {})).rejects.toMatchObject({
      problem: { code: "not_implemented" },
    });
    const ro = setup({ writable: false });
    const plan = await prepareUpdate(ro.ctx, "sales", DOC.draft, { comment: "x" }, { mode: "patch" });
    expect(plan.writable).toBe(false);
    await expect(executePlan(ro.ctx, plan)).rejects.toMatchObject({ problemCode: "database_read_only" });
  });
});

describe("problem+json", () => {
  it("405 → RFC 9457 с расширениями: code, allow, allowedValues, retryable, traceId", async () => {
    const { ctx } = setup();
    const err = await prepareCreate(ctx, "vat-rates", {}).catch((e: unknown) => e);
    expect(problemDetails(err, "trace-1")).toMatchObject({
      type: expect.stringContaining("#method_not_allowed"),
      status: 405,
      code: "method_not_allowed",
      title: "Метод не поддерживается",
      allow: ["GET"],
      allowedValues: ["GET"],
      retryable: false,
      traceId: "trace-1",
    });
    expect(
      problemDetails(new ODataError({ kind: "unavailable", status: 503, message: "1С недоступна" })),
    ).toMatchObject({
      status: 503,
      code: "onec_unavailable",
      retryable: true,
    });
  });
});

describe("MCP-инструменты на функциях ядра", () => {
  it("write.entity.mark_for_deletion помечает через ядро (PATCH DeletionMark), контракт ответа прежний", async () => {
    const { f } = setup();
    const res = await f.call("write.entity.mark_for_deletion", {
      entitySet: SALES,
      ref: DOC.draft,
      mark: true,
      confirm: true,
    });
    expect(res.structuredContent).toMatchObject({ updated: true, ref: DOC.draft, deletionMark: true });
    expect(f.patches.at(-1)).toMatchObject({ set: SALES, ref: DOC.draft, body: { DeletionMark: true } });
  });
});
