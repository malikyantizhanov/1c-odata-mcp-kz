import type { DocumentPreparation } from "../src/core/prepare/index.js";
import { describe, expect, it } from "vitest";
import {
  baseStore,
  BUYER,
  CONTRACT,
  fake1C,
  id,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  type Row,
  type Store,
} from "./support/fake-1c.js";

const SUPPLIER = id(103);
const SUP_CONTRACT = id(104);
const ART = id(211);
const ART2 = id(212);
const ACC_7210 = id(241);
const USD = id(250);
const DATE = "2026-12-16";

function storeWithSamples(opts: {
  receipt?: Row | null;
  extraReceipts?: Row[];
  sales?: Row[];
  vatPayer?: boolean;
}): Store {
  const s = baseStore();
  s.Catalog_Контрагенты!.push({
    Ref_Key: SUPPLIER,
    Description: "ТОО Альфа Сервис",
    НаименованиеПолное: "",
    ИдентификационныйКодЛичности: "990440001122",
    ОсновнойДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
    DeletionMark: false,
  });
  s.Catalog_ДоговорыКонтрагентов!.push({
    ...s.Catalog_ДоговорыКонтрагентов![0]!,
    Ref_Key: SUP_CONTRACT,
    Description: "Договор поставки № 5",
    НомерДоговора: "5",
    Owner_Key: SUPPLIER,
    ВидДоговора: "СПоставщиком",
  });
  s.Catalog_СтатьиЗатрат = [
    { Ref_Key: ART, Code: "000000104", Description: "Прочие расходы", IsFolder: false, DeletionMark: false },
    { Ref_Key: ART2, Code: "000000105", Description: "Комиссия банка", IsFolder: false, DeletionMark: false },
  ];
  s.ChartOfAccounts_Типовой = [
    {
      Ref_Key: ACC_7210,
      Code: "7210",
      Description: "Административные расходы",
      DeletionMark: false,
      ЗапретитьИспользоватьВПроводках: false,
    },
  ];
  s.Catalog_Валюты!.push({ Ref_Key: USD, Code: "840", Description: "USD" });
  const receipt: Row | null =
    opts.receipt === undefined
      ? {
          Ref_Key: id(300),
          Number: "00000000012",
          Date: "2026-11-20T10:00:00",
          Posted: true,
          DeletionMark: false,
          ВидОперации: "Услуги",
          Организация_Key: ORG,
          Контрагент_Key: SUPPLIER,
          ДоговорКонтрагента_Key: SUP_CONTRACT,
          ВалютаДокумента_Key: KZT,
          КурсВзаиморасчетов: 1,
          КратностьВзаиморасчетов: 1,
          СуммаВключаетНДС: false,
          СуммаДокумента: 125000,
          УчитыватьНДС: true,
          Услуги: [
            {
              LineNumber: "1",
              Номенклатура_Key: SERVICE,
              Содержание: "Услуги по договору",
              Количество: 1,
              Цена: 125000,
              Сумма: 125000,
              СтавкаНДС_Key: id(260),
              СуммаНДС: 0,
              СчетЗатратБУ_Key: ACC_7210,
              СубконтоЗатратБУ1: ART,
              СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
              СчетУчетаНДС_Key: id(261),
              НДСВидОборота: "Услуги",
              СчетЗатратНУ_Key: id(263),
              СубконтоЗатратНУ1: ART,
              СубконтоЗатратНУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
            },
          ],
        }
      : opts.receipt;
  s["Document_ПоступлениеТоваровУслуг"] = [
    ...(receipt ? [receipt] : []),
    ...(opts.extraReceipts ?? []),
  ] as Row[];
  s["Document_РеализацияТоваровУслуг"] = (opts.sales ?? []) as Row[];
  if (opts.vatPayer) s.Catalog_Организации![0]!.НомерСвидетельстваПоНДС = "12345";
  return s;
}

function setup(store: Store) {
  const f = fake1C({ store, readOnly: false });
  const prepare = async (args: Row) => {
    const r = await f.call("read.document.prepare_document", { date: DATE, ...args });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    return (r.structuredContent ?? {}) as unknown as DocumentPreparation;
  };
  return { f, prepare };
}

const field = (data: DocumentPreparation, name: string) => data.fields.find((x) => x.field === name)!;
const line = (data: DocumentPreparation, n: number) => data.lines.find((x) => x.line === n)!;

