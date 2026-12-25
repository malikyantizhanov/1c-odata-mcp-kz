/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { FileOperationStore } from "../src/core/operation-store.js";
import { confirmList } from "../src/rest/operation-list.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { ODataError } from "../src/odata/errors.js";
import { plannedCard, plannedRead, withPlanned } from "../src/odata/planned.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, SERVICE } from "./support/fake-1c.js";

/** Список операций и проверка внутри операции: GUID назначается заранее, итог по каждому GUID — в том же ответе. */

const SALES = "Document_РеализацияТоваровУслуг";
const dirs: string[] = [];
const stores: FileOperationStore[] = [];
afterAll(() => {
  stores.forEach((s) => s.close());
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

function setup(settleDelaysMs: number[] = []) {
  const store = baseStore();
  store[SALES] = [
    {
      Ref_Key: id(701),
      Number: "2",
      Date: "2026-11-02T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ДокументОснование: "",
      ДокументОснование_Type: "",
      СуммаДокумента: 1000,
      ВалютаДокумента_Key: KZT,
      Комментарий: "",
      Товары: [{ LineNumber: "1", Номенклатура_Key: SERVICE, Количество: 1, Цена: 1000, Сумма: 1000 }],
    },
  ];
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [SALES]: {
        properties: [
          ...Object.keys(store[SALES][0]!)
            .filter((k) => k !== "Товары")
            .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) })),
          { name: "Товары", type: `Collection(StandardODATA.${SALES}_Товары_RowType)` },
        ],
      },
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "rest-list-"));
  dirs.push(dir);
  const operations = new FileOperationStore(dir);
  stores.push(operations);
  const base: RestContext = {
    conn: f.conn,
    channel: "http",
    confirm: { configured: true, authorized: true },
    operations,
    settleDelaysMs,
    callWriteTool: toolWriteCaller(f.conn),
  };
  const call = (
    method: string,
    path: string,
    req: Partial<RestRequest> = {},
    extra: Partial<RestContext> = {},
  ): Promise<RestResponse> => dispatch({ ...base, ...extra }, { method, path, ...req });
  return { f, store, operations, call };
}

const body = (r: RestResponse) => r.body as Record<string, any>;
const sale = (comment: string, extra: Record<string, unknown> = {}) => ({
  path: "/v1/documents/sales",
  body: { counterparty: BUYER, contract: CONTRACT, comment, ...extra },
});
const linked = (key: string) => ({
  ДокументОснование: `@${key}`,
  ДокументОснование_Type: `StandardODATA.${SALES}`,
});

