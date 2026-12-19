import { describe, expect, it, vi } from "vitest";
import * as bankAmounts from "../src/odata/bank-document-amounts.js";
import { newCreateId, withWriteOperation } from "../src/odata/write-operation-context.js";
import { ODataError } from "../src/odata/errors.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, type Row } from "./support/fake-1c.js";

const create = "write.document.create_document";
const payment = "Document_ПлатежноеПоручениеИсходящее";
const section = "РасшифровкаПлатежа";
const accountField = "СчетУчетаРасчетовСКонтрагентомБУ";
const account = id(791);
const sampleRef = id(792);
const slot = (n: number) => "СубконтоДтБУ" + n;
const typed = (n: number, type: string, ref: string) => ({
  [slot(n)]: ref,
  [slot(n) + "_Type"]: "StandardODATA." + type,
});
const field = (name: string, type = "Edm.String") => ({ name, type });
const date = "2026-09-07";
function setup(set = payment, sample?: Row, table = section) {
  const store = baseStore();
  store[set] = sample ? [{ ...sample, Ref_Key: sampleRef, Posted: true, DeletionMark: false }] : [];
  store.ChartOfAccounts_Типовой = [{ Ref_Key: account, Code: "1210", Description: "Счёт расчётов" }];
  const navigations = [
    { name: "Контрагент", toType: "Catalog_Контрагенты", collection: false },
    { name: accountField, toType: "ChartOfAccounts_Типовой", collection: false },
  ];
  const properties = [
    ...["СуммаДокумента", "СуммаНДС", "СуммаПлатежа", "Сумма"].map((name) => field(name, "Edm.Decimal")),
    ...["Контрагент", "ДоговорКонтрагента", "Сотрудник", "ФизЛицо", accountField].map((name) =>
      field(name + "_Key", "Edm.Guid"),
    ),
    field("УчитыватьНДС", "Edm.Boolean"),
    field("ДатаОплаты", "Edm.DateTime"),
    field("Комментарий"),
    field("СуммаСНДС", "Edm.Decimal"),
    field("СуммаВзаиморасчетов", "Edm.Decimal"),
    field("КурсВзаиморасчетов", "Edm.Decimal"),
    field("КратностьВзаиморасчетов"),
    field("ВалютаВзаиморасчетов_Key", "Edm.Guid"),
    field("ВалютаДокумента_Key", "Edm.Guid"),
    field("ВидОперации"),
    field("Номенклатура_Key", "Edm.Guid"),
    field("БанковскийСчетОрганизации_Key", "Edm.Guid"),
    field("СчетПолучателя_Key", "Edm.Guid"),
    field("ДокументРасчетовСКонтрагентом"),
    field("ДокументРасчетовСКонтрагентом_Type"),
    ...[1, 2, 3, 4, 5, 6].flatMap((n) => [field(slot(n)), field(slot(n) + "_Type")]),
  ];
  const f = fake1C({
    store,
    honorSelect: true,
    entities: {
      [set]: {
        entitySet: set,
        class: "document",
        navigations,
        properties: [
          ...properties,
          field("Date", "Edm.DateTime"),
          field("ДатаПодписанияГЗ", "Edm.DateTime"),
          field("СпособВыпискиАктовВыполненныхРабот"),
          field("Организация_Key", "Edm.Guid"),
          field("СуммаВключаетНДС", "Edm.Boolean"),
          field(table, "Collection(StandardODATA." + set + "_" + table + "_RowType)"),
        ],
      },
      [set + "_" + table]: {
        entitySet: set + "_" + table,
        properties: [...properties, field("LineNumber", "Edm.Int64")],
        navigations,
      },
    },
  });
  f.conn.behavior.legacyEditConfirm = false;
  return f;
}
const inputs = (set = payment) => ({
  entitySet: set,
  date,
  fields: { Организация_Key: ORG, Контрагент_Key: BUYER, СуммаДокумента: 10000, СуммаНДС: 0 },
  tables: { [section]: [{ СуммаПлатежа: 4000 }, { СуммаПлатежа: 6000 }] },
});
const preview = async (f: ReturnType<typeof setup>, args: Row) => {
  const result = await f.call(create, args);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const data = result.structuredContent!;
  expect(data.operationId).toBeTruthy();
  return {
    payload: data.payload as Row,
    view: data.view,
    notes: String(data.notes),
    operationId: data.operationId,
    confirm: () => f.call(create, { ...args, confirm: true, operationId: data.operationId }),
  };
};

