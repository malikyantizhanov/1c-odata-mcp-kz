import { describe, expect, it } from "vitest";
import { getResource } from "../src/core/registry/index.js";
import { decodeCursor, encodeCursor, orderBy, parseListQuery, queryHash } from "../src/core/query.js";
import { fieldSpecOf, toApi, toOnec } from "../src/core/mapping.js";
import { baseStore, fake1C, ORG, BUYER, CONTRACT, KZT, id } from "./support/fake-1c.js";

/** Грамматика запросов ядра (план §4) и маппинг полей (DECISIONS #5). */

const sales = getResource("sales")!;
const catalogs = getResource("counterparties")!;
const salesProps = new Set([
  "Ref_Key",
  "Number",
  "Date",
  "Posted",
  "DeletionMark",
  "Организация_Key",
  "Контрагент_Key",
  "ДоговорКонтрагента_Key",
  "СуммаДокумента",
  "ВалютаДокумента_Key",
  "Комментарий",
  "Склад_Key",
  "ВидОперации",
]);

const problem = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as { problem?: Record<string, unknown> }).problem;
  }
  throw new Error("ожидалась ошибка");
};

describe("фильтры списков: синонимы с прода", () => {
  it.each([
    ["counterpartyRef", BUYER, "counterparty", BUYER],
    ["контрагент", BUYER, "counterparty", BUYER],
    ["Контрагент_Key", BUYER, "counterparty", BUYER],
    ["postedOnly", "true", "posted", "true"],
    ["postedOnly", "false", "posted", "any"],
    ["проведен", "false", "posted", "false"],
    ["minAmount", "1000", "amountMin", "1000"],
    ["maxAmount", "2000,5", "amountMax", "2000.5"],
    ["purposeContains", "аренда", "purpose", "аренда"],
    ["commentContains", "ZZ-TEST", "comment", "ZZ-TEST"],
    ["includeDeleted", "true", "deleted", "include"],
    ["DeletionMark", "true", "deleted", "only"],
    ["dateFrom", "2026-11-01", "from", "2026-11-01"],
    ["с", "2026-11-01", "from", "2026-11-01"],
    ["по", "2026-11-30T00:00:00", "to", "2026-11-30"],
    ["номер", "123", "number", "123"],
    ["query", "12", "numberContains", "12"],
    ["sum", "500", "amount", "500"],
  ])("%s=%s → %s=%s с предупреждением autocorrected", (param, value, canonical, expected) => {
    const resource = param === "purposeContains" ? getResource("payment-orders-outgoing")! : sales;
    const props = param === "purposeContains" ? new Set([...salesProps, "НазначениеПлатежа"]) : salesProps;
    const q = parseListQuery(resource, { [param]: value }, props);
    expect(q.filters[canonical]).toBe(expected);
    expect(q.warnings).toEqual([
      expect.objectContaining({ code: "autocorrected", from: param, to: canonical }),
    ]);
  });

  it("справочники: query/search → q, includeFolders → folders, owner_key → owner, per_page → limit", () => {
    const q = parseListQuery(
      catalogs,
      { query: "ТОО", includeFolders: "true", owner_key: ORG, per_page: "5" },
      new Set(["Ref_Key", "Description", "Code", "IsFolder", "DeletionMark", "ИдентификационныйКодЛичности"]),
    );
    expect(q.filters).toMatchObject({ q: "ТОО", folders: "include", owner: ORG });
    expect(q.limit).toBe(5);
    expect(q.warnings.map((w) => w.to)).toEqual(["q", "folders", "owner", "limit"]);
  });

  it("сотрудники: includeDismissed=true → status=all", () => {
    const q = parseListQuery(getResource("employees")!, { includeDismissed: true }, new Set());
    expect(q.filters.status).toBe("all");
  });

  it("неизвестный фильтр — 422 unknown_filter с допустимыми значениями, запрос не выполняется", () => {
    const p = problem(() => parseListQuery(sales, { vatRate: "16" }, salesProps))!;
    expect(p).toMatchObject({ code: "unknown_filter", status: 422, param: "vatRate" });
    expect(p.allowedValues).toEqual(expect.arrayContaining(["from", "to", "counterparty", "posted"]));
  });

  it("неприменимый к объекту фильтр (нет поля в $metadata) — 422, а не тихий пропуск", () => {
    const cash = getResource("cash-receipts")!;
    const props = new Set(["Ref_Key", "Number", "Date", "Posted", "DeletionMark", "Касса_Key"]);
    expect(problem(() => parseListQuery(cash, { contract: CONTRACT }, props))).toMatchObject({
      code: "unknown_filter",
      status: 422,
    });
    // counterparty: нет ни Контрагент_Key, ни составного Контрагент — тоже 422 (7,5 % тихих пропусков на проде).
    expect(problem(() => parseListQuery(cash, { counterpartyRef: BUYER }, props))).toMatchObject({
      code: "unknown_filter",
      param: "counterpartyRef",
    });
    // Составное поле Контрагент (без _Key) — фильтр применим.
    expect(
      parseListQuery(cash, { counterparty: BUYER }, new Set([...props, "Контрагент"])).filters.counterparty,
    ).toBe(BUYER);
  });

  it("синоним и канонический параметр с разными значениями — 422 conflicting_params", () => {
    expect(
      problem(() => parseListQuery(sales, { counterparty: BUYER, counterpartyRef: ORG }, salesProps)),
    ).toMatchObject({
      code: "conflicting_params",
    });
  });

  it.each([
    [{ from: "2026-13-01" }, "invalid_value"],
    [{ from: "2026-12-01", to: "2026-11-01" }, "invalid_value"],
    [{ limit: "0" }, "invalid_value"],
    [{ posted: "maybe" }, "invalid_value"],
    [{ amountMin: "много" }, "invalid_value"],
    [{ deleted: "all" }, "invalid_value"],
  ])("неверное значение %o — 422 %s", (query, code) => {
    expect(problem(() => parseListQuery(sales, query, salesProps))).toMatchObject({ code, status: 422 });
  });

  it("контрагент по БИН и названию принимается (разрешается в ядре), организация — по БИН и названию", () => {
    const q = parseListQuery(sales, { counterparty: "240440007327", organization: "Aru Market" }, salesProps);
    expect(q.filters).toMatchObject({ counterparty: "240440007327", organization: "Aru Market" });
    expect(parseListQuery(sales, { counterparty: "TRADESPACE" }, salesProps).filters.counterparty).toBe(
      "TRADESPACE",
    );
  });

  it("e-docs: direction — только Входящий|Исходящий; status — строка статуса 1С", () => {
    const esf = getResource("e-invoices")!;
    const props = new Set(["Ref_Key", "Date", "Posted", "DeletionMark", "Направление", "Статус"]);
    expect(
      parseListQuery(esf, { direction: "Входящий", status: "Подтвержден" }, props).filters,
    ).toMatchObject({
      direction: "Входящий",
      status: "Подтвержден",
    });
    expect(parseListQuery(esf, { direction: "входящий" }, props).filters.direction).toBe("Входящий");
    expect(problem(() => parseListQuery(esf, { direction: "Боковой" }, props))).toMatchObject({
      code: "invalid_value",
      allowedValues: ["Входящий", "Исходящий"],
    });
    expect(
      problem(() => parseListQuery(esf, { status: "Подтвержден" }, new Set(["Ref_Key", "Date"]))),
    ).toMatchObject({
      code: "unknown_filter",
      param: "status",
    });
  });

  it("регистры: отбор по измерению именем 1С допустим, неизвестное имя — 422", () => {
    const rates = getResource("exchange-rates")!;
    const props = new Set(["Period", "Валюта_Key", "Курс", "Кратность"]);
    expect(parseListQuery(rates, { Кратность: "1" }, props).attributeFilters).toEqual({ Кратность: "1" });
    // Реквизит, у которого есть канонический фильтр, — через него (с предупреждением).
    expect(parseListQuery(rates, { Валюта_Key: KZT }, props).filters).toEqual({ currency: KZT });
    expect(problem(() => parseListQuery(rates, { Курсс: "1" }, props))).toMatchObject({
      code: "unknown_filter",
    });
  });

  it("offset — устаревший алиас продолжения с предупреждением", () => {
    const q = parseListQuery(sales, { offset: "10" }, salesProps);
    expect(q.offset).toBe(10);
    expect(q.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "deprecated_param" })]),
    );
  });
});