describe("проверка записи внутри операции", () => {
  it("создание возвращает документ, прочитанный по назначенному GUID, и совпадение полей", async () => {
    const s = setup();
    const p = body(await s.call("POST", "/v1/documents/sales", { body: sale("A").body }));
    const r = await s.call("POST", `/v1/operations/${p.operationId}/confirm`);
    expect(r.status).toBe(201);
    const check = body(r).verification;
    expect(check.status).toBe("matched");
    expect(check.objects).toHaveLength(1);
    expect(check.objects[0]).toMatchObject({
      entitySet: SALES,
      ref: p.plannedId,
      ops: ["create"],
      status: "matched",
      differences: [],
    });
    expect(check.objects[0].compared).toContain("Комментарий");
    expect(check.objects[0].document.Ref_Key).toBe(p.plannedId);
    // В журнале операций копии документа нет — только итог.
    const saved = body(await s.call("GET", `/v1/operations/${p.operationId}`)).result.verification;
    expect(saved.status).toBe("matched");
    expect(saved.objects[0]).not.toHaveProperty("document");
  });

  it("называет поле, которое 1С записала иначе, с обоими значениями", async () => {
    const s = setup();
    const p = body(await s.call("POST", "/v1/documents/sales", { body: sale("A").body }));
    const read = s.f.conn.client.readAssigned.bind(s.f.conn.client);
    s.f.conn.client.readAssigned = async (set, ref) => {
      const row = await read(set, ref);
      return row && { ...row, Комментарий: "изменено 1С" };
    };
    const check = body(await s.call("POST", `/v1/operations/${p.operationId}/confirm`)).verification;
    expect(check.status).toBe("different");
    expect(check.objects[0].differences).toEqual([
      { field: "Комментарий", expected: "A", actual: "изменено 1С" },
    ]);
  });

  it("сбой контрольного чтения не отменяет запись", async () => {
    const s = setup();
    const p = body(await s.call("POST", "/v1/documents/sales", { body: sale("A").body }));
    s.f.conn.client.readAssigned = async () => {
      throw new ODataError({ kind: "timeout", message: "нет ответа" });
    };
    const r = await s.call("POST", `/v1/operations/${p.operationId}/confirm`);
    expect(r.status).toBe(201);
    expect(body(r)).toMatchObject({ status: "applied", verification: { status: "unread" } });
    expect(body(r).verification.objects[0].error).toContain("нет ответа");
  });

  it("правка, пометка и её снятие проверяются по отправленным полям", async () => {
    const s = setup();
    for (const [method, path, payload, expected] of [
      ["PATCH", `/v1/documents/sales/${id(701)}`, { comment: "B" }, ["Комментарий"]],
      ["DELETE", `/v1/documents/sales/${id(701)}`, undefined, ["DeletionMark"]],
      ["POST", `/v1/documents/sales/${id(701)}/actions/restore`, undefined, ["DeletionMark"]],
    ] as const) {
      const p = body(await s.call(method, path, payload ? { body: payload } : {}));
      const r = body(await s.call("POST", `/v1/operations/${p.operationId}/confirm`));
      expect(r.verification, path).toMatchObject({ status: "matched", objects: [{ compared: expected }] });
    }
  });

  it("потерянный ответ 1С выясняется по GUID сразу, без «исход неизвестен» и второй записи", async () => {
    const s = setup([1, 1]);
    const p = body(await s.call("POST", "/v1/documents/sales", { body: sale("A").body }));
    const client = s.f.conn.client;
    const create = client.create.bind(client);
    let sent = 0;
    client.create = (async (...args: Parameters<typeof create>) => {
      sent++;
      await create(...args);
      throw new ODataError({ kind: "timeout", message: "обрыв" });
    }) as typeof client.create;
    const r = body(await s.call("POST", `/v1/operations/${p.operationId}/confirm`));
    expect(r).toMatchObject({ status: "applied", reconciled: true, verification: { status: "matched" } });
    expect(sent).toBe(1);
    expect(s.store[SALES]!.filter((x) => x.Ref_Key === p.plannedId)).toHaveLength(1);
  });
});

