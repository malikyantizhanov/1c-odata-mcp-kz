import { describe, expect, it } from "vitest";
import { fillFromSample } from "../src/tools/kz-flow.js";
import type { EntityMeta } from "../src/types/odata.js";

/**
 * Безопасность наследования настроек учёта из образца (синтетика).
 * Риск: аналитика НУ/БУ чужой услуги подставлялась из первой строки
 * образца при несовпадении номенклатуры (sampleRef без построчного выбора).
 */

const prop = (name: string, type = "Edm.String") => ({ name, type, nullable: true });
const nav = (name: string, toType = "ChartOfAccounts_Типовой") => ({ name, toType, collection: false });

const DOC = "Document_ПоступлениеТоваровУслуг";
const SERVICES = `${DOC}_Услуги`;

const rowProps = () => [
  prop("Номенклатура_Key", "Edm.Guid"),
  prop("СчетЗатратБУ_Key", "Edm.Guid"),
  prop("СчетЗатратНУ_Key", "Edm.Guid"),
  prop("СубконтоЗатратБУ1"),
  prop("СубконтоЗатратБУ1_Type"),
  prop("ВидУчетаНУ_Key", "Edm.Guid"),
  prop("НДСВидОперации", "Edm.String"),
];
const rowNavs = () => [nav("СчетЗатратБУ"), nav("СчетЗатратНУ", "ChartOfAccounts_Налоговый")];

const docEm = (tables: string[]) =>
  ({
    entitySet: DOC,
    entityType: DOC,
    class: "document",
    shortName: DOC,
    keys: ["Ref_Key"],
    properties: tables.map((t) => ({
      name: t,
      type: `Collection(StandardODATA.${DOC}_${t}_RowType)`,
      nullable: true,
    })),
    navigations: [],
  }) as unknown as EntityMeta;

const rowEm = () =>
  ({
    entitySet: SERVICES,
    entityType: SERVICES,
    class: "row",
    shortName: SERVICES,
    keys: [],
    properties: rowProps(),
    navigations: rowNavs(),
  }) as unknown as EntityMeta;

const entities = (tables: string[]) => {
  const m = new Map<string, EntityMeta>([[DOC, docEm(tables)]]);
  for (const t of tables) m.set(`${DOC}_${t}`, rowEm());
  return m;
};

// Синтетические GUID: никакие реальные клиенты, номера и суммы не используются.
const SVC_A = "11111111-1111-1111-1111-111111111111";
const SVC_B = "22222222-2222-2222-2222-222222222222";
const ACC_BU = "33333333-3333-3333-3333-333333333333";
const ACC_BU2 = "44444444-4444-4444-4444-444444444444";
const ACC_NU = "55555555-5555-5555-5555-555555555555";
const ARTICLE = "66666666-6666-6666-6666-666666666666";
const NU = "77777777-7777-7777-7777-777777777777";

const sampleRowA = () => ({
  Номенклатура_Key: SVC_A,
  СчетЗатратБУ_Key: ACC_BU,
  СчетЗатратНУ_Key: ACC_NU,
  СубконтоЗатратБУ1: ARTICLE,
  СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
  ВидУчетаНУ_Key: NU,
  НДСВидОперации: "НДС",
});

