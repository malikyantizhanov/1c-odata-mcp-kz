/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { describeResource } from "../src/core/describe.js";
import { toOnec } from "../src/core/mapping.js";
import { getResource } from "../src/core/registry/index.js";
import { dispatch, type RestContext } from "../src/rest/router.js";
import { baseStore, BUYER, fake1C, id, KZT, ORG, type Store } from "./support/fake-1c.js";

/**
 * Запись входящих номера/даты четырёх банковских ресурсов (payment-orders-outgoing,
 * payment-orders-incoming, bank-receipts, bank-payments): реквизиты 1С `НомерВходящегоДокумента` /
 * `ДатаВходящегоДокумента` опубликованы и пишутся на создании и правке, поэтому английские алиасы
 * `incomingNumber` / `incomingDate` тоже записываемые (раньше схема врала `writable: false`, а русский ключ
 * писал в обход readOnly). Синтетика, настоящий toOnec + REST dispatch + fake-1c.
 */

const IN = "Document_ПлатежноеПоручениеВходящее";
const BANK_RESOURCES = [
  "payment-orders-outgoing",
  "payment-orders-incoming",
  "bank-receipts",
  "bank-payments",
] as const;

const headerProps = (extra: string[] = []) =>
  [
    "Ref_Key",
    "Number",
    "Date",
    "Posted",
    "DeletionMark",
    "Организация_Key",
    "Контрагент_Key",
    "ВалютаДокумента_Key",
    "СуммаДокумента",
    "ВидОперации",
    "Комментарий",
    "НомерВходящегоДокумента",
    "ДатаВходящегоДокумента",
    ...extra,
  ].map((name) => ({
    name,
    ...(name === "Date" || name === "ДатаВходящегоДокумента" ? { type: "Edm.DateTime" } : {}),
    ...(name === "Posted" ? { type: "Edm.Boolean" } : {}),
  }));

function setupStore(extra: Record<string, unknown> = {}): {
  store: Store;
  f: ReturnType<typeof fake1C>;
} {
  const store = baseStore();
  store[IN] = [
    {
      Ref_Key: id(900),
      Number: "7",
      Date: "2026-10-07T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ВалютаДокумента_Key: KZT,
      СуммаДокумента: 5000,
      ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств",
      Комментарий: "",
      ...extra,
    },
  ];
  const f = fake1C({
    store,
    honorSelect: true,
    entities: { [IN]: { properties: headerProps() } },
  });
  return { store, f };
}

const incoming = () => getResource("payment-orders-incoming")!;

describe("схема: входящие номер/дата банка записываемые", () => {
  it.each([...BANK_RESOURCES])("%s: incomingNumber/incomingDate writable", async (name) => {
    const schema = (await describeResource(name)) as any;
    const byName = Object.fromEntries(schema.fields.map((f: any) => [f.name, f]));
    expect(byName.incomingNumber).toMatchObject({
      onecName: "НомерВходящегоДокумента",
      writable: true,
    });
    expect(byName.incomingDate).toMatchObject({
      onecName: "ДатаВходящегоДокумента",
      writable: true,
    });
  });

  it("с подключением: те же флаги и имена 1С из $metadata", async () => {
    const { f } = setupStore();
    const schema = (await describeResource("payment-orders-incoming", f.conn)) as any;
    const byName = Object.fromEntries(schema.fields.map((f: any) => [f.name, f]));
    expect(byName.incomingNumber).toMatchObject({
      onecName: "НомерВходящегоДокумента",
      writable: true,
    });
    expect(byName.incomingDate).toMatchObject({
      onecName: "ДатаВходящегоДокумента",
      writable: true,
    });
  });

  it("чужие ресурсы не затронуты: у sales нет входящих полей, posted остался readOnly", async () => {
    const schema = (await describeResource("sales")) as any;
    const names = schema.fields.map((f: any) => f.name);
    expect(names).not.toContain("incomingNumber");
    expect(names).not.toContain("incomingDate");
    expect(schema.fields.find((f: any) => f.name === "posted")).toMatchObject({
      writable: false,
    });
  });
});