describe("Аналитика платёжного документа по образцу", () => {
  it("оставляет настройки, а ссылки на участников и расчёты берёт из нового документа или пропускает", async () => {
    const personal = {
      ...typed(1, "Catalog_Контрагенты", id(801)),
      ...typed(2, "Catalog_ДоговорыКонтрагентов", id(802)),
      ...typed(3, "Document_РеализацияТоваровУслуг", id(803)),
      ...typed(4, "Catalog_ФизическиеЛица", id(804)),
      ...typed(5, "Catalog_Сотрудники", id(805)),
    };
    const setupSlot = typed(6, "Catalog_СтатьиЗатрат", id(806));
    const f = setup(payment, { ...personal, ...setupSlot, [section]: [{ ...personal, ...setupSlot }] });
    const a = inputs();
    const first = {
      ...a.tables[section][0],
      ДоговорКонтрагента_Key: CONTRACT,
      ФизЛицо_Key: id(811),
      Сотрудник_Key: id(812),
      ДокументРасчетовСКонтрагентом: id(813),
      ДокументРасчетовСКонтрагентом_Type: "StandardODATA.Document_РеализацияТоваровУслуг",
    };
    const card = await preview(f, {
      ...a,
      sampleRef,
      tables: { [section]: [first, { ...a.tables[section][1], Контрагент_Key: id(814) }] },
    });
    const expected = { ...typed(1, "Catalog_Контрагенты", BUYER), ...setupSlot };
    expect(card.payload).toMatchObject(expected);
    for (const n of [2, 3, 4, 5]) {
      expect(card.payload).not.toHaveProperty(slot(n));
      expect(card.payload).not.toHaveProperty(slot(n) + "_Type");
    }
    const lines = card.payload[section] as Row[];
    expect(lines[0]).toMatchObject({
      ...expected,
      ...typed(2, "Catalog_ДоговорыКонтрагентов", CONTRACT),
      ...typed(3, "Document_РеализацияТоваровУслуг", id(813)),
      ...typed(4, "Catalog_ФизическиеЛица", id(811)),
      ...typed(5, "Catalog_Сотрудники", id(812)),
    });
    expect(lines[1]).toMatchObject({ ...setupSlot, ...typed(1, "Catalog_Контрагенты", id(814)) });
    expect(card.notes).toContain(slot(1));
    expect(card.notes).toContain(slot(3));
    expect(card.notes).toContain(section);
    const saved = await card.confirm();
    expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.body).toMatchObject(card.payload);
    for (const n of [801, 802, 803, 804, 805]) expect(JSON.stringify(f.posts)).not.toContain(id(n));
  });
  it("подставляет текущую позицию и счёт стороны платежа, пропускает счёт без роли", async () => {
    const f = setup(payment, {
      БанковскийСчетОрганизации_Key: id(844),
      СчетПолучателя_Key: id(845),
      ...typed(1, "Catalog_БанковскиеСчета", id(844)),
      ...typed(2, "Catalog_БанковскиеСчета", id(845)),
      ...typed(3, "Catalog_БанковскиеСчета", id(846)),
      [section]: [
        {
          ...typed(1, "Catalog_Номенклатура", id(847)),
          ...typed(2, "Catalog_НоменклатурныеГруппы", id(848)),
        },
      ],
    });
    const a = inputs();
    const card = await preview(f, {
      ...a,
      sampleRef,
      fields: { ...a.fields, БанковскийСчетОрганизации_Key: id(850), СчетПолучателя_Key: id(851) },
      tables: { [section]: [{ ...a.tables[section][0], Номенклатура_Key: id(852) }, a.tables[section][1]] },
    });
    expect(card.payload).toMatchObject({
      ...typed(1, "Catalog_БанковскиеСчета", id(850)),
      ...typed(2, "Catalog_БанковскиеСчета", id(851)),
    });
    expect(card.payload).not.toHaveProperty(slot(3));
    const rows = card.payload[section] as Row[];
    expect(rows[0]).toMatchObject({
      ...typed(1, "Catalog_Номенклатура", id(852)),
      ...typed(2, "Catalog_НоменклатурныеГруппы", id(848)),
    });
    expect(rows[1]).not.toHaveProperty(slot(1));
    expect(card.notes).toContain(slot(3));
    const saved = await card.confirm();
    expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
    for (const n of [844, 845, 846, 847]) expect(JSON.stringify(f.posts)).not.toContain(id(n));
  });

  it("при смене контрагента в строке не подставляет договор шапки и пропускает ссылку без типа", async () => {
    const f = setup(payment, {
      [section]: [{ ...typed(1, "Catalog_ДоговорыКонтрагентов", id(820)), [slot(2)]: id(821) }],
    });
    const a = inputs();
    const card = await preview(f, {
      ...a,
      sampleRef,
      fields: { ...a.fields, ДоговорКонтрагента_Key: CONTRACT },
      tables: { [section]: [a.tables[section][0], { ...a.tables[section][1], Контрагент_Key: id(814) }] },
    });
    const lines = card.payload[section] as Row[];
    expect(lines[0]).toMatchObject(typed(1, "Catalog_ДоговорыКонтрагентов", CONTRACT));
    expect(lines[1]).not.toHaveProperty(slot(1));
    expect(lines[0]).not.toHaveProperty(slot(2));
    expect(card.notes).toContain("не указан вид субконто");
  });

  it("не меняет явно выбранное субконто и не переносит сотрудника при отсутствии текущего", async () => {
    const sample = {
      ...typed(1, "Catalog_Контрагенты", id(820)),
      ...typed(2, "Catalog_СотрудникиОрганизаций", id(821)),
    };
    const f = setup(payment, sample);
    const a = inputs();
    const explicit = typed(1, "Catalog_Контрагенты", id(822));
    const card = await preview(f, { ...a, sampleRef, fields: { ...a.fields, ...explicit } });
    expect(card.payload).toMatchObject(explicit);
    expect(card.payload).not.toHaveProperty(slot(2));
    expect(card.notes).toContain(slot(2));
  });
});

