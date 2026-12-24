import { describe, expect, it } from "vitest";
import { ServerContext } from "../src/context.js";
import {
  ambiguousKeys,
  availability,
  GROUPS,
  getResource,
  legacyEntityAliases,
  resolveResource,
  resourceForEntitySet,
  resourcePath,
  RESOURCES,
} from "../src/core/registry/index.js";
import { apiIndex, describeResource, groupIndex, resolveName } from "../src/core/describe.js";
import { createServer } from "../src/mcp/server.js";
import { ENTITY_ALIASES } from "../src/odata/resource-names.js";
import { KZ_DOCUMENTS } from "../src/tools/write-kz.js";
import { fake1C } from "./support/fake-1c.js";

/**
 * Реестр ресурсов /v1 (этап 2, план §2/§9, DECISIONS #4/#9/#10/#11): каждый объект 1С, который агент использовал на
 * проде (inventory.md, «измерено»), есть в первой волне; имена однозначны; алиасы старых MCP-инструментов — те же.
 */

/** Объект 1С с прода (inventory.md: справочники, документы, регистры, проводки, ЭСФ, зарплата, «Прочее») → ресурс. */
const PROD_OBJECTS: Record<string, string> = {
  // Справочники (27)
  Catalog_Контрагенты: "counterparties",
  Catalog_Номенклатура: "items",
  Catalog_ДоговорыКонтрагентов: "contracts",
  Catalog_СтатьиЗатрат: "cost-items",
  Catalog_БанковскиеСчета: "bank-accounts",
  Catalog_РасходыБудущихПериодов: "deferred-expenses",
  Catalog_ПодразделенияОрганизаций: "departments",
  Catalog_Доходы: "income-items",
  Catalog_ОсновныеСредства: "fixed-assets",
  Catalog_Склады: "warehouses",
  Catalog_ТипыЦенНоменклатуры: "price-types",
  Catalog_НоменклатурныеГруппы: "item-groups",
  Catalog_Кассы: "cash-desks",
  Catalog_СтавкиНДС: "vat-rates",
  Catalog_СтатьиДвиженияДенежныхСредств: "cash-flow-items",
  Catalog_Банки: "banks",
  Catalog_НалогиСборыОтчисления: "taxes",
  Catalog_Пользователи: "users",
  Catalog_Организации: "organizations",
  Catalog_Договоры: "contracts",
  Catalog_Валюты: "currencies",
  Catalog_НДСВидыПоступления: "vat-receipt-kinds",
  Catalog_ДоходыИРасходы: "income-items",
  ChartOfCharacteristicTypes_НДСВидыПоступления: "vat-receipt-kinds",
  ChartOfCharacteristicTypes_ВидыПлатежейВБюджетИФонды: "budget-payment-kinds",
  Catalog_ВидыПлатежейВБюджетИФонды: "budget-payment-kinds",
  Catalog_ВидыПоступленияНДС: "vat-receipt-kinds",
  // Документы (30)
  Document_ПлатежноеПоручениеИсходящее: "payment-orders-outgoing",
  Document_ПоступлениеТоваровУслуг: "purchases",
  Document_СчетНаОплатуПокупателю: "customer-invoices",
  Document_РеализацияТоваровУслуг: "sales",
  Document_СчетНаОплатуПоставщика: "supplier-invoices",
  Document_ПлатежныйОрдерПоступлениеДенежныхСредств: "bank-receipts",
  Document_ОперацияБух: "manual-entries",
  Document_ПриходныйКассовыйОрдер: "cash-receipts",
  Document_ПлатежноеПоручениеВходящее: "payment-orders-incoming",
  Document_РасходныйКассовыйОрдер: "cash-payments",
  Document_ПлатежныйОрдерСписаниеДенежныхСредств: "bank-payments",
  Document_ЗакрытиеМесяца: "month-closing",
  Document_АктСверкиВзаиморасчетов: "reconciliation-acts",
  Document_ОтчетОРозничныхПродажах: "retail-sales-reports",
  Document_СписаниеТоваров: "write-offs",
  Document_ЗаявлениеОВвозеТоваровИУплатеКосвенныхНалогов: "import-declarations",
  Document_КорректировкаДолга: "debt-adjustments",
  Document_ВводНачальныхОстатков: "opening-balances",
  Document_АвансовыйОтчет: "expense-reports",
  Document_Доверенность: "powers-of-attorney",
  Document_РасчетНалоговПриПоступленииАктивовУслуг: "asset-receipt-tax-calculations",
  Document_РегистрацияПрочихДоходовВЦеляхНалогообложения: "other-taxable-income",
  Document_ОтчетКомиссионераОПродажах: "commission-sales-reports",
  Document_КомплектацияНоменклатуры: "kitting",
  Document_ДокументРасчетовСКонтрагентом: "settlement-documents",
  Document_РегистрацияПрочихОперацийПоПриобретеннымТоварамВЦеляхНДС: "other-vat-purchase-operations",
  Document_ТребованиеНакладная: "material-requisitions",
  Document_АктОбОказанииПроизводственныхУслуг: "production-service-acts",
  Document_ГТДИмпорт: "customs-declarations",
  Document_ВозвратТоваровОтПокупателя: "customer-returns",
  // Регистры, проводки, планы счетов
  InformationRegister_КонтактнаяИнформация: "contact-info",
  AccountingRegister_Типовой: "entries",
  ChartOfAccounts_Типовой: "accounts",
  ChartOfAccounts_Налоговый: "tax-accounts",
  // ЭСФ / ЭАВР / СНТ (DECISIONS #4)
  Document_СчетФактураПолученный: "vat-invoices-received",
  Document_ЭСФ: "e-invoices",
  Document_СчетФактураВыданный: "vat-invoices-issued",
  Document_ЭАВР: "service-acts",
  Document_СНТ: "snt",
  Document_ЭлектронныйАктВыполненныхРабот: "service-acts",
  // Зарплата / кадры (17)
  Document_НачислениеЗарплатыРаботникамОрганизаций: "accruals",
  Catalog_СотрудникиОрганизаций: "employees",
  Document_ПриемНаРаботуВОрганизацию: "hirings",
  Document_КадровоеПеремещениеОрганизаций: "transfers",
  Catalog_ФизическиеЛица: "individuals",
  Document_ОтражениеЗарплатыВРеглУчете: "payroll-postings",
  Document_РасчетСНиСО: "social-tax-calculations",
  Document_РасчетУдержанийРаботниковОрганизаций: "deductions",
  Document_СОПеречислениеВФонды: "social-transfers",
  Document_ОПВПеречислениеВФонды: "pension-transfers",
  Document_КомандировкиОрганизаций: "business-trips",
  Document_УвольнениеИзОрганизаций: "dismissals",
  Catalog_ДолжностиОрганизаций: "positions",
  ChartOfCalculationTypes_ОсновныеНачисленияОрганизаций: "accrual-types",
  Document_ПеречислениеВФонды: "fund-transfers",
  Catalog_Сотрудники: "employees",
  InformationRegister_ПлановыеНачисленияРаботниковОрганизаций: "planned-accruals",
  // «Прочее»: имена без префикса класса
  СчетНаОплатуПокупателю: "customer-invoices",
  РеализацияТоваровУслуг: "sales",
  ДоговорыКонтрагентов: "contracts",
};

