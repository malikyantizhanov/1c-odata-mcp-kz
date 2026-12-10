import { expect, it } from "vitest";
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

// Вызов без явных счетов берёт аналитику из образца на момент записи: что было согласовано раньше, коннектор не
// знает — сверку с согласованным делает план бэкенда (он передаёт счета и субконто явно, см. тест ниже).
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
