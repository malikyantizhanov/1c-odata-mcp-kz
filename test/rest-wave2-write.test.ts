/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { writeToolsFor } from "../src/core/operations.js";
import { getResource } from "../src/core/registry/index.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { baseStore, fake1C, id, KZT, ORG, type Row, type Store } from "./support/fake-1c.js";

/**
 * Вторая волна, запись уровня A (PLAN2 PR 7, DECISIONS2 #7): документы склада, ОС/НМА, возврата поставщику, доп.
 * расходов и цен создаются черновиком через предпросмотр → confirm, проводятся отдельным согласием, правка проведённого —
 * 409 или repost, DELETE — пометка; справочники уровня A — POST/PATCH/пометка (ценные бумаги — с проверкой дубля, как
 * write.catalog.create_security). Карточка — правила «что API не считает» и ожидаемые проводки KZ_FLOW (подсказка).
 * Доп. расходы (DECISIONS2 #8а): сумму задаёт клиент, распределения коннектор не делает — только сверяет числа клиента.
 */

const SET = {
  transfers: "Document_ПеремещениеТоваров",
  osAccept: "Document_ПринятиеКУчетуОС",
  prices: "Document_УстановкаЦенНоменклатуры",
  costs: "Document_ПоступлениеДопРасходов",
  securities: "Catalog_ЦенныеБумаги",
  countries: "Catalog_КлассификаторСтранМира",
  writs: "Document_ИсполнительныйЛист",
};
const WH = { main: id(500), shop: id(501) };
const ITEM = id(510);
const OS = id(530);
const PRICE_TYPE = id(540);
const SUPPLIER = id(550);
const COSTS_DOC = id(560);
const BACKEND = { configured: true, authorized: true };

const HEADER = [
  "Ref_Key",
  "DataVersion",
  "Number",
  "Date",
  "Posted",
  "DeletionMark",
  "Организация_Key",
  "Комментарий",
];
const meta = (set: string, header: string[], tables: string[] = []) => ({
  properties: [
    ...[...HEADER, ...header].map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) })),
    ...tables.map((t) => ({ name: t, type: `Collection(StandardODATA.${set}_${t}_RowType)` })),
  ],
});

function costsDoc(rows: Row[], header: Row = { Сумма: 1000, СуммаНДС: 160 }): Row {
  return {
    Ref_Key: COSTS_DOC,
    Number: "ДР-000001",
    Date: "2026-12-01T10:00:00",
    Posted: false,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: SUPPLIER,
    Комментарий: "ZZ-TEST",
    ...header,
    Товары: rows,
  };
}

function setup(opts: { store?: Store; writeTools?: string[] } = {}) {
  const store = opts.store ?? baseStore();
  for (const set of Object.values(SET)) store[set] ??= [];
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [SET.transfers]: meta(SET.transfers, ["СкладОтправитель_Key", "СкладПолучатель_Key"], ["Товары"]),
      [SET.osAccept]: meta(SET.osAccept, ["ВидОперации", "Склад_Key"], ["ОС"]),
      [SET.prices]: meta(SET.prices, ["ТипЦен_Key"], ["Товары"]),
      [SET.costs]: meta(
        SET.costs,
        ["Контрагент_Key", "Сумма", "СуммаНДС", "СпособРаспределения"],
        ["Товары"],
      ),
      [SET.writs]: meta(SET.writs, ["Физлицо_Key", "Получатель_Key", "Размер", "СпособПеречисления"]),
      [SET.securities]: {
        properties: ["Ref_Key", "DataVersion", "Code", "Description", "DeletionMark"].map((name) => ({
          name,
        })),
      },
      [SET.countries]: {
        properties: ["Ref_Key", "DataVersion", "Code", "Description", "DeletionMark"].map((name) => ({
          name,
        })),
      },
    },
  });
  const operations = new MemoryOperationStore({ now: () => Date.parse("2026-12-16T10:00:00Z") });
  const ctx: RestContext = {
    conn: f.conn,
    channel: "http",
    callWriteTool: toolWriteCaller(f.conn),
    confirm: BACKEND,
    operations,
    ...(opts.writeTools ? { writeTools: new Set(opts.writeTools) } : {}),
  };
  const call = (method: string, path: string, req: Partial<RestRequest> = {}): Promise<RestResponse> =>
    dispatch(ctx, { method, path, ...req });
  const confirm = (opId: string) => call("POST", `/v1/operations/${opId}/confirm`);
  /** Предпросмотр → confirm (тот же ответ, если предпросмотра нет). */
  const apply = async (method: string, path: string, req: Partial<RestRequest> = {}) => {
    const preview = await call(method, path, req);
    return { preview, done: preview.status === 202 ? await confirm(body(preview).operationId) : preview };
  };
  return { f, store, call, confirm, apply };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const rowOf = (store: Store, set: string, ref: string) => store[set]!.find((r) => r.Ref_Key === ref)!;

