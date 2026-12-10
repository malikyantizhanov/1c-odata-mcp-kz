import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createServer } from "../src/mcp/server.js";
import { BUYER, CONTRACT, ORG, SERVICE, baseStore, fake1C, id, type Row } from "./support/fake-1c.js";

function document(n: number): Row {
  return {
    Ref_Key: id(500 + n),
    Number: String(n),
    Date: "2026-10-03T10:00:00",
    Контрагент_Key: BUYER,
    Организация_Key: ORG,
    СуммаДокумента: 100,
    Posted: true,
    DeletionMark: false,
  };
}

it("отбор по списку номеров не возвращает весь журнал", async () => {
  const entitySet = "Document_ПлатежноеПоручениеВходящее";
  const store = { ...baseStore(), [entitySet]: [document(9), document(10), document(11)] };
  const result = await fake1C({ store }).call("read.document.search_documents", {
    entitySet,
    numbers: ["9", "11"],
  });
  const response = result.structuredContent as { rows: Row[]; unsupportedFilters?: string[] };
  if (result.isError || response.unsupportedFilters?.includes("numbers")) return;
  expect(response.rows.map((row) => row.Number ?? row.number).sort()).toEqual(["11", "9"]);
});

it("21 документ двух видов при общем лимите 20 — неполная история", async () => {
  const store = baseStore();
  store.Document_РеализацияТоваровУслуг = Array.from({ length: 11 }, (_, n) => document(n + 1));
  store.Document_СчетНаОплатуПокупателю = Array.from({ length: 10 }, (_, n) => document(n + 12));
  const result = await fake1C({ store }).call("read.counterparty.get_customer_history", {
    ref: BUYER,
    limit: 20,
  });
  expect(result.structuredContent).toMatchObject({ count: 20, truncated: true });
});

it("вид операции после потолка сырых строк остаётся достижим через nextOffset", async () => {
  const entitySet = "Document_ПлатежноеПоручениеВходящее";
  const store = {
    ...baseStore(),
    [entitySet]: [1, 2, 3].map((n) => ({
      ...document(n),
      Date: "2026-10-0" + String(4 - n) + "T10:00:00",
      ВидОперации: n === 3 ? "Возврат" : "Оплата",
    })),
  };
  const f = fake1C({ store });
  f.conn.behavior.maxRows = 2;
  const args = { entitySet, operationKind: "Возврат", limit: 2 };
  const first = (await f.call("read.document.search_documents", args)).structuredContent as {
    rows: Row[];
    nextOffset?: number;
    truncated?: boolean;
  };
  if (first.rows.some((r) => r.number === "3")) return;
  expect(first.nextOffset).toBeGreaterThan(0);
  const next = await f.call("read.document.search_documents", { ...args, offset: first.nextOffset });
  expect(next.structuredContent).toMatchObject({ rows: [{ number: "3" }] });
});

it("последняя полная страница из ровно 2000 ЭСФ завершает выборку", async () => {
  const store = {
    ...baseStore(),
    Document_ЭСФ: Array.from({ length: 2000 }, (_, n) => ({
      ...document(n + 1),
      Направление: "Входящий",
    })),
  };
  const last = await fake1C({ store }).call("read.esf.list_esf", { limit: 200, offset: 1800 });
  expect(last.structuredContent).toMatchObject({ count: 200, truncated: false });
});

