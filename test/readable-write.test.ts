import { describe, expect, it } from "vitest";
import { matches } from "./support/fake-1c.js";
import { fromReadable } from "../src/tools/readable-write.js";
import { collectWarnings } from "../src/tools/call-log.js";
import { ProblemError } from "../src/errors.js";

const R = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const p = (name: string, type = "Edm.String") => ({ name, type });

const STORE: Record<string, Array<Record<string, unknown>>> = {
  Catalog_Контрагенты: [
    {
      Ref_Key: R(1),
      Description: "ИП Алексеев",
      ИдентификационныйКодЛичности: "850101300123",
      DeletionMark: false,
    },
    {
      Ref_Key: R(2),
      Description: "ИП Алексеев Плюс",
      ИдентификационныйКодЛичности: "850101300124",
      DeletionMark: false,
    },
  ],
  Catalog_ДоговорыКонтрагентов: [
    { Ref_Key: R(11), Description: "Договор об оказании услуг №2", Owner_Key: R(1), DeletionMark: false },
    { Ref_Key: R(12), Description: "Договор об оказании услуг №2", Owner_Key: R(2), DeletionMark: false },
  ],
  Catalog_Номенклатура: [{ Ref_Key: R(21), Description: "Стирка белья", DeletionMark: false }],
  Catalog_БанковскиеСчета: [
    { Ref_Key: R(31), Description: "Расчетный счет (Halyk Bank KZT)", DeletionMark: false },
  ],
};

const META = new Map<
  string,
  {
    entitySet: string;
    properties: ReturnType<typeof p>[];
    navigations?: Array<{ name: string; toType: string }>;
  }
>([
  [
    "Document_СчетНаОплатуПокупателю",
    {
      entitySet: "Document_СчетНаОплатуПокупателю",
      properties: [
        p("Контрагент_Key"),
        p("ДоговорКонтрагента_Key"),
        p("СтруктурнаяЕдиница"),
        p("СтруктурнаяЕдиница_Type"),
        p("КодНазначенияПлатежа"),
        p("Комментарий"),
        p("Услуги", "Collection(StandardODATA.Document_СчетНаОплатуПокупателю_Услуги_RowType)"),
      ],
    },
  ],
  [
    "Document_СчетНаОплатуПокупателю_Услуги",
    {
      entitySet: "Document_СчетНаОплатуПокупателю_Услуги",
      properties: [p("Номенклатура_Key"), p("Количество"), p("Цена"), p("Сумма"), p("Содержание")],
    },
  ],
  ...Object.keys(STORE).map(
    (s) => [s, { entitySet: s, properties: Object.keys(STORE[s]![0]!).map((k) => p(k)) }] as const,
  ),
]);

const conn = {
  getMetadata: async () => ({ entities: META }),
  available: async () => new Set(META.keys()),
  behavior: { pageSize: 100, maxRows: 1000 },
  client: {
    getCollection: async (path: string) => {
      const set = path.split("?")[0]!;
      const q = new URLSearchParams(path.slice(path.indexOf("?") + 1));
      return { value: (STORE[set] ?? []).filter((r) => matches(r as never, q.get("$filter") ?? undefined)) };
    },
  },
};

const em = META.get("Document_СчетНаОплатуПокупателю")!;

describe("fromReadable: запись в понятных полях", () => {
  it("названия и БИН → guid, договор — среди договоров этого контрагента, составное поле с типом, КНП кодом", async () => {
    const out = await fromReadable(
      conn as never,
      em as never,
      {
        contract: { name: "Договор об оказании услуг №2" },
        counterparty: "ИП Алексеев",
        bank_account: { name: "Расчетный счет (Halyk Bank KZT)", type: "Catalog_БанковскиеСчета" },
        knp: { code: "859", name: "Платежи за профессиональные, научные и технические услуги" },
        comment: "по заявке",
      },
      {
        services: [{ line_number: 1, nomenclature: "Стирка белья", quantity: 1, price: 170050, sum: 170050 }],
      },
    );
    expect(out.fields).toEqual({
      Контрагент_Key: R(1),
      ДоговорКонтрагента_Key: R(11),
      СтруктурнаяЕдиница: R(31),
      СтруктурнаяЕдиница_Type: "StandardODATA.Catalog_БанковскиеСчета",
      КодНазначенияПлатежа: "859",
      Комментарий: "по заявке",
    });
    expect(out.tables).toEqual({
      Услуги: [{ Номенклатура_Key: R(21), Количество: 1, Цена: 170050, Сумма: 170050 }],
    });
    const byBin = await fromReadable(conn as never, em as never, { counterparty: "850101300124" }, {});
    expect(byBin.fields["Контрагент_Key"]).toBe(R(2));
  });

  it("guid и реквизиты 1С — как есть; несколько похожих — ошибка со списком", async () => {
    const out = await fromReadable(
      conn as never,
      em as never,
      { counterparty: { guid: R(2) }, Комментарий: "x" },
      {},
    );
    expect(out.fields).toEqual({ Контрагент_Key: R(2), Комментарий: "x" });
    await expect(fromReadable(conn as never, em as never, { counterparty: "Алексеев" }, {})).rejects.toThrow(
      /несколько/,
    );
    await expect(fromReadable(conn as never, em as never, { counterparty: "Бета" }, {})).rejects.toThrow(
      /не найден/,
    );
  });
});