/** Три представительных документа уровня A: склад, ОС, цены (план PR 7). */
const DOCS = [
  {
    resource: "goods-transfers",
    set: SET.transfers,
    body: {
      comment: "ZZ-TEST перемещение",
      СкладОтправитель_Key: WH.main,
      СкладПолучатель_Key: WH.shop,
      tables: { Товары: [{ Номенклатура_Key: ITEM, Количество: 2 }] },
    },
    note: /себестоимости API не подставляет/,
    postings: /1330/,
  },
  {
    resource: "fixed-asset-acceptance",
    set: SET.osAccept,
    body: {
      comment: "ZZ-TEST принятие ОС",
      ВидОперации: "ОборудованиеКУстановке",
      Склад_Key: WH.main,
      tables: { ОС: [{ ОсновноеСредство_Key: OS }] },
    },
    note: /Амортизацию начисляет 1С/,
    postings: /2410/,
  },
  {
    resource: "price-settings",
    set: SET.prices,
    body: {
      comment: "ZZ-TEST цены",
      ТипЦен_Key: PRICE_TYPE,
      tables: { Товары: [{ Номенклатура_Key: ITEM, Цена: 150, Валюта_Key: KZT }] },
    },
    note: /только этим документом/,
    postings: /Проводок нет/,
  },
] as const;

