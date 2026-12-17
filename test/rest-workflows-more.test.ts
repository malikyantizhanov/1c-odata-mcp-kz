/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  FileOperationStore,
  MemoryOperationStore,
  type OperationStore,
} from "../src/core/operation-store.js";
import type { ToolCaller } from "../src/core/reports.js";
import { VAT_NOTE } from "../src/core/workflows.js";
import { buildOpenApi } from "../src/rest/openapi.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import {
  BANK_ACC,
  BIN,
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
import {
  ACCRUAL as PAYROLL_ACCRUAL,
  EMP1 as PAYROLL_EMP1,
  EMP2 as PAYROLL_EMP2,
  EMP_NEW as PAYROLL_EMP_NEW,
  EMP_BACK as PAYROLL_EMP_BACK,
  PAYROLL_TOOL,
  accrualDoc as payrollAccrualDoc,
  payrollFake,
} from "./support/payroll-accrual.js";
import {
  ACC_IBAN,
  C_KCELL,
  IBAN,
  KCELL,
  KCELL_BIN,
  N_CUP,
  N_SMS,
  OLD_INVOICE,
  SI,
  SI_TOOL,
  TWIN_A,
  VAT16,
  supplierInvoiceFake,
} from "./support/supplier-invoice.js";

/**
 * Сценарии PLAN2 PR 4 через механизм PR 3 (тот же проверенный MCP-инструмент, предпросмотр → операция tool → confirm
 * токеном бэкенда) на подставной 1С: quick-sale (write.sales.quick_sale, «на основании» счёта и напрямую),
 * reconciliation (write.counterparty.quick_reconciliation — цифры из регистра 1С), services-receipt
 * (write.purchase.create_services_receipt — общая обёртка server.ts, один документ). Для каждого: предпросмотр →
 * confirm → replay без второй записи; данные в 1С изменились — 412; не хватает данных — 200 needs_input; шлюз — 403.
 */

const SALE_TOOL = "write.sales.quick_sale";
const RECON_TOOL = "write.counterparty.quick_reconciliation";
const RECEIPT_TOOL = "write.purchase.create_services_receipt";
const SALES = "Document_РеализацияТоваровУслуг";
const INVOICES = "Document_СчетНаОплатуПокупателю";
const ACTS = "Document_АктСверкиВзаиморасчетов";
const RECEIPTS = "Document_ПоступлениеТоваровУслуг";
const BACKEND = { configured: true, authorized: true };

