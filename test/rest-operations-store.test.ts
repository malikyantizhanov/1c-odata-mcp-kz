/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  FileOperationStore,
  MemoryOperationStore,
  openOperationStore,
  restOperationsConfigFrom,
  type Operation,
  type OperationStatus,
  type OperationStore,
} from "../src/core/operation-store.js";
import { defaultOperationStore, setDefaultOperationStore } from "../src/core/operations.js";
import { startRestOperations } from "../src/http.js";
import { logger } from "../src/logger.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, SERVICE, type Store } from "./support/fake-1c.js";

/**
 * Журнал операций REST на диске (PLAN2 PR 1, DECISIONS2 #2, #9, #10): предпросмотр и результат переживают
 * «перезапуск» (новый экземпляр хранилища на том же каталоге), повторный confirm не пишет второй раз, операция,
 * прерванная посреди записи, досверяется по plannedId, два процесса на одном томе не пишут дважды, нечитаемая запись
 * блокирует confirm и не удаляется, на диске нет открытых бизнес-данных и учётки, сроки хранения 7 дней / год.
 */

const SALES = "Document_РеализацияТоваровУслуг";
const DRAFT = id(701);
const BACKEND = { configured: true, authorized: true };
const T0 = Date.parse("2026-12-16T10:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "rest-ops-store-"));
  dirs.push(dir);
  return dir;
};

function makeStore(): Store {
  const store = baseStore();
  store[SALES] = [
    {
      Ref_Key: DRAFT,
      Number: "2",
      Date: "2026-11-02T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      СуммаДокумента: 1000,
      ВалютаДокумента_Key: KZT,
      Комментарий: "",
      Товары: [{ LineNumber: "1", Номенклатура_Key: SERVICE, Количество: 1, Цена: 1000, Сумма: 1000 }],
    },
  ];
  return store;
}

/** Подставная 1С и «процесс коннектора»: хранилище на каталоге dir; restart() — новый экземпляр на том же томе. */
function setup(dir = tempDir()) {
  const store = makeStore();
  const headerOf = (row: Record<string, unknown>) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]))
      .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [SALES]: {
        properties: [
          ...headerOf(store[SALES]![0]!),
          { name: "Товары", type: `Collection(StandardODATA.${SALES}_Товары_RowType)` },
        ],
      },
    },
  });
  const clock = { now: T0 };
  const open = () => {
    const s = new FileOperationStore(dir, { now: () => clock.now });
    opened.push(s);
    return s;
  };
  let operations: OperationStore = open();
  const call = (
    method: string,
    path: string,
    req: Partial<RestRequest> = {},
    extra: Partial<RestContext> = {},
    via: OperationStore = operations,
  ): Promise<RestResponse> =>
    dispatch(
      { conn: f.conn, channel: "http", confirm: BACKEND, operations: via, ...extra },
      { method, path, ...req },
    );
  return {
    f,
    store,
    dir,
    clock,
    get operations() {
      return operations;
    },
    open,
    call,
    confirm: (op: string, via: OperationStore = operations) =>
      call("POST", `/v1/operations/${op}/confirm`, {}, {}, via),
    /** «Перезапуск коннектора»: память процесса потеряна, каталог тот же. */
    restart: async () => {
      operations = open();
      return (operations as FileOperationStore).init();
    },
  };
}

const opened: FileOperationStore[] = [];
afterAll(() => opened.forEach((s) => s.close()));

const body = (res: RestResponse) => res.body as Record<string, any>;
const rows = (store: Store, ref: string) => store[SALES]!.filter((r) => r.Ref_Key === ref);
const opFile = (dir: string, op: string) => join(dir, `${op}.json`);
const readOp = (dir: string, op: string) => JSON.parse(readFileSync(opFile(dir, op), "utf8"));
const createSale = (s: ReturnType<typeof setup>, comment = "ZZ-TEST", headers?: RestRequest["headers"]) =>
  s.call("POST", "/v1/documents/sales", {
    body: { counterparty: BUYER, contract: CONTRACT, comment },
    ...(headers ? { headers } : {}),
  });

