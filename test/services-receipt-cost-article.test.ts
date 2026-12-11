import { expect, it } from "vitest";
import { baseStore, BUYER, CONTRACT, fake1C, id, ORG, SERVICE, type Row } from "./support/fake-1c.js";

const tool = "write.purchase.create_services_receipt";
const entity = "Document_ПоступлениеТоваровУслуг";
const table = entity + "_Услуги";
const chart = "ChartOfAccounts_Типовой";
const strings = (...names: string[]) => names.map((name) => ({ name, type: "Edm.String" }));

it.each(["empty", "sample", "answer"])("обязательная статья затрат перед записью: %s", async (source) => {
  const store = baseStore();
  const account = id(731);
  const article = id(732);
  const dimension = id(733);
  const sample = id(734);
  store[chart] = [
    {
      Ref_Key: account,
      Code: "7210",
      Description: "Административные расходы",
      DeletionMark: false,
      ExtDimensionTypes: [{ LineNumber: "1", ExtDimensionType_Key: dimension }],
    },
  ];
  store["ChartOfCharacteristicTypes_ВидыСубконтоТиповые"] = [
    { Ref_Key: dimension, Description: "Статьи затрат" },
  ];
  store["Catalog_СтатьиЗатрат"] = [
    { Ref_Key: article, Code: "001", Description: "Связь", DeletionMark: false },
  ];
  const accounting = {
    СчетЗатратБУ_Key: account,
    ...(source === "sample"
      ? { СубконтоЗатратБУ1: article, СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат" }
      : {}),
  };
  store[entity] = [
    {
      Ref_Key: sample,
      Number: "27",
      Date: "2026-10-31T00:00:00",
      Posted: true,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ВидОперации: "Услуги",
      Услуги: [{ LineNumber: "1", Номенклатура_Key: SERVICE, Сумма: 100, ...accounting }],
    },
  ];
  const db = fake1C({
    store,
    entities: {
      [chart]: { properties: strings("Ref_Key", "Code") },
      [entity]: {
        properties: [
          ...strings(
            "Ref_Key",
            "Date",
            "Number",
            "Posted",
            "DeletionMark",
            "ВидОперации",
            "Организация_Key",
            "Контрагент_Key",
            "ДоговорКонтрагента_Key",
            "ВалютаДокумента_Key",
            "СуммаДокумента",
            "СуммаВключаетНДС",
            "КурсВзаиморасчетов",
            "КратностьВзаиморасчетов",
          ),
          { name: "Услуги", type: "Collection(StandardODATA." + table + "_RowType)" },
        ],
      },
      [table]: {
        properties: strings(
          "LineNumber",
          "Номенклатура_Key",
          "Цена",
          "Количество",
          "Сумма",
          "СчетЗатратБУ_Key",
          "СубконтоЗатратБУ1",
          "СубконтоЗатратБУ1_Type",
        ),
        navigations: [{ name: "СчетЗатратБУ", toType: chart, collection: false }],
      },
    },
  });
  const args = {
    date: "2026-11-30",
    counterpartyRef: BUYER,
    contractRef: CONTRACT,
    sampleRef: sample,
    lines: [
      {
        nomenclatureRef: SERVICE,
        price: 100,
        expenseAccount: account,
        ...(source === "answer" ? { costArticle: article } : {}),
        costSample: { ref: sample, lineNumber: 1 },
        sampleAccounting: accounting,
      },
    ],
  };
  const operationId = id(987);
  const preview = await db.call(tool, args);
  expect(preview.isError, JSON.stringify(preview.content)).not.toBe(true);
  if (source === "empty") {
    expect(preview.structuredContent?.ready).toBe(false);
    expect(String(preview.structuredContent?.questions)).toMatch(/строка 1.*статью затрат.*7210/u);
  }
  const result = await db.call(tool, {
    ...args,
    operationId: source === "empty" ? operationId : preview.structuredContent!.operationId,
    confirm: true,
  });
  if (source === "empty") {
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/строка 1.*статью затрат.*7210/u);
    expect(db.posts).toHaveLength(0);
    return;
  }
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  expect(db.posts).toHaveLength(1);
  const [line] = db.posts[0]!.body.Услуги as Row[];
  expect(line!.СчетЗатратБУ_Key).toBe(account);
  expect(line!.СубконтоЗатратБУ1).toBe(article);
});
