import { prepareRest } from "../src/core/prepare/rest.js";
import type { DocumentPreparation } from "../src/core/prepare/index.js";
import { describe, expect, it } from "vitest";
import {
  baseStore,
  fake1C,
  id,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  type Row,
  type Store,
} from "./support/fake-1c.js";

/**
 * Строгий выбор образца поступления услуг: переносим счёт и статью только совпадающей строки,
 * при сомнении ничего не переносим и объясняем причину. Синтетика, без клиентских данных.
 */

const SUPPLIER = id(103);
const SUP_CONTRACT = id(104);
const SERVICE2 = id(11);
const SERVICE2_NAME = "Разработка сайта";
const ART = id(211);
const ART2 = id(212);
const ART_DELETED = id(213);
const ART_FOLDER = id(214);
const ACC_7210 = id(241);
const ACC_7310 = id(242);
const USD = id(250);
const VAT_RATE = id(260);
const VAT_ACC = id(261);
const SETTLE_ACC = id(262);
const NU_ACC = id(263);
const NDS_KIND = id(264);
const PRICE_TYPE = id(265);
const DATE = "2026-12-16";
const RECEIPT = "Document_ПоступлениеТоваровУслуг";

function svcLine(nomenclature: string, account: string, article: string, n = 1): Row {
  return {
    LineNumber: String(n),
    Номенклатура_Key: nomenclature,
    Содержание: "Услуги по договору",
    Количество: 1,
    Цена: 100000,
    Сумма: 100000,
    СтавкаНДС_Key: VAT_RATE,
    СуммаНДС: 0,
    СчетЗатратБУ_Key: account,
    СубконтоЗатратБУ1: article,
    СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
    СубконтоЗатратБУ2: "",
    СубконтоЗатратБУ3: "",
    СчетУчетаНДС_Key: VAT_ACC,
    НДСВидОборота: "Услуги",
    НДСВидПоступления_Key: NDS_KIND,
    СчетЗатратНУ_Key: NU_ACC,
    СубконтоЗатратНУ1: article,
    СубконтоЗатратНУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
    СубконтоЗатратНУ2: "",
    СубконтоЗатратНУ3: "",
  };
}

function receipt(ref: number, lines: Row[], extra: Row = {}): Row {
  return {
    Ref_Key: id(ref),
    Number: `00000000${ref}`,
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
    СуммаДокумента: 100000,
    УчитыватьНДС: true,
    СчетУчетаРасчетовСКонтрагентом_Key: SETTLE_ACC,
    ТипЦен_Key: PRICE_TYPE,
    Услуги: lines,
    ...extra,
  };
}

function storeWith(receipts: Row[]): Store {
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
    {
      Ref_Key: ART_DELETED,
      Code: "000000106",
      Description: "Удалённая статья",
      IsFolder: false,
      DeletionMark: true,
    },
    {
      Ref_Key: ART_FOLDER,
      Code: "000000107",
      Description: "Папка статей",
      IsFolder: true,
      DeletionMark: false,
    },
  ];
  s.ChartOfAccounts_Типовой = [
    {
      Ref_Key: ACC_7210,
      Code: "7210",
      Description: "Административные расходы",
      DeletionMark: false,
      ЗапретитьИспользоватьВПроводках: false,
    },
    {
      Ref_Key: ACC_7310,
      Code: "7310",
      Description: "Расходы по вознаграждениям",
      DeletionMark: false,
      ЗапретитьИспользоватьВПроводках: false,
    },
  ];
  s.Catalog_Валюты!.push({ Ref_Key: USD, Code: "840", Description: "USD" });
  s[RECEIPT] = receipts as Row[];
  s["Document_РеализацияТоваровУслуг"] = [];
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

const draftFor = (services: Row[]) => ({
  documentType: "services_receipt",
  draft: { counterparty: SUPPLIER, contract: SUP_CONTRACT, services },
});

const field = (data: DocumentPreparation, name: string) => data.fields.find((x) => x.field === name)!;
const line = (data: DocumentPreparation, n: number) => data.lines.find((x) => x.line === n)!;

