/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { ServerContext } from "../src/context.js";
import { createServer } from "../src/mcp/server.js";
import { normalizeSupplierInvoiceArgs } from "../src/tools/supplier-invoice.js";
import { KZ_WRITE_TOOLS } from "../src/tools/write-kz.js";
import { BANK_ACC, KZT, ORG, UNIT, type Row } from "./support/fake-1c.js";
import {
  ACC_IBAN,
  ACC_SUPPLIER,
  ACC_USD,
  AILAT,
  BIRZHA,
  BUYER_ONLY,
  C_AILAT_1,
  C_AILAT_NONE,
  C_BUYER_ONLY,
  C_CDEK_1,
  C_CDEK_2,
  C_KCELL,
  C_KCELL_ATS,
  C_MAGNUM,
  C_TRADE_AST,
  C_TRADE_MINI,
  C_TRADE_USD,
  HALYK,
  IBAN,
  KCELL,
  KCELL_BIN,
  KG,
  N_CREAM_KUNDE,
  N_CUP,
  N_DELIVERY,
  N_LAPTOP,
  N_LINK_1,
  N_LINK_2,
  N_PLATE,
  N_SMS,
  N_WATER,
  OLD_INVOICE,
  SI,
  SI_TOOL as T,
  STORE,
  TRADESPACE,
  TWIN_A,
  USD,
  VAT0,
  VAT12,
  VAT16,
  VAT_NONE,
  supplierInvoiceFake as setup,
} from "./support/supplier-invoice.js";

/**
 * Счёт на оплату поставщика одним вызовом: синонимы полей (как присылали модели на проде), поиск поставщика, договора,
 * номенклатуры, ставок, валюты, счёта организации и склада в справочниках базы; суммы и НДС; блокеры; запись без
 * проведения. Подставная 1С — по образцу Aru Market (test/support/supplier-invoice.ts).
 */

type Res = { structuredContent?: any; isError?: boolean; content: Array<{ text?: string }> };
const text = (r: Res) => r.content.map((c) => c.text ?? "").join("\n");
const error = (r: Res) => r.structuredContent?.error ?? {};
const warnings = (r: Res) => (r.structuredContent?.warnings ?? []) as Array<Record<string, any>>;
const codes = (r: Res) => warnings(r).map((w) => w.code);
const SERVICE = { content: "Услуги связи за ноябрь", amount: 11200, vatRate: "16%" };

describe("write.purchase.create_supplier_invoice: нормализация входа", () => {
  it("в списке казахстанских инструментов записи", () => {
    expect(KZ_WRITE_TOOLS).toContain(T);
  });

  it.each([
    ["counterparty", "supplier"],
    ["Контрагент", "supplier"],
    ["Контрагент_Key", "supplier"],
    ["ДоговорКонтрагента", "contract"],
    ["ДоговорКонтрагента_Key", "contract"],
    ["contractRef", "contract"],
    ["НомерВходящегоДокумента", "incomingNumber"],
    ["numberIncoming", "incomingNumber"],
    ["ДатаВходящегоДокумента", "incomingDate"],
    ["sumIncludesVat", "amountIncludesVat"],
    ["СуммаВключаетНДС", "amountIncludesVat"],
    ["УчитыватьНДС", "applyVat"],
    ["ВалютаДокумента", "currency"],
    ["ВалютаДокумента_Key", "currency"],
    ["СтруктурнаяЕдиница", "bankAccount"],
    ["КодНазначенияПлатежа", "paymentCode"],
    ["knp", "paymentCode"],
    ["Комментарий", "comment"],
    ["Склад", "warehouse"],
    ["Склад_Key", "warehouse"],
    ["Организация", "organization"],
    ["СуммаДокумента", "total"],
  ])("шапка: %s → %s", (from, to) => {
    const value =
      to === "amountIncludesVat" || to === "applyVat"
        ? "да"
        : to === "incomingDate"
          ? "10.12.2026"
          : to === "total"
            ? "1 500,50"
            : to === "paymentCode"
              ? 859
              : "x";
    const { args, warnings: w } = normalizeSupplierInvoiceArgs({ [from]: value });
    expect(Object.keys(args)).toEqual([to]);
    expect(args[to]).toEqual(
      to === "amountIncludesVat" || to === "applyVat"
        ? true
        : to === "incomingDate"
          ? "2026-12-10"
          : to === "total"
            ? 1500.5
            : to === "paymentCode"
              ? "859"
              : "x",
    );
    expect(w).toEqual([expect.objectContaining({ code: "autocorrected" })]);
    expect(w[0]!.detail).toContain(`${from} → ${to}`);
  });

  it.each([
    ["Номенклатура", "nomenclature"],
    ["Номенклатура_Key", "nomenclature"],
    ["Содержание", "content"],
    ["Количество", "quantity"],
    ["Цена", "price"],
    ["Сумма", "amount"],
    ["sum", "amount"],
    ["СтавкаНДС", "vatRate"],
    ["СтавкаНДС_Key", "vatRate"],
    ["СуммаНДС", "vatAmount"],
    ["vatSum", "vatAmount"],
    ["ЕдиницаИзмерения", "unit"],
    ["ЕдиницаИзмерения_Key", "unit"],
  ])("строка: %s → %s", (from, to) => {
    const value = ["quantity", "price", "amount", "vatAmount"].includes(to) ? "2 450,50" : "16%";
    const { args } = normalizeSupplierInvoiceArgs({ lines: [{ [from]: value }] });
    expect(args.lines).toEqual([
      { [to]: ["quantity", "price", "amount", "vatAmount"].includes(to) ? 2450.5 : "16%" },
    ]);
  });

  it.each([
    ["goods", "goods"],
    ["Товары", "goods"],
    ["services", "services"],
    ["Услуги", "services"],
    ["items", undefined],
  ])("табличная часть %s → lines (kind=%s)", (from, kind) => {
    const { args } = normalizeSupplierInvoiceArgs({ [from]: [{ content: "x", amount: 1 }] });
    expect(args.lines).toEqual([{ content: "x", amount: 1, ...(kind ? { kind } : {}) }]);
  });

  it("обёртка create_document: fields/tables, entitySet счёта поставщика пропускается; объект {name}/{ref}/{guid} → значение", () => {
    const { args, warnings: w } = normalizeSupplierInvoiceArgs({
      entitySet: "Document_СчетНаОплатуПоставщика",
      fields: {
        Контрагент_Key: { name: "Кселл АО" },
        ДоговорКонтрагента_Key: { ref: C_KCELL, name: "Без договора" },
        СтруктурнаяЕдиница: { guid: ACC_IBAN, name: "Основной" },
        СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета",
        Posted: true,
      },
      tables: {
        Услуги: [{ Содержание: "СМС", Сумма: 100, СтавкаНДС_Key: { name: "16%" }, LineNumber: 1 }],
        Товары: [{ Номенклатура_Key: { code: "00000000339" }, Количество: 2, Цена: 5, Коэффициент: 1 }],
      },
    });
    expect(args).toEqual({
      supplier: "Кселл АО",
      contract: C_KCELL,
      bankAccount: ACC_IBAN,
      lines: [
        { content: "СМС", amount: 100, vatRate: "16%", kind: "services" },
        { nomenclature: "00000000339", quantity: 2, price: 5, kind: "goods" },
      ],
    });
    expect(w.map((x) => x.code)).toEqual(["autocorrected", "ignored_field"]);
    expect(w[1]).toMatchObject({ param: "Posted", detail: expect.stringMatching(/без проведения/) });
  });

  it("неизвестные поля — предупреждение «не используется — пропущено», не ошибка; повторная нормализация ничего не меняет", () => {
    const first = normalizeSupplierInvoiceArgs({
      supplier: "Кселл АО",
      incomingNumber: "1",
      foo: 1,
      lines: [{ content: "x", amount: 1, discount: 5 }],
    });
    expect(first.args).toEqual({
      supplier: "Кселл АО",
      incomingNumber: "1",
      lines: [{ content: "x", amount: 1 }],
    });
    expect(first.warnings).toEqual([
      expect.objectContaining({
        code: "ignored_field",
        param: "foo",
        detail: expect.stringMatching(/«foo» не используется — пропущено/),
      }),
      expect.objectContaining({ code: "ignored_field", param: "lines[0].discount" }),
    ]);
    const again = normalizeSupplierInvoiceArgs(first.args);
    expect(again).toEqual({ args: first.args, warnings: [] });
  });

  it("ставка числом 16 → «16%», 0.12 → «12%»; другой документ в entitySet — ошибка с подсказкой create_document", () => {
    expect(
      normalizeSupplierInvoiceArgs({ lines: [{ vatRate: 16 }, { vatRate: 0.12 }, { vatRate: 0 }] }).args,
    ).toEqual({
      lines: [{ vatRate: "16%" }, { vatRate: "12%" }, { vatRate: "0%" }],
    });
    expect(() => normalizeSupplierInvoiceArgs({ entitySet: "Document_СчетНаОплатуПокупателю" })).toThrow(
      /create_document/,
    );
  });
});

