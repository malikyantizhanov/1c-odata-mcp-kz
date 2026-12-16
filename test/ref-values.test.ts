/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestRequest, type RestResponse } from "../src/rest/router.js";
import {
  BANK_ACC,
  baseStore,
  BUYER,
  CONTRACT,
  fake1C,
  id,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  UNIT,
  type Row,
  type Store,
} from "./support/fake-1c.js";

/**
 * Название вместо guid в реквизите-ссылке (Контрагент_Key: "ИП …"): раньше уходило в 1С как есть. Теперь ищется в
 * справочнике (с предупреждением autocorrected), а то, что не нашлось, останавливает страховка до POST/PATCH —
 * в MCP (create_document, update_entity) и в REST (POST, PATCH, /lines). Текст договора в REST — 422 с договорами.
 */

const SALES = "Document_РеализацияТоваровУслуг";
const INVOICE = "Document_СчетНаОплатуПокупателю";
const PP_OUT = "Document_ПлатежноеПоручениеИсходящее";
const DRAFT = id(701);
const BACKEND = { configured: true, authorized: true };

const typed = (name: string) => ({
  name,
  ...(name.endsWith("_Key") ? { type: "Edm.Guid" } : name === "Date" ? { type: "Edm.DateTime" } : {}),
});
const rowsOf = (set: string, table: string) => ({
  name: table,
  type: `Collection(StandardODATA.${set}_${table}_RowType)`,
});
const ROW = ["LineNumber", "Номенклатура_Key", "Содержание", "Количество", "Цена", "Сумма", "СуммаНДС"];
const HEADER = [
  "Ref_Key",
  "Number",
  "Date",
  "Posted",
  "DeletionMark",
  "Организация_Key",
  "Контрагент_Key",
  "ДоговорКонтрагента_Key",
  "ВалютаДокумента_Key",
  "СуммаВключаетНДС",
  "СуммаДокумента",
  "Комментарий",
];

function makeStore(): Store {
  const store = baseStore();
  store.Catalog_Контрагенты!.push({
    Ref_Key: id(20),
    Description: "ТОО TRADESPACE Плюс",
    НаименованиеПолное: "",
    ИдентификационныйКодЛичности: "240440007328",
    DeletionMark: false,
  });
  store[SALES] = [
    {
      Ref_Key: DRAFT,
      Number: "1",
      Date: "2026-12-01T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ВалютаДокумента_Key: KZT,
      СуммаВключаетНДС: true,
      СуммаДокумента: 100,
      Комментарий: "ZZ-TEST",
      Услуги: [
        { LineNumber: "1", Номенклатура_Key: SERVICE, Содержание: "x", Количество: 1, Цена: 100, Сумма: 100 },
      ],
    },
  ];
  return store;
}

