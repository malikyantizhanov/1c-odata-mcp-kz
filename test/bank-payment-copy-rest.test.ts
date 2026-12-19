import { describe, expect, it, vi } from "vitest";
import * as bankAmounts from "../src/odata/bank-document-amounts.js";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { BANK_ACC, BUYER, CONTRACT, KZT, baseStore, fake1C, id, type Row } from "./support/fake-1c.js";

const sourceRef = id(41);
const section = "РасшифровкаПлатежа";
const usd = id(42);
const orders = [
  {
    resource: "payment-orders-incoming",
    set: "Document_ПлатежноеПоручениеВходящее",
    kind: "ОплатаПокупателя",
  },
  {
    resource: "payment-orders-outgoing",
    set: "Document_ПлатежноеПоручениеИсходящее",
    kind: "ОплатаПоставщику",
  },
  {
    resource: "bank-receipts",
    set: "Document_ПлатежныйОрдерПоступлениеДенежныхСредств",
    kind: "ОплатаПокупателя",
  },
  {
    resource: "bank-payments",
    set: "Document_ПлатежныйОрдерСписаниеДенежныхСредств",
    kind: "ОплатаПоставщику",
  },
];
const sourceRow: Row = {
  LineNumber: 1,
  СуммаПлатежа: 1100000,
  СуммаВзаиморасчетов: 1100000,
  КурсВзаиморасчетов: 1,
  КратностьВзаиморасчетов: "1",
  СуммаНДС: 0,
  ДоговорКонтрагента_Key: CONTRACT,
  СчетУчетаРасчетов_Key: id(44),
};
const changes = { changes: { Date: "2026-12-19", СуммаДокумента: 1000000 } };

function setup(order = orders[0]!, rows = [sourceRow], header: Row = {}, contractCurrency = KZT) {
  const store = baseStore();
  store.Catalog_ДоговорыКонтрагентов![0]!.ВалютаВзаиморасчетов_Key = contractCurrency;
  store[order.set] = [
    {
      Ref_Key: sourceRef,
      Date: "2026-11-03T12:00:00",
      DeletionMark: false,
      Posted: true,
      Number: "104",
      ВидОперации: order.kind,
      ВалютаДокумента_Key: KZT,
      СуммаДокумента: 1100000,
      Контрагент_Key: BUYER,
      СчетОрганизации_Key: BANK_ACC,
      [section]: rows,
      ...header,
    },
  ];
  const f = fake1C({ store, printOnCreate: false });
  const operations = new MemoryOperationStore();
  const request = (path: string, body?: Row) =>
    dispatch(
      {
        conn: f.conn,
        operations,
        channel: "http",
        confirm: { configured: true, authorized: true },
        callWriteTool: toolWriteCaller(f.conn),
      },
      { method: "POST", path, body },
    );
  return {
    ...f,
    preview: (body: Row = changes) =>
      request(`/v1/documents/${order.resource}/${sourceRef}/actions/copy`, body),
    confirm: (operationId: unknown) => request(`/v1/operations/${operationId}/confirm`),
  };
}

type Plan = { operationId: string; card?: { summary?: { payload?: Row } } };
const planOf = (r: { body: unknown }) => r.body as Plan;

describe.each(orders)("REST copy $resource", (order) => {
  it("согласует обе суммы с шапкой и сохраняет счета, договор и контрагента", async () => {
    const f = setup(order);
    const plan = await f.preview();
    expect(plan.status, JSON.stringify(plan.body)).toBe(202);
    const expected = {
      СуммаДокумента: 1000000,
      СчетОрганизации_Key: BANK_ACC,
      Контрагент_Key: BUYER,
      [section]: [{ ...sourceRow, СуммаПлатежа: 1000000, СуммаВзаиморасчетов: 1000000 }],
    };
    expect(planOf(plan).card?.summary?.payload).toMatchObject(expected);
    expect(f.posts).toHaveLength(0);
    const done = await f.confirm(planOf(plan).operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]).toMatchObject({ set: order.set, body: expected });
    await f.confirm(planOf(plan).operationId);
    expect(f.posts).toHaveLength(1);
  });
});

