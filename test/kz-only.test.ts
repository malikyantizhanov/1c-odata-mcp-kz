import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/mcp/server.js";
import { ServerContext } from "../src/context.js";
import { sharedToolFilter, writeToolsFrom } from "../src/http.js";
import { KZ_WRITE_TOOLS } from "../src/tools/write-kz.js";
import { baseStore, BUYER, fake1C, id, KZT, ORG, SERVICE } from "./support/fake-1c.js";

const removed = [
  "read.analytics.get_taxes_paid",
  "write.document.add_document_line",
  "write.document.remove_document_line",
  ...[
    "create_payment",
    "create_payout_order",
    "create_bank_writeoff",
    "create_cash_receipt",
    "create_cash_payment",
  ].map((n) => "write.money." + n),
  // write.purchase.create_supplier_invoice снова есть (счёт поставщика одним вызовом, REST supplier-invoice) — не в списке.
  ...["create_purchase", "create_received_invoice"].map((n) => "write.purchase." + n),
  ...["create_act", "create_services_act", "create_issued_invoice", "create_shipment"].map(
    (n) => "write.sales." + n,
  ),
  ...[
    "create_transfer",
    "create_inventory",
    "create_surplus",
    "create_writeoff",
    "create_return_from_customer",
    "create_return_to_supplier",
  ].map((n) => "write.warehouse." + n),
];

