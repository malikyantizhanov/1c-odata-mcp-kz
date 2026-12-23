import { describe, expect, it, vi } from "vitest";
import { DOCUMENTS } from "../src/config/mapping.js";
import type { Connection } from "../src/context.js";
import { isPaymentHistorySet, paymentHistory } from "../src/core/payment-history.js";
import type { EntityMeta, MetaProperty } from "../src/types/odata.js";
import { id } from "./support/fake-1c.js";

type Row = Record<string, unknown>;

const [outgoing, bankPayment] = DOCUMENTS.bankOut;
const [incoming] = DOCUMENTS.bankIn;
const breakdown = "РасшифровкаПлатежа";
const organization = id(1);
const account = id(2);
const currency = id(3);
const party = id(4);
const contract = id(5);
const sourceRef = id(91);
const source = {
  Ref_Key: sourceRef,
  Date: "2026-12-19T12:00:00",
  Организация_Key: organization,
  СчетОрганизации_Key: account,
  ВалютаДокумента_Key: currency,
  Контрагент_Key: party,
  ВидОперации: "ОплатаПоставщику",
  КодНазначенияПлатежа: "710",
  НазначениеПлатежа: "Поддержка серверной инфраструктуры",
  СуммаДокумента: 100,
};

function row(ref = id(11), changes: Row = {}): Row {
  return {
    ...source,
    Ref_Key: ref,
    Date: "2026-12-15T12:00:00",
    Number: "52",
    Posted: true,
    DeletionMark: false,
    [breakdown]: [],
    ...changes,
  };
}

function setMeta(entitySet: string, exclude: string[] = []): EntityMeta {
  const fields: Array<[string, string]> = [
    ...[
      "Ref_Key",
      "Организация_Key",
      "СчетОрганизации_Key",
      "ВалютаДокумента_Key",
      "Контрагент_Key",
      "СчетКонтрагента_Key",
      "ВидНалога_Key",
      "СчетБанк_Key",
    ].map((name): [string, string] => [name, "Edm.Guid"]),
    ...["Posted", "DeletionMark"].map((name): [string, string] => [name, "Edm.Boolean"]),
    ...[
      "Number",
      "ВидОперации",
      "КодБК",
      "КодНазначенияПлатежа",
      "НазначениеПлатежа",
      "ДокументОснование",
      "ДокументОснование_Type",
    ].map((name): [string, string] => [name, "Edm.String"]),
    ["Date", "Edm.DateTime"],
    ["СуммаДокумента", "Edm.Decimal"],
    [breakdown, `Collection(StandardODATA.${entitySet}_${breakdown}_RowType)`],
  ];
  const properties: MetaProperty[] = fields
    .filter(([name]) => !exclude.includes(name))
    .map(([name, type]) => ({ name, type, nullable: true }));
  return {
    entitySet,
    properties,
    entityType: entitySet,
    class: "document",
    shortName: entitySet,
    keys: ["Ref_Key"],
    navigations: [],
  };
}

function setup(entities = [setMeta(outgoing)], values: Row[] = []) {
  const getCollection = vi.fn(async (_path: string) => ({ value: values }));
  const getMetadata = vi.fn(async () => ({
    entities: new Map(entities.map((entity) => [entity.entitySet, entity])),
  }));
  const conn = { client: { getCollection }, getMetadata } as unknown as Connection;
  return { conn, getCollection, getMetadata };
}

function query(asked: string) {
  return new URL(asked, "http://internal.invalid").searchParams;
}