describe("write.purchase.create_supplier_invoice: прод-вызовы", () => {
  it("строки content/vatRate/vatSum, шапка incomingNumber/incomingDate/sumIncludesVat, Контрагент_Key = БИН, {name} в договоре, «16%» в СтавкаНДС_Key, СтруктурнаяЕдиница по IBAN", async () => {
    const { call, posts } = setup();
    const r = (await call(T, {
      Контрагент_Key: KCELL_BIN,
      ДоговорКонтрагента_Key: { name: "Без договора" },
      incomingNumber: "КС-200",
      incomingDate: "2026-12-10",
      sumIncludesVat: true,
      СтруктурнаяЕдиница: IBAN,
      date: "2026-12-17",
      Услуги: [{ content: "Услуги связи за ноябрь", Сумма: 11200, СтавкаНДС_Key: "16%", vatSum: 1544.83 }],
      bankAccountOwner: "x",
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(posts).toHaveLength(0);
    const sc = r.structuredContent;
    expect(sc).toMatchObject({
      dryRun: true,
      supplier: { name: "Кселл АО", bin: KCELL_BIN, ref: KCELL },
      contract: { name: "Без договора", kind: "С поставщиком", ref: C_KCELL },
      incomingNumber: "КС-200",
      incomingDate: "2026-12-10",
      currency: "KZT (398)",
      bankAccount: { ref: ACC_IBAN, number: IBAN },
      totals: { amount: 11200, vat: 1544.83, total: 11200 },
      lines: [{ table: "Услуги", nomenclature: null, content: "Услуги связи за ноябрь", vatRate: "16%" }],
    });
    expect(sc.operationId).toBeTruthy();
    expect(sc.payload).toMatchObject({
      Организация_Key: ORG,
      Контрагент_Key: KCELL,
      ДоговорКонтрагента_Key: C_KCELL,
      ВалютаДокумента_Key: KZT,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: 1,
      СуммаВключаетНДС: true,
      УчитыватьНДС: true,
      СуммаДокумента: 11200,
      НомерВходящегоДокумента: "КС-200",
      ДатаВходящегоДокумента: "2026-12-10T00:00:00",
      СтруктурнаяЕдиница: ACC_IBAN,
      СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета",
      Posted: false,
    });
    expect(String(sc.payload.Date)).toMatch(/^2026-12-17T/);
    expect(sc.payload.Услуги).toEqual([
      {
        Содержание: "Услуги связи за ноябрь",
        Количество: 1,
        Цена: 11200,
        Сумма: 11200,
        СтавкаНДС_Key: VAT16,
        СуммаНДС: 1544.83,
        LineNumber: 1,
      },
    ]);
    expect(sc.payload).not.toHaveProperty("Товары");
    const detail = warnings(r).find((w) => w.code === "autocorrected")!.detail;
    for (const pair of [
      "Контрагент_Key → supplier",
      "ДоговорКонтрагента_Key → contract",
      "sumIncludesVat → amountIncludesVat",
      "СтруктурнаяЕдиница → bankAccount",
      "Услуги → lines (kind=services)",
      "Услуги.СтавкаНДС_Key → vatRate",
      "Услуги.vatSum → vatAmount",
    ])
      expect(detail).toContain(pair);
    expect(warnings(r)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "ignored_field", param: "bankAccountOwner" })]),
    );
  });

  it("через MCP-клиент (схема SDK): синонимы и лишние поля до проверки схемы — не отказ, предупреждения в ответе", async () => {
    const f = setup();
    const server = createServer(ServerContext.forConnection(f.conn));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "si", version: "1" });
    await server.connect(a);
    await client.connect(b);
    try {
      const { tools } = await client.listTools();
      const schema = tools.find((t) => t.name === T)!.inputSchema as Record<string, any>;
      expect(Object.keys(schema.properties).every((k) => /^[a-zA-Z0-9_.-]{1,64}$/.test(k))).toBe(true);
      expect(schema.additionalProperties).toBeUndefined();
      expect(schema.properties.lines.items.properties.vatRate.description).toMatch(/СтавкаНДС_Key/);
      const r = (await client.callTool({
        name: T,
        arguments: {
          counterparty: "Кселл АО",
          numberIncoming: "КС-201",
          items: [{ name: "Услуги СМС рассылок", sum: "11 200", vatRate: 16, vatAmount: 1544.83 }],
          foo: "bar",
        },
      })) as Res;
      expect(r.isError, text(r)).toBeFalsy();
      expect(r.structuredContent).toMatchObject({
        dryRun: true,
        incomingNumber: "КС-201",
        lines: [{ nomenclature: "Услуги СМС рассылок", nomenclatureRef: N_SMS, vatRate: "16%" }],
      });
      expect(codes(r)).toEqual(expect.arrayContaining(["autocorrected", "ignored_field"]));
      expect(f.posts).toHaveLength(0);
    } finally {
      await client.close();
    }
  });
});

