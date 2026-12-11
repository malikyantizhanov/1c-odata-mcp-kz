import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

const entity = "Document_ПоступлениеТоваровУслуг";
const tool = "write.purchase.create_services_receipt";

async function receipt(publishedLayout = true, separateTaxArticle = false, withDepartment = false) {
  const sampleRef = id(710);
  const table = entity + "_Услуги";
  const line = {
    LineNumber: 1,
    Номенклатура_Key: SERVICE,
    СчетЗатратБУ_Key: id(701),
    ВидУчетаНУ_Key: id(705),
    СубконтоЗатратБУ1: id(703),
    СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
    ...(withDepartment
      ? {
          СубконтоЗатратБУ2: id(781),
          СубконтоЗатратБУ2_Type: "StandardODATA.Catalog_ПодразделенияОрганизаций",
          СубконтоЗатратНУ2: id(781),
          СубконтоЗатратНУ2_Type: "StandardODATA.Catalog_ПодразделенияОрганизаций",
        }
      : {}),
    ...(separateTaxArticle
      ? {
          СчетЗатратНУ_Key: id(742),
          СубконтоЗатратНУ1: id(743),
          СубконтоЗатратНУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
        }
      : {}),
  };
  const fields = (names: string[]) => names.map((name) => ({ name, type: "Edm.String" }));
  const sample = {
    Ref_Key: sampleRef,
    Number: "15",
    Date: "2026-10-01T00:00:00",
    Posted: true,
    DeletionMark: false,
    Контрагент_Key: BUYER,
    Организация_Key: ORG,
    Услуги: [line],
  };
  const db = fake1C({
    store: {
      ...baseStore(),
      [entity]: [sample],
      Catalog_ПодразделенияОрганизаций: [
        { Ref_Key: id(781), Description: "Отдел", DeletionMark: false, IsFolder: false },
      ],
      Catalog_СтатьиЗатрат: [703, 743].map((number) => ({
        Ref_Key: id(number),
        Description: "Аренда " + number,
        DeletionMark: false,
        IsFolder: false,
      })),
      ChartOfAccounts_Типовой: [
        { Ref_Key: id(783), Code: "3310" },
        { Ref_Key: id(784), Code: "1610" },
        {
          Ref_Key: id(701),
          Code: "7210",
          ExtDimensionTypes: [
            { LineNumber: "1", ExtDimensionType_Key: id(770) },
            ...(withDepartment ? [{ LineNumber: "2", ExtDimensionType_Key: id(771) }] : []),
          ],
        },
      ],
      ChartOfAccounts_Налоговый: [
        {
          Ref_Key: id(742),
          Code: "7210Н",
          ExtDimensionTypes: [
            { LineNumber: "1", ExtDimensionType_Key: id(770) },
            ...(withDepartment ? [{ LineNumber: "2", ExtDimensionType_Key: id(771) }] : []),
          ],
        },
      ],
      ...(publishedLayout
        ? {
            ChartOfCharacteristicTypes_ВидыСубконтоТиповые: [
              { Ref_Key: id(770), Description: "Статьи затрат", DeletionMark: false },
              { Ref_Key: id(771), Description: "Подразделения", DeletionMark: false },
            ],
          }
        : {}),
    },
    entities: {
      [entity]: {
        properties: [
          ...fields([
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
            "СуммаВключаетНДС",
            "СчетУчетаРасчетовСКонтрагентом_Key",
            "СчетУчетаРасчетовПоАвансам_Key",
          ]),
          { name: "Услуги", type: "Collection(StandardODATA." + table + "_RowType)" },
        ],
      },
      [table]: {
        properties: fields([...Object.keys(line), "Количество", "Цена", "Сумма", "Содержание"]),
        navigations: [
          { name: "СчетЗатратБУ", toType: "ChartOfAccounts_Типовой", collection: false },
          { name: "СчетЗатратНУ", toType: "ChartOfAccounts_Налоговый", collection: false },
        ],
      },
    },
  });
  const closeClients: Array<() => Promise<void>> = [];
  async function openClient() {
    const server = createServer({
      db: () => db.conn,
      defaultName: "default",
      databases: () => [{ name: "default", isDefault: true }],
    } as never);
    const client = new Client({ name: "review", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    closeClients.push(async () => {
      await client.close();
      await server.close();
    });
    return (input: object) => client.callTool({ name: tool, arguments: { ...input } });
  }
  const args = {
    counterpartyRef: BUYER,
    contractRef: CONTRACT,
    date: "2026-11-01",
    sampleRef,
    lines: [{ nomenclatureRef: SERVICE, price: 100 }],
  };
  const call = await openClient();
  const close = async () => {
    for (const disconnect of closeClients) await disconnect();
  };
  return { args, call, openClient, close, line, posts: db.posts };
}

it("две независимые операции с разными UUID получают каждая актуальный вид НУ", async () => {
  const w = await receipt();
  try {
    const args = {
      ...w.args,
      lines: [{ ...w.args.lines[0]!, sampleAccounting: { СчетЗатратБУ_Key: id(701) } }],
    };
    const first = await w.call(args);
    expect(first.structuredContent).toMatchObject({ payload: { Услуги: [{ ВидУчетаНУ_Key: id(705) }] } });
    w.line.ВидУчетаНУ_Key = id(706);
    const otherClient = await w.openClient();
    const fresh = await otherClient(args);
    expect(fresh.isError, JSON.stringify(fresh.content)).not.toBe(true);
    expect(fresh.structuredContent!.operationId).not.toBe(first.structuredContent!.operationId);
    const created = await otherClient({
      ...args,
      operationId: fresh.structuredContent!.operationId,
      confirm: true,
    });
    expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
    expect(w.posts.at(-1)?.body).toMatchObject({ Услуги: [{ ВидУчетаНУ_Key: id(706) }] });
  } finally {
    await w.close();
  }
});

it.each([
  { published: true, separateTaxArticle: false },
  { published: false, separateTaxArticle: false },
  { published: true, separateTaxArticle: true },
])(
  "аргументы для пина, виды субконто опубликованы — $published, статья НУ отличается — $separateTaxArticle",
  async ({ published, separateTaxArticle }) => {
    const w = await receipt(published, separateTaxArticle);
    try {
      const example = {
        ...w.args,
        lines: [
          {
            ...w.args.lines[0]!,
            expenseAccount: id(701),
            ...(separateTaxArticle ? { taxExpenseAccount: id(742) } : {}),
          },
        ],
      };
      let wires = [w.args, example];
      const root = process.env.RECEIPT_REVIEW_BACKEND;
      if (root) {
        // С обеих ревизий бэкенда берём настоящий преобразователь строк для схемы v0.7.47.
        const code = `
import json,subprocess,sys,types
from app.services import onec_forms
from app.services.accounting_scripts.scenarios import esf
data=json.load(sys.stdin)
args,line,schema=data['args'],data['line'],data['schema']
sample={'Ref_Key':args['sampleRef'],'Услуги':[line],'_sample_line':1}
old=types.ModuleType(esf.__name__); old.__package__=esf.__package__
old.__file__=esf.__file__
path='backend/app/services/accounting_scripts/scenarios/esf.py'
exec(compile(subprocess.check_output(['git','show','2950f0a66:'+path]),esf.__file__,'exec'),old.__dict__)
def wire(module):
 import copy
 values=copy.deepcopy(args)
 assert module._set_service_costs(values,[sample],[sample],schema) is None
 return onec_forms.clean_values(values,schema)
print(json.dumps([wire(old),wire(esf)]))
`;
        const manifest = JSON.parse(
          execFileSync("git", ["show", "v0.7.47:manifest.json"], { encoding: "utf8" }),
        );
        const schema = manifest.tools.find((entry: { name: string }) => entry.name === tool).inputSchema;
        wires = JSON.parse(
          execFileSync(process.env.RECEIPT_REVIEW_PYTHON ?? "python3", ["-c", code], {
            cwd: root,
            encoding: "utf8",
            input: JSON.stringify({ args: w.args, line: w.line, schema }),
            env: {
              ...process.env,
              PYTHONDONTWRITEBYTECODE: "1",
            },
          }),
        );
        expect(wires).toEqual([w.args, example]);
      }
      const before = await w.call(wires[0]);
      expect(before.isError, JSON.stringify(before.content)).not.toBe(true);
      const expected = {
        СубконтоЗатратБУ1: id(703),
        ...(separateTaxArticle ? { СубконтоЗатратНУ1: id(743) } : {}),
      };
      expect(before.structuredContent).toMatchObject({ payload: { Услуги: [expected] } });
      const current = await w.call(wires[1]);
      expect(current.isError, JSON.stringify(current.content)).not.toBe(true);
      w.line.СубконтоЗатратБУ1 = id(704);
      const again = await w.call(wires[1]);
      expect(again.isError, JSON.stringify(again.content)).not.toBe(true);
      const created = await w.call({
        ...wires[1],
        operationId: again.structuredContent!.operationId,
        confirm: true,
      });
      expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
      expect(w.posts.at(-1)?.body).toMatchObject({ Услуги: [expected] });
    } finally {
      await w.close();
    }
  },
);

it("старый клиент после перерыва не записывает изменившийся вид НУ без нового согласия", async () => {
  const w = await receipt();
  const start = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const first = await w.call(w.args);
    expect(first.structuredContent).toMatchObject({ payload: { Услуги: [{ ВидУчетаНУ_Key: id(705) }] } });
    w.line.ВидУчетаНУ_Key = id(706);
    now.mockReturnValue(start + 31 * 60_000);
    const refreshed = await w.call(w.args);
    if (refreshed.isError) return;
    const created = await w.call({
      ...w.args,
      confirm: true,
      operationId: refreshed.structuredContent!.operationId,
    });
    if (created.isError) return;
    expect(w.posts.at(-1)?.body).toMatchObject({ Услуги: [{ ВидУчетаНУ_Key: id(705) }] });
  } finally {
    now.mockRestore();
    await w.close();
  }
});

it("продолжение по UUID переносит согласованную аналитику в другую MCP-сессию", async () => {
  const w = await receipt();
  try {
    const first = await w.call(w.args);
    const operationId = first.structuredContent!.operationId;
    w.line.ВидУчетаНУ_Key = id(706);
    const resume = await w.openClient();
    const continued = await resume({ ...w.args, operationId });
    expect(continued.isError).not.toBe(true);
    expect(continued.structuredContent).toMatchObject({
      operationId,
      payload: { Услуги: [{ ВидУчетаНУ_Key: id(705) }] },
    });
    const result = await resume({ ...w.args, operationId, confirm: true });
    expect(result.isError).not.toBe(true);
    expect(w.posts.at(-1)?.body).toMatchObject({ Услуги: [{ ВидУчетаНУ_Key: id(705) }] });
  } finally {
    await w.close();
  }
});

it("утраченный UUID нельзя подтвердить даже после нового предпросмотра тех же аргументов", async () => {
  const w = await receipt();
  const start = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const old = await w.call(w.args);
    const operationId = old.structuredContent!.operationId;
    now.mockReturnValue(start + 31 * 60_000);
    w.line.ВидУчетаНУ_Key = id(706);
    const other = await w.openClient();
    const fresh = await other(w.args);
    expect(fresh.structuredContent).toMatchObject({ payload: { Услуги: [{ ВидУчетаНУ_Key: id(706) }] } });
    expect((await other({ ...w.args, operationId, confirm: true })).isError).toBe(true);
    expect(w.posts).toHaveLength(0);
    expect(
      (await other({ ...w.args, operationId: fresh.structuredContent!.operationId, confirm: true })).isError,
    ).not.toBe(true);
    expect(w.posts.at(-1)?.body).toMatchObject({ Услуги: [{ ВидУчетаНУ_Key: id(706) }] });
  } finally {
    now.mockRestore();
    await w.close();
  }
});