describe("fromReadable: название в реквизите-ссылке (*_Key, Edm.Guid)", () => {
  // Как настоящий $metadata: реквизиты-ссылки — Edm.Guid. Раньше название уходило в 1С как есть.
  const g = (name: string) => p(name, "Edm.Guid");
  const TYPED = {
    entitySet: "Document_СчетНаОплатуПокупателю",
    properties: [
      g("Контрагент_Key"),
      g("ДоговорКонтрагента_Key"),
      g("Склад_Key"),
      g("СчетЗатратБУ_Key"),
      p("Комментарий"),
      p("Услуги", "Collection(StandardODATA.Document_СчетНаОплатуПокупателю_Услуги_RowType)"),
    ],
    navigations: [{ name: "СчетЗатратБУ", toType: "ChartOfAccounts_Типовой" }],
  };
  const ROWS = {
    entitySet: "Document_СчетНаОплатуПокупателю_Услуги",
    properties: [g("Номенклатура_Key"), p("Количество"), p("Цена")],
  };
  const typedMeta = new Map([
    ...META,
    ["Document_СчетНаОплатуПокупателю_Услуги", ROWS],
    ["Catalog_Склады", { entitySet: "Catalog_Склады", properties: [p("Ref_Key"), p("Description")] }],
  ]);
  const store: Record<string, Array<Record<string, unknown>>> = {
    ...STORE,
    Catalog_Склады: [{ Ref_Key: R(41), Description: "Основной склад" }],
  };
  const typedConn = {
    ...conn,
    getMetadata: async () => ({ entities: typedMeta }),
    client: {
      getCollection: async (path: string) => {
        const set = path.split("?")[0]!;
        const q = new URLSearchParams(path.slice(path.indexOf("?") + 1));
        return {
          value: (store[set] ?? []).filter((r) => matches(r as never, q.get("$filter") ?? undefined)),
        };
      },
    },
  };
  const run = (fields: Record<string, unknown>, tables: Record<string, unknown[]> = {}) =>
    collectWarnings(() => fromReadable(typedConn as never, TYPED as never, fields as never, tables as never));

  it("Контрагент_Key и Номенклатура_Key по названию → guid с предупреждением autocorrected", async () => {
    const { value, warnings } = await run(
      { Контрагент_Key: "ИП Алексеев", Комментарий: "x" },
      { Услуги: [{ Номенклатура_Key: "Стирка белья", Количество: 1, Цена: 10 }] },
    );
    expect(value.fields).toEqual({ Контрагент_Key: R(1), Комментарий: "x" });
    expect(value.tables).toEqual({ Услуги: [{ Номенклатура_Key: R(21), Количество: 1, Цена: 10 }] });
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "autocorrected",
        param: "Контрагент_Key",
        from: "ИП Алексеев",
        to: R(1),
      }),
      expect.objectContaining({ code: "autocorrected", param: "Услуги.Номенклатура_Key", to: R(21) }),
    ]);
    expect(warnings[0]!.detail).toMatch(/найдено «ИП Алексеев»/);
  });

  it("Контрагент_Key задаёт владельца договора: договор по названию — среди договоров этого контрагента", async () => {
    const { value } = await run({ contract: { name: "Договор об оказании услуг №2" }, Контрагент_Key: R(2) });
    expect(value.fields).toEqual({ Контрагент_Key: R(2), ДоговорКонтрагента_Key: R(12) });
    const byName = await run({
      contract: "Договор об оказании услуг №2",
      Контрагент_Key: "ИП Алексеев Плюс",
    });
    expect(byName.value.fields["ДоговорКонтрагента_Key"]).toBe(R(12));
  });

  it("несколько — 422 ambiguous_reference с кандидатами; нет — ref_not_found", async () => {
    const amb = await run({ Контрагент_Key: "Алексеев" }).catch((e: unknown) => e);
    expect(amb).toBeInstanceOf(ProblemError);
    expect((amb as ProblemError).message).toMatch(/несколько/);
    expect((amb as ProblemError).problem).toMatchObject({
      code: "ambiguous_reference",
      status: 422,
      param: "Контрагент_Key",
      details: {
        candidates: [
          { id: R(1), name: "ИП Алексеев" },
          { id: R(2), name: "ИП Алексеев Плюс" },
        ],
      },
    });
    const none = await run({ Контрагент_Key: "Бета" }).catch((e: unknown) => e);
    expect((none as ProblemError).problem).toMatchObject({ code: "ref_not_found", param: "Контрагент_Key" });
    expect((none as ProblemError).message).toMatch(/не найден/);
  });

  it("единственное частичное совпадение в понятном поле — принимается с предупреждением (видно название)", async () => {
    const { value, warnings } = await run({ counterparty: "Алексеев Плюс" });
    expect(value.fields["Контрагент_Key"]).toBe(R(2));
    expect(warnings[0]).toMatchObject({ code: "autocorrected", param: "counterparty" });
    expect(warnings[0]!.detail).toMatch(/«ИП Алексеев Плюс».*не точное/);
    // точное название в понятном поле — без предупреждения, как раньше
    expect((await run({ counterparty: "ИП Алексеев" })).warnings).toEqual([]);
  });

  it("код счёта, текст договора, guid'…' и пустые значения — без поиска", async () => {
    const { value, warnings } = await run({
      СчетЗатратБУ_Key: "7210",
      ДоговорКонтрагента_Key: "Без договора",
      Контрагент_Key: `guid'${R(1).toUpperCase()}'`,
      Склад_Key: "",
    });
    expect(value.fields).toEqual({
      СчетЗатратБУ_Key: "7210",
      ДоговорКонтрагента_Key: "Без договора",
      Контрагент_Key: `guid'${R(1).toUpperCase()}'`,
      Склад_Key: "",
    });
    expect(warnings).toEqual([]);
  });

  it("объект {name} в Склад_Key — ищется (раньше «не ссылка»)", async () => {
    const { value } = await run({ Склад_Key: { name: "Основной склад" } });
    expect(value.fields).toEqual({ Склад_Key: R(41) });
  });
});