describe("write.purchase.create_supplier_invoice: поставщик", () => {
  it.each([
    ["guid", KCELL],
    ["БИН", KCELL_BIN],
    ["название без регистра", "кселл ао"],
    ["«Название (код)»", "Кселл АО (000000507)"],
    ["код", "000000507"],
  ])("%s", async (_how, supplier) => {
    const r = (await setup().call(T, { supplier, lines: [SERVICE] })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.supplier).toMatchObject({ ref: KCELL });
  });

  it("полное наименование с ОПФ и кавычками — тот же контрагент", async () => {
    const r = (await setup().call(T, {
      supplier: 'Товарищество с ограниченной ответственностью "TRADESPACE KZ"',
      contract: "миниоф56",
      lines: [SERVICE],
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.supplier.ref).toBe(TRADESPACE);
  });

  it("часть названия — единственный, с предупреждением approximate_match", async () => {
    const r = (await setup().call(T, { supplier: "Ailat", lines: [SERVICE] })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.supplier.ref).toBe(AILAT);
    expect(warnings(r)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "approximate_match", param: "supplier" })]),
    );
  });

  it("несколько — уточнение (не ошибка): ready:false, choices и questions с вариантами (название, БИН, guid)", async () => {
    const { call, posts } = setup();
    const r = (await call(T, { supplier: "Альфа Сервис", lines: [SERVICE] })) as Res;
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      dryRun: true,
      ready: false,
      choices: [{ field: "supplier", options: [{ bin: "111111111111" }, { bin: "222222222222" }] }],
      questions: [{ field: "supplier", options: [{ value: TWIN_A }, { value: expect.any(String) }] }],
    });
    expect(r.structuredContent.choices[0].options[0].label).toMatch(/Альфа Сервис ТОО \(БИН 111111111111, /);
    expect(posts).toHaveLength(0);
  });

  it("не найден, есть похожий со всеми словами запроса (аббревиатура — по первым буквам) — уточнение, он первым и recommended", async () => {
    const { call, posts } = setup();
    const r = (await call(T, { supplier: "Биржа МФЦА", lines: [SERVICE] })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      dryRun: true,
      ready: false,
      choices: [
        {
          field: "supplier",
          useTool: "write.counterparty.create_counterparty",
          options: [{ id: BIRZHA, recommended: true }],
        },
      ],
      questions: [{ field: "supplier", options: [{ value: BIRZHA, recommended: true }] }],
    });
    const choice = r.structuredContent.choices[0];
    expect(choice.reason).toMatch(
      /«Биржа МФЦА» не найден.*Похоже, это «Частная компания «Биржа Международного/,
    );
    expect(choice.howTo).toMatch(
      /write\.counterparty\.create_counterparty \(БИН\/ИИН, название «Биржа МФЦА»\)/,
    );
    expect(r.structuredContent.contract).toBeUndefined();
    expect(posts).toHaveLength(0);
  });

  it("не найден, похожие без всех слов запроса — уточнение без recommended; номенклатура уточняется тем же ответом", async () => {
    const r = (await setup().call(T, {
      supplier: "Кселл Казахстан",
      lines: [{ nomenclature: "Стакан бумажный 400 мл", kind: "goods", quantity: 1, price: 10 }],
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.choices.map((c: Row) => c.field)).toEqual([
      "supplier",
      "lines[0].nomenclature",
    ]);
    const choice = r.structuredContent.choices[0];
    // «Кселл» — у одного контрагента, «Казахстан» — и у банка: Кселл АО первым.
    expect(choice.options.map((o: Row) => o.id)).toEqual(expect.arrayContaining([KCELL, HALYK]));
    expect(choice.options[0]).toMatchObject({ id: KCELL });
    expect(choice.options[0].recommended).toBeUndefined();
    expect(choice.allowedValues[0]).toMatch(/^Кселл АО \(БИН 980540002879/);
    expect(choice.reason).toMatch(/Есть похожие/);
  });

  it("не найден вообще (БИН, guid) — уточнение без вариантов с подсказкой create_counterparty и переданным БИН", async () => {
    const bin = (await setup().call(T, { supplier: "999999999999", lines: [SERVICE] })) as Res;
    expect(bin.isError, text(bin)).toBeFalsy();
    expect(bin.structuredContent).toMatchObject({
      ready: false,
      choices: [{ field: "supplier", options: [], useTool: "write.counterparty.create_counterparty" }],
    });
    expect(bin.structuredContent.choices[0].howTo).toMatch(
      /create_counterparty \(БИН\/ИИН 999999999999, название\)/,
    );
    const named = (await setup().call(T, {
      supplier: "Ромашка Плюс ТОО, БИН 999999999999",
      lines: [SERVICE],
    })) as Res;
    expect(named.structuredContent.choices[0].howTo).toMatch(
      /БИН\/ИИН 999999999999, название «Ромашка Плюс ТОО»/,
    );
    const guid = (await setup().call(T, {
      supplier: "00000000-0000-4000-8000-000000000998",
      lines: [SERVICE],
    })) as Res;
    expect(guid.isError, text(guid)).toBeFalsy();
    expect(guid.structuredContent.choices[0]).toMatchObject({ field: "supplier", options: [] });
    expect(guid.structuredContent.choices[0].reason).toMatch(/не найден в базе/);
  });
});

describe("write.purchase.create_supplier_invoice: договор", () => {
  const contractOf = async (supplier: string, contract?: unknown) =>
    (await setup().call(T, {
      supplier,
      ...(contract !== undefined ? { contract } : {}),
      lines: [SERVICE],
    })) as Res;

  it.each([
    ["номер и дата", "Частная компания Ailat AI Ltd.", "№1 от 19.12.2025", C_AILAT_1],
    ["«Без договора» при двух одноимённых — вид «С поставщиком»", "Ailat", "Без договора", C_AILAT_NONE],
    ["номер с хвостом «г.»", "TRADESPACE KZ", "Договор № AST 053/09.26 от 04.09.2026 г.", C_TRADE_AST],
    ["номер без пробелов", "TRADESPACE KZ", "AST053/09.26", C_TRADE_AST],
    ["часть названия", "TRADESPACE KZ", "миниоф56", C_TRADE_MINI],
    ["guid", "Кселл АО", C_KCELL_ATS, C_KCELL_ATS],
    ["объект {name}", "Кселл АО", { name: "Без договора" }, C_KCELL],
    ["не задан — единственный «С поставщиком» этой организации", "Кселл АО", undefined, C_KCELL],
  ])("%s", async (_how, supplier, contract, ref) => {
    const r = await contractOf(supplier, contract);
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.contract.ref).toBe(ref);
    expect(r.structuredContent.payload.ДоговорКонтрагента_Key).toBe(ref);
  });

  it("договор «Прочее» передан явно — берётся с предупреждением contract_kind", async () => {
    const r = await contractOf("Кселл АО", "Договор Виртуальный АТС №11748 от 13.05.2026г.");
    expect(r.structuredContent.contract.ref).toBe(C_KCELL_ATS);
    expect(codes(r)).toContain("contract_kind");
  });

  it("«С поставщиком» нет: единственный «Прочее» — с предупреждением; два «Прочее» — уточнение", async () => {
    const magnum = await contractOf("Magnum Cash-Carry ТОО");
    expect(magnum.structuredContent.contract.ref).toBe(C_MAGNUM);
    expect(codes(magnum)).toContain("contract_kind");
    const cdek = await contractOf("СДЭК Центральная Азия");
    expect(cdek.isError).toBeFalsy();
    expect(cdek.structuredContent).toMatchObject({ ready: false, choices: [{ field: "contract" }] });
    expect(cdek.structuredContent.choices[0].options.map((o: Row) => o.id)).toEqual([C_CDEK_1, C_CDEK_2]);
    expect(cdek.structuredContent.choices[0]).toMatchObject({ useTool: "write.catalog.create_contract" });
    expect(cdek.structuredContent.choices[0].howTo).toMatch(/create_contract \(counterpartyRef=/);
  });

  it("договоры «С поставщиком» — несколько, основной не задан: уточнение", async () => {
    const r = await contractOf("TRADESPACE KZ");
    expect(r.structuredContent).toMatchObject({ ready: false, choices: [{ field: "contract" }] });
    expect(r.structuredContent.choices[0].options).toHaveLength(3);
  });

  it("не найден, у поставщика один подходящий («С поставщиком», иначе единственный «Прочее») — он с предупреждением contract_substituted", async () => {
    // «Договор поставки» у Кселл есть только с другой организацией — не виден.
    const kcell = await contractOf("Кселл АО", "Договор поставки");
    expect(kcell.isError, text(kcell)).toBeFalsy();
    expect(kcell.structuredContent.contract.ref).toBe(C_KCELL);
    expect(warnings(kcell)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "contract_substituted",
          param: "contract",
          from: "Договор поставки",
          to: "Без договора",
          detail: expect.stringMatching(/Договор «Договор поставки» не найден.*Подставлен.*«Без договора»/),
        }),
      ]),
    );
    const magnum = await contractOf("Magnum Cash-Carry ТОО", "00000000-0000-4000-8000-000000000999");
    expect(magnum.isError, text(magnum)).toBeFalsy();
    expect(magnum.structuredContent.payload.ДоговорКонтрагента_Key).toBe(C_MAGNUM);
    expect(codes(magnum)).toContain("contract_substituted");
  });

  it("не найден, подходящих несколько — уточнение со списком договоров поставщика (allowedValues, create_contract); договоров нет — уточнение create_contract", async () => {
    const trade = await contractOf("TRADESPACE KZ", "Договор 999");
    expect(trade.isError, text(trade)).toBeFalsy();
    expect(trade.structuredContent).toMatchObject({
      ready: false,
      choices: [{ field: "contract", useTool: "write.catalog.create_contract" }],
    });
    const choice = trade.structuredContent.choices[0];
    expect(choice.options.map((o: Row) => o.id)).toEqual([C_TRADE_AST, C_TRADE_MINI, C_TRADE_USD]);
    expect(choice.allowedValues).toHaveLength(3);
    expect(choice.reason).toMatch(/«Договор 999» не найден/);
    expect(choice.howTo).toMatch(/create_contract/);
    const cdek = await contractOf("СДЭК Центральная Азия", "Договор 5");
    expect(cdek.structuredContent.choices[0].options.map((o: Row) => o.id)).toEqual([C_CDEK_1, C_CDEK_2]);
    const none = await contractOf("Альфа Сервис ТОО", "Договор 1");
    expect(none.isError, text(none)).toBeFalsy();
    expect(none.structuredContent).toMatchObject({
      ready: false,
      choices: [{ field: "contract", options: [], useTool: "write.catalog.create_contract" }],
    });
    expect(none.structuredContent.choices[0].reason).toMatch(/нет договоров с организацией/);
  });
});