const backend =
  process.env.RECEIPT_REVIEW_BACKEND ??
  fileURLToPath(new URL("../../rag-buh-rfix/backend/", import.meta.url));
// Межрепозиторные проверки запускают настоящий сценарий подготовки. В отдельном клоне
// для них нужен checkout бэкенда; явно заданный ошибочный путь должен уронить проверку.
const integration = it.skipIf(!process.env.RECEIPT_REVIEW_BACKEND && !existsSync(join(backend, "app")));
function receiptSchema() {
  const manifest = JSON.parse(execFileSync("git", ["show", "v0.7.47:manifest.json"], { encoding: "utf8" }));
  return manifest.tools.find((entry: { name: string }) => entry.name === tool).inputSchema;
}

function backendInput(code: string, input: unknown[]): Record<string, unknown> {
  const common = dirname(
    execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: backend,
      encoding: "utf8",
    }).trim(),
  );
  const envDir = join(common, "backend", "venv");
  const env = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONPATH: [".", process.env.PYTHONPATH, join(envDir, "lib", "python3.13", "site-packages")]
      .filter(Boolean)
      .join(delimiter),
  };
  const venvPython = [join(backend, ".venv", "bin", "python"), join(envDir, "bin", "python")].find(
    existsSync,
  );
  const python = process.env.RECEIPT_REVIEW_PYTHON ?? venvPython;
  const command = python || "uv";
  const runArgs = python
    ? ["-c", code]
    : [
        "run",
        "--no-cache",
        "--offline",
        "--no-project",
        "--no-python-downloads",
        "--python",
        "3.13",
        "python",
        "-c",
        code,
      ];
  return JSON.parse(
    execFileSync(command, runArgs, { cwd: backend, env, encoding: "utf8", input: JSON.stringify(input) }),
  );
}