it("не обещает согласованную копию при нуле и неподтверждённой валюте взаиморасчётов", async () => {
  const f = setup(orders[0], [{ ...sourceRow, СуммаВзаиморасчетов: 0 }], {}, usd);
  const result = await f.preview();
  expect(result.status, JSON.stringify(result.body)).toBe(422);
  expect(result.body).not.toHaveProperty("operationId");
  expect(JSON.stringify(result.body)).toMatch(/lines.*СуммаВзаиморасчетов/);
  expect(f.posts).toHaveLength(0);
});

it("принимает явные суммы в валюте договора через lines", async () => {
  const f = setup(
    orders[0],
    [
      {
        ...sourceRow,
        СуммаВзаиморасчетов: 2200,
        КурсВзаиморасчетов: 500,
        ВалютаВзаиморасчетов_Key: usd,
      },
    ],
    {},
    usd,
  );
  const fields = { СуммаПлатежа: 1000000, СуммаВзаиморасчетов: 2000 };
  const plan = await f.preview({ ...changes, lines: [{ lineNumber: 1, fields }] });
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  const done = await f.confirm(planOf(plan).operationId);
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  expect(f.posts[0]?.body[section]).toMatchObject([fields]);
});

it("не исполняет согласованный до исправления предпросмотр со старыми суммами строки", async () => {
  const f = setup();
  const oldValidation = vi.spyOn(bankAmounts, "assertBankDocumentAmounts").mockResolvedValue();
  const legacy = vi
    .spyOn(f.conn.client, "previewCommand")
    .mockImplementation(async (_set, draft) => ({ ...draft, [section]: [sourceRow] }));
  const plan = await f.preview();
  legacy.mockRestore();
  oldValidation.mockRestore();
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  const done = await f.confirm(planOf(plan).operationId);
  expect(done.status, JSON.stringify(done.body)).toBe(412);
  expect(f.posts).toHaveLength(0);
});

it("восстанавливает суммы и курс тенгового прочего поступления без договора", async () => {
  const f = setup(
    orders[0],
    [
      {
        ...sourceRow,
        ДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
        СуммаВзаиморасчетов: 0,
        КурсВзаиморасчетов: 0,
        КратностьВзаиморасчетов: "0",
      },
    ],
    { ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств", КурсНаДатуПриобретенияРеализацииВалюты: 0 },
  );
  const plan = await f.preview();
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  const breakdown = {
    СуммаПлатежа: 1000000,
    СуммаВзаиморасчетов: 1000000,
    КурсВзаиморасчетов: 1,
    КратностьВзаиморасчетов: "1",
  };
  expect(planOf(plan).card?.summary?.payload?.[section]).toMatchObject([breakdown]);
  const done = await f.confirm(planOf(plan).operationId);
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  expect(f.posts[0]?.body[section]).toMatchObject([breakdown]);
});

it("сохраняет явное распределение по фактическим номерам строк", async () => {
  const f = setup(orders[0], [
    { ...sourceRow, LineNumber: 12, СуммаПлатежа: 600000, СуммаВзаиморасчетов: 600000 },
    { ...sourceRow, LineNumber: 5, СуммаПлатежа: 500000, СуммаВзаиморасчетов: 500000 },
  ]);
  const fields = { СуммаПлатежа: 500000, СуммаВзаиморасчетов: 500000 };
  const plan = await f.preview({ ...changes, lines: [{ lineNumber: 12, fields }] });
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  const done = await f.confirm(planOf(plan).operationId);
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  expect(f.posts[0]?.body[section]).toMatchObject([
    { LineNumber: 5, СуммаПлатежа: 500000, СуммаВзаиморасчетов: 500000 },
    { LineNumber: 12, ...fields },
  ]);
});

it("отклоняет явно противоречащую сумму в той же валюте", async () => {
  const f = setup();
  const plan = await f.preview({
    ...changes,
    lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 1000000, СуммаВзаиморасчетов: 900000 } }],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(plan.body).not.toHaveProperty("operationId");
  expect(f.posts).toHaveLength(0);
});

