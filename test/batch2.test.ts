/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { describe, expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { odataTypeOf } from "../src/tools/chart.js";
import { aggregateByCurrency } from "../src/tools/registers.js";
import {
  baseStore,
  fake1C,
  id,
  ORG,
  BUYER,
  KZT,
  SERVICE,
  UNIT,
  VAT16,
  VAT_NONE,
  type Row,
} from "./support/fake-1c.js";

/**
 * Пакет 2: план счетов, регистры сведений и курсы валют, проводки ручной операции (набор записей регистра
 * бухгалтерии), ЭСФ/ЭАВР по основанию, «Ценные бумаги», валютные суммы ОСВ. 1С — fake1C.
 */

const EMPTY = "00000000-0000-0000-0000-000000000000";
const USD = id(20);
const K_BANK = id(30);
const K_CP = id(31);
const K_NOM = id(32);
const K_PAY = id(33);
const K_ANY = id(34);
const A1030 = id(40);
const A3310 = id(41);
const A3380 = id(42);
const A3381 = id(43);
const A1330 = id(44);
const A001 = id(45);
const A7210 = id(46);
const OP = id(50);
const OP_DEL = id(51);
const BANK_ACC = id(5);
const REG = "AccountingRegister_Типовой";
const EXT = `${REG}/RecordsWithExtDimensions`;

const acc = (ref: string, code: string, o: Row = {}): Row => ({
  Ref_Key: ref,
  Code: code,
  Description: `Счёт ${code}`,
  Parent_Key: EMPTY,
  Type: "ActivePassive",
  OffBalance: false,
  DeletionMark: false,
  Валютный: false,
  Количественный: false,
  ЗапретитьИспользоватьВПроводках: false,
  ExtDimensionTypes: [],
  ...o,
});
const dim = (n: number, kind: string, o: Row = {}): Row => ({
  LineNumber: String(n),
  ExtDimensionType_Key: kind,
  TurnoversOnly: false,
  Суммовой: true,
  Валютный: false,
  Количественный: false,
  ...o,
});

function store(): Record<string, Row[]> {
  const s = baseStore();
  s["Catalog_Валюты"]!.push({ Ref_Key: USD, Code: "840", Description: "USD" });
  s["Catalog_СтавкиНДС"] = [
    { Ref_Key: VAT16, Description: "16%", Ставка: 16 },
    { Ref_Key: VAT_NONE, Description: "Без НДС" },
  ];
  return {
    ...s,
    ChartOfAccounts_Типовой: [
      acc(A001, "001", { OffBalance: true, Type: "Active" }),
      acc(A1030, "1030", {
        Type: "Active",
        Валютный: true,
        ExtDimensionTypes: [dim(1, K_BANK, { Валютный: true })],
      }),
      acc(A1330, "1330", { Type: "Active", Количественный: true, ExtDimensionTypes: [dim(1, K_NOM)] }),
      acc(A3310, "3310", { Type: "Passive", ExtDimensionTypes: [dim(1, K_CP), dim(2, K_ANY)] }),
      acc(A3380, "3380", { ЗапретитьИспользоватьВПроводках: true }),
      acc(A3381, "3381", { Parent_Key: A3380 }),
      acc(A7210, "7210", { Type: "Active", ExtDimensionTypes: [dim(1, K_PAY)] }),
    ],
    ChartOfCharacteristicTypes_ВидыСубконтоТиповые: [
      {
        Ref_Key: K_BANK,
        Description: "Денежные средства",
        ValueType: { Types: ["CatalogRef.БанковскиеСчета"] },
      },
      { Ref_Key: K_CP, Description: "Контрагенты", ValueType: { Types: ["CatalogRef.Контрагенты"] } },
      { Ref_Key: K_NOM, Description: "Номенклатура", ValueType: { Types: ["CatalogRef.Номенклатура"] } },
      {
        Ref_Key: K_PAY,
        Description: "Виды платежей",
        ValueType: { Types: ["EnumRef.ВидыПлатежейВБюджетИФонды"] },
      },
      {
        Ref_Key: K_ANY,
        Description: "Договоры / организации",
        ValueType: { Types: ["CatalogRef.ДоговорыКонтрагентов", "CatalogRef.Организации"] },
      },
    ],
    [REG]: [],
    [EXT]: [],
    Document_ОперацияБух: [
      {
        Ref_Key: OP,
        Number: "00000000222",
        Date: "2026-10-12T12:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: ORG,
        СпособЗаполнения: "Вручную",
        СуммаОперации: 0,
      },
      {
        Ref_Key: OP_DEL,
        Number: "00000000230",
        Date: "2026-10-12T12:00:00",
        Posted: false,
        DeletionMark: true,
        Организация_Key: ORG,
        СпособЗаполнения: "Вручную",
        СуммаОперации: 0,
      },
    ],
    InformationRegister_КурсыВалют: [
      { Period: "2026-10-12T00:00:00", Валюта_Key: USD, Курс: 450, Кратность: "1" },
      { Period: "2026-10-11T00:00:00", Валюта_Key: USD, Курс: 449, Кратность: "1" },
    ],
    "InformationRegister_КурсыВалют/SliceLast": [
      { Period: "2026-10-12T00:00:00", Валюта_Key: USD, Курс: 450, Кратность: "1" },
    ],
    Catalog_ЦенныеБумаги: [
      { Ref_Key: id(60), Code: "000000001", Description: "Облигации КЕГОК", DeletionMark: false },
    ],
  };
}

// Строка набора записей регистра бухгалтерии — как в $metadata настоящей базы (1cfresh.kz, 10.11.2026): субконто нет.
const ROW_PROPS = [
  "Recorder",
  "Period",
  "LineNumber",
  "Active",
  "AccountDr_Key",
  "AccountCr_Key",
  "Организация_Key",
  "ВалютаDr_Key",
  "ВалютаCr_Key",
  "СтруктурноеПодразделениеDr_Key",
  "СтруктурноеПодразделениеCr_Key",
  "Сумма",
  "ВалютнаяСуммаDr",
  "ВалютнаяСуммаCr",
  "КоличествоDr",
  "КоличествоCr",
  "Содержание",
  "НомерЖурнала",
  "ВидРегламентнойОперации",
  "Recorder_Type",
];
const SUBCONTO_PROPS = ["Dr", "Cr"].flatMap((s) =>
  [1, 2, 3].flatMap((n) => [
    `ExtDimension${s}${n}`,
    `ExtDimension${s}${n}_Type`,
    `ExtDimensionType${s}${n}_Key`,
  ]),
);
const rowMeta = (names: string[]) => ({ properties: names.map((name) => ({ name })) });

const entities = {
  ChartOfAccounts_Типовой: { properties: [] },
  AccountingRegister_Типовой_RecordType: rowMeta(ROW_PROPS),
  InformationRegister_КурсыВалют: {
    properties: [
      { name: "Period", type: "Edm.DateTime" },
      { name: "Валюта_Key", type: "Edm.Guid" },
      { name: "Курс", type: "Edm.Double" },
      { name: "Кратность", type: "Edm.Int64" },
    ],
  },
  InformationRegister_АктуальныеЭСФ: {
    properties: [
      { name: "СчетФактура", type: "Edm.String" },
      { name: "СчетФактура_Type", type: "Edm.String" },
      { name: "ЭСФ_Key", type: "Edm.Guid" },
      { name: "Пароль", type: "Edm.String" },
    ],
  },
  InformationRegister_АвторизацияВСервисе: { properties: [{ name: "Логин", type: "Edm.String" }] },
};

const make = (
  o: {
    writable?: boolean;
    /** Метаданные строки набора объявляют субконто (такой платформы мы не видели — ветка «субконто отправляются»). */
    subcontoInMeta?: boolean;
    /** Платформа действительно хранит субконто строк набора. */
    keepSubconto?: boolean;
    refuseSetMethods?: Array<"POST" | "PATCH">;
    extra?: Record<string, Row[]>;
  } = {},
) =>
  fake1C({
    store: { ...store(), ...(o.extra ?? {}) },
    entities: o.subcontoInMeta
      ? { ...entities, AccountingRegister_Типовой_RecordType: rowMeta([...ROW_PROPS, ...SUBCONTO_PROPS]) }
      : entities,
    ...(o.writable !== undefined ? { writable: o.writable } : {}),
    ...(o.keepSubconto ? { keepSubconto: true } : {}),
    ...(o.refuseSetMethods ? { refuseSetMethods: o.refuseSetMethods } : {}),
  });
const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("\n");
const sc = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>;

describe("план счетов", () => {
  it("odataTypeOf: CatalogRef / DocumentRef / EnumRef", () => {
    expect(odataTypeOf("CatalogRef.Контрагенты")).toEqual({ entity: "Catalog_Контрагенты", kind: "catalog" });
    expect(odataTypeOf("DocumentRef.ГТДИмпорт")).toEqual({ entity: "Document_ГТДИмпорт", kind: "document" });
    expect(odataTypeOf("EnumRef.ВидыПлатежей")).toEqual({ entity: "ВидыПлатежей", kind: "enum" });
    expect(odataTypeOf("String").kind).toBe("other");
  });

  it("get_account: вид, валютный учёт, субконто с типами, субсчета", async () => {
    const f = make();
    const a = sc(await f.call("read.accounting.get_account", { account: "1030" }))["account"];
    expect(a).toMatchObject({ code: "1030", typeShort: "А", currency: true, quantity: false });
    expect(a.subconto[0]).toMatchObject({
      index: 1,
      kind: "Денежные средства",
      types: ["Catalog_БанковскиеСчета"],
    });
    const g = sc(await f.call("read.accounting.get_account", { account: "3380" }))["account"];
    expect(g).toMatchObject({ forbiddenInEntries: true, subaccounts: ["3381"] });
    const sub = sc(await f.call("read.accounting.get_account", { account: "3381" }))["account"];
    expect(sub.parentCode).toBe("3380");
    expect(text(await f.call("read.accounting.get_account", { account: "9999" }))).toMatch(/не найден/);
  });

  it("get_chart_of_accounts: фильтры currencyOnly / quantityOnly / codePrefix", async () => {
    const f = make();
    const cur = sc(await f.call("read.accounting.get_chart_of_accounts", { currencyOnly: true }));
    expect(cur["accounts"].map((a: any) => a.code)).toEqual(["1030"]);
    const q = sc(await f.call("read.accounting.get_chart_of_accounts", { quantityOnly: true }));
    expect(q["accounts"].map((a: any) => a.code)).toEqual(["1330"]);
    const p = sc(await f.call("read.accounting.get_chart_of_accounts", { codePrefix: "33" }));
    expect(p["accounts"].map((a: any) => a.code)).toEqual(["3310", "3380", "3381"]);
    expect(p["accounts"].find((a: any) => a.code === "3380").hasSubaccounts).toBe(true);
  });
});

describe("регистры сведений и курсы валют", () => {
  it("get_rates: срез последних, perUnit = Курс / Кратность", async () => {
    const r = sc(await make().call("read.currency.get_rates", { date: "2026-10-12", currencies: ["USD"] }));
    expect(r["rates"]).toEqual([
      expect.objectContaining({ code: "840", name: "USD", period: "2026-10-12", rate: 450, perUnit: 450 }),
    ]);
  });

  it("get_rates: период from/to — строки регистра", async () => {
    const r = sc(
      await make().call("read.currency.get_rates", {
        from: "2026-10-01",
        to: "2026-10-12",
        currencies: ["840"],
      }),
    );
    expect(r["rates"]).toHaveLength(2);
    expect(text(await make().call("read.currency.get_rates", { currencies: ["XXX"] }))).toMatch(/не найдена/);
  });

  it("get_information_register: отбор по GUID на стороне 1С, типизированный литерал", async () => {
    const f = make();
    const r = sc(
      await f.call("read.register.get_information_register", {
        register: "КурсыВалют",
        filters: [{ field: "Валюта_Key", op: "eq", value: USD }],
        from: "2026-10-12",
      }),
    );
    expect(r).toMatchObject({ register: "InformationRegister_КурсыВалют", periodic: true, count: 1 });
    // после чтения регистра — подгрузка названий ссылок для читаемого текста; ищем сам запрос к регистру
    const regGet = f.gets
      .map((g) => decodeURIComponent(g))
      .findLast((g) => g.includes("InformationRegister_"));
    expect(regGet).toContain(`Валюта_Key eq guid'${USD}'`);
    expect(
      text(
        await f.call("read.register.get_information_register", {
          register: "КурсыВалют",
          filters: [{ field: "Курс", op: "gt", value: "abc" }],
        }),
      ),
    ).toMatch(/не число/);
    expect(
      text(
        await f.call("read.register.get_information_register", {
          register: "КурсыВалют",
          filters: [{ field: "Нет", op: "eq", value: "1" }],
        }),
      ),
    ).toMatch(/нет поля/);
  });

  it("составное поле — отбор на стороне MCP; секретные колонки вырезаются; служебный регистр закрыт", async () => {
    const f = make({
      extra: {
        InformationRegister_АктуальныеЭСФ: [
          {
            СчетФактура: id(70),
            СчетФактура_Type: "StandardODATA.Document_СчетФактураПолученный",
            ЭСФ_Key: id(71),
            Пароль: "x",
          },
          {
            СчетФактура: id(72),
            СчетФактура_Type: "StandardODATA.Document_СчетФактураПолученный",
            ЭСФ_Key: id(73),
            Пароль: "y",
          },
        ],
        InformationRegister_АвторизацияВСервисе: [{ Логин: "a" }],
      },
    });
    const r = sc(
      await f.call("read.register.get_information_register", {
        register: "InformationRegister_АктуальныеЭСФ",
        filters: [{ field: "СчетФактура", op: "eq", value: id(72) }],
      }),
    );
    expect(r["count"]).toBe(1);
    expect(r["rows"][0]["ЭСФ_Key"]).toBe(id(73));
    expect(r["rows"][0]).not.toHaveProperty("Пароль");
    expect(r["notes"].join(" ")).toMatch(/на стороне MCP/);
    expect(
      text(await f.call("read.register.get_information_register", { register: "АвторизацияВСервисе" })),
    ).toMatch(/чтение закрыто/);
  });
});

describe("write.accounting.set_operation_entries", () => {
  const usdEntry = {
    debit: "1030",
    credit: "3310",
    amount: 45000,
    debitSubconto: [BANK_ACC],
    creditSubconto: [BUYER],
    debitCurrency: "USD",
    debitCurrencyAmount: 100,
    content: "Поступление USD",
  };
  const SET_TYPE = "Collection(StandardODATA.AccountingRegister_Типовой_RowType)";
  const set = (f: ReturnType<typeof make>, args: Row) =>
    f.call("write.accounting.set_operation_entries", { documentRef: OP, ...args });

  it("предпросмотр: таблица проводок, курс сверен, аналитика перечислена к ручному заполнению, ничего не пишется", async () => {
    const f = make();
    const r = await set(f, { entries: [usdEntry] });
    expect(r.isError).toBeFalsy();
    const d = sc(r);
    expect(d["dryRun"]).toBe(true);
    expect(d["entries"][0]).toMatchObject({
      amount: 45000,
      debit: { account: "1030", currency: "USD", currencyAmount: 100 },
      credit: { account: "3310" },
    });
    expect(d["entries"][0].credit.subconto[0]).toMatchObject({
      type: "Catalog_Контрагенты",
      name: 'ТОО "TRADESPACE"',
    });
    expect(d["checks"].join(" ")).toMatch(/согласуется с курсом USD 450/);
    expect(d["willWrite"]).toContain(`Recorder=guid'${OP}'`);
    // субконто в строке набора стандартного OData нет: бухгалтер узнаёт об этом ДО записи и видит, что заполнить
    expect(d["subcontoToFill"]).toEqual([
      expect.stringMatching(/^Проводка 1, Дт 1030 — Денежные средства: /),
      'Проводка 1, Кт 3310 — Контрагенты: ТОО "TRADESPACE"',
    ]);
    expect(d["warnings"].join(" ")).toMatch(
      /через подключение не принимает: проводки будут записаны без неё/,
    );
    expect(f.sets).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
  });

  it("confirm=true: POST набора с типом коллекции (PUT 1С не принимает), без субконто; что заполнить — в ответе", async () => {
    const f = make();
    const r = await set(f, { entries: [usdEntry], confirm: true });
    expect(r.isError).toBeFalsy();
    expect(sc(r)).toMatchObject({
      updated: true,
      verified: true,
      method: "POST",
      operationAmountUpdated: 45000,
    });
    expect(f.sets).toHaveLength(1);
    expect(f.sets[0]).toMatchObject({ method: "POST", path: "AccountingRegister_Типовой?$format=json" });
    const body = f.sets[0]!.body as any;
    // без типа коллекции 1С отвечает «400, код 4: RecordSet» (прод 10.11.2026)
    expect(body["RecordSet@odata.type"]).toBe(SET_TYPE);
    expect(body.Recorder_Type).toBe("StandardODATA.Document_ОперацияБух");
    expect(body.RecordSet[0]).toMatchObject({
      LineNumber: "1",
      AccountDr_Key: A1030,
      AccountCr_Key: A3310,
      Сумма: 45000,
      ВалютаDr_Key: USD,
      ВалютнаяСуммаDr: 100,
      Организация_Key: ORG,
      Содержание: "Поступление USD",
    });
    expect(Object.keys(body.RecordSet[0]).filter((k) => k.startsWith("ExtDimension"))).toEqual([]);
    expect(sc(r)["subcontoToFill"]).toHaveLength(2);
    expect(sc(r)["note"]).toMatch(/без аналитики.*Заполните в 1С.*Кт 3310 — Контрагенты: ТОО "TRADESPACE"/s);
    expect(f.patches[0]!.body).toEqual({ СуммаОперации: 45000 });
  });

  it.each(["POST", "PATCH", "mismatch"])(
    "при обрыве %s сверяет весь набор регистратора без повтора и отката",
    async (mode) => {
      const f = make();
      const entries = [{ debit: "3381", credit: "3381", amount: 10 }];
      if (mode === "PATCH") await set(f, { entries, confirm: true, updateOperationAmount: false });
      const http = vi.mocked(f.conn.client.request);
      const perform = http.getMockImplementation()!;
      http.mockImplementation(async (...args) => {
        const result = await perform(...args);
        if (args[0].startsWith("AccountingRegister_") && (args[1] === "POST" || args[1] === "PATCH")) {
          if (mode === "mismatch")
            f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]![0]!.Сумма = 1;
          throw new ODataError({ kind: "timeout", message: "timeout" });
        }
        return result;
      });
      const res = await set(f, {
        entries: [{ ...entries[0], amount: 20 }],
        confirm: true,
        replaceExisting: true,
      });
      expect(!!res.isError, text(res)).toBe(mode === "mismatch");
      if (mode === "mismatch") {
        expect(sc(res)).toMatchObject({
          outcome: "outcome_unknown",
          verified: false,
          differingFields: ["RecordSet[1].Сумма"],
        });
        expect(f.patches).toHaveLength(0);
      } else {
        expect(sc(res)).toMatchObject({ method: mode, verified: true, reconciled: true });
      }
      expect(f.sets).toHaveLength(mode === "PATCH" ? 2 : 1);
    },
  );

  it("проводка без аналитики записывается целиком и заполнять вручную нечего", async () => {
    const f = make();
    const r = await set(f, { entries: [{ debit: "3381", credit: "3381", amount: 10 }], confirm: true });
    expect(r.isError).toBeFalsy();
    expect(sc(r)).toMatchObject({ updated: true, verified: true, method: "POST" });
    expect(sc(r)).not.toHaveProperty("subcontoToFill");
    expect(sc(r)["note"]).toMatch(/записаны и проверены/);
  });

  it("POST отклонён как метод — набор пишется PATCH по ключу; отклонены оба — ошибка с обоими отказами", async () => {
    const f = make({ refuseSetMethods: ["POST"] });
    const r = await set(f, { entries: [usdEntry], confirm: true });
    expect(r.isError).toBeFalsy();
    expect(sc(r)).toMatchObject({ updated: true, method: "PATCH" });
    expect(f.sets).toHaveLength(1);
    expect(f.sets[0]!.path).toContain(`(Recorder=guid'${OP}'`);
    const none = make({ refuseSetMethods: ["POST", "PATCH"] });
    const bad = await set(none, { entries: [usdEntry], confirm: true });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/ни одним способом: POST — .*405.*PATCH — .*405/s);
    expect(none.sets).toHaveLength(0);
  });

  it("платформа объявляет и хранит субконто строк — они отправляются и сверяются", async () => {
    const f = make({ subcontoInMeta: true, keepSubconto: true });
    const r = await set(f, { entries: [usdEntry], confirm: true });
    expect(r.isError).toBeFalsy();
    expect(sc(r)).toMatchObject({ updated: true, verified: true, method: "POST" });
    expect(sc(r)).not.toHaveProperty("subcontoToFill");
    expect((f.sets[0]!.body as any).RecordSet[0]).toMatchObject({
      ExtDimensionDr1: BANK_ACC,
      ExtDimensionDr1_Type: "StandardODATA.Catalog_БанковскиеСчета",
      ExtDimensionTypeDr1_Key: K_BANK,
      ExtDimensionCr1: BUYER,
    });
  });

  it("тенге на валютном счёте — подставляются KZT и валютная сумма = сумме; курс расходится — предупреждение", async () => {
    const f = make();
    const d = sc(
      await set(f, {
        entries: [
          { debit: "1030", credit: "3310", amount: 1000, debitSubconto: [BANK_ACC], creditSubconto: [BUYER] },
          { ...usdEntry, amount: 50000 },
        ],
      }),
    );
    expect(d["entries"][0].debit).toMatchObject({ currency: "KZT", currencyAmount: 1000 });
    expect(d["warnings"].join(" ")).toMatch(/× 450 .* = 45 000,00 ₸, а сумма проводки 50 000,00/);
    void KZT;
  });

  it("enum-субконто строкой; несколько типов — нужен type; тип вне списка — отказ", async () => {
    const f = make();
    const ok1 = sc(
      await set(f, { entries: [{ debit: "7210", credit: "3381", amount: 10, debitSubconto: ["Налог"] }] }),
    );
    expect(ok1["entries"][0].debit.subconto[0]).toMatchObject({
      type: "ВидыПлатежейВБюджетИФонды",
      value: "Налог",
    });
    const amb = await set(f, {
      entries: [
        {
          debit: "1330",
          credit: "3310",
          amount: 10,
          debitQuantity: 1,
          debitSubconto: [SERVICE],
          creditSubconto: [BUYER, id(3)],
        },
      ],
    });
    expect(text(amb)).toMatch(/укажите type — допустимы: Catalog_ДоговорыКонтрагентов, Catalog_Организации/);
    const wrong = await set(f, {
      entries: [
        {
          debit: "1030",
          credit: "3310",
          amount: 10,
          debitSubconto: [{ value: BUYER, type: "Catalog_Контрагенты" }],
        },
      ],
    });
    expect(text(wrong)).toMatch(/не принимает тип Catalog_Контрагенты/);
    const okType = sc(
      await set(f, {
        entries: [
          {
            debit: "1330",
            credit: "3310",
            amount: 10,
            debitQuantity: 2,
            debitSubconto: [SERVICE],
            creditSubconto: [BUYER, { value: id(3), type: "Catalog_ДоговорыКонтрагентов" }],
          },
        ],
      }),
    );
    expect(okType["entries"][0].debit.quantity).toBe(2);
  });

  it("отказы: группа, нет счёта, несуществующее субконто, валюта/количество не по счёту, одна сторона, забаланс", async () => {
    const f = make();
    const cases: Array<[Row, RegExp]> = [
      [{ debit: "3380", credit: "3310", amount: 1 }, /3380.*(групп|запрещ).*3381|3381/],
      [{ debit: "9999", credit: "3310", amount: 1 }, /9999/],
      [{ debit: "3310", credit: "3381", amount: 1, debitSubconto: [id(999)] }, /не найден в базе/],
      [
        { debit: "3310", credit: "3381", amount: 1, debitCurrency: "USD", debitCurrencyAmount: 1 },
        /не ведёт валютный учёт/,
      ],
      [{ debit: "3310", credit: "3381", amount: 1, debitQuantity: 1 }, /не ведёт количественный учёт/],
      [{ debit: "3310", amount: 1 }, /без корреспондирующего счёта.*балансовый/],
      [{ debit: "001", credit: "3310", amount: 1 }, /забалансовый счёт не корреспондирует/],
      [{ debit: "1030", credit: "3310", amount: 1, debitCurrency: "USD" }, /укажите валютную сумму/],
      [{ debit: "1030", credit: "3310", amount: 1, debitSubconto: [BANK_ACC, BANK_ACC] }, /субконто/i],
    ];
    for (const [e, re] of cases) {
      const r = await set(f, { entries: [e] });
      expect(r.isError, JSON.stringify(e)).toBe(true);
      expect(text(r)).toMatch(re);
    }
    const off = sc(await set(f, { entries: [{ debit: "001", amount: 5 }] }));
    expect(off["dryRun"]).toBe(true);
    expect(f.sets).toHaveLength(0);
  });

  it("отказ: документ помечен на удаление; не «Вручную»; уже есть проводки без replaceExisting", async () => {
    const f = make();
    expect(text(await set(f, { documentRef: OP_DEL, entries: [usdEntry] }))).toMatch(/помечена на удаление/);
    f.store["Document_ОперацияБух"]![0]!["СпособЗаполнения"] = "Автоматически";
    expect(text(await set(f, { entries: [usdEntry] }))).toMatch(/Способ заполнения/);
    f.store["Document_ОперацияБух"]![0]!["СпособЗаполнения"] = "Вручную";
    f.store[EXT] = [
      { Recorder: OP, LineNumber: "1", Period: "2026-10-12T12:00:00", Сумма: 5, AccountDr_Key: A3310 },
    ];
    expect(text(await set(f, { entries: [usdEntry] }))).toMatch(
      /уже 1 проводок — для замены передайте replaceExisting/,
    );
    const d = sc(await set(f, { entries: [usdEntry], replaceExisting: true }));
    expect(d["warnings"].join(" ")).toMatch(/Будут заменены 1/);
  });

  it("замена: проводки без аналитики заменяются PATCH по ключу; с аналитикой — отказ, иначе она была бы потеряна", async () => {
    const f = make();
    f.store[EXT] = [
      {
        Recorder: OP,
        LineNumber: "1",
        Period: "2026-10-12T12:00:00",
        Сумма: 5,
        AccountDr_Key: A3381,
        AccountCr_Key: A3381,
      },
    ];
    const r = await set(f, { entries: [usdEntry], replaceExisting: true, confirm: true });
    expect(r.isError).toBeFalsy();
    expect(sc(r)).toMatchObject({ updated: true, method: "PATCH", existingEntries: 1 });
    expect(f.sets[0]!.method).toBe("PATCH");
    expect(f.store[EXT]!.filter((x) => x["Recorder"] === OP)).toHaveLength(1);

    const g = make();
    g.store[EXT] = [
      {
        Recorder: OP,
        LineNumber: "1",
        Period: "2026-10-12T12:00:00",
        Сумма: 5,
        AccountDr_Key: A3310,
        AccountCr_Key: A3381,
        ExtDimensionDr1: BUYER,
      },
    ];
    for (const confirm of [false, true]) {
      const refused = await set(g, { entries: [usdEntry], replaceExisting: true, confirm });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toMatch(/заполнена аналитика \(субконто\).*при замене она была бы потеряна/s);
    }
    expect(g.sets).toHaveLength(0);
  });

  it("1С не сохранила объявленные субконто: набор был пуст — откат пустым набором и ошибка", async () => {
    const f = make({ subcontoInMeta: true });
    const r = await set(f, { entries: [usdEntry], confirm: true });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/ExtDimensionDr1.*откатана \(набор проводок документа снова пуст\)/s);
    expect(f.sets.map((x) => x.method)).toEqual(["POST", "PATCH"]);
    expect((f.sets[1]!.body as any).RecordSet).toEqual([]);
    expect((f.sets[1]!.body as any)["RecordSet@odata.type"]).toBe(SET_TYPE); // пустой набор — тоже с типом
    expect(f.patches).toHaveLength(0);
  });

  it("1С не сохранила объявленные субконто при замене: прежние проводки записываются обратно", async () => {
    const f = make({ subcontoInMeta: true });
    const old = {
      Recorder: OP,
      Recorder_Type: "StandardODATA.Document_ОперацияБух",
      LineNumber: "1",
      Period: "2026-10-12T12:00:00",
      Сумма: 5,
      AccountDr_Key: A3310,
      AccountCr_Key: A3381,
      ExtDimensionDr1: BUYER,
      AccountDr: "lookup",
    };
    f.store[EXT] = [old];
    const r = await set(f, { entries: [usdEntry], replaceExisting: true, confirm: true });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/возвращены прежние 1 проводок/);
    const restored = (f.sets[1]!.body as any).RecordSet[0];
    expect(restored).toMatchObject({ Сумма: 5, AccountDr_Key: A3310, ExtDimensionDr1: BUYER });
    expect(restored).not.toHaveProperty("AccountDr");
  });

  it("без writable базы — не пишет", async () => {
    const f = make({ writable: false });
    const r = await set(f, { entries: [usdEntry], confirm: true });
    expect(r.isError).toBe(true);
    expect(f.sets).toHaveLength(0);
  });
});