describe("legacy scope: подходящий образец", () => {
  it("поступление: свой контрагент/договор/дата — статья и счёт по образцу, ready", async () => {
    const { prepare } = setup(storeWithSamples({}));
    const data = await prepare({
      documentType: "services_receipt",
      draft: {
        counterparty: "Альфа Сервис",
        contract: SUP_CONTRACT,
        incoming_number: "А-17",
        services: [{ nomenclature: SERVICE_NAME, price: 125000 }],
      },
    });
    expect(field(data, "counterparty")).toMatchObject({ status: "found", guid: SUPPLIER });
    expect(field(data, "contract")).toMatchObject({ status: "found", guid: SUP_CONTRACT });
    expect(line(data, 1)).toMatchObject({ status: "found", costArticle: "Прочие расходы" });
    expect(data.notes.join(" ")).toMatch(/Счёт затрат 7210.*образцу/);
    expect(data.writeWith).toMatchObject({
      tool: "write.purchase.create_services_receipt",
      args: expect.objectContaining({ sampleRef: id(300), expenseAccount: "7210", costArticle: ART }),
    });
    expect(data.ready).toBe(true);
  });

  it("поступление: явно введённая статья приоритетнее образца", async () => {
    const { prepare } = setup(storeWithSamples({}));
    const data = await prepare({
      documentType: "services_receipt",
      draft: {
        counterparty: SUPPLIER,
        contract: SUP_CONTRACT,
        services: [{ nomenclature: SERVICE, price: 10, cost_article: "комиссия банка" }],
      },
    });
    expect(line(data, 1)).toMatchObject({ costArticle: "Комиссия банка" });
    // Счёт затрат всё равно по подходящему образцу, статья — явная.
    expect(data.writeWith!.args).toMatchObject({ expenseAccount: "7210", costArticle: ART2 });
    expect(data.ready).toBe(true);
  });

  it("draft с buyer/contract GUID и алиасами разбирается без «не учтено»", async () => {
    const { prepare } = setup(storeWithSamples({ receipt: null, sales: [] }));
    const data = await prepare({
      documentType: "invoice",
      draft: {
        buyer: BUYER,
        contract: CONTRACT,
        services: [{ nomenclature: SERVICE, quantity: 2, price: 100 }],
      },
    });
    expect(field(data, "counterparty")).toMatchObject({ status: "found", guid: BUYER });
    expect(field(data, "contract")).toMatchObject({ status: "found", guid: CONTRACT });
    expect(line(data, 1)).toMatchObject({ quantity: 2, price: 100 });
    expect(data.notes.join("\n")).not.toMatch(/не учтено/);
    expect(data.ready).toBe(true);
  });

  it("draft с объектом { guid } для buyer/contract — тоже находится", async () => {
    const { prepare } = setup(storeWithSamples({ receipt: null, sales: [] }));
    const data = await prepare({
      documentType: "invoice",
      draft: {
        buyer: { guid: BUYER },
        contract: { guid: CONTRACT },
        services: [{ nomenclature: { guid: SERVICE }, quantity: 1, price: 50 }],
      },
    });
    expect(field(data, "counterparty")).toMatchObject({ status: "found", guid: BUYER });
    expect(line(data, 1)).toMatchObject({ status: "found", guid: SERVICE });
    expect(data.ready).toBe(true);
  });
});