describe("write.purchase.create_supplier_invoice: договор (нет подходящего)", () => {
  it("только «С покупателем» или договоров нет — уточнение create_contract (владелец, вид, организация), договоры — для справки", async () => {
    const { call, posts } = setup();
    const buyer = (await call(T, { supplier: "Бета Трейд ТОО", lines: [SERVICE] })) as Res;
    expect(buyer.isError, text(buyer)).toBeFalsy();
    expect(buyer.structuredContent).toMatchObject({
      ready: false,
      supplier: { ref: BUYER_ONLY },
      choices: [
        {
          field: "contract",
          useTool: "write.catalog.create_contract",
          options: [{ id: C_BUYER_ONLY, kind: "СПокупателем" }],
        },
      ],
    });
    const choice = buyer.structuredContent.choices[0];
    expect(choice.reason).toMatch(
      /нет договора вида «С поставщиком» или «Прочее».*есть только договоры другого вида: «С покупателем» \(1\)/,
    );
    expect(choice.howTo).toContain(
      `counterpartyRef=${BUYER_ONLY} — «Бета Трейд ТОО», kind=СПоставщиком, organization`,
    );
    expect(choice.howTo).toMatch(/передайте contract \(guid\) явно/);
    const none = (await call(T, { supplier: "Альфа Сервис ТОО", lines: [SERVICE] })) as Res;
    expect(none.isError, text(none)).toBeFalsy();
    expect(none.structuredContent.choices[0]).toMatchObject({ field: "contract", options: [] });
    expect(none.structuredContent.choices[0].reason).toMatch(/договоров с ней нет/);
    expect(posts).toHaveLength(0);
  });

  it("договор «С покупателем» передан явно — берётся с предупреждением contract_kind", async () => {
    const r = (await setup().call(T, {
      supplier: "Бета Трейд ТОО",
      contract: C_BUYER_ONLY,
      lines: [SERVICE],
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.payload.ДоговорКонтрагента_Key).toBe(C_BUYER_ONLY);
    expect(codes(r)).toContain("contract_kind");
  });
});

describe("write.purchase.create_supplier_invoice: номенклатура и строки", () => {
  it("guid, код, «Название (код)», точное название в другом регистре — номенклатура и вид строки по признаку «Услуга»", async () => {
    const r = (await setup().call(T, {
      supplier: "Magnum Cash-Carry ТОО",
      lines: [
        { nomenclature: N_SMS, amount: 100 },
        { nomenclature: "00000000233", amount: 200 },
        { nomenclature: "Стакан 10 шт 250мл (00000000339)", quantity: 3, price: 500 },
        { nomenclature: "сливки kunde сухие 500гр пак", quantity: 2, price: 1000 },
      ],
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    const sc = r.structuredContent;
    expect(sc.lines.map((l: Row) => [l.table, l.nomenclatureRef])).toEqual([
      ["Услуги", N_SMS],
      ["Услуги", N_DELIVERY],
      ["Товары", N_CUP],
      ["Товары", N_CREAM_KUNDE],
    ]);
    expect(sc.payload.Товары).toEqual([
      expect.objectContaining({
        Номенклатура_Key: N_CUP,
        ЕдиницаИзмерения_Key: UNIT,
        Коэффициент: 1,
        Количество: 3,
        Сумма: 1500,
      }),
      expect.objectContaining({ Номенклатура_Key: N_CREAM_KUNDE, ЕдиницаИзмерения_Key: UNIT, Сумма: 2000 }),
    ]);
    // Содержание услуги — как форма 1С: полное наименование номенклатуры.
    expect(sc.payload.Услуги[0]).toMatchObject({
      Номенклатура_Key: N_SMS,
      Содержание: "Услуги СМС рассылок",
    });
    expect(sc.payload.Склад_Key).toBe(STORE);
    expect(sc.warehouse).toBe("Основной склад");
  });

  it("все слова запроса в названии; название с моделью целиком в запросе — с предупреждением approximate_match", async () => {
    const r = (await setup().call(T, {
      supplier: "Magnum Cash-Carry ТОО",
      lines: [
        { nomenclature: "Тарелка 25,5 см", quantity: 10, price: 100 },
        { nomenclature: "Ноутбук HP 250 G8 i5-1135G7 8GB 256GB", price: 250000 },
      ],
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.lines.map((l: Row) => l.nomenclatureRef)).toEqual([N_PLATE, N_LAPTOP]);
    expect(
      warnings(r)
        .filter((w) => w.code === "approximate_match")
        .map((w) => w.param),
    ).toEqual(["lines[0].nomenclature", "lines[1].nomenclature"]);
  });

  it("одинаковые названия — уточнение по строке (название, код, услуга/товар, guid)", async () => {
    const r = (await setup().call(T, {
      supplier: "Кселл АО",
      lines: [SERVICE, { nomenclature: "Услуги связи", amount: 10 }],
    })) as Res;
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      ready: false,
      supplier: { ref: KCELL },
      choices: [{ field: "lines[1].nomenclature" }],
    });
    expect(r.structuredContent.choices[0].options.map((o: Row) => [o.id, o.code, o.kind])).toEqual([
      [N_LINK_1, "00000000502", "services"],
      [N_LINK_2, "00000000503", "services"],
    ]);
  });

  it("услуга не найдена — строка без номенклатуры с содержанием и предупреждением; товар не найден — 422 с подсказкой create_nomenclature", async () => {
    const r = (await setup().call(T, {
      supplier: "Ailat",
      contract: "№1 от 19.12.2025",
      lines: [{ nomenclature: "Разработка дизайна и макетов", amount: 500000 }],
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.payload.Услуги).toEqual([
      expect.objectContaining({ Содержание: "Разработка дизайна и макетов", Сумма: 500000 }),
    ]);
    expect(r.structuredContent.payload.Услуги[0]).not.toHaveProperty("Номенклатура_Key");
    expect(warnings(r)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "nomenclature_not_found",
          detail: expect.stringMatching(
            /строка услуги с содержанием «Разработка дизайна и макетов», без номенклатуры/,
          ),
        }),
      ]),
    );
    const goods = (await setup().call(T, {
      supplier: "Magnum Cash-Carry ТОО",
      lines: [{ nomenclature: "Тарелка глубокая 30 см", kind: "goods", amount: 100 }],
    })) as Res;
    expect(goods.isError, text(goods)).toBeFalsy();
    expect(goods.structuredContent).toMatchObject({
      ready: false,
      choices: [{ field: "lines[0].nomenclature", useTool: "write.catalog.create_nomenclature" }],
    });
    const choice = goods.structuredContent.choices[0];
    expect(choice.options.map((o: Row) => o.id)).toContain(N_PLATE);
    expect(choice.options.length).toBeLessThanOrEqual(10);
    expect(choice.howTo).toMatch(/write\.catalog\.create_nomenclature.*без nomenclature, только content/);
    expect(goods.structuredContent.questions[0].options[0]).toMatchObject({ value: N_PLATE });
  });

  it("явная услуга (kind=services или таблица «Услуги») не найдена — строка с содержанием, nomenclature_not_found_service_content", async () => {
    for (const args of [
      { lines: [{ nomenclature: "Консультация по 1С", kind: "services", amount: 5000 }] },
      { tables: { Услуги: [{ Номенклатура: "Консультация по 1С", Сумма: 5000 }] } },
    ]) {
      const r = (await setup().call(T, { supplier: "Кселл АО", ...args })) as Res;
      expect(r.isError, text(r)).toBeFalsy();
      expect(r.structuredContent.payload.Услуги).toEqual([
        expect.objectContaining({ Содержание: "Консультация по 1С", Сумма: 5000 }),
      ]);
      expect(r.structuredContent.payload.Услуги[0]).not.toHaveProperty("Номенклатура_Key");
      expect(warnings(r)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "nomenclature_not_found_service_content",
            param: "lines[0].nomenclature",
            from: "Консультация по 1С",
          }),
        ]),
      );
    }
  });

  it("не найдена, но одна позиция со всеми значимыми словами и числами (с точностью до окончаний) — уточнение, она первой и recommended", async () => {
    for (const [nomenclature, kind] of [
      ["Стаканы 250мл", undefined],
      ["стаканы 250 мл 10 шт", undefined],
      ["Стаканы 250мл", "goods"],
      ["Тарелки 25,5 см", "goods"],
    ] as const) {
      const r = (await setup().call(T, {
        supplier: "Magnum Cash-Carry ТОО",
        lines: [{ nomenclature, kind, amount: 100 }],
      })) as Res;
      const sc = r.structuredContent;
      expect(r.isError, text(r)).toBeFalsy();
      expect(sc.ready, nomenclature).toBe(false);
      expect(sc).not.toHaveProperty("payload");
      const want = nomenclature.startsWith("Тарел") ? N_PLATE : N_CUP;
      expect(sc.choices[0].options[0], nomenclature).toMatchObject({ id: want, recommended: true });
      expect(sc.choices[0].options.filter((o: Row) => o.recommended)).toHaveLength(1);
      expect(sc.questions[0].options[0]).toMatchObject({ value: want, recommended: true });
      expect(sc.choices[0].reason).toMatch(/похоже, это «(Стакан 10 шт 250мл|Тарелка 25,5 см белая)»/);
      expect(codes(r)).not.toContain("approximate_match");
    }
    // Число не совпало — не рекомендуется; явная услуга с кандидатом-товаром — строка с содержанием, как раньше.
    const other = (await setup().call(T, {
      supplier: "Magnum Cash-Carry ТОО",
      lines: [{ nomenclature: "Стаканы 400мл", kind: "goods", amount: 100 }],
    })) as Res;
    expect(other.structuredContent.choices[0].options.some((o: Row) => o.recommended)).toBe(false);
    const service = (await setup().call(T, {
      supplier: "Magnum Cash-Carry ТОО",
      lines: [{ nomenclature: "Стаканы 250мл", kind: "services", amount: 100 }],
    })) as Res;
    expect(service.structuredContent.ready).not.toBe(false);
    expect(codes(service)).toContain("nomenclature_not_found_service_content");
  });

  it("guid номенклатуры не найден — уточнение (не 422), даже для услуги", async () => {
    const r = (await setup().call(T, {
      supplier: "Кселл АО",
      lines: [{ nomenclature: "00000000-0000-4000-8000-000000000998", kind: "services", amount: 100 }],
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      ready: false,
      choices: [{ field: "lines[0].nomenclature", options: [] }],
    });
    expect(r.structuredContent.choices[0].reason).toMatch(/guid\/кодом/);
  });

  it("содержание услуги совпадает с номенклатурой — она подставляется; товар без номенклатуры — 422", async () => {
    const r = (await setup().call(T, {
      supplier: "СМС-центр ТОО",
      lines: [{ content: "Услуги СМС рассылок", amount: 100 }],
    })) as Res;
    expect(r.structuredContent.payload.Услуги[0]).toMatchObject({ Номенклатура_Key: N_SMS });
    expect(codes(r)).toContain("nomenclature_from_content");
    const goods = (await setup().call(T, {
      supplier: "СМС-центр ТОО",
      lines: [{ content: "Что-то", kind: "goods", amount: 100 }],
    })) as Res;
    expect(error(goods)).toMatchObject({ code: "missing_fields", param: "lines[0].nomenclature" });
  });

  it("единица товара по названию; неизвестная — 422 со списком единиц", async () => {
    const r = (await setup().call(T, {
      supplier: "Magnum Cash-Carry ТОО",
      lines: [{ nomenclature: "Стакан 10 шт 250мл", unit: "кг", amount: 100 }],
    })) as Res;
    expect(r.structuredContent.payload.Товары[0]).toMatchObject({ ЕдиницаИзмерения_Key: KG, Коэффициент: 1 });
    const bad = (await setup().call(T, {
      supplier: "Magnum Cash-Carry ТОО",
      lines: [{ nomenclature: "Стакан 10 шт 250мл", unit: "бочка", amount: 100 }],
    })) as Res;
    expect(error(bad)).toMatchObject({ code: "ref_not_found", param: "lines[0].unit" });
    expect(error(bad).allowedValues.join(" ")).toMatch(/шт.*кг/);
  });
});

