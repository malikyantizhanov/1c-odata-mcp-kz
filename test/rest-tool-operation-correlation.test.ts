/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { logger } from "../src/logger.js";
import { dispatch, type RestContext, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import {
  BANK_ACC,
  BUYER,
  CONTRACT,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  VAT_NONE,
  baseStore,
  fake1C,
  id,
  type Row,
  type Store,
} from "./support/fake-1c.js";

/**
 * Корреляция журнала REST с журналом вызовов (аудит внутреннего вызова REST-адаптера):
 * успешный REST-предпросмотр сценария пишет "rest operation" (kind tool) с опциональным
 * toolOperationId — внутренним operationId MCP-предпросмотра из того же стека previewTool.
 * Связка доказывает, что "tool call" (mode preview) — именно внутренний вызов REST-адаптера,
 * а не обращение старого агента к MCP. Тело HTTP-ответа при этом не меняется.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REST_OP = /^op_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SALE_TOOL = "write.sales.quick_sale";
const SALES = "Document_РеализацияТоваровУслуг";
const INVOICES = "Document_СчетНаОплатуПокупателю";
const BACKEND = { configured: true, authorized: true };

const INVOICE = id(30);
const USER = id(50);
const ACC_INCOME = id(60);
const SAMPLE_SALE = id(40);

const serviceRow = (sum: number): Row => ({
  LineNumber: 1,
  Номенклатура_Key: SERVICE,
  Содержание: SERVICE_NAME,
  Количество: 1,
  Цена: sum,
  Сумма: sum,
  СтавкаНДС_Key: VAT_NONE,
  СуммаНДС: 0,
});

function saleStore(): Store {
  const store = baseStore();
  store["Catalog_Пользователи"] = [{ Ref_Key: USER, Description: "Автоматический REST-сервис" }];
  store[INVOICES] = [
    {
      Ref_Key: INVOICE,
      Number: "00000000003",
      Date: "2026-10-08T12:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ВалютаДокумента_Key: KZT,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: 1,
      Ответственный_Key: USER,
      УчитыватьНДС: false,
      СуммаВключаетНДС: true,
      СтруктурнаяЕдиница: BANK_ACC,
      СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета",
      СуммаДокумента: 1550,
      Услуги: [serviceRow(1550)],
      Товары: [],
    },
  ];
  store[SALES] = [
    {
      Ref_Key: SAMPLE_SALE,
      Number: "00000000018",
      Date: "2026-09-08T15:00:00",
      Posted: true,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      СуммаДокумента: 900,
      Услуги: [{ ...serviceRow(900), СчетДоходовБУ_Key: ACC_INCOME }],
      Товары: [],
    },
  ];
  return store;
}

async function saleFake(store: Store = saleStore()) {
  const f = fake1C({ store, printOnCreate: false });
  const entities = (await f.conn.getMetadata()).entities as Map<string, unknown>;
  const p = (name: string, type = name === "Date" ? "Edm.DateTime" : "Edm.String") => ({ name, type });
  entities.set(SALES, {
    entitySet: SALES,
    properties: [
      ...[
        "Ref_Key",
        "Number",
        "Date",
        "Posted",
        "DeletionMark",
        "Организация_Key",
        "Контрагент_Key",
        "Комментарий",
        "СуммаДокумента",
      ].map((n) => p(n)),
      p("Услуги", `Collection(StandardODATA.${SALES}_Услуги_RowType)`),
      p("Товары", `Collection(StandardODATA.${SALES}_Товары_RowType)`),
    ],
    navigations: [],
  });
  entities.set(`${SALES}_Услуги`, {
    properties: [p("СчетДоходовБУ_Key")],
    navigations: [{ name: "СчетДоходовБУ", toType: "StandardODATA.ChartOfAccounts_Типовой" }],
  });
  return f;
}

type Line = { obj: Record<string, any>; msg: unknown };

function captureLogger() {
  const lines: Line[] = [];
  const grab = (obj: unknown, msg?: unknown) => {
    lines.push({ obj: obj as Record<string, any>, msg });
  };
  vi.spyOn(logger, "info").mockImplementation(grab as never);
  vi.spyOn(logger, "warn").mockImplementation(grab as never);
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
});

const body = (res: RestResponse) => res.body as Record<string, any>;

describe("корреляция rest operation ↔ tool call для сценария", () => {
  it("успешный preview quick-sale: rest operation несёт toolOperationId внутреннего предпросмотра", async () => {
    const lines = captureLogger();
    const f = await saleFake();
    const operations = new MemoryOperationStore({ now: () => Date.now() });
    const ctx: RestContext = {
      conn: f.conn,
      channel: "http",
      confirm: BACKEND,
      operations,
      callWriteTool: toolWriteCaller(f.conn),
    };
    const res = await dispatch(ctx, {
      method: "POST",
      path: "/v1/workflows/quick-sale",
      body: { basis: "3", basisDate: "2026-10-08", date: "2026-10-08" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const p = body(res);
    expect(p).toMatchObject({ status: "preview", kind: "tool", resource: "quick-sale" });
    // Внутренний operationId инструмента в тело ответа не попадает.
    expect(JSON.stringify(p)).not.toMatch(/"operationId":"[0-9a-f]{8}-/);
    expect(JSON.stringify(p)).not.toContain("toolOperationId");

    const toolCalls = lines.filter(
      (l) => l.msg === "tool call" && l.obj.tool === SALE_TOOL && l.obj.mode === "preview",
    );
    expect(toolCalls).toHaveLength(1);
    const toolOp = toolCalls[0]!.obj.operationId;
    expect(typeof toolOp).toBe("string");
    expect(toolOp).toMatch(UUID);

    const restOps = lines.filter(
      (l) =>
        l.msg === "rest operation" &&
        l.obj.kind === "tool" &&
        l.obj.resource === "quick-sale" &&
        l.obj.status === "preview",
    );
    expect(restOps).toHaveLength(1);
    const rest = restOps[0]!.obj;
    expect(rest.operationId).toBe(p.operationId);
    expect(rest.operationId).toMatch(REST_OP);
    expect(rest.channel).toBe("http");
    expect(rest.tool).toBe(SALE_TOOL);
    // Фактическая запись журнала: поле присутствует и в сериализованной форме.
    expect(rest.toolOperationId).toBe(toolOp);
    expect(rest.toolOperationId).toMatch(UUID);
    expect(JSON.stringify(rest)).toContain(`"toolOperationId":"${toolOp}"`);
    // Тот же внешний traceId, что в теле HTTP-ответа.
    expect(typeof rest.traceId).toBe("string");
    expect(p.traceId).toBe(rest.traceId);
  });

  it("обычный предпросмотр create: нового поля toolOperationId нет", async () => {
    const lines = captureLogger();
    const f = await saleFake();
    const operations = new MemoryOperationStore({ now: () => Date.now() });
    const ctx: RestContext = {
      conn: f.conn,
      channel: "http",
      confirm: BACKEND,
      operations,
      callWriteTool: toolWriteCaller(f.conn),
    };
    const res = await dispatch(ctx, {
      method: "POST",
      path: "/v1/documents/sales",
      body: { counterparty: BUYER, comment: "synthetic" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const restOps = lines.filter(
      (l) => l.msg === "rest operation" && l.obj.kind === "create" && l.obj.resource === "sales",
    );
    expect(restOps.length).toBeGreaterThanOrEqual(1);
    for (const l of restOps) expect(l.obj).not.toHaveProperty("toolOperationId");
  });
});
