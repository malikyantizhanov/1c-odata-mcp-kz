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

describe("fromReadable: понятное имя — в реквизит, который есть у этого документа", () => {
  // Повторный прогон агента: currency, organization_bank_account в платёжках и кассовых ордерах давали «нет полей
  // Валюта, БанковскийСчетОрганизации» и «не ссылка» для {guid}: словарь брал первое русское имя синонима.
  const g = (name: string) => p(name, "Edm.Guid");
  const KZT = R(51);
  const ACC_7210 = R(61);
  const ACC_1710 = R(62);
  const payment = (entitySet: string) => ({
    entitySet,
    properties: [
      g("Организация_Key"),
      g("СчетОрганизации_Key"),
      g("ВалютаДокумента_Key"),
      g("Контрагент_Key"),
      g("СчетКонтрагента_Key"),
      p("СуммаДокумента", "Edm.Double"),
      p("НазначениеПлатежа"),
      p("Комментарий"),
      p("РасшифровкаПлатежа", `Collection(StandardODATA.${entitySet}_РасшифровкаПлатежа_RowType)`),
    ],
    navigations: [
      { name: "СчетОрганизации", toType: "Catalog_БанковскиеСчета" },
      { name: "ВалютаДокумента", toType: "Catalog_Валюты" },
      { name: "Контрагент", toType: "Catalog_Контрагенты" },
      { name: "СчетКонтрагента", toType: "Catalog_БанковскиеСчета" },
    ],
  });
  const breakdown = (entitySet: string) => ({
    entitySet: `${entitySet}_РасшифровкаПлатежа`,
    properties: [
      g("ДоговорКонтрагента_Key"),
      g("СчетУчетаРасчетовСКонтрагентом_Key"),
      g("СчетУчетаРасчетовПоАвансам_Key"),
      p("СуммаПлатежа", "Edm.Double"),
    ],
    navigations: [
      { name: "ДоговорКонтрагента", toType: "Catalog_ДоговорыКонтрагентов" },
      { name: "СчетУчетаРасчетовСКонтрагентом", toType: "ChartOfAccounts_Типовой" },
      { name: "СчетУчетаРасчетовПоАвансам", toType: "ChartOfAccounts_Типовой" },
    ],
  });
  const PP_OUT = payment("Document_ПлатежноеПоручениеИсходящее");
  const PP_IN = payment("Document_ПлатежноеПоручениеВходящее");
  const PKO = {
    entitySet: "Document_ПриходныйКассовыйОрдер",
    properties: [g("Организация_Key"), g("ВалютаДокумента_Key"), g("Контрагент_Key"), p("Комментарий")],
    navigations: [{ name: "ВалютаДокумента", toType: "Catalog_Валюты" }],
  };
  // Строки поступления услуг: счёт затрат — СчетЗатратБУ_Key / СчетЗатратНУ_Key, «СчетЗатрат» без суффикса нет.
  const RECEIPT_ROWS = {
    entitySet: "Document_ПоступлениеТоваровУслуг_Услуги",
    properties: [
      g("Номенклатура_Key"),
      p("Количество"),
      p("Цена"),
      g("СчетЗатратБУ_Key"),
      g("СчетЗатратНУ_Key"),
    ],
    navigations: [
      { name: "СчетЗатратБУ", toType: "ChartOfAccounts_Типовой" },
      { name: "СчетЗатратНУ", toType: "ChartOfAccounts_Налоговый" },
    ],
  };
  const RECEIPT = {
    entitySet: "Document_ПоступлениеТоваровУслуг",
    properties: [
      g("Контрагент_Key"),
      p("Услуги", "Collection(StandardODATA.Document_ПоступлениеТоваровУслуг_Услуги_RowType)"),
    ],
  };
  const store: Record<string, Array<Record<string, unknown>>> = {
    ...STORE,
    Catalog_Валюты: [{ Ref_Key: KZT, Code: "398", Description: "KZT" }],
    Catalog_БанковскиеСчета: [
      { Ref_Key: R(31), Description: "Расчетный счет (Halyk Bank KZT)", DeletionMark: false },
      { Ref_Key: R(32), Description: "Счёт поставщика", DeletionMark: false },
    ],
    ChartOfAccounts_Типовой: [
      { Ref_Key: ACC_7210, Code: "7210", Description: "Административные расходы" },
      { Ref_Key: ACC_1710, Code: "1710", Description: "Авансы выданные" },
    ],
  };
  const typedMeta = new Map<string, unknown>([
    ...META,
    ...Object.keys(store).map(
      (s) => [s, { entitySet: s, properties: Object.keys(store[s]![0]!).map((k) => p(k)) }] as const,
    ),
    [PP_OUT.entitySet, PP_OUT],
    [PP_IN.entitySet, PP_IN],
    [`${PP_OUT.entitySet}_РасшифровкаПлатежа`, breakdown(PP_OUT.entitySet)],
    [`${PP_IN.entitySet}_РасшифровкаПлатежа`, breakdown(PP_IN.entitySet)],
    [PKO.entitySet, PKO],
    [RECEIPT.entitySet, RECEIPT],
    [RECEIPT_ROWS.entitySet, RECEIPT_ROWS],
  ]);
  const typedConn = {
    ...conn,
    getMetadata: async () => ({ entities: typedMeta }),
    available: async () => new Set(typedMeta.keys()),
    client: {
      getCollection: async (path: string) => {
        const set = path.split("?")[0]!;
        const q = new URLSearchParams(path.slice(path.indexOf("?") + 1));
        const top = Number(q.get("$top") ?? 1000);
        return {
          value: (store[set] ?? [])
            .filter((r) => matches(r as never, q.get("$filter") ?? undefined))
            .slice(0, top),
        };
      },
    },
  };
  const run = (em: unknown, fields: Record<string, unknown>, tables: Record<string, unknown[]> = {}) =>
    collectWarnings(() => fromReadable(typedConn as never, em as never, fields as never, tables as never));
  const fail = (em: unknown, fields: Record<string, unknown>, tables: Record<string, unknown[]> = {}) =>
    run(em, fields, tables).then(
      () => {
        throw new Error("ожидалась ошибка");
      },
      (e: unknown) => e as ProblemError,
    );

  it("ПП исходящее: currency → ВалютаДокумента_Key, organization_bank_account → СчетОрганизации_Key", async () => {
    const { value, warnings } = await run(PP_OUT, {
      currency: "KZT",
      organization_bank_account: R(31),
      counterparty: R(1),
      comment: "оплата",
    });
    expect(value.fields).toEqual({
      ВалютаДокумента_Key: KZT,
      СчетОрганизации_Key: R(31),
      Контрагент_Key: R(1),
      Комментарий: "оплата",
    });
    // словарь — каноническое имя: без предупреждений
    expect(warnings).toEqual([]);
    // валюта кодом — тоже
    expect((await run(PP_OUT, { currency: "398" })).value.fields).toEqual({ ВалютаДокумента_Key: KZT });
  });

  it("ПП входящее: ссылки объектом {guid} и {ref} — для любого ссылочного алиаса, как у counterparty", async () => {
    const { value } = await run(PP_IN, {
      currency: { guid: KZT },
      organization_bank_account: { guid: R(31) },
      counterparty: { guid: R(1) },
      counterparty_bank_account: { ref: R(32) },
    });
    expect(value.fields).toEqual({
      ВалютаДокумента_Key: KZT,
      СчетОрганизации_Key: R(31),
      Контрагент_Key: R(1),
      СчетКонтрагента_Key: R(32),
    });
    expect(
      (await run(PP_IN, { organization_bank_account: { name: "Счёт поставщика" } })).value.fields,
    ).toEqual({ СчетОрганизации_Key: R(32) });
  });

  it("ПКО и РКО: currency строкой и guid → ВалютаДокумента_Key", async () => {
    expect((await run(PKO, { currency: "KZT" })).value.fields).toEqual({ ВалютаДокумента_Key: KZT });
    expect((await run(PKO, { currency: KZT })).value.fields).toEqual({ ВалютаДокумента_Key: KZT });
  });

  it("договор платёжки только в строках: contract в шапке — unknown_field с подсказкой РасшифровкаПлатежа (и для {name})", async () => {
    for (const contract of [R(11), { name: "Договор об оказании услуг №2" }]) {
      const e = await fail(PP_OUT, { counterparty: R(1), contract });
      expect(e).toBeInstanceOf(ProblemError);
      expect(e.problem).toMatchObject({ code: "unknown_field", param: "contract", status: 422 });
      expect(e.message).toMatch(/нет полей contract; есть: .*ВалютаДокумента_Key/);
      expect(e.message).toMatch(
        /contract — поле строк табличной части РасшифровкаПлатежа \(tables\.payment_breakdown\[\]\.ДоговорКонтрагента\)/,
      );
      expect(e.message).not.toMatch(/не ссылка/);
    }
    // в строках — как обычно: договор контрагента по названию, счёт кодом
    const { value } = await run(
      PP_OUT,
      { counterparty: R(1) },
      {
        payment_breakdown: [
          { contract: { name: "Договор об оказании услуг №2" }, advance_account: "1710", payment_sum: 10 },
        ],
      },
    );
    expect(value.tables).toEqual({
      РасшифровкаПлатежа: [
        { ДоговорКонтрагента_Key: R(11), СчетУчетаРасчетовПоАвансам_Key: "1710", СуммаПлатежа: 10 },
      ],
    });
  });

  it("счёт в шапке, которого там нет (СчетУчетаРасчетовПоАвансам без _Key) — подсказка про строки", async () => {
    const e = await fail(PP_OUT, { СчетУчетаРасчетовПоАвансам: "1710" });
    expect(e.problem).toMatchObject({ code: "unknown_field", param: "СчетУчетаРасчетовПоАвансам" });
    expect(e.message).toMatch(
      /СчетУчетаРасчетовПоАвансам — поле строк табличной части РасшифровкаПлатежа \(tables\.payment_breakdown\[\]\.СчетУчетаРасчетовПоАвансам\)/,
    );
  });

  it("имя счёта без «БУ» и без _Key → единственный СчетЗатратБУ_Key; код счёта остаётся кодом", async () => {
    for (const row of [{ СчетЗатрат: "7210" }, { СчетЗатрат_Key: "7210" }, { expense_account: "7210" }]) {
      const { value, warnings } = await run(RECEIPT, {}, { services: [{ nomenclature: R(21), ...row }] });
      expect(value.tables).toEqual({ Услуги: [{ Номенклатура_Key: R(21), СчетЗатратБУ_Key: "7210" }] });
      expect(warnings).toEqual([
        expect.objectContaining({
          code: "autocorrected",
          to: "СчетЗатратБУ",
          param: `Услуги.${Object.keys(row)[0]}`,
        }),
      ]);
    }
    // реквизит 1С как есть — без изменений и без предупреждения
    const exact = await run(RECEIPT, {}, { Услуги: [{ СчетЗатратБУ_Key: "7210" }] });
    expect(exact.value.tables).toEqual({ Услуги: [{ СчетЗатратБУ_Key: "7210" }] });
    expect(exact.warnings).toEqual([]);
  });

  it("поля нет нигде — unknown_field с ближайшим именем; строка — с подсказкой про шапку", async () => {
    const e = await fail(PP_OUT, { Коментарий: "x" });
    expect(e.problem).toMatchObject({ code: "unknown_field", suggestion: "Комментарий" });
    expect(e.message).toMatch(/Коментарий — возможно, имелось в виду Комментарий/);
    const row = await fail(RECEIPT, {}, { services: [{ counterparty: R(1) }] });
    expect(row.message).toMatch(
      /Услуги, строка 1: нет полей counterparty; .*поле шапки \(fields\.Контрагент\)/,
    );
  });
});