describe("write.purchase.create_supplier_invoice: суммы, НДС, справочники", () => {
  const preview = async (args: Row) => (await setup().call(T, { supplier: "Кселл АО", ...args })) as Res;

  it("только сумма — количество 1 и цена = сумма; количество и цена — сумма; цена и сумма — количество", async () => {
    const r = await preview({
      lines: [
        { content: "a", amount: 1000 },
        { content: "b", quantity: 3, price: 333.33 },
        { content: "c", price: 500, amount: 1500 },
      ],
    });
    expect(r.structuredContent.lines.map((l: Row) => [l.quantity, l.price, l.amount])).toEqual([
      [1, 1000, 1000],
      [3, 333.33, 999.99],
      [3, 500, 1500],
    ]);
  });

  it("количество × цена ≠ сумма — сумма главная, цена = сумма / количество, предупреждение price_recalculated (прод)", async () => {
    const r = await preview({
      lines: [
        { content: "a", quantity: 266, price: 680.08, amount: 180900 },
        { content: "b", quantity: 2, price: 100, amount: 250 },
      ],
    });
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.lines.map((l: Row) => [l.quantity, l.price, l.amount])).toEqual([
      [266, 680.08, 180900],
      [2, 125, 250],
    ]);
    expect(r.structuredContent.payload.Услуги[1]).toMatchObject({ Количество: 2, Цена: 125, Сумма: 250 });
    const recalc = warnings(r).filter((w) => w.code === "price_recalculated");
    expect(recalc.map((w) => [w.param, w.from, w.to])).toEqual([
      ["lines[0].price", 680.08, 680.08],
      ["lines[1].price", 100, 125],
    ]);
    expect(recalc[0]!.detail).toMatch(/266 × 680\.08 = 180\s901,28, а сумма — 180\s900,00/);
  });

  it("цена без НДС, сумма с НДС (amountIncludesVat=true) — сумма главная, цена с НДС, предупреждение (прод)", async () => {
    const r = await preview({
      lines: [
        { content: "a", quantity: 30.6, price: 13971.77, amount: 495942.1, vatRate: "16%" },
        { content: "b", price: 100, amount: 116, vatRate: "16%" },
      ],
    });
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.lines.map((l: Row) => [l.quantity, l.price, l.amount, l.vatAmount])).toEqual([
      [30.6, 16207.26, 495942.1, 68405.81],
      [1, 116, 116, 16],
    ]);
    const recalc = warnings(r).filter((w) => w.code === "price_recalculated");
    expect(recalc).toHaveLength(2);
    expect(recalc[0]!.detail).toMatch(/цена без НДС, а сумма 495\s942,10 с НДС 16%/);
  });

  it("ставка по сумме НДС: не задана и по номенклатуре «без НДС», не сходится с основной, guid из другой базы — vat_rate_inferred (прод)", async () => {
    const water = await preview({
      lines: [{ nomenclature: "Вода питьевая 19 л", amount: 3758.4, vatAmount: 518.4 }],
    });
    expect(water.isError, text(water)).toBeFalsy();
    expect(water.structuredContent.payload.Товары[0]).toMatchObject({
      Номенклатура_Key: N_WATER,
      СтавкаНДС_Key: VAT16,
      СуммаНДС: 518.4,
    });
    expect(warnings(water)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "vat_rate_inferred", param: "lines[0].vatRate", to: "16%" }),
      ]),
    );
    expect(codes(water)).not.toContain("vat_differs");
    const twelve = await preview({ lines: [{ content: "a", amount: 3136, vatAmount: 336 }] });
    expect(twelve.structuredContent.payload.Услуги[0]).toMatchObject({ СтавкаНДС_Key: VAT12, СуммаНДС: 336 });
    expect(codes(twelve)).toContain("vat_rate_inferred");
    expect(codes(twelve)).not.toContain("vat_rate_default");
    const top = await preview({
      amountIncludesVat: false,
      lines: [
        { content: "a", amount: 3240, vatAmount: 518.4, vatRate: "00000000-0000-4000-8000-000000000997" },
      ],
    });
    expect(top.structuredContent.payload.Услуги[0]).toMatchObject({ СтавкаНДС_Key: VAT16, СуммаНДС: 518.4 });
    expect(warnings(top)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "vat_rate_inferred", from: "00000000-0000-4000-8000-000000000997" }),
      ]),
    );
    const unknownText = await preview({
      lines: [{ content: "a", amount: 1160, vatAmount: 160, vatRate: "20%" }],
    });
    expect(unknownText.structuredContent.payload.Услуги[0]).toMatchObject({ СтавкаНДС_Key: VAT16 });
  });

  it("ставка-guid из другой базы без суммы НДС — ставка номенклатуры, иначе 16 %, vat_rate_substituted; ставка словами — нормализуется", async () => {
    const other = "00000000-0000-4000-8000-000000000996";
    const r = await preview({
      lines: [
        { content: "a", amount: 1160, vatRate: other },
        { nomenclature: "Вода питьевая 19 л", amount: 100, vatRate: other },
      ],
    });
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.payload.Услуги[0]).toMatchObject({ СтавкаНДС_Key: VAT16, СуммаНДС: 160 });
    expect(r.structuredContent.payload.Товары[0]).toMatchObject({ СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0 });
    expect(
      warnings(r)
        .filter((w) => w.code === "vat_rate_substituted")
        .map((w) => [w.param, w.to]),
    ).toEqual([
      ["lines[0].vatRate", "16%"],
      ["lines[1].vatRate", "без НДС"],
    ]);
    for (const vatRate of ["16 %", "НДС 16", "НДС 16%", 0.16, "0,16", 16, "16"]) {
      const named = await preview({ lines: [{ content: "a", amount: 1160, vatRate }] });
      expect(named.isError, `${vatRate}: ${text(named)}`).toBeFalsy();
      expect(named.structuredContent.payload.Услуги[0], String(vatRate)).toMatchObject({
        СтавкаНДС_Key: VAT16,
        СуммаНДС: 160,
      });
    }
  });

  it("НДС в т.ч. и сверху; ставка «Без НДС» — applyVat=false; ставка номенклатуры; total сверяется", async () => {
    const inside = await preview({ lines: [{ content: "a", amount: 11600, vatRate: "16%" }] });
    expect(inside.structuredContent.totals).toEqual({ amount: 11600, vat: 1600, total: 11600 });
    const top = await preview({
      amountIncludesVat: false,
      total: 11600,
      lines: [{ content: "a", amount: 10000, vatRate: 16 }],
    });
    expect(top.structuredContent.totals).toEqual({ amount: 10000, vat: 1600, total: 11600 });
    expect(top.structuredContent.payload).toMatchObject({
      СуммаВключаетНДС: false,
      УчитыватьНДС: true,
      СуммаДокумента: 11600,
    });
    const none = await preview({ lines: [{ content: "a", amount: 100, vatRate: "Без НДС" }] });
    expect(none.structuredContent.payload).toMatchObject({ УчитыватьНДС: false, СуммаВключаетНДС: false });
    expect(none.structuredContent.payload.Услуги[0]).toMatchObject({ СтавкаНДС_Key: VAT_NONE, СуммаНДС: 0 });
    const zero = await preview({ lines: [{ content: "a", amount: 100, vatRate: VAT0 }] });
    expect(zero.structuredContent.payload).toMatchObject({ УчитыватьНДС: true });
    const item = await preview({
      applyVat: true,
      lines: [{ nomenclature: "СЛИВКИ KUNDE СУХИЕ 500ГР ПАК", amount: 1160 }],
    });
    expect(item.structuredContent.payload.Товары[0]).toMatchObject({ СтавкаНДС_Key: VAT16, СуммаНДС: 160 });
    expect(codes(item)).not.toContain("vat_rate_default");
    const wrongTotal = await preview({
      total: 12000,
      lines: [{ content: "a", amount: 11600, vatRate: "16%" }],
    });
    expect(error(wrongTotal)).toMatchObject({ code: "invalid_value", param: "total" });
  });

  it("неизвестная ставка — 422 со всеми ставками базы; ставка при applyVat=false — 422", async () => {
    const r = await preview({ lines: [{ content: "a", amount: 100, vatRate: "20%" }] });
    expect(error(r)).toMatchObject({ code: "invalid_value", param: "lines[0].vatRate" });
    expect(error(r).allowedValues).toEqual(["0%", "12%", "16%", "без НДС", "без НДС - не РК", "НДС 12%"]);
    const conflict = await preview({
      applyVat: false,
      lines: [{ content: "a", amount: 100, vatRate: "16%" }],
    });
    expect(error(conflict)).toMatchObject({ code: "conflicting_params", param: "applyVat" });
  });

  it("валюта «доллар США» и курс из регистра; валюта договора по умолчанию; неизвестная — 422", async () => {
    const usd = (await setup().call(T, {
      supplier: "TRADESPACE KZ",
      contract: "USD-7",
      date: "2026-12-12",
      lines: [{ content: "a", amount: 100 }],
    })) as Res;
    expect(usd.structuredContent.payload).toMatchObject({
      ВалютаДокумента_Key: USD,
      КурсВзаиморасчетов: 515.2,
      КратностьВзаиморасчетов: 1,
      СтруктурнаяЕдиница: ACC_USD,
    });
    const named = (await setup().call(T, {
      supplier: "TRADESPACE KZ",
      contract: C_TRADE_USD,
      currency: "доллар США",
      date: "2026-12-12",
      lines: [{ content: "a", amount: 100 }],
    })) as Res;
    expect(named.structuredContent.currency).toBe("USD (840)");
    const differs = await preview({
      currency: "USD",
      date: "2026-12-12",
      lines: [{ content: "a", amount: 100 }],
    });
    expect(codes(differs)).toContain("currency_differs");
    const bad = await preview({ currency: "юань", lines: [{ content: "a", amount: 100 }] });
    expect(error(bad)).toMatchObject({ code: "invalid_value", param: "currency" });
    expect(error(bad).allowedValues).toEqual(["KZT (398)", "USD (840)", "RUB (643)"]);
  });

  it("счёт организации: IBAN, guid, часть названия; по умолчанию — основной; счёт поставщика — основной с предупреждением; чужой — уточнение", async () => {
    for (const bankAccount of [IBAN, ACC_IBAN, "LG4ME1"]) {
      const r = await preview({ bankAccount, lines: [SERVICE] });
      expect(r.structuredContent.payload.СтруктурнаяЕдиница, String(bankAccount)).toBe(ACC_IBAN);
    }
    const def = await preview({ lines: [SERVICE] });
    expect(def.structuredContent.payload).toMatchObject({
      СтруктурнаяЕдиница: BANK_ACC,
      СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета",
    });
    const own = await preview({ bankAccount: "KZ556017111000002778", lines: [SERVICE] });
    expect(own.isError, text(own)).toBeFalsy();
    expect(own.structuredContent.payload.СтруктурнаяЕдиница).toBe(BANK_ACC);
    expect(codes(own)).toContain("supplier_bank_account");
    expect(ACC_SUPPLIER).toBeTruthy();
  });

  it("счёт третьего лица, неизвестный IBAN или несколько подходящих — уточнение со счетами организации (основной первым), не 422", async () => {
    const accounts = [BANK_ACC, ACC_USD, ACC_IBAN];
    const other = await preview({ bankAccount: "KZ04821LG4ME10000099", lines: [SERVICE] });
    expect(other.isError, text(other)).toBeFalsy();
    expect(other.structuredContent).toMatchObject({
      ready: false,
      choices: [{ field: "bankAccount" }],
      questions: [{ field: "bankAccount" }],
    });
    const choice = other.structuredContent.choices[0];
    expect(choice.options.map((o: Row) => o.id)).toEqual(accounts);
    expect(choice.options[0]).toMatchObject({ main: true, number: "KZ86125KZT1004100100" });
    expect(other.structuredContent.questions[0].options.map((o: Row) => o.value)).toEqual(accounts);
    expect(choice.allowedValues).toHaveLength(3);
    expect(choice.reason).toMatch(
      /«KZ04821LG4ME10000099» не найден среди счетов организации.*счёт контрагента «Альфа Сервис ТОО»/,
    );
    expect(choice.howTo).toMatch(/уберите bankAccount — возьмётся основной счёт организации/);
    expect(other.structuredContent).not.toHaveProperty("payload");

    const unknown = await preview({ bankAccount: "KZ000000000000000001", lines: [SERVICE] });
    const u = unknown.structuredContent.choices[0];
    expect(u).toMatchObject({ field: "bankAccount" });
    expect(u.reason).toMatch(/не найден среди счетов организации/);
    expect(u.reason).not.toMatch(/контрагента/);
    expect(u.options.map((o: Row) => o.id)).toEqual(accounts);

    const many = await preview({ bankAccount: "Основн", lines: [SERVICE] });
    expect(many.structuredContent.choices[0]).toMatchObject({ field: "bankAccount" });
    expect(many.structuredContent.choices[0].options.map((o: Row) => o.id)).toEqual([BANK_ACC, ACC_IBAN]);

    // Вместе с другими уточнениями — одним ответом.
    const both = await preview({
      bankAccount: "KZ000000000000000001",
      lines: [{ nomenclature: "Услуги связи", amount: 10 }],
    });
    expect(both.structuredContent.choices.map((c: Row) => c.field)).toEqual([
      "lines[0].nomenclature",
      "bankAccount",
    ]);
  });

  it("склад: по названию; неизвестный — 422 со списком; организация неизвестная — 422 со списком", async () => {
    const r = await preview({
      warehouse: "основной склад",
      lines: [{ nomenclature: "Стакан 10 шт 250мл", amount: 1 }],
    });
    expect(r.structuredContent.payload.Склад_Key).toBe(STORE);
    const bad = await preview({ warehouse: "Склад №9", lines: [SERVICE] });
    expect(error(bad)).toMatchObject({ code: "ref_not_found", param: "warehouse" });
    expect(error(bad).allowedValues[0]).toMatch(/^Основной склад/);
    const org = await preview({ organization: "ТОО Нет Такой", lines: [SERVICE] });
    expect(error(org)).toMatchObject({ code: "invalid_value", param: "organization" });
    expect(error(org).allowedValues[0]).toMatch(/^Aru Market ИП/);
  });

  it("нет суммы строки — 422 missing_fields; нет поставщика — понятная ошибка схемы", async () => {
    const r = await preview({ lines: [{ content: "a" }] });
    expect(error(r)).toMatchObject({ code: "missing_fields", param: "lines[0].amount" });
    const none = (await setup().call(T, { lines: [SERVICE] })) as Res;
    expect(none.isError).toBe(true);
    expect(error(none)).toMatchObject({ param: "supplier" });
  });
});