describe("legacy scope: чужой образец не переносим", () => {
  it("поступление чужого контрагента — конфликт, статьи нет, ready:false", async () => {
    const foreign: Row = {
      Ref_Key: id(301),
      Number: "00000000099",
      Date: "2026-11-21T10:00:00",
      Posted: true,
      DeletionMark: false,
      ВидОперации: "Услуги",
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ВалютаДокумента_Key: KZT,
      Услуги: [
        {
          LineNumber: "1",
          Номенклатура_Key: SERVICE,
          СчетЗатратБУ_Key: ACC_7210,
          СубконтоЗатратБУ1: ART,
          СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
        },
      ],
    };
    const { prepare } = setup(storeWithSamples({ receipt: foreign }));
    const data = await prepare({
      documentType: "services_receipt",
      draft: {
        counterparty: SUPPLIER,
        contract: SUP_CONTRACT,
        services: [{ nomenclature: SERVICE, price: 100 }],
      },
    });
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/не переносим/);
    expect(data.notes.join(" ")).toMatch(/другой контрагент/);
    // Статью требуем явно, образец не подставляем.
    expect(data.questions.map((q) => q.field)).toContain("services[0].cost_article");
    expect(line(data, 1).costArticle).toBeUndefined();
  });

  it("образец из будущего периода не используется", async () => {
    const future: Row = {
      Ref_Key: id(302),
      Number: "00000000100",
      Date: "2026-12-20T10:00:00",
      Posted: true,
      DeletionMark: false,
      ВидОперации: "Услуги",
      Организация_Key: ORG,
      Контрагент_Key: SUPPLIER,
      ДоговорКонтрагента_Key: SUP_CONTRACT,
      ВалютаДокумента_Key: KZT,
      Услуги: [
        {
          LineNumber: "1",
          Номенклатура_Key: SERVICE,
          СчетЗатратБУ_Key: ACC_7210,
          СубконтоЗатратБУ1: ART,
          СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
        },
      ],
    };
    const { prepare } = setup(storeWithSamples({ receipt: future }));
    const data = await prepare({
      documentType: "services_receipt",
      draft: {
        counterparty: SUPPLIER,
        contract: SUP_CONTRACT,
        services: [{ nomenclature: SERVICE, price: 100 }],
      },
    });
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/будущий период/);
  });

  it("старая синтетика без полей контрагента/валюты — конфликт, а не поблажка", async () => {
    const legacy: Row = {
      Ref_Key: id(303),
      Number: "00000000012",
      Date: "2026-11-20T10:00:00",
      Posted: true,
      DeletionMark: false,
      ВидОперации: "Услуги",
      Организация_Key: ORG,
      Услуги: [
        {
          LineNumber: "1",
          Номенклатура_Key: SERVICE,
          СчетЗатратБУ_Key: ACC_7210,
          СубконтоЗатратБУ1: ART,
          СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
        },
      ],
    };
    const { prepare } = setup(storeWithSamples({ receipt: legacy }));
    const data = await prepare({
      documentType: "services_receipt",
      draft: {
        counterparty: SUPPLIER,
        contract: SUP_CONTRACT,
        services: [{ nomenclature: SERVICE, price: 100 }],
      },
    });
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/нет данных/);
    expect(data.questions.map((q) => q.field)).toContain("services[0].cost_article");
  });

  it("другая валюта образца — конфликт; явная валюта приоритетнее переноса", async () => {
    const usdReceipt: Row = {
      Ref_Key: id(304),
      Number: "00000000101",
      Date: "2026-11-20T10:00:00",
      Posted: true,
      DeletionMark: false,
      ВидОперации: "Услуги",
      Организация_Key: ORG,
      Контрагент_Key: SUPPLIER,
      ДоговорКонтрагента_Key: SUP_CONTRACT,
      ВалютаДокумента_Key: KZT,
      Услуги: [
        {
          LineNumber: "1",
          Номенклатура_Key: SERVICE,
          СчетЗатратБУ_Key: ACC_7210,
          СубконтоЗатратБУ1: ART,
          СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
        },
      ],
    };
    const { prepare } = setup(storeWithSamples({ receipt: usdReceipt }));
    const data = await prepare({
      documentType: "services_receipt",
      draft: {
        counterparty: SUPPLIER,
        contract: SUP_CONTRACT,
        currency: "USD",
        services: [{ nomenclature: SERVICE, price: 100 }],
      },
    });
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/не переносим/);
  });
});

describe("legacy scope: цена и количество", () => {
  it("ошибочные количество/цена — вопрос, а не дефолт 1", async () => {
    const { prepare } = setup(storeWithSamples({ receipt: null, sales: [] }));
    for (const draftRow of [
      { quantity: "много", price: 100 },
      { quantity: 0, price: 100 },
    ]) {
      const data = await prepare({
        documentType: "invoice",
        draft: { counterparty: BUYER, services: [draftRow] },
      });
      expect(data.questions.map((q) => q.field)).toContain("services[0].quantity");
      expect(data.questions.find((q) => q.field === "services[0].quantity")!.text).toMatch(
        /нужно число больше 0/,
      );
      expect(line(data, 1).note).toMatch(/количество/);
      expect(data.ready).toBe(false);
      expect(data.writeWith).toBeUndefined();
    }
    for (const draftRow of [
      { quantity: 1, price: "дорого" },
      { quantity: 1, price: -5 },
    ]) {
      const data = await prepare({
        documentType: "invoice",
        draft: { counterparty: BUYER, services: [draftRow] },
      });
      expect(data.questions.map((q) => q.field)).toContain("services[0].price");
      expect(line(data, 1).price).toBeUndefined();
      expect(data.ready).toBe(false);
      expect(data.writeWith).toBeUndefined();
    }
  });

  it("неуказанные количество/цена — missing, количество 1 только в заметке", async () => {
    const { prepare } = setup(storeWithSamples({ receipt: null, sales: [] }));
    const data = await prepare({
      documentType: "invoice",
      draft: { counterparty: BUYER, services: [{ nomenclature: SERVICE }] },
    });
    expect(data.questions.map((q) => q.field)).toContain("services[0].price");
    expect(data.notes.join(" ")).toMatch(/Количество не указано — 1/);
    expect(data.ready).toBe(false);
  });
});
