/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { docDate, statementDate } from "../src/odata/kz-time.js";
import { withPreviewClock } from "../src/odata/write-operation-context.js";
import { prepareDocument } from "../src/tools/write-documents.js";
import { baseStore, fake1C, type Store } from "./support/fake-1c.js";

/**
 * Дело 0.7.71: входящее платёжное поручение, созданное через REST с голой датой
 * «2026-12-21», легло в 1С как Date = ДатаВыписки = 00:00:00 — раньше реализации
 * 01:59:51 того же дня. Бухгалтерские документы из самой 1С несут полное время,
 * одинаковое у Date и ДатаВыписки. Здесь — только синтетика на подставной 1С.
 */

const SET = "Document_ПлатежноеПоручениеВходящее";
const BACKEND = { configured: true, authorized: true };

// Замороженные часы предпросмотра: 2026-12-21T11:07:51Z = 16:07:51 по Алматы (UTC+5).
const SECS = Math.floor(Date.parse("2026-12-21T11:07:51Z") / 1000)
  .toString(16)
  .padStart(8, "0");
const CLOCK_ID = `${SECS}abcdef8000000000000000000000000`;
const FROZEN = "2026-12-21T16:07:51";

const META = {
  properties: [
    { name: "Ref_Key" },
    { name: "DataVersion" },
    { name: "Number" },
    { name: "Date", type: "Edm.DateTime" },
    { name: "Posted" },
    { name: "DeletionMark" },
    { name: "Комментарий" },
    { name: "Оплачено" },
    { name: "ДатаВыписки", type: "Edm.DateTime" },
    { name: "НомерВходящегоДокумента" },
    { name: "ДатаВходящегоДокумента", type: "Edm.DateTime" },
  ],
};

function setup(store?: Store) {
  const s = store ?? baseStore();
  s[SET] ??= [];
  const f = fake1C({ store: s, honorSelect: true, entities: { [SET]: META } });
  const operations = new MemoryOperationStore({ now: () => Date.parse("2026-12-21T11:07:51Z") });
  const ctx: RestContext = {
    conn: f.conn,
    channel: "http",
    callWriteTool: toolWriteCaller(f.conn),
    confirm: BACKEND,
    operations,
  };
  const call = (method: string, path: string, req: Partial<RestRequest> = {}): Promise<RestResponse> =>
    withPreviewClock(CLOCK_ID, () => dispatch(ctx, { method, path, ...req }));
  return { f, store: s, call };
}

const body = (res: RestResponse) => res.body as Record<string, any>;

describe("statementDate: явное время и чужой день — буквально, голая выписка — время начисления", () => {
  it("голая и полуночная выписка в день начисления получают время начисления", () => {
    expect(statementDate("2026-12-21T16:07:51", "2026-12-21")).toBe("2026-12-21T16:07:51");
    expect(statementDate("2026-12-21T16:07:51", "2026-12-21T00:00:00")).toBe("2026-12-21T16:07:51");
  });
  it("явное время выписки сохраняется", () => {
    expect(statementDate("2026-12-21T16:07:51", "2026-12-21T09:15:00")).toBe("2026-12-21T09:15:00");
  });
  it("другой день выписки — буквально, время не выдумываем", () => {
    expect(statementDate("2026-12-21T16:07:51", "2026-12-22")).toBe("2026-12-22");
    expect(statementDate("2026-12-21T16:07:51", "2026-12-20T00:00:00")).toBe("2026-12-20T00:00:00");
  });
  it("не строки и пустота — сквозняком", () => {
    expect(statementDate(undefined, "2026-12-21")).toBe("2026-12-21");
    expect(statementDate("2026-12-21T16:07:51", "")).toBe("");
    expect(statementDate("2026-12-21T16:07:51", null)).toBe(null);
  });
  it("docDate: голая дата — день + замороженное время Алматы, явное время — как есть", () => {
    expect(docDate("2026-12-21", new Date("2026-12-21T11:07:51Z"))).toBe(FROZEN);
    expect(docDate("2026-12-21T09:15:00", new Date("2026-12-21T11:07:51Z"))).toBe("2026-12-21T09:15:00");
  });
});

describe("REST POST payment-orders-incoming с голой датой (синтетика, дело 0.7.71)", () => {
  const payload = () => ({
    date: "2026-12-21",
    Оплачено: true,
    ДатаВыписки: "2026-12-21",
    НомерВходящегоДокумента: "7",
    ДатаВходящегоДокумента: "2026-12-21",
    comment: "ZZ-TEST входящее ПП",
  });

  it("предпросмотр: Date и ДатаВыписки — одно время, день сохранён", async () => {
    const { call } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-incoming", { body: payload() });
    expect(res.status).toBe(202);
    const b = body(res);
    expect(b.payload.Date).toBe(FROZEN);
    expect(b.payload.ДатаВыписки).toBe(FROZEN);
    expect(b.payload.ДатаВходящегоДокумента).toBe("2026-12-21");
  });

  it("confirm пишет то же самое: reread хранит полное совпадающее время", async () => {
    const { store, call } = setup();
    const preview = await call("POST", "/v1/documents/payment-orders-incoming", { body: payload() });
    expect(preview.status).toBe(202);
    const done = await call("POST", `/v1/operations/${body(preview).operationId}/confirm`);
    expect([200, 201]).toContain(done.status);
    const row = store[SET]!.find((r) => r["Комментарий"] === "ZZ-TEST входящее ПП")!;
    expect(row).toBeDefined();
    expect(row["Date"]).toBe(FROZEN);
    expect(row["ДатаВыписки"]).toBe(FROZEN);
    expect(String(row["Date"]).slice(0, 10)).toBe("2026-12-21");
  });

  it("явное время Date сохраняется, голая выписка того же дня дотягивается к нему", async () => {
    const { call } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-incoming", {
      body: { ...payload(), date: "2026-12-21T09:15:00", comment: "ZZ-TEST явное время" },
    });
    expect(res.status).toBe(202);
    expect(body(res).payload.Date).toBe("2026-12-21T09:15:00");
    expect(body(res).payload.ДатаВыписки).toBe("2026-12-21T09:15:00");
  });

  it("явное время выписки не перетирается начислением", async () => {
    const { call } = setup();
    const res = await call("POST", "/v1/documents/payment-orders-incoming", {
      body: { ...payload(), ДатаВыписки: "2026-12-21T08:00:00", comment: "ZZ-TEST выписка утром" },
    });
    expect(res.status).toBe(202);
    expect(body(res).payload.Date).toBe(FROZEN);
    expect(body(res).payload.ДатаВыписки).toBe("2026-12-21T08:00:00");
  });
});

describe("MCP prepareDocument: голая ДатаВыписки дотягивается к Date", () => {
  it("одинаковое время начисления и выписки, день сохранён", async () => {
    const f = fake1C({ store: baseStore(), entities: { [SET]: META } });
    const { payload } = await withPreviewClock(CLOCK_ID, () =>
      prepareDocument(f.conn, {
        entitySet: SET,
        date: "2026-12-21",
        fields: { ДатаВыписки: "2026-12-21", Оплачено: true },
      }),
    );
    expect(payload["Date"]).toBe(FROZEN);
    expect(payload["ДатаВыписки"]).toBe(FROZEN);
  });
});