describe("Реестр БК Казахстана", () => {
  it("устаревшие имена отсутствуют в SDK и обоих методах шлюза", async () => {
    const f = fake1C();
    const server = createServer(ServerContext.forConnection(f.conn));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "kz-only", version: "1" });
    await server.connect(a);
    await client.connect(b);
    try {
      const { tools } = await client.listTools();
      const direct = tools.map((t) => t.name).sort();
      const listed = await client.callTool({ name: "meta.list_tools", arguments: { includeSchema: false } });
      const gateway = listed.structuredContent?.tools as { name: string }[];
      expect(gateway.map((t) => t.name).sort()).toEqual(direct);
      expect(direct.filter((n) => n.startsWith("write."))).toEqual([...KZ_WRITE_TOOLS].sort());
      expect(tools.filter((t) => t.name.startsWith("read."))).toHaveLength(57);
      for (const name of removed) {
        expect(direct).not.toContain(name);
        const denied = await client.callTool({
          name: "meta.call_tool",
          arguments: { name, arguments: { confirm: true } },
        });
        expect(denied.isError, name).toBe(true);
      }
      expect(f.posts).toHaveLength(0);
      expect(f.patches).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("устаревшая настройка HTTP не публикует удалённые операции", () => {
    const allowed = writeToolsFrom({ ODATA_HTTP_WRITE_TOOLS: removed.join(",") });
    expect(allowed.size).toBe(0);
    expect(sharedToolFilter("write.operation.status", allowed)).toBe(false);
    const mixed = writeToolsFrom({ ODATA_HTTP_WRITE_TOOLS: removed.join(",") + ",write.sales.quick_sale" });
    expect([...mixed]).toEqual(["write.sales.quick_sale"]);
    expect(sharedToolFilter("write.sales.create_shipment", new Set(removed))).toBe(false);
  });

  it("неизвестный профиль оставляет диагностику и не исполняет операции", async () => {
    const f = fake1C({
      store: {
        Catalog_Контрагенты: [{ Ref_Key: BUYER, Description: "Компания", ИНН: "1234567890" }],
        ChartOfAccounts_Хозрасчетный: [],
      },
    });
    const metadata = await f.conn.getMetadata();
    expect(metadata.entities.has("ChartOfAccounts_Типовой")).toBe(false);
    for (const tool of ["read.system.capabilities", "read.system.health_check"]) {
      const r = await f.call(tool, {});
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      expect(r.structuredContent?.write).toMatchObject({
        writeStatus: "disabled",
        reason: "unsupported_profile",
      });
      if (tool === "read.system.capabilities") {
        expect(r.structuredContent).toMatchObject({ profile: "unsupported", writePolicy: "disabled" });
        expect(r.structuredContent).not.toHaveProperty("kazakhstanWrites");
      }
    }
    const read = await f.call("read.counterparty.find_counterparty", { query: "Компания" });
    expect(read.isError).toBe(true);
    const write = await f.call("write.entity.update_entity", {
      entitySet: "Catalog_Контрагенты",
      ref: BUYER,
      fields: { Description: "Изменено" },
      confirm: true,
    });
    expect(write.isError).toBe(true);
    expect(f.patches).toHaveLength(0);
    expect(f.posts).toHaveLength(0);
    expect(f.gets).toHaveLength(0);
  });

  it.each([
    ["write.counterparty.create_counterparty", { name: "ТОО Тест", kpp: "123" }],
    ["write.counterparty.update_counterparty", { ref: BUYER, name: "ТОО Тест", ogrn: "123" }],
    ["write.catalog.create_contract", { counterpartyRef: BUYER, kind: "СПокупателем", headName: "ABC" }],
    [
      "write.document.update_document_lines",
      {
        ref: id(15),
        entitySet: "Document_РеализацияТоваровУслуг",
        analytics: [{ lineNumber: 1, costArticle: "104" }],
        lines: [{}],
      },
    ],
  ] as const)("отклоняет устаревшие поля до показа неполного плана — %s", async (name, args) => {
    const f = fake1C();
    const r = await f.call("meta.call_tool", { name, arguments: args });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toMatch(/unrecognized|неизвестн/i);
    expect(f.gets).toHaveLength(0);
    expect(f.posts).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
  });

  it.each(["без НДС", "БезНДС", "НДС0", "НДС16", "НДС20", "НДС22"])(
    "ставка %s проверяется до записи",
    async (vatRate) => {
      const store = baseStore();
      store.Catalog_СтавкиНДС!.push({ Ref_Key: id(189), Description: "0%", DeletionMark: false });
      const f = fake1C({ store });
      const result = await f.call("meta.call_tool", {
        name: "write.sales.create_invoice",
        arguments: {
          counterpartyRef: BUYER,
          lines: [{ nomenclatureRef: SERVICE, quantity: 1, price: 116, vatRate }],
        },
      });
      if (["НДС20", "НДС22"].includes(vatRate)) {
        expect(result.isError).toBe(true);
        expect(f.gets).toHaveLength(0);
      } else {
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
        expect(result.structuredContent?.payload).toMatchObject({
          ВалютаДокумента_Key: KZT,
          Услуги: [{ СуммаНДС: vatRate === "НДС16" ? 16 : 0 }],
        });
      }
      expect(f.posts).toHaveLength(0);
    },
  );
});

it("связанные реквизиты организации и БИК берутся из справочников Казахстана", async () => {
  const store = baseStore();
  const activity = id(20),
    person = id(21);
  Object.assign(store.Catalog_Организации![0]!, {
    ОсновнойВидДеятельности_Key: activity,
    НалоговыйКомитет_Key: BUYER,
    ИндивидуальныйПредприниматель_Key: person,
  });
  Object.assign(store.Catalog_Банки![0]!, { Code: "00001", БИК: "TESTKZKX" });
  Object.assign(store.Catalog_Контрагенты![0]!, {
    КодОрганаГосударственныхДоходов: "9876",
    Description: "Комитет",
  });
  store.Catalog_ВидыДеятельности = [{ Ref_Key: activity, КодОКЭД: "62011", Description: "Разработка" }];
  store.Catalog_ФизическиеЛица = [{ Ref_Key: person, Description: "Предприниматель" }];
  store.InformationRegister_КонтактнаяИнформация = [
    { Объект: ORG, Объект_Type: "StandardODATA.Catalog_Организации", Тип: "Адрес", Представление: "Офис" },
    {
      Объект: ORG,
      Объект_Type: "StandardODATA.Catalog_Контрагенты",
      Тип: "Адрес",
      Представление: "Другой адрес",
    },
  ];
  const f = fake1C({ store, honorSelect: true });
  const result = await f.call("read.organization.get_organization_card", {});
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    inn: "123123123123",
    legalType: "ФизЛицо",
    bankAccount: { bank: { bik: "TESTKZKX" } },
    oked: { code: "62011", name: "Разработка" },
    taxAuthority: { code: "9876", name: "Комитет" },
    director: { fullName: "Предприниматель" },
    contacts: [{ kind: "Адрес", value: "Офис" }],
  });
  for (const legacy of ["okved", "kpp", "ogrn"]) expect(result.structuredContent).not.toHaveProperty(legacy);
});

it("при повторном БИК и при удалённом банке счёт нельзя привязать к произвольной записи", async () => {
  const store = baseStore();
  const bank = { ...store.Catalog_Банки![0], БИК: "TESTKZKX", IsFolder: false, DeletionMark: false };
  store.Catalog_Банки = [bank, { ...bank, Ref_Key: id(19) }];
  const f = fake1C({ store });
  const call = () =>
    f.call("write.counterparty.create_bank_account", {
      ownerRef: BUYER,
      accountNumber: "KZ000000000000000000",
      bik: "TESTKZKX",
    });
  expect((await call()).isError).toBe(true);
  for (const row of store.Catalog_Банки) row.DeletionMark = true;
  expect((await call()).isError).toBe(true);
  store.Catalog_Банки[0]!.DeletionMark = false;
  expect((await call()).structuredContent?.payload).toMatchObject({
    Банк_Key: bank.Ref_Key,
    ВалютаДенежныхСредств_Key: KZT,
  });
  expect(f.posts).toHaveLength(0);
});