describe("fromReadable: значение перечисления в составном поле", () => {
  // прод 16.11.2026: «Вид платежа» = «Налог» в СубконтоДтБУ2 платёжки — «не известен справочник — передайте guid»
  const PP = {
    entitySet: "Document_ПлатежноеПоручениеИсходящее",
    properties: [p("СубконтоДтБУ2"), p("СубконтоДтБУ2_Type"), p("Комментарий")],
  };
  const XML =
    '<EnumType Name="ВидыПлатежейВБюджетИФонды" UnderlyingType="Edm.Int32"><Member Name="Налог"/>' +
    '<Member Name="ПениАкт"/><Member Name="Штраф"/></EnumType>' +
    '<EnumType Name="ВидыШтрафов" UnderlyingType="Edm.Int32"><Member Name="Штраф"/></EnumType>';
  const withEnums = { ...conn, client: { ...conn.client, getText: async () => XML } };

  it("«Налог» — значение и тип перечисления, как хранит 1С", async () => {
    const out = await fromReadable(withEnums as never, PP as never, { СубконтоДтБУ2: "Налог" }, {});
    expect(out.fields).toEqual({
      СубконтоДтБУ2: "Налог",
      СубконтоДтБУ2_Type: "StandardODATA.ВидыПлатежейВБюджетИФонды",
    });
    const typed = await fromReadable(
      withEnums as never,
      PP as never,
      { СубконтоДтБУ2: { name: "пениакт", type: "StandardODATA.ВидыПлатежейВБюджетИФонды" } },
      {},
    );
    expect(typed.fields["СубконтоДтБУ2"]).toBe("ПениАкт");
  });

  it("значение в нескольких перечислениях или не из списка — понятная ошибка; без $metadata — как раньше", async () => {
    await expect(
      fromReadable(withEnums as never, PP as never, { СубконтоДтБУ2: "Штраф" }, {}),
    ).rejects.toThrow(/нескольких перечислениях/);
    await expect(
      fromReadable(
        withEnums as never,
        PP as never,
        { СубконтоДтБУ2: { name: "Взнос", type: "ВидыПлатежейВБюджетИФонды" } },
        {},
      ),
    ).rejects.toThrow(/Допустимые: Налог, ПениАкт, Штраф/);
    await expect(fromReadable(conn as never, PP as never, { СубконтоДтБУ2: "Налог" }, {})).rejects.toThrow(
      /не известен справочник/,
    );
  });
});