describe("несколько ИИН одним отбором", () => {
  const people = getResource("counterparties")!;
  const props = new Set([
    "Ref_Key",
    "Description",
    "ИдентификационныйКодЛичности",
    "DeletionMark",
    "IsFolder",
  ]);

  it("принимает список через запятую и повторённый параметр", () => {
    expect(parseListQuery(people, { bin: "000101500001,000101600008" }, props).filters.bin).toBe(
      "000101500001,000101600008",
    );
    expect(parseListQuery(people, { bin: ["000101500001", "000101600008"] }, props).filters.bin).toBe(
      "000101500001,000101600008",
    );
  });

  it("больше 20 значений — отказ, а не тихое урезание", () => {
    const many = Array.from({ length: 21 }, (_, n) => String(100000000000 + n)).join(",");
    expect(() => parseListQuery(people, { bin: many }, props)).toThrow(/не больше 20/);
  });

  it("владельцев можно назвать списком до 40, каждый — ссылка", () => {
    const ids = Array.from({ length: 41 }, (_, n) => id(600 + n));
    expect(parseListQuery(catalogs, { owner: ids.slice(0, 40) }).filters.owner).toBe(
      ids.slice(0, 40).join(","),
    );
    expect(() => parseListQuery(catalogs, { owner: ids.join(",") })).toThrow(/не больше 40/);
    expect(() => parseListQuery(catalogs, { owner: `${ids[0]},ТОО` })).toThrow(/ожидается id/);
  });

  it("у отбора с одним значением список по-прежнему не принимается", () => {
    expect(() => parseListQuery(people, { code: ["1", "2"] }, props)).toThrow(/несколько раз/);
  });
});

