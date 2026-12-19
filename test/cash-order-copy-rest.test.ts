import { describe, expect, it, vi } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { dispatch, type RestResponse } from "../src/rest/router.js";
import { toolWriteCaller } from "../src/rest/tool-caller.js";
import { baseStore, CONTRACT, fake1C, id } from "./support/fake-1c.js";

const sourceRef = id(41);
const section = "РасшифровкаПлатежа";
const cashOrders = [
  { resource: "cash-receipts", set: "Document_ПриходныйКассовыйОрдер" },
  { resource: "cash-payments", set: "Document_РасходныйКассовыйОрдер" },
] as const;
const sourceRow = {
  Ref_Key: sourceRef,
  LineNumber: 1,
  СуммаПлатежа: 110.1,
  СуммаВзаиморасчетов: 110.1,
  КурсВзаиморасчетов: 1,
  КратностьВзаиморасчетов: "1",
  СуммаУпр: 7,
  СуммаНДС: 0,
  СтавкаНДС_Key: id(45),
  ДоговорКонтрагента_Key: CONTRACT,
  СчетУчетаРасчетовСКонтрагентомБУ_Key: id(42),
};
const sourceHeader = {
  Ref_Key: sourceRef,
  Date: "2026-10-01T12:34:56",
  Number: "00000017",
  DeletionMark: false,
  Posted: true,
  СуммаДокумента: 110.1,
  СуммаУпр: 17,
  ВалютаДокумента_Key: id(43),
  Касса_Key: id(44),
};
const amount = { date: "2026-10-20", fields: { СуммаДокумента: 206.25 } };
const response = (r: RestResponse) =>
  r.body as { operationId?: string; card?: { summary?: { payload?: Record<string, unknown> } } };

function setup(
  order: (typeof cashOrders)[number],
  rows: Array<Record<string, unknown>> = [sourceRow],
  originalHeader: Record<string, unknown> = sourceHeader,
) {
  const store = baseStore();
  store[order.set] = [{ ...originalHeader, [section]: rows }];
  const fake = fake1C({ store, printOnCreate: false });
  const operations = new MemoryOperationStore();
  const call = (path: string, body?: Record<string, unknown>) =>
    dispatch(
      {
        conn: fake.conn,
        operations,
        channel: "http",
        confirm: { configured: true, authorized: true },
        callWriteTool: toolWriteCaller(fake.conn),
      },
      { method: "POST", path, body },
    );
  return {
    client: fake.conn.client,
    posts: fake.posts,
    preview: (body = {} as Record<string, unknown>) =>
      call(`/v1/documents/${order.resource}/${sourceRef}/actions/copy`, body),
    confirm: (operationId: unknown) => call(`/v1/operations/${operationId}/confirm`),
  };
}