let storeKind: "memory" | "file" = "memory";
const dirs: string[] = [];
const files: FileOperationStore[] = [];
afterAll(() => {
  for (const s of files) s.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function newStore(now: () => number, dir?: string): OperationStore {
  if (storeKind === "memory" && !dir) return new MemoryOperationStore({ now });
  const root = dir ?? mkdtempSync(join(tmpdir(), "rest-workflows-more-"));
  if (!dir) dirs.push(root);
  const store = new FileOperationStore(root, { now });
  files.push(store);
  return store;
}

type Fake = ReturnType<typeof fake1C>;
/** Подмена ответа инструмента на confirm: потерянный ответ или заданный результат (без вызова инструмента). */
type Intercept = "lost" | ((args: Record<string, unknown>) => Promise<CallToolResult>) | undefined;

/** REST поверх подставной 1С с настоящим пишущим вызывающим; workflow — путь сценария. */
function rest(f: Fake, workflow: string) {
  const real = toolWriteCaller(f.conn);
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let intercept: Intercept;
  const caller: ToolCaller = async (name, args) => {
    calls.push({ name, args });
    if (name !== "write.operation.status" && args.confirm === true && intercept) {
      const mode = intercept;
      intercept = undefined;
      if (mode !== "lost") return mode(args);
      await real(name, args);
      throw new Error("Request timed out");
    }
    return real(name, args);
  };
  const now = Date.now();
  let operations = newStore(() => now);
  const dir = operations instanceof FileOperationStore ? dirs.at(-1) : undefined;
  const call = (
    method: string,
    path: string,
    req: Partial<RestRequest> = {},
    extra: Partial<RestContext> = {},
  ): Promise<RestResponse> =>
    dispatch(
      { conn: f.conn, channel: "http", confirm: BACKEND, operations, callWriteTool: caller, ...extra },
      { method, path, ...req },
    );
  return {
    calls,
    call,
    path: `/v1/workflows/${workflow}`,
    preview: (body: unknown, extra: Partial<RestContext> = {}) =>
      call("POST", `/v1/workflows/${workflow}`, { body }, extra),
    confirm: (op: string, extra: Partial<RestContext> = {}) =>
      call("POST", `/v1/operations/${op}/confirm`, {}, extra),
    interceptNext: (mode: Intercept) => {
      intercept = mode;
    },
    restart: async () => {
      operations = newStore(() => now, dir);
      await (operations as FileOperationStore).init();
    },
  };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const postsTo = (f: Fake, set: string) => f.posts.filter((p) => p.set === set);
const toolCalls = (r: ReturnType<typeof rest>) => r.calls.map((c) => [c.name, c.args.confirm ?? false]);

// ─── quick-sale ────────────────────────────────────────────────────────────────────────────────────────────────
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

/** Счёт № 3 (основание) и реализация-образец счетов учёта — как test/quick-sale.test.ts. */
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

async function saleFake(store: Store = saleStore()): Promise<Fake> {
  const f = fake1C({ store, printOnCreate: false });
  const entities = (await f.conn.getMetadata()).entities as Map<string, unknown>;
  const p = (name: string, type = name === "Date" ? "Edm.DateTime" : "Edm.String") => ({ name, type });
  entities.set(SALES, {
    entitySet: SALES,
    properties: [
      ...["Ref_Key", "Number", "Date", "Posted", "DeletionMark", "Организация_Key", "СуммаДокумента"].map(
        (n) => p(n),
      ),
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

const ON_BASIS = { basis: "3", basisDate: "2026-10-08", date: "2026-10-08" };

// ─── reconciliation ────────────────────────────────────────────────────────────────────────────────────────────
const T_CP = id(500);
const T_CONTRACT = id(501);
const A1210 = id(510);
const A6010 = id(512);
const A1030 = id(513);
const DOC_SALE = id(520);
const DOC_PAY = id(521);
const cpType = "StandardODATA.Catalog_Контрагенты";
const contractType = "StandardODATA.Catalog_ДоговорыКонтрагентов";

/** Реализация на 1000 и оплата 400 по 1210, сальдо на начало 250 — как test/quick-reconciliation.test.ts. */
function reconStore(): Store {
  const both = [{ ExtDimensionType_Key: T_CP }, { ExtDimensionType_Key: T_CONTRACT }];
  const rec = (r: Row): Row => ({ Организация_Key: ORG, Active: true, ...r });
  return {
    ...baseStore(),
    ChartOfCharacteristicTypes_ВидыСубконтоТиповые: [
      { Ref_Key: T_CP, PredefinedDataName: "Контрагенты" },
      { Ref_Key: T_CONTRACT, PredefinedDataName: "Договоры" },
    ],
    ChartOfAccounts_Типовой: [
      { Ref_Key: A1210, Code: "1210", ExtDimensionTypes: both },
      { Ref_Key: A6010, Code: "6010", ExtDimensionTypes: [] },
      { Ref_Key: A1030, Code: "1030", ExtDimensionTypes: [] },
    ],
    "AccountingRegister_Типовой/RecordsWithExtDimensions": [
      rec({
        Period: "2026-10-05T10:00:00",
        Recorder: DOC_SALE,
        Recorder_Type: "StandardODATA.Document_РеализацияТоваровУслуг",
        AccountDr_Key: A1210,
        ExtDimensionDr1: BUYER,
        ExtDimensionDr1_Type: cpType,
        ExtDimensionDr2: CONTRACT,
        ExtDimensionDr2_Type: contractType,
        AccountCr_Key: A6010,
        Сумма: 1000,
      }),
      rec({
        Period: "2026-10-07T09:00:00",
        Recorder: DOC_PAY,
        Recorder_Type: "StandardODATA.Document_ПлатежноеПоручениеВходящее",
        AccountDr_Key: A1030,
        AccountCr_Key: A1210,
        ExtDimensionCr1: BUYER,
        ExtDimensionCr1_Type: cpType,
        ExtDimensionCr2: CONTRACT,
        ExtDimensionCr2_Type: contractType,
        Сумма: 400,
      }),
    ],
    "AccountingRegister_Типовой/Balance": [
      {
        Account_Key: A1210,
        ExtDimension1: BUYER,
        ExtDimension1_Type: cpType,
        ExtDimension2: CONTRACT,
        ExtDimension2_Type: contractType,
        Организация_Key: ORG,
        СуммаBalance: 250,
      },
    ],
    Document_РеализацияТоваровУслуг: [
      { Ref_Key: DOC_SALE, Number: "00000000019", Date: "2026-10-05T10:00:00" },
    ],
    Document_ПлатежноеПоручениеВходящее: [
      { Ref_Key: DOC_PAY, Number: "00000000007", Date: "2026-10-07T09:00:00" },
    ],
    [ACTS]: [],
  };
}

const RECON = { counterparty: BIN, contract: "б/н", from: "2026-10-01", to: "2026-10-09" };

// ─── services-receipt ──────────────────────────────────────────────────────────────────────────────────────────
const KIND_ART = id(201);
const KIND_DEP = id(202);
const ART = id(211);
const DEP = id(221);
const ACC_7210 = id(241);
const ACC_3310 = id(243);
const RECEIPT_SAMPLE = id(734);
const ROW = `${RECEIPTS}_Услуги`;
const dims = (...keys: string[]) =>
  keys.map((k, i) => ({ LineNumber: String(i + 1), ExtDimensionType_Key: k }));
const strings = (...names: string[]) => names.map((name) => ({ name, type: "Edm.String" }));

/** Счёт 7210 (статьи затрат, подразделения), справочники и метаданные поступления — как test/services-receipt.test.ts. */
function receiptFake(opts: { sample?: "with-article" | "without-article" } = {}): Fake {
  const store = baseStore();
  const item = (Ref_Key: string, Description: string) => ({
    Ref_Key,
    Description,
    IsFolder: false,
    DeletionMark: false,
  });
  store["Catalog_СтатьиЗатрат"] = [{ ...item(ART, "Прочие расходы"), Code: "00001" }];
  store["Catalog_ПодразделенияОрганизаций"] = [item(DEP, "Администрация")];
  store["ChartOfCharacteristicTypes_ВидыСубконтоТиповые"] = [
    item(KIND_ART, "Статьи затрат"),
    item(KIND_DEP, "Подразделения"),
  ];
  store["ChartOfAccounts_Типовой"] = [
    { Ref_Key: ACC_7210, Code: "7210", ExtDimensionTypes: dims(KIND_ART, KIND_DEP) },
    { Ref_Key: ACC_3310, Code: "3310", ExtDimensionTypes: [] },
  ];
  const sampleAccounting = {
    СчетЗатратБУ_Key: ACC_7210,
    ...(opts.sample === "with-article"
      ? { СубконтоЗатратБУ1: ART, СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат" }
      : {}),
  };
  store[RECEIPTS] = opts.sample
    ? [
        {
          Ref_Key: RECEIPT_SAMPLE,
          Number: "27",
          Date: "2026-10-31T00:00:00",
          Posted: true,
          DeletionMark: false,
          Организация_Key: ORG,
          Контрагент_Key: BUYER,
          ДоговорКонтрагента_Key: CONTRACT,
          ВидОперации: "Услуги",
          Услуги: [{ LineNumber: "1", Номенклатура_Key: SERVICE, Сумма: 100, ...sampleAccounting }],
        },
      ]
    : [];
  const nav = (name: string) => ({ name, toType: "ChartOfAccounts_Типовой", collection: false });
  return fake1C({
    store,
    printOnCreate: false,
    entities: {
      ChartOfAccounts_Типовой: { properties: strings("Ref_Key", "Code") },
      [RECEIPTS]: {
        properties: [
          ...strings(
            "Ref_Key",
            "Number",
            "Date",
            "Posted",
            "DeletionMark",
            "Организация_Key",
            "Контрагент_Key",
            "ДоговорКонтрагента_Key",
            "ВидОперации",
            "ВалютаДокумента_Key",
            "КурсВзаиморасчетов",
            "КратностьВзаиморасчетов",
            "Комментарий",
            "СуммаДокумента",
            "СуммаВключаетНДС",
            "СчетУчетаРасчетовСКонтрагентом_Key",
          ),
          { name: "Услуги", type: `Collection(StandardODATA.${ROW}_RowType)` },
        ],
        navigations: [nav("СчетУчетаРасчетовСКонтрагентом")],
      },
      [ROW]: {
        properties: strings(
          "LineNumber",
          "Номенклатура_Key",
          "Содержание",
          "Количество",
          "Цена",
          "Сумма",
          "СтавкаНДС_Key",
          "СуммаНДС",
          "СчетЗатратБУ_Key",
          ...[1, 2, 3].flatMap((n) => [`СубконтоЗатратБУ${n}`, `СубконтоЗатратБУ${n}_Type`]),
        ),
        navigations: [nav("СчетЗатратБУ")],
      },
    },
  });
}

const RECEIPT = {
  counterpartyRef: BUYER,
  contractRef: CONTRACT,
  date: "2026-10-15",
  comment: "ZZ-TEST поступление услуг",
  expenseAccount: "7210",
  costArticle: "Прочие расходы",
  department: "Администрация",
  settlementAccount: "3310",
  lines: [{ nomenclatureRef: SERVICE, content: "ZZ-TEST услуга", price: 125000 }],
};

describe.each(["memory", "file"] as const)("хранилище операций: %s", (kind) => {
  beforeEach(() => {
    storeKind = kind;
  });

  describe("REST /v1/workflows/quick-sale", () => {
    it("по счёту: предпросмотр 202 (организация — из основания) → confirm 201 + Location реализации и печать Р-1; повтор — replayed; счёт не тронут", async () => {
      const f = await saleFake();
      const r = rest(f, "quick-sale");
      const res = await r.preview(ON_BASIS, { organizationHeader: "Другая организация" });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p).toMatchObject({
        status: "preview",
        kind: "tool",
        resource: "quick-sale",
        writable: true,
        equivalentTools: [SALE_TOOL],
        card: {
          title: "Реализация товаров и услуг: создать (без проведения)",
          steps: [{ n: 1, op: "create", method: "POST", path: "/v1/documents/sales" }],
          summary: { basis: { ref: INVOICE, number: "3" }, buyer: { ref: BUYER } },
          possibleDuplicates: [],
        },
      });
      expect(p.card.steps[0].title).toMatch(/^Реализация товаров и услуг \(без проведения\)/);
      expect(p.card.organization).toBeUndefined();
      expect(p.card.notes).toContain(VAT_NOTE);
      expect(p.card.notes.join(" ")).toMatch(/из счёта-основания/);
      expect(p.location).toBe(`/v1/documents/sales/${p.plannedId}`);
      // X-Organization при основании не применяется: инструменту организация не передаётся.
      expect(r.calls[0]!.args).toEqual(ON_BASIS);
      expect(f.posts).toEqual([]);

      const done = await r.confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(body(done)).toMatchObject({
        status: "applied",
        resource: "quick-sale",
        id: p.plannedId,
        location: `/v1/documents/sales/${p.plannedId}`,
        posted: false,
        data: {
          sale: { ref: p.plannedId, posted: false, operationKind: "Услуги", total: 1550 },
          ids: [{ step: "sale", resource: "sales", id: p.plannedId }],
          print: [{ form: "service-act", path: `/v1/documents/sales/${p.plannedId}/print/service-act` }],
        },
      });
      expect(done.headers.Location).toBe(`/v1/documents/sales/${p.plannedId}`);
      expect(postsTo(f, SALES)).toHaveLength(1);
      expect(postsTo(f, SALES)[0]!.body).toMatchObject({
        Ref_Key: p.plannedId,
        Posted: false,
        ДокументОснование: INVOICE,
        Контрагент_Key: BUYER,
      });
      // Счёт-основание инструмент только читает: не проводит и не меняет.
      expect(f.patches).toEqual([]);
      expect(f.actions).toEqual([]);
      expect(f.store[INVOICES]![0]!.Posted).toBe(false);
      expect(r.calls.at(-1)!.args).toMatchObject({ ...ON_BASIS, confirm: true });

      const again = await r.confirm(p.operationId);
      expect(again.status).toBe(201);
      expect(body(again)).toMatchObject({ replayed: true, id: p.plannedId });
      expect(postsTo(f, SALES)).toHaveLength(1);
    });

    it("payload реализации совпадает с прямым MCP-вызовом quick_sale на тех же данных", async () => {
      const f = await saleFake();
      const r = rest(f, "quick-sale");
      await r.confirm(body(await r.preview(ON_BASIS)).operationId);
      const direct = await saleFake();
      const plan = await direct.call(SALE_TOOL, ON_BASIS);
      await direct.call(SALE_TOOL, {
        ...ON_BASIS,
        confirm: true,
        operationId: plan.structuredContent!.operationId,
      });
      const strip = ({ Ref_Key: _r, Date: _d, ...rest }: Row) => rest;
      expect(postsTo(f, SALES)).toHaveLength(1);
      expect(strip(postsTo(f, SALES)[0]!.body)).toEqual(strip(postsTo(direct, SALES)[0]!.body));
    });

    it("напрямую (buyer + lines): организация из X-Organization; неоднозначный покупатель — 200 needs_input без операции", async () => {
      const f = await saleFake();
      const r = rest(f, "quick-sale");
      const direct = { buyer: BUYER, date: "2026-10-08", lines: [{ ref: SERVICE, price: 70 }] };
      const res = await r.preview(direct, { organizationHeader: "Aru Market ИП" });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(body(res).card.organization).toMatchObject({ id: ORG, source: "header" });
      expect(r.calls[0]!.args.organization).toBe(ORG);
      const done = await r.confirm(body(res).operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(postsTo(f, SALES)[0]!.body).not.toHaveProperty("ДокументОснование");

      const ask = await r.preview({ ...direct, buyer: "TRADE" });
      expect(ask.status, JSON.stringify(ask.body)).toBe(200);
      expect(body(ask)).toMatchObject({
        status: "needs_input",
        resource: "quick-sale",
        choices: [{ field: "buyer" }],
        questions: [{ field: "buyer" }],
      });
      expect(body(ask).operationId).toBeUndefined();
      expect(postsTo(f, SALES)).toHaveLength(1);
    });

    it("договор изменился между предпросмотром и confirm — 412, в 1С ничего не ушло", async () => {
      const f = await saleFake();
      const r = rest(f, "quick-sale");
      const p = body(await r.preview(ON_BASIS));
      f.store.Catalog_ДоговорыКонтрагентов![0]!.НомерДоговора = "R-200";
      const res = await r.confirm(p.operationId);
      expect(res.status, JSON.stringify(res.body)).toBe(412);
      expect(body(res)).toMatchObject({
        code: "version_mismatch",
        operationStatus: "failed",
        writeAttempted: false,
      });
      expect(f.posts).toEqual([]);
    });

    it("потерянный ответ → outcome_unknown; повтор досверяет журнал инструмента без второй записи", async () => {
      const f = await saleFake();
      const r = rest(f, "quick-sale");
      const p = body(await r.preview(ON_BASIS));
      r.interceptNext("lost");
      const lost = await r.confirm(p.operationId);
      expect(body(lost)).toMatchObject({ status: "outcome_unknown", problem: { code: "outcome_unknown" } });
      expect(postsTo(f, SALES)).toHaveLength(1);
      const retry = await r.confirm(p.operationId);
      expect(retry.status, JSON.stringify(retry.body)).toBe(201);
      expect(body(retry)).toMatchObject({ id: p.plannedId, reconciled: true });
      expect(postsTo(f, SALES)).toHaveLength(1);
      expect(r.calls.slice(-2).map((c) => c.name)).toEqual(["write.operation.status", SALE_TOOL]);
    });

    it("шлюз onec.request: предпросмотр — да, confirm — 403; outputDir и batchKey — 422", async () => {
      const f = await saleFake();
      const r = rest(f, "quick-sale");
      const res = await r.preview(ON_BASIS, { channel: "gateway", confirm: undefined });
      expect(res.status).toBe(202);
      const denied = await r.confirm(body(res).operationId, { channel: "gateway" });
      expect(denied.status).toBe(403);
      for (const field of ["outputDir", "batchKey"]) {
        const bad = await r.preview({ ...ON_BASIS, [field]: "x" });
        expect(bad.status).toBe(422);
        expect(body(bad)).toMatchObject({ code: "unknown_field", field });
      }
      expect(f.posts).toEqual([]);
    });
  });

  describe("REST /v1/workflows/reconciliation", () => {
    it("предпросмотр 202 (цифры из регистра 1С) → confirm 201 + Location акта и печать; повтор — replayed", async () => {
      const f = fake1C({ store: reconStore(), printOnCreate: false });
      const r = rest(f, "reconciliation");
      const res = await r.preview(RECON);
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p).toMatchObject({
        kind: "tool",
        resource: "reconciliation",
        equivalentTools: [RECON_TOOL],
        card: {
          title: "Акт сверки взаиморасчётов: создать (без проведения)",
          steps: [
            {
              n: 1,
              op: "create",
              path: "/v1/documents/reconciliation-acts",
              title: "Акт сверки (без проведения)",
            },
          ],
          organization: { id: ORG, source: "single" },
          summary: {
            counterparty: { ref: BUYER },
            opening: 250,
            turnovers: { debit: 1000, credit: 400 },
            closing: 850,
          },
          possibleDuplicates: [],
        },
      });
      expect(p.card.steps[0].plannedId).toBe(p.plannedId);
      expect(p.card.notes.join(" ")).toMatch(/из регистра бухгалтерии 1С/);
      expect(p.card.notes).not.toContain(VAT_NOTE);
      expect(p.location).toBe(`/v1/documents/reconciliation-acts/${p.plannedId}`);
      expect(f.posts).toEqual([]);

      const done = await r.confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(body(done)).toMatchObject({
        id: p.plannedId,
        location: `/v1/documents/reconciliation-acts/${p.plannedId}`,
        posted: false,
        data: {
          act: { ref: p.plannedId, posted: false },
          ids: [{ step: "act", resource: "reconciliation-acts", id: p.plannedId }],
          print: [
            {
              form: "reconciliation",
              path: `/v1/documents/reconciliation-acts/${p.plannedId}/print/reconciliation`,
            },
          ],
        },
      });
      expect(postsTo(f, ACTS)).toHaveLength(1);
      expect(postsTo(f, ACTS)[0]!.body).toMatchObject({
        Ref_Key: p.plannedId,
        Posted: false,
        ОстатокНаНачало: 250,
      });
      expect(toolCalls(r)).toEqual([
        [RECON_TOOL, false],
        [RECON_TOOL, true],
      ]);

      const again = await r.confirm(p.operationId);
      expect(body(again)).toMatchObject({ replayed: true, id: p.plannedId });
      expect(postsTo(f, ACTS)).toHaveLength(1);
    });

    it("движения регистра изменились между предпросмотром и confirm — 412 (журнал инструмента: prepared), в 1С ничего", async () => {
      const f = fake1C({ store: reconStore(), printOnCreate: false });
      const r = rest(f, "reconciliation");
      const p = body(await r.preview(RECON));
      f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]!.push({
        Организация_Key: ORG,
        Active: true,
        Period: "2026-10-08T09:00:00",
        Recorder: id(525),
        Recorder_Type: "StandardODATA.Document_ПлатежноеПоручениеВходящее",
        AccountDr_Key: A1030,
        AccountCr_Key: A1210,
        ExtDimensionCr1: BUYER,
        ExtDimensionCr1_Type: cpType,
        ExtDimensionCr2: CONTRACT,
        ExtDimensionCr2_Type: contractType,
        Сумма: 100,
      });
      f.store.Document_ПлатежноеПоручениеВходящее!.push({
        Ref_Key: id(525),
        Number: "00000000008",
        Date: "2026-10-08T09:00:00",
      });
      const res = await r.confirm(p.operationId);
      expect(res.status, JSON.stringify(res.body)).toBe(412);
      expect(body(res)).toMatchObject({ code: "version_mismatch", writeAttempted: false });
      expect(body(res).detail).toMatch(/новый предпросмотр/);
      expect(f.posts).toEqual([]);
      // 412 — только после подтверждения журналом инструмента, что ничего не отправлено.
      expect(r.calls.at(-1)!.name).toBe("write.operation.status");
    });

    it("несколько похожих контрагентов — 200 needs_input без операции", async () => {
      const store = reconStore();
      store.Catalog_Контрагенты!.push({
        Ref_Key: id(540),
        Description: 'ТОО "TRADESPACE GROUP"',
        НаименованиеПолное: 'ТОО "TRADESPACE GROUP"',
        ИдентификационныйКодЛичности: "111111111111",
        DeletionMark: false,
      });
      const f = fake1C({ store, printOnCreate: false });
      const r = rest(f, "reconciliation");
      const res = await r.preview({ counterparty: "TRADESPACE G", to: "2026-10-09" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(body(res)).toMatchObject({ status: "needs_input", resource: "reconciliation" });
      expect(body(res).questions.length).toBeGreaterThan(0);
      expect(body((await r.call("GET", "/v1/operations")) as RestResponse).data).toEqual([]);
      expect(f.posts).toEqual([]);
    });

    it("шлюз: confirm — 403; запись закрыта для инструмента — writeBlocked", async () => {
      const f = fake1C({ store: reconStore(), printOnCreate: false });
      const r = rest(f, "reconciliation");
      const res = await r.preview(RECON, { channel: "gateway", confirm: undefined });
      expect(res.status).toBe(202);
      expect((await r.confirm(body(res).operationId, { channel: "gateway" })).status).toBe(403);
      const others = new Set(["write.sales.quick_invoice"]);
      const blocked = await r.preview({ ...RECON, to: "2026-10-08" }, { writeTools: others });
      expect(body(blocked)).toMatchObject({ writable: false, writeBlocked: { code: "write_not_allowed" } });
      expect((await r.confirm(body(blocked).operationId, { writeTools: others })).status).toBe(403);
      expect(f.posts).toEqual([]);
    });
  });

  describe("REST /v1/workflows/services-receipt", () => {
    it("предпросмотр 202 (один шаг, plannedId обёртки) → confirm 201 + Location поступления; повтор — replayed", async () => {
      const f = receiptFake();
      const r = rest(f, "services-receipt");
      const res = await r.preview(RECEIPT);
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p).toMatchObject({
        kind: "tool",
        resource: "services-receipt",
        equivalentTools: [RECEIPT_TOOL],
        card: {
          title: "Поступление услуг: создать (без проведения)",
          steps: [{ n: 1, op: "create", path: "/v1/documents/purchases" }],
          organization: { id: ORG, source: "single" },
          summary: {
            payload: {
              ВидОперации: "Услуги",
              Контрагент_Key: BUYER,
              СуммаДокумента: 125000,
              Услуги: [{ СчетЗатратБУ_Key: ACC_7210, СубконтоЗатратБУ1: ART, СубконтоЗатратБУ2: DEP }],
            },
          },
        },
      });
      expect(p.card.steps[0].plannedId).toBe(p.plannedId);
      expect(typeof p.plannedId).toBe("string");
      expect(p.location).toBe(`/v1/documents/purchases/${p.plannedId}`);
      expect(p.card.notes.join(" ")).toMatch(/коннектор их не считает/);
      expect(f.posts).toEqual([]);

      const done = await r.confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(body(done)).toMatchObject({
        id: p.plannedId,
        location: `/v1/documents/purchases/${p.plannedId}`,
        posted: false,
        data: {
          document: { ref: p.plannedId },
          ids: [{ step: "receipt", resource: "purchases", id: p.plannedId }],
          print: [],
        },
      });
      expect(postsTo(f, RECEIPTS)).toHaveLength(1);
      expect(postsTo(f, RECEIPTS)[0]!.body).toMatchObject({
        Ref_Key: p.plannedId,
        Комментарий: "ZZ-TEST поступление услуг",
      });
      expect(postsTo(f, RECEIPTS)[0]!.body.Услуги).toEqual(p.card.summary.payload.Услуги);

      const again = await r.confirm(p.operationId);
      expect(body(again)).toMatchObject({ replayed: true, id: p.plannedId });
      expect(postsTo(f, RECEIPTS)).toHaveLength(1);
    });

    it("план счетов изменился между предпросмотром и confirm — 412, в 1С ничего не ушло", async () => {
      const f = receiptFake();
      const r = rest(f, "services-receipt");
      const p = body(await r.preview(RECEIPT));
      f.store.ChartOfAccounts_Типовой![0]!.ExtDimensionTypes = dims(KIND_DEP, KIND_ART);
      const res = await r.confirm(p.operationId);
      expect(res.status, JSON.stringify(res.body)).toBe(412);
      expect(body(res)).toMatchObject({ code: "version_mismatch", writeAttempted: false });
      expect(f.posts).toEqual([]);
    });

    it("в образце нет статьи затрат — 200 needs_input с вопросом, операции нет", async () => {
      const f = receiptFake({ sample: "without-article" });
      const r = rest(f, "services-receipt");
      const res = await r.preview({
        counterpartyRef: BUYER,
        contractRef: CONTRACT,
        date: "2026-11-30",
        sampleRef: RECEIPT_SAMPLE,
        lines: [
          {
            nomenclatureRef: SERVICE,
            price: 100,
            expenseAccount: ACC_7210,
            costSample: { ref: RECEIPT_SAMPLE, lineNumber: 1 },
            sampleAccounting: { СчетЗатратБУ_Key: ACC_7210 },
          },
        ],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(body(res)).toMatchObject({ status: "needs_input", resource: "services-receipt" });
      expect(String(body(res).questions)).toMatch(/строка 1.*статью затрат.*7210/u);
      expect(body(res).operationId).toBeUndefined();
      expect(f.posts).toEqual([]);
    });

    it("по образцу (снимок учёта в памяти инструмента): confirm 201; снимок потерян (рестарт) — 412 без записи", async () => {
      const args = {
        counterpartyRef: BUYER,
        contractRef: CONTRACT,
        date: "2026-11-30",
        sampleRef: RECEIPT_SAMPLE,
        lines: [
          {
            nomenclatureRef: SERVICE,
            price: 100,
            expenseAccount: ACC_7210,
            costSample: { ref: RECEIPT_SAMPLE, lineNumber: 1 },
            sampleAccounting: {
              СчетЗатратБУ_Key: ACC_7210,
              СубконтоЗатратБУ1: ART,
              СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
            },
          },
        ],
      };
      const f = receiptFake({ sample: "with-article" });
      const r = rest(f, "services-receipt");
      const p = body(await r.preview(args));
      const done = await r.confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(postsTo(f, RECEIPTS)).toHaveLength(1);

      // pendingAccounting (30 мин, память процесса) после перезапуска пуст — инструмент отвечает тем же текстом.
      const second = body(await r.preview({ ...args, date: "2026-11-29" }));
      r.interceptNext(async () => ({
        content: [
          { type: "text", text: "Снимок операции недоступен. Получите новый предпросмотр и согласуйте его." },
        ],
        isError: true,
      }));
      const stale = await r.confirm(second.operationId);
      expect(stale.status, JSON.stringify(stale.body)).toBe(412);
      expect(body(stale)).toMatchObject({ code: "version_mismatch", writeAttempted: false });
      expect(postsTo(f, RECEIPTS)).toHaveLength(1);
    });

    it("отказ «новый предпросмотр» — 412, только если журнал инструмента prepared (ничего не отправлено)", async () => {
      const f = receiptFake();
      const r = rest(f, "services-receipt");
      const stale: CallToolResult = {
        content: [{ type: "text", text: "Нужен новый предпросмотр." }],
        isError: true,
      };
      const p = body(await r.preview(RECEIPT));
      r.interceptNext(async () => stale);
      expect((await r.confirm(p.operationId)).status).toBe(412);
      expect(f.posts).toEqual([]);

      // Запись дошла (журнал — succeeded), а ответ — тот же текст: это не «карточка изменилась».
      const q = body(await r.preview({ ...RECEIPT, date: "2026-10-16" }));
      const real = toolWriteCaller(f.conn);
      r.interceptNext(async (args) => {
        await real(RECEIPT_TOOL, args);
        return stale;
      });
      const after = await r.confirm(q.operationId);
      expect(after.status).not.toBe(412);
      expect(postsTo(f, RECEIPTS)).toHaveLength(1);
    });

    it("шлюз: confirm — 403; без токена бэкенда — 403", async () => {
      const f = receiptFake();
      const r = rest(f, "services-receipt");
      const res = await r.preview(RECEIPT, { channel: "gateway", confirm: undefined });
      expect(res.status).toBe(202);
      expect((await r.confirm(body(res).operationId, { channel: "gateway" })).status).toBe(403);
      const noToken = await r.confirm(body(res).operationId, {
        confirm: { configured: true, authorized: false },
      });
      expect(noToken.status).toBe(403);
      expect(f.posts).toEqual([]);
    });

    if (kind === "file")
      it("перезапуск коннектора между предпросмотром и confirm (журнал на диске) — confirm и повтор без дубля", async () => {
        const f = receiptFake();
        const r = rest(f, "services-receipt");
        const p = body(await r.preview(RECEIPT));
        await r.restart();
        const done = await r.confirm(p.operationId);
        expect(done.status, JSON.stringify(done.body)).toBe(201);
        await r.restart();
        expect(body(await r.confirm(p.operationId))).toMatchObject({ replayed: true, id: p.plannedId });
        expect(postsTo(f, RECEIPTS)).toHaveLength(1);
      });
  });

  describe("REST /v1/workflows/payroll", () => {
    it("предпросмотр 202 (строки по плановым начислениям) → confirm 201 + Location начисления, без Результат; повтор — replayed", async () => {
      const f = payrollFake({ printOnCreate: false });
      const r = rest(f, "payroll");
      const res = await r.preview({ period: "2027-01" });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p).toMatchObject({
        kind: "tool",
        resource: "payroll",
        equivalentTools: [PAYROLL_TOOL],
        card: {
          title: "Начисление зарплаты: создать (без проведения)",
          steps: [{ n: 1, op: "create", path: "/v1/payroll/accruals" }],
          organization: { id: ORG, source: "single" },
          summary: { period: "01.2027", organization: "Aru Market ИП" },
          possibleDuplicates: [],
        },
      });
      expect(p.card.summary.employees).toHaveLength(4);
      expect(p.card.notes.join(" ")).toMatch(/суммы, налоги и удержания рассчитывает 1С/);
      expect(p.card.notes).not.toContain(VAT_NOTE);
      expect(p.location).toBe(`/v1/payroll/accruals/${p.plannedId}`);
      expect(f.posts).toEqual([]);

      const done = await r.confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(body(done)).toMatchObject({
        id: p.plannedId,
        location: `/v1/payroll/accruals/${p.plannedId}`,
        posted: false,
        data: {
          document: { ref: p.plannedId, posted: false, date: "2027-01-31" },
          ids: [{ step: "accrual", resource: "accruals", id: p.plannedId }],
          print: [],
          period: "01.2027",
          employees: [
            expect.objectContaining({ ref: PAYROLL_EMP_BACK, startDate: "2027-01-20" }),
            expect.objectContaining({ ref: PAYROLL_EMP1 }),
            expect.objectContaining({ ref: PAYROLL_EMP2 }),
            expect.objectContaining({ ref: PAYROLL_EMP_NEW, startDate: "2027-01-15" }),
          ],
        },
      });
      const sent = postsTo(f, PAYROLL_ACCRUAL);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body).toMatchObject({
        Ref_Key: p.plannedId,
        Posted: false,
        Date: "2027-01-31T23:59:59",
        ПериодРегистрации: "2027-01-01T00:00:00",
      });
      for (const line of sent[0]!.body["Начисления"] as Row[]) expect(line).not.toHaveProperty("Результат");
      expect(toolCalls(r)).toEqual([
        [PAYROLL_TOOL, false],
        [PAYROLL_TOOL, true],
      ]);
      const again = await r.confirm(p.operationId);
      expect(body(again)).toMatchObject({ replayed: true, id: p.plannedId });
      expect(postsTo(f, PAYROLL_ACCRUAL)).toHaveLength(1);
    });

    it("неизвестный сотрудник — 422 с allowedValues (работающие в месяце); неверный period и поля сервера — 422", async () => {
      const f = payrollFake({ printOnCreate: false });
      const r = rest(f, "payroll");
      const bad = await r.preview({ period: "2027-01", employees: ["Нетакого"] });
      expect(bad.status, JSON.stringify(bad.body)).toBe(422);
      expect(body(bad)).toMatchObject({ code: "invalid_value", field: "employees" });
      expect(body(bad).allowedValues).toEqual([
        `Возвращенцев Пётр (${PAYROLL_EMP_BACK})`,
        `Касымова Диана Сериковна (${PAYROLL_EMP1})`,
        `Кот Котович (${PAYROLL_EMP2})`,
        `Новенький Сотрудник (${PAYROLL_EMP_NEW})`,
      ]);
      expect(body(bad).options).toHaveLength(4);
      const kind = await r.preview({ period: "2027-01", accrualKind: "Сдельная" });
      expect(kind.status).toBe(422);
      expect(body(kind)).toMatchObject({ code: "invalid_value", field: "accrualKind" });
      expect(body(kind).allowedValues).toHaveLength(3);
      const period = await r.preview({ period: "01.2027" });
      expect(period.status).toBe(422);
      expect(body(period)).toMatchObject({ code: "invalid_value", field: "period" });
      expect(body(period).detail).toMatch(/YYYY-MM/);
      for (const field of ["confirm", "operationId", "batchKey"]) {
        const forbidden = await r.preview({ period: "2027-01", [field]: field === "confirm" ? true : "x" });
        expect(forbidden.status).toBe(422);
        expect(body(forbidden)).toMatchObject({ code: "unknown_field", field });
      }
      expect(f.posts).toEqual([]);
      expect(body((await r.call("GET", "/v1/operations")) as RestResponse).data).toEqual([]);
    });

    it("месяц без работающих — 200 needs_input с блокером, операции нет", async () => {
      const f = payrollFake({ printOnCreate: false });
      const r = rest(f, "payroll");
      const res = await r.preview({ period: "2026-02" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(body(res)).toMatchObject({
        status: "needs_input",
        resource: "payroll",
        blockers: [{ code: "no_employees", field: "period" }],
        questions: [{ field: "period" }],
      });
      expect(body(res).hint).toMatch(/ничего не создано/);
      expect(body((await r.call("GET", "/v1/operations")) as RestResponse).data).toEqual([]);
      expect(f.posts).toEqual([]);
    });

    it("начисление месяца уже есть — needs_input с possibleDuplicates; allowDuplicate=true — 202 с предупреждением", async () => {
      const f = payrollFake({ printOnCreate: false });
      f.store[PAYROLL_ACCRUAL]!.push(
        payrollAccrualDoc(
          8,
          "2027-01-01T00:00:00",
          [{ Сотрудник_Key: PAYROLL_EMP2, ВидРасчета_Key: id(732) }],
          {
            Posted: false,
          },
        ),
      );
      const r = rest(f, "payroll");
      const dup = await r.preview({ period: "2027-01" });
      expect(dup.status, JSON.stringify(dup.body)).toBe(200);
      expect(body(dup)).toMatchObject({
        status: "needs_input",
        blockers: [{ code: "duplicate_month", field: "allowDuplicate" }],
        possibleDuplicates: [{ ref: id(808), number: "00000000008", posted: false }],
      });
      expect(body(dup).hint).toMatch(/allowDuplicate=true/);
      const forced = await r.preview({ period: "2027-01", allowDuplicate: true });
      expect(forced.status, JSON.stringify(forced.body)).toBe(202);
      expect(body(forced).card.possibleDuplicates).toHaveLength(1);
      expect(body(forced).card.warnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "possible_duplicate" })]),
      );
      expect(f.posts).toEqual([]);
    });

    it("начисление месяца появилось между предпросмотром и confirm — 412, в 1С ничего", async () => {
      const f = payrollFake({ printOnCreate: false });
      const r = rest(f, "payroll");
      const p = body(await r.preview({ period: "2027-01", employees: ["Касымова"] }));
      f.store[PAYROLL_ACCRUAL]!.push(
        payrollAccrualDoc(9, "2027-01-01T00:00:00", [
          { Сотрудник_Key: PAYROLL_EMP1, ВидРасчета_Key: id(731) },
        ]),
      );
      const res = await r.confirm(p.operationId);
      expect(res.status, JSON.stringify(res.body)).toBe(412);
      expect(body(res)).toMatchObject({ code: "version_mismatch", writeAttempted: false });
      expect(f.posts).toEqual([]);
    });
  });
  describe("REST /v1/workflows/supplier-invoice", () => {
    it("предпросмотр 202 (синонимы прода → предупреждения карточки) → confirm 201 + Location счёта; повтор — replayed", async () => {
      const f = supplierInvoiceFake({ printOnCreate: false });
      const r = rest(f, "supplier-invoice");
      const res = await r.preview({
        Контрагент_Key: KCELL_BIN,
        ДоговорКонтрагента_Key: { name: "Без договора" },
        numberIncoming: "КС-500",
        ДатаВходящегоДокумента: "10.12.2026",
        sumIncludesVat: true,
        СтруктурнаяЕдиница: IBAN,
        items: [{ content: "Услуги СМС рассылок", sum: 11200, vatRate: 16, vatSum: 1544.83 }],
        foo: "bar",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const p = body(res);
      expect(p).toMatchObject({
        kind: "tool",
        resource: "supplier-invoice",
        equivalentTools: [SI_TOOL],
        card: {
          title: "Счёт на оплату поставщика: создать (без проведения)",
          steps: [{ n: 1, op: "create", path: "/v1/documents/supplier-invoices" }],
          organization: { id: ORG, source: "single" },
          summary: {
            supplier: { ref: KCELL },
            contract: { ref: C_KCELL },
            incomingNumber: "КС-500",
            incomingDate: "2026-12-10",
            bankAccount: { ref: ACC_IBAN },
            totals: { amount: 11200, vat: 1544.83, total: 11200 },
          },
          possibleDuplicates: [],
        },
      });
      expect(p.card.summary.lines).toEqual([
        expect.objectContaining({ nomenclatureRef: N_SMS, content: "Услуги СМС рассылок", vatRate: "16%" }),
      ]);
      expect(p.card.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "autocorrected",
            detail: expect.stringMatching(/Контрагент_Key → supplier/),
          }),
          expect.objectContaining({ code: "ignored_field", param: "foo" }),
          expect.objectContaining({ code: "nomenclature_from_content" }),
        ]),
      );
      expect(p.location).toBe(`/v1/documents/supplier-invoices/${p.plannedId}`);
      expect(f.posts).toEqual([]);

      const done = await r.confirm(p.operationId);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(body(done)).toMatchObject({
        id: p.plannedId,
        location: `/v1/documents/supplier-invoices/${p.plannedId}`,
        posted: false,
        data: {
          document: { ref: p.plannedId, posted: false, total: 11200 },
          ids: [{ step: "invoice", resource: "supplier-invoices", id: p.plannedId }],
          print: [],
          supplier: { ref: KCELL },
          incomingNumber: "КС-500",
          totals: { total: 11200 },
        },
      });
      const sent = postsTo(f, SI);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body).toMatchObject({
        Ref_Key: p.plannedId,
        Posted: false,
        Контрагент_Key: KCELL,
        СтруктурнаяЕдиница: ACC_IBAN,
        СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета",
        НомерВходящегоДокумента: "КС-500",
      });
      expect((sent[0]!.body.Услуги as Row[])[0]).toMatchObject({
        Номенклатура_Key: N_SMS,
        СтавкаНДС_Key: VAT16,
      });
      expect(toolCalls(r)).toEqual([
        [SI_TOOL, false],
        [SI_TOOL, true],
      ]);
      const again = await r.confirm(p.operationId);
      expect(body(again)).toMatchObject({ replayed: true, id: p.plannedId });
      expect(postsTo(f, SI)).toHaveLength(1);
    });

    it("несколько поставщиков или номенклатур — 200 needs_input с вариантами, операции нет", async () => {
      const f = supplierInvoiceFake({ printOnCreate: false });
      const r = rest(f, "supplier-invoice");
      const res = await r.preview({ supplier: "Альфа Сервис", lines: [{ content: "a", amount: 1 }] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(body(res)).toMatchObject({
        status: "needs_input",
        resource: "supplier-invoice",
        choices: [{ field: "supplier" }],
        questions: [{ field: "supplier", options: [{ value: TWIN_A }, { value: expect.any(String) }] }],
      });
      const lines = await r.preview({
        supplier: "Кселл АО",
        lines: [{ nomenclature: "Услуги связи", amount: 1 }],
      });
      expect(body(lines)).toMatchObject({
        status: "needs_input",
        choices: [{ field: "lines[0].nomenclature" }],
      });
      // Почти совпадающая позиция — не подставляется: первой и recommended.
      const cups = await r.preview({
        supplier: "Magnum Cash-Carry ТОО",
        lines: [{ nomenclature: "Стаканы 250мл", amount: 1 }],
      });
      expect(cups.status, JSON.stringify(cups.body)).toBe(200);
      expect(body(cups)).toMatchObject({
        status: "needs_input",
        choices: [{ field: "lines[0].nomenclature" }],
      });
      expect(body(cups).choices[0].options[0]).toMatchObject({ id: N_CUP, recommended: true });
      expect(body(cups).questions[0].options[0]).toMatchObject({ value: N_CUP, recommended: true });
      // Счёт третьего лица — уточнение со счетами организации, не 422.
      const bank = await r.preview({
        supplier: "Кселл АО",
        bankAccount: "KZ04821LG4ME10000099",
        lines: [{ content: "a", amount: 1 }],
      });
      expect(bank.status, JSON.stringify(bank.body)).toBe(200);
      expect(body(bank)).toMatchObject({ status: "needs_input", choices: [{ field: "bankAccount" }] });
      expect(body(bank).choices[0].reason).toMatch(/счёт контрагента «Альфа Сервис ТОО»/);
      expect(body(bank).choices[0].options.map((o: { id: string }) => o.id)).toContain(ACC_IBAN);
      expect(body((await r.call("GET", "/v1/operations")) as RestResponse).data).toEqual([]);
      expect(f.posts).toEqual([]);
    });

    it("ставка не найдена — 422 с allowedValues; поставщик, договор и товар не найдены — 200 needs_input с вариантами; поля сервера — 422 unknown_field", async () => {
      const f = supplierInvoiceFake({ printOnCreate: false });
      const r = rest(f, "supplier-invoice");
      const rate = await r.preview({
        supplier: "Кселл АО",
        lines: [{ content: "a", amount: 1, vatRate: "20%" }],
      });
      expect(rate.status).toBe(422);
      expect(body(rate)).toMatchObject({ code: "invalid_value", field: "lines[0].vatRate" });
      expect(body(rate).allowedValues).toContain("16%");
      const contract = await r.preview({
        supplier: "TRADESPACE KZ",
        contract: "Договор 999",
        lines: [{ content: "a", amount: 1 }],
      });
      expect(contract.status, JSON.stringify(contract.body)).toBe(200);
      expect(body(contract)).toMatchObject({
        status: "needs_input",
        choices: [{ field: "contract", useTool: "write.catalog.create_contract" }],
        questions: [{ field: "contract", text: expect.stringMatching(/create_contract/) }],
      });
      expect(body(contract).choices[0].allowedValues).toHaveLength(3);
      const substituted = await r.preview({
        supplier: "Кселл АО",
        contract: "Договор 999",
        lines: [{ content: "a", amount: 1 }],
      });
      expect(substituted.status, JSON.stringify(substituted.body)).toBe(202);
      expect(body(substituted).card.warnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "contract_substituted" })]),
      );
      const goods = await r.preview({
        supplier: "Кселл АО",
        lines: [{ nomenclature: "Холодильник", kind: "goods", amount: 1 }],
      });
      expect(goods.status, JSON.stringify(goods.body)).toBe(200);
      expect(body(goods)).toMatchObject({
        status: "needs_input",
        choices: [{ field: "lines[0].nomenclature", useTool: "write.catalog.create_nomenclature" }],
      });
      // Поставщик не найден (есть похожий / нет вовсе) и нет договора «С поставщиком» — тоже needs_input, не 422.
      const birzha = await r.preview({ supplier: "Биржа МФЦА", lines: [{ content: "a", amount: 1 }] });
      expect(birzha.status, JSON.stringify(birzha.body)).toBe(200);
      expect(body(birzha)).toMatchObject({
        status: "needs_input",
        choices: [{ field: "supplier", useTool: "write.counterparty.create_counterparty" }],
        questions: [{ field: "supplier", options: [{ recommended: true }] }],
      });
      const unknown = await r.preview({ supplier: "999999999999", lines: [{ content: "a", amount: 1 }] });
      expect(unknown.status, JSON.stringify(unknown.body)).toBe(200);
      expect(body(unknown)).toMatchObject({
        status: "needs_input",
        questions: [{ field: "supplier", text: expect.stringMatching(/БИН\/ИИН 999999999999/) }],
      });
      const buyer = await r.preview({ supplier: "Бета Трейд ТОО", lines: [{ content: "a", amount: 1 }] });
      expect(buyer.status, JSON.stringify(buyer.body)).toBe(200);
      expect(body(buyer)).toMatchObject({
        status: "needs_input",
        choices: [{ field: "contract", useTool: "write.catalog.create_contract" }],
      });
      for (const field of ["confirm", "operationId", "batchKey", "outputDir", "database"]) {
        const forbidden = await r.preview({
          supplier: "Кселл АО",
          lines: [{ content: "a", amount: 1 }],
          [field]: field === "confirm" ? true : "x",
        });
        expect(forbidden.status, field).toBe(422);
        expect(body(forbidden)).toMatchObject({ code: "unknown_field", field });
      }
      expect(f.posts).toEqual([]);
    });

    it("тот же входящий номер — needs_input с possibleDuplicates; allowDuplicate=true — 202 с предупреждением", async () => {
      const f = supplierInvoiceFake({ printOnCreate: false });
      const r = rest(f, "supplier-invoice");
      const req = { supplier: "Кселл АО", incomingNumber: "КС-100", lines: [{ content: "a", amount: 1 }] };
      const dup = await r.preview(req);
      expect(dup.status, JSON.stringify(dup.body)).toBe(200);
      expect(body(dup)).toMatchObject({
        status: "needs_input",
        blockers: [{ code: "duplicate_incoming_number", field: "allowDuplicate" }],
        possibleDuplicates: [{ ref: OLD_INVOICE }],
      });
      expect(body(dup).hint).toMatch(/allowDuplicate=true/);
      const forced = await r.preview({ ...req, allowDuplicate: true });
      expect(forced.status, JSON.stringify(forced.body)).toBe(202);
      expect(body(forced).card.possibleDuplicates).toHaveLength(1);
      expect(body(forced).card.warnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "possible_duplicate" })]),
      );
      expect(f.posts).toEqual([]);
    });

    it("счёт с тем же номером появился между предпросмотром и confirm — 412, в 1С ничего", async () => {
      const f = supplierInvoiceFake({ printOnCreate: false });
      const r = rest(f, "supplier-invoice");
      const p = body(
        await r.preview({
          supplier: "Кселл АО",
          incomingNumber: "КС-900",
          lines: [{ content: "a", amount: 7 }],
        }),
      );
      f.store[SI]!.push({
        Ref_Key: id(699),
        Number: "00000000009",
        Date: "2026-12-16T10:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: ORG,
        Контрагент_Key: KCELL,
        НомерВходящегоДокумента: "КС-900",
        ДатаВходящегоДокумента: "0001-01-01T00:00:00",
        СуммаДокумента: 7,
      });
      const res = await r.confirm(p.operationId);
      expect(res.status, JSON.stringify(res.body)).toBe(412);
      expect(body(res)).toMatchObject({ code: "version_mismatch", writeAttempted: false });
      expect(postsTo(f, SI)).toEqual([]);
    });
  });
});