// Ответ POST бывает сокращённым. Фактические значения и порядок строк видны в GET.
function savedDocument(
  f: ReturnType<typeof setup>,
  change: (doc: Row) => void,
  responseMode: "full" | "lost" | "short" = "short",
) {
  const request = vi.mocked(f.conn.client.request);
  const send = request.getMockImplementation()!;
  request.mockImplementation(async (...args) => {
    const response = await send(...args);
    if (args[1] !== "POST") return response;
    const saved = f.store[args[0].split("?")[0]!]!;
    const doc = structuredClone(saved.at(-1)!);
    saved[saved.length - 1] = doc;
    change(doc);
    if (responseMode === "lost") throw new ODataError({ kind: "timeout", message: "Обрыв соединения" });
    return responseMode === "full" ? response : { Ref_Key: doc.Ref_Key, Number: doc.Number };
  });
}

describe("Календарный день в команде создания", () => {
  const when = date + "T12:34:56";
  it("при явно переданном дне подписания 1С подставляет время реализации", async () => {
    const entitySet = "Document_РеализацияТоваровУслуг";
    const f = setup(entitySet);
    const card = await preview(f, {
      entitySet,
      date: when,
      fields: { СпособВыпискиАктовВыполненныхРабот: "ВБумажномВиде", ДатаПодписанияГЗ: date },
    });
    const result = await card.confirm();
    expect(f.posts[0]!.body.ДатаПодписанияГЗ).toBe(date + "T00:00:00");
    expect(f.store[entitySet]![0]!.ДатаПодписанияГЗ).toBe(when);
    expect(result.structuredContent?.verified).toMatchObject({
      ok: true,
      compared: expect.arrayContaining(["ДатаПодписанияГЗ"]),
    });
  });

  it.each([
    ["Document_ПриходныйКассовыйОрдер", "short", section, "СуммаПлатежа"],
    ["Document_СчетНаОплатуПокупателю", "lost", "Услуги", "Сумма"],
  ] as const)("%s сверяет шапку и строки после GET (%s)", async (set, mode, table, amount) => {
    const f = setup(set, undefined, table);
    const a = inputs(set);
    const card = await preview(f, {
      ...a,
      date: when,
      fields: { ...a.fields, ДатаОплаты: date },
      tables: {
        [table]: [
          { [amount]: 4000, ДатаОплаты: date + "T00:00:00.000" },
          { [amount]: 6000, ДатаОплаты: date + "T01:02:03" },
        ],
      },
    });
    savedDocument(
      f,
      (doc) => {
        doc.ДатаОплаты = doc.Date;
        const rows = doc[table] as Row[];
        rows[0]!.ДатаОплаты = doc.Date;
        rows.reverse();
      },
      mode,
    );
    for (const result of [await card.confirm(), await card.confirm()]) {
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      expect(result.structuredContent?.verified).toMatchObject({
        ok: true,
        compared: expect.arrayContaining(["ДатаОплаты", table]),
        notCompared: [],
      });
    }
    expect(f.posts).toHaveLength(1);
  });

  it.each([
    ["ДатаОплаты", date, "2026-09-08T00:00:01"],
    ["ДатаОплаты", when, date + "T00:00:00"],
    ["ДатаОплаты", date + "T00:00:00.001", when],
    ["Комментарий", date + "T00:00:00", when],
  ])("сохраняет конфликт по %s при замене %s на %s", async (field, sent, saved) => {
    const f = setup();
    const a = inputs();
    const card = await preview(f, { ...a, fields: { ...a.fields, [field]: sent } });
    savedDocument(f, (doc) => {
      doc[field] = saved;
    });
    for (const result of [
      await card.confirm(),
      await f.call("write.operation.status", { operationId: card.operationId }),
      await card.confirm(),
    ]) {
      expect(result.structuredContent).toMatchObject({
        outcome: "creation_conflict",
        differingFields: [field],
        actualValues: { [field]: saved },
        number: f.store[payment]![0]!.Number,
        date: f.store[payment]![0]!.Date,
        posted: false,
      });
    }
    expect(f.posts).toHaveLength(1);
  });
});