describe("сортировка и курсор", () => {
  it("whitelist, тай-брейк id, 1С-формы принимаются", () => {
    expect(orderBy(sales, undefined, salesProps)).toEqual({
      orderby: "Date desc,Number desc,Ref_Key",
      applied: "-date,-number,id",
    });
    expect(orderBy(sales, "-amount", salesProps).orderby).toBe("СуммаДокумента desc,Ref_Key");
    expect(orderBy(sales, "Date asc", salesProps).applied).toBe("date,id");
    expect(orderBy(catalogs, undefined, new Set(["Ref_Key", "Description", "Code"])).orderby).toBe(
      "Description,Ref_Key",
    );
    expect(problem(() => orderBy(sales, "vatRate", salesProps))).toMatchObject({
      code: "unknown_sort",
      status: 422,
    });
  });

  it("курсор привязан к фильтрам: тот же запрос — позиция, другой — 422 cursor_mismatch, мусор — 422", () => {
    const q1 = parseListQuery(sales, { from: "2026-11-01" }, salesProps);
    const cursor = encodeCursor(50, queryHash(sales, q1));
    expect(parseListQuery(sales, { from: "2026-11-01", cursor }, salesProps).offset).toBe(50);
    expect(problem(() => parseListQuery(sales, { from: "2026-10-01", cursor }, salesProps))).toMatchObject({
      code: "cursor_mismatch",
    });
    expect(problem(() => decodeCursor("garbage", "x"))).toMatchObject({ code: "invalid_value" });
  });
});

