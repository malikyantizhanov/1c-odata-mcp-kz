import { MemoryOperationStore } from "../src/core/operation-store.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { dispatch } from "../src/rest/router.js";
import { EMPTY_GUID } from "../src/odata/guid.js";
import { SETTLEMENT_REGISTER } from "../src/core/prepare/settlement-accounts.js";
import { SALE_ADVANCE, SALE_SETTLEMENT } from "../src/tools/sale-settlement-accounts.js";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { copyRows, fixSubconto, operationKind, pickSample } from "../src/tools/quick-sale.js";
import {
  BANK_ACC,
  BIN,
  BUYER,
  CONTRACT,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  UNIT,
  VAT_NONE,
  baseStore,
  fake1C,
  id,
  type Row,
  type Store,
} from "./support/fake-1c.js";

/** write.sales.quick_sale на «1С в памяти» (test/support/fake-1c.ts). */

const INVOICE = id(30);
const OTHER_INVOICE = id(31);
const SALE18 = id(40);
const USER = id(50);
const PERSON = id(51);
const GROUP = id(52);
const ACC_INCOME = id(60);
const GOODS = id(70);
const WAREHOUSE = id(71);
const BASIS_TYPE = "StandardODATA.Document_СчетНаОплатуПокупателю";
const SALE_SET = "Document_РеализацияТоваровУслуг";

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
  Object.assign(store["Catalog_Организации"]![0]!, { ИндивидуальныйПредприниматель_Key: PERSON });
  Object.assign(store["Catalog_Номенклатура"]![0]!, { НоменклатурнаяГруппа_Key: GROUP });
  store["Catalog_Номенклатура"]!.push({
    Ref_Key: GOODS,
    Code: "00000000020",
    Description: "Кабель UTP",
    НаименованиеПолное: "Кабель UTP cat.6",
    Услуга: false,
    БазоваяЕдиницаИзмерения_Key: UNIT,
    НоменклатурнаяГруппа_Key: GROUP,
    IsFolder: false,
    DeletionMark: false,
  });
  store["Catalog_Пользователи"] = [{ Ref_Key: USER, Description: "Автоматический REST-сервис" }];
  store["Catalog_ФизическиеЛица"] = [{ Ref_Key: PERSON, Description: "Жумабекова Алина Ерлановна" }];
  store["Catalog_Склады"] = [{ Ref_Key: WAREHOUSE, Description: "Основной склад", DeletionMark: false }];
  store["Document_СчетНаОплатуПокупателю"] = [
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
      СуммаДокумента: 1550000,
      Услуги: [serviceRow(1550000)],
      Товары: [],
      ОС: [],
    },
    {
      Ref_Key: OTHER_INVOICE,
      Number: "00000000006",
      Date: "2026-10-08T13:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      СуммаДокумента: 1000000,
      Услуги: [serviceRow(1000000)],
      Товары: [],
    },
  ];
  store[SALE_SET] = [
    {
      Ref_Key: SALE18,
      Number: "00000000018",
      Date: "2026-10-08T15:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      СуммаДокумента: 1000000,
      ДокументОснование: OTHER_INVOICE,
      ДокументОснование_Type: BASIS_TYPE,
      УчитыватьКПН: true,
      Услуги: [
        {
          ...serviceRow(1000000),
          СчетДоходовБУ_Key: ACC_INCOME,
          Субконто1: id(99),
          Субконто1_Type: "StandardODATA.Catalog_Номенклатура",
          Субконто2: id(98),
          Субконто2_Type: "StandardODATA.Catalog_НоменклатурныеГруппы",
        },
      ],
      Товары: [],
    },
  ];
  return store;
}

/** Метаданные реализации с табличными частями и счетами — как их видит fillFromSample. */
async function withSaleMeta(f: ReturnType<typeof fake1C>) {
  const meta = await f.conn.getMetadata();
  const entities = meta.entities as Map<string, unknown>;
  const p = (name: string, type = name === "Date" ? "Edm.DateTime" : "Edm.String") => ({ name, type });
  entities.set(SALE_SET, {
    entitySet: SALE_SET,
    properties: [
      ...["Ref_Key", "Number", "Date", "Posted", "DeletionMark", "Организация_Key", "СуммаДокумента"].map(
        (n) => p(n),
      ),
      p("УчитыватьКПН", "Edm.Boolean"),
      p("ДатаПодписанияГЗ", "Edm.DateTime"),
      p("ДатаНачалаОтчетногоПериода", "Edm.DateTime"),
      p("ДатаОкончанияОтчетногоПериода", "Edm.DateTime"),
      p("Услуги", `Collection(StandardODATA.${SALE_SET}_Услуги_RowType)`),
      p("Товары", `Collection(StandardODATA.${SALE_SET}_Товары_RowType)`),
    ],
    navigations: [],
  });
  const rowMeta = (account: string) => ({
    properties: ["Субконто1", "Субконто1_Type", "Субконто2", "Субконто2_Type"].map((n) => p(n)),
    navigations: [{ name: account, toType: "StandardODATA.ChartOfAccounts_Типовой" }],
  });
  entities.set(`${SALE_SET}_Услуги`, rowMeta("СчетДоходовБУ"));
  entities.set(`${SALE_SET}_Товары`, rowMeta("СчетУчетаБУ"));
  return f;
}