describe("Сверка фактической команды создания", () => {
  it.each(["full", "lost"] as const)(
    "при создании сверяет пустые субконто по назначенной ссылке (%s)",
    async (mode) => {
      const f = setup();
      const a = inputs();
      const empty = { [slot(1)]: null, [slot(1) + "_Type"]: "StandardODATA.Undefined" };
      const card = await preview(f, {
        ...a,
        fields: { ...a.fields, ...empty },
        tables: { [section]: a.tables[section].map((row) => ({ ...row, ...empty })) },
      });
      if (mode === "lost") savedDocument(f, (doc) => expect(doc[slot(1)]).toBe(""), mode);
      const result = await card.confirm();
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      expect(result.structuredContent?.verified).toMatchObject({
        ok: true,
        compared: expect.arrayContaining([slot(1), section]),
        notCompared: [],
      });
      const stored = f.store[payment]![0]!;
      expect(stored[slot(1)]).toBe("");
      expect((stored[section] as Row[])[0]![slot(1)]).toBe("");
      expect((await card.confirm()).isError).toBeFalsy();
      expect(f.posts).toHaveLength(1);
    },
  );

  it.each([
    "Document_ПриходныйКассовыйОрдер",
    "Document_РасходныйКассовыйОрдер",
    payment,
    "Document_ПлатежноеПоручениеВходящее",
  ])("%s сверяет итоги и строки по LineNumber", async (set) => {
    const f = setup(set);
    const card = await preview(f, inputs(set));
    savedDocument(f, (doc) => {
      doc.СуммаДокумента = "10000.00";
      doc.СуммаНДС = "0.00";
      doc[section] = (doc[section] as Row[])
        .map((r) => ({
          ...r,
          LineNumber: String(r.LineNumber),
          СуммаПлатежа: r.СуммаПлатежа + ".00",
          Дополнение: "1С",
        }))
        .reverse();
    });
    for (const r of [await card.confirm(), await card.confirm()]) {
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      expect(r.structuredContent?.verified).toMatchObject({
        ok: true,
        compared: expect.arrayContaining(["СуммаДокумента", "СуммаНДС", section]),
        notCompared: [],
        mismatch: [],
      });
    }
    expect(f.posts).toHaveLength(1);
  });

  it.each(["СуммаДокумента", "СуммаНДС", section + "[2].СуммаПлатежа"])(
    "не скрывает изменение %s",
    async (path) => {
      const f = setup();
      const card = await preview(f, inputs());
      savedDocument(f, (doc) => {
        if (path.startsWith(section)) (doc[section] as Row[]).reverse()[0]!.СуммаПлатежа = 5000;
        else doc[path] = 123;
      });
      for (const r of [
        await card.confirm(),
        await f.call("write.operation.status", { operationId: card.operationId }),
        await card.confirm(),
      ]) {
        expect(r.structuredContent).toMatchObject({
          outcome: "creation_conflict",
          differingFields: expect.arrayContaining([path]),
        });
      }
      expect(f.posts).toHaveLength(1);
    },
  );

  it("сверяет ссылки счёта и контрагента и значение перечисления после разрешения", async () => {
    const f = setup();
    const party = f.store.Catalog_Контрагенты!.find((r) => r.Ref_Key === BUYER)!;
    party.Description = "Покупатель для проверки";
    vi.spyOn(f.conn.client, "getText").mockResolvedValue(
      '<EnumType Name="ВидыПлатежей"><Member Name="Налог"/></EnumType>',
    );
    const a = inputs();
    const card = await preview(f, {
      ...a,
      fields: {
        Организация_Key: ORG,
        counterparty: party.Description,
        СуммаДокумента: 100,
        [accountField + "_Key"]: "1210",
        СубконтоДтБУ2: { name: "налог", type: "ВидыПлатежей" },
      },
      tables: { [section]: [{ СуммаПлатежа: 100, [accountField + "_Key"]: "1210" }] },
    });
    const resolved = { [accountField + "_Key"]: account };
    const expected = {
      ...resolved,
      Контрагент_Key: BUYER,
      СубконтоДтБУ2: "Налог",
      СубконтоДтБУ2_Type: "StandardODATA.ВидыПлатежей",
      [section]: [resolved],
    };
    expect(card.payload).toMatchObject(expected);
    const result = await card.confirm();
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(f.posts[0]!.body).toMatchObject(expected);
    expect(result.structuredContent?.verified).toMatchObject({
      ok: true,
      compared: expect.arrayContaining(Object.keys(expected)),
      notCompared: [],
      mismatch: [],
    });
  });
  it("сверяет прочитанную карточку до фиксации успеха, даже если POST вернул все поля", async () => {
    const f = setup();
    const card = await preview(f, inputs());
    savedDocument(
      f,
      (doc) => {
        doc.СуммаДокумента = 11000;
      },
      "full",
    );
    for (const result of [await card.confirm(), await card.confirm()]) {
      expect(result.structuredContent).toMatchObject({
        outcome: "creation_conflict",
        differingFields: ["СуммаДокумента"],
      });
    }
    expect(f.posts).toHaveLength(1);
  });

  it("при отсутствии реквизита строки называет его в notCompared", async () => {
    const f = setup();
    const card = await preview(f, inputs());
    savedDocument(f, (doc) => {
      delete (doc[section] as Row[]).reverse()[0]!.СуммаПлатежа;
    });
    for (const result of [await card.confirm(), await card.confirm()]) {
      expect(result.structuredContent).toMatchObject({
        verified: false,
        comparisonIncomplete: true,
        notCompared: [section + "[2].СуммаПлатежа"],
      });
    }
  });

  it("при другом счёте в 1С не объявляет успех", async () => {
    const f = setup();
    const a = inputs();
    const card = await preview(f, { ...a, fields: { ...a.fields, [accountField + "_Key"]: "1210" } });
    savedDocument(f, (doc) => {
      doc[accountField + "_Key"] = id(810);
    });
    const result = await card.confirm();
    expect(result.structuredContent).toMatchObject({
      outcome: "creation_conflict",
      differingFields: [accountField + "_Key"],
    });
  });
});