describe("sample scope: совпадение услуг и согласованность строк", () => {
  it("вторая совпадающая строка: счёт и статья из строки с услугой черновика, а не первой", async () => {
    const { prepare } = setup(
      storeWith([receipt(300, [svcLine(SERVICE2, ACC_7210, ART, 1), svcLine(SERVICE, ACC_7310, ART2, 2)])]),
    );
    const data = await prepare(draftFor([{ nomenclature: SERVICE_NAME, price: 100 }]));
    expect(line(data, 1)).toMatchObject({ status: "found", costArticle: "Комиссия банка" });
    expect(data.notes.join(" ")).toMatch(/Счёт затрат 7310.*Комиссия банка.*образцу/);
    expect(data.writeWith).toMatchObject({
      args: expect.objectContaining({ sampleRef: id(300), expenseAccount: "7310", costArticle: ART2 }),
    });
    expect(data.ready).toBe(true);
  });

  it("явная статья бухгалтера приоритетнее образца из второй строки", async () => {
    const { prepare } = setup(
      storeWith([receipt(300, [svcLine(SERVICE2, ACC_7210, ART, 1), svcLine(SERVICE, ACC_7310, ART2, 2)])]),
    );
    const data = await prepare(
      draftFor([{ nomenclature: SERVICE, price: 100, cost_article: "прочие расходы" }]),
    );
    // Статья — явная, счёт — из совпавшей второй строки образца.
    expect(line(data, 1)).toMatchObject({ costArticle: "Прочие расходы" });
    expect(data.writeWith!.args).toMatchObject({ expenseAccount: "7310", costArticle: ART });
    expect(data.ready).toBe(true);
  });

  it("конфликт двух строк: разные счета у совпадающих услуг — ничего не переносим", async () => {
    const { prepare } = setup(
      storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART, 1), svcLine(SERVICE2, ACC_7310, ART2, 2)])]),
    );
    const data = await prepare(
      draftFor([
        { nomenclature: SERVICE_NAME, price: 100 },
        { nomenclature: SERVICE2_NAME, price: 50 },
      ]),
    );
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/не переносим/);
    expect(data.notes.join(" ")).toMatch(/разные счета затрат/);
    expect(line(data, 1).costArticle).toBeUndefined();
    expect(line(data, 2).costArticle).toBeUndefined();
    expect(data.questions.map((q) => q.field)).toContain("services[0].cost_article");
    expect(data.questions.map((q) => q.field)).toContain("services[1].cost_article");
  });

  it("удалённая статья в образце — не подсказываем, требуем явную", async () => {
    const { prepare } = setup(storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART_DELETED)])]));
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/не переносим/);
    expect(data.notes.join(" ")).toMatch(/удалена или недоступна/);
    // Архивное название в подсказку не попадает.
    expect(data.notes.join(" ")).not.toMatch(/Удалённая статья/);
    expect(line(data, 1).costArticle).toBeUndefined();
    expect(data.questions.map((q) => q.field)).toContain("services[0].cost_article");
  });

  it("статья-группа в образце — не подсказываем, требуем явную", async () => {
    const { prepare } = setup(storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART_FOLDER)])]));
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/группа, а не элемент/);
    expect(line(data, 1).costArticle).toBeUndefined();
  });

  it("в образце нет даты — наследования нет", async () => {
    const { prepare } = setup(storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART)], { Date: "" })]));
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/нет даты у образца/);
    expect(line(data, 1).costArticle).toBeUndefined();
  });

  it("пропуски полей: нет валюты у образца при явной валюте — конфликт, без переноса", async () => {
    const noCurrency = receipt(300, [svcLine(SERVICE, ACC_7210, ART)]);
    delete noCurrency["ВалютаДокумента_Key"];
    const { prepare } = setup(storeWith([noCurrency]));
    const data = await prepare({
      documentType: "services_receipt",
      draft: {
        counterparty: SUPPLIER,
        contract: SUP_CONTRACT,
        currency: "USD",
        services: [{ nomenclature: SERVICE, price: 100 }],
      },
    });
    expect(field(data, "currency")).toMatchObject({ status: "found", name: "USD" });
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/нет данных о валюте/);
    expect(line(data, 1).costArticle).toBeUndefined();
  });

  it("в образце нет услуги черновика — ничего не переносим", async () => {
    const { prepare } = setup(storeWith([receipt(300, [svcLine(SERVICE2, ACC_7210, ART)])]));
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/нет услуги черновика/);
    expect(line(data, 1).costArticle).toBeUndefined();
  });
});

