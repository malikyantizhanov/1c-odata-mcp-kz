import { describe, expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { connectionToolCaller } from "../src/rest/tool-caller.js";
import { baseStore, BIN, BUYER, fake1C, id, ORG, type Row } from "./support/fake-1c.js";

const period = { from: "2026-10-01", to: "2026-10-31" };
const account = "12";
const cpName = "ЖШС «Құрылыс Әлемі»";
const query = 'ТОО "Курылыс Алеми"';
const expected = { id: BUYER, name: cpName, bin: BIN };
const other = id(101);
const otherBin = "123456789012";
const reg = "AccountingRegister_Типовой";
const doc = "Document_РеализацияТоваровУслуг";

function setup({ duplicate = false, polymorphic = false, catalog = "Контрагенты" } = {}) {
  const store = baseStore();
  const cp = {
    Ref_Key: BUYER,
    Description: cpName,
    НаименованиеПолное: "ТОО Строительный мир",
    ИдентификационныйКодЛичности: BIN,
    DeletionMark: false,
    IsFolder: false,
  };
  store.Catalog_Контрагенты = [
    { ...cp, Ref_Key: id(103), IsFolder: true },
    { ...cp, Ref_Key: id(104), DeletionMark: true },
    {
      ...cp,
      Ref_Key: other,
      Description: "Құрылыс плюс",
      НаименованиеПолное: "",
      ИдентификационныйКодЛичности: otherBin,
    },
    cp,
    ...(duplicate
      ? [{ ...cp, Ref_Key: id(105), Description: query, ИдентификационныйКодЛичности: otherBin }]
      : []),
  ];
  store.ChartOfAccounts_Типовой = [
    {
      Ref_Key: id(400),
      Code: "1210",
      Description: "Расчеты",
      DeletionMark: false,
      ExtDimensionTypes: [{ LineNumber: 1, ExtDimensionType_Key: id(401) }],
    },
  ];
  store.ChartOfCharacteristicTypes_ВидыСубконтоТиповые = [
    {
      Ref_Key: id(401),
      Description: catalog,
      ValueType: { Types: ["CatalogRef." + catalog] },
    },
  ];
  store[reg] = [];
  const balance = (amount: number, dims: Row) => ({
    Account_Key: id(400),
    СуммаOpeningBalanceDr: 0,
    СуммаOpeningBalanceCr: 0,
    СуммаTurnoverDr: amount,
    СуммаTurnoverCr: 0,
    СуммаClosingBalanceDr: amount,
    СуммаClosingBalanceCr: 0,
    ...dims,
  });
  store[reg + "/BalanceAndTurnovers"] = [
    balance(999, { ExtDimension1: other }),
    balance(10.01, {
      ExtDimension1: BUYER,
      ExtDimension1_Type: "StandardODATA.Catalog_Контрагенты",
      ExtDimension2: "A",
    }),
    balance(20.02, {
      ExtDimension3: BUYER,
      ExtDimension3_Type: "StandardODATA.Catalog_Контрагенты",
      ExtDimension2: "B",
    }),
  ];
  const entry = {
    Active: true,
    AccountDr_Key: id(400),
    Period: "2026-10-01T10:00:00",
    Recorder_Type: "StandardODATA." + doc,
  };
  store[reg + "/RecordsWithExtDimensions"] = [
    { ...entry, Recorder: id(201), ExtDimensionDr3: BUYER, Сумма: 30.03 },
    { ...entry, Recorder: id(202), ExtDimensionDr1: other, ExtDimensionCr1: BUYER, Сумма: 999 },
  ];
  const sale = (ref: string, party: string, deleted = false) => ({
    Ref_Key: ref,
    Number: "001",
    Date: entry.Period,
    Организация_Key: ORG,
    Posted: false,
    DeletionMark: deleted,
    СуммаДокумента: 50,
    Комментарий: "Аванс",
    ВидОперации: "Продажа",
    ...(polymorphic ? { Контрагент: "{" + party + "}" } : { Контрагент_Key: party }),
  });
  store[doc] = [sale(id(202), other), sale(id(203), BUYER, true), sale(id(201), BUYER)];
  if (catalog !== "Контрагенты") {
    store["Catalog_" + catalog] = [
      { Ref_Key: id(402), Description: cpName, DeletionMark: false, Физлицо_Key: id(403) },
    ];
    store.Catalog_ФизическиеЛица = [{ Ref_Key: id(403), Description: cpName, ИИН: BIN, DeletionMark: false }];
    store[reg + "/BalanceAndTurnovers"]!.push(balance(42, { ExtDimension2: id(402) }));
  }
  const f = fake1C({ store, honorSelect: true });
  f.conn.behavior.pageSize = 1;
  const callTool = connectionToolCaller(f.conn);
  const get = (report: string, params: Row) =>
    dispatch(
      { conn: f.conn, channel: "http", callTool },
      { method: "GET", path: "/v1/reports/" + report, query: { account, ...period, ...params } },
    );
  const search = (params: Row) => callTool("read.document.search_documents", { entitySet: doc, ...params });
  return { ...f, get, search };
}

describe.each(["trial-balance", "account-card"])("REST %s", (report) => {
  it.each([BIN, query, BUYER, "Строительный мир"])("counterparty=%s", async (counterparty) => {
    const { get } = setup();
    const response = await get(report, { counterparty });
    expect(response.body).toMatchObject({ appliedFilters: { subconto: expected } });
    expect(response.status).toBe(200);
    if (report === "trial-balance") {
      expect(response.body).toMatchObject({
        appliedFilters: { byAnalytics: true },
        totals: { debitTurnover: 30.03, closingNet: 30.03 },
        data: {
          closingDebit: 30.03,
          accounts: [{ code: "1210", debitTurnover: 30.03 }],
          analytics: [
            { analytics: ["B", cpName], closingDebit: 20.02 },
            { analytics: [cpName, "A"], closingDebit: 10.01 },
          ],
        },
      });
    } else {
      expect(response.body).toMatchObject({
        data: { documents: 1, rows: [{ documentRef: id(201), debit: 30.03 }] },
      });
    }
  });

  it("не маскирует совпадение со следующей страницы, исключает папки и удалённых", async () => {
    const { get, gets } = setup({ duplicate: true });
    const res = await get(report, { counterparty: query });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      code: "ambiguous_reference",
      field: "subconto",
      allowedValues: [`${cpName} (БИН ${BIN}, id ${BUYER})`, `${query} (БИН ${otherBin}, id ${id(105)})`],
    });
    expect(gets.some((p) => p.includes("$skip=1"))).toBe(true);
    expect(gets.some((p) => p.startsWith(reg))).toBe(false);
  });

  it.each(["Нет такого", "999999999999", id(104), id(103)])(
    "отклоняет %s до запроса регистра",
    async (counterparty) => {
      const { get, gets } = setup();
      const res = await get(report, { counterparty });
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({ code: "not_found", field: "subconto" });
      expect(gets.some((p) => p.startsWith(reg))).toBe(false);
    },
  );
});

