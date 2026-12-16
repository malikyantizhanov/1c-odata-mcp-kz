/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, type MockInstance } from "vitest";
import {
  FileOperationStore,
  MemoryOperationStore,
  type OperationStore,
} from "../src/core/operation-store.js";
import { ODataError } from "../src/odata/errors.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import {
  baseStore,
  BUYER,
  CONTRACT,
  fake1C,
  id,
  KZT,
  ORG,
  SERVICE,
  VAT16,
  type Store,
} from "./support/fake-1c.js";

/**
 * Построчная правка табличных частей REST /v1 (PLAN2 PR 2) на подставной 1С: POST / PATCH / DELETE / PUT
 * …/lines/{table}[/{n}] — предпросмотр patch документа с частью целиком (номера 1…n), записывает только confirm с
 * токеном бэкенда. Суммы строк присылает клиент (DECISIONS2 #4): коннектор их не считает — без них 422. Проведённый —
 * 409 или repost, версия — 412, повтор — replayed, перезапуск — журнал на диске (PR 1).
 */

let storeKind: "memory" | "file" = "memory";
const dirs: string[] = [];
const files: FileOperationStore[] = [];
afterAll(() => {
  for (const s of files) s.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const SALES = "Document_РеализацияТоваровУслуг";
const ACCRUALS = "Document_НачислениеЗарплатыРаботникамОрганизаций";
const OPERATIONS = "Document_ОперацияБух";
const DOC = { draft: id(701), posted: id(702), marked: id(703), accrual: id(800), manual: id(820) };
const INCOME = id(60);
const BACKEND = { configured: true, authorized: true };

const service = (n: number, qty: number, sum: number, vat: number) => ({
  LineNumber: String(n),
  Номенклатура_Key: SERVICE,
  Содержание: `Работа ${n}`,
  Количество: qty,
  Цена: sum / qty,
  Сумма: sum,
  СтавкаНДС_Key: VAT16,
  СуммаНДС: vat,
  СчетДоходовБУ_Key: INCOME,
});

function sale(ref: string, number: string, extra: Record<string, unknown> = {}) {
  return {
    Ref_Key: ref,
    Number: number,
    Date: `2026-12-${number.padStart(2, "0")}T10:00:00`,
    Posted: false,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: KZT,
    СуммаВключаетНДС: true,
    СуммаДокумента: 300,
    Комментарий: "ZZ-TEST",
    Услуги: [service(1, 1, 100, 12), service(2, 2, 200, 24)],
    ...extra,
  };
}

function makeStore(): Store {
  const store = baseStore();
  store[SALES] = [
    sale(DOC.draft, "1"),
    sale(DOC.posted, "2", { Posted: true }),
    sale(DOC.marked, "3", { DeletionMark: true }),
  ];
  store[ACCRUALS] = [
    {
      Ref_Key: DOC.accrual,
      Number: "1",
      Date: "2026-11-30T00:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Начисления: [{ LineNumber: "1", Сотрудник_Key: id(5), ВидРасчета_Key: id(6), Результат: 500000 }],
    },
  ];
  store[OPERATIONS] = [
    {
      Ref_Key: DOC.manual,
      Number: "1",
      Date: "2026-11-30T00:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Комментарий: "ZZ-TEST",
      Проводки: [{ LineNumber: "1", СчетДт: "7210", СчетКт: "3310", Сумма: 10 }],
    },
  ];
  return store;
}

const SERVICE_COLUMNS = [
  "Ref_Key",
  "LineNumber",
  "Номенклатура_Key",
  "Содержание",
  "Количество",
  "Цена",
  "Сумма",
  "СтавкаНДС_Key",
  "СуммаНДС",
  "СчетДоходовБУ_Key",
];

function newStore(now: () => number, dir?: string): OperationStore {
  if (storeKind === "memory" && !dir) return new MemoryOperationStore({ now });
  const root = dir ?? mkdtempSync(join(tmpdir(), "rest-lines-"));
  if (!dir) dirs.push(root);
  const store = new FileOperationStore(root, { now });
  files.push(store);
  return store;
}

function setup(opts: { store?: Store } = {}) {
  const store = opts.store ?? makeStore();
  const headerOf = (row: Record<string, unknown>) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]))
      .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
  const collection = (set: string, table: string) => ({
    name: table,
    type: `Collection(StandardODATA.${set}_${table}_RowType)`,
  });
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [SALES]: { properties: [...headerOf(store[SALES]![0]!), collection(SALES, "Услуги")] },
      [`${SALES}_Услуги`]: { properties: SERVICE_COLUMNS.map((name) => ({ name })) },
      [ACCRUALS]: { properties: [...headerOf(store[ACCRUALS]![0]!), collection(ACCRUALS, "Начисления")] },
      [`${ACCRUALS}_Начисления`]: {
        properties: ["Ref_Key", "LineNumber", "Сотрудник_Key", "ВидРасчета_Key", "Результат"].map((name) => ({
          name,
        })),
      },
      [OPERATIONS]: { properties: [...headerOf(store[OPERATIONS]![0]!), collection(OPERATIONS, "Проводки")] },
    },
  });
  let now = Date.parse("2026-12-16T10:00:00Z");
  let operations = newStore(() => now);
  const dir = operations instanceof FileOperationStore ? dirs.at(-1) : undefined;
  const call = (
    method: string,
    path: string,
    req: Partial<RestRequest> = {},
    extra: Partial<RestContext> = {},
  ): Promise<RestResponse> =>
    dispatch(
      { conn: f.conn, channel: "http", confirm: BACKEND, operations, ...extra },
      { method, path, ...req },
    );
  return {
    f,
    store,
    call,
    confirm: (op: string, extra: Partial<RestContext> = {}) =>
      call("POST", `/v1/operations/${op}/confirm`, {}, extra),
    /** «Перезапуск коннектора»: новый экземпляр журнала на том же каталоге (только file). */
    restart: async () => {
      operations = newStore(() => now, dir);
      await (operations as FileOperationStore).init();
    },
    tick: (ms: number) => {
      now += ms;
    },
  };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const doc = (store: Store, ref: string) => store[SALES]!.find((r) => r.Ref_Key === ref)!;