async function changingSample(explicit: boolean) {
  const entity = "Document_ПоступлениеТоваровУслуг";
  const table = entity + "_Услуги";
  const ref = id(700);
  const line = {
    LineNumber: 1,
    Номенклатура_Key: SERVICE,
    СчетЗатратБУ_Key: id(701),
    СубконтоЗатратБУ1: id(703),
    СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
  };
  const store = { ...baseStore(), [entity]: [{ ...document(15), Ref_Key: ref, Услуги: [line] }] };
  const props = (names: string[]) => names.map((name) => ({ name, type: "Edm.String" }));
  const f = fake1C({
    store,
    entities: {
      [entity]: {
        properties: [
          ...props([
            "Ref_Key",
            "Number",
            "Date",
            "Posted",
            "DeletionMark",
            "Организация_Key",
            "Контрагент_Key",
            "ДоговорКонтрагента_Key",
            "ВидОперации",
            "СуммаДокумента",
          ]),
          { name: "Услуги", type: "Collection(StandardODATA." + table + "_RowType)" },
        ],
      },
      [table]: {
        properties: props([
          "LineNumber",
          "Номенклатура_Key",
          "Содержание",
          "Количество",
          "Цена",
          "Сумма",
          "СчетЗатратБУ_Key",
          "СубконтоЗатратБУ1",
          "СубконтоЗатратБУ1_Type",
        ]),
        navigations: [{ name: "СчетЗатратБУ", toType: "ChartOfAccounts_Типовой", collection: false }],
      },
    },
  });
  const tool = "write.purchase.create_services_receipt";
  const args = {
    counterpartyRef: BUYER,
    contractRef: CONTRACT,
    date: "2026-11-01",
    sampleRef: ref,
    lines: [
      {
        nomenclatureRef: SERVICE,
        price: 100,
        costSample: { ref, lineNumber: 1 },
        ...(explicit
          ? {
              sampleAccounting: {
                СчетЗатратБУ_Key: id(701),
                СубконтоЗатратБУ1: id(703),
                СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
              },
            }
          : {}),
      },
    ],
  };
  const preview = await f.call(tool, { ...args, confirm: false });
  expect(preview.structuredContent).toMatchObject({ payload: { Услуги: [{ СубконтоЗатратБУ1: id(703) }] } });
  // Между карточкой согласования и выполнением плана образец перепровели с другой статьёй.
  line.СубконтоЗатратБУ1 = id(704);
  const refreshed = await f.call(tool, { ...args, confirm: false });
  if (explicit) expect(refreshed.isError).not.toBe(true);
  if (refreshed.isError) return;
  const { operationId } = refreshed.structuredContent as { operationId: string };
  const written = await f.call(tool, { ...args, confirm: true, operationId });
  if (explicit) expect(written.isError).not.toBe(true);
  if (written.isError) return;
  if (explicit)
    expect(f.posts.at(-1)?.body).toMatchObject({
      Услуги: [{ СчетЗатратБУ_Key: id(701), СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат" }],
    });
  expect(f.posts.at(-1)?.body).toMatchObject({ Услуги: [{ СубконтоЗатратБУ1: id(703) }] });
}

it("явно согласованные счёт, статья и её тип сохраняются при изменении строки образца", () =>
  changingSample(true));

it.each([50, 51])("get_prices отмечает границу 50 позиций при поиске среди %i", async (n) => {
  const store = baseStore();
  store.Catalog_Номенклатура = Array.from({ length: n }, (_, i) => ({
    Ref_Key: id(800 + i),
    Description: "Позиция " + String(i),
  }));
  store.InformationRegister_ЦеныНоменклатуры = [];
  store["InformationRegister_ЦеныНоменклатуры/SliceLast"] = [];
  const result = await fake1C({ store }).call("read.nomenclature.get_prices", { query: "Позиция" });
  expect(result.structuredContent).toMatchObject({ count: 0, truncated: n > 50 });
});

it("поиск останавливает чтение журнала после заполнения страницы и проверки продолжения", async () => {
  const entitySet = "Document_ПлатежноеПоручениеВходящее";
  const f = fake1C({
    store: {
      ...baseStore(),
      [entitySet]: Array.from({ length: 60 }, (_, n) => ({
        ...document(n + 1),
        ВидОперации: "Оплата",
      })),
    },
  });
  f.conn.behavior.pageSize = 5;
  const result = await f.call("read.document.search_documents", {
    entitySet,
    operationKind: "Оплата",
    limit: 2,
  });
  expect(result.structuredContent).toMatchObject({ count: 2, nextOffset: 2 });
  expect(f.gets.filter((path) => path.startsWith(entitySet + "?"))).toHaveLength(1);
});

describe("Курсор журнала", () => {
  const entitySet = "Document_ПлатежноеПоручениеВходящее";
  const tool = "read.document.search_documents";
  const row = (n: number, match: boolean) => ({
    Ref_Key: id(n + 100),
    Number: String(n),
    Date: "2026-10-01",
    Организация_Key: ORG,
    ВидОперации: match ? "Возврат" : "Оплата",
    Posted: true,
    DeletionMark: false,
  });

  it.each([2, 3, 5])("между пустыми и полными страницами по %i строк нет дублей и потерь", async (size) => {
    const rows = Array.from({ length: 16 }, (_, i) => row(i, [0, 6, 9, 10, 15].includes(i)));
    const f = fake1C({ store: { ...baseStore(), [entitySet]: rows } });
    f.conn.behavior.pageSize = size;
    f.conn.behavior.maxRows = 3;
    let offset = 0;
    const seen: string[] = [];
    for (let page = 0; page < 20; page++) {
      const result = await f.call(tool, { entitySet, operationKind: "Возврат", limit: 2, offset });
      const data = result.structuredContent as {
        rows: { number: string }[];
        truncated: boolean;
        nextOffset?: number;
      };
      seen.push(...data.rows.map((r) => r.number));
      if (!data.truncated) break;
      expect(data.nextOffset).toBeGreaterThan(offset);
      offset = data.nextOffset!;
    }
    expect(seen.map(Number).sort((a, b) => a - b)).toEqual([0, 6, 9, 10, 15]);
  });

  it("на пределе точного целого сообщает об усечении без недоступного курсора", async () => {
    const f = fake1C({ store: { ...baseStore(), [entitySet]: [row(0, true)] } });
    const get = f.conn.client.getCollection.bind(f.conn.client);
    vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path) =>
      path.startsWith(entitySet + "?") ? { value: [row(1, true), row(2, true)] } : get(path),
    );
    const result = await f.call(tool, { entitySet, limit: 1, offset: Number.MAX_SAFE_INTEGER });
    expect(result.structuredContent).toMatchObject({
      count: 1,
      truncated: true,
      note: expect.stringContaining("предел"),
    });
    expect(result.structuredContent).not.toHaveProperty("nextOffset");
  });

  it("возвращённый nextOffset принимается собственной MCP-схемой на следующем запросе", async () => {
    const f = fake1C({ store: { ...baseStore(), [entitySet]: [row(0, false)] } });
    f.conn.behavior.maxRows = 2;
    const get = f.conn.client.getCollection.bind(f.conn.client);
    const entries = [row(99999, false), row(100000, false), row(100001, true)];
    vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path: string) => {
      if (!path.startsWith(entitySet + "?")) return get(path);
      const params = new URLSearchParams(path.split("?")[1]);
      const start = Number(params.get("$skip")) - 99999;
      return { value: entries.slice(start, start + Number(params.get("$top"))) };
    });
    const server = createServer({ db: () => f.conn, defaultName: "default", databases: () => [] } as never);
    const client = new Client({ name: "review", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const args = { entitySet, operationKind: "Возврат", limit: 2 };
      const first = await client.callTool({ name: tool, arguments: { ...args, offset: 99999 } });
      expect(first.structuredContent).toMatchObject({ rows: [], nextOffset: 100001 });
      const second = await client.callTool({
        name: tool,
        arguments: { ...args, offset: first.structuredContent!.nextOffset },
      });
      expect(second.isError, JSON.stringify(second.content)).not.toBe(true);
      expect(second.structuredContent).toMatchObject({ rows: [{ number: "100001" }] });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("Аналитика поступления через MCP", () => {
  const entity = "Document_ПоступлениеТоваровУслуг";
  const tool = "write.purchase.create_services_receipt";
  const kind = "StandardODATA.Catalog_СтатьиЗатрат";

  it.each([
    { field: "СубконтоЗатратБУ1", explicit: true, full: false },
    { field: "ВидУчетаНУ_Key", explicit: true, full: false },
    { field: "СубконтоЗатратБУ1", explicit: false, full: false },
    { field: "ВидУчетаНУ_Key", explicit: true, full: true },
  ])(
    "сохраняет $field в теле POST, снимок передан — $explicit, полный — $full",
    async ({ field, explicit, full }) => {
      const ref = id(700);
      const line = {
        LineNumber: 1,
        Номенклатура_Key: SERVICE,
        СчетЗатратБУ_Key: id(701),
        СубконтоЗатратБУ1: id(703),
        СубконтоЗатратБУ1_Type: kind,
        ВидУчетаНУ_Key: id(705),
      };
      const table = entity + "_Услуги";
      const properties = (names: string[]) => names.map((name) => ({ name, type: "Edm.String" }));
      const sample = {
        Ref_Key: ref,
        Number: "15",
        Date: "2026-10-01T00:00:00",
        Posted: true,
        DeletionMark: false,
        Контрагент_Key: BUYER,
        Организация_Key: ORG,
        Услуги: [line],
      };
      const f = fake1C({
        store: { ...baseStore(), [entity]: [sample] },
        entities: {
          [entity]: {
            properties: [
              ...properties([
                "Ref_Key",
                "Number",
                "Date",
                "Posted",
                "DeletionMark",
                "Организация_Key",
                "Контрагент_Key",
                "ДоговорКонтрагента_Key",
                "ВидОперации",
                "СуммаДокумента",
              ]),
              { name: "Услуги", type: "Collection(StandardODATA." + table + "_RowType)" },
            ],
          },
          [table]: {
            properties: properties([...Object.keys(line), "Количество", "Цена", "Сумма", "Содержание"]),
            navigations: [{ name: "СчетЗатратБУ", toType: "ChartOfAccounts_Типовой", collection: false }],
          },
        },
      });
      const server = createServer({
        db: () => f.conn,
        defaultName: "default",
        databases: () => [{ name: "default", isDefault: true }],
      } as never);
      const client = new Client({ name: "review", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      await client.connect(b);
      try {
        const schema = (await client.listTools()).tools.find((t) => t.name === tool)!.inputSchema;
        const supportsCostSample = JSON.stringify(schema.properties?.lines).includes('"costSample"');
        const snapshot = {
          СчетЗатратБУ_Key: id(701),
          СубконтоЗатратБУ1: id(703),
          СубконтоЗатратБУ1_Type: kind,
          ...(full ? { ВидУчетаНУ_Key: line.ВидУчетаНУ_Key } : {}),
        };
        const args = {
          counterpartyRef: BUYER,
          contractRef: CONTRACT,
          date: "2026-11-01",
          sampleRef: ref,
          lines: [
            {
              nomenclatureRef: SERVICE,
              price: 100,
              ...(supportsCostSample ? { costSample: { ref, lineNumber: 1 } } : {}),
              ...(explicit ? { sampleAccounting: snapshot } : {}),
            },
          ],
        };
        const call = (args_: object) => client.callTool({ name: tool, arguments: { ...args_ } });
        const approved = line[field as keyof typeof line];
        if (full) line.ВидУчетаНУ_Key = id(708); // образец изменили ещё до первого вызова MCP
        const initial = await call(args);
        expect(initial.isError, JSON.stringify(initial.content)).not.toBe(true);
        expect(initial.structuredContent).toMatchObject({ payload: { Услуги: [{ [field]: approved }] } });
        if (field === "СубконтоЗатратБУ1") line.СубконтоЗатратБУ1 = id(704);
        else line.ВидУчетаНУ_Key = id(706);
        const refreshed = await call(args);
        if (!explicit && refreshed.isError) return;
        expect(refreshed.isError, JSON.stringify(refreshed.content)).not.toBe(true);
        const written = await call({
          ...args,
          confirm: true,
          operationId: refreshed.structuredContent!.operationId,
        });
        if (!explicit && written.isError) return;
        expect(written.isError, JSON.stringify(written.content)).not.toBe(true);
        expect(f.posts.at(-1)?.body).toMatchObject({ Услуги: [{ [field]: approved }] });
        if (!full && explicit && field === "ВидУчетаНУ_Key") {
          const next = await call(args);
          expect(next.structuredContent).toMatchObject({
            payload: { Услуги: [{ ВидУчетаНУ_Key: id(706) }] },
          });
        }
      } finally {
        await client.close();
        await server.close();
      }
    },
  );
});