describe("журнал операций REST на диске: перезапуск", () => {
  it("предпросмотр → перезапуск → confirm (201) → перезапуск → повтор replayed, одна запись в 1С", async () => {
    const s = setup();
    const p = body(await createSale(s));
    expect(p.status).toBe("preview");
    expect(s.f.posts).toEqual([]);

    await s.restart();
    expect(body(await s.call("GET", `/v1/operations/${p.operationId}`))).toMatchObject({
      status: "preview",
      plannedId: p.plannedId,
      card: { title: expect.stringMatching(/черновик/) },
    });
    const done = await s.confirm(p.operationId);
    expect(done.status).toBe(201);
    expect(body(done)).toMatchObject({ outcome: "applied", id: p.plannedId, replayed: false });

    await s.restart();
    const replay = await s.confirm(p.operationId);
    expect(replay.status).toBe(201);
    expect(body(replay)).toMatchObject({ outcome: "applied", id: p.plannedId, replayed: true });
    expect(s.f.posts).toHaveLength(1);
    expect(rows(s.store, p.plannedId)).toHaveLength(1);
    expect(body(await s.call("GET", `/v1/operations/${p.operationId}`))).toMatchObject({
      status: "applied",
      result: { outcome: "applied", id: p.plannedId },
    });
  });

  it("executing при загрузке → outcome_unknown; 1С запись получила — досверка по plannedId без второго POST", async () => {
    const s = setup();
    const p = body(await createSale(s));
    // Процесс упал посреди записи: статус executing записан, 1С документ создала, ответа нет.
    await s.operations.update(p.operationId, await connKey(s, p.operationId), (o) => {
      o.status = "executing";
      o.attempts = 1;
    });
    s.store[SALES]!.push({ ...p.payload, Number: "9", DeletionMark: false, Posted: false });
    // Замок прежнего запуска (тот же pid после перезапуска контейнера, другой запуск) — брошен.
    writeFileSync(
      join(s.dir, `${p.operationId}.lock`),
      JSON.stringify({ pid: process.pid, host: hostname(), run: "прежний-запуск", at: T0 }),
    );
    const report = await s.restart();
    expect(report.recovered).toBe(1);
    expect(report.outcomeUnknown).toEqual([
      expect.objectContaining({ operationId: p.operationId, plannedId: p.plannedId, resource: "sales" }),
    ]);
    expect(existsSync(join(s.dir, `${p.operationId}.lock`))).toBe(false);
    const list = body(await s.call("GET", "/v1/operations", { query: { status: "outcome_unknown" } }));
    expect(list.data).toEqual([
      expect.objectContaining({
        operationId: p.operationId,
        status: "outcome_unknown",
        plannedId: p.plannedId,
      }),
    ]);
    const res = await s.confirm(p.operationId);
    expect(res.status).toBe(201);
    expect(body(res)).toMatchObject({ outcome: "applied", id: p.plannedId, reconciled: true });
    expect(s.f.posts).toEqual([]);
    expect(rows(s.store, p.plannedId)).toHaveLength(1);
  });

  it("executing при загрузке, а в 1С записи нет — повторный confirm отправляет один раз с той же ссылкой", async () => {
    const s = setup();
    const p = body(await createSale(s));
    await s.operations.update(p.operationId, await connKey(s, p.operationId), (o) => {
      o.status = "executing";
    });
    await s.restart();
    expect(body(await s.call("GET", `/v1/operations/${p.operationId}`)).status).toBe("outcome_unknown");
    expect((await s.confirm(p.operationId)).status).toBe(201);
    expect(s.f.posts.map((x) => x.body.Ref_Key)).toEqual([p.plannedId]);
  });

  it("истёкший предпросмотр после перезапуска — 410, в 1С ничего", async () => {
    const s = setup();
    const p = body(await createSale(s));
    s.clock.now += 31 * MINUTE;
    await s.restart();
    expect(body(await s.call("GET", `/v1/operations/${p.operationId}`)).status).toBe("expired");
    expect(body(await s.confirm(p.operationId))).toMatchObject({ status: 410, code: "operation_expired" });
    expect(s.f.posts).toEqual([]);
  });

  it("отмена переживает перезапуск: confirm после cancel — 409", async () => {
    const s = setup();
    const p = body(await createSale(s));
    expect(body(await s.call("POST", `/v1/operations/${p.operationId}/cancel`)).status).toBe("cancelled");
    await s.restart();
    expect(body(await s.confirm(p.operationId))).toMatchObject({ status: 409, code: "operation_conflict" });
    expect(s.f.posts).toEqual([]);
  });
});

