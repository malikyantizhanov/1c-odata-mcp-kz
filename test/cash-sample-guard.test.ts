import { describe, expect, it } from "vitest";
import { accountingSampleVerdict, fillFromSample, kzCreateNotes } from "../src/tools/kz-flow.js";
import type { EntityMeta } from "../src/types/odata.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG } from "./support/fake-1c.js";

/**
 * Кассовые ордера: образец чужой операции не должен подменять счета и скрывать
 * предупреждение о пустом счёте кассы. Все данные синтетические.
 */

const RKO = "Document_РасходныйКассовыйОрдер";
const PKO = "Document_ПриходныйКассовыйОрдер";
const KZT2 = id(77);
const ORG2 = id(78);
const CASH = id(90);
const CASH2 = id(91);

const prop = (name: string, type = "Edm.String") => ({ name, type, nullable: true });
const nav = (name: string, toType = "ChartOfAccounts_Типовой") => ({ name, toType, collection: false });

const cashProps = () => [
  prop("Ref_Key", "Edm.Guid"),
  prop("Posted", "Edm.Boolean"),
  prop("DeletionMark", "Edm.Boolean"),
  prop("Date", "Edm.DateTime"),
  prop("Number"),
  prop("Организация_Key", "Edm.Guid"),
  // Составной контрагент РКО: значение без _Key плюс дискриминатор типа.
  prop("Контрагент", "Edm.Guid"),
  prop("Контрагент_Type"),
  prop("ВидОперации"),
  prop("СчетКасса_Key", "Edm.Guid"),
  prop("ВалютаДокумента_Key", "Edm.Guid"),
  prop("Комментарий"),
];

const cashEm = (set: string) =>
  ({
    entitySet: set,
    entityType: set,
    class: "document",
    shortName: set,
    keys: ["Ref_Key"],
    properties: cashProps(),
    navigations: [
      nav("СчетКасса"),
      { name: "Контрагент", toType: "Catalog_Контрагенты", collection: false },
      { name: "ВалютаДокумента", toType: "Catalog_Валюты", collection: false },
    ],
  }) as unknown as EntityMeta;

const entities = (set: string) => new Map<string, EntityMeta>([[set, cashEm(set)]]);

const postedSample = (over: Record<string, unknown> = {}) => ({
  Ref_Key: id(500),
  Number: "17",
  Date: "2026-10-01T00:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  ВидОперации: "ВыплатаЗаработнойПлатыПоВедомостям",
  ВалютаДокумента_Key: KZT,
  СчетКасса_Key: CASH,
  ...over,
});

const supplierPayload = (over: Record<string, unknown> = {}) => ({
  Организация_Key: ORG,
  Контрагент: BUYER,
  Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
  ДоговорКонтрагента_Key: CONTRACT,
  ВидОперации: "ОплатаПоставщику",
  ВалютаДокумента_Key: KZT,
  ...over,
});

describe("accountingSampleVerdict", () => {
  it("бракует образец чужой операции того же вида", () => {
    const v = accountingSampleVerdict(postedSample(), supplierPayload(), RKO);
    expect(v.ok).toBe(false);
    expect(v.reasons.join(" ")).toMatch(/вид операции/);
  });
  it("бракует чужую организацию, валюту, непроведённый и помеченный образцы", () => {
    expect(accountingSampleVerdict(postedSample({ Организация_Key: ORG2 }), supplierPayload(), RKO).ok).toBe(
      false,
    );
    expect(
      accountingSampleVerdict(
        postedSample({ ВалютаДокумента_Key: KZT2 }),
        supplierPayload(),
        RKO,
      ).reasons.join(" "),
    ).toMatch(/валюта/);
    expect(accountingSampleVerdict(postedSample({ Posted: false }), supplierPayload(), RKO).ok).toBe(false);
    expect(accountingSampleVerdict(postedSample({ DeletionMark: true }), supplierPayload(), RKO).ok).toBe(
      false,
    );
  });
  it("принимает совместимый образец и явный образец другого вида", () => {
    expect(
      accountingSampleVerdict(postedSample({ ВидОперации: "ОплатаПоставщику" }), supplierPayload(), RKO).ok,
    ).toBe(true);
    // Явный кросс-видовой образец (возврат по реализации): его операция не из списка
    // операций РКО — такой выбор осознанный, счета одноимённых полей копируем.
    expect(accountingSampleVerdict(postedSample({ ВидОперации: "Товары" }), supplierPayload(), RKO).ok).toBe(
      true,
    );
  });
});