describe("наследование из образца: чужая строка и противоречия", () => {
  it("чужая номенклатура: первая строка образца не подставляется, явные данные целы", () => {
    const em = entities(["Услуги"]).get(DOC)!;
    const sample = { Услуги: [sampleRowA()] };
    const payload = {
      Услуги: [{ Номенклатура_Key: SVC_B, СчетЗатратБУ_Key: "mine", Сумма: 100 }],
    };
    const { payload: out, filled } = fillFromSample({ entities: entities(["Услуги"]) }, em, payload, sample);
    const row = (out["Услуги"] as Record<string, unknown>[])[0]!;
    expect(row["СчетЗатратБУ_Key"]).toBe("mine");
    expect(row["СчетЗатратНУ_Key"]).toBeUndefined();
    expect(row["СубконтоЗатратБУ1"]).toBeUndefined();
    expect(row["СубконтоЗатратБУ1_Type"]).toBeUndefined();
    expect(row["ВидУчетаНУ_Key"]).toBeUndefined();
    expect(row["Сумма"]).toBe(100);
    expect(filled.join(" ")).not.toMatch(/Услуги/);
  });

  it("совпавшие строки расходятся: противоречивые поля не подставляются, согласованные — да", () => {
    const em = entities(["Услуги"]).get(DOC)!;
    const sample = {
      Услуги: [
        { ...sampleRowA() },
        {
          ...sampleRowA(),
          СчетЗатратБУ_Key: ACC_BU2,
          СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_Подразделения",
        },
      ],
    };
    const payload = { Услуги: [{ Номенклатура_Key: SVC_A }] };
    const { payload: out } = fillFromSample({ entities: entities(["Услуги"]) }, em, payload, sample);
    const row = (out["Услуги"] as Record<string, unknown>[])[0]!;
    // Согласованные общие поля наследуются.
    expect(row["СчетЗатратНУ_Key"]).toBe(ACC_NU);
    expect(row["ВидУчетаНУ_Key"]).toBe(NU);
    // Противоречивые — нет, включая _Type от той же ссылки.
    expect(row["СчетЗатратБУ_Key"]).toBeUndefined();
    expect(row["СубконтоЗатратБУ1"]).toBeUndefined();
    expect(row["СубконтоЗатратБУ1_Type"]).toBeUndefined();
  });

  it("совпадение не зависит от регистра GUID", () => {
    const em = entities(["Товары"]).get(DOC)!;
    const sample = { Товары: [{ Номенклатура_Key: SVC_A.toUpperCase(), СчетЗатратБУ_Key: ACC_BU }] };
    const payload = { Товары: [{ Номенклатура_Key: SVC_A.toLowerCase() }] };
    const { payload: out } = fillFromSample({ entities: entities(["Товары"]) }, em, payload, sample);
    expect((out["Товары"] as Record<string, unknown>[])[0]!["СчетЗатратБУ_Key"]).toBe(ACC_BU);
  });

  it("строка без идентичности: общее поле наследуется, разное — нет", () => {
    const em = entities(["Товары"]).get(DOC)!;
    const sample = {
      Товары: [
        { Номенклатура_Key: SVC_A, СчетЗатратБУ_Key: ACC_BU, ВидУчетаНУ_Key: NU },
        { Номенклатура_Key: SVC_B, СчетЗатратБУ_Key: ACC_BU2, ВидУчетаНУ_Key: NU },
      ],
    };
    const payload = { Товары: [{ Количество: 1 }] };
    const { payload: out } = fillFromSample({ entities: entities(["Товары"]) }, em, payload, sample);
    const row = (out["Товары"] as Record<string, unknown>[])[0]!;
    expect(row["ВидУчетаНУ_Key"]).toBe(NU);
    expect(row["СчетЗатратБУ_Key"]).toBeUndefined();
  });

  it("явно выбранная построчная строка работает и не смешивается с первой строкой", () => {
    const em = entities(["Услуги"]).get(DOC)!;
    const foreign = {
      Номенклатура_Key: SVC_B,
      СчетЗатратБУ_Key: ACC_BU2,
      СчетЗатратНУ_Key: ACC_NU,
      СубконтоЗатратБУ1: ARTICLE,
      СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
      ВидУчетаНУ_Key: NU,
    };
    const sample = { Услуги: [sampleRowA()] };
    const payload = { Услуги: [{ Номенклатура_Key: SVC_B }] };
    const { payload: out } = fillFromSample(
      { entities: entities(["Услуги"]) },
      em,
      payload,
      sample,
      [foreign],
      [],
    );
    const row = (out["Услуги"] as Record<string, unknown>[])[0]!;
    expect(row).toMatchObject({
      СчетЗатратБУ_Key: ACC_BU2,
      СчетЗатратНУ_Key: ACC_NU,
      СубконтоЗатратБУ1: ARTICLE,
      СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
    });
  });

  it("явный построчный учёт (sampleAccounting) не сбивается образцом", () => {
    const em = entities(["Услуги"]).get(DOC)!;
    const sample = { Услуги: [sampleRowA()] };
    const payload = { Услуги: [{ Номенклатура_Key: SVC_A }] };
    const approved = { СчетЗатратБУ_Key: ACC_BU2 };
    const { payload: out } = fillFromSample(
      { entities: entities(["Услуги"]) },
      em,
      payload,
      sample,
      [undefined],
      [approved],
    );
    const row = (out["Услуги"] as Record<string, unknown>[])[0]!;
    expect(row["СчетЗатратБУ_Key"]).toBe(ACC_BU2);
  });
  it("новая услуга с явными счетами БУ и НУ берёт только общую для этой пары аналитику", () => {
    const em = entities(["Услуги"]).get(DOC)!;
    const payload = {
      Услуги: [{ Номенклатура_Key: SVC_B, СчетЗатратБУ_Key: ACC_BU, СчетЗатратНУ_Key: ACC_NU }],
    };
    const command = (rows: Record<string, unknown>[]) =>
      fillFromSample({ entities: entities(["Услуги"]) }, em, payload, { Услуги: rows }, [undefined]).payload
        .Услуги as Record<string, unknown>[];
    expect(command([sampleRowA()])[0]?.СубконтоЗатратБУ1).toBe(ARTICLE);
    expect(command([{ ...sampleRowA(), СчетЗатратНУ_Key: ACC_BU2 }])[0]?.СубконтоЗатратБУ1).toBeUndefined();
    expect(
      command([sampleRowA(), { ...sampleRowA(), СубконтоЗатратБУ1: ACC_BU2 }])[0]?.СубконтоЗатратБУ1,
    ).toBeUndefined();
  });
});