/** Хеш подключения операции — из открытых полей файла (тесту не нужно знать, как он считается). */
async function connKey(s: ReturnType<typeof setup>, op: string): Promise<string> {
  return readOp(s.dir, op).connKey as string;
}

describe("журнал операций REST: два процесса на одном томе и замки", () => {
  it("параллельный confirm из двух экземпляров — одна запись в 1С, второй получает 409 или повтор", async () => {
    const s = setup();
    const p = body(await createSale(s));
    const a = s.operations;
    const b = s.open();
    await b.init();
    const [ra, rb] = await Promise.all([s.confirm(p.operationId, a), s.confirm(p.operationId, b)]);
    expect(s.f.posts).toHaveLength(1);
    const statuses = [ra.status, rb.status].sort();
    expect([
      [201, 409],
      [201, 201],
    ]).toContainEqual(statuses);
    if (statuses[1] === 409)
      expect(body(ra.status === 409 ? ra : rb)).toMatchObject({ code: "operation_conflict" });
    // После завершения любой экземпляр отдаёт сохранённый результат.
    expect(body(await s.confirm(p.operationId, b))).toMatchObject({ replayed: true, id: p.plannedId });
    expect(s.f.posts).toHaveLength(1);
  });

  it("живой замок другого хоста — 409 без записи; тот же замок старше 15 минут — перехват и досверка", async () => {
    const s = setup();
    const p = body(await createSale(s));
    const lock = join(s.dir, `${p.operationId}.lock`);
    writeFileSync(lock, JSON.stringify({ pid: 1, host: "другой-хост", run: "x", at: T0 }));
    const busy = await s.confirm(p.operationId);
    expect(body(busy)).toMatchObject({ status: 409, code: "operation_conflict" });
    expect(body(busy).detail).toMatch(/выполняется/);
    expect(s.f.posts).toEqual([]);
    expect(body(await s.call("GET", `/v1/operations/${p.operationId}`)).status).toBe("preview");

    s.clock.now += 16 * MINUTE; // замок брошен; предпросмотр ещё жив (TTL 30 мин)
    const res = await s.confirm(p.operationId);
    expect(res.status).toBe(201);
    expect(s.f.posts).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
  });
});