describe("список операций", () => {
  it("каждому элементу — свой GUID до записи, зависимый ссылается на ещё не записанный", async () => {
    const s = setup();
    const list = body(
      await s.call("POST", "/v1/operations", {
        body: {
          items: [
            { key: "первый", ...sale("1") },
            { key: "второй", ...sale("2", linked("первый")) },
          ],
        },
      }),
    );
    expect(list).toMatchObject({ status: "preview", total: 2, ready: 2 });
    const [a, b] = list.items;
    expect(a.plannedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.plannedId).not.toBe(b.plannedId);
    expect(b.payload.ДокументОснование).toBe(a.plannedId);
    expect(s.store[SALES]).toHaveLength(1);
    // Порядок в подтверждении не важен: основание записывается раньше.
    const done = body(
      await s.call("POST", "/v1/operations/confirm", {
        body: { operations: [b.operationId, a.operationId] },
      }),
    );
    expect(done).toMatchObject({ status: "applied", total: 2, applied: 2, failed: 0, pending: 0 });
    expect(done.created).toEqual([b.plannedId, a.plannedId]);
    expect(done.items.map((x: any) => x.verification.status)).toEqual(["matched", "matched"]);
    const saved = s.store[SALES]!.map((x) => x.Ref_Key);
    expect(saved.indexOf(a.plannedId)).toBeLessThan(saved.indexOf(b.plannedId));
  });

  it("общие справочники списка читаются из 1С один раз, следующий список читает их заново", async () => {
    const s = setup();
    const request = vi.spyOn(s.f.conn.client, "request");
    const reads = () => request.mock.calls.filter((c) => (c[1] ?? "GET") === "GET").map((c) => String(c[0]));
    await s.call("POST", "/v1/operations", { body: { items: [{ key: "a", ...sale("A") }] } });
    const one = reads();
    request.mockClear();
    const items = Array.from({ length: 12 }, (_, i) => ({ key: `d${i}`, ...sale(`Док ${i}`) }));
    const list = body(await s.call("POST", "/v1/operations", { body: { items } }));
    expect(list).toMatchObject({ status: "preview", ready: 12 });
    expect(new Set(list.items.map((r: any) => r.plannedId)).size).toBe(12);
    expect(new Set(reads()).size).toBe(reads().length);
    expect(reads().length).toBeLessThanOrEqual(one.length);
    expect(reads().length).toBeGreaterThan(0);
  });

  it("два одинаковых элемента — два документа; повтор подтверждения ничего не создаёт", async () => {
    const s = setup();
    const list = body(await s.call("POST", "/v1/operations", { body: { items: [sale("x"), sale("x")] } }));
    expect(new Set(list.operations).size).toBe(2);
    const req = { body: { operations: list.operations } };
    await s.call("POST", "/v1/operations/confirm", req);
    const again = body(await s.call("POST", "/v1/operations/confirm", req));
    expect(again).toMatchObject({ status: "applied", applied: 2 });
    expect(again.items.every((x: any) => x.replayed)).toBe(true);
    expect(s.store[SALES]).toHaveLength(3);
  });

  it("отказ одного элемента не останавливает остальные, зависимый от него не отправляется", async () => {
    const s = setup();
    const list = body(
      await s.call("POST", "/v1/operations", {
        body: {
          items: [
            { key: "a", ...sale("плохой") },
            { key: "b", ...sale("2", linked("a")) },
            { key: "c", ...sale("3") },
          ],
        },
      }),
    );
    const client = s.f.conn.client;
    const create = client.create.bind(client);
    client.create = (async (...args: Parameters<typeof create>) => {
      if (args[1].Комментарий === "плохой")
        throw new ODataError({ kind: "bad_request", status: 400, message: "Не заполнен склад" });
      return create(...args);
    }) as typeof client.create;
    const done = body(
      await s.call("POST", "/v1/operations/confirm", { body: { operations: list.operations } }),
    );
    expect(done).toMatchObject({ status: "partial", applied: 1, failed: 1, skipped: 1 });
    expect(done.items.map((x: any) => x.status)).toEqual(["failed", "skipped", "applied"]);
    expect(done.items[1].problem.basis).toBe(list.items[0].plannedId);
    expect(done.created).toEqual([list.items[2].plannedId]);
  });

  it("ошибка в одном элементе не мешает подготовить остальные", async () => {
    const s = setup();
    const list = body(
      await s.call("POST", "/v1/operations", {
        body: {
          items: [
            { key: "a", path: "/v1/documents/sales", body: { нетТакогоПоля: 1 } },
            { key: "b", ...sale("2", linked("a")) },
            { key: "c", ...sale("3") },
          ],
        },
      }),
    );
    expect(list).toMatchObject({ status: "partial", total: 3, ready: 1 });
    expect(list.items.map((x: any) => x.status)).toEqual(["failed", "skipped", "preview"]);
    expect(list.items[0].problem.code).toBe("unknown_field");
  });

  it("одиночное подтверждение зависимого до основания — отказ без записи", async () => {
    const s = setup();
    const list = body(
      await s.call("POST", "/v1/operations", {
        body: {
          items: [
            { key: "a", ...sale("1") },
            { key: "b", ...sale("2", linked("a")) },
          ],
        },
      }),
    );
    const early = await s.call("POST", `/v1/operations/${list.operations[1]}/confirm`);
    expect(early.status).toBe(409);
    expect(body(early)).toMatchObject({ code: "precondition_failed", basis: list.items[0].plannedId });
    expect(s.store[SALES]).toHaveLength(1);
    await s.call("POST", `/v1/operations/${list.operations[0]}/confirm`);
    expect((await s.call("POST", `/v1/operations/${list.operations[1]}/confirm`)).status).toBe(201);
  });

  it("не уложились во время — in_progress, повтор дописывает остаток", async () => {
    const s = setup();
    const list = body(await s.call("POST", "/v1/operations", { body: { items: [sale("1"), sale("2")] } }));
    const ctx = { conn: s.f.conn, channel: "http" as const, store: s.operations };
    const first = (await confirmList(ctx, { operations: list.operations }, -1)).body as any;
    expect(first).toMatchObject({ status: "in_progress", pending: 2, applied: 0 });
    expect(s.store[SALES]).toHaveLength(1);
    const next = (await confirmList(ctx, { operations: list.operations })).body as any;
    expect(next).toMatchObject({ status: "applied", applied: 2 });
  });

  it("агент список не подтверждает; неверные списки отклоняются до 1С", async () => {
    const s = setup();
    const list = body(await s.call("POST", "/v1/operations", { body: { items: [sale("1")] } }));
    const req = { body: { operations: list.operations } };
    expect((await s.call("POST", "/v1/operations/confirm", req, { channel: "gateway" })).status).toBe(403);
    expect(
      (
        await s.call("POST", "/v1/operations/confirm", req, {
          confirm: { configured: true, authorized: false },
        })
      ).status,
    ).toBe(403);
    for (const items of [
      [],
      [
        { key: "a", ...sale("1", linked("b")) },
        { key: "b", ...sale("2") },
      ],
      [
        { key: "a", ...sale("1") },
        { key: "a", ...sale("2") },
      ],
      [{ path: "/v1/operations/x/confirm" }],
      Array.from({ length: 101 }, () => sale("x")),
    ])
      expect((await s.call("POST", "/v1/operations", { body: { items } })).status).toBe(422);
    expect(s.store[SALES]).toHaveLength(1);
  });
});