it("отклоняет ручную валютную сумму, которая расходится с указанным курсом", async () => {
  const f = setup(
    orders[0],
    [
      {
        ...sourceRow,
        СуммаВзаиморасчетов: 2200,
        КурсВзаиморасчетов: 500,
        ВалютаВзаиморасчетов_Key: usd,
      },
    ],
    {},
    usd,
  );
  const plan = await f.preview({
    ...changes,
    lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 1000000, СуммаВзаиморасчетов: 1900 } }],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(JSON.stringify(plan.body)).toContain("расходится с указанным курсом");
  expect(f.posts).toHaveLength(0);
});

it("требует исправить исходную расшифровку даже при правке только назначения", async () => {
  const f = setup(
    orders[2],
    [
      {
        ...sourceRow,
        СуммаПлатежа: 523156.63,
        СуммаВзаиморасчетов: 0,
        ДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
      },
    ],
    { СуммаДокумента: 8983.64, ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств" },
  );
  const fields = { НазначениеПлатежа: "Уточнено" };
  const blocked = await f.preview({ fields });
  expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);
  expect(blocked.body).not.toHaveProperty("operationId");
  const fixed = await f.preview({
    fields,
    lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 8983.64, СуммаВзаиморасчетов: 8983.64 } }],
  });
  expect(fixed.status, JSON.stringify(fixed.body)).toBe(202);
  const done = await f.confirm(planOf(fixed).operationId);
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  expect(f.posts[0]?.body[section]).toMatchObject([{ СуммаПлатежа: 8983.64, СуммаВзаиморасчетов: 8983.64 }]);
});