describe("журнал операций REST: повреждённые записи", () => {
  async function applied() {
    const s = setup();
    const p = body(await createSale(s));
    return { s, p };
  }

  it("файл не JSON — confirm 409 (повреждена), GET — outcome_unknown, файл не удаляется даже через два года", async () => {
    const { s, p } = await applied();
    writeFileSync(opFile(s.dir, p.operationId), "{испорчено");
    const report = await s.restart();
    expect(report.unreadable).toEqual([p.operationId]);
    const res = await s.confirm(p.operationId);
    expect(body(res)).toMatchObject({ status: 409, code: "operation_conflict", damaged: true });
    expect(body(res).detail).toMatch(/повреждена/);
    expect(body(await s.call("GET", `/v1/operations/${p.operationId}`))).toMatchObject({
      status: "outcome_unknown",
      damaged: true,
    });
    expect((await s.call("POST", `/v1/operations/${p.operationId}/cancel`)).status).toBe(409);
    s.clock.now += 2 * 365 * DAY;
    await s.restart();
    expect(existsSync(opFile(s.dir, p.operationId))).toBe(true);
    expect(s.f.posts).toEqual([]);
  });

  it("неверный ключ журнала — confirm заблокирован, plannedId виден для сверки", async () => {
    const { s, p } = await applied();
    writeFileSync(join(s.dir, ".snapshot-key"), randomBytes(32));
    await s.restart();
    const res = await s.confirm(p.operationId);
    expect(body(res)).toMatchObject({ status: 409, code: "operation_conflict", plannedId: p.plannedId });
    expect(body(res).detail).toMatch(/plannedId/);
    const list = body(await s.call("GET", "/v1/operations", { query: { status: "outcome_unknown" } }));
    expect(list.data).toEqual([
      expect.objectContaining({ operationId: p.operationId, damaged: true, plannedId: p.plannedId }),
    ]);
    expect(s.f.posts).toEqual([]);
  });

  it("неизвестная версия записи и подменённый статус — тоже «повреждена», без записи в 1С", async () => {
    const { s, p } = await applied();
    const other = body(await createSale(s, "ZZ-TEST другой"));
    const v2 = readOp(s.dir, p.operationId);
    writeFileSync(opFile(s.dir, p.operationId), JSON.stringify({ ...v2, v: 2 }));
    // Статус открытым текстом входит в AAD: «applied → preview» руками не даёт повторной записи.
    await s.confirm(other.operationId);
    expect(s.f.posts).toHaveLength(1);
    const tampered = readOp(s.dir, other.operationId);
    writeFileSync(opFile(s.dir, other.operationId), JSON.stringify({ ...tampered, status: "preview" }));
    await s.restart();
    for (const op of [p.operationId, other.operationId])
      expect(body(await s.confirm(op))).toMatchObject({ status: 409, code: "operation_conflict" });
    expect(s.f.posts).toHaveLength(1);
    expect(readOp(s.dir, p.operationId).v).toBe(2);
  });
});

describe("журнал операций REST: Idempotency-Key и содержимое файлов", () => {
  it("Idempotency-Key между экземплярами: тот же запрос — та же операция, другой — 422", async () => {
    const s = setup();
    const headers = { idempotencyKey: "rag-msg-42:1" };
    const first = body(await createSale(s, "ZZ-TEST", headers));
    await s.restart();
    const again = await createSale(s, "ZZ-TEST", headers);
    expect(again.status).toBe(202);
    expect(body(again)).toMatchObject({ operationId: first.operationId, replayed: true });
    const reused = await createSale(s, "ZZ-TEST другое", headers);
    expect(body(reused)).toMatchObject({ status: 422, code: "idempotency_key_reused" });
    const files = readdirSync(s.dir).filter((n) => n.startsWith("idem-"));
    expect(files).toHaveLength(1);
    expect(files[0]).not.toContain("rag-msg-42");
  });

  it("на диске нет открытых бизнес-данных, учётки и самого Idempotency-Key; права 0700/0600", async () => {
    const s = setup();
    const secret = `ZZ-TEST-тайна-${Date.now()}`;
    const p = body(await createSale(s, secret, { idempotencyKey: "idem-key-XYZ-secret" }));
    await s.confirm(p.operationId);
    const all = readdirSync(s.dir)
      .map((n) => n + "\n" + readFileSync(join(s.dir, n)).toString("utf8"))
      .join("\n");
    // Пароль подставной 1С — одна буква; учётку проверяем по именам полей и адресу базы.
    for (const needle of [
      secret,
      "idem-key-XYZ-secret",
      '"password"',
      '"username"',
      s.f.conn.cfg.baseUrl,
      BUYER,
    ])
      expect(all).not.toContain(needle);
    const rec = readOp(s.dir, p.operationId);
    expect(Object.keys(rec).sort()).toEqual(
      [
        "v",
        "id",
        "connKey",
        "database",
        "channel",
        "status",
        "kind",
        "resource",
        "objectId",
        "createdAt",
        "updatedAt",
        "expiresAt",
        "confirmedAt",
        "attempts",
        "fingerprint",
        "idemKeyHash",
        "plannedId",
        "sealed",
      ].sort(),
    );
    expect(rec).toMatchObject({
      v: 1,
      status: "applied",
      kind: "create",
      resource: "sales",
      plannedId: p.plannedId,
    });
    if (process.platform !== "win32") {
      expect(statSync(s.dir).mode & 0o777).toBe(0o700);
      for (const n of readdirSync(s.dir)) expect(statSync(join(s.dir, n)).mode & 0o777, n).toBe(0o600);
    }
  });
});