describe("toOnec: честная запись по английским и русским ключам", () => {
  it("английский и русский ключи пишут один реквизит; «0123» — строкой без потери нулей", async () => {
    const { f } = setupStore();
    const en = await toOnec(f.conn, incoming(), IN, { incomingNumber: "0123" }, { editing: false });
    expect(en.fields).toMatchObject({ НомерВходящегоДокумента: "0123" });
    expect(en.fields).not.toHaveProperty("Number");
    const ru = await toOnec(f.conn, incoming(), IN, { НомерВходящегоДокумента: "ВХ-7" }, { editing: false });
    expect(ru.fields).toMatchObject({ НомерВходящегоДокумента: "ВХ-7" });
    expect(ru.warnings.map((w) => `${String(w.from)}→${String(w.to)}`)).toContain(
      "НомерВходящегоДокумента→incomingNumber",
    );
  });

  it("дата пишется ISO «YYYY-MM-DD»; високосный день проходит", async () => {
    const { f } = setupStore();
    const out = await toOnec(
      f.conn,
      incoming(),
      IN,
      { incomingNumber: "КС-500", incomingDate: "2024-02-29" },
      { editing: false },
    );
    expect(out.fields).toMatchObject({
      НомерВходящегоДокумента: "КС-500",
      ДатаВходящегоДокумента: "2024-02-29",
    });
    expect(out.fields).not.toHaveProperty("Date");
  });

  it("attributes с русским именем тоже пишет (валидация та же)", async () => {
    const { f } = setupStore();
    const out = await toOnec(
      f.conn,
      incoming(),
      IN,
      {
        attributes: {
          НомерВходящегоДокумента: "ВХ-9",
          ДатаВходящегоДокумента: "2026-11-10",
        },
      },
      { editing: false },
    );
    expect(out.fields).toMatchObject({
      НомерВходящегоДокумента: "ВХ-9",
      ДатаВходящегоДокумента: "2026-11-10",
    });
  });

  it("противоречивые дубли отклоняются, совпадающие — сливаются", async () => {
    const { f } = setupStore();
    await expect(
      toOnec(
        f.conn,
        incoming(),
        IN,
        { incomingNumber: "A", НомерВходящегоДокумента: "B" },
        { editing: false },
      ),
    ).rejects.toMatchObject({
      problem: { code: "conflicting_params", status: 422 },
    });
    await expect(
      toOnec(
        f.conn,
        incoming(),
        IN,
        { incomingDate: "2026-11-10", ДатаВходящегоДокумента: "2026-11-11" },
        { editing: false },
      ),
    ).rejects.toMatchObject({
      problem: { code: "conflicting_params", status: 422 },
    });
    const same = await toOnec(
      f.conn,
      incoming(),
      IN,
      { incomingNumber: "A", НомерВходящегоДокумента: "A" },
      { editing: false },
    );
    expect(same.fields).toMatchObject({ НомерВходящегоДокумента: "A" });
  });

  it("номер не числом: 123, true и объект — 422 invalid_value (нули значимы)", async () => {
    const { f } = setupStore();
    for (const bad of [123, 0, true, { code: "0123" }])
      await expect(
        toOnec(f.conn, incoming(), IN, { incomingNumber: bad as never }, { editing: false }),
      ).rejects.toMatchObject({
        problem: { code: "invalid_value", status: 422 },
      });
    await expect(
      toOnec(f.conn, incoming(), IN, { attributes: { НомерВходящегоДокумента: 123 } }, { editing: false }),
    ).rejects.toMatchObject({
      problem: { code: "invalid_value", status: 422 },
    });
  });

  it("дата только «YYYY-MM-DD»: время, точки и несуществующие дни — 422", async () => {
    const { f } = setupStore();
    for (const bad of [
      "10.12.2026",
      "2026-11-10T00:00:00",
      "2026-13-01",
      "2026-00-10",
      "2026-02-30",
      "2023-02-29",
      "2026-11-1",
      "",
      "вчера",
    ])
      await expect(
        toOnec(f.conn, incoming(), IN, { incomingDate: bad }, { editing: false }),
      ).rejects.toMatchObject({
        problem: { code: "invalid_value", status: 422 },
      });
  });

  it("strict: без реквизита в $metadata английский ключ — unknown_field, а не тихая запись", async () => {
    const store = baseStore();
    store[IN] = [];
    const f = fake1C({
      store,
      entities: {
        [IN]: {
          properties: [{ name: "Ref_Key" }, { name: "Number" }, { name: "Date" }, { name: "Posted" }],
        },
      },
    });
    await expect(
      toOnec(f.conn, incoming(), IN, { incomingNumber: "X" }, { editing: false }),
    ).rejects.toMatchObject({
      problem: { code: "unknown_field", status: 422 },
    });
    await expect(
      toOnec(f.conn, incoming(), IN, { incomingDate: "2026-11-10" }, { editing: false }),
    ).rejects.toMatchObject({
      problem: { code: "unknown_field", status: 422 },
    });
  });

  it("внутренний Number отдельно, мусор — unknown_field; posted по-прежнему readOnly", async () => {
    const { f } = setupStore();
    const out = await toOnec(f.conn, incoming(), IN, { number: "42" }, { editing: false });
    expect(out.fields).toMatchObject({ Number: "42" });
    expect(out.fields).not.toHaveProperty("НомерВходящегоДокумента");
    await expect(
      toOnec(f.conn, incoming(), IN, { НесуществующийРеквизит: "x" }, { editing: false }),
    ).rejects.toMatchObject({
      problem: { code: "unknown_field", status: 422 },
    });
    await expect(toOnec(f.conn, incoming(), IN, { posted: true }, { editing: false })).rejects.toMatchObject({
      problem: { code: "read_only_field", status: 422 },
    });
  });

  it("чужой ресурс без поля: incomingNumber у sales — unknown_field", async () => {
    const store = baseStore();
    const SALES = "Document_РеализацияТоваровУслуг";
    store[SALES] = [];
    const f = fake1C({
      store,
      entities: {
        [SALES]: {
          properties: [
            { name: "Ref_Key" },
            { name: "Number" },
            { name: "Date", type: "Edm.DateTime" },
            { name: "Posted", type: "Edm.Boolean" },
            { name: "DeletionMark" },
            { name: "Комментарий" },
          ],
        },
      },
    });
    await expect(
      toOnec(f.conn, getResource("sales")!, SALES, { incomingNumber: "X" }, { editing: false }),
    ).rejects.toMatchObject({
      problem: { code: "unknown_field", status: 422 },
    });
  });
});