const make = async (opts: { store?: Store; readOnly?: boolean } = {}) =>
  withSaleMeta(fake1C({ store: opts.store ?? saleStore(), readOnly: opts.readOnly }));
const sc = (r: CallToolResult) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const errText = (r: CallToolResult) => JSON.stringify(r.content);
const quick = (f: Awaited<ReturnType<typeof make>>, args: Row) => f.call("write.sales.quick_sale", args);
const ON_BASIS = { basis: INVOICE, date: "2026-10-08" };

describe("quick_sale: помощники", () => {
  it("вид операции по составу строк — как в 1С", () => {
    expect(operationKind(1, 0)).toBe("Товары");
    expect(operationKind(0, 2)).toBe("Услуги");
    expect(operationKind(1, 1)).toBe("ПродажаКомиссия");
  });
  it("копия строк счёта — только колонки реализации, по порядку LineNumber", () => {
    const rows = copyRows(
      [
        { LineNumber: 2, Содержание: "Б", Цена: 2, Лишнее: "x" },
        { LineNumber: 1, Содержание: "А", Цена: 1, Количество: null },
      ],
      ["Содержание", "Цена", "Количество"],
    );
    expect(rows).toEqual([
      { LineNumber: 1, Содержание: "А", Цена: 1 },
      { LineNumber: 2, Содержание: "Б", Цена: 2 },
    ]);
  });
  it("субконто «Номенклатура» и «Номенклатурные группы» — по позиции строки, прочие — как в образце", () => {
    const [r] = fixSubconto(
      [
        {
          Номенклатура_Key: SERVICE,
          Субконто1: "old",
          Субконто1_Type: "StandardODATA.Catalog_Номенклатура",
          Субконто2: "oldGroup",
          Субконто2_Type: "StandardODATA.Catalog_НоменклатурныеГруппы",
          Субконто3: "income",
          Субконто3_Type: "StandardODATA.Catalog_ПрочиеДоходыИРасходы",
        },
      ],
      new Map([[SERVICE, GROUP]]),
    );
    expect(r).toMatchObject({ Субконто1: SERVICE, Субконто2: GROUP, Субконто3: "income" });
  });
  it("образец: та же организация, не помечен, со счетами в строках; проведённый — в приоритете", () => {
    const row = { СчетДоходовБУ_Key: ACC_INCOME };
    const c = [
      { Ref_Key: "a", DeletionMark: false, Организация_Key: ORG, Услуги: [row], Posted: false },
      { Ref_Key: "b", Организация_Key: ORG, Услуги: [row], Posted: true, DeletionMark: true },
      { Ref_Key: "c", DeletionMark: false, Организация_Key: id(77), Услуги: [row], Posted: true },
      { Ref_Key: "d", DeletionMark: false, Организация_Key: ORG, Услуги: [row], Posted: true },
    ];
    expect(pickSample(c, ORG, "Услуги")?.["Ref_Key"]).toBe("d");
    expect(pickSample(c.slice(0, 3), ORG, "Услуги")?.["Ref_Key"]).toBe("a");
    expect(pickSample(c, ORG, "Товары")).toBeUndefined();
    expect(pickSample([{ ...c[0]!, DeletionMark: undefined }], ORG, "Услуги")).toBeUndefined();
  });
});

describe.each(["по счёту", "напрямую"])("quick_sale %s — согласованные реквизиты договора", (mode) => {
  it.each([
    ["НомерДоговора", "90"],
    ["ДатаДоговора", "2026-02-04T00:00:00"],
    ["Owner_Key", id(870)],
    ["Организация_Key", id(871)],
  ])("изменился %s при прежнем названии — новая карточка до записи", async (field, value) => {
    const store = saleStore();
    const chosen = store.Catalog_ДоговорыКонтрагентов![0]!;
    const title = "№ 15 от 03.02.2026";
    Object.assign(chosen, { Description: title, НомерДоговора: "15", ДатаДоговора: "2026-02-03T00:00:00" });
    const f = await make({ store });
    const args =
      mode === "по счёту"
        ? ON_BASIS
        : { buyer: BUYER, contract: title, date: ON_BASIS.date, lines: [{ ref: SERVICE, price: 100 }] };
    const preview = await quick(f, args);
    expect(preview.structuredContent, errText(preview)).toMatchObject({
      ready: true,
      contract: { ref: CONTRACT, number: "15", date: "2026-02-03" },
    });
    chosen[field!] = value;
    const saved = await quick(f, { ...args, operationId: sc(preview).operationId, confirm: true });
    expect(saved.isError, errText(saved)).toBe(true);
    expect(saved.structuredContent).toMatchObject({ needsNewCard: true });
    expect(f.posts).toEqual([]);
  });
});