/** Операция для проверок уборки (минимальный план; содержимое не важно). */
function fakeOp(n: number, status: OperationStatus, updatedAt: number): Operation {
  return {
    id: `op_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    connKey: "k",
    database: "default",
    channel: "http",
    status,
    createdAt: updatedAt,
    updatedAt,
    expiresAt: updatedAt + 30 * MINUTE,
    method: "POST",
    path: "/v1/documents/sales",
    fingerprint: `f${n}`,
    plan: {
      kind: "create",
      resource: "sales",
      path: "/v1/documents/sales",
      entitySet: SALES,
      steps: [],
      notes: [],
      warnings: [],
      writable: true,
    },
    tools: [],
    preview: {},
    attempts: 0,
  };
}

describe.each(["memory", "file"] as const)("сроки хранения и потолок (%s)", (kind) => {
  const make = (clock: { now: number }, max = 5_000): OperationStore => {
    const opts = { now: () => clock.now, max };
    if (kind === "memory") return new MemoryOperationStore(opts);
    const s = new FileOperationStore(tempDir(), opts);
    opened.push(s);
    return s;
  };

  it("завершённые — 7 дней, неопределённые — год; потолок вытесняет только завершённые", async () => {
    const clock = { now: T0 };
    const store = make(clock, 2);
    expect(store.info()).toEqual({ store: kind, retainHours: 168, previewTtlMinutes: 30 });
    for (const [n, status] of [
      [1, "applied"],
      [2, "outcome_unknown"],
      [3, "failed"],
      [4, "incomplete"],
    ] as const)
      await store.add(fakeOp(n, status, T0 + n));
    // Потолок 2 завершённых: третьей нет, неопределённые не считаются.
    await store.add(fakeOp(5, "cancelled", T0 + 5));
    const ids = async () => (await store.list("k", [], 100)).ops.map((o) => o.id.slice(-1)).sort();
    expect(await ids()).toEqual(["2", "3", "4", "5"]);
    clock.now = T0 + 8 * DAY;
    await store.add(fakeOp(6, "preview", clock.now));
    expect(await ids()).toEqual(["2", "4", "6"]);
    clock.now = T0 + 366 * DAY;
    await store.add(fakeOp(7, "applied", clock.now));
    expect(await ids()).toEqual(["7"]);
  });
});

describe("журнал операций REST: настройки и старт (DECISIONS2 #9)", () => {
  it("по умолчанию file в каталоге rest-operations рядом с журналом записи; неверные значения — ошибка", () => {
    const cfg = restOperationsConfigFrom({}, "/data/write-journal");
    expect(cfg).toMatchObject({ store: "file", explicit: false, dir: "/data/rest-operations" });
    expect(
      restOperationsConfigFrom(
        {
          ODATA_REST_OPERATIONS_STORE: "memory",
          ODATA_REST_OPERATIONS_DIR: "/vol/ops",
          ODATA_REST_OPERATIONS_RETAIN_HOURS: "48",
          ODATA_REST_PREVIEW_TTL_MINUTES: "15",
        },
        "/data/write-journal",
      ),
    ).toMatchObject({
      store: "memory",
      explicit: true,
      dir: "/vol/ops",
      options: { retainMs: 48 * 60 * MINUTE, previewTtlMs: 15 * MINUTE },
    });
    const ttl = (minutes: string) =>
      restOperationsConfigFrom({ ODATA_REST_PREVIEW_TTL_MINUTES: minutes }, "/d/j").options.previewTtlMs;
    expect(ttl("4320")).toBe(3 * DAY);
    expect(ttl("10080")).toBe(7 * DAY);
    // Вне пределов — срок по умолчанию.
    expect([ttl("10081"), ttl("0"), ttl("1.5")]).toEqual([undefined, undefined, undefined]);
    expect(() => restOperationsConfigFrom({ ODATA_REST_OPERATIONS_STORE: "redis" }, "/d/j")).toThrow(
      /file или memory/,
    );
    expect(() => restOperationsConfigFrom({ ODATA_REST_OPERATIONS_RETAIN_HOURS: "0" }, "/d/j")).toThrow(
      /1 до 8760/,
    );
  });

  it("каталог недоступен: с токеном подтверждения или явным file — не стартуем; иначе предупреждение и память", async () => {
    const blocker = join(tempDir(), "файл");
    writeFileSync(blocker, "не каталог");
    const cfg = restOperationsConfigFrom({ ODATA_REST_OPERATIONS_DIR: join(blocker, "ops") }, "/d/j");
    await expect(openOperationStore(cfg, { confirmConfigured: true })).rejects.toThrow(
      /ODATA_REST_CONFIRM_TOKEN.*не стартует/,
    );
    await expect(
      openOperationStore({ ...cfg, explicit: true }, { confirmConfigured: false }),
    ).rejects.toThrow(/ODATA_REST_OPERATIONS_STORE=file/);
    const soft = await openOperationStore(cfg, { confirmConfigured: false });
    expect(soft.store.kind).toBe("memory");
    expect(soft.warning).toMatch(/в памяти/);
  });

  it("старт HTTP-режима: строка rest operations restored и отдельная — операции с неизвестным исходом", async () => {
    const s = setup();
    const p = body(await createSale(s));
    await s.operations.update(p.operationId, await connKey(s, p.operationId), (o) => {
      o.status = "outcome_unknown";
    });
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    const previous = defaultOperationStore();
    try {
      const store = await startRestOperations({ ODATA_REST_OPERATIONS_DIR: s.dir }, "/d/j", true);
      opened.push(store as FileOperationStore);
      expect(defaultOperationStore()).toBe(store);
      const restored = info.mock.calls.find((c) => c[1] === "rest operations restored")?.[0];
      expect(restored).toMatchObject({
        dir: s.dir,
        loaded: 1,
        recovered: 0,
        unreadable: 0,
        outcomeUnknown: 1,
      });
      const unknown = warn.mock.calls.find((c) => String(c[1]).startsWith("rest operations outcome unknown"));
      expect(JSON.stringify(unknown?.[0])).toContain(p.plannedId);
      expect(JSON.stringify([...info.mock.calls, ...warn.mock.calls])).not.toContain("ZZ-TEST");
    } finally {
      setDefaultOperationStore(previous);
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("GET /v1/system/capabilities сообщает, где журнал операций и сроки", async () => {
    const s = setup();
    const res = await s.call(
      "GET",
      "/v1/system/capabilities",
      {},
      {
        callTool: async () => ({ content: [{ type: "text", text: "{}" }], structuredContent: {} }),
      },
    );
    expect(res.status).toBe(200);
    expect(body(res).operations).toEqual({ store: "file", retainHours: 168, previewTtlMinutes: 30 });
  });
});