describe("документ нового контрагента готов до записи контрагента", () => {
  const party = {
    key: "p",
    path: "/v1/workflows/create-counterparty",
    body: { name: "Проверкин Новый", inn: "900303300001", legalType: "ФизическоеЛицо" },
  };
  const contract = (owner: string) => ({
    key: "c",
    path: "/v1/workflows/create-contract",
    body: {
      counterpartyRef: owner,
      kind: "СПокупателем",
      name: "Без договора",
      date: "2026-11-30",
      organization: ORG,
    },
  });
  const act = (owner: string, agreement: string) => ({
    key: "d",
    path: "/v1/documents/sales",
    body: { counterparty: owner, contract: agreement, comment: "новый" },
  });

  it("цепочка «@ключ»: карточки берутся из операций, после записи ссылки настоящие", async () => {
    const s = setup();
    const list = body(
      await s.call("POST", "/v1/operations", { body: { items: [party, contract("@p"), act("@p", "@c")] } }),
    );
    expect(list.items.map((x: any) => x.problem ?? x.status)).toEqual(["preview", "preview", "preview"]);
    const [p, c, d] = list.items;
    expect(d.payload).toMatchObject({ Контрагент_Key: p.plannedId, ДоговорКонтрагента_Key: c.plannedId });
    // В карточке — имена будущих объектов, а не GUID.
    expect(d.card.summary.known).toMatchObject({
      [p.plannedId]: "Проверкин Новый",
      [c.plannedId]: "Без договора",
    });
    expect(s.store.Catalog_Контрагенты).toHaveLength(1);
    expect(s.store[SALES]).toHaveLength(1);
    const done = body(
      await s.call("POST", "/v1/operations/confirm", { body: { operations: list.operations } }),
    );
    expect(done).toMatchObject({ status: "applied", applied: 3 });
    expect(s.store.Catalog_Контрагенты!.at(-1)!.Ref_Key).toBe(p.plannedId);
    expect(s.store.Catalog_ДоговорыКонтрагентов!.at(-1)).toMatchObject({
      Ref_Key: c.plannedId,
      Owner_Key: p.plannedId,
    });
    expect(s.store[SALES]!.at(-1)).toMatchObject({
      Контрагент_Key: p.plannedId,
      ДоговорКонтрагента_Key: c.plannedId,
    });
  });

  it("основания из прежних списков называются в dependsOn; раньше них документ не записывается", async () => {
    const s = setup();
    const preview = async (item: object) =>
      body(await s.call("POST", "/v1/operations", { body: { items: [item] } })).items[0];
    const p = await preview(party);
    const c = await preview({ ...contract(p.plannedId), dependsOn: [p.operationId] });
    // Договор назван, а его контрагент — нет: карточка контрагента находится через операцию договора.
    const d = await preview({ ...act(p.plannedId, c.plannedId), dependsOn: [c.operationId] });
    expect(d.problem ?? d.status).toBe("preview");
    const confirm = (id: string) => s.call("POST", `/v1/operations/${id}/confirm`);
    const early = await confirm(d.operationId);
    expect(early.status).toBe(409);
    expect(body(early)).toMatchObject({ code: "precondition_failed", basisOperation: c.operationId });
    expect(s.store[SALES]).toHaveLength(1);
    for (const row of [p, c, d]) expect((await confirm(row.operationId)).status).toBe(201);
    expect(s.store[SALES]!.at(-1)!.Контрагент_Key).toBe(p.plannedId);
    // Основание уже записано: карточка читается из 1С.
    const next = await preview({ ...act(p.plannedId, c.plannedId), dependsOn: [c.operationId] });
    expect(next.status).toBe("preview");
  });

  it("без dependsOn договор не найден; неизвестная и отменённая операции — отказ этого элемента", async () => {
    const s = setup();
    const p = body(await s.call("POST", "/v1/operations", { body: { items: [party] } })).items[0];
    const failed = async (dependsOn?: unknown) =>
      body(
        await s.call("POST", "/v1/operations", {
          body: { items: [{ ...act(p.plannedId, id(990)), ...(dependsOn ? { dependsOn } : {}) }] },
        }),
      );
    expect((await failed()).items[0].problem.code).toBe("ref_not_found");
    expect((await failed([`op_${id(5)}`])).items[0].problem.code).toBe("operation_not_found");
    await s.call("POST", `/v1/operations/${p.operationId}/cancel`);
    expect((await failed([p.operationId])).items[0].problem).toMatchObject({
      code: "precondition_failed",
      basisStatus: "cancelled",
    });
    expect((await failed("op")).code).toBe("invalid_value");
  });

  it("основание записано с другой ссылкой — документ не отправляется", async () => {
    const s = setup();
    const list = body(
      await s.call("POST", "/v1/operations", { body: { items: [party, contract("@p"), act("@p", "@c")] } }),
    );
    const [p, c, d] = list.items;
    await s.call("POST", `/v1/operations/${p.operationId}/confirm`);
    await s.call("POST", `/v1/operations/${c.operationId}/confirm`);
    const saved = (await s.operations.list((await firstKey(s, c.operationId))!, ["applied"], 10)).ops.find(
      (o) => o.id === c.operationId,
    )!;
    await s.operations.save({ ...saved, result: { ...saved.result!, id: CONTRACT } });
    const r = await s.call("POST", `/v1/operations/${d.operationId}/confirm`);
    expect(r.status).toBe(409);
    expect(body(r)).toMatchObject({ code: "precondition_failed", written: CONTRACT, writeAttempted: false });
    expect(s.store[SALES]).toHaveLength(1);
  });

  it("вместе с назначенными читаются и записанные карточки; чужие условия отбора идут в 1С", async () => {
    const card = plannedCard(
      "Catalog_Контрагенты",
      id(801),
      { Description: "Новый" },
      {
        properties: [
          { name: "Код", type: "Edm.String", nullable: true },
          { name: "IsFolder", type: "Edm.Boolean", nullable: true },
          { name: "Owner_Key", type: "Edm.Guid", nullable: true },
        ],
      },
    );
    expect(card.row).toEqual({
      Ref_Key: id(801),
      Description: "Новый",
      DeletionMark: false,
      Код: "",
      IsFolder: false,
      Owner_Key: "00000000-0000-0000-0000-000000000000",
    });
    const run = vi.fn(async () => ({ value: [] as object[] }));
    const list = vi.fn(async () => ({ value: [{ Ref_Key: id(2), Description: "Старый" }] }));
    const read = (query: string) =>
      withPlanned([card], () => plannedRead(`Catalog_Контрагенты${query}`, run, list));
    const both = `?$format=json&$select=Ref_Key,Description&$filter=Ref_Key eq guid'${id(801)}' or Ref_Key eq guid'${id(2)}'`;
    expect(await read(both)).toEqual({
      value: [
        { Ref_Key: id(801), Description: "Новый" },
        { Ref_Key: id(2), Description: "Старый" },
      ],
    });
    expect(run).not.toHaveBeenCalled();
    expect(await read(`(guid'${id(801)}')?$format=json&$select=Description`)).toEqual({
      Description: "Новый",
    });
    expect(await read(`(guid'${id(801)}')`)).toEqual(card.row);
    expect(run).not.toHaveBeenCalled();
    await read(`?$format=json&$filter=Owner_Key eq guid'${id(801)}'`);
    await read(`(guid'${id(2)}')?$format=json`);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

async function firstKey(s: ReturnType<typeof setup>, operationId: string): Promise<string | undefined> {
  const seen = vi.spyOn(s.operations, "get");
  await s.call("GET", `/v1/operations/${operationId}`);
  const key = seen.mock.calls.at(-1)?.[1];
  seen.mockRestore();
  return key;
}