describe("write.catalog.create_security", () => {
  it("дубль по наименованию (без учёта регистра) — отказ с Ref_Key; новое — предпросмотр", async () => {
    const f = make();
    const dup = await f.call("write.catalog.create_security", { name: "облигации  кегок" });
    expect(text(dup)).toMatch(new RegExp(`уже есть «Облигации КЕГОК».*${id(60)}`));
    const r = await f.call("write.catalog.create_security", { name: "Акции Казатомпром" });
    expect(sc(r)).toMatchObject({ dryRun: true, payload: { Description: "Акции Казатомпром" } });
    expect(f.posts).toHaveLength(0);
    const c = await f.call("write.catalog.create_security", {
      name: "Акции Казатомпром",
      confirm: true,
      operationId: sc(r)["operationId"],
    });
    expect(c.isError).toBeFalsy();
    expect(f.posts[0]).toMatchObject({
      set: "Catalog_ЦенныеБумаги",
      body: { Description: "Акции Казатомпром" },
    });
  });
});

describe("ЭСФ и ЭАВР по основанию", () => {
  const INV = id(80);
  const SALE = id(81);
  const sale = (o: Row = {}): Row => ({
    Ref_Key: SALE,
    Number: "00000000016",
    Date: "2026-10-08T10:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: id(3),
    БанковскийСчетОрганизации_Key: BANK_ACC,
    СуммаВключаетНДС: false,
    СуммаДокумента: 116000,
    Товары: [],
    Услуги: [
      {
        LineNumber: "1",
        Номенклатура_Key: SERVICE,
        Содержание: "",
        Количество: 1,
        Цена: 100000,
        Сумма: 100000,
        СтавкаНДС_Key: VAT16,
        СуммаНДС: 16000,
      },
    ],
    ...o,
  });
  const inv = (o: Row = {}): Row => ({
    Ref_Key: INV,
    Number: "00000000002",
    Date: "2026-10-08T10:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: id(3),
    ДокументОснование: SALE,
    ДокументОснование_Type: "StandardODATA.Document_РеализацияТоваровУслуг",
    СчетОрганизации_Key: BANK_ACC,
    ВалютаДокумента_Key: KZT,
    КурсВзаиморасчетов: 1,
    ВидСчетаФактуры: "Обычный",
    СпособВыставления: "Электронно",
    СуммаВключаетНДС: false,
    СуммаДокумента: 116000,
    ДатаСовершенияОборотаПоРеализации: "2026-10-08T00:00:00",
    Товары: [],
    Услуги: (sale()["Услуги"] as Row[]).map((r) => ({ ...r })),
    ...o,
  });
  const esfMake = (extra: Record<string, Row[]> = {}) =>
    make({
      extra: {
        Document_ЭСФ: [],
        Document_СчетФактураВыданный: [inv()],
        Document_РеализацияТоваровУслуг: [sale()],
        Document_ЭлектронныйАктВыполненныхРабот: [],
        ...extra,
      },
    });

  it("ЭСФ по счёту-фактуре: шапка, поставщик, получатель, строки; без полей обмена; запись — только confirm", async () => {
    const f = esfMake();
    const r = await f.call("write.esf.create_draft", { basisRef: INV });
    expect(r.isError, text(r)).toBeFalsy();
    const p = sc(r)["payload"];
    expect(p).toMatchObject({
      Направление: "Исходящий",
      Вид: "Обычный",
      СчетФактура: INV,
      СчетФактура_Type: "StandardODATA.Document_СчетФактураВыданный",
      СуммаДокумента: 116000,
      ДатаОборота: "2026-10-08T00:00:00",
    });
    expect(p.Поставщики[0]).toMatchObject({
      ПоставщикИдентификатор: "123123123123",
      ИИК: "KZ86125KZT1004100100",
      БИК: "KCJBKZKX",
    });
    expect(p.Получатели[0]).toMatchObject({ ПолучательИдентификатор: "240440007327" });
    expect(p.Товары[0]).toMatchObject({ СуммаНДС: 16000, Сумма: 116000, СтавкаНДСЧисло: 16 });
    for (const k of ["РегистрационныйНомер", "Состояние"]) expect(p).not.toHaveProperty(k);
    // Статус нового ЭСФ — «Черновик», как в форме 1С (с пустым статусом бухгалтер его не находит).
    expect(p["Статус"]).toBe("Черновик");
    expect(sc(r)["notes"].join(" ")).toMatch(/Версия бланка ЭСФ не определена/);
    expect(f.posts).toHaveLength(0);
    const c = await f.call("write.esf.create_draft", {
      basisRef: INV,
      confirm: true,
      operationId: sc(r)["operationId"],
    });
    expect(c.isError, text(c)).toBeFalsy();
    expect(f.posts[0]!.set).toBe("Document_ЭСФ");
  });

  it("поиск СФ и создание черновиков проверяют основание за первой тысячей документов", async () => {
    const other = Array.from({ length: 1001 }, (_, i) => ({ Ref_Key: id(4000 + i), DeletionMark: false }));
    const f = esfMake({
      Document_СчетФактураВыданный: [...other, inv()],
      Document_ЭСФ: [...other],
      Document_ЭлектронныйАктВыполненныхРабот: [...other],
    });
    for (const tool of ["write.esf.create_draft", "write.avr.create_draft"]) {
      const pre = await f.call(tool, { basisRef: SALE });
      expect(pre.isError, text(pre)).toBeFalsy();
    }
    f.store.Document_ЭСФ!.push({
      Ref_Key: id(7000),
      DeletionMark: false,
      СчетФактура: INV,
      СчетФактура_Type: "StandardODATA.Document_СчетФактураВыданный",
    });
    f.store.Document_ЭлектронныйАктВыполненныхРабот!.push({
      Ref_Key: id(7001),
      DeletionMark: false,
      ДокументОснование: SALE,
      ДокументОснование_Type: "StandardODATA.Document_РеализацияТоваровУслуг",
    });
    expect(text(await f.call("write.esf.create_draft", { basisRef: SALE }))).toContain("уже есть ЭСФ");
    expect(text(await f.call("write.avr.create_draft", { basisRef: SALE }))).toContain("уже есть ЭАВР");
  });

  it("ЭСФ по реализации находит её счёт-фактуру; дубль — отказ; бумажная / не обычная — отказ", async () => {
    const f = esfMake();
    const r = await f.call("write.esf.create_draft", { basisRef: SALE });
    expect(sc(r)["payload"].СчетФактура).toBe(INV);
    f.store["Document_ЭСФ"]!.push({
      Ref_Key: id(85),
      Number: "3",
      Date: "2026-10-09T00:00:00",
      СчетФактура: INV,
      СчетФактура_Type: "StandardODATA.Document_СчетФактураВыданный",
      Статус: "Черновик",
      DeletionMark: false,
    });
    expect(text(await f.call("write.esf.create_draft", { basisRef: INV }))).toMatch(
      /уже есть ЭСФ.*Дубль не создаём/s,
    );
    const paper = esfMake({
      Document_СчетФактураВыданный: [inv({ СпособВыставления: "НаБумажномНосителе" })],
    });
    expect(text(await paper.call("write.esf.create_draft", { basisRef: INV }))).toMatch(/не электронно/);
    const fix = esfMake({ Document_СчетФактураВыданный: [inv({ ВидСчетаФактуры: "Исправленный" })] });
    expect(text(await fix.call("write.esf.create_draft", { basisRef: INV }))).toMatch(/только обычный ЭСФ/);
    const none = esfMake({ Document_СчетФактураВыданный: [] });
    expect(text(await none.call("write.esf.create_draft", { basisRef: SALE }))).toMatch(
      /нет счёта-фактуры выданного/,
    );
  });

  it("«Без НДС» → БезНДС, без ставки; нулевой БИН покупателя — предупреждение", async () => {
    const line = {
      LineNumber: "1",
      Номенклатура_Key: SERVICE,
      Количество: 1,
      Цена: 1000,
      Сумма: 1000,
      СтавкаНДС_Key: VAT_NONE,
      СуммаНДС: 0,
    };
    const f = esfMake({
      Document_СчетФактураВыданный: [inv({ Услуги: [line], СуммаДокумента: 1000 })],
    });
    f.store["Catalog_Контрагенты"]![0]!["ИдентификационныйКодЛичности"] = "000000000000";
    const d = sc(await f.call("write.esf.create_draft", { basisRef: INV }));
    expect(d["payload"].Товары[0]).toMatchObject({ БезНДС: true, СуммаНДС: 0 });
    expect(d["payload"].Товары[0]).not.toHaveProperty("СтавкаНДСЧисло");
    expect(d["notes"].join(" ")).toMatch(/не заполнен БИН\/ИИН \(000000000000\)/);
  });

  it("ЭАВР по реализации: исполнитель, заказчик, услуги, договор; товары — предупреждение; дубль — отказ", async () => {
    const f = esfMake({
      Document_РеализацияТоваровУслуг: [
        sale({
          Товары: [
            { LineNumber: "1", Номенклатура_Key: id(11), Количество: 1, Цена: 1, Сумма: 1, СуммаНДС: 0 },
          ],
        }),
      ],
    });
    const r = await f.call("write.avr.create_draft", { basisRef: SALE });
    expect(r.isError, text(r)).toBeFalsy();
    const d = sc(r);
    expect(d["payload"]).toMatchObject({
      Направление: "Исходящий",
      ТипАВР: "Первичный",
      Контрагент: BUYER,
      Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
      ДокументОснование: SALE,
    });
    expect(d["payload"].Услуги[0]).toMatchObject({
      Количество: 1,
      СтоимостьБезУчетаКосвенныхНалогов: 100000,
      СуммаНДС: 16000,
      СтоимостьСУчетомКосвенныхНалогов: 116000,
      ЕдиницаИзмерения_Key: UNIT,
    });
    expect(d["notes"].join(" ")).toMatch(/строк\(и\) товаров — в ЭАВР не включаются/);
    f.store["Document_ЭлектронныйАктВыполненныхРабот"]!.push({
      Ref_Key: id(86),
      Number: "1",
      Date: "2026-10-09T00:00:00",
      ДокументОснование: SALE,
      ДокументОснование_Type: "StandardODATA.Document_РеализацияТоваровУслуг",
      DeletionMark: false,
    });
    expect(text(await f.call("write.avr.create_draft", { basisRef: SALE }))).toMatch(/уже есть ЭАВР/);
  });

  it("ЭАВР: тип регистрации и банки исполнителя и заказчика — как в подтверждённых (прод 12.11.2026, ИП)", async () => {
    // ИП «AGENCY»: черновик уходил с «ЮридическоеЛицо» у ИП-исполнителя, без банка исполнителя (в реализации не
    // указан счёт) и без типа/банка заказчика; в подтверждённых ЭАВР — ИП, Kaspi у исполнителя, ТОО с банком у заказчика.
    const BUYER_ACC = id(91);
    const f = esfMake({
      Document_РеализацияТоваровУслуг: [sale({ БанковскийСчетОрганизации_Key: undefined })],
    });
    f.store["Catalog_Контрагенты"]![0]!["ОсновнойБанковскийСчет_Key"] = BUYER_ACC;
    f.store["Catalog_Контрагенты"]![0]!["КБЕ"] = "17";
    f.store["Catalog_БанковскиеСчета"]!.push({
      Ref_Key: BUYER_ACC,
      Description: "Основной",
      НомерСчета: "KZ45914012203KZ005PJ",
      Банк_Key: f.store["Catalog_Банки"]![0]!["Ref_Key"],
      Owner: BUYER,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
    });
    const r = await f.call("write.avr.create_draft", { basisRef: SALE });
    expect(r.isError, text(r)).toBeFalsy();
    const p = sc(r)["payload"];
    expect(p.Поставщики[0]).toMatchObject({
      ТипРегистрации: "ИндивидуальныйПредприниматель",
      ИИК: "KZ86125KZT1004100100",
      БИК: "KCJBKZKX",
    });
    expect(p.Получатели[0]).toMatchObject({
      ТипРегистрации: "ЮридическоеЛицо",
      ИИК: "KZ45914012203KZ005PJ",
      КБе: "17",
    });
    // организация — юрлицо: исполнитель «ЮридическоеЛицо»
    const g = esfMake();
    g.store["Catalog_Организации"]![0]!["ЮрФизЛицо"] = "ЮрЛицо";
    const q = sc(await g.call("write.avr.create_draft", { basisRef: SALE }))["payload"];
    expect(q.Поставщики[0].ТипРегистрации).toBe("ЮридическоеЛицо");
  });
});