it("копирует прочее поступление без строк, если нулевую строку создаёт сама 1С", async () => {
  const f = setup(
    orders[2],
    [
      {
        LineNumber: 1,
        СуммаПлатежа: 0,
        СуммаВзаиморасчетов: 0,
        СуммаНДС: 0,
        КурсВзаиморасчетов: 0,
        КратностьВзаиморасчетов: "1",
      },
    ],
    { ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств" },
  );
  const plan = await f.preview();
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  expect(planOf(plan).card?.summary?.payload).not.toHaveProperty(section);
  const done = await f.confirm(planOf(plan).operationId);
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  expect(f.posts[0]?.body).not.toHaveProperty(section);
});

it("считает ссылки валюты в разном регистре одной валютой", async () => {
  const ref = "abcdef00-0000-4000-8000-000000000007";
  const f = setup(orders[0], [sourceRow], { ВалютаДокумента_Key: ref.toUpperCase() }, ref);
  const plan = await f.preview();
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  expect(planOf(plan).card?.summary?.payload?.[section]).toMatchObject([
    { СуммаПлатежа: 1000000, СуммаВзаиморасчетов: 1000000 },
  ]);
  const done = await f.confirm(planOf(plan).operationId);
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  expect(f.posts[0]?.body.ВалютаДокумента_Key).toBe(ref.toUpperCase());
});

it("отклоняет ненулевой НДС при отключённом учёте НДС", async () => {
  const f = setup(orders[0], [sourceRow], { УчитыватьНДС: false });
  const plan = await f.preview({
    ...changes,
    lines: [
      {
        lineNumber: 1,
        fields: {
          СуммаПлатежа: 1000000,
          СуммаВзаиморасчетов: 1000000,
          СуммаНДС: 100,
        },
      },
    ],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(JSON.stringify(plan.body)).toContain("режиму НДС");
  expect(f.posts).toHaveLength(0);
});

it("приводит испорченную копию к новой явно заданной сумме единственной строки", async () => {
  const f = setup(
    orders[2],
    [
      {
        ...sourceRow,
        СуммаПлатежа: 523156.63,
        СуммаВзаиморасчетов: 0,
        ДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
      },
    ],
    { СуммаДокумента: 8983.64, ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств" },
  );
  const plan = await f.preview({ fields: { СуммаДокумента: 12197.6 } });
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  const rows = [{ СуммаПлатежа: 12197.6, СуммаВзаиморасчетов: 12197.6 }];
  expect(planOf(plan).card?.summary?.payload?.[section]).toMatchObject(rows);
  const created = await f.confirm(planOf(plan).operationId);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect(f.posts[0]?.body[section]).toMatchObject(rows);
});

const emptyRef = "00000000-0000-0000-0000-000000000000";
const technicalBreakdown = {
  LineNumber: "1",
  ДоговорКонтрагента_Key: emptyRef,
  СуммаПлатежа: 0,
  СуммаВзаиморасчетов: 0,
  СуммаНДС: 0,
  КурсВзаиморасчетов: 0,
  КратностьВзаиморасчетов: "0",
  СчетУчетаРасчетовСКонтрагентомБУ_Key: emptyRef,
  СчетУчетаРасчетовПоАвансам_Key: emptyRef,
  СтатьяДвиженияДенежныхСредств_Key: emptyRef,
  СчетУчетаРасчетовСКонтрагентомНУ_Key: emptyRef,
};
const otherKind = { ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств" };

it.each([
  technicalBreakdown,
  {
    ...technicalBreakdown,
    Сделка: "",
    Сделка_Type: "StandardODATA.Undefined",
    КурсНаДатуПриобретенияРеализацииВалюты: 0,
    СчетНаОплату_Key: emptyRef,
  },
])("копирует «Прочее» с исходной технической строкой, сохраняя новую сумму шапки", async (row) => {
  const f = setup(orders[2], [row], otherKind);
  const plan = await f.preview();
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  expect(planOf(plan).card?.summary?.payload).not.toHaveProperty(section);
  const done = await f.confirm(planOf(plan).operationId);
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  expect(f.posts[0]?.body).toMatchObject({ СуммаДокумента: 1000000 });
  expect(f.posts[0]?.body).not.toHaveProperty(section);
});

it.each([
  { ...changes, fields: { ВалютаДокумента_Key: usd } },
  { ...changes, fields: { ВидОперации: "ПриобретениеИностраннойВалюты" } },
  { ...changes, fields: { СуммаНДС: 20 } },
  { ...changes, lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 0 } }] },
])("не скрывает нулевую строку при изменении расчётов, НДС или явной правке строки", async (request) => {
  const f = setup(orders[2], [technicalBreakdown], otherKind);
  const plan = await f.preview(request);
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(f.posts).toHaveLength(0);
});

it.each(
  [
    [{ ...technicalBreakdown, КурсНаДатуПриобретенияРеализацииВалюты: 2 }],
    [{ ...technicalBreakdown, СуммаНДС: 0.01 }],
    [{ ...technicalBreakdown, АналитикаПлатежа: "Ручная" }],
    [{ ...technicalBreakdown, ДоговорКонтрагента_Key: CONTRACT }],
    [technicalBreakdown, { ...technicalBreakdown, LineNumber: 2 }],
  ].map((rows) => ({ rows })),
)("ноль суммы не скрывает активные или неоднозначные реквизиты расшифровки", async ({ rows }) => {
  const f = setup(orders[2], rows, otherKind);
  const plan = await f.preview();
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(f.posts).toHaveLength(0);
});

it("не принимает две нулевые строки даже с нулевой суммой в шапке", async () => {
  const f = setup(orders[2], [technicalBreakdown, { ...technicalBreakdown, LineNumber: 2 }], {
    ...otherKind,
    СуммаДокумента: 0,
  });
  const plan = await f.preview({ fields: { НазначениеПлатежа: "Проверка" } });
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(f.posts).toHaveLength(0);
});

it("подтверждает копию, когда 1С сама возвращает техническую строку", async () => {
  const order = orders[2]!;
  const f = setup(order, [technicalBreakdown], otherKind);
  const api = vi.mocked(f.conn.client.request);
  const request = api.getMockImplementation()!;
  api.mockImplementation(async (...args) => {
    const result = await request(...args);
    if (args[1] !== "POST") return result;
    const persisted = f.store[order.set]!.at(-1)!;
    persisted[section] = [{ ...technicalBreakdown, Ref_Key: persisted.Ref_Key }];
    return persisted;
  });
  const plan = await f.preview();
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  const done = await f.confirm(planOf(plan).operationId);
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  expect(f.posts[0]?.body).not.toHaveProperty(section);
  expect(f.store[order.set]!.at(-1)?.[section]).toMatchObject([technicalBreakdown]);
});

const settlementAccount = "СчетУчетаРасчетовСКонтрагентомБУ_Key";
const otherOutgoing = { ВидОперации: "ПрочееСписаниеБезналичныхДенежныхСредств" };

it("сохраняет счёт шапки и его зеркальную ссылку в технической расшифровке прочего списания", async () => {
  const account = id(48);
  const row = { ...technicalBreakdown, [settlementAccount]: account };
  const f = setup(orders[3], [row], { ...otherOutgoing, [settlementAccount]: account });
  const plan = await f.preview();
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  const expected = { СуммаДокумента: 1000000, Posted: false, [settlementAccount]: account, [section]: [row] };
  expect(planOf(plan).card?.summary?.payload).toMatchObject(expected);
  expect(f.posts).toHaveLength(0);
  expect((await f.confirm(planOf(plan).operationId)).status).toBe(201);
  expect(f.posts[0]?.body).toMatchObject(expected);
});

it.each([id(49), emptyRef])("не считает технической строку с незеркальным счётом %s", async (account) => {
  const row = { ...technicalBreakdown, [settlementAccount]: id(48) };
  const f = setup(orders[3], [row], { ...otherOutgoing, [settlementAccount]: account });
  const plan = await f.preview();
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(f.posts).toHaveLength(0);
});

const statutoryRow = {
  ...technicalBreakdown,
  КурсВзаиморасчетов: 1,
  КратностьВзаиморасчетов: "1",
  СтатьяДвиженияДенежныхСредств_Key: id(52),
};
const statutoryKinds = [
  "ПеречислениеНалога",
  "ПеречислениеПенсионныхВзносов",
  "ПеречислениеСоциальныхОтчислений",
];

it.each(statutoryKinds)("копирует только дату для %s с исходной расшифровкой и ведомостью", async (kind) => {
  const tax = kind === "ПеречислениеНалога";
  const row = { ...statutoryRow, ...(tax ? { [settlementAccount]: id(48) } : {}) };
  const otherTables = tax ? {} : { [kind]: [{ LineNumber: 1, ФизЛицо_Key: id(54), Сумма: 1100000 }] };
  const header = { ВидОперации: kind, КодНазначенияПлатежа: tax ? "911" : "012", ...otherTables };
  const f = setup(orders[1], [row], header);
  const text = { Комментарий: "Новый комментарий", НазначениеПлатежа: "Уточнённое назначение" };
  const plan = await f.preview({ changes: { Дата: "2026-12-19", ...text } });
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  const expected = { ...header, ...text, СуммаДокумента: 1100000, Posted: false, [section]: [row] };
  expect(planOf(plan).card?.summary?.payload).toMatchObject(expected);
  expect(planOf(plan).card?.summary?.payload?.Date).toMatch(/^2026-12-19T/);
  expect(planOf(plan).card?.summary?.payload).not.toHaveProperty("Дата");
  expect(f.posts).toHaveLength(0);
  expect((await f.confirm(planOf(plan).operationId)).status).toBe(201);
  expect(f.posts[0]?.body).toMatchObject(expected);
  expect(f.posts[0]?.body).not.toHaveProperty("Number");
  expect(f.posts[0]?.body).not.toHaveProperty("Дата");
  expect(f.posts[0]?.body.Date).toMatch(/^2026-12-19T/);
  await f.confirm(planOf(plan).operationId);
  expect(f.posts).toHaveLength(1);
});

it.each([
  { fields: { КодБК: "105101" } },
  { fields: { ВидОперации: "ПеречислениеПенсионныхВзносов" } },
  { lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 0 } }] },
])("не применяет исключение для копии по дате к изменению реквизитов или строки", async (change) => {
  const f = setup(orders[1], [statutoryRow], { ВидОперации: "ПеречислениеНалога", КодБК: "101201" });
  const plan = await f.preview({ date: "2026-12-19", ...change });
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(f.posts).toHaveLength(0);
});