it("применяет опубликованные условия к одному запросу и локально отбрасывает чужие и непроведённые документы", async () => {
  const accepted = row(id(90), {
    СуммаДокумента: 150,
    КодБК: "123456",
    СчетБанк_Key: id(50),
    [breakdown]: [
      { СуммаПлатежа: 150, ДоговорКонтрагента_Key: contract, СчетУчетаРасчетовСКонтрагентомБУ_Key: id(51) },
    ],
  });
  const { conn, getCollection } = setup(
    [setMeta(outgoing, ["ВидНалога_Key"])],
    [
      row(id(24), { Posted: false }),
      row(id(25), { DeletionMark: true }),
      row(id(26), { Организация_Key: id(100) }),
      row(id(27), { СчетОрганизации_Key: id(101) }),
      row(id(28), { ВалютаДокумента_Key: id(102) }),
      row(id(29), { Date: "2026-12-19T12:00:01" }),
      row(id(30), { Posted: "true" }),
      row(sourceRef),
      accepted,
    ],
  );

  const result = await paymentHistory(conn, outgoing, { ...source, КодБК: "123456" });
  expect(getCollection).toHaveBeenCalledTimes(1);
  const params = query(getCollection.mock.calls[0]![0]);
  expect(params.get("$filter")).toContain(`Организация_Key eq guid'${organization}'`);
  expect(params.get("$filter")).toContain(`СчетОрганизации_Key eq guid'${account}'`);
  expect(params.get("$filter")).toContain(`ВалютаДокумента_Key eq guid'${currency}'`);
  expect(params.get("$filter")).toContain("Posted eq true and DeletionMark eq false");
  expect(params.get("$filter")).toContain("Date lt datetime'2026-12-19T12:00:00'");
  expect(params.get("$orderby")).toBe("Date desc");
  expect(params.get("$top")).toBe("100");
  expect(params.get("$select")).toContain(breakdown);
  expect(params.get("$select")).not.toContain("ВидНалога_Key");
  expect(result?.similarPayments).toHaveLength(1);
  expect(result?.similarPayments[0]).toMatchObject({
    id: accepted.Ref_Key,
    amount: 150,
    budgetCode: "123456",
    contractRef: contract,
    ledgerRef: id(51),
    bankLedgerRef: id(50),
  });
  expect(result?.similarPayments[0]?.matchReasons).toContain("Тот же контрагент");
  expect(result?.paymentHistory).toMatchObject({
    status: "found",
    scope: { examined: 9, found: 1, searchedEntitySets: [outgoing] },
  });
});

it("сохраняет разноску по всем строкам, одинаковые колонки и редкий вариант счёта среди более новых примеров", async () => {
  const rows = Array.from({ length: 7 }, (_, index) =>
    row(id(20 + index), {
      [breakdown]: [
        { СуммаПлатежа: 100, ДоговорКонтрагента_Key: contract, СчетУчетаРасчетовСКонтрагентомБУ_Key: id(51) },
      ],
    }),
  );
  rows.push(
    row(id(80), {
      Date: "2026-11-01T12:00:00",
      [breakdown]: [
        {
          LineNumber: 1,
          СуммаПлатежа: 21,
          ДоговорКонтрагента_Key: contract,
          СчетУчетаРасчетовСКонтрагентомБУ_Key: id(520),
          СчетУчетаРасчетовСКонтрагентомНУ_Key: id(53),
        },
        {
          LineNumber: 2,
          СуммаПлатежа: 79,
          ДоговорКонтрагента_Key: id(54),
          СчетУчетаРасчетовСКонтрагентомБУ_Key: id(55),
          СтатьяДвиженияДенежныхСредств_Key: id(56),
        },
      ],
    }),
  );
  const { conn } = setup([setMeta(outgoing)], rows);
  const result = await paymentHistory(conn, outgoing, source);
  expect(result?.paymentHistory).toMatchObject({ needsChoice: true, scope: { differingPatterns: 2 } });
  expect(result?.similarPayments).toHaveLength(8);
  const split = result?.similarPayments.find((example) => example.id === id(80));
  expect(split).toMatchObject({
    contractRef: null,
    contractRefs: [contract, id(54)],
    ledgerRef: null,
    ledgerRefs: [id(55), id(520)],
    taxLedgerRef: id(53),
    cashFlowRef: id(56),
  });
  expect(split?.lineDetails).toMatch(/Строка 1.*21[^\n]*\nСтрока 2.*79/);
  expect(
    result?.similarPayments.every(
      (example) => JSON.stringify(Object.keys(example)) === JSON.stringify(Object.keys(split ?? {})),
    ),
  ).toBe(true);
});