describe("Итоги по строкам, возвращённым 1С", () => {
  const set = "Document_СчетНаОплатуПокупателю";
  function invoice(included: boolean) {
    return {
      entitySet: set,
      date,
      fields: {
        Организация_Key: ORG,
        СуммаВключаетНДС: included,
        СуммаНДС: 48.06,
        СуммаДокумента: included ? 300.33 : 348.39,
      },
      tables: {
        Услуги: [
          { Сумма: 100.11, СуммаНДС: 16.02 },
          { Сумма: 200.22, СуммаНДС: 32.04 },
        ],
      },
    };
  }
  it("противоречивые итоги останавливают предпросмотр", async () => {
    const f = setup(set, undefined, "Услуги");
    const args = invoice(false);
    args.fields.СуммаДокумента = 1;
    args.fields.СуммаНДС = 0;
    const result = await f.call(create, args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("СуммаДокумента");
    expect(JSON.stringify(result.content)).toContain("СуммаНДС");
    expect(f.posts).toHaveLength(0);
  });

  it.each([true, false])("сверяет итог и НДС после пересчёта, НДС включён в сумму %s", async (included) => {
    const f = setup(set, undefined, "Услуги");
    const card = await preview(f, invoice(included));
    savedDocument(f, (doc) => {
      doc.СуммаДокумента = included ? "300.33" : "348.39";
      doc.СуммаНДС = "48.06";
      (doc.Услуги as Row[]).reverse();
    });
    const saved = await card.confirm();
    expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
    expect(saved.structuredContent?.verified).toMatchObject({
      ok: true,
      notCompared: [],
      compared: expect.arrayContaining(["Услуги", "СуммаДокумента", "СуммаНДС"]),
    });
    expect(f.posts[0]!.body.СуммаДокумента).toBe(included ? 300.33 : 348.39);
  });
  it.each(["СуммаДокумента", "СуммаНДС", "Услуги[1].Сумма"])(
    "реальное расхождение %s сохраняется",
    async (field) => {
      const f = setup(set, undefined, "Услуги");
      const card = await preview(f, invoice(true));
      savedDocument(f, (doc) => {
        doc.СуммаДокумента = field === "СуммаДокумента" ? "300.34" : "300.33";
        doc.СуммаНДС = field === "СуммаНДС" ? "48.07" : "48.06";
        if (field.startsWith("Услуги")) {
          (doc.Услуги as Row[])[0]!.Сумма = "100.12";
          doc.СуммаДокумента = "300.34";
        }
      });
      const saved = await card.confirm();
      expect(saved.structuredContent).toMatchObject({
        outcome: "creation_conflict",
        differingFields: field.startsWith("Услуги")
          ? expect.arrayContaining([field, "СуммаДокумента"])
          : [field],
      });
    },
  );
  it.each([true, false])(
    "без явного флага НДС режим следует из согласованной шапки, включён %s",
    async (included) => {
      const f = setup(set, undefined, "Услуги");
      const a = invoice(included);
      const fields: Row = { ...a.fields };
      delete fields.СуммаВключаетНДС;
      const card = await preview(f, { ...a, fields });
      expect(card.view).toMatchObject({ totals: { total: a.fields.СуммаДокумента } });
      savedDocument(f, (doc) => {
        doc.СуммаВключаетНДС = !included;
      });
      expect((await card.confirm()).structuredContent).toMatchObject({
        outcome: "creation_conflict",
        differingFields: ["СуммаВключаетНДС"],
      });
    },
  );

  const untaxed = {
    entitySet: set,
    date,
    fields: { Организация_Key: ORG, УчитыватьНДС: false, СуммаВключаетНДС: false },
    tables: { Услуги: [{ Сумма: 100 }] },
  };
  it.each(["short", "lost", "full"] as const)(
    "в отсутствие итога в команде сверяет показанную сумму, ответ %s",
    async (mode) => {
      const f = setup(set, undefined, "Услуги");
      const card = await preview(f, untaxed);
      expect(card.payload).not.toHaveProperty("СуммаДокумента");
      expect(card.view).toMatchObject({ totals: { total: 100 } });
      savedDocument(
        f,
        (doc) => {
          doc.СуммаДокумента = 700;
        },
        mode,
      );
      for (const result of [
        await card.confirm(),
        await f.call("write.operation.status", { operationId: card.operationId }),
        await card.confirm(),
      ]) {
        expect(result.structuredContent).toMatchObject({
          outcome: "creation_conflict",
          differingFields: ["СуммаДокумента"],
        });
      }
      expect(f.posts).toHaveLength(1);
    },
  );
  it.each(["СуммаНДС", "СуммаСНДС", "Товары"])(
    "не принимает несогласованные данные 1С за основание пересчёта — %s",
    async (field) => {
      const f = setup(set, undefined, "Услуги");
      const card = await preview(f, {
        ...untaxed,
        fields: { ...untaxed.fields, СуммаДокумента: 100, СуммаНДС: 0 },
      });
      savedDocument(f, (doc) => {
        if (field === "Товары") doc.Товары = [{ LineNumber: 1, Сумма: 50 }];
        else {
          (doc.Услуги as Row[])[0]![field] = field === "СуммаНДС" ? 16 : 980;
          doc.СуммаДокумента = field === "СуммаНДС" ? 116 : 980;
        }
      });
      const fields = field === "Товары" ? [field] : ["СуммаДокумента", "Услуги[1]." + field];
      for (const r of [
        await card.confirm(),
        await f.call("write.operation.status", { operationId: card.operationId }),
        await card.confirm(),
      ]) {
        expect(r.structuredContent).toMatchObject({
          outcome: "creation_conflict",
          differingFields: expect.arrayContaining(fields),
        });
      }
      expect(f.posts).toHaveLength(1);
    },
  );
  it("не принимает неверную сумму с НДС даже при совпадении шапки", async () => {
    const f = setup(set, undefined, "Услуги");
    const card = await preview(f, untaxed);
    savedDocument(f, (doc) => {
      (doc.Услуги as Row[])[0]!.СуммаСНДС = 980;
    });
    expect((await card.confirm()).structuredContent).toMatchObject({
      outcome: "creation_conflict",
      differingFields: ["Услуги[1].СуммаСНДС"],
    });
  });

  it("отсутствие публикуемого итога и в GET оставляет сумму непроверенной", async () => {
    const f = setup(set, undefined, "Услуги");
    const card = await preview(f, untaxed);
    savedDocument(f, (doc) => {
      delete doc.СуммаДокумента;
    });
    expect((await card.confirm()).structuredContent).toMatchObject({
      verified: false,
      notCompared: ["СуммаДокумента"],
    });
  });

  it("если и в GET нет суммы, явно указывает непроверенное поле", async () => {
    const f = setup();
    const card = await preview(f, inputs());
    savedDocument(f, (doc) => {
      delete doc.СуммаДокумента;
    });
    const saved = await card.confirm();
    expect(saved.isError).toBe(true);
    expect(saved.structuredContent).toMatchObject({
      verified: false,
      comparisonIncomplete: true,
      notCompared: ["СуммаДокумента"],
    });
  });
});

describe("Согласованность банковских реквизитов перед созданием", () => {
  it.each([false, true])(
    "отклоняет суммы строк, расходящиеся с шапкой (с образцом: %s)",
    async (useSample) => {
      const f = setup(payment, { СуммаДокумента: 1100000, [section]: [{ СуммаПлатежа: 1100000 }] });
      const a = inputs();
      const blocked = await f.call(create, {
        ...a,
        ...(useSample ? { sampleRef } : {}),
        fields: { ...a.fields, СуммаДокумента: 1000000 },
        tables: { [section]: [{ СуммаПлатежа: 1100000, СуммаВзаиморасчетов: 0 }] },
      });
      expect(blocked.isError).toBe(true);
      expect(JSON.stringify(blocked.content)).toContain("Сумма платежей в расшифровке расходится");
      expect(f.posts).toHaveLength(0);
    },
  );

  it.each([0, 10])("принимает прочее поступление с технической строкой и суммой %s", async (amount) => {
    const f = setup("Document_ПлатежноеПоручениеВходящее");
    const a = inputs("Document_ПлатежноеПоручениеВходящее");
    const card = await preview(f, {
      ...a,
      fields: {
        ...a.fields,
        СуммаДокумента: amount,
        ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств",
      },
      tables: { [section]: [{ СуммаПлатежа: 0, СуммаВзаиморасчетов: 0, СуммаНДС: 0 }] },
    });
    const saved = await card.confirm();
    expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
    expect(f.posts).toHaveLength(1);
  });

  it("считает итоги возврата точно до тиына", async () => {
    const f = setup();
    const a = inputs();
    const card = await preview(f, {
      ...a,
      fields: { ...a.fields, СуммаДокумента: "0.30", ВидОперации: "ВозвратДенежныхСредствПокупателю" },
      tables: { [section]: [{ СуммаПлатежа: "0.10" }, { СуммаПлатежа: "0.20" }] },
    });
    expect((await card.confirm()).isError).toBeFalsy();
    expect(f.posts).toHaveLength(1);
  });

  it("не принимает отрицательный платеж, даже если общая сумма сходится", async () => {
    const f = setup();
    const blocked = await f.call(create, {
      ...inputs(),
      tables: { [section]: [{ СуммаПлатежа: 11000 }, { СуммаПлатежа: -1000 }] },
    });
    expect(blocked.isError).toBe(true);
    expect(f.posts).toHaveLength(0);
  });

  it.each([
    ["ОплатаПокупателя", KZT, true],
    ["ОплатаПокупателя", id(795), false],
    ["ПриобретениеИностраннойВалюты", KZT, false],
  ] as const)(
    "проверяет равенство сумм только в сопоставимой валюте для операции %s",
    async (operation, currency, blocked) => {
      const entitySet = "Document_ПлатежноеПоручениеВходящее";
      const f = setup(entitySet);
      const a = inputs(entitySet);
      const result = await f.call(create, {
        ...a,
        fields: { ...a.fields, СуммаДокумента: 100, ВидОперации: operation, ВалютаДокумента_Key: KZT },
        tables: {
          [section]: [{ СуммаПлатежа: 100, СуммаВзаиморасчетов: 50, ВалютаВзаиморасчетов_Key: currency }],
        },
      });
      expect(!!result.isError, JSON.stringify(result.content)).toBe(blocked);
      if (!blocked) {
        const saved = await f.call(create, {
          ...a,
          fields: { ...a.fields, СуммаДокумента: 100, ВидОперации: operation, ВалютаДокумента_Key: KZT },
          tables: {
            [section]: [{ СуммаПлатежа: 100, СуммаВзаиморасчетов: 50, ВалютаВзаиморасчетов_Key: currency }],
          },
          confirm: true,
          operationId: result.structuredContent?.operationId,
        });
        expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
        expect(f.posts).toHaveLength(1);
      }
    },
  );

  it("блокирует сохранённую до исправления команду в общем клиенте до POST", async () => {
    const f = setup();
    const operationId = newCreateId();
    const hash = "legacy-payment";
    const payload = { СуммаДокумента: 1000000, [section]: [{ СуммаПлатежа: 1100000 }] };
    const legacy = vi.spyOn(bankAmounts, "assertBankDocumentAmounts").mockResolvedValue();
    await withWriteOperation(operationId, hash, () => f.conn.client.prepareCreate(payment, payload));
    legacy.mockRestore();
    await expect(
      withWriteOperation(operationId, hash, () => f.conn.client.create(payment, payload)),
    ).rejects.toThrow(/Сумма платежей в расшифровке расходится/);
    expect(f.posts).toHaveLength(0);
    await expect(f.conn.client.create(payment, payload)).rejects.toThrow(
      /Сумма платежей в расшифровке расходится/,
    );
    expect(f.posts).toHaveLength(0);
  });
});

it("отклоняет нулевые взаиморасчёты при доказанном тенговом поступлении с курсом 1/1", async () => {
  const entitySet = "Document_ПлатежноеПоручениеВходящее";
  const f = setup(entitySet);
  const a = inputs(entitySet);
  const result = await f.call(create, {
    ...a,
    fields: {
      ...a.fields,
      ВидОперации: "ПрочееПоступлениеБезналичныхДенежныхСредств",
      ВалютаДокумента_Key: KZT,
    },
    tables: {
      [section]: [
        { СуммаПлатежа: 10000, СуммаВзаиморасчетов: 0, КурсВзаиморасчетов: 1, КратностьВзаиморасчетов: "1" },
      ],
    },
  });
  expect(result.isError, JSON.stringify(result.content)).toBe(true);
  expect(JSON.stringify(result.content)).toContain("в той же валюте");
  expect(f.posts).toHaveLength(0);
});