it.each([
  { ...statutoryRow, КурсВзаиморасчетов: 1.00001 },
  { ...statutoryRow, СтатьяДвиженияДенежныхСредств_Key: emptyRef },
  { ...statutoryRow, Ref_Key: id(55) },
])("не пропускает копию по дате при неподтверждённых реквизитах строки", async (row) => {
  const f = setup(orders[1], [row], { ВидОперации: "ПеречислениеНалога" });
  const plan = await f.preview({ date: "2026-12-19" });
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(f.posts).toHaveLength(0);
});

it("отклоняет несогласованную новую сумму налога и называет поля для корректной копии", async () => {
  const f = setup(orders[1], [{ ...statutoryRow, СуммаПлатежа: 750000 }], {
    ВидОперации: "ПеречислениеНалога",
    КодНазначенияПлатежа: "911",
    КодБК: "101201",
  });
  const plan = await f.preview(changes);
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(plan.body).not.toHaveProperty("operationId");
  expect(plan.body).toMatchObject({
    detail: expect.stringMatching(/СуммаДокумента.*ВидНалога_Key.*КодБК.*КодНазначенияПлатежа/),
  });
  expect(f.posts).toHaveLength(0);
});

it("принимает новую сумму налога с согласованным образцом и явными налоговыми полями и суммами строк", async () => {
  const tax = { ВидНалога_Key: id(56), КодБК: "101201", КодНазначенияПлатежа: "911" };
  const f = setup(orders[1], [sourceRow], { ВидОперации: "ПеречислениеНалога", ...tax });
  const fields = { СуммаПлатежа: 1000000, СуммаВзаиморасчетов: 1000000 };
  const plan = await f.preview({ ...changes, fields: tax, lines: [{ lineNumber: 1, fields }] });
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  expect(planOf(plan).card?.summary?.payload).toMatchObject({
    ...tax,
    СуммаДокумента: 1000000,
    [section]: [fields],
  });
  expect(f.posts).toHaveLength(0);
});