it("ОСВ REST различает одноимённые организации по фактическому Ref_Key", async () => {
  const { get, store } = setup();
  const secondOrg = id(500);
  const firstOrg = store.Catalog_Организации![0]!;
  store.Catalog_Организации!.push({ ...firstOrg, Ref_Key: secondOrg });
  const rows = store[reg + "/BalanceAndTurnovers"]!;
  rows[1]!.Организация_Key = ORG;
  rows[2]!.Организация_Key = secondOrg;
  for (const [organization, closingDebit] of [
    [ORG, 10.01],
    [secondOrg, 20.02],
  ] as const) {
    const response = await get("trial-balance", { organization });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      appliedFilters: { organization },
      data: { organization: firstOrg.Description, organizationRef: organization, closingDebit },
    });
  }
});

it("ОСВ: курсор при периоде по умолчанию, итоги по всем страницам, принудительная аналитика", async () => {
  const { get } = setup();
  const params = { контрагент: BIN, limit: 1, byAnalytics: false, from: undefined, to: undefined };
  const first = (await get("trial-balance", params)).body as { page: { nextCursor: string } };
  expect(first).toMatchObject({
    appliedFilters: { byAnalytics: true },
    totals: { closingDebit: 30.03 },
    page: { hasMore: true },
    data: { analytics: [{ closingDebit: 20.02 }], totalCount: 2 },
  });
  const second = await get("trial-balance", { ...params, cursor: first.page.nextCursor });
  expect(second.body).toMatchObject({
    totals: { closingDebit: 30.03 },
    page: { complete: true },
    data: { analytics: [{ closingDebit: 10.01 }] },
  });
});

it("ОСВ: при отсутствии движений не подставляет общие суммы", async () => {
  const { get, store } = setup();
  store[reg + "/BalanceAndTurnovers"]!.splice(1);
  expect((await get("trial-balance", { subconto: BIN })).body).toMatchObject({
    totals: { closingDebit: 0, debitTurnover: 0 },
    data: { analytics: [], accounts: [], closingDebit: 0 },
  });
});

it.each([
  ["Номенклатура", query],
  ["Сотрудники", BIN],
  ["ПроизвольнаяАналитика", query],
])("ОСВ: справочник %s из плана при одноимённом контрагенте", async (catalog, value) => {
  const { get } = setup({ catalog });
  expect((await get("trial-balance", { субконто: value })).body).toMatchObject({
    appliedFilters: { subconto: { id: id(402), name: cpName } },
    totals: { closingDebit: 42 },
  });
});