describe("маппинг полей ответа (DECISIONS #5)", () => {
  it("документ: общие поля по-английски, ссылки {id, type}, остальное — attributes, табличные части — tables", () => {
    const row = {
      Ref_Key: id(500),
      Number: "0000-000123",
      Date: "2026-11-28T10:00:00",
      Posted: true,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент: BUYER,
      Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
      ДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
      СуммаДокумента: 120000,
      ВалютаДокумента_Key: KZT,
      СуммаНДСДокумента: 12857.14,
      Склад_Key: id(9),
      DataVersion: "AAAAAAAAAAE=",
      Товары: [{ LineNumber: "1", Количество: 2 }],
    };
    const props = new Set(Object.keys(row));
    expect(toApi(sales, row, props)).toEqual({
      id: id(500),
      number: "0000-000123",
      date: "2026-11-28T10:00:00",
      posted: true,
      deleted: false,
      organization: { id: ORG, type: "catalogs/organizations" },
      counterparty: { id: BUYER, type: "catalogs/counterparties", onecType: "Catalog_Контрагенты" },
      contract: null,
      amount: 120000,
      currency: { id: KZT, type: "catalogs/currencies" },
      vat: 12857.14,
      version: "AAAAAAAAAAE=",
      attributes: { Склад_Key: id(9) },
      tables: { Товары: [{ LineNumber: "1", Количество: 2 }] },
    });
  });

  it("договор: number/date — НомерДоговора/ДатаДоговора, контрагент — владелец", () => {
    const contracts = getResource("contracts")!;
    const row = {
      Ref_Key: CONTRACT,
      Description: "Договор б/н",
      НомерДоговора: "б/н",
      ДатаДоговора: "2026-10-08T00:00:00",
      Owner_Key: BUYER,
      Организация_Key: ORG,
      ВидДоговора: "СПокупателем",
    };
    expect(toApi(contracts, row, new Set(Object.keys(row)))).toMatchObject({
      id: CONTRACT,
      name: "Договор б/н",
      number: "б/н",
      date: "2026-10-08T00:00:00",
      counterparty: { id: BUYER, type: "catalogs/counterparties" },
      organization: { id: ORG },
      attributes: { ВидДоговора: "СПокупателем" },
    });
  });

  it("синонимы общих полей на входе", () => {
    expect(fieldSpecOf(sales, "counterpartyRef")?.name).toBe("counterparty");
    expect(fieldSpecOf(sales, "Сумма")?.name).toBe("amount");
    expect(fieldSpecOf(sales, "комментарий")?.name).toBe("comment");
    expect(fieldSpecOf(sales, "vatRate")).toBeUndefined();
  });
});

describe("маппинг полей записи", () => {
  const store = () => {
    const s = baseStore();
    s["Document_РеализацияТоваровУслуг"] = [
      {
        Ref_Key: id(600),
        Number: "1",
        Date: "2026-11-01T00:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        ДоговорКонтрагента_Key: CONTRACT,
        СуммаДокумента: 0,
        Комментарий: "",
      },
    ];
    return fake1C({ store: s });
  };

  it("английские имена и синонимы → реквизиты 1С с предупреждением; ссылки {id, type} → _Key", async () => {
    const f = store();
    const out = await toOnec(
      f.conn,
      sales,
      "Document_РеализацияТоваровУслуг",
      {
        counterpartyRef: { id: BUYER, type: "catalogs/counterparties" },
        contract: CONTRACT,
        comment: "ZZ-TEST",
        Сумма: 10,
      },
      { editing: false },
    );
    expect(out.fields).toMatchObject({
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      Комментарий: "ZZ-TEST",
      СуммаДокумента: 10,
    });
    expect(out.warnings.map((w) => `${String(w.from)}→${String(w.to)}`)).toEqual([
      "counterpartyRef→counterparty",
      "Сумма→amount",
    ]);
  });

  it("posted/deleted/id не пишутся полем — 422 read_only_field с подсказкой действия", async () => {
    const f = store();
    await expect(
      toOnec(f.conn, sales, "Document_РеализацияТоваровУслуг", { posted: true }, { editing: false }),
    ).rejects.toMatchObject({ problem: { code: "read_only_field", status: 422 } });
  });

  it("неизвестное поле — 422 unknown_field с ближайшим именем", async () => {
    const f = store();
    await expect(
      toOnec(f.conn, sales, "Document_РеализацияТоваровУслуг", { Коментарий: "x" }, { editing: false }),
    ).rejects.toMatchObject({ problem: { code: "unknown_field", suggestion: "Комментарий" } });
  });
});