function setup(opts: { readOnly?: boolean } = {}) {
  const store = makeStore();
  const f = fake1C({
    store,
    honorSelect: true,
    readOnly: opts.readOnly ?? false,
    entities: {
      [SALES]: { entitySet: SALES, properties: [...HEADER.map(typed), rowsOf(SALES, "Услуги")] },
      [`${SALES}_Услуги`]: { entitySet: `${SALES}_Услуги`, properties: ROW.map(typed) },
      [INVOICE]: { entitySet: INVOICE, properties: [...HEADER.map(typed), rowsOf(INVOICE, "Услуги")] },
      [`${INVOICE}_Услуги`]: { entitySet: `${INVOICE}_Услуги`, properties: ROW.map(typed) },
      Catalog_Номенклатура: {
        properties: Object.keys(store.Catalog_Номенклатура![0]!).map(typed),
      },
      // Платёжка: валюта — ВалютаДокумента, счёт — СчетОрганизации, договор — только в строках.
      [PP_OUT]: {
        entitySet: PP_OUT,
        properties: [
          ...[
            "Ref_Key",
            "Number",
            "Date",
            "Posted",
            "DeletionMark",
            "Организация_Key",
            "Контрагент_Key",
            "СчетОрганизации_Key",
            "ВалютаДокумента_Key",
            "НазначениеПлатежа",
            "Комментарий",
          ].map(typed),
          rowsOf(PP_OUT, "РасшифровкаПлатежа"),
        ],
        navigations: [
          { name: "СчетОрганизации", toType: "Catalog_БанковскиеСчета", collection: false },
          { name: "ВалютаДокумента", toType: "Catalog_Валюты", collection: false },
          { name: "Контрагент", toType: "Catalog_Контрагенты", collection: false },
        ],
      },
      [`${PP_OUT}_РасшифровкаПлатежа`]: {
        entitySet: `${PP_OUT}_РасшифровкаПлатежа`,
        properties: ["LineNumber", "ДоговорКонтрагента_Key", "СуммаПлатежа"].map(typed),
      },
    },
  });
  f.conn.behavior.legacyEditConfirm = false;
  const operations = new MemoryOperationStore({ now: () => Date.parse("2026-12-16T10:00:00Z") });
  const call = (method: string, path: string, req: Partial<RestRequest> = {}): Promise<RestResponse> =>
    dispatch({ conn: f.conn, channel: "http", confirm: BACKEND, operations }, { method, path, ...req });
  return { f, store, call, operations };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const sc = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>;

describe("MCP: название в реквизите-ссылке", () => {
  it("create_document: Контрагент_Key и Номенклатура_Key по названию → guid в payload, autocorrected в warnings", async () => {
    const { f } = setup();
    const r = await f.call("write.document.create_document", {
      entitySet: INVOICE,
      date: "2026-12-16",
      fields: { Контрагент_Key: "TRADESPACE ТОО", ДоговорКонтрагента_Key: "Без договора" },
      tables: { Услуги: [{ Номенклатура_Key: SERVICE_NAME, Количество: 1, Цена: 100, Сумма: 100 }] },
      confirm: false,
    });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    const payload = sc(r).payload as Row;
    expect(payload).toMatchObject({ Контрагент_Key: BUYER, ДоговорКонтрагента_Key: CONTRACT });
    expect((payload.Услуги as Row[])[0]).toMatchObject({ Номенклатура_Key: SERVICE });
    const codes = (sc(r).warnings as Array<{ code: string; param: string }>).map(
      (w) => `${w.code}:${w.param}`,
    );
    expect(codes).toEqual(
      expect.arrayContaining(["autocorrected:Контрагент_Key", "autocorrected:Услуги.Номенклатура_Key"]),
    );
    expect(f.posts).toEqual([]);
  });

  it("READ_ONLY=true (как probe-prepare, шаг 9): предпросмотр с названиями в *_Key — guid, журнал операций пуст", async () => {
    const { f } = setup({ readOnly: true });
    const r = await f.call("write.document.create_document", {
      entitySet: INVOICE,
      date: "2026-12-16",
      fields: { Контрагент_Key: 'ТОО "TRADESPACE"' },
      tables: { Услуги: [{ Номенклатура_Key: SERVICE_NAME, Количество: 1, Цена: 1, Сумма: 1 }] },
      confirm: false,
    });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(sc(r).payload).toMatchObject({ Контрагент_Key: BUYER });
    expect((sc(r).payload.Услуги as Row[])[0]).toMatchObject({ Номенклатура_Key: SERVICE });
    expect(readdirSync(f.conn.behavior.writeJournalDir!)).toEqual([]);
    expect(f.posts).toEqual([]);
  });

  it("create_document: неоднозначное название — ambiguous_reference с кандидатами, в 1С ничего не ушло", async () => {
    const { f } = setup();
    const r = await f.call("write.document.create_document", {
      entitySet: INVOICE,
      date: "2026-12-16",
      fields: { Контрагент_Key: "TRADESPACE" },
      confirm: false,
    });
    expect(r.isError).toBe(true);
    expect(sc(r).error).toMatchObject({
      code: "ambiguous_reference",
      details: { candidates: expect.arrayContaining([{ id: BUYER, name: 'ТОО "TRADESPACE"' }]) },
    });
    expect(f.posts).toEqual([]);
  });

  it("create_document платёжки: currency / organization_bank_account / {guid} — в реквизиты этого документа", async () => {
    const { f } = setup();
    const r = await f.call("write.document.create_document", {
      entitySet: PP_OUT,
      date: "2026-12-16",
      fields: {
        currency: "KZT",
        organization_bank_account: { guid: BANK_ACC },
        counterparty: { guid: BUYER },
        payment_purpose: "Оплата",
      },
      confirm: false,
    });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(sc(r).payload).toMatchObject({
      ВалютаДокумента_Key: KZT,
      СчетОрганизации_Key: BANK_ACC,
      Контрагент_Key: BUYER,
      НазначениеПлатежа: "Оплата",
    });
    const contract = await f.call("write.document.create_document", {
      entitySet: PP_OUT,
      date: "2026-12-16",
      fields: { counterparty: BUYER, contract: { name: "Договор б/н" } },
      confirm: false,
    });
    expect(contract.isError).toBe(true);
    expect(sc(contract).error).toMatchObject({ code: "unknown_field", param: "contract" });
    expect(JSON.stringify(sc(contract).error)).toMatch(/РасшифровкаПлатежа/);
    expect(f.posts).toEqual([]);
  });

  // Решение владельца «по договорам предлагай выбор»: подходящий договор не подставляется вместо чужого GUID.
  it("create_document: GUID договора из другой базы — ref_not_found с договорами контрагента, без подстановки", async () => {
    const { f } = setup();
    const foreign = id(999);
    const r = await f.call("write.document.create_document", {
      entitySet: SALES,
      date: "2026-12-16",
      fields: { Контрагент_Key: BUYER, ДоговорКонтрагента_Key: foreign },
      confirm: false,
    });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain(`Договор с id ${foreign} в этой базе не найден`);
    expect(sc(r).error).toMatchObject({
      code: "ref_not_found",
      param: "ДоговорКонтрагента_Key",
      details: { candidates: [{ id: CONTRACT, name: "Договор б/н", number: "б/н", kind: "СПокупателем" }] },
    });
    expect(f.posts).toEqual([]);
  });

  it("update_document / update_entity: id договора не из этой базы — ref_not_found с договорами, до PATCH", async () => {
    const { f } = setup();
    const foreign = id(998);
    for (const tool of ["write.document.update_document", "write.entity.update_entity"]) {
      const r = await f.call(tool, {
        entitySet: SALES,
        ref: DRAFT,
        fields: { ДоговорКонтрагента_Key: foreign },
        confirm: false,
      });
      expect(r.isError, tool).toBe(true);
      expect(sc(r).error, tool).toMatchObject({
        code: "ref_not_found",
        param: "ДоговорКонтрагента_Key",
        details: { candidates: [{ id: CONTRACT }] },
      });
    }
    // Тот же договор, что в документе, — без лишней проверки и ошибки.
    const same = await f.call("write.document.update_document", {
      entitySet: SALES,
      ref: DRAFT,
      fields: { ДоговорКонтрагента_Key: CONTRACT, Комментарий: "ZZ-TEST 2" },
      confirm: false,
    });
    expect(same.isError, JSON.stringify(same.content)).toBeFalsy();
    expect(f.patches).toEqual([]);
  });

  it("update_entity (без поиска по названию): текст в Edm.Guid — 422 до PATCH", async () => {
    const { f } = setup();
    const r = await f.call("write.entity.update_entity", {
      entitySet: "Catalog_Номенклатура",
      ref: SERVICE,
      fields: { БазоваяЕдиницаИзмерения_Key: "шт" },
      confirm: false,
    });
    expect(r.isError).toBe(true);
    expect(sc(r).error).toMatchObject({ code: "invalid_value", param: "БазоваяЕдиницаИзмерения_Key" });
    const ok = await f.call("write.entity.update_entity", {
      entitySet: "Catalog_Номенклатура",
      ref: SERVICE,
      fields: { БазоваяЕдиницаИзмерения_Key: UNIT },
      confirm: false,
    });
    expect(ok.isError, JSON.stringify(ok.content)).toBeFalsy();
    expect(f.patches).toEqual([]);
  });
});

describe("REST: название в реквизите-ссылке", () => {
  it("POST: Контрагент_Key по названию → guid в payload предпросмотра и warnings", async () => {
    const { f, call } = setup();
    const res = await call("POST", "/v1/documents/sales", {
      body: { Контрагент_Key: 'ТОО "TRADESPACE"', contract: CONTRACT, comment: "ZZ-TEST" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(body(res).payload).toMatchObject({ Контрагент_Key: BUYER, ДоговорКонтрагента_Key: CONTRACT });
    expect(body(res).card.warnings.map((w: any) => w.code)).toContain("autocorrected");
    expect(f.posts).toEqual([]);
  });

  it("POST: текст в ДоговорКонтрагента_Key — 422 со списком договоров контрагента, операции нет", async () => {
    const { f, call, operations } = setup();
    const add = vi.spyOn(operations, "add");
    const res = await call("POST", "/v1/documents/sales", {
      body: { counterparty: BUYER, ДоговорКонтрагента_Key: "б/н", comment: "ZZ-TEST" },
    });
    expect(res.status).toBe(422);
    expect(body(res)).toMatchObject({
      code: "ref_not_found",
      field: "ДоговорКонтрагента_Key",
      candidates: [{ id: CONTRACT, name: "Договор б/н", number: "б/н", kind: "СПокупателем" }],
    });
    expect(f.posts).toEqual([]);
    expect(add).not.toHaveBeenCalled();
  });

  it("POST и PATCH: id договора не из этой базы — 422 ref_not_found с договорами, в 1С не уходит", async () => {
    const { f, call, operations } = setup();
    const add = vi.spyOn(operations, "add");
    const foreign = id(999);
    const res = await call("POST", "/v1/documents/sales", {
      body: { counterparty: BUYER, contract: foreign, comment: "ZZ-TEST" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(body(res)).toMatchObject({
      code: "ref_not_found",
      field: "ДоговорКонтрагента_Key",
      candidates: [{ id: CONTRACT, name: "Договор б/н", kind: "СПокупателем" }],
    });
    expect(JSON.stringify(body(res))).toContain(`договор с id ${foreign} в этой базе не найден`);
    const patch = await call("PATCH", `/v1/documents/sales/${DRAFT}`, { body: { contract: foreign } });
    expect(patch.status).toBe(422);
    expect(body(patch)).toMatchObject({ code: "ref_not_found", candidates: [{ id: CONTRACT }] });
    // Существующий договор и прежнее значение — как раньше.
    const same = await call("PATCH", `/v1/documents/sales/${DRAFT}`, { body: { contract: CONTRACT } });
    expect(same.status, JSON.stringify(same.body)).toBe(202);
    expect(f.posts).toEqual([]);
    expect(f.patches).toEqual([]);
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("POST customer-invoices: contract текстом подходит к договору «Прочее» и к договору с покупателем — 422 ambiguous_reference", async () => {
    const { f, store, call, operations } = setup();
    const add = vi.spyOn(operations, "add");
    const base = store.Catalog_ДоговорыКонтрагентов![0]!;
    store.Catalog_ДоговорыКонтрагентов!.push(
      {
        ...base,
        Ref_Key: id(711),
        Description: "Договор на Разработку Программного Обеспечения",
        НомерДоговора: "15/23",
        ВидДоговора: "Прочее",
      },
      {
        ...base,
        Ref_Key: id(712),
        Description: "Договор на разработку программного обеспечения (услуга: разработка)",
        НомерДоговора: "12/2026",
      },
    );
    const res = await call("POST", "/v1/documents/customer-invoices", {
      body: { counterparty: BUYER, contract: "Договор на разработку", comment: "ZZ-TEST" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(body(res)).toMatchObject({
      code: "ambiguous_reference",
      field: "ДоговорКонтрагента",
      candidates: [
        { id: id(712), number: "12/2026", kind: "СПокупателем" },
        { id: id(711), number: "15/23", kind: "Прочее" },
      ],
    });
    expect(body(res).candidates).toHaveLength(2);
    expect(f.posts).toEqual([]);
    expect(add).not.toHaveBeenCalled();
  });

  it("POST: неоднозначное название — 422 ambiguous_reference с candidates", async () => {
    const { call } = setup();
    const res = await call("POST", "/v1/documents/sales", { body: { Контрагент_Key: "TRADESPACE" } });
    expect(res.status).toBe(422);
    expect(body(res).code).toBe("ambiguous_reference");
    expect(body(res).candidates.map((c: any) => c.id)).toEqual(expect.arrayContaining([BUYER, id(20)]));
  });

  it("PATCH и /lines: Номенклатура_Key по названию → guid; неизвестное — 422 до PATCH", async () => {
    const { f, call } = setup();
    const line = await call("POST", `/v1/documents/sales/${DRAFT}/lines/Услуги`, {
      body: { Номенклатура_Key: "Разработка сайта", Количество: 1, Цена: 50, Сумма: 50, СуммаНДС: 0 },
    });
    expect(line.status, JSON.stringify(line.body)).toBe(202);
    expect((body(line).payload.Услуги as Row[])[1]).toMatchObject({ Номенклатура_Key: id(11) });
    const bad = await call("PATCH", `/v1/documents/sales/${DRAFT}`, {
      body: { Контрагент_Key: "Несуществующий контрагент Омега" },
    });
    expect(bad.status).toBe(422);
    expect(body(bad).code).toBe("ref_not_found");
    expect(f.patches).toEqual([]);
  });
});