describe("REST: создание и правка с входящими номером/датой", () => {
  const BACKEND = { configured: true, authorized: true };

  function rest() {
    const { store, f } = setupStore();
    const operations = new MemoryOperationStore({
      now: () => Date.parse("2026-12-16T10:00:00Z"),
    });
    const ctx: RestContext = {
      conn: f.conn,
      channel: "http",
      confirm: BACKEND,
      operations,
    };
    const call = (method: string, path: string, req: Record<string, unknown> = {}) =>
      dispatch(ctx, { method, path, ...req });
    return { store, f, operations, call };
  }

  it("POST: предпросмотр write_enabled, confirm пишет русские реквизиты", async () => {
    const { store, f, call } = rest();
    const res = await call("POST", "/v1/documents/payment-orders-incoming", {
      body: {
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ВалютаДокумента_Key: KZT,
        Date: "2026-10-07T10:00:00",
        СуммаДокумента: 5000,
        ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств",
        incomingNumber: "0123",
        incomingDate: "2026-11-10",
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const preview = res.body as any;
    expect(preview.writable).toBe(true);
    expect(preview.payload).toMatchObject({
      НомерВходящегоДокумента: "0123",
      ДатаВходящегоДокумента: "2026-11-10",
    });
    expect(preview.payload).not.toHaveProperty("Number");
    const done = await call("POST", `/v1/operations/${preview.operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.body).toMatchObject({
      НомерВходящегоДокумента: "0123",
      ДатаВходящегоДокумента: "2026-11-10",
    });
    expect(store[IN]!.some((r) => r.НомерВходящегоДокумента === "0123")).toBe(true);
  });

  it("POST с числом и кривой датой — 422 до записи", async () => {
    const { f, call } = rest();
    for (const body of [
      { incomingNumber: 123 },
      { incomingDate: "10.12.2026" },
      { incomingNumber: "A", НомерВходящегоДокумента: "B" },
    ]) {
      const res = await call("POST", "/v1/documents/payment-orders-incoming", {
        body: { comment: "ZZ-TEST", ...body },
      });
      expect([400, 422].includes(res.status), JSON.stringify(res.body)).toBe(true);
    }
    expect(f.posts).toHaveLength(0);
  });

  it("PATCH непроведённого: номер и дата редактируются", async () => {
    const { store, f, call } = rest();
    const target = id(900);
    const res = await call("PATCH", `/v1/documents/payment-orders-incoming/${target}`, {
      body: { incomingNumber: "ВХ-77", incomingDate: "2026-11-11" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const preview = res.body as any;
    expect(preview.payload).toMatchObject({
      НомерВходящегоДокумента: "ВХ-77",
      ДатаВходящегоДокумента: "2026-11-11",
    });
    const done = await call("POST", `/v1/operations/${preview.operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((done.body as any).outcome).toBe("applied");
    expect(store[IN]!.find((r) => r.Ref_Key === target)).toMatchObject({
      НомерВходящегоДокумента: "ВХ-77",
      ДатаВходящегоДокумента: "2026-11-11",
    });
    expect(f.posts).toHaveLength(0);
  });
});

it("keeps 1C date-time fields on native bank document copies", async () => {
  const { f } = setupStore();
  const date = "2026-11-10T13:42:17";
  for (const input of [{ ДатаВходящегоДокумента: date }, { attributes: { ДатаВходящегоДокумента: date } }]) {
    const actual = await toOnec(f.conn, incoming(), IN, input, { editing: false });
    expect(actual.fields).toMatchObject({ ДатаВходящегоДокумента: date });
  }
});