/** Отчёты и сервисные инструменты с прода, которые есть в репозитории: каждый обслуживает какой-то ресурс. */
const PROD_TOOLS = [
  "read.accounting.get_account_turnover",
  "read.accounting.get_document_postings",
  "read.accounting.get_account",
  "read.accounting.get_chart_of_accounts",
  "read.counterparty.get_customer_history",
  "read.counterparty.get_supplier_history",
  "read.analytics.get_inventory",
  "read.analytics.get_sales_breakdown",
  "read.analytics.get_payments_breakdown",
  "read.analytics.get_purchases_breakdown",
  "read.analytics.get_debtors",
  "read.payroll.check_month",
  "read.payroll.get_fund_debts",
  "read.payroll.get_salary_debts",
  "read.payroll.get_accruals",
  "read.payroll.get_vacations",
  "read.currency.get_rates",
  "read.document.print_invoice",
  "write.counterparty.quick_reconciliation",
  "write.accounting.set_operation_entries",
  "write.counterparty.create_bank_account",
  "write.sales.quick_invoice",
  "write.sales.quick_sale",
  "write.purchase.create_services_receipt",
];

describe("реестр ресурсов /v1", () => {
  it("имена уникальны, любой ключ поиска (имя, путь, 1С, алиас, название) ведёт к одному ресурсу", () => {
    expect(new Set(RESOURCES.map((r) => r.name)).size).toBe(RESOURCES.length);
    expect(ambiguousKeys()).toEqual([]);
  });

  it("все 11 групп плана, у каждой есть ресурсы", () => {
    expect(GROUPS.map((g) => g.name)).toEqual([
      "catalogs",
      "documents",
      "registers/accumulation",
      "registers/information",
      "accounting",
      "reports",
      "e-docs",
      "payroll",
      "workflows",
      "operations",
      "system",
    ]);
    for (const g of GROUPS)
      expect(
        RESOURCES.some((r) => r.group === g.name),
        g.name,
      ).toBe(true);
  });

  it.each(Object.entries(PROD_OBJECTS))("объект прода %s → ресурс первой волны %s", (onec, name) => {
    const hit = resolveResource(onec, { allowFuzzy: false });
    expect(hit?.resource.name).toBe(name);
    expect(hit!.resource.wave).toBe(1);
  });

  it("пути e-docs по DECISIONS #4, проводки и счета — в accounting, операции — /v1/operations", () => {
    const path = (n: string) => resourcePath(getResource(n)!);
    expect(path("e-invoices")).toBe("/v1/e-docs/e-invoices");
    expect(path("service-acts")).toBe("/v1/e-docs/service-acts");
    expect(path("snt")).toBe("/v1/e-docs/snt");
    expect(path("entries")).toBe("/v1/accounting/entries");
    expect(path("tax-accounts")).toBe("/v1/accounting/tax-accounts");
    expect(path("contact-info")).toBe("/v1/registers/information/contact-info");
    expect(path("stock")).toBe("/v1/registers/accumulation/stock");
    expect(path("operations")).toBe("/v1/operations");
    expect(path("health")).toBe("/v1/system/health");
  });

  it("DECISIONS #10: ресурсы со 100 % ошибок остаются в первой волне с признаком «часто не опубликован» (424)", () => {
    for (const name of [
      "vat-receipt-kinds",
      "budget-payment-kinds",
      "commission-sales-reports",
      "fund-transfers",
    ]) {
      const r = getResource(name)!;
      expect(r.wave, name).toBe(1);
      expect(r.oftenUnpublished, name).toBe(true);
      expect(availability(r, new Set())).toBe("not_published");
    }
  });

  it("PLAN2 PR 8: в реестре нет planned — вторая волна уровня B читается (200 или 424), только чтение", async () => {
    expect(RESOURCES.filter((r) => r.wave === 2).map((r) => r.name)).toEqual([]);
    expect(apiIndex().groups.every((g) => g.planned === 0)).toBe(true);
    for (const name of [
      "processing-services-sales",
      "routine-operations",
      "activity-kinds",
      "virtual-warehouse-docs",
      "stock",
      "salary-returns",
    ]) {
      const r = getResource(name)!;
      expect(availability(r, new Set(r.onecNames)), name).toBe("published");
      expect(availability(r, new Set()), name).toBe("not_published");
    }
    const docs = await groupIndex("documents");
    expect(docs.resources.find((r) => r.name === "processing-services-sales")).toMatchObject({
      wave: 1,
      status: "published",
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    });
    expect(apiIndex().groups.find((g) => g.name === "documents")).toMatchObject({ path: "/v1/documents" });
    // Уровень B: классификаторы, расчёты 1С и ЭДВС — list/get без действий и с причиной «только чтение»; регистры — list.
    const levelB = [
      ...[
        "virtual-warehouses",
        "tax-accounting-kinds",
        "contact-info-kinds",
        "origin-sources",
        "excise-rates",
        "cash-movements",
      ],
      "routine-operations",
      "virtual-warehouse-docs",
      "ipn-opv-tax-deductions",
      "single-payment-calculations",
      "penalty-calculations",
    ];
    expect(levelB).toHaveLength(11);
    for (const name of levelB) {
      const r = getResource(name)!;
      expect(r.methods, name).toEqual(["list", "get"]);
      expect(r.actions, name).toEqual([]);
      expect(r.readOnlyNote, name).toMatch(/только чтение/i);
    }
    const registers = [
      "item-accounts",
      "item-gsvs-details",
      "stock",
      "stock-by-organization",
      "virtual-stock",
      "vat",
      "vat-refundable",
      "employee-settlements",
      "ipn",
      "opv",
      "opvr",
      "oppv",
      "so",
      "vosms",
      "oosms",
      "ep",
      "ep-income",
    ];
    for (const name of registers) expect(getResource(name)!.methods, name).toEqual(["list"]);
    // Расчёты 1С — только чтение навсегда (DECISIONS #1): пометка и расчётные части.
    for (const name of [
      "single-payment-calculations",
      "penalty-calculations",
      "routine-operations",
      "ipn-opv-tax-deductions",
    ])
      expect(getResource(name)!.readOnlyNote, name).toMatch(/^Только чтение: расчёт 1С/);
    expect(getResource("single-payment-calculations")!.calculatedTables).toEqual([
      "ИсчисленныйЕП",
      "Удержания",
    ]);
    expect(getResource("penalty-calculations")!.calculatedTables).toEqual(["ИсчислениеПени"]);
    expect(getResource("virtual-warehouse-docs")!.useInstead).toBe("/v1/workflows/kitting-edvs");
    expect(getResource("stock")!.filters.map((f) => f.name)).toEqual(
      expect.arrayContaining(["item", "warehouse", "recorder", "organization"]),
    );
  });

  it("всё, что пишет create_document, пишется и через REST; закрыты только расчёты 1С и ЭДВС", () => {
    const closed = new Set([
      "Document_РасчетЕдиногоПлатежа",
      "Document_РасчетПениОПВиСО",
      "Document_УдержаниеИПНиОПВНУ",
      "Document_ЭлектронныйДокументВС",
    ]);
    for (const set of KZ_DOCUMENTS) {
      const r = resourceForEntitySet(set);
      expect(r, set).toBeDefined();
      const writes = ["create", "patch", "delete"].filter((m) =>
        (r!.methods as readonly string[]).includes(m),
      );
      if (closed.has(set)) {
        expect(writes, set).toEqual([]);
        expect(r!.readOnlyNote, set).toMatch(/только чтение/i);
      } else if (r!.createPreviewOnly) expect(r!.useInstead, set).toBeTruthy();
      else {
        expect(writes, set).toEqual(["create", "patch", "delete"]);
        expect(
          r!.actions.map((a) => a.name),
          set,
        ).toEqual(expect.arrayContaining(["post", "unpost", "restore"]));
        expect(r!.readOnlyNote, set).toBeUndefined();
      }
    }
    // Карточки, которые создаёт create_entity или сам бухгалтер, можно поправить и пометить на удаление.
    for (const name of [
      ...["employees", "positions", "reflection-methods", "individuals", "warehouses", "departments"],
      ...["cost-items", "cash-flow-items", "fixed-assets", "price-types", "item-groups", "units", "banks"],
      ...["activity-kinds", "biological-assets", "construction-objects", "deferred-income", "storage-places"],
      ...["other-payment-kinds", "ipn-deductions"],
    ]) {
      const r = getResource(name)!;
      expect(r.methods, name).toEqual(expect.arrayContaining(["patch", "delete"]));
      expect(
        r.actions.map((a) => a.name),
        name,
      ).toContain("restore");
    }
    // Документ закрыт для записи только с причиной.
    for (const r of RESOURCES.filter((x) => x.kind === "document" && !x.methods.includes("create")))
      expect(r.readOnlyNote, r.name).toBeTruthy();
  });

  it("PLAN2 PR 6–7 (DECISIONS2 #7): уровень A — первая волна, чтение и запись, фильтры и табличные части", () => {
    const docs = [
      "goods-transfers",
      "goods-surplus",
      "inventory-counts",
      "supplier-returns",
      "additional-costs",
      "fixed-asset-acceptance",
      "fixed-asset-disposal",
      "intangible-receipts",
      "intangible-acceptance",
      "price-settings",
    ];
    const catalogs = [
      "intangible-assets",
      "countries",
      "customs-numbers",
      "packages",
      "item-gsvs",
      "securities",
    ];
    for (const name of [...docs, ...catalogs]) {
      const r = getResource(name)!;
      expect(r.wave, name).toBe(1);
      expect(availability(r, new Set(r.onecNames)), name).toBe("published");
      expect(availability(r, new Set()), name).toBe("not_published");
    }
    // Запись (PLAN2 PR 7): документы — как первая волна (черновик, PUT/PATCH, пометка, post/unpost/restore),
    // справочники — без PUT; правила «что API не считает» — у каждого документа.
    for (const name of docs) {
      const r = getResource(name)!;
      expect(r.methods, name).toEqual(["list", "get", "create", "replace", "patch", "delete"]);
      expect(
        r.actions.map((a) => a.name),
        name,
      ).toEqual(["post", "unpost", "copy", "restore"]);
      expect(r.writeNotes?.length, name).toBeGreaterThan(0);
    }
    for (const name of catalogs) {
      const r = getResource(name)!;
      expect(r.methods, name).toEqual(["list", "get", "create", "patch", "delete"]);
      expect(
        r.actions.map((a) => a.name),
        name,
      ).toContain("restore");
    }
    expect(getResource("securities")).toMatchObject({
      uniqueName: true,
      tools: ["write.catalog.create_security"],
    });
    for (const name of docs) expect(getResource(name)!.group, name).toBe("documents");
    for (const name of catalogs) expect(getResource(name)!.group, name).toBe("catalogs");
    const filters = (name: string) => getResource(name)!.filters.map((f) => f.name);
    expect(filters("goods-transfers")).toEqual(
      expect.arrayContaining(["warehouse", "targetWarehouse", "item"]),
    );
    expect(filters("inventory-counts")).toEqual(
      expect.arrayContaining(["warehouse", "operationKind", "item"]),
    );
    expect(filters("fixed-asset-disposal")).toContain("fixedAsset");
    expect(filters("intangible-acceptance")).toContain("intangibleAsset");
    expect(filters("price-settings")).toEqual(expect.arrayContaining(["priceType", "item"]));
    const item = getResource("goods-transfers")!.filters.find((f) => f.name === "item")!;
    expect(item).toMatchObject({ rows: ["Товары", "Услуги"], onec: ["Номенклатура_Key"], ref: "items" });
    expect(getResource("fixed-asset-acceptance")!.tables).toEqual(["ОС"]);
    expect(resolveResource("Document_ПеремещениеТоваров")?.resource.name).toBe("goods-transfers");
    expect(resolveResource("Catalog_НомераГТД")?.resource.name).toBe("customs-numbers");
  });

  it("DECISIONS #11: корректировка долга — чтение и предпросмотр создания, вместо — manual-entries", () => {
    const r = getResource("debt-adjustments")!;
    expect(r.createPreviewOnly).toBe(true);
    expect(r.methods).not.toContain("patch");
    expect(r.methods).not.toContain("delete");
    expect(r.useInstead).toBe("/v1/documents/manual-entries");
  });

  it("регистры, проводки, планы счетов и отчёты — только чтение; расчёт зарплаты — вне коннектора", () => {
    for (const r of RESOURCES.filter((x) =>
      [
        "accumulation-register",
        "information-register",
        "chart-of-accounts",
        "accounting-entries",
        "report",
      ].includes(x.kind),
    ))
      expect(
        r.methods.filter((m) => m !== "list" && m !== "get"),
        r.name,
      ).toEqual([]);
    for (const name of ["accruals", "deductions", "social-tax-calculations", "payroll-postings"]) {
      const calc = getResource(name)!.actions.find((a) => a.name === "calculate");
      expect(calc?.via, name).toBe("external:onec-calc");
      expect(getResource(name)!.calculatedTables?.length, name).toBeGreaterThan(0);
    }
  });

  it("у каждого ресурса фильтры однозначны: синоним не ведёт к двум фильтрам, сортировка по умолчанию — из whitelist", () => {
    for (const r of RESOURCES) {
      const names = r.filters.map((f) => f.name.toLowerCase());
      expect(new Set(names).size, r.name).toBe(names.length);
      const owner = new Map<string, string>();
      for (const f of r.filters)
        for (const a of [f.name, ...f.aliases]) {
          const key = a.toLowerCase().replace(/ё/g, "е");
          const prev = owner.get(key);
          if (prev && prev !== f.name && r.filters.some((x) => x.name.toLowerCase() === key) === false)
            throw new Error(`${r.name}: синоним «${a}» у фильтров ${prev} и ${f.name}`);
          if (!prev) owner.set(key, f.name);
        }
      if (r.defaultSort)
        for (const s of r.defaultSort.split(","))
          expect(
            r.sorts.map((x) => x.name),
            `${r.name}: ${s}`,
          ).toContain(s.replace(/^-/, ""));
    }
  });

  it("общие поля DECISIONS #5 у документов и справочников", () => {
    const doc = getResource("sales")!.fields.map((f) => f.name);
    for (const f of [
      "id",
      "number",
      "date",
      "organization",
      "counterparty",
      "contract",
      "amount",
      "currency",
      "vat",
      "posted",
      "deleted",
    ])
      expect(doc).toContain(f);
    const contracts = getResource("contracts")!.fields;
    expect(contracts.find((f) => f.name === "number")?.onec).toEqual(["НомерДоговора"]);
    expect(contracts.find((f) => f.name === "date")?.onec).toEqual(["ДатаДоговора"]);
  });

  it("инструменты прода из репозитория обслуживают ресурсы, а все инструменты реестра существуют в MCP", () => {
    const tools = new Set(
      Object.keys(
        (createServer(ServerContext.forConnection(fake1C().conn)) as unknown as { _registeredTools: object })
          ._registeredTools,
      ),
    );
    const referenced = new Set(
      RESOURCES.flatMap((r) => [...(r.tools ?? []), ...r.actions.map((a) => a.via.replace(/^tool:/, ""))]),
    );
    for (const t of PROD_TOOLS) expect(referenced.has(t), t).toBe(true);
    // Отчёт Казахстана зарегистрирован только во внутреннем вызывающем REST.
    referenced.delete("read.analytics.get_taxes_paid");
    for (const t of referenced) if (/^(read|write)\./.test(t)) expect(tools.has(t), t).toBe(true);
  });

  it("алиасы EntitySet старых MCP-инструментов строятся из реестра и совпадают с этапом 1", () => {
    const stage1 = {
      Catalog_ДоговорыКонтрагентов: [
        "Catalog_Договоры",
        "Catalog_ДоговорКонтрагента",
        "Document_ДоговорКонтрагента",
      ],
      Catalog_СотрудникиОрганизаций: ["Catalog_Сотрудники", "Catalog_СотрудникиОрганизации"],
      Catalog_ТипыЦенНоменклатуры: ["Catalog_ТипыЦен", "Catalog_ТиповЦенНоменклатуры"],
      Catalog_Доходы: ["Catalog_ДоходыИРасходы", "Catalog_СтатьиДоходов"],
      ChartOfCharacteristicTypes_НДСВидыПоступления: [
        "Catalog_НДСВидыПоступления",
        "Catalog_ВидыПоступленияНДС",
      ],
      ChartOfCharacteristicTypes_ВидыПлатежейВБюджетИФонды: ["Catalog_ВидыПлатежейВБюджетИФонды"],
      Catalog_ВидыПлатежейВБюджетИФонды: ["ChartOfCharacteristicTypes_ВидыПлатежейВБюджетИФонды"],
      Document_СчетНаОплатуПокупателю: ["Document_СчетНаОплатуПокупателя", "Document_СчетПокупателю"],
      Document_РеализацияТоваровУслуг: ["Document_РеализацияТоваровИУслуг"],
      Document_ЗаявлениеОВвозеТоваровИУплатеКосвенныхНалогов: [
        "Document_ЗаявлениеОВвозе",
        "Document_ЗаявлениеОВвозеТоваров",
        "Document_ЗаявлениеОВвозеТоваровИУплатеНДС",
      ],
      Document_ПоступлениеТоваровУслуг: ["Document_ПоступлениеТоваровИУслуг"],
      Document_ЭлектронныйАктВыполненныхРабот: ["Document_ЭАВР"],
      InformationRegister_ОтветственныеЛицаОрганизаций: ["InformationRegister_ОтветственныеЛицаОрганизации"],
      InformationRegister_ОтветственныеЛицаОрганизации: ["InformationRegister_ОтветственныеЛицаОрганизаций"],
    };
    expect(legacyEntityAliases()).toEqual(stage1);
    expect(ENTITY_ALIASES).toEqual(stage1);
  });
});