function pinnedInput(args: object, sampleLine: object, preview?: unknown): Record<string, unknown> {
  const code = `
import json, os, subprocess, sys, types
from app.services import onec_forms
from app.services.accounting_scripts.scenarios import esf
from app.services.agents import bulk_plan
if rev := os.environ.get('REVIEW_RECEIPT_REVISION'):
    historical = types.ModuleType(esf.__name__)
    historical.__package__ = esf.__package__
    rel = 'backend/app/services/accounting_scripts/scenarios/esf.py'
    exec(compile(subprocess.check_output(['git', 'show', rev + ':' + rel]), esf.__file__, 'exec'), historical.__dict__)
    esf = historical
args,line,schema,preview=json.load(sys.stdin)
sample={'Ref_Key':args['sampleRef'],'Услуги':[line],'_sample_line':1}
assert esf._set_service_costs(args, [sample], [sample], schema) is None
if rev:
    wire = onec_forms.clean_values(args,schema)
else:
    wire,expected=bulk_plan.pinned_receipt_input(args,schema)
    if preview is not None:
        bulk_plan.verify_receipt_articles(expected,preview)
print(json.dumps(wire))
`;
  return backendInput(code, [args, sampleLine, receiptSchema(), preview ?? null]);
}

integration.each(
  [true, false].flatMap((published) =>
    ["БУ", "разные", "одинаковые"].map((layout) => ({ published, layout })),
  ),
)(
  "пин: схема бэкенда, согласование и POST с разметкой $published, статьи $layout",
  async ({ published, layout }) => {
    const w = await receipt(published, layout !== "БУ");
    try {
      if (layout === "одинаковые") w.line.СубконтоЗатратНУ1 = id(703);
      const wire = pinnedInput(w.args, w.line);
      const preview = await w.call(wire);
      expect(preview.isError, JSON.stringify(preview.content)).not.toBe(true);
      pinnedInput(w.args, w.line, preview.structuredContent);
      const operationId = preview.structuredContent!.operationId;
      const again = await (await w.openClient())({ ...wire, operationId, confirm: false });
      expect(again.isError, JSON.stringify(again.content)).not.toBe(true);
      const confirmed = await (await w.openClient())({ ...wire, operationId, confirm: true });
      expect(confirmed.isError, JSON.stringify(confirmed.content)).not.toBe(true);
      const expected = {
        СубконтоЗатратБУ1: id(703),
        ...(layout === "БУ"
          ? {}
          : {
              СубконтоЗатратНУ1: layout === "разные" ? id(743) : id(703),
            }),
      };
      expect(w.posts).toHaveLength(1);
      expect(w.posts[0]!.body).toMatchObject({ Услуги: [expected] });
    } finally {
      await w.close();
    }
  },
);

