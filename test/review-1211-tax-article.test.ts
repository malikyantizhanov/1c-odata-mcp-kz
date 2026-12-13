import { expect, it } from "vitest";
import { baseStore, BUYER, CONTRACT, fake1C, id, ORG, SERVICE, type Row } from "./support/fake-1c.js";

const receipt = "Document_ПоступлениеТоваровУслуг";
const table = receipt + "_Услуги";
const book = "ChartOfAccounts_Типовой";
const tax = "ChartOfAccounts_Налоговый";
const tool = "write.purchase.create_services_receipt";
const columns = (...names: string[]) =>
  names.map((name) => ({ name, type: name === "Date" ? "Edm.DateTime" : "Edm.String" }));

it.each([false, true])("согласование и запись услуги с заполненной статьёй НУ: %s", async (filled) => {
  const store = baseStore();
  const account = id(710),
    taxAccount = id(720),
    article = id(730),
    sample = id(740),
    dimension = id(750);
  for (const [chart, key] of [
    [book, account],
    [tax, taxAccount],
  ] as const) {
    store[chart] = [
      {
        Ref_Key: key,
        Code: "7210",
        Description: "Административные расходы",
        DeletionMark: false,
        ExtDimensionTypes: [{ LineNumber: "1", ExtDimensionType_Key: dimension }],
      },
    ];
  }
  store.ChartOfCharacteristicTypes_ВидыСубконтоТиповые = [
    { Ref_Key: dimension, Description: "Статьи затрат" },
  ];
  store.Catalog_СтатьиЗатрат = [{ Ref_Key: article, Code: "01", Description: "Связь", DeletionMark: false }];
  const accounting = {
    СчетЗатратБУ_Key: account,
    СчетЗатратНУ_Key: taxAccount,
    СубконтоЗатратБУ1: article,
    СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
    ...(filled
      ? { СубконтоЗатратНУ1: article, СубконтоЗатратНУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат" }
      : {}),
  };
  store[receipt] = [
    {
      Ref_Key: sample,
      Number: "37",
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
      [book]: { properties: columns("Ref_Key", "Code") },
      [tax]: { properties: columns("Ref_Key", "Code") },
      [receipt]: {
        properties: [
          ...columns(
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
        properties: columns(
          "LineNumber",
          "Номенклатура_Key",
          "Количество",
          "Цена",
          "Сумма",
          "СчетЗатратБУ_Key",
          "СчетЗатратНУ_Key",
          "СубконтоЗатратБУ1",
          "СубконтоЗатратБУ1_Type",
          "СубконтоЗатратНУ1",
          "СубконтоЗатратНУ1_Type",
        ),
        navigations: [
          { name: "СчетЗатратБУ", toType: book, collection: false },
          { name: "СчетЗатратНУ", toType: tax, collection: false },
        ],
      },
    },
  });
  const args = {
    date: "2026-11-30",
    counterpartyRef: BUYER,
    contractRef: CONTRACT,
    sampleRef: sample,
    lines: [{ nomenclatureRef: SERVICE, price: 100, expenseAccount: account, taxExpenseAccount: taxAccount }],
  };
  const preview = await db.call(tool, args);
  const questions = preview.structuredContent?.questions;
  const stopped =
    Boolean(preview.isError) ||
    preview.structuredContent?.ready === false ||
    (Array.isArray(questions) && questions.length > 0);
  if (!filled && stopped) return;
  expect(stopped, JSON.stringify(preview.content)).toBe(false);
  expect(db.posts).toHaveLength(0);
  const result = await db.call(tool, {
    ...args,
    operationId: preview.structuredContent!.operationId,
    confirm: true,
  });
  if (!filled) {
    const row = ((db.posts[0]?.body.Услуги ?? []) as Row[])[0];
    throw Error(
      result.isError
        ? "1С сообщает об обязательной статье НУ только после подтверждения: " +
            JSON.stringify(result.content)
        : "Записано поступление. Статья НУ: " + JSON.stringify(row?.СубконтоЗатратНУ1 ?? null),
    );
  }
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect((db.posts[0]!.body.Услуги as Row[])[0]!.СубконтоЗатратНУ1).toBe(article);
});