describe("ОСВ: валютные суммы", () => {
  it("aggregateByCurrency: по валютам, без строк без валюты", () => {
    const row = (cur: string, cd: number, amt: number): Row => ({
      Валюта_Key: cur,
      ВалютнаяСуммаOpeningBalanceDr: 0,
      ВалютнаяСуммаOpeningBalanceCr: 0,
      ВалютнаяСуммаTurnoverDr: cd,
      ВалютнаяСуммаTurnoverCr: 0,
      ВалютнаяСуммаClosingBalanceDr: cd,
      ВалютнаяСуммаClosingBalanceCr: 0,
      СуммаOpeningBalanceDr: 0,
      СуммаOpeningBalanceCr: 0,
      СуммаTurnoverDr: amt,
      СуммаTurnoverCr: 0,
      СуммаClosingBalanceDr: amt,
      СуммаClosingBalanceCr: 0,
    });
    const g = aggregateByCurrency([
      row(USD, 100, 45000),
      row(USD, 50.5, 22725),
      row(KZT, 10, 10),
      { Сумма: 1 },
    ]);
    expect(g).toHaveLength(2);
    const usd = g.find((x) => x.currencyRef === USD)!;
    expect(usd.currency.turnoverDr).toBe(15050);
    expect(usd.amount.turnoverDr).toBe(6772500);
  });
});