describe("fromReadable: договор по названию — среди договоров контрагента, с вариантами", () => {
  const g = (name: string) => p(name, "Edm.Guid");
  const ORG_A = R(71);
  const ORG_B = R(72);
  const contracts = [
    {
      Ref_Key: R(81),
      Description: "Договор б/н",
      НомерДоговора: "б/н",
      ДатаДоговора: "2026-01-10T00:00:00",
      Owner_Key: R(1),
      Организация_Key: ORG_A,
      ВидДоговора: "СПокупателем",
      DeletionMark: false,
    },
    {
      Ref_Key: R(82),
      Description: "Договор б/н",
      НомерДоговора: "б/н",
      ДатаДоговора: "2026-02-10T00:00:00",
      Owner_Key: R(1),
      Организация_Key: ORG_B,
      ВидДоговора: "СПокупателем",
      DeletionMark: false,
    },
    {
      Ref_Key: R(83),
      Description: "Договор поставки № 5",
      НомерДоговора: "5",
      Owner_Key: R(1),
      Организация_Key: ORG_A,
      ВидДоговора: "СПоставщиком",
      DeletionMark: false,
    },
    // Другой контрагент: полное название у договора «Прочее», вхождение — у договора с покупателем (FIX5).
    {
      Ref_Key: R(84),
      Description: "Договор на Разработку Программного Обеспечения",
      НомерДоговора: "15/23",
      Owner_Key: R(2),
      Организация_Key: ORG_A,
      ВидДоговора: "Прочее",
      DeletionMark: false,
    },
    {
      Ref_Key: R(85),
      Description: "Договор на разработку программного обеспечения (услуга: разработка)",
      НомерДоговора: "12/2026",
      Owner_Key: R(2),
      Организация_Key: ORG_A,
      ВидДоговора: "СПокупателем",
      DeletionMark: false,
    },
  ];
  const DOC = {
    entitySet: "Document_РеализацияТоваровУслуг",
    properties: [g("Организация_Key"), g("Контрагент_Key"), g("ДоговорКонтрагента_Key")],
  };
  const meta = new Map<string, unknown>([
    ...META,
    [DOC.entitySet, DOC],
    [
      "Catalog_ДоговорыКонтрагентов",
      {
        entitySet: "Catalog_ДоговорыКонтрагентов",
        properties: Object.keys(contracts[0]!).map((k) => p(k)),
      },
    ],
  ]);
  const c = {
    ...conn,
    getMetadata: async () => ({ entities: meta }),
    available: async () => new Set(meta.keys()),
    client: {
      getCollection: async (path: string) => {
        const set = path.split("?")[0]!;
        const q = new URLSearchParams(path.slice(path.indexOf("?") + 1));
        const rows = set === "Catalog_ДоговорыКонтрагентов" ? contracts : (STORE[set] ?? []);
        return { value: rows.filter((r) => matches(r as never, q.get("$filter") ?? undefined)) };
      },
    },
  };
  const run = (fields: Record<string, unknown>, org?: string) =>
    fromReadable(
      c as never,
      DOC as never,
      fields as never,
      {},
      false,
      org ? { organization: async () => org } : {},
    );

  it("{name} не найден — ref_not_found с договорами контрагента (id, номер, дата, вид)", async () => {
    for (const contract of [{ name: "Договор № 77" }, "Договор № 77"]) {
      const e = (await run({ counterparty: R(1), contract }).catch((x: unknown) => x)) as ProblemError;
      expect(e).toBeInstanceOf(ProblemError);
      expect(e.message).toMatch(
        /договор «Договор № 77» у контрагента не найден\. Договоры контрагента: «Договор б\/н»/,
      );
      expect(e.problem).toMatchObject({ code: "ref_not_found", param: "contract", status: 422 });
      expect((e.problem.details as { candidates: unknown[] }).candidates).toEqual([
        { id: R(81), name: "Договор б/н", number: "б/н", date: "2026-01-10", kind: "СПокупателем" },
        { id: R(82), name: "Договор б/н", number: "б/н", date: "2026-02-10", kind: "СПокупателем" },
        { id: R(83), name: "Договор поставки № 5", number: "5", kind: "СПоставщиком" },
      ]);
    }
    // ДоговорКонтрагента_Key объектом {name} — так же
    const byKey = (await run({ Контрагент_Key: R(1), ДоговорКонтрагента_Key: { name: "№ 77" } }).catch(
      (x: unknown) => x,
    )) as ProblemError;
    expect(byKey.problem).toMatchObject({ code: "ref_not_found", param: "ДоговорКонтрагента_Key" });
  });

  it("несколько подходящих — ambiguous_reference со списком, без молчаливого выбора; организация сужает", async () => {
    const e = (await run({ counterparty: R(1), contract: "б/н" }).catch((x: unknown) => x)) as ProblemError;
    expect(e.problem).toMatchObject({ code: "ambiguous_reference", param: "contract", status: 422 });
    expect(e.message).toMatch(/несколько договоров контрагента/);
    expect((e.problem.details as { candidates: Array<{ id: string }> }).candidates.map((x) => x.id)).toEqual([
      R(81),
      R(82),
    ]);
    expect((await run({ counterparty: R(1), contract: "б/н" }, ORG_B)).fields).toEqual({
      Контрагент_Key: R(1),
      ДоговорКонтрагента_Key: R(82),
    });
    // организация из полей документа — тоже
    expect(
      (await run({ contract: { name: "б/н" }, organization: { guid: ORG_A }, counterparty: R(1) })).fields[
        "ДоговорКонтрагента_Key"
      ],
    ).toBe(R(81));
    // номер договора — однозначно
    expect((await run({ counterparty: R(1), contract: "№ 5" })).fields["ДоговорКонтрагента_Key"]).toBe(R(83));
  });

  it("текст подходит к договору «Прочее» и к договору с покупателем — ambiguous_reference, вид не выбирает", async () => {
    for (const contract of [
      { name: "Договор на разработку" },
      "договор на разработку программного обеспечения",
    ]) {
      const e = (await run({ counterparty: R(2), contract }).catch((x: unknown) => x)) as ProblemError;
      expect(e).toBeInstanceOf(ProblemError);
      expect(e.problem).toMatchObject({ code: "ambiguous_reference", param: "contract", status: 422 });
      expect((e.problem.details as { candidates: unknown[] }).candidates).toEqual([
        {
          id: R(85),
          name: "Договор на разработку программного обеспечения (услуга: разработка)",
          number: "12/2026",
          kind: "СПокупателем",
        },
        {
          id: R(84),
          name: "Договор на Разработку Программного Обеспечения",
          number: "15/23",
          kind: "Прочее",
        },
      ]);
    }
    // Номер — однозначно, в том числе договора другого вида.
    expect((await run({ counterparty: R(2), contract: "№ 15/23" })).fields["ДоговорКонтрагента_Key"]).toBe(
      R(84),
    );
  });

  it("текст в ДоговорКонтрагента_Key — как раньше, без поиска (подбор withDefaultContract в MCP)", async () => {
    expect((await run({ Контрагент_Key: R(1), ДоговорКонтрагента_Key: "Без договора" })).fields).toEqual({
      Контрагент_Key: R(1),
      ДоговорКонтрагента_Key: "Без договора",
    });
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

describe("fromReadable: аналитика строки названием", () => {
  // прод 24.12.2026: СубконтоЗатратБУ1 «Услуги ГПХ» — «не известен справочник — передайте guid», план отклонялся целиком
  const KINDS = "ChartOfCharacteristicTypes_ВидыСубконтоТиповые";
  const CHART = "ChartOfAccounts_Типовой";
  const ROWS = "Document_Поступление_Услуги";
  const doc = {
    entitySet: "Document_Поступление",
    properties: [p("Услуги", "Collection(StandardODATA.Document_Поступление_Услуги_RowType)")],
  };
  const data: Record<string, Array<Record<string, unknown>>> = {
    Catalog_СтатьиЗатрат: [
      { Ref_Key: R(501), Description: "Услуги ГПХ", DeletionMark: false },
      { Ref_Key: R(502), Description: "Аренда", DeletionMark: false },
    ],
    [KINDS]: [
      {
        Ref_Key: R(510),
        Description: "Статьи затрат",
        DeletionMark: false,
        ValueType: { Types: ["CatalogRef.СтатьиЗатрат"] },
      },
    ],
    [CHART]: [
      {
        Ref_Key: R(520),
        Code: "7210",
        Description: "Административные расходы",
        ExtDimensionTypes: [{ LineNumber: "1", ExtDimensionType_Key: R(510) }],
      },
    ],
  };
  const entities = new Map<string, unknown>([
    [doc.entitySet, doc],
    [
      ROWS,
      {
        entitySet: ROWS,
        properties: ["СчетЗатратБУ_Key", "СубконтоЗатратБУ1", "СубконтоЗатратБУ1_Type"].map((n) => p(n)),
        navigations: [{ name: "СчетЗатратБУ", toType: CHART }],
      },
    ],
    ...Object.entries(data).map(
      ([set, rows]) => [set, { entitySet: set, properties: Object.keys(rows[0]!).map((k) => p(k)) }] as const,
    ),
  ]);
  const rows = (path: string) => {
    const q = new URLSearchParams(path.slice(path.indexOf("?") + 1));
    return (data[path.split(/[?(]/)[0]!] ?? []).filter((r) =>
      matches(r as never, q.get("$filter") ?? undefined),
    );
  };
  const db = () => ({
    getMetadata: async () => ({ entities }),
    available: async () => new Set(entities.keys()),
    behavior: { pageSize: 100, maxRows: 1000 },
    client: {
      getCollection: async (path: string) => ({ value: /\$skip=[1-9]/.test(path) ? [] : rows(path) }),
      getEntity: async (path: string) =>
        (data[path.split("(")[0]!] ?? []).find((r) => path.includes(String(r.Ref_Key))),
    },
  });
  const run = (row: Record<string, unknown>) =>
    fromReadable(db() as never, doc as never, {}, { Услуги: [row] } as never);

  it.each([
    ["код", "7210"],
    ["ссылка", R(520)],
  ])("справочник узнаётся по счёту строки (%s), порядок полей не важен", async (_how, account) => {
    const out = await run({ СубконтоЗатратБУ1: "Услуги ГПХ", СчетЗатратБУ_Key: account });
    expect(out.tables["Услуги"]).toEqual([
      {
        СчетЗатратБУ_Key: account,
        СубконтоЗатратБУ1: R(501),
        СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
      },
    ]);
  });

  it("счёта в строке нет — сказано, чего не хватает; названия нет в справочнике — назван справочник", async () => {
    await expect(run({ СубконтоЗатратБУ1: "Услуги ГПХ" })).rejects.toThrow(
      /СчетЗатратБУ_Key в ней не указан/,
    );
    await expect(run({ СубконтоЗатратБУ1: "Космос", СчетЗатратБУ_Key: "7210" })).rejects.toThrow(
      /счёт 7210, «Статьи затрат».*Catalog_СтатьиЗатрат/,
    );
  });
});