describe("fillFromSample для кассовых ордеров", () => {
  it("не тянет СчетКасса из образца зарплатной ведомости в оплату поставщику", () => {
    const { payload, filled, notes } = fillFromSample(
      { entities: entities(RKO) },
      cashEm(RKO),
      supplierPayload(),
      postedSample(),
    );
    expect(payload["СчетКасса_Key"]).toBeUndefined();
    expect(filled).toEqual([]);
    expect(notes.join(" ")).toMatch(/не подставлены/);
  });
  it("берёт СчетКасса из совместимого образца и не трогает контрагента", () => {
    const { payload, filled } = fillFromSample(
      { entities: entities(RKO) },
      cashEm(RKO),
      supplierPayload(),
      postedSample({ ВидОперации: "ОплатаПоставщику" }),
    );
    expect(payload["СчетКасса_Key"]).toBe(CASH);
    expect(payload["Контрагент"]).toBe(BUYER);
    expect(filled.join(" ")).toMatch(/СчетКасса_Key/);
  });
  it("явный ручной счёт не перезаписывается совместимым образцом", () => {
    const { payload } = fillFromSample(
      { entities: entities(RKO) },
      cashEm(RKO),
      supplierPayload({ СчетКасса_Key: CASH2 }),
      postedSample({ ВидОперации: "ОплатаПоставщику" }),
    );
    expect(payload["СчетКасса_Key"]).toBe(CASH2);
  });
});

describe("kzCreateNotes для кассовых ордеров", () => {
  const conn = (set: string) => ({ getMetadata: async () => ({ entities: entities(set) }) });
  it("пустой СчетКасса предупреждает и при sampleRef, составной Контрагент виден", async () => {
    const notes = await kzCreateNotes(conn(RKO) as never, cashEm(RKO), supplierPayload(), {
      sampleUsed: true,
    });
    expect(notes.join(" ")).toMatch(/СчетКасса_Key/);
  });
  it("первичная оплата без образца: предупреждение без требования образца", async () => {
    const notes = await kzCreateNotes(conn(PKO) as never, cashEm(PKO), supplierPayload(), {
      sampleUsed: false,
    });
    expect(notes.join(" ")).toMatch(/sampleRef/);
  });
  it("заполненный вручную счёт и поле вне метаданных — без предупреждения", async () => {
    const filled = await kzCreateNotes(
      conn(RKO) as never,
      cashEm(RKO),
      supplierPayload({ СчетКасса_Key: CASH }),
      { sampleUsed: true },
    );
    expect(filled.join(" ")).not.toMatch(/СчетКасса_Key/);
    const noField = {
      ...cashEm(RKO),
      properties: cashEm(RKO).properties.filter((p) => p.name !== "СчетКасса_Key"),
      navigations: [],
    } as unknown as EntityMeta;
    const notes = await kzCreateNotes(conn(RKO) as never, noField, supplierPayload(), {
      sampleUsed: false,
    });
    expect(notes.join(" ")).not.toMatch(/счета расчётов/);
  });
});

describe("реальный путь create_document: РКО оплата поставщику", () => {
  const tool = "write.document.create_document";
  function setup(sample: Record<string, unknown>) {
    const store = baseStore();
    store[RKO] = [sample];
    const f = fake1C({
      store,
      entities: {
        [RKO]: {
          entitySet: RKO,
          class: "document",
          properties: cashProps(),
          navigations: [
            nav("СчетКасса"),
            { name: "Контрагент", toType: "Catalog_Контрагенты", collection: false },
          ],
        },
      },
    });
    return f;
  }
  const preview = async (f: ReturnType<typeof setup>, args: Record<string, unknown>) => {
    const res = await f.call(tool, args);
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    return res.structuredContent as {
      operationId: string;
      payload: Record<string, unknown>;
      notes: unknown;
    };
  };
  it("чужой образец: счёт пуст и предупреждение на месте", async () => {
    const f = setup(postedSample());
    const card = await preview(f, {
      entitySet: RKO,
      date: "2026-10-20",
      fields: {
        Организация_Key: ORG,
        Контрагент: BUYER,
        Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
        ВидОперации: "ОплатаПоставщику",
      },
      sampleRef: id(500),
    });
    expect(card.payload["СчетКасса_Key"] ?? null).toBeNull();
    const notes = JSON.stringify(card.notes);
    expect(notes).toMatch(/СчетКасса_Key/);
    expect(notes).toMatch(/не подставлены/);
  });
  it("свой образец: счёт заполнен, предупреждения о пустом нет", async () => {
    const f = setup(postedSample({ ВидОперации: "ОплатаПоставщику" }));
    const card = await preview(f, {
      entitySet: RKO,
      date: "2026-10-20",
      fields: {
        Организация_Key: ORG,
        Контрагент: BUYER,
        Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
        ВидОперации: "ОплатаПоставщику",
      },
      sampleRef: id(500),
    });
    expect(card.payload["СчетКасса_Key"]).toBe(CASH);
    expect(JSON.stringify(card.notes)).not.toMatch(/Не заполнены счета расчётов/);
  });
});