describe("раздельная проверка настроек документа и строк услуг", () => {
  const meta = entities(["Услуги"]);
  const em = meta.get(DOC)!;
  const org = "88888888-8888-8888-8888-888888888888";
  const sample = {
    Posted: true,
    DeletionMark: false,
    Организация_Key: org,
    ВидОперации: "Услуги",
    ВалютаДокумента_Key: SVC_B,
    Услуги: [sampleRowA()],
  };
  function inherit(over: Record<string, unknown>, item: string | undefined = SVC_A) {
    const { payload, notes } = fillFromSample(
      { entities: meta },
      em,
      {
        Организация_Key: org,
        ВидОперации: "Услуги",
        ВалютаДокумента_Key: ACC_BU2,
        Услуги: [{ Номенклатура_Key: item }],
      },
      { ...sample, ...over },
    );
    return { row: (payload.Услуги as Record<string, unknown>[])[0]!, notes };
  }
  it("проведённая услуга с другой валютой расчётов сохраняет проверенную аналитику строки", () => {
    const got = inherit({});
    expect(got.row.СчетЗатратБУ_Key).toBe(ACC_BU);
    expect(got.row.СубконтоЗатратБУ1).toBe(ARTICLE);
    expect(got.notes.join(" ")).toMatch(/валюта/);
  });
  it.each([{ DeletionMark: true }, { Posted: false }, { Организация_Key: SVC_B }, { ВидОперации: "Товары" }])(
    "отклоняет настройки строки из несовместимого поступления %j",
    (bits) => {
      const got = inherit(bits);
      expect(got.row.СчетЗатратБУ_Key).toBeUndefined();
      expect(got.row.СубконтоЗатратБУ1).toBeUndefined();
    },
  );
  it("другая или пустая номенклатура не получает случайную аналитику при несовместимых валютах", () => {
    for (const key of [SVC_B, ""]) expect(inherit({}, key).row.СчетЗатратБУ_Key).toBeUndefined();
  });
});