describe("REST /v1/workflows PR 4: самоописание", () => {
  it.each([
    [
      "quick-sale",
      SALE_TOOL,
      "sales",
      ["service-act", "invoice-waybill"],
      ["basis", "buyer", "lines", "print"],
    ],
    ["reconciliation", RECON_TOOL, "reconciliation-acts", ["reconciliation"], ["counterparty", "from", "to"]],
    ["services-receipt", RECEIPT_TOOL, "purchases", [], ["counterpartyRef", "lines", "costArticle"]],
    [
      "payroll",
      PAYROLL_TOOL,
      "accruals",
      [],
      ["period", "employees", "accrualKind", "department", "reflection"],
    ],
    [
      "supplier-invoice",
      SI_TOOL,
      "supplier-invoices",
      [],
      ["supplier", "contract", "incomingNumber", "incomingDate", "bankAccount", "lines"],
    ],
  ])(
    "/v1/schema/%s и OpenAPI: тело — аргументы инструмента без полей сервера",
    async (name, tool, target, forms, fields) => {
      const s = body(await dispatch({ channel: "http" }, { method: "GET", path: `/v1/schema/${name}` }));
      expect(s).toMatchObject({ tool, result: { resource: target, printForms: forms } });
      expect(Object.keys(s.body.properties)).toEqual(expect.arrayContaining(fields as string[]));
      for (const k of ["confirm", "operationId", "database", "outputDir", "batchKey"])
        expect(s.body.properties[k]).toBeUndefined();
      const doc = buildOpenApi() as any;
      const op = doc.paths[`/v1/workflows/${name}`].post;
      expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(["200", "202", "412", "422"]));
      expect(op.requestBody.content["application/json"].schema.properties.confirm).toBeUndefined();
    },
  );
});