const LINES = (ref: string, tail = "") => `/v1/documents/sales/${ref}/lines/Услуги${tail}`;
const texts = (p: Record<string, any>) => (p.changes as Array<{ text?: string }>).map((c) => c.text);

describe.each(["memory", "file"] as const)("хранилище операций: %s", (kind) => {
  beforeEach(() => {
    storeKind = kind;
  });
  suite();
});

function suite(): void {
  describe("REST /v1 lines: правка, добавление, удаление, замена", () => {
    it("PATCH строки: merge-patch, построчные изменения, СуммаДокумента — сумма присланных сумм; confirm пишет часть целиком", async () => {
      const { f, store, call, confirm } = setup();
      const res = await call("PATCH", LINES(DOC.draft, "/2"), {
        body: { Количество: 3, Сумма: 300, СуммаНДС: 36 },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p).toMatchObject({
        status: "preview",
        kind: "patch",
        id: DOC.draft,
        lines: { table: "Услуги", op: "update", lineNumber: 2 },
        card: { steps: [{ n: 1, op: "patch", method: "PATCH", title: "Изменить строку 2 в «Услуги»" }] },
      });
      expect(p.card.title).toMatch(/Изменить строку 2/);
      expect(texts(p)).toEqual([
        "Услуги, строка 2: Количество 2 → 3",
        "Услуги, строка 2: Сумма 200 → 300",
        "Услуги, строка 2: СуммаНДС 24 → 36",
        "СуммаДокумента 300 → 400",
      ]);
      expect(p.card.notes.join(" ")).toMatch(/не пересчитывает и НДС не считает/);
      expect(p.card.notes.join(" ")).toMatch(/форме 1С — проверьте/);
      // Часть целиком: прежняя строка 1 как есть, строка 2 — прежние колонки + присланные; номера 1…n, без Ref_Key.
      expect(p.payload).toEqual({
        СуммаДокумента: 400,
        Услуги: [
          { ...service(1, 1, 100, 12) },
          { ...service(2, 2, 200, 24), Количество: 3, Сумма: 300, СуммаНДС: 36 },
        ],
      });
      expect(f.patches).toEqual([]);

      const done = await confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(body(done)).toMatchObject({ status: "applied", outcome: "applied", id: DOC.draft });
      expect(f.patches).toHaveLength(1);
      const sent = f.patches[0]!.body.Услуги as Array<Record<string, unknown>>;
      expect(sent.map((r) => r.LineNumber)).toEqual(["1", "2"]);
      expect(doc(store, DOC.draft)).toMatchObject({
        СуммаДокумента: 400,
        Услуги: [
          expect.objectContaining({ LineNumber: "1", Количество: 1 }),
          expect.objectContaining({ LineNumber: "2", Количество: 3, Сумма: 300, Содержание: "Работа 2" }),
        ],
      });
      const replay = await confirm(p.operationId);
      expect(body(replay)).toMatchObject({ outcome: "applied", replayed: true });
      expect(f.patches).toHaveLength(1);
    });

    it("суммы строки (DECISIONS2 #4): количество/цена/номенклатура без Сумма и СуммаНДС — 422 missing_fields; прочие колонки — без сумм", async () => {
      const { f, call } = setup();
      const qty = await call("PATCH", LINES(DOC.draft, "/2"), { body: { Количество: 5 } });
      expect(qty.status).toBe(422);
      expect(body(qty)).toMatchObject({
        code: "missing_fields",
        field: "lines.Услуги",
        missing: ["Сумма", "СуммаНДС"],
      });
      expect(body(qty).detail).toMatch(/не считает/);
      const onlySum = await call("PATCH", LINES(DOC.draft, "/2"), { body: { quantity: 5, sum: 500 } });
      expect(body(onlySum)).toMatchObject({ code: "missing_fields", missing: ["СуммаНДС"] });
      const item = await call("PATCH", LINES(DOC.draft, "/1"), { body: { Номенклатура_Key: id(44) } });
      expect(body(item)).toMatchObject({ code: "missing_fields" });
      // Та же цена, что была, — не изменение: суммы не нужны.
      const same = await call("PATCH", LINES(DOC.draft, "/1"), { body: { Цена: 100, Содержание: "Новое" } });
      expect(same.status, JSON.stringify(same.body)).toBe(202);
      expect(texts(body(same))).toEqual(["Услуги, строка 1: Содержание Работа 1 → Новое"]);
      expect(body(same).payload.СуммаДокумента).toBeUndefined();
      // Новая строка с количеством — тоже только с суммами.
      const add = await call("POST", LINES(DOC.draft), {
        body: { Номенклатура_Key: SERVICE, Количество: 1, Цена: 50 },
      });
      expect(body(add)).toMatchObject({ code: "missing_fields", missing: ["Сумма", "СуммаНДС"] });
      expect(f.patches).toEqual([]);
    });

    it("POST: строка в конец (английские синонимы колонок), номер — следующий; confirm", async () => {
      const { store, call, confirm } = setup();
      const res = await call("POST", LINES(DOC.draft), {
        body: { nomenclature: SERVICE, qty: 1, price: 50, sum: 50, vat_amount: 6, СчетДоходовБУ_Key: INCOME },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p.lines).toEqual({ table: "Услуги", op: "add" });
      expect(texts(p)).toEqual(["Услуги: добавлена строка 3", "СуммаДокумента 300 → 350"]);
      expect(p.payload.Услуги).toHaveLength(3);
      expect(p.payload.Услуги[2]).toEqual({
        LineNumber: "3",
        Номенклатура_Key: SERVICE,
        Количество: 1,
        Цена: 50,
        Сумма: 50,
        СуммаНДС: 6,
        СчетДоходовБУ_Key: INCOME,
      });
      expect(p.card.warnings.map((w: any) => w.code)).toContain("autocorrected");
      expect((await confirm(p.operationId)).status).toBe(200);
      expect(doc(store, DOC.draft).Услуги).toHaveLength(3);
      expect(doc(store, DOC.draft).СуммаДокумента).toBe(350);
    });

    it("DELETE строки: остальные перенумеровываются; удалить последнюю строку можно", async () => {
      const { f, store, call, confirm } = setup();
      const res = await call("DELETE", LINES(DOC.draft, "/1"));
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p.lines).toEqual({ table: "Услуги", op: "delete", lineNumber: 1 });
      expect(texts(p)).toEqual([
        "Услуги: удалена строка 1; строки 2…2 станут 1…1",
        "СуммаДокумента 300 → 200",
      ]);
      expect(p.payload.Услуги).toEqual([{ ...service(2, 2, 200, 24), LineNumber: "1" }]);
      expect((await confirm(p.operationId)).status).toBe(200);
      expect(doc(store, DOC.draft).Услуги).toEqual([
        expect.objectContaining({ LineNumber: "1", Сумма: 200 }),
      ]);

      const last = body(await call("DELETE", LINES(DOC.draft, "/1")));
      expect(last.payload).toEqual({ СуммаДокумента: 0, Услуги: [] });
      expect((await confirm(last.operationId)).status).toBe(200);
      expect(doc(store, DOC.draft).Услуги).toEqual([]);
      expect(f.patches.every((x) => (x.body.Услуги as any[]).every((r) => r.LineNumber != null))).toBe(true);
      // Тело у DELETE не нужно.
      expect((await call("DELETE", LINES(DOC.draft, "/1"), { body: { Количество: 1 } })).status).toBe(400);
    });

    it("PUT: часть целиком из {rows}; номера по порядку; суммы — тоже только присланные", async () => {
      const { store, call, confirm } = setup();
      const res = await call("PUT", LINES(DOC.draft), {
        body: { rows: [{ ...service(9, 4, 400, 48) }] },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p.lines).toEqual({ table: "Услуги", op: "replace" });
      expect(p.payload.Услуги).toEqual([{ ...service(1, 4, 400, 48), Содержание: "Работа 9" }]);
      expect(p.card.warnings.map((w: any) => w.code)).toContain("lines_renumbered");
      expect(texts(p)).toEqual(
        expect.arrayContaining([
          "Услуги: часть заменяется целиком — строк 2 → 1",
          "Услуги, строка 1: Количество 1 → 4",
          "Услуги: строки 2 больше не будет",
          "СуммаДокумента 300 → 400",
        ]),
      );
      expect((await confirm(p.operationId)).status).toBe(200);
      expect(doc(store, DOC.draft).Услуги).toEqual([
        expect.objectContaining({ LineNumber: "1", Количество: 4 }),
      ]);
      const bad = await call("PUT", LINES(DOC.draft), { body: { Услуги: [] } });
      expect(body(bad)).toMatchObject({ status: 422, code: "invalid_value", field: "rows" });
      const noSums = await call("PUT", LINES(DOC.draft), { body: { rows: [{ Количество: 1 }] } });
      expect(body(noSums)).toMatchObject({ status: 422, code: "missing_fields" });
    });
  });

  describe("REST /v1 lines: ошибки запроса", () => {
    it("строки нет — 404 object_not_found (lineNumber); номер не число — 422; части нет — 404; колонки нет — 422 unknown_field", async () => {
      const { f, call } = setup();
      const missing = await call("PATCH", LINES(DOC.draft, "/7"), { body: { Содержание: "x" } });
      expect(body(missing)).toMatchObject({ status: 404, code: "object_not_found", field: "lineNumber" });
      expect(body(missing).detail).toMatch(/строк 2/);
      expect(body(await call("DELETE", LINES(DOC.draft, "/abc")))).toMatchObject({
        status: 422,
        code: "invalid_value",
        field: "lineNumber",
      });
      expect(
        body(
          await call("POST", `/v1/documents/sales/${DOC.draft}/lines/Товары`, { body: { Содержание: "x" } }),
        ),
      ).toMatchObject({ status: 404, code: "resource_unknown", field: "table", allowedValues: ["Услуги"] });
      const unknown = await call("PATCH", LINES(DOC.draft, "/1"), { body: { Количествоо: 1 } });
      expect(body(unknown)).toMatchObject({ status: 422, code: "unknown_field", suggestion: "Количество" });
      expect(body(unknown).detail).toMatch(/Колонки «Количествоо» нет/);
      const number = await call("PATCH", LINES(DOC.draft, "/1"), {
        body: { LineNumber: 2, Содержание: "x" },
      });
      expect(body(number)).toMatchObject({ status: 422, code: "invalid_value", field: "LineNumber" });
      expect(
        (await call("PATCH", LINES(DOC.draft, "/1"), { body: { LineNumber: "1", Содержание: "x" } })).status,
      ).toBe(202);
      expect(body(await call("PATCH", LINES(DOC.draft, "/1"), { body: {} }))).toMatchObject({ status: 422 });
      // Английское имя части — с предупреждением.
      const english = await call("PATCH", `/v1/documents/sales/${DOC.draft}/lines/services/1`, {
        body: { Содержание: "y" },
      });
      expect(english.status).toBe(202);
      expect(body(english).lines.table).toBe("Услуги");
      // Методы: строка по номеру — PATCH/DELETE; часть — POST/PUT; перечень частей — только GET.
      expect((await call("POST", LINES(DOC.draft, "/1"), { body: {} })).headers.Allow).toBe("PATCH, DELETE");
      expect((await call("PATCH", LINES(DOC.draft), { body: {} })).headers.Allow).toBe("GET, POST, PUT");
      expect((await call("DELETE", `/v1/documents/sales/${DOC.draft}/lines`)).status).toBe(405);
      expect(body(await call("GET", LINES(DOC.draft, "/1")))).toMatchObject({
        status: 404,
        field: "lineNumber",
      });
      expect(f.patches).toEqual([]);
    });

    it("помечен на удаление — 409 deletion_marked; корректировка долга — 405; лишний параметр — 422", async () => {
      const { call } = setup();
      expect(body(await call("DELETE", LINES(DOC.marked, "/1")))).toMatchObject({
        status: 409,
        code: "deletion_marked",
      });
      expect(
        (await call("POST", `/v1/documents/debt-adjustments/${id(810)}/lines/Счета`, { body: {} })).status,
      ).toBe(405);
      expect(
        (await call("PATCH", LINES(DOC.draft, "/1"), { body: { Содержание: "x" }, query: { force: "1" } }))
          .status,
      ).toBe(422);
    });
  });

  describe("REST /v1 lines: проведённый документ, версия, права, повтор", () => {
    it("проведённый — 409 document_posted со шагами по пути строки; postedPolicy=repost — 3 шага, документ снова проведён", async () => {
      const { f, store, call, confirm } = setup();
      const rejected = await call("PATCH", LINES(DOC.posted, "/2"), {
        body: { Содержание: "ZZ-TEST правка" },
      });
      expect(rejected.status).toBe(409);
      expect(body(rejected)).toMatchObject({
        code: "document_posted",
        restSteps: [
          { method: "POST", path: `/v1/documents/sales/${DOC.posted}/actions/unpost` },
          { method: "PATCH", path: `/v1/documents/sales/${DOC.posted}/lines/Услуги/2` },
          { method: "POST", path: `/v1/documents/sales/${DOC.posted}/actions/post` },
        ],
        alternative: { query: "postedPolicy=repost" },
      });
      const deleteLine = body(await call("DELETE", LINES(DOC.posted, "/1")));
      expect(deleteLine).toMatchObject({
        code: "document_posted",
        alternative: { query: "postedPolicy=repost" },
      });

      const repost = await call("PATCH", LINES(DOC.posted, "/2"), {
        query: { postedPolicy: "repost" },
        body: { Количество: 3, Сумма: 300, СуммаНДС: 36 },
      });
      expect(repost.status, JSON.stringify(repost.body)).toBe(202);
      const p = body(repost);
      expect(p.card.steps.map((s: any) => s.op)).toEqual(["unpost", "patch", "post"]);
      expect(p.card).toMatchObject({ repost: true, temporarilyUnposted: true });
      expect(p.postedPolicy).toBe("repost");
      const done = await confirm(p.operationId);
      expect(body(done)).toMatchObject({ outcome: "applied", posted: true });
      expect(f.actions).toEqual([`${SALES}/Unpost`, `${SALES}/Post`]);
      expect(doc(store, DOC.posted)).toMatchObject({ Posted: true, СуммаДокумента: 400 });
      expect(doc(store, DOC.posted).Услуги[1]).toMatchObject({ LineNumber: "2", Количество: 3 });
    });

    it("версия: чужой If-Match — 412 в предпросмотре; правка между предпросмотром и confirm — 412, ничего не пишем", async () => {
      const { f, call, confirm } = setup();
      const stale = await call("PATCH", LINES(DOC.draft, "/1"), {
        body: { Содержание: "x" },
        headers: { ifMatch: 'W/"AAAAAAAAAAk="' },
      });
      expect(body(stale)).toMatchObject({ status: 412, code: "version_mismatch" });
      const etag = (await call("GET", `/v1/documents/sales/${DOC.draft}`)).headers.ETag!;
      const first = body(
        await call("PATCH", LINES(DOC.draft, "/1"), {
          body: { Содержание: "строка 1" },
          headers: { ifMatch: etag },
        }),
      );
      // Гонка двух правок разных строк: вторая подтверждена раньше — первая получает 412.
      const second = body(await call("PATCH", LINES(DOC.draft, "/2"), { body: { Содержание: "строка 2" } }));
      expect((await confirm(second.operationId)).status).toBe(200);
      const res = await confirm(first.operationId);
      expect(body(res)).toMatchObject({ status: 412, code: "version_mismatch", operationStatus: "failed" });
      expect(f.patches).toHaveLength(1);
    });

    it("confirm через шлюз агента — 403; без writable — предпросмотр с writeBlocked; белый список — update_document", async () => {
      const { f, call, confirm } = setup();
      const p = body(await call("PATCH", LINES(DOC.draft, "/1"), { body: { Содержание: "x" } }));
      expect(p.equivalentTools).toContain("write.document.update_document");
      expect(body(await confirm(p.operationId, { channel: "gateway" }))).toMatchObject({
        status: 403,
        code: "forbidden_scope",
      });
      const onlyPost = { writeTools: new Set(["write.document.post_document"]) };
      expect(body(await confirm(p.operationId, onlyPost))).toMatchObject({
        status: 403,
        code: "write_not_allowed",
      });
      expect(f.patches).toEqual([]);
      expect(body(await call("GET", `/v1/operations/${p.operationId}`)).status).toBe("preview");
    });

    it("тот же запрос — тот же предпросмотр; та же правка другой строки — новая операция", async () => {
      const { call } = setup();
      const req = { body: { Содержание: "x" } };
      const a = body(await call("PATCH", LINES(DOC.draft, "/1"), req));
      const b = body(await call("PATCH", LINES(DOC.draft, "/1"), req));
      expect(b).toMatchObject({ operationId: a.operationId, replayed: true });
      const c = body(await call("PATCH", LINES(DOC.draft, "/2"), req));
      expect(c.operationId).not.toBe(a.operationId);
      const d = body(await call("PATCH", `/v1/documents/sales/${DOC.draft}`, { body: { comment: "x" } }));
      expect(d.operationId).not.toBe(a.operationId);
    });

    it("ответ 1С потерян, строка записана — повторный confirm досверяет часть и не шлёт второй PATCH", async () => {
      const { f, store, call, confirm } = setup();
      const p = body(
        await call("PATCH", LINES(DOC.draft, "/2"), { body: { Количество: 3, Сумма: 300, СуммаНДС: 36 } }),
      );
      const request = f.conn.client.request as unknown as MockInstance<(...a: unknown[]) => Promise<unknown>>;
      const real = request.getMockImplementation()!;
      let failing = true;
      request.mockImplementation((...a: unknown[]) =>
        failing && a[1] === "PATCH"
          ? Promise.reject(new ODataError({ kind: "timeout", message: "1С не ответила вовремя" }))
          : real(...a),
      );
      expect(body(await confirm(p.operationId)).status).toBe("outcome_unknown");
      failing = false;
      // 1С на самом деле записала часть (версия +1).
      const row = doc(store, DOC.draft);
      Object.assign(row, p.payload, {
        DataVersion: Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]).toString("base64"),
      });
      const res = await confirm(p.operationId);
      expect(body(res)).toMatchObject({ status: "applied", reconciled: true });
      expect(f.patches).toEqual([]);
    });

    it("исход неизвестен, а часть в 1С другая (чужая правка) — конфликт досверки, повторно не отправляем", async () => {
      const { f, store, call, confirm } = setup();
      const p = body(await call("DELETE", LINES(DOC.draft, "/1")));
      const request = f.conn.client.request as unknown as MockInstance<(...a: unknown[]) => Promise<unknown>>;
      const real = request.getMockImplementation()!;
      let failing = true;
      request.mockImplementation((...a: unknown[]) =>
        failing && a[1] === "PATCH"
          ? Promise.reject(new ODataError({ kind: "timeout", message: "1С не ответила вовремя" }))
          : real(...a),
      );
      expect(body(await confirm(p.operationId)).status).toBe("outcome_unknown");
      failing = false;
      const row = doc(store, DOC.draft);
      row.Комментарий = "ZZ-TEST чужая правка";
      row.DataVersion = Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]).toString("base64");
      const res = await confirm(p.operationId);
      // Как у PATCH объекта: исход остаётся неизвестным, причина — конфликт досверки; второй записи нет.
      expect(body(res)).toMatchObject({ status: "outcome_unknown", problem: { code: "operation_conflict" } });
      expect(f.patches).toEqual([]);
      expect(row.Услуги).toHaveLength(2);
    });
  });

  describe("REST /v1 lines: зарплата и зачёт аванса", () => {
    it("расчётная часть: суммы — 422 calculated_by_1c; правка сотрудника сохраняет Результат, суммы не требуются", async () => {
      const { f, call } = setup();
      const sums = await call("PATCH", `/v1/payroll/accruals/${DOC.accrual}/lines/Начисления/1`, {
        body: { Результат: 1 },
      });
      expect(body(sums)).toMatchObject({ status: 422, code: "calculated_by_1c" });
      const employee = await call("PATCH", `/v1/payroll/accruals/${DOC.accrual}/lines/Начисления/1`, {
        body: { Сотрудник_Key: id(7) },
      });
      expect(employee.status, JSON.stringify(employee.body)).toBe(202);
      expect(body(employee).payload.Начисления).toEqual([
        { LineNumber: "1", Сотрудник_Key: id(7), ВидРасчета_Key: id(6), Результат: 500000 },
      ]);
      expect(body(employee).card.notes.join(" ")).toMatch(/Расчётные колонки .* не меняются/);
      expect(f.patches).toEqual([]);
    });

    it("manual-entries: строка Дт 3510 Кт 1210 — только с offsetAdvance:true (и предупреждением)", async () => {
      const { call } = setup();
      const path = `/v1/documents/manual-entries/${DOC.manual}/lines/Проводки`;
      const implicit = await call("POST", path, { body: { СчетДт: "3510", СчетКт: "1210", Сумма: 5 } });
      expect(body(implicit)).toMatchObject({ status: 422, code: "offset_requires_consent" });
      const explicit = await call("POST", path, {
        body: { СчетДт: "3510", СчетКт: "1210", Сумма: 5, offsetAdvance: true },
      });
      expect(explicit.status, JSON.stringify(explicit.body)).toBe(202);
      expect(body(explicit).card.warnings.map((w: any) => w.code)).toContain("advance_offset");
      expect(body(explicit).payload.Проводки[1]).toEqual({
        LineNumber: "2",
        СчетДт: "3510",
        СчетКт: "1210",
        Сумма: 5,
      });
    });
  });
}

describe("REST /v1 lines: журнал на диске (PR 1)", () => {
  it("предпросмотр строки → перезапуск → confirm → перезапуск → повтор replayed, одна запись", async () => {
    storeKind = "file";
    const s = setup();
    const p = body(
      await s.call("PATCH", LINES(DOC.draft, "/1"), { body: { Содержание: "ZZ-TEST после рестарта" } }),
    );
    await s.restart();
    expect(body(await s.call("GET", `/v1/operations/${p.operationId}`))).toMatchObject({
      status: "preview",
      lines: { table: "Услуги", op: "update", lineNumber: 1 },
    });
    expect((await s.confirm(p.operationId)).status).toBe(200);
    await s.restart();
    expect(body(await s.confirm(p.operationId))).toMatchObject({ replayed: true, outcome: "applied" });
    expect(s.f.patches).toHaveLength(1);
    expect(doc(s.store, DOC.draft).Услуги[0]).toMatchObject({ Содержание: "ZZ-TEST после рестарта" });
  });
});