describe("quick_sale: план на основании счёта (confirm=false)", () => {
  it("заполняет как 1С: шапка и строки из счёта, валюта из договора, банк — структурная единица, ДокументОснование", async () => {
    const store = saleStore();
    Object.assign(store["Catalog_ДоговорыКонтрагентов"]![0]!, { ВалютаВзаиморасчетов_Key: KZT });
    const f = await make({ store });
    const res = await quick(f, ON_BASIS);
    expect(res.isError).toBeFalsy();
    const plan = sc(res);
    expect(plan).toMatchObject({
      dryRun: true,
      ready: true,
      mode: "на основании счёта",
      basis: { ref: INVOICE, number: "3", date: "2026-10-08", total: 1550000, posted: false },
      buyer: { ref: BUYER, bin: BIN },
      contract: { action: "найден", ref: CONTRACT },
      operationKind: "Услуги",
      bankAccount: BANK_ACC,
      lines: [{ kind: "услуга", nomenclatureRef: SERVICE, content: SERVICE_NAME, quantity: 1, sum: 1550000 }],
      totals: { total: 1550000, withVat: false },
      accountsSample: { ref: SALE18, number: "18", posted: false, tables: ["Услуги"] },
      possibleDuplicates: [],
    });
    expect(plan["operationId"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(plan["willCreate"]).toEqual(["Реализация товаров и услуг (без проведения) + PDF (акт Р-1)"]);
    // № 18 — на основании другого счёта и на другую сумму: не дубль, но упомянута.
    expect(plan["notes"].join(" ")).toMatch(/№ 18 на 1000000, основание — счёт ref/);
    expect(f.posts).toEqual([]);
  });

  it("confirm=true: реализация без проведения с ДокументОснование, счетами и субконто из образца; PDF акта; повтор — без дубликата", async () => {
    const f = await make();
    const plan = sc(await quick(f, ON_BASIS));
    const done = await quick(f, { ...ON_BASIS, confirm: true, operationId: plan["operationId"] });
    expect(done.isError, JSON.stringify(done.structuredContent)).toBeFalsy();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.set).toBe(SALE_SET);
    const body = f.posts[0]!.body;
    expect(plan.payload).not.toHaveProperty("ДатаПодписанияГЗ");
    expect(body).not.toHaveProperty("ДатаПодписанияГЗ");
    expect(f.store[SALE_SET]!.at(-1)!.ДатаПодписанияГЗ).toBe(body.Date);
    expect(body).toMatchObject({
      Date: expect.stringMatching(/^2026-10-08T\d{2}:\d{2}:\d{2}$/), // время создания по Алматы, не полночь
      Posted: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ВалютаДокумента_Key: KZT,
      Ответственный_Key: USER,
      БанковскийСчетОрганизации_Key: BANK_ACC,
      ДокументОснование: INVOICE,
      ДокументОснование_Type: BASIS_TYPE,
      ВидОперации: "Услуги",
      СпособВыпискиАктовВыполненныхРабот: "ВБумажномВиде",
      СуммаДокумента: 1550000,
      УчитыватьКПН: true,
      Услуги: [
        {
          LineNumber: 1,
          Номенклатура_Key: SERVICE,
          Содержание: SERVICE_NAME,
          Количество: 1,
          Цена: 1550000,
          Сумма: 1550000,
          СчетДоходовБУ_Key: ACC_INCOME,
          Субконто1: SERVICE,
          Субконто2: GROUP,
        },
      ],
    });
    expect(body).not.toHaveProperty("Товары");
    expect(body).not.toHaveProperty("Склад_Key");
    const out = sc(done);
    expect(out).toMatchObject({
      created: true,
      sale: { posted: false, total: 1550000, operationKind: "Услуги" },
    });
    const file = out["pdf"].files[0];
    expect(file).toMatchObject({ form: "Р-1" });
    expect(file.path).toMatch(/акты\/Акт выполненных работ Р-1 № \d+ от 08\.10\.2026\.pdf$/);
    expect(readFileSync(file.path).subarray(0, 4).toString()).toBe("%PDF");
    expect(out["notes"].join(" ")).toMatch(/без проведения/);

    const again = sc(await quick(f, { ...ON_BASIS, confirm: true, operationId: plan["operationId"] }));
    expect(again).toMatchObject({ created: true, replayed: true, sale: { ref: out["sale"].ref } });
    expect(f.posts).toHaveLength(1);
  });

  it.each(["upper", "braces", "literal", "response", "after preview"])(
    "сопоставляет основание реализации по значению GUID — %s",
    async (mode) => {
      const store = saleStore();
      const ref = OTHER_INVOICE.replace(/^0{8}/, "abcdefab");
      const upper = ref.toUpperCase();
      store.Document_СчетНаОплатуПокупателю![1]!.Ref_Key = ref;
      const previous = store[SALE_SET]!.pop()!;
      previous.ДокументОснование = ref;
      if (mode !== "after preview") store[SALE_SET]!.push(previous);
      const f = await make({ store });
      if (mode === "response") {
        const request = vi.mocked(f.conn.client.request);
        const send = request.getMockImplementation()!;
        request.mockImplementation(async (...args) => {
          const result = await send(...args);
          if (
            args[0].startsWith(SALE_SET + "?") &&
            decodeURIComponent(args[0]).includes("ДокументОснование eq cast(")
          ) {
            const page = structuredClone(result) as { value: Row[] };
            for (const r of page.value) r.ДокументОснование = "guid'" + upper + "'";
            return page;
          }
          return result;
        });
      }
      const basis =
        mode === "braces" ? "{" + upper + "}" : mode === "literal" ? "guid'" + upper + "'" : upper;
      const args = { basis, date: "2026-11-02", batchKey: "sale-review" };
      const pre = await quick(f, args);
      expect(sc(pre)?.ready, errText(pre)).toBe(true);
      if (mode === "after preview") {
        store[SALE_SET]!.push(previous);
        expect((await quick(f, { ...args, operationId: sc(pre).operationId, confirm: true })).isError).toBe(
          true,
        );
        expect(f.posts).toHaveLength(0);
      } else {
        expect(sc(pre).possibleDuplicates).toMatchObject([{ ref: SALE18, reason: "same_basis" }]);
      }
    },
  );

  it.each(["другой день", "тот же день", "та же сумма", "пустое основание"])(
    "проверяет добавленное в 1С основание документа пачки — %s",
    async (mode) => {
      const store = saleStore();
      const f = await withSaleMeta(fake1C({ store, printOnCreate: false, honorSelect: true }));
      const batchKey = "same-buyer";
      const first = {
        batchKey,
        buyer: BUYER,
        date: mode === "другой день" ? "2026-10-09" : "2026-10-08",
        lines: [
          { kind: "service", name: SERVICE_NAME, quantity: 1, price: mode === "та же сумма" ? 1550000 : 120 },
        ],
      };
      const next = { batchKey, ...ON_BASIS };
      const one = sc(await quick(f, first));
      const two = sc(await quick(f, next));
      expect(two.possibleDuplicates).toEqual([]);
      const receipt = await quick(f, { ...first, confirm: true, operationId: one.operationId });
      expect(sc(receipt)?.created, errText(receipt)).toBe(true);
      const saved = store[SALE_SET]!.at(-1)!;
      expect(saved.ДокументОснование).toBeUndefined();
      const empty = mode === "пустое основание";
      saved.ДокументОснование = empty ? "" : INVOICE;
      saved.ДокументОснование_Type = empty ? "StandardODATA.Undefined" : BASIS_TYPE;
      if (!empty)
        expect(sc(await quick(f, next)).possibleDuplicates).toMatchObject([
          { reason: "same_basis", ref: saved.Ref_Key },
        ]);
      const confirmed = await quick(f, { ...next, confirm: true, operationId: two.operationId });
      if (empty) expect(sc(confirmed)?.created, errText(confirmed)).toBe(true);
      else expect(confirmed.isError).toBe(true);
      expect(f.posts.filter((p) => p.set === SALE_SET)).toHaveLength(empty ? 2 : 1);
    },
  );

  it("смена суммы между чтениями не скрывает реализацию по тому же счёту", async () => {
    const store = saleStore();
    const other = store[SALE_SET]!.pop()!;
    const f = await make({ store });
    const meta = (await f.conn.getMetadata()).entities.get(SALE_SET)!;
    meta.properties.find((p) => p.name === "СуммаДокумента")!.type = "Edm.Decimal";
    const args = { basis: OTHER_INVOICE, date: "2026-11-04" };
    const pre = sc(await quick(f, args));
    expect(pre.possibleDuplicates).toEqual([]);
    store[SALE_SET]!.push(other);
    const request = vi.mocked(f.conn.client.request);
    const send = request.getMockImplementation()!;
    const filters: string[] = [];
    request.mockImplementation(async (...params) => {
      const answer = await send(...params);
      const filter = new URLSearchParams(params[0].split("?")[1]).get("$filter") ?? "";
      if (params[0].startsWith(SALE_SET + "?") && filter.includes("ДокументОснование eq cast(")) {
        filters.push(filter);
        const snapshot = structuredClone(answer);
        other.СуммаДокумента = 250;
        other.Услуги = [serviceRow(250)];
        return snapshot;
      }
      return answer;
    });
    const result = await quick(f, { ...args, confirm: true, operationId: pre.operationId });
    expect(result.isError).toBe(true);
    expect(filters).toHaveLength(1);
    expect(filters[0]).not.toContain("СуммаДокумента");
    expect(f.posts).toHaveLength(0);
    expect(sc(await quick(f, args)).possibleDuplicates).toMatchObject([
      { ref: SALE18, reason: "same_basis", total: 250 },
    ]);
  });
  it("счёт по номеру и дате; дубль same_basis (на основании того же счёта) — в плане и в note", async () => {
    const f = await make();
    const plan = sc(await quick(f, { basis: "6", basisDate: "2026-10-08", date: "2026-10-08" }));
    expect(plan).toMatchObject({
      ready: true,
      basis: { ref: OTHER_INVOICE, number: "6" },
      possibleDuplicates: [
        {
          number: "18",
          date: "2026-10-08",
          ref: SALE18,
          total: 1000000,
          posted: false,
          reason: "same_basis",
        },
      ],
    });
    expect(plan["note"]).toMatch(/ВОЗМОЖНЫЙ ДУБЛЬ: № 18/);
    expect(plan["operationId"]).toBeTruthy();
  });

  it("помеченная на удаление реализация дублем не считается; помеченный счёт — ошибка", async () => {
    const store = saleStore();
    store[SALE_SET]![0]!["DeletionMark"] = true;
    const f = await make({ store });
    const plan = sc(await quick(f, { basis: OTHER_INVOICE, date: "2026-10-08" }));
    expect(plan["possibleDuplicates"]).toEqual([]);
    expect(plan["notes"].join(" ")).toMatch(/помечены на удаление — не учитывались/);

    store["Document_СчетНаОплатуПокупателю"]![0]!["DeletionMark"] = true;
    const res = await quick(f, ON_BASIS);
    expect(res.isError).toBe(true);
    expect(errText(res)).toMatch(/помечен на удаление/);
  });

  it("договор другой организации не переносится — выбор; госучреждение — АВР на портале госзакупа", async () => {
    const store = saleStore();
    store["Catalog_ДоговорыКонтрагентов"]![0]!["Организация_Key"] = id(77);
    const plan = sc(await quick(await make({ store }), ON_BASIS));
    expect(plan).toMatchObject({ ready: false, choices: [{ field: "contract" }] });
    expect(plan).not.toHaveProperty("operationId");

    const gov = saleStore();
    gov["Catalog_Контрагенты"]![0]!["ГосударственноеУчреждение"] = true;
    const f = await make({ store: gov });
    const p = sc(await quick(f, { ...ON_BASIS, print: "none" }));
    await quick(f, { ...ON_BASIS, print: "none", confirm: true, operationId: p["operationId"] });
    expect(f.posts[0]!.body).toMatchObject({ СпособВыпискиАктовВыполненныхРабот: "НаПорталеГосЗакупа" });
    expect(f.posts[0]!.body).not.toHaveProperty("ДатаПодписанияГЗ");
  });

  it("товары и услуги в счёте — «Продажа, комиссия», склад единственный, Р-1 и З-2 в своих подкаталогах", async () => {
    const store = saleStore();
    const inv = store["Document_СчетНаОплатуПокупателю"]![0]!;
    inv["Товары"] = [
      {
        LineNumber: 1,
        Номенклатура_Key: GOODS,
        ЕдиницаИзмерения_Key: UNIT,
        Коэффициент: 1,
        Количество: 10,
        Цена: 5000,
        Сумма: 50000,
        СтавкаНДС_Key: VAT_NONE,
        СуммаНДС: 0,
      },
    ];
    inv["СуммаДокумента"] = 1600000;
    const f = await make({ store });
    const plan = sc(await quick(f, ON_BASIS));
    expect(plan).toMatchObject({ ready: true, operationKind: "ПродажаКомиссия", warehouse: WAREHOUSE });
    expect(plan["notes"].join(" ")).toMatch(/Нет реализации этой организации со строками товаров/);
    const done = sc(await quick(f, { ...ON_BASIS, confirm: true, operationId: plan["operationId"] }));
    expect(f.posts[0]!.body).toMatchObject({
      Склад_Key: WAREHOUSE,
      Товары: [{ Номенклатура_Key: GOODS, Количество: 10, ЕдиницаИзмерения_Key: UNIT }],
    });
    const forms = done["pdf"].files.map((x: Row) => [
      x["form"],
      String(x["path"]).split("/").slice(-2, -1)[0],
    ]);
    expect(forms).toEqual([
      ["Р-1", "акты"],
      ["З-2", "накладные"],
    ]);
  });

  it("только-чтение: план строится, confirm отклоняется, в 1С ничего не пишется", async () => {
    const f = await make({ readOnly: true });
    const plan = sc(await quick(f, ON_BASIS));
    expect(plan).toMatchObject({ ready: true });
    expect(String(plan["note"])).toMatch(/только-чтение/);
    const res = await quick(f, { ...ON_BASIS, confirm: true, operationId: plan["operationId"] });
    expect(res.isError).toBe(true);
    expect(errText(res)).toMatch(/только-чтение/);
    expect(f.posts).toEqual([]);
  });

  it("basis вместе с buyer/lines — ошибка ввода; без плана с этим operationId — ничего не создаётся", async () => {
    const f = await make();
    const bad = await quick(f, { ...ON_BASIS, buyer: BIN });
    expect(bad.isError).toBe(true);
    const stranger = await quick(f, {
      ...ON_BASIS,
      confirm: true,
      operationId: "22222222-2222-4222-8222-222222222222",
    });
    expect(stranger.isError).toBe(true);
    expect(errText(stranger)).toMatch(/не подготовлен планом/);
    expect(f.posts).toEqual([]);
  });
});

describe("quick_sale: без основания", () => {
  const DIRECT = {
    buyer: BIN,
    date: "2026-10-08",
    lines: [{ name: SERVICE_NAME, quantity: 1, price: 1000000, kind: "service" }],
  };
  it("periodStart/periodEnd — в шапку реализации; periodStart > periodEnd — ошибка", async () => {
    const f = await make();
    const plan = sc(
      await quick(f, {
        ...DIRECT,
        print: "none",
        periodStart: "2026-06-08",
        periodEnd: "2026-09-30",
      }),
    );
    expect(plan.ready).toBe(true);
    const done = sc(
      await quick(f, {
        ...DIRECT,
        confirm: true,
        operationId: plan["operationId"],
        print: "none",
        periodStart: "2026-06-08",
        periodEnd: "2026-09-30",
      }),
    );
    expect(done.created).toBe(true);
    expect(f.posts[0]!.body).toMatchObject({
      ДатаНачалаОтчетногоПериода: "2026-06-08T00:00:00",
      ДатаОкончанияОтчетногоПериода: "2026-09-30T00:00:00",
    });
    expect(
      errText(await quick(f, { ...DIRECT, periodStart: "2026-10-01", periodEnd: "2026-09-01" })),
    ).toMatch(/periodStart позже periodEnd/);
  });

  it("покупатель по БИН и строки — как quick_invoice; дубль same_day_sum (тот же день и сумма)", async () => {
    const f = await make();
    const plan = sc(await quick(f, { ...DIRECT, print: "none" }));
    expect(plan).toMatchObject({
      ready: true,
      mode: "без основания",
      buyer: { ref: BUYER },
      contract: { action: "найден", ref: CONTRACT },
      operationKind: "Услуги",
      lines: [{ nomenclatureRef: SERVICE, sum: 1000000 }],
      possibleDuplicates: [{ ref: SALE18, reason: "same_day_sum" }],
    });
    const done = sc(
      await quick(f, { ...DIRECT, confirm: true, operationId: plan["operationId"], print: "none" }),
    );
    expect(done).toMatchObject({ created: true, possibleDuplicates: [{ ref: SALE18 }] });
    expect(done["notes"].join(" ")).toMatch(/создана ещё одна реализация/);
    expect(f.posts[0]!.body).toMatchObject({ Контрагент_Key: BUYER, СуммаДокумента: 1000000 });
    expect(f.posts[0]!.body).not.toHaveProperty("ДокументОснование");
    expect(done).not.toHaveProperty("pdf");
  });
});

describe("quick_sale settlements for services invoiced to a buyer", () => {
  const AR = id(920);
  const ADV = id(921);
  const OTHER_AR = id(922);
  const CHART = "ChartOfAccounts_Типовой";
  const REQUEST = { basis: INVOICE, date: "2026-10-08", print: "none" };
  const rule = (over: Row = {}) => ({
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    Договор_Key: CONTRACT,
    ВидРасчетовПоДоговору: "РасчетыВВалютеРегламентированногоУчета",
    СчетУчетаРасчетовСПокупателем_Key: AR,
    СчетУчетаАвансовПолученных_Key: ADV,
    DeletionMark: false,
    ...over,
  });
  const sale = (over: Row = {}) => ({
    Ref_Key: SALE18,
    Number: "12",
    Date: "2026-10-07T12:00:00",
    Posted: true,
    DeletionMark: false,
    ДокументОснование: INVOICE,
    ДокументОснование_Type: BASIS_TYPE,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: KZT,
    ВидОперации: "Услуги",
    СуммаДокумента: 20,
    [SALE_SETTLEMENT]: AR,
    [SALE_ADVANCE]: ADV,
    Услуги: [serviceRow(20)],
    ...over,
  });
  async function fixture(rules?: Row[], history: Row[] = []) {
    const store = saleStore();
    store[SALE_SET] = history;
    if (rules) store[SETTLEMENT_REGISTER] = rules;
    store[CHART] = [AR, ADV, OTHER_AR].map((Ref_Key) => ({ Ref_Key, DeletionMark: false }));
    store.Document_СчетНаОплатуПокупателю![0]!.СуммаДокумента = 20;
    store.Document_СчетНаОплатуПокупателю![0]!.Услуги = [
      serviceRow(10),
      { ...serviceRow(10), LineNumber: 2 },
    ];
    const f = await withSaleMeta(fake1C({ store, honorSelect: true, printToDisk: false }));
    const em = (await f.conn.getMetadata()).entities.get(SALE_SET)!;
    for (const name of [
      "Контрагент_Key",
      "ДоговорКонтрагента_Key",
      "ВалютаДокумента_Key",
      "ДокументОснование",
      "ДокументОснование_Type",
      "ВидОперации",
      SALE_SETTLEMENT,
      SALE_ADVANCE,
    ])
      em.properties.push({ name, type: name.endsWith("_Key") ? "Edm.Guid" : "Edm.String", nullable: false });
    for (const name of [SALE_SETTLEMENT, SALE_ADVANCE])
      em.navigations.push({
        name: name.replace(/_Key$/, ""),
        toType: "StandardODATA." + CHART,
        collection: false,
      });
    return f;
  }

  it("chooses the current contract rule, signs both references and writes those exact references", async () => {
    const f = await fixture([
      rule({ Period: "2026-01-01T00:00:00", СчетУчетаРасчетовСПокупателем_Key: OTHER_AR }),
      rule({ Period: "2026-10-01T00:00:00" }),
      rule({ Period: "2026-10-09T00:00:00", СчетУчетаРасчетовСПокупателем_Key: OTHER_AR }),
      rule({
        Period: "2026-10-01T00:00:00",
        Договор_Key: EMPTY_GUID,
        СчетУчетаРасчетовСПокупателем_Key: OTHER_AR,
      }),
      rule({
        Period: "2026-10-01T00:00:00",
        Организация_Key: id(923),
        СчетУчетаРасчетовСПокупателем_Key: OTHER_AR,
      }),
      rule({
        Period: "2026-10-07T00:00:00",
        DeletionMark: true,
        СчетУчетаРасчетовСПокупателем_Key: OTHER_AR,
      }),
      rule({
        Period: "2026-10-07T00:00:00",
        ВидРасчетовПоДоговору: "РасчетыВИностраннойВалюте",
        СчетУчетаРасчетовСПокупателем_Key: OTHER_AR,
      }),
    ]);
    const preview = sc(await quick(f, REQUEST));
    expect(preview).toMatchObject({ ready: true, payload: { [SALE_SETTLEMENT]: AR, [SALE_ADVANCE]: ADV } });
    expect(preview.payload.Услуги).toHaveLength(2);
    expect(f.posts).toHaveLength(0);
    const confirmed = await quick(f, { ...REQUEST, confirm: true, operationId: preview.operationId });
    expect(sc(confirmed)).toMatchObject({ created: true, sale: { posted: false } });
    expect(f.posts[0]?.body).toMatchObject({ [SALE_SETTLEMENT]: AR, [SALE_ADVANCE]: ADV });
  });

  it("requires a fresh approval if the selected accounts change", async () => {
    const f = await fixture([rule()]);
    const preview = sc(await quick(f, REQUEST));
    f.store[SETTLEMENT_REGISTER]![0]!.СчетУчетаРасчетовСПокупателем_Key = OTHER_AR;
    const confirmed = await quick(f, { ...REQUEST, confirm: true, operationId: preview.operationId });
    expect(confirmed.isError).toBe(true);
    expect(f.posts).toHaveLength(0);
  });

  it("uses a general rule without a contract, including an intentionally empty advance", async () => {
    const f = await fixture(
      [rule(), rule({ Договор_Key: EMPTY_GUID, СчетУчетаАвансовПолученных_Key: EMPTY_GUID })],
      [sale({ ДоговорКонтрагента_Key: EMPTY_GUID })],
    );
    f.store.Document_СчетНаОплатуПокупателю![0]!.ДоговорКонтрагента_Key = EMPTY_GUID;
    const preview = sc(await quick(f, REQUEST));
    expect(preview).toMatchObject({ ready: true, payload: { [SALE_SETTLEMENT]: AR } });
    expect(preview.payload).not.toHaveProperty(SALE_ADVANCE);
    expect(preview.payload).not.toHaveProperty("ДоговорКонтрагента_Key");
  });

  it("explains a conflicting rule and creates neither a preview operation nor a document", async () => {
    const f = await fixture([rule(), rule({ СчетУчетаРасчетовСПокупателем_Key: OTHER_AR })], [sale()]);
    const preview = sc(await quick(f, REQUEST));
    expect(preview).toMatchObject({
      ready: false,
      choices: [expect.objectContaining({ field: "settlementAccounts" })],
    });
    expect(preview).not.toHaveProperty("operationId");
    expect(f.posts).toHaveLength(0);
  });

  it("queues a REST operation only after valid accounts are confirmed in the preview", async () => {
    const f = await fixture([rule(), rule({ СчетУчетаРасчетовСПокупателем_Key: OTHER_AR })]);
    const ctx = {
      conn: f.conn,
      channel: "http" as const,
      operations: new MemoryOperationStore(),
      confirm: { configured: true, authorized: true },
      callWriteTool: toolWriteCaller(f.conn),
    };
    const request = { method: "POST", path: "/v1/workflows/quick-sale", body: REQUEST };
    const blocked = await dispatch(ctx, request);
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
    expect(blocked.body).toMatchObject({
      status: "needs_input",
      questions: [expect.objectContaining({ field: "settlementAccounts" })],
    });
    expect(blocked.body).not.toHaveProperty("operationId");
    expect((await dispatch(ctx, { method: "GET", path: "/v1/operations" })).body).toMatchObject({ data: [] });

    f.store[SETTLEMENT_REGISTER]!.pop();
    const prepared = await dispatch(ctx, request);
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(202);
    expect(f.posts).toHaveLength(0);
    const { operationId } = prepared.body as { operationId: string };
    const confirmed = await dispatch(ctx, { method: "POST", path: `/v1/operations/${operationId}/confirm` });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(201);
    expect(f.posts[0]?.body).toMatchObject({ [SALE_SETTLEMENT]: AR, [SALE_ADVANCE]: ADV });
  });

  it("uses posted history only when scope matches and the account is active", async () => {
    const f = await fixture(undefined, [
      sale(),
      sale({
        Ref_Key: id(924),
        DeletionMark: true,
        [SALE_SETTLEMENT]: OTHER_AR,
      }),
      sale({
        Ref_Key: id(925),
        ДокументОснование: OTHER_INVOICE,
        [SALE_SETTLEMENT]: OTHER_AR,
      }),
      sale({
        Ref_Key: id(926),
        Posted: false,
        [SALE_SETTLEMENT]: OTHER_AR,
      }),
    ]);
    const preview = sc(await quick(f, REQUEST));
    expect(preview).toMatchObject({ ready: true, payload: { [SALE_SETTLEMENT]: AR, [SALE_ADVANCE]: ADV } });
    f.store[CHART]![0]!.DeletionMark = true;
    expect(sc(await quick(f, REQUEST))).toMatchObject({ ready: false });
  });

  it("refuses to post an existing affected draft in MCP and REST", async () => {
    const f = await fixture(undefined, [
      sale({ Posted: false, [SALE_SETTLEMENT]: EMPTY_GUID, [SALE_ADVANCE]: EMPTY_GUID }),
    ]);
    const args = { entitySet: SALE_SET, ref: SALE18, post: true };
    expect(sc(await f.call("write.document.post_document", args))).toMatchObject({
      ready: false,
      postingBlocked: "missing_sale_settlement_account",
    });
    expect((await f.call("write.document.post_document", { ...args, confirm: true })).isError).toBe(true);
    const result = await dispatch(
      { conn: f.conn, channel: "http" },
      {
        method: "POST",
        path: `/v1/documents/sales/${SALE18}/actions/post`,
      },
    );
    expect(result.status, JSON.stringify(result.body)).toBe(409);
    expect(f.store[SALE_SET]![0]!.Posted).toBe(false);
    expect(f.actions).toHaveLength(0);
  });

  it("checks the draft again at REST confirmation even if the version did not change", async () => {
    const f = await fixture(undefined, [sale({ Posted: false })]);
    const ctx = {
      conn: f.conn,
      channel: "http" as const,
      operations: new MemoryOperationStore(),
      confirm: { configured: true, authorized: true },
    };
    const preview = await dispatch(ctx, {
      method: "POST",
      path: `/v1/documents/sales/${SALE18}/actions/post`,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    f.store[SALE_SET]![0]![SALE_SETTLEMENT] = EMPTY_GUID;
    const { operationId } = preview.body as { operationId: string };
    const confirmed = await dispatch(ctx, { method: "POST", path: `/v1/operations/${operationId}/confirm` });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(409);
    expect(confirmed.body).toMatchObject({ code: "missing_sale_settlement_account" });
    expect(f.actions).toHaveLength(0);
    expect(f.store[SALE_SET]![0]!.Posted).toBe(false);
  });

  it.each([
    { [SALE_SETTLEMENT]: AR, [SALE_ADVANCE]: EMPTY_GUID },
    { [SALE_SETTLEMENT]: EMPTY_GUID, ВидОперации: "ПродажаКомиссия" },
    { [SALE_SETTLEMENT]: EMPTY_GUID, ДокументОснование: EMPTY_GUID },
  ])("keeps posting other cases with an empty optional account", async (over) => {
    const f = await fixture(undefined, [sale({ Posted: false, ...over })]);
    const result = await f.call("write.document.post_document", {
      entitySet: SALE_SET,
      ref: SALE18,
      post: true,
      confirm: true,
    });
    expect(sc(result)).toMatchObject({ done: true });
    expect(f.store[SALE_SET]![0]!.Posted).toBe(true);
  });
});