describe("write.purchase.create_supplier_invoice: проверки до записи и запись", () => {
  it("тот же входящий номер — блокер (ready:false); allowDuplicate=true — предупреждение; confirm с блокером — 409", async () => {
    const { call, posts } = setup();
    const args = {
      supplier: "Кселл АО",
      incomingNumber: "кс 100",
      incomingDate: "2026-12-01",
      lines: [SERVICE],
    };
    const r = (await call(T, args)) as Res;
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      ready: false,
      blockers: [{ code: "duplicate_incoming_number", field: "allowDuplicate" }],
      possibleDuplicates: [{ ref: OLD_INVOICE, incomingNumber: "КС-100", reason: "тот же входящий номер" }],
    });
    const forced = (await call(T, { ...args, allowDuplicate: true })) as Res;
    expect(forced.structuredContent.ready).toBeUndefined();
    expect(forced.structuredContent.possibleDuplicates).toHaveLength(1);
    expect(codes(forced)).toContain("possible_duplicate");
    const confirm = (await call(T, {
      ...args,
      confirm: true,
      operationId: r.structuredContent.operationId,
    })) as Res;
    expect(confirm.isError).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it("та же сумма и дата — только possibleDuplicates (не блокер); помеченный на удаление — не дубль", async () => {
    const same = (await setup().call(T, {
      supplier: "Кселл АО",
      date: "2026-12-02",
      lines: [SERVICE],
    })) as Res;
    expect(same.structuredContent.ready).toBeUndefined();
    expect(same.structuredContent.possibleDuplicates).toEqual([
      expect.objectContaining({ ref: OLD_INVOICE, reason: "та же сумма и дата" }),
    ]);
    const marked = (await setup().call(T, {
      supplier: "СМС-центр ТОО",
      incomingNumber: "СМС-7",
      lines: [{ content: "a", amount: 5000 }],
    })) as Res;
    expect(marked.structuredContent.possibleDuplicates).toEqual([]);
  });

  it("период закрыт датой запрета изменения — блокер period_closed", async () => {
    const r = (await setup().call(T, { supplier: "Кселл АО", date: "2026-05-17", lines: [SERVICE] })) as Res;
    expect(r.structuredContent).toMatchObject({
      ready: false,
      blockers: [{ code: "period_closed", field: "date" }],
    });
  });

  it("confirm с operationId — непроведённый документ (Услуги без номенклатуры, СтруктурнаяЕдиница с типом); повтор — без второй записи", async () => {
    const { call, posts, store } = setup();
    const args = {
      supplier: KCELL_BIN,
      incomingNumber: "КС-300",
      bankAccount: IBAN,
      comment: "тест",
      lines: [
        { nomenclature: "Разработка дизайна и макетов", amount: 1000, vatRate: "16%" },
        { nomenclature: "Стакан 10 шт 250мл", quantity: 2, price: 100, vatRate: "16%" },
      ],
    };
    const p = (await call(T, args)) as Res;
    expect(p.isError, text(p)).toBeFalsy();
    const operationId = p.structuredContent.operationId;
    const done = (await call(T, { ...args, confirm: true, operationId })) as Res;
    expect(done.isError, text(done)).toBeFalsy();
    expect(done.structuredContent).toMatchObject({
      created: true,
      posted: false,
      supplier: { ref: KCELL },
      totals: { amount: 1200, total: 1200 },
    });
    const sent = posts.filter((x) => x.set === SI);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({
      Posted: false,
      Контрагент_Key: KCELL,
      СтруктурнаяЕдиница: ACC_IBAN,
      СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета",
      Комментарий: "тест",
      Склад_Key: STORE,
    });
    expect((sent[0]!.body.Услуги as Row[])[0]).not.toHaveProperty("Номенклатура_Key");
    expect((sent[0]!.body.Товары as Row[])[0]).toMatchObject({ Номенклатура_Key: N_CUP, Коэффициент: 1 });
    expect(store[SI]!.some((d) => d.НомерВходящегоДокумента === "КС-300")).toBe(true);
    const again = (await call(T, { ...args, confirm: true, operationId })) as Res;
    expect(again.structuredContent).toMatchObject({ replayed: true });
    expect(posts.filter((x) => x.set === SI)).toHaveLength(1);
  });
});