describe.each(cashOrders)("REST copy $resource", (order) => {
  it("согласует обе суммы и сохраняет реквизиты в плане и POST", async () => {
    const f = setup(order);
    const plan = await f.preview(amount);
    expect(plan.status, JSON.stringify(plan.body)).toBe(202);
    const { Ref_Key: _ref, ...preserved } = sourceRow;
    const expected = {
      Posted: false,
      СуммаДокумента: 206.25,
      Касса_Key: sourceHeader.Касса_Key,
      ВалютаДокумента_Key: sourceHeader.ВалютаДокумента_Key,
      СуммаУпр: sourceHeader.СуммаУпр,
      [section]: [{ ...preserved, СуммаПлатежа: 206.25, СуммаВзаиморасчетов: 206.25 }],
    };
    expect(response(plan).card?.summary?.payload).toMatchObject(expected);
    expect(f.posts).toHaveLength(0);
    const done = await f.confirm(response(plan).operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]).toMatchObject({ set: order.set, body: expected });
    expect(f.posts[0]?.body.Date).toMatch(/^2026-10-20T/);
  });

  it.each([
    [
      "несколько строк",
      [
        { ...sourceRow, СуммаПлатежа: 60, СуммаВзаиморасчетов: 60 },
        { ...sourceRow, LineNumber: 2, СуммаПлатежа: 50.1, СуммаВзаиморасчетов: 50.1 },
      ],
    ],
    ["курс отличается при совпавших суммах", [{ ...sourceRow, КурсВзаиморасчетов: 2 }]],
    ["сумма взаиморасчётов отличается", [{ ...sourceRow, СуммаВзаиморасчетов: 55.05 }]],
    ["валюта взаиморасчётов отличается", [{ ...sourceRow, ВалютаВзаиморасчетов_Key: id(46) }]],
    ["ненулевая сумма НДС", [{ ...sourceRow, СуммаНДС: 10.25 }]],
  ] as const)("запрашивает суммы вручную: %s", async (reason, rows) => {
    const f = setup(order, [...rows]);
    const plan = await f.preview(amount);
    expect(plan.status, JSON.stringify(plan.body)).toBe(422);
    expect(response(plan)).not.toHaveProperty("operationId");
    expect(JSON.stringify(plan.body)).toMatch(/СуммаПлатежа/);
    expect(JSON.stringify(plan.body)).toMatch(/СуммаВзаиморасчетов/);
    expect(JSON.stringify(plan.body)).toMatch(/lines/);
    if (reason !== "ненулевая сумма НДС") {
      const { userMessage } = plan.body as { userMessage: string };
      expect(userMessage).toContain("Укажите суммы платежей и взаиморасчётов по строкам.");
      expect(userMessage).not.toMatch(/[a-z]/i);
    }
    expect(f.posts).toHaveLength(0);
  });

  it("принимает явное распределение и отдельную сумму взаиморасчётов", async () => {
    const rows = [
      { ...sourceRow, СуммаПлатежа: 60, СуммаВзаиморасчетов: 30, КурсВзаиморасчетов: 2 },
      { ...sourceRow, LineNumber: 2, СуммаПлатежа: 50.1, СуммаВзаиморасчетов: 50.1 },
    ];
    const f = setup(order, rows);
    const plan = await f.preview({
      changes: { Date: amount.date, СуммаДокумента: 206.25 },
      lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 156.15, СуммаВзаиморасчетов: 78.08 } }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(202);
    const done = await f.confirm(response(plan).operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts[0]?.body[section]).toMatchObject([
      { LineNumber: 1, СуммаПлатежа: 156.15, СуммаВзаиморасчетов: 78.08, КурсВзаиморасчетов: 2 },
      { LineNumber: 2, СуммаПлатежа: 50.1, СуммаВзаиморасчетов: 50.1 },
    ]);
  });

  it("сохраняет сумму взаиморасчётов в другой валюте при неизменной сумме ордера", async () => {
    const f = setup(order, [{ ...sourceRow, СуммаВзаиморасчетов: 55.05, КурсВзаиморасчетов: 2 }]);
    const plan = await f.preview({ fields: { СуммаДокумента: "110.10" } });
    expect(plan.status, JSON.stringify(plan.body)).toBe(202);
    expect(response(plan).card?.summary?.payload).toMatchObject({
      [section]: [{ СуммаПлатежа: 110.1, СуммаВзаиморасчетов: 55.05 }],
    });
  });

  it("просит исправить явную сумму платежа, которая расходится с шапкой", async () => {
    const f = setup(order);
    const plan = await f.preview({
      ...amount,
      lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 120 } }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(422);
    expect(JSON.stringify(plan.body)).toMatch(/СуммаПлатежа/);
    expect(f.posts).toHaveLength(0);
  });

  it("не переносит автоматически старую сумму взаиморасчётов при смене валюты", async () => {
    const f = setup(order);
    const plan = await f.preview({
      ...amount,
      fields: { ...amount.fields, ВалютаДокумента_Key: id(46) },
      lines: [{ lineNumber: 1, fields: { СуммаПлатежа: 206.25 } }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(422);
    expect(JSON.stringify(plan.body)).toMatch(/явно указать сумму взаиморасчётов/);
    expect(f.posts).toHaveLength(0);
  });

  it.each(["fields", "changes"])("защищает расшифровку от замены через %s", async (key) => {
    const f = setup(order);
    const plan = await f.preview({
      ...amount,
      [key]: { ...amount.fields, [section]: null },
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(422);
    expect(response(plan)).not.toHaveProperty("operationId");
    expect(JSON.stringify(plan.body)).toMatch(/табличная часть/);
    expect(f.posts).toHaveLength(0);
  });

  it.each([{}, amount])(
    "просит исправить единственную явно противоречащую сумму взаиморасчётов",
    async (changes) => {
      const f = setup(order);
      const plan = await f.preview({
        ...changes,
        lines: [{ lineNumber: 1, fields: { СуммаВзаиморасчетов: 120 } }],
      });
      expect(plan.status, JSON.stringify(plan.body)).toBe(422);
      expect(response(plan)).not.toHaveProperty("operationId");
      expect(JSON.stringify(plan.body)).toMatch(/Проверьте сумму взаиморасчётов/);
      expect(f.posts).toHaveLength(0);
    },
  );

  it("не подтверждает сохранённую команду старого предпросмотра с одной старой суммой", async () => {
    const f = setup(order);
    const oldPreview = vi.spyOn(f.client, "previewCommand").mockImplementation(async (_set, draft) => ({
      ...draft,
      [section]: [{ ...(draft[section] as Record<string, unknown>[])[0], СуммаВзаиморасчетов: 110.1 }],
    }));
    const plan = await f.preview(amount);
    oldPreview.mockRestore();
    expect(plan.status, JSON.stringify(plan.body)).toBe(202);
    expect(response(plan).card?.summary?.payload).toMatchObject({
      СуммаДокумента: 206.25,
      [section]: [{ СуммаПлатежа: 206.25, СуммаВзаиморасчетов: 110.1 }],
    });
    const done = await f.confirm(response(plan).operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(412);
    expect(f.posts).toHaveLength(0);
  });

  it.each([false, true])(
    "перечисляет все поля для исправления НДС сразу (НДС шапки: %s)",
    async (headerHasVat) => {
      const f = setup(
        order,
        [{ ...sourceRow, СуммаНДС: 10.25 }],
        headerHasVat ? { ...sourceHeader, СуммаНДСДокумента: 10.25 } : sourceHeader,
      );
      const blocked = await f.preview(amount);
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);
      expect(response(blocked)).not.toHaveProperty("operationId");
      const { detail, userMessage } = blocked.body as { detail: string; userMessage: string };
      expect(userMessage).toContain(
        "В строке 1 укажите сумму платежа, сумму взаиморасчётов и сумму НДС. " +
          "Сумма платежа должна совпадать с суммой ордера.",
      );
      if (headerHasVat) expect(userMessage).toContain("Укажите сумму НДС в шапке ордера.");
      else expect(userMessage).not.toContain("в шапке");
      expect(userMessage).not.toMatch(/[a-z]/i);
      expect(detail).toContain("СуммаПлатежа");
      expect(detail).toContain("СуммаВзаиморасчетов");
      expect(detail).toMatch(/строка 1, СуммаНДС/);
      if (headerHasVat) expect(detail).toContain("СуммаНДСДокумента");
      else expect(detail).not.toContain("СуммаНДСДокумента");

      const fields = { ...amount.fields, ...(headerHasVat ? { СуммаНДСДокумента: 20.5 } : {}) };
      const plan = await f.preview({
        ...amount,
        fields,
        lines: [
          {
            lineNumber: 1,
            fields: { СуммаПлатежа: 206.25, СуммаВзаиморасчетов: 206.25, СуммаНДС: 20.5 },
          },
        ],
      });
      expect(plan.status, JSON.stringify(plan.body)).toBe(202);
      expect(f.posts).toHaveLength(0);
    },
  );

  it.each([0, 20.5])("запрашивает НДС изменённой строки и записывает явное значение %s", async (vat) => {
    const f = setup(order, [{ ...sourceRow, СуммаНДС: 10.25 }]);
    const fields = { СуммаПлатежа: 206.25, СуммаВзаиморасчетов: 206.25 };
    const blocked = await f.preview({ ...amount, lines: [{ lineNumber: 1, fields }] });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);
    expect(response(blocked)).not.toHaveProperty("operationId");
    expect(JSON.stringify(blocked.body)).toMatch(/lines.*СуммаНДС/);
    const { userMessage } = blocked.body as { userMessage: string };
    expect(userMessage).toBe("В строке 1 укажите сумму НДС.");
    expect(f.posts).toHaveLength(0);

    const plan = await f.preview({
      ...amount,
      lines: [{ lineNumber: 1, fields: { ...fields, СуммаНДС: vat } }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(202);
    expect(response(plan).card?.summary?.payload).toMatchObject({ [section]: [{ СуммаНДС: vat }] });
    const done = await f.confirm(response(plan).operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts[0]?.body[section]).toMatchObject([{ СуммаНДС: vat }]);
  });

  it("запрашивает НДС шапки отдельно от НДС строки", async () => {
    const f = setup(order, [{ ...sourceRow, СуммаНДС: 10.25 }], {
      ...sourceHeader,
      СуммаНДСДокумента: 10.25,
    });
    const cash = {
      ...amount,
      lines: [
        {
          lineNumber: 1,
          fields: { СуммаПлатежа: 206.25, СуммаВзаиморасчетов: 206.25, СуммаНДС: 0 },
        },
      ],
    };
    const blocked = await f.preview(cash);
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);
    expect(JSON.stringify(blocked.body)).toMatch(/fields.*СуммаНДСДокумента/);
    const { userMessage } = blocked.body as { userMessage: string };
    expect(userMessage).toBe("Укажите сумму НДС в шапке ордера.");
    expect(f.posts).toHaveLength(0);
    const plan = await f.preview({ ...cash, changes: { СуммаНДСДокумента: "0.00" } });
    expect(plan.status, JSON.stringify(plan.body)).toBe(202);
    expect(response(plan).card?.summary?.payload).toMatchObject({ СуммаНДСДокумента: "0.00" });
    const done = await f.confirm(response(plan).operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts[0]?.body).toMatchObject({ СуммаНДСДокумента: "0.00", [section]: [{ СуммаНДС: 0 }] });
  });

  it("защищает НДС шапки без строк расшифровки", async () => {
    const f = setup(order, [], { ...sourceHeader, СуммаНДС: 10.25 });
    const blocked = await f.preview(amount);
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);
    expect(JSON.stringify(blocked.body)).toMatch(/fields.*СуммаНДС/);
    expect(f.posts).toHaveLength(0);

    const plan = await f.preview({ date: amount.date });
    expect(plan.status, JSON.stringify(plan.body)).toBe(202);
    expect(response(plan).card?.summary?.payload).toMatchObject({ СуммаНДС: 10.25 });
  });

  it("сохраняет пустую расшифровку кассовой операции", async () => {
    const f = setup(order, []);
    const plan = await f.preview(amount);
    expect(plan.status, JSON.stringify(plan.body)).toBe(202);
    expect(response(plan).card?.summary?.payload).toMatchObject({ [section]: [], СуммаДокумента: 206.25 });
  });
});