it("не смешивает тело кредита, проценты и разные договоры при одном контрагенте", async () => {
  const payment = {
    ...source,
    ВидОперации: "РасчетыПоКредитамИЗаймамСКонтрагентами",
    КодНазначенияПлатежа: "",
    НазначениеПлатежа: "Погашение основного долга по договору № МО-КЛ-123. Заемщик: ТОО",
  };
  const { conn } = setup(
    [setMeta(outgoing)],
    [
      row(id(15), {
        ...payment,
        Ref_Key: id(15),
        Date: "2026-12-01",
        НазначениеПлатежа: "Погашение вознаграждения по договору № МО-КЛ-123. Заемщик: ТОО",
      }),
      row(id(16), {
        ...payment,
        Ref_Key: id(16),
        Date: "2026-12-01",
        НазначениеПлатежа: "Погашение основного долга по договору № МО-КЛ-122. Заемщик: ТОО",
      }),
      row(id(17), { ...payment, Ref_Key: id(17), Date: "2026-12-01" }),
    ],
  );
  const result = await paymentHistory(conn, outgoing, payment);
  expect(result?.similarPayments.map((example) => example.id)).toEqual([id(17)]);
});

it.each([
  [
    "Перечисление зарплаты для зачисления на картсчета сотрудникам согласно спискам",
    "Перечисление зарплаты сотруднику",
    "ПеречислениеЗаработнойПлаты",
  ],
  [
    "Уплата соцотчислений за ноябрь",
    "Уплата пени за соцотчисления за ноябрь",
    "ПеречислениеСоциальныхОтчислений",
  ],
])("отличает %s от %s", async (purpose, different, operation) => {
  const { conn } = setup(
    [setMeta(outgoing)],
    [
      row(id(31), { НазначениеПлатежа: different, ВидОперации: operation, КодБК: "123456" }),
      row(id(32), { НазначениеПлатежа: purpose, ВидОперации: operation, КодБК: "123456" }),
    ],
  );
  const result = await paymentHistory(conn, outgoing, {
    ...source,
    НазначениеПлатежа: purpose,
    ВидОперации: operation,
    КодБК: "123456",
  });
  expect(result?.similarPayments.map((example) => example.id)).toEqual([id(32)]);
});

it("сравнивает услугу комиссии без номера и НДС, сохраняя предупреждение о другом контрагенте", async () => {
  const purpose =
    "Комиссия за простой перевод (документ № 45 от 02.12.2026), согласно тарифам банка. НДС в т.ч. 2,10";
  const operation = "ПрочееСписаниеБезналичныхДенежныхСредств";
  const { conn } = setup(
    [setMeta(outgoing)],
    [
      row(id(11), {
        НазначениеПлатежа: purpose.replace("45", "58").replace("2,10", "4,50"),
        КодНазначенияПлатежа: "841",
        Контрагент_Key: id(85),
        ВидОперации: operation,
      }),
      row(id(12), {
        НазначениеПлатежа: "Комиссия за ведение расчётного счёта",
        КодНазначенияПлатежа: "841",
        ВидОперации: operation,
      }),
    ],
  );
  const result = await paymentHistory(conn, outgoing, {
    ...source,
    НазначениеПлатежа: purpose,
    КодНазначенияПлатежа: "841",
    ВидОперации: operation,
  });
  expect(result?.similarPayments).toMatchObject([
    {
      id: id(11),
      counterpartyAnalyticsCompatible: false,
      differences: expect.stringContaining("Другой контрагент"),
    },
  ]);
});

it("при сильных признаках делает только один запасной запрос в документ того же направления", async () => {
  const { conn, getCollection } = setup([setMeta(outgoing), setMeta(bankPayment), setMeta(incoming)]);
  getCollection.mockResolvedValueOnce({
    value: [
      row(id(20), {
        НазначениеПлатежа: "Перевод на такой же счет",
        Контрагент_Key: id(55),
        ВидОперации: "ПереводНаДругойСчет",
      }),
    ],
  });
  getCollection.mockResolvedValueOnce({ value: [row(id(77))] });
  const result = await paymentHistory(conn, outgoing, source);
  expect(getCollection.mock.calls.map(([path]) => path.split("?")[0])).toEqual([outgoing, bankPayment]);
  expect(result?.similarPayments).toMatchObject([
    {
      id: id(77),
      entitySet: bankPayment,
      differences: expect.stringContaining("Другой вид банковского документа"),
    },
  ]);
  expect(result?.paymentHistory.needsChoice).toBe(true);
});