describe("/v1/resolve и /v1/schema из реестра", () => {
  it.each([
    ["Document_СчетНаОплатуПокупателя", "customer-invoices", "alias"],
    ["СчетНаОплатуПокупателя", "customer-invoices", "alias"],
    ["Платёжное поручение исходящее", "payment-orders-outgoing", "onec"],
    ["Счёт-фактура выданный", "vat-invoices-issued", "title"],
    ["Document_ПлатёжноеПоручениеИсходящее", "payment-orders-outgoing", "onec"],
    ["documents/sales", "sales", "path"],
    ["/v1/e-docs/snt", "snt", "path"],
    ["counterparties", "counterparties", "name"],
    ["advance-reports", "expense-reports", "alias"],
    ["avansovye-otchety", "expense-reports", "alias"],
    ["import-statements", "import-declarations", "alias"],
    ["goods-import-applications", "import-declarations", "alias"],
    ["Document_ЗаявлениеОВвозе", "import-declarations", "alias"],
    ["Catalog_Контрагентыы", "counterparties", "fuzzy"],
  ])("%s → %s (%s)", (name, resource, match) => {
    expect(resolveName(name)).toMatchObject({ resource, match });
  });

  it("неизвестное имя — 404 resource_unknown с кандидатами", () => {
    expect(() => resolveName("Document_НесуществующийДокумент")).toThrow(
      expect.objectContaining({
        problem: expect.objectContaining({ code: "resource_unknown", status: 404 }),
      }),
    );
  });

  it("схема без подключения — общие поля, фильтры с синонимами, сортировки, действия", async () => {
    const s = await describeResource("sales");
    expect(s.path).toBe("/v1/documents/sales");
    expect(s.fields.map((f) => f.name)).toContain("counterparty");
    expect(s.filters.find((f) => f.name === "counterparty")?.aliases).toContain("counterpartyRef");
    expect(s.sorts).toEqual(["date", "number", "amount"]);
    expect(s.actions.map((a) => a.name)).toEqual(
      expect.arrayContaining(["post", "unpost", "restore", "copy"]),
    );
    expect(s.printForms).toEqual(["invoice-waybill", "service-act"]);
  });

  it("схема с подключением — реквизиты этой базы в attributes, общие поля — с именами 1С", async () => {
    const f = fake1C();
    const s = await describeResource("counterparties", f.conn);
    expect(s.entitySet).toBe("Catalog_Контрагенты");
    expect(s.fields.find((x) => x.name === "bin")).toMatchObject({
      onecName: "ИдентификационныйКодЛичности",
    });
    expect(s.attributes.map((a) => a.name)).toContain("НаименованиеПолное");
    expect(s.status).toBe("published");
  });
});