it("старый работник HTTP повторяет предпросмотр без UUID после согласования в 1С", async () => {
  const w = await receipt();
  try {
    const approved = await w.call(w.args);
    expect(approved.structuredContent).toMatchObject({ payload: { Услуги: [{ ВидУчетаНУ_Key: id(705) }] } });
    w.line.ВидУчетаНУ_Key = id(706);
    // В HTTP-режиме обработчик регистрируется заново для каждого POST на одном Connection.
    const repeated = await (await w.openClient())(w.args);
    if (!repeated.isError) {
      await (
        await w.openClient()
      )({ ...w.args, operationId: repeated.structuredContent!.operationId, confirm: true });
    }
    expect(w.posts.map((p) => p.body)).not.toContainEqual(
      expect.objectContaining({
        Услуги: [expect.objectContaining({ ВидУчетаНУ_Key: id(706) })],
      }),
    );
  } finally {
    await w.close();
  }
});

it("новый вид НУ можно записать после отдельного предпросмотра с выданным UUID", async () => {
  const w = await receipt();
  try {
    const original = await w.call(w.args);
    w.line.ВидУчетаНУ_Key = id(706);
    const request = await w.openClient();
    const different = await request(w.args);
    expect(different.isError).toBe(true);
    const message = JSON.stringify(different.content);
    const operationId = /operationId ([a-f0-9-]{36})/i.exec(message)?.[1];
    expect(operationId).toBeTruthy();
    expect(operationId).not.toBe(original.structuredContent!.operationId);
    expect((await request({ ...w.args, operationId, confirm: true })).isError).toBe(true);
    expect(w.posts).toHaveLength(0);
    const preview = await (await w.openClient())({ ...w.args, operationId });
    expect(preview.structuredContent).toMatchObject({
      operationId,
      payload: { Услуги: [{ ВидУчетаНУ_Key: id(706) }] },
    });
    expect((await request({ ...w.args, operationId, confirm: true })).isError).not.toBe(true);
    expect(w.posts).toHaveLength(1);
    expect(w.posts[0]!.body).toMatchObject({ Услуги: [{ ВидУчетаНУ_Key: id(706) }] });
  } finally {
    await w.close();
  }
});