it("различает пустую историю, недостаточный контекст и недоступную историю", async () => {
  const { conn, getCollection } = setup();
  const empty = await paymentHistory(conn, outgoing, source);
  expect(empty?.paymentHistory.status).toBe("none");
  expect(await paymentHistory(conn, outgoing, { ...source, Date: undefined })).toMatchObject({
    paymentHistory: { status: "insufficient_context" },
  });
  expect(await paymentHistory(conn, outgoing, { ...source, ВалютаДокумента_Key: undefined })).toMatchObject({
    paymentHistory: { status: "insufficient_context" },
  });
  expect(await paymentHistory(conn, "Document_СчетНаОплатуПокупателю", source)).toBeUndefined();
  expect(isPaymentHistorySet(bankPayment)).toBe(true);
  expect(getCollection).toHaveBeenCalledTimes(1);
  getCollection.mockRejectedValueOnce(new Error("Access denied"));
  expect(await paymentHistory(conn, outgoing, source)).toMatchObject({
    paymentHistory: { status: "unavailable" },
  });
  expect(getCollection).toHaveBeenCalledTimes(2);
});

it("исключает образец со старой суммой расшифровки, а проблему в самом источнике отмечает", async () => {
  const broken = row(id(12), {
    СуммаДокумента: 729.39,
    [breakdown]: [{ СуммаПлатежа: 523156.63, СуммаВзаиморасчетов: 0 }],
  });
  const good = row(id(23), {
    СуммаДокумента: 729.39,
    [breakdown]: [{ СуммаПлатежа: 729.39, СуммаВзаиморасчетов: 729.39 }],
  });
  const { conn } = setup([setMeta(outgoing)], [broken, good]);
  const result = await paymentHistory(conn, outgoing, {
    ...source,
    [breakdown]: [{ СуммаПлатежа: 101, СуммаВзаиморасчетов: 0 }],
  });
  expect(result?.similarPayments.map((example) => example.id)).toEqual([id(23)]);
  expect(result?.paymentHistory).toMatchObject({
    needsChoice: true,
    scope: { rejectedInconsistentAmounts: 1, sourceAmountsConsistent: false },
  });
  expect(result?.paymentHistory.limitations?.join(" ")).toContain("несогласованными суммами");
});

it("у ограниченной выборки без совпадений не делает вывода об отсутствии истории", async () => {
  const { conn } = setup(
    [setMeta(outgoing)],
    Array.from({ length: 100 }, (_, index) =>
      row(id(200 + index), {
        Контрагент_Key: id(88),
        ВидОперации: "ПереводНаДругойСчет",
        НазначениеПлатежа: "Пополнение счёта",
      }),
    ),
  );
  const result = await paymentHistory(conn, outgoing, source);
  expect(result?.paymentHistory).toMatchObject({
    status: "insufficient_context",
    needsChoice: true,
    scope: { limited: true, examined: 100, found: 0 },
  });
  expect(result?.similarPayments).toEqual([]);
});