it("отклоняет разные варианты даты внутри changes", async () => {
  const f = setup(orders[1]);
  const plan = await f.preview({ changes: { Date: "2026-12-19", Дата: "2026-12-20" } });
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(plan.body).toMatchObject({ detail: expect.stringContaining("разные даты копии") });
  expect(f.posts).toHaveLength(0);
});

it("сохраняет приоритет отдельной даты при наличии нескольких вариантов в changes", async () => {
  const f = setup(orders[1]);
  const plan = await f.preview({ date: "2026-12-21", changes: { Date: "2026-12-19", Дата: "2026-12-20" } });
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  expect(planOf(plan).card?.summary?.payload?.Date).toMatch(/^2026-12-21T/);
});

it.each([
  { date: "2026-10-19", fields: { Date: "2026-10-19T10:00:00" } },
  { date: "2026-10-19", fields: { Дата: "2026-10-19T10:00:00" } },
  { fields: { Date: "2026-10-19T10:00:00" } },
  { fields: { Дата: "2026-10-19T10:00:00" } },
  { changes: { Date: "2026-10-19T10:00:00" } },
  { changes: { Дата: "2026-10-19T10:00:00" } },
  { fields: { Date: "2026-10-19T10:00:00" }, changes: { Дата: "2026-10-19" } },
])("сохраняет точное время даты копии при предпросмотре и подтверждении", async (request) => {
  const f = setup(orders[1]);
  const plan = await f.preview(request);
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  expect(planOf(plan).card?.summary?.payload).toMatchObject({ Date: "2026-10-19T10:00:00" });
  expect(f.posts).toHaveLength(0);
  expect((await f.confirm(planOf(plan).operationId)).status).toBe(201);
  expect(f.posts[0]?.body.Date).toBe("2026-10-19T10:00:00");
  expect(f.posts[0]?.body).not.toHaveProperty("Дата");
});