describe("PLAN2 PR 7: запись уровня A второй волны", () => {
  describe.each(DOCS)("$resource: черновик → confirm → post → 409 → repost → пометка", (doc) => {
    it("весь путь на подставной 1С; предпросмотр ничего не пишет, повтор confirm без дубля", async () => {
      const { f, store, call, confirm } = setup();
      const path = `/v1/documents/${doc.resource}`;

      // 1. Создание — предпросмотр: черновик, правила ресурса и ожидаемые проводки (подсказка, не расчёт).
      const created = await call("POST", path, { body: doc.body });
      expect(created.status).toBe(202);
      const p = body(created);
      expect(p).toMatchObject({ status: "preview", resource: doc.resource, kind: "create", writable: true });
      expect(p.card.title).toMatch(/черновик, без проведения/);
      expect(p.card.notes.join(" ")).toMatch(/непроведённым/);
      expect(p.card.notes.join(" ")).toMatch(doc.note);
      expect(p.card.postingHints).toMatchObject({ postings: expect.stringMatching(doc.postings) });
      expect(p.card.postingHints.note).toMatch(/1С при проведении, API их не считает/);
      expect(p.equivalentTools).toEqual(["write.document.create_document"]);
      expect(p.payload).toMatchObject({ Ref_Key: p.plannedId, Организация_Key: ORG });
      expect(f.posts).toEqual([]);

      // 2. Confirm — непроведённый черновик с назначенной ссылкой; строки пронумерованы; повтор — replayed.
      const done = await confirm(p.operationId);
      expect(done.status).toBe(201);
      expect(done.headers.Location).toBe(`${path}/${p.plannedId}`);
      expect(body(done)).toMatchObject({ outcome: "applied", id: p.plannedId, posted: false });
      const table = Object.keys(doc.body.tables)[0]!;
      expect(rowOf(store, doc.set, p.plannedId)).toMatchObject({
        Комментарий: doc.body.comment,
        [table]: [expect.objectContaining({ LineNumber: "1" })],
      });
      expect(rowOf(store, doc.set, p.plannedId).Posted).toBeUndefined();
      expect(body(await confirm(p.operationId))).toMatchObject({ replayed: true, id: p.plannedId });
      expect(f.posts).toHaveLength(1);

      // 3. Проведение — отдельная операция и согласие; в карточке — ожидаемые проводки.
      const obj = `${path}/${p.plannedId}`;
      const post = await call("POST", `${obj}/actions/post`);
      expect(post.status).toBe(202);
      expect(body(post).card.postingHints.postings).toMatch(doc.postings);
      expect(body(post).equivalentTools).toEqual(["write.document.post_document"]);
      expect(body(await confirm(body(post).operationId))).toMatchObject({ outcome: "applied", posted: true });
      expect(f.actions).toEqual([`${doc.set}/Post`]);

      // 4. Правка проведённого — 409; repost — три шага, одно согласие.
      const rejected = await call("PATCH", obj, { body: { comment: "ZZ-TEST правка" } });
      expect(rejected.status).toBe(409);
      expect(body(rejected).code).toBe("document_posted");
      const repost = await call("PATCH", obj, {
        query: { postedPolicy: "repost" },
        body: { comment: "ZZ-TEST правка" },
      });
      expect(body(repost).card.steps.map((s: any) => s.op)).toEqual(["unpost", "patch", "post"]);
      expect(body(await confirm(body(repost).operationId))).toMatchObject({
        outcome: "applied",
        posted: true,
      });
      expect(rowOf(store, doc.set, p.plannedId)).toMatchObject({
        Комментарий: "ZZ-TEST правка",
        Posted: true,
      });

      // 5. Отмена проведения → пометка на удаление (без правил и подсказок проводок в карточке).
      const unpost = await call("POST", `${obj}/actions/unpost`);
      expect(body(unpost).card.postingHints).toBeUndefined();
      await confirm(body(unpost).operationId);
      const del = await call("DELETE", obj);
      expect(body(del).card.notes.join(" ")).not.toMatch(doc.note);
      expect(body(await confirm(body(del).operationId))).toMatchObject({ outcome: "applied", deleted: true });
      expect(rowOf(store, doc.set, p.plannedId)).toMatchObject({ DeletionMark: true, Posted: false });
      expect(f.actions).toEqual([
        `${doc.set}/Post`,
        `${doc.set}/Unpost`,
        `${doc.set}/Post`,
        `${doc.set}/Unpost`,
      ]);
    });
  });

  it("права — как у первой волны: create/update/post/mark_for_deletion документа; белый список", async () => {
    for (const name of ["goods-transfers", "additional-costs", "intangible-receipts"]) {
      const r = getResource(name)!;
      expect(writeToolsFor({ kind: "create" }, r), name).toEqual(["write.document.create_document"]);
      expect(writeToolsFor({ kind: "patch" }, r), name).toEqual(["write.document.update_document"]);
      expect(writeToolsFor({ kind: "delete" }, r), name).toEqual(["write.entity.mark_for_deletion"]);
      expect(writeToolsFor({ kind: "action", action: "post" }, r), name).toEqual([
        "write.document.post_document",
      ]);
    }
    const securities = getResource("securities")!;
    expect(writeToolsFor({ kind: "create" }, securities)).toEqual(["write.catalog.create_security"]);
    expect(writeToolsFor({ kind: "patch" }, securities)).toEqual(["write.entity.update_entity"]);
    expect(writeToolsFor({ kind: "create" }, getResource("countries")!)).toEqual([
      "write.entity.update_entity",
    ]);

    // Командный режим: в белом списке только создание документа — пометка закрыта, confirm — 403.
    const { call, confirm } = setup({ writeTools: ["write.document.create_document"] });
    const created = await call("POST", "/v1/documents/goods-transfers", { body: DOCS[0].body });
    expect(body(created)).toMatchObject({ writable: true });
    const security = await call("POST", "/v1/catalogs/securities", { body: { name: "ZZ-TEST облигация" } });
    expect(body(security)).toMatchObject({ writable: false, writeBlocked: { code: "write_not_allowed" } });
    expect((await confirm(body(security).operationId)).status).toBe(403);
  });

  it("зарплатный документ бухгалтера (исполнительный лист): черновик, правка, пометка; суммы API не считает", async () => {
    const { store, apply, call } = setup();
    const path = "/v1/payroll/writs";
    const { preview, done } = await apply("POST", path, {
      body: { comment: "ZZ-TEST лист", Физлицо_Key: SUPPLIER, Размер: 25, СпособПеречисления: "ЧерезБанк" },
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(body(preview)).toMatchObject({
      equivalentTools: ["write.document.create_document"],
      writable: true,
    });
    expect(body(preview).card.notes.join(" ")).toMatch(/API зарплату, налоги и удержания не считает/);
    expect(done.status).toBe(201);
    const obj = `${path}/${body(done).id}`;
    expect(done.headers.Location).toBe(obj);
    expect((await apply("PATCH", obj, { body: { Размер: 50 } })).done.status).toBe(200);
    expect(rowOf(store, SET.writs, body(done).id)).toMatchObject({ Размер: 50, Организация_Key: ORG });
    expect(body((await apply("DELETE", obj)).done)).toMatchObject({ outcome: "applied", deleted: true });
    const schema = body(await call("GET", "/v1/schema/writs"));
    expect(schema.methods).toEqual(expect.arrayContaining(["POST", "PATCH", "DELETE"]));
    expect(schema.readOnlyNote).toBeUndefined();

    // Подготовка тоже ведёт к записи, а не отвечает «действие недоступно».
    const ready = await call("POST", "/v1/prepare", {
      body: {
        target: SET.writs,
        action: "create",
        date: "2026-12-16",
        organization: ORG,
        draft: { Физлицо_Key: SUPPLIER, Размер: 25 },
      },
    });
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(JSON.stringify(ready.body)).not.toMatch(/действие недоступно/);
  });

  it("действие copy у документа уровня A — предпросмотр, calculate нет", async () => {
    const { call, apply } = setup();
    const { done } = await apply("POST", "/v1/documents/goods-transfers", { body: DOCS[0].body });
    const copy = await call("POST", `/v1/documents/goods-transfers/${body(done).id}/actions/copy`);
    expect(copy.status, JSON.stringify(copy.body)).toBe(202);
    const calc = await call("POST", `/v1/documents/goods-transfers/${body(done).id}/actions/calculate`);
    expect(body(calc)).toMatchObject({ status: 404, code: "action_unknown" });
  });
});

describe("PLAN2 PR 7: справочники уровня A", () => {
  it("ценные бумаги: создание с проверкой дубля, как write.catalog.create_security; правка; пометка", async () => {
    const { store, call, apply, f } = setup();
    const { preview, done } = await apply("POST", "/v1/catalogs/securities", {
      body: { name: "ZZ-TEST облигация", code: "ZZ1" },
    });
    expect(body(preview)).toMatchObject({
      kind: "create",
      equivalentTools: ["write.catalog.create_security"],
    });
    expect(done.status).toBe(201);
    const ref = body(done).id as string;
    expect(rowOf(store, SET.securities, ref)).toMatchObject({
      Description: "ZZ-TEST облигация",
      Code: "ZZ1",
    });

    // Тот же наименование (другой регистр) или тот же код — 422, в 1С ничего не уходит.
    for (const dup of [{ name: "zz-test ОБЛИГАЦИЯ" }, { name: "ZZ-TEST другая", code: "ZZ1" }]) {
      const res = await call("POST", "/v1/catalogs/securities", { body: dup });
      expect(res.status, JSON.stringify(dup)).toBe(422);
      expect(body(res)).toMatchObject({ code: "invalid_input", field: "name" });
      expect(body(res).detail).toContain(ref);
    }
    // Похожее — предупреждение в карточке; без наименования — 422.
    const similar = await call("POST", "/v1/catalogs/securities", { body: { name: "облигация" } });
    expect(similar.status).toBe(202);
    expect(body(similar).card.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "similar_names" })]),
    );
    expect(body(await call("POST", "/v1/catalogs/securities", { body: { code: "ZZ2" } }))).toMatchObject({
      status: 422,
      code: "missing_fields",
    });
    expect(f.posts).toHaveLength(1);

    const patched = await apply("PATCH", `/v1/catalogs/securities/${ref}`, {
      body: { name: "ZZ-TEST облигация (правка)" },
    });
    expect(body(patched.preview).equivalentTools).toEqual(["write.entity.update_entity"]);
    expect(patched.done.status).toBe(200);
    const marked = await apply("DELETE", `/v1/catalogs/securities/${ref}`);
    expect(body(marked.done)).toMatchObject({ outcome: "applied", deleted: true });
    expect(rowOf(store, SET.securities, ref)).toMatchObject({
      Description: "ZZ-TEST облигация (правка)",
      DeletionMark: true,
    });
  });

  it("страны: POST через write.entity.update_entity, без проверки дубля; схема — writeNotes нет, createNote у бумаг", async () => {
    const { store, apply, call } = setup();
    const { preview, done } = await apply("POST", "/v1/catalogs/countries", {
      body: { name: "ZZ-TEST страна", code: "999" },
    });
    expect(body(preview).equivalentTools).toEqual(["write.entity.update_entity"]);
    expect(body(preview).card.postingHints).toBeUndefined();
    expect(done.status).toBe(201);
    expect(rowOf(store, SET.countries, body(done).id)).toMatchObject({ Code: "999" });
    const schema = body(await call("GET", "/v1/schema/securities"));
    expect(schema.methods).toEqual(expect.arrayContaining(["POST", "PATCH", "DELETE"]));
    expect(schema.createNote).toMatch(/дубля/);
    expect(body(await call("GET", "/v1/schema/additional-costs")).writeNotes.join(" ")).toMatch(
      /DECISIONS2 #8а/,
    );
  });
});