it("оставляет платежи с теми же БУ и НУ, а без счетов показывает оба подтипа кредита", async () => {
  const operation = "РасчетыПоКредитамИЗаймамСКонтрагентами";
  const allocation = (bu: number, nu: number) => [
    {
      СуммаПлатежа: 100,
      СуммаВзаиморасчетов: 100,
      ДоговорКонтрагента_Key: contract,
      СчетУчетаРасчетовСКонтрагентомБУ_Key: id(bu),
      СчетУчетаРасчетовСКонтрагентомНУ_Key: id(nu),
    },
  ];
  const { conn } = setup(
    [setMeta(outgoing)],
    [
      row(id(21), {
        ВидОперации: operation,
        НазначениеПлатежа: "Погашение основного долга по кредиту",
        [breakdown]: allocation(3010, 3011),
      }),
      row(id(22), {
        Date: "2026-12-01",
        ВидОперации: operation,
        НазначениеПлатежа: "Погашение вознаграждения по кредиту",
        [breakdown]: allocation(3050, 3311),
      }),
    ],
  );
  const loan = { ...source, ВидОперации: operation, НазначениеПлатежа: "Погашение кредита" };
  // Счета уже выбраны: образец с другими счетами — не самый похожий.
  const chosen = await paymentHistory(conn, outgoing, { ...loan, [breakdown]: allocation(3050, 3311) });
  expect(chosen?.similarPayments.map((example) => [example.id, example.similarity])).toEqual([[id(22), 87]]);
  expect(chosen?.similarPayments[0]?.matchReasons).toMatch(/Совпадает счёт БУ.*Совпадает счёт НУ/);
  // Счетов ещё нет: подтип кредита неизвестен, видны оба способа учёта.
  const {
    СчетУчетаРасчетовСКонтрагентомБУ_Key: _bu,
    СчетУчетаРасчетовСКонтрагентомНУ_Key: _nu,
    ...line
  } = allocation(0, 0)[0]!;
  const open = await paymentHistory(conn, outgoing, { ...loan, [breakdown]: [line] });
  expect(open?.similarPayments.map((example) => example.id)).toEqual([id(21), id(22)]);
  expect(open?.paymentHistory.needsChoice).toBe(true);
});

it("берёт БУ из шапки зарплаты и прочего списания без активной расшифровки", async () => {
  const fields = [
    { name: "СчетУчетаРасчетовСКонтрагентомБУ_Key", type: "Edm.Guid", nullable: true },
    { name: "СчетУчетаЗаработнойПлаты_Key", type: "Edm.Guid", nullable: true },
  ];
  const entity = setMeta(outgoing);
  entity.properties.push(...fields);
  for (const [operation, purpose, key] of [
    [
      "ПрочееСписаниеБезналичныхДенежныхСредств",
      "Комиссия за обслуживание банковского счёта",
      fields[0]!.name,
    ],
    [
      "ПеречислениеЗаработнойПлаты",
      "Перечисление зарплаты для зачисления на картсчета сотрудникам",
      fields[1]!.name,
    ],
  ]) {
    const shared = { ВидОперации: operation, НазначениеПлатежа: purpose, [key!]: id(51) };
    const { conn, getCollection } = setup(
      [entity],
      [
        row(id(100), {
          ...shared,
          [breakdown]: [{ LineNumber: 1, СуммаПлатежа: 0, СуммаВзаиморасчетов: 0, СуммаНДС: 0 }],
        }),
      ],
    );
    const result = await paymentHistory(conn, outgoing, { ...source, ...shared });
    expect(query(getCollection.mock.calls[0]![0]).get("$select")).toContain(key);
    expect(result?.similarPayments[0]).toMatchObject({ ledgerRef: id(51), ledgerRefs: null });
  }
});

it("отличает границу истории от конфликта в проверенных однородных платежах", async () => {
  const examples = Array.from({ length: 100 }, (_, index) =>
    row(id(6000 + index), {
      Number: String(index + 1),
      [breakdown]: [
        { СуммаПлатежа: 100, ДоговорКонтрагента_Key: contract, СчетУчетаРасчетовСКонтрагентомБУ_Key: id(51) },
      ],
    }),
  );
  const { conn, getCollection } = setup([setMeta(outgoing)], examples);
  const result = await paymentHistory(conn, outgoing, source);
  expect(result?.similarPayments).toHaveLength(10);
  expect(result?.paymentHistory).toMatchObject({
    status: "found",
    needsChoice: false,
    scope: { limited: true, examined: 100, differingPatterns: 1 },
  });
  expect(getCollection).toHaveBeenCalledTimes(1);
});

it("separates a header ledger from the accounts in a historical payment breakdown", async () => {
  const previous = row(id(555), {
    СчетУчетаРасчетовСКонтрагентомБУ_Key: id(51),
    [breakdown]: [{ LineNumber: 2, СуммаПлатежа: 100, СчетУчетаРасчетовСКонтрагентомБУ_Key: id(52) }],
  });
  const { conn } = setup([setMeta(outgoing)], [previous]);
  const result = await paymentHistory(conn, outgoing, source);
  expect(result?.paymentHistory.needsChoice).toBe(true);
  expect(result?.similarPayments[0]).toMatchObject({
    ledgerRef: null,
    ledgerRefs: [id(51), id(52)],
    ledgerSources: [
      { location: "Шапка", ledgerRef: id(51) },
      { location: "Строка 2", ledgerRef: id(52) },
    ],
  });
  expect(result?.paymentHistory.limitations?.join(" ")).toContain("несколько счетов");
});