describe("MCP search_documents", () => {
  it.each([
    { counterparty: query },
    { counterparty: BIN },
    { counterpartyRef: query },
    { counterpartyRef: BIN },
    { counterparty: BUYER },
  ])("разрешает %o и показывает фактические отборы", async (params) => {
    const { search } = setup();
    const r = await search({
      ...params,
      ...period,
      organization: ORG,
      posted: "false",
      minAmount: 0,
      maxAmount: 50,
      commentContains: " Аванс ",
      operationKind: "Продажа",
      purposeContains: "нет поля",
    });
    expect(r.structuredContent).toMatchObject({
      rows: [{ ref: id(201) }],
      count: 1,
      unsupportedFilters: ["НазначениеПлатежа"],
      appliedFilters: {
        counterparty: expected,
        organization: { id: ORG, name: "Aru Market ИП" },
        period,
        posted: false,
        deleted: false,
        minAmount: 0,
        maxAmount: 50,
        commentContains: "Аванс",
        operationKind: "Продажа",
      },
    });
    expect(r.structuredContent?.appliedFilters).not.toHaveProperty("purposeContains");
  });
  it("применяет разрешённую ссылку на стороне коннектора для составного поля", async () => {
    const { search } = setup({ polymorphic: true });
    const r = await search({ counterpartyRef: query });
    expect(r.structuredContent).toMatchObject({
      rows: [{ ref: id(201) }],
      appliedFilters: { counterparty: expected, posted: "any" },
    });
  });
  it("перечисляет активных кандидатов и не ищет документы без отбора", async () => {
    const { search, gets } = setup({ duplicate: true });
    const r = await search({ counterpartyRef: query });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.structuredContent)).toContain(`БИН ${BIN}, Ref_Key ${BUYER}`);
    expect(JSON.stringify(r.structuredContent)).toContain(`БИН ${otherBin}, Ref_Key ${id(105)}`);
    expect(gets.some((p) => p.startsWith(doc))).toBe(false);
  });
  it.each(["Неизвестный", id(104), id(103)])("не находит %s", async (counterparty) => {
    const { search } = setup();
    const r = await search({ counterparty });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.structuredContent)).toContain("не найден");
  });
});

it("пустой отбор не превращается в ОСВ всей базы", async () => {
  const { get, gets } = setup();
  const response = await get("trial-balance", { counterparty: "  " });
  expect(response.status).toBe(422);
  expect(response.body).toMatchObject({ field: "subconto", code: "invalid_value" });
  expect(gets).toHaveLength(0);
});

it("проверяет все типы составного субконто и не пропускает удалённый GUID", async () => {
  const { get, store } = setup();
  store.ChartOfCharacteristicTypes_ВидыСубконтоТиповые![0]!.ValueType = {
    Types: ["CatalogRef.Номенклатура", "CatalogRef.Контрагенты", "DocumentRef.РеализацияТоваровУслуг"],
  };
  const item = store.Catalog_Номенклатура![0]!;
  const product = await get("trial-balance", { subconto: item.Description });
  expect(product.body).toMatchObject({
    appliedFilters: { subconto: { id: item.Ref_Key, name: item.Description } },
  });
  const deleted = await get("account-card", { subconto: id(104) });
  expect(deleted.body).toMatchObject({ code: "not_found", field: "subconto" });
});

it("без опубликованного вида субконто находит контрагента, дубликат БИН не выбирает автоматически", async () => {
  const { get, store, search } = setup({ duplicate: true });
  store.ChartOfAccounts_Типовой![0]!.ExtDimensionTypes = [];
  expect((await get("account-card", { контрагент: BIN })).body).toMatchObject({
    appliedFilters: { subconto: expected },
  });
  const duplicate = await get("trial-balance", { counterparty: otherBin });
  expect(duplicate.body).toMatchObject({ code: "ambiguous_reference", field: "subconto" });
  expect((await search({ counterparty: otherBin })).isError).toBe(true);
});

it("карточка счёта с ИИН физлица связывает сотрудника по плану счетов", async () => {
  const { get, store } = setup({ catalog: "Сотрудники" });
  store[reg + "/RecordsWithExtDimensions"]![0]!.ExtDimensionDr3 = id(402);
  const response = await get("account-card", { subconto: BIN });
  expect(response.body).toMatchObject({
    appliedFilters: { subconto: { id: id(402), name: cpName, bin: BIN } },
    data: { documents: 1, rows: [{ debit: 30.03 }] },
  });
});

it("вид без ValueType сопоставляется с именем опубликованного справочника", async () => {
  const { get, store } = setup({ catalog: "ПроизвольнаяАналитика" });
  const kind = store.ChartOfCharacteristicTypes_ВидыСубконтоТиповые![0]!;
  delete kind.ValueType;
  kind.Description = "Произвольная аналитика";
  expect((await get("trial-balance", { subconto: query })).body).toMatchObject({
    appliedFilters: { subconto: { id: id(402) } },
    totals: { closingDebit: 42 },
  });
});