integration.each([true, false])(
  "путь purchase_esf, опубликована разметка %s: исходные статьи сохраняются в POST",
  async (published) => {
    const w = await receipt(published, true, true);
    try {
      const code = `
import asyncio,json,os,subprocess,sys,types
from app.services import onec_forms
from app.services.accounting_scripts.scenarios import purchase
from app.services.agents import bulk_plan
a,line,org,schema,esf_ref=json.load(sys.stdin)
if rev := os.environ.get('REVIEW_RECEIPT_REVISION'):
    old=types.ModuleType(purchase.__name__)
    old.__package__=purchase.__package__
    rel='backend/app/services/accounting_scripts/scenarios/purchase.py'
    exec(compile(subprocess.check_output(['git','show',rev+':'+rel]),purchase.__file__,'exec'),old.__dict__)
    purchase=old
past={'Ref_Key':a['sampleRef'],'Date':'2026-10-01','Posted':True,'DeletionMark':False,'Организация_Key':org,
      'Контрагент_Key':a['counterpartyRef'],'ДоговорКонтрагента_Key':a['contractRef'],'СуммаДокумента':1500,
      'Услуги':[line], 'СуммаВключаетНДС':True}
class Ledger:
    org_ref=org
    async def read(self,tool,params):
        if tool=='read.counterparty.find_counterparty':
            return {'rows':[{'ref':a['counterpartyRef'],'name':'Поставщик'}]}
        if tool=='read.catalog.list_catalog':
            return {'rows':[{'ref':a['contractRef'],'name':'Договор','deletionMark':False}]}
        if tool=='read.document.search_documents':
            return {'rows':[{'ref':a['sampleRef'],'amount':1500,'date':'2026-10-01'}]}
        assert tool=='read.document.get_document',tool
        return past
selected=purchase._esf_value({'ref':esf_ref,
                              'counterparty':'Поставщик','date':a['date']})
p=asyncio.run(purchase.prepare('purchase_esf', {'date':a['date'],'esf_ref':selected,
                    'lines':[{'name':'Аренда',**a['lines'][0]}],'purchase_type':'services'}, Ledger()))
assert p['status']=='ready',p
args=p['actions'][0]['args']
print(json.dumps(onec_forms.clean_values(args,schema) if rev else bulk_plan.pinned_receipt_input(args,schema)[0]))
`;
      const wire = backendInput(code, [w.args, w.line, ORG, receiptSchema(), id(293)]);
      const first = await w.call(wire);
      expect(first.isError, JSON.stringify(first.content)).not.toBe(true);
      const result = await w.call({
        ...wire,
        operationId: first.structuredContent!.operationId,
        confirm: true,
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(w.posts[0]!.body).toMatchObject({
        Услуги: [{ СубконтоЗатратБУ1: id(703), СубконтоЗатратНУ1: id(743) }],
      });
    } finally {
      await w.close();
    }
  },
);

integration("пин: повторное подтверждение со старым UUID не записывает новую статью НУ", async () => {
  const w = await receipt(true, true);
  try {
    const args = pinnedInput(w.args, w.line);
    const agreed = await w.call(args);
    expect(agreed.structuredContent).toMatchObject({ payload: { Услуги: [{ СубконтоЗатратНУ1: id(743) }] } });
    const operationId = agreed.structuredContent!.operationId;
    w.line.СубконтоЗатратНУ1 = id(703);
    const result = await (await w.openClient())({ ...args, operationId, confirm: true });
    if (result.isError) expect(w.posts).toHaveLength(0);
    else expect(w.posts.at(-1)?.body).toMatchObject({ Услуги: [{ СубконтоЗатратНУ1: id(743) }] });
  } finally {
    await w.close();
  }
});

const runner = `
import { startVitest } from "vitest/node";
import { execFileSync } from "node:child_process";
import { relative } from "node:path";
const [revision, pattern] = process.argv.slice(2);
const changed = new Set(execFileSync("git", ["diff", "--name-only", revision, "--", "src"], {
  encoding: "utf8"
}).trim().split("\\n"));
const loaded = new Set();
const historicalSource = {
  name: "source-at-tag", enforce: "pre",
  load(id) {
    const file = relative(process.cwd(), id.split("?")[0]);
    if (changed.has(file)) {
      loaded.add(file);
      return execFileSync("git", ["show", revision + ":" + file], {encoding: "utf8"});
    }
  }
};
const ctx = await startVitest("test", ["test/review-1211.test.ts"],
  { run: true, watch: false, configLoader: "runner", cache: false, testNamePattern: "^" + pattern },
  { plugins: [historicalSource] });
const passed = ctx.state.getTestModules().flatMap(module => [...module.children.allTests("passed")]);
await ctx.close();
if (!loaded.has("src/tools/services-receipt.ts")) throw new Error("Обработчик тега не был загружен");
if (passed.length !== (pattern === "пин:" ? 7 : 1)) throw new Error("Не прошли все выбранные проверки на теге");
`;

integration.each([
  "пин:",
  "путь purchase_esf, опубликована разметка true",
  "путь purchase_esf, опубликована разметка false",
])(
  "реальный коннектор v0.7.47 — %s",
  (pattern) => {
    const run = spawnSync(process.execPath, ["--input-type=module", "-", "v0.7.47", pattern], {
      input: runner,
      encoding: "utf8",
      env: { ...process.env, npm_config_offline: "true" },
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
  },
  60_000,
);