describe("PLAN2 PR 7: доп. расходы — без распределения (DECISIONS2 #8а)", () => {
  const goods = (spread?: [number, number][]) =>
    [400, 600].map((sum, i) => ({
      Номенклатура_Key: ITEM,
      Количество: 1,
      Сумма: sum,
      ...(spread ? { СуммаРаспределения: spread[i]![0], СуммаРаспределенияНДС: spread[i]![1] } : {}),
    }));
  const base = { comment: "ZZ-TEST доп. расходы", counterparty: SUPPLIER };

  it("сумму задаёт клиент: без неё — 422 missing_fields; amount → Сумма шапки", async () => {
    const { call } = setup();
    const missing = await call("POST", "/v1/documents/additional-costs", { body: base });
    expect(missing.status).toBe(422);
    expect(body(missing)).toMatchObject({ code: "missing_fields", field: "Сумма", missing: ["Сумма"] });
    const zero = await call("POST", "/v1/documents/additional-costs", { body: { ...base, amount: 0 } });
    expect(body(zero)).toMatchObject({ status: 422, code: "invalid_value", field: "Сумма" });
    const ok = await call("POST", "/v1/documents/additional-costs", { body: { ...base, amount: 1000 } });
    expect(ok.status).toBe(202);
    expect(body(ok).payload).toMatchObject({ Сумма: 1000 });
    expect(body(ok).card.notes.join(" ")).toMatch(/Строк «Товары» нет/);
  });

  it("строки без распределения — черновик без распределения: коннектор ничего не распределяет", async () => {
    const { store, apply } = setup();
    const { preview, done } = await apply("POST", "/v1/documents/additional-costs", {
      body: { ...base, Сумма: 1000, СуммаНДС: 160, tables: { Товары: goods() } },
    });
    expect(preview.status).toBe(202);
    const notes = body(preview).card.notes.join(" ");
    expect(notes).toMatch(/Без распределения \(DECISIONS2 #8а\)/);
    expect(notes).toMatch(/Распределить/);
    expect(body(preview).card.postingHints.postings).toMatch(/Распределённая сумма/);
    for (const row of body(preview).payload.Товары) {
      expect(row).not.toHaveProperty("СуммаРаспределения");
      expect(row).not.toHaveProperty("СуммаРаспределенияНДС");
    }
    expect(done.status).toBe(201);
    const saved = rowOf(store, SET.costs, body(done).id);
    expect(saved).toMatchObject({ Сумма: 1000, СуммаНДС: 160 });
    expect((saved.Товары as Row[]).every((r) => r.СуммаРаспределения === undefined)).toBe(true);
  });

  it("распределение клиента: сходится с шапкой — 202; не сходится — 422 invalid_value, в 1С ничего", async () => {
    const { call, f } = setup();
    const good = await call("POST", "/v1/documents/additional-costs", {
      body: {
        ...base,
        Сумма: 1000,
        СуммаНДС: 160,
        tables: {
          Товары: goods([
            [400, 64],
            [600, 96],
          ]),
        },
      },
    });
    expect(good.status).toBe(202);
    expect(body(good).card.notes.join(" ")).toMatch(/задано клиентом/);
    const bad = await call("POST", "/v1/documents/additional-costs", {
      body: {
        ...base,
        Сумма: 1000,
        СуммаНДС: 160,
        tables: {
          Товары: goods([
            [400, 64],
            [500, 96],
          ]),
        },
      },
    });
    expect(bad.status).toBe(422);
    expect(body(bad)).toMatchObject({
      code: "invalid_value",
      field: "tables.Товары",
      header: { amount: 1000, vat: 160 },
      distributed: { amount: 900, vat: 160 },
    });
    expect(body(bad).detail).toMatch(/не пересчитывает/);
    expect(f.posts).toEqual([]);
  });

  it("правка: новая Сумма шапки при распределённых строках — 422; PATCH строк и /lines — та же сверка", async () => {
    const store = baseStore();
    store[SET.costs] = [
      costsDoc([
        {
          LineNumber: "1",
          Номенклатура_Key: ITEM,
          Количество: 1,
          Сумма: 400,
          СуммаРаспределения: 400,
          СуммаРаспределенияНДС: 64,
        },
        {
          LineNumber: "2",
          Номенклатура_Key: ITEM,
          Количество: 1,
          Сумма: 600,
          СуммаРаспределения: 600,
          СуммаРаспределенияНДС: 96,
        },
      ]),
    ];
    const { call } = setup({ store });
    const path = `/v1/documents/additional-costs/${COSTS_DOC}`;
    const header = await call("PATCH", path, { body: { Сумма: 1200 } });
    expect(header.status).toBe(422);
    expect(body(header)).toMatchObject({ code: "invalid_value", distributed: { amount: 1000 } });
    // Шапка и строки вместе — сходятся.
    const both = await call("PATCH", path, {
      body: {
        Сумма: 1200,
        СуммаНДС: 160,
        tables: {
          Товары: goods([
            [500, 64],
            [700, 96],
          ]),
        },
      },
    });
    expect(both.status).toBe(202);
    // Комментарий — правило не нужно, документ не перечитывается целиком.
    expect((await call("PATCH", path, { body: { comment: "ZZ-TEST правка" } })).status).toBe(202);
    // Построчно: распределение строки 2 меняется — итог не сходится; итог документа из строк не собирается.
    const line = await call("PATCH", `${path}/lines/Товары/2`, {
      body: { СуммаРаспределения: 700, Сумма: 600, СуммаНДС: 0 },
    });
    expect(line.status).toBe(422);
    expect(body(line)).toMatchObject({ code: "invalid_value", distributed: { amount: 1100 } });
    const fine = await call("PATCH", `${path}/lines/Товары/2`, {
      body: { Количество: 2, Сумма: 600, СуммаНДС: 0 },
    });
    expect(fine.status).toBe(202);
    expect(body(fine).payload).not.toHaveProperty("СуммаДокумента");
    expect(body(fine).card.notes.join(" ")).toMatch(/задано клиентом/);
  });
});