describe("строгая проверка счёта и статьи образца (honorSelect)", () => {
  function setupStrict(store: Store) {
    const f = fake1C({ store, readOnly: false, honorSelect: true });
    const prepare = async (args: Row) => {
      const r = await f.call("read.document.prepare_document", { date: DATE, ...args });
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      return (r.structuredContent ?? {}) as unknown as DocumentPreparation;
    };
    return { f, prepare };
  }

  const chart = (store: Store) => store.ChartOfAccounts_Типовой!;
  const withChart = (store: Store, ref: string, patch: Row): Store => {
    store.ChartOfAccounts_Типовой = chart(store).map((r) => (r["Ref_Key"] === ref ? { ...r, ...patch } : r));
    return store;
  };

  it("позитив со строгим чтением: реальная структура строк и счёта — ready", async () => {
    const { prepare } = setupStrict(storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART)])]));
    const data = await prepare(draftFor([{ nomenclature: SERVICE_NAME, price: 100 }]));
    expect(line(data, 1)).toMatchObject({ status: "found", costArticle: "Прочие расходы" });
    expect(data.writeWith).toMatchObject({
      args: expect.objectContaining({ sampleRef: id(300), expenseAccount: "7210", costArticle: ART }),
    });
    expect(data.ready).toBe(true);
  });

  it("ложный GUID счёта (нет в плане счетов) — конфликт, без переноса", async () => {
    const { prepare } = setupStrict(storeWith([receipt(300, [svcLine(SERVICE, id(999), ART)])]));
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/не переносим/);
    expect(data.notes.join(" ")).toMatch(/недоступен/);
    expect(line(data, 1).costArticle).toBeUndefined();
    expect(data.questions.map((q) => q.field)).toContain("services[0].cost_article");
  });

  it("удалённый счёт (DeletionMark) — конфликт, без переноса", async () => {
    const s = withChart(storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART)])]), ACC_7210, {
      DeletionMark: true,
    });
    const { prepare } = setupStrict(s);
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/недоступен/);
    expect(line(data, 1).costArticle).toBeUndefined();
  });

  it("у счёта нет признака DeletionMark — использовать нельзя", async () => {
    const s = storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART)])]);
    s.ChartOfAccounts_Типовой = chart(s).map((r) =>
      r["Ref_Key"] === ACC_7210
        ? {
            Ref_Key: r["Ref_Key"],
            Code: r["Code"],
            Description: r["Description"],
            ЗапретитьИспользоватьВПроводках: false,
          }
        : r,
    );
    const { prepare } = setupStrict(s);
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/не переносим/);
    expect(data.notes.join(" ")).toMatch(/недоступен/);
    expect(line(data, 1).costArticle).toBeUndefined();
  });

  it("счёт запрещён для проводок — конфликт, без переноса", async () => {
    const s = withChart(storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART)])]), ACC_7210, {
      ЗапретитьИспользоватьВПроводках: true,
    });
    const { prepare } = setupStrict(s);
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/запрещён для использования в проводках/);
    expect(line(data, 1).costArticle).toBeUndefined();
  });

  it("ложный GUID статьи (нет в справочнике) — конфликт, без переноса", async () => {
    const { prepare } = setupStrict(storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, id(299))])]));
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/не переносим/);
    expect(data.notes.join(" ")).toMatch(/удалена или недоступна/);
    expect(line(data, 1).costArticle).toBeUndefined();
    expect(data.questions.map((q) => q.field)).toContain("services[0].cost_article");
  });

  it("две услуги, совпала одна — переноса на вторую нет", async () => {
    const { prepare } = setupStrict(storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART)])]));
    const data = await prepare(
      draftFor([
        { nomenclature: SERVICE, price: 100 },
        { nomenclature: SERVICE2, price: 50 },
      ]),
    );
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/нет всех услуг черновика/);
    expect(line(data, 1).costArticle).toBeUndefined();
    expect(line(data, 2).costArticle).toBeUndefined();
    expect(data.questions.map((q) => q.field)).toContain("services[0].cost_article");
    expect(data.questions.map((q) => q.field)).toContain("services[1].cost_article");
  });

  it("десять неподходящих ссылок — счета и статьи читаются по одной пачке, а не 20 GET", async () => {
    const receipts = Array.from({ length: 10 }, (_, k) =>
      receipt(400 + k, [svcLine(SERVICE, id(900 + k), ART)], { Number: `0000000${400 + k}` }),
    );
    const { f, prepare } = setupStrict(storeWith(receipts));
    const data = await prepare(draftFor([{ nomenclature: SERVICE, price: 100 }]));
    expect(data.ready).toBe(false);
    expect(data.writeWith).toBeUndefined();
    const chartGets = f.gets.filter((g) => g.startsWith("ChartOfAccounts_Типовой"));
    const articleGets = f.gets.filter((g) => g.startsWith("Catalog_СтатьиЗатрат"));
    expect(chartGets).toHaveLength(1);
    expect(articleGets).toHaveLength(1);
  });
});