it("не переносит время нижестоящего аргумента на другой день", async () => {
  const f = setup(orders[1]);
  const plan = await f.preview({ date: "2026-10-20", fields: { Date: "2026-10-19T10:00:00" } });
  expect(plan.status, JSON.stringify(plan.body)).toBe(202);
  expect(planOf(plan).card?.summary?.payload?.Date).toMatch(/^2026-10-20T/);
});

it("отклоняет разные уточнения времени одного дня", async () => {
  const f = setup(orders[1]);
  const plan = await f.preview({
    date: "2026-10-19",
    fields: { Date: "2026-10-19T10:00:00" },
    changes: { Дата: "2026-10-19T11:00:00" },
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(422);
  expect(f.posts).toHaveLength(0);
});

it("отдаёт в 1С код бюджета из реального поля образца при вводе КБК и не дублирует реквизит", async () => {
  const tax = { ВидНалога_Key: id(56), КодБК: "101201", КодНазначенияПлатежа: "911" };
  const f = setup(orders[1], [sourceRow], { ВидОперации: "ПеречислениеНалога", ...tax });
  const fields = { СуммаПлатежа: 1000000, СуммаВзаиморасчетов: 1000000 };
  const result = await f.preview({
    ...changes,
    fields: { КБК: "101201", КНП: "911", ВидНалога_Key: tax.ВидНалога_Key },
    lines: [{ lineNumber: 1, fields }],
  });
  expect(result.status, JSON.stringify(result.body)).toBe(202);
  const checked = planOf(result);
  expect(checked.card?.summary?.payload).toMatchObject(tax);
  expect((await f.confirm(checked.operationId)).status).toBe(201);
  expect(f.posts[0]?.body).toMatchObject(tax);
  expect(f.posts[0]?.body).not.toHaveProperty("КБК");
  expect(f.posts[0]?.body).not.toHaveProperty("КНП");
});

it("не выбирает между двумя разными КБК в одной команде", async () => {
  const f = setup(orders[1], [sourceRow], { ВидОперации: "ПеречислениеНалога", КодБК: "101201" });
  const result = await f.preview({ fields: { КБК: "101201", КодБК: "101202" } });
  expect(result.status).toBe(422);
  expect(result.body).not.toHaveProperty("operationId");
  expect(f.posts).toHaveLength(0);
});

it("rejects a payment marked for deletion as a direct copy source", async () => {
  const f = setup(orders[0], [sourceRow], { DeletionMark: true });
  const preview = await f.preview(changes);
  expect(preview.status).toBe(422);
  expect(preview.body).not.toHaveProperty("operationId");
  expect(f.posts).toHaveLength(0);
});

it("rechecks the deletion mark before confirming a previously prepared bank copy", async () => {
  const f = setup(orders[0], [sourceRow], { DeletionMark: false });
  const preview = await f.preview(changes);
  expect(preview.status).toBe(202);
  f.store[orders[0]!.set]![0]!.DeletionMark = true;
  const confirmation = await f.confirm(planOf(preview).operationId);
  expect(confirmation.status).toBeGreaterThanOrEqual(400);
  expect(f.posts).toHaveLength(0);
});