it("retains typed analytics and identifies alternative account dimensions", async () => {
  const entity = setMeta(outgoing);
  for (const name of ["СубконтоДтБУ1", "СубконтоДтБУ1_Type", "СубконтоДтБУ2", "СубконтоДтБУ2_Type"]) {
    entity.properties.push({ name, type: "Edm.String" } as MetaProperty);
  }
  const cost = (n: number) =>
    row(id(n), {
      СубконтоДтБУ1: id(n + 1000),
      СубконтоДтБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
      СубконтоДтБУ2: "00000000-0000-0000-0000-000000000000",
      СубконтоДтБУ2_Type: "StandardODATA.Undefined",
    });
  const { conn } = setup([entity], [cost(85), cost(86)]);
  const result = await paymentHistory(conn, outgoing, source);
  expect(result?.similarPayments).toHaveLength(2);
  expect(result?.similarPayments[0]?.analytics).toMatch(/Дт БУ 1.*Catalog_СтатьиЗатрат/);
  expect(result?.similarPayments[0]?.analytics).not.toContain("Undefined");
  expect(result?.paymentHistory.needsChoice).toBe(true);
});

it("does not trust a second active-looking representation of a deleted reference", async () => {
  const same = row(id(715));
  const { conn } = setup(
    [setMeta(outgoing)],
    [
      same,
      { ...same, DeletionMark: true },
      row(id(716), { DeletionMark: undefined }),
      row(id(717), { deleted: true }),
      row(id(718), { deletionMark: true }),
      row(id(720), { Number: "  0073 " }),
    ],
  );
  const found = await paymentHistory(conn, outgoing, source);
  expect(found?.similarPayments.map((r) => r.id)).toEqual([id(720)]);
  expect(found?.similarPayments[0]?.number).toBe("  0073 ");
});

describe("только самые похожие", () => {
  const line = (ledger: string, contractRef = contract) => ({
    LineNumber: 1,
    СуммаПлатежа: 100,
    ДоговорКонтрагента_Key: contractRef,
    СчетУчетаРасчетовСКонтрагентомБУ_Key: ledger,
  });
  const full = { ...source, [breakdown]: [line(id(51))] };

  it("не больше десяти, по убыванию сходства, слабые совпадения рядом с точными не показываются", async () => {
    const exact = Array.from({ length: 14 }, (_, i) => row(id(100 + i), { [breakdown]: [line(id(51))] }));
    // Тот же контрагент и назначение, но другой договор и счёт — новее всех точных.
    const weak = row(id(99), { Date: "2026-12-05", [breakdown]: [line(id(52), id(990))] });
    const { conn } = setup([setMeta(outgoing)], [weak, ...exact]);
    const result = await paymentHistory(conn, outgoing, full);
    expect(result?.similarPayments).toHaveLength(10);
    expect(new Set(result?.similarPayments.map((e) => e.similarity))).toEqual(new Set([100]));
    expect(result?.similarPayments.map((e) => e.id)).not.toContain(id(99));
    expect(result?.paymentHistory).toMatchObject({ needsChoice: false, scope: { differingPatterns: 1 } });
  });

  it("близких нет — прямо сказано, насколько похож ближайший", async () => {
    const far = row(id(99), {
      НазначениеПлатежа: "Аренда офиса за декабрь",
      [breakdown]: [line(id(52), id(990))],
    });
    const { conn } = setup([setMeta(outgoing)], [far]);
    const result = await paymentHistory(conn, outgoing, full);
    expect(result?.similarPayments).toEqual([]);
    expect(result?.paymentHistory.status).toBe("none");
    expect(result?.paymentHistory.reason).toMatch(/Близких образцов нет.*на [1-5]\d %/);
  });
});