describe("поступление без строк: входящие ЭСФ поставщика", () => {
  const ESF = "Document_ЭСФ";
  const SF = "Document_СчетФактураПолученный";
  const esf = (n: number, day: string, extra: Row = {}): Row => ({
    Ref_Key: id(n),
    Number: String(n),
    Date: day + "T00:00:00",
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: SUPPLIER,
    Направление: "Входящий",
    СуммаДокумента: 1000 + n,
    СчетФактура: "",
    СчетФактура_Type: "StandardODATA.Undefined",
    РегистрационныйНомер: "ESF-" + n,
    ДатаОборота: day + "T00:00:00",
    Статус: "Доставленный",
    Состояние: "ПринятОтПоставщика",
    ...extra,
  });
  const invoice = (n: number, basis: string): Row => ({
    Ref_Key: id(n),
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ДокументОснование: basis,
    ДокументОснование_Type: basis ? "StandardODATA." + RECEIPT : "StandardODATA.Undefined",
    ДокументыОснования: [],
  });
  const linked = (n: number) => ({ СчетФактура: id(n), СчетФактура_Type: "StandardODATA." + SF });

  it("возвращает ЭСФ без поступления вместо вопроса о строках", async () => {
    const store = storeWith([receipt(300, [svcLine(SERVICE, ACC_7210, ART)])]);
    store[SF] = [invoice(701, id(300)), invoice(702, "")];
    store[ESF] = [
      esf(601, "2026-11-20", linked(701)), // уже с поступлением
      esf(602, "2026-12-03"),
      esf(603, "2026-12-01", linked(702)), // счёт-фактура есть, поступления нет
      esf(604, "2026-12-02", { Контрагент_Key: id(1) }),
      esf(605, "2026-12-02", { Направление: "Исходящий" }),
    ];
    const f = fake1C({ store, readOnly: false });
    const body = { target: "purchases", organization: ORG, date: DATE };
    const data = (await prepareRest(f.conn, {
      ...body,
      draft: { counterparty: SUPPLIER },
    })) as unknown as Row;
    expect((data.incomingEsf as Row).items).toEqual([
      expect.objectContaining({ id: id(602), number: "602", amount: 1602, registrationNumber: "ESF-602" }),
      expect.objectContaining({ id: id(603) }),
    ]);
    const questions = data.questions as Row[];
    expect(questions[0]).toMatchObject({ field: "incomingEsf", text: "По какой ЭСФ оформить поступление?" });
    expect(questions.map((q) => q.field)).not.toContain("lines");
    expect(data.ready).toBe(false);

    // Строки названы — человек оформляет вручную, журнал ЭСФ не читаем.
    const manual = (await prepareRest(f.conn, {
      ...body,
      draft: {
        counterparty: SUPPLIER,
        lines: [{ kind: "service", nomenclature: SERVICE, quantity: 1, price: 5 }],
      },
    })) as unknown as Row;
    expect(manual.incomingEsf).toBeUndefined();
  });

  it("база без ЭСФ и поставщик без ЭСФ — прежний вопрос о строках", async () => {
    const f = fake1C({ store: storeWith([]), readOnly: false });
    const data = (await prepareRest(f.conn, {
      target: "purchases",
      organization: ORG,
      date: DATE,
      draft: { counterparty: SUPPLIER },
    })) as unknown as Row;
    expect(data.incomingEsf).toBeUndefined();
    expect((data.questions as Row[]).map((q) => q.field)).toContain("lines");
  });
});
