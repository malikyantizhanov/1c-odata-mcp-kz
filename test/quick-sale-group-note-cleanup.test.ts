import { describe, expect, it } from "vitest";
import {
  BUYER,
  CONTRACT,
  KZT,
  ORG,
  UNIT,
  VAT_NONE,
  baseStore,
  fake1C,
  id,
  type Row,
  type Store,
} from "./support/fake-1c.js";

/**
 * Противоречие подсказок после групповой подстановки счетов (синтетика, без реальных данных).
 * fillFromSample оставляет «номенклатура не совпала ни с одной строкой образца», а затем
 * согласованный профиль группы успешно подставляет счета. Опровергнутое предупреждение
 * снимается точечно — только для строк с удавшейся проверенной подстановкой.
 * Настоящие предупреждения (нет профиля, один чужой пример) сохраняются.
 */

const SALE_SET = "Document_РеализацияТоваровУслуг";
const INVOICE = id(230);
const GROUP = id(232);
const NEW_SVC = id(234);
const OTHER_SVC1 = id(235);
const OTHER_SVC2 = id(236);
const ACC_BU = id(240);
const ACC_NU = id(241);
const USER = id(250);

const STALE = "номенклатура не совпала ни с одной строкой образца";

const svcRow = (nom: string, sum: number): Row => ({
  LineNumber: 1,
  Номенклатура_Key: nom,
  Содержание: `Услуга ${nom.slice(-4)}`,
  Количество: 1,
  Цена: sum,
  Сумма: sum,
  СтавкаНДС_Key: VAT_NONE,
  СуммаНДС: 0,
});

const postedSale = (ref: string, num: string, svcNom: string): Row => ({
  Ref_Key: ref,
  Number: num,
  Date: "2026-09-10T12:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CONTRACT,
  ВалютаДокумента_Key: KZT,
  ВидОперации: "Услуги",
  УчитыватьНДС: false,
  СуммаВключаетНДС: true,
  СуммаДокумента: 1000,
  Услуги: [
    {
      ...svcRow(svcNom, 1000),
      СчетДоходовБУ_Key: ACC_BU,
      СчетДоходовНУ_Key: ACC_NU,
      СубконтоДоходовБУ2: GROUP,
      СубконтоДоходовБУ2_Type: "StandardODATA.Catalog_НоменклатурныеГруппы",
      СубконтоДоходовНУ2: svcNom,
      СубконтоДоходовНУ2_Type: "StandardODATA.Catalog_Номенклатура",
    },
  ],
  Товары: [],
});

function noteStore(single: boolean): Store {
  const store = baseStore();
  store["Catalog_НоменклатурныеГруппы"] = [
    { Ref_Key: GROUP, Description: "Группа услуг", DeletionMark: false },
  ];
  store["Catalog_Номенклатура"] = [
    {
      Ref_Key: NEW_SVC,
      Code: "00000000911",
      Description: "Новая услуга группы",
      Услуга: true,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      НоменклатурнаяГруппа_Key: GROUP,
      IsFolder: false,
      DeletionMark: false,
    },
    {
      Ref_Key: OTHER_SVC1,
      Code: "00000000912",
      Description: "Старая услуга 1",
      Услуга: true,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      НоменклатурнаяГруппа_Key: GROUP,
      IsFolder: false,
      DeletionMark: false,
    },
    {
      Ref_Key: OTHER_SVC2,
      Code: "00000000913",
      Description: "Старая услуга 2",
      Услуга: true,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      НоменклатурнаяГруппа_Key: GROUP,
      IsFolder: false,
      DeletionMark: false,
    },
  ];
  store["ChartOfAccounts_Типовой"] = [{ Ref_Key: ACC_BU, Code: "6010", DeletionMark: false }];
  store["ChartOfAccounts_Налоговый"] = [{ Ref_Key: ACC_NU, Code: "6010Н", DeletionMark: false }];
  store["Catalog_Пользователи"] = [{ Ref_Key: USER, Description: "Тестовый пользователь" }];
  store["Document_СчетНаОплатуПокупателю"] = [
    {
      Ref_Key: INVOICE,
      Number: "00000000077",
      Date: "2026-10-08T12:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      ВалютаДокумента_Key: KZT,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: 1,
      Ответственный_Key: USER,
      УчитыватьНДС: false,
      СуммаВключаетНДС: true,
      СуммаДокумента: 500,
      Услуги: [svcRow(NEW_SVC, 500)],
      Товары: [],
      ОС: [],
    },
  ];
  const acts = [
    postedSale(id(270), "00000000051", OTHER_SVC1),
    postedSale(id(271), "00000000052", OTHER_SVC2),
  ];
  store[SALE_SET] = single ? acts.slice(0, 1) : acts;
  return store;
}

async function withSaleMeta(f: ReturnType<typeof fake1C>) {
  const meta = await f.conn.getMetadata();
  const entities = meta.entities as Map<string, unknown>;
  const p = (name: string, type = "Edm.String") => ({ name, type });
  entities.set(SALE_SET, {
    entitySet: SALE_SET,
    properties: [
      ...["Ref_Key", "Number", "Date", "Posted", "DeletionMark", "Организация_Key", "СуммаДокумента"].map(
        (n) => p(n),
      ),
      p("ВалютаДокумента_Key", "Edm.Guid"),
      p("ВидОперации"),
      p("УчитыватьНДС", "Edm.Boolean"),
      p("СуммаВключаетНДС", "Edm.Boolean"),
      p("УчитыватьКПН", "Edm.Boolean"),
      p("Услуги", `Collection(StandardODATA.${SALE_SET}_Услуги_RowType)`),
      p("Товары", `Collection(StandardODATA.${SALE_SET}_Товары_RowType)`),
    ],
    navigations: [],
  });
  entities.set(`${SALE_SET}_Услуги`, {
    properties: [
      "Номенклатура_Key",
      "СчетДоходовБУ_Key",
      "СчетДоходовНУ_Key",
      "СубконтоДоходовБУ2",
      "СубконтоДоходовБУ2_Type",
      "СубконтоДоходовНУ2",
      "СубконтоДоходовНУ2_Type",
      "ВидУчетаНУ_Key",
    ].map((n) => p(n)),
    navigations: [
      { name: "СчетДоходовБУ", toType: "StandardODATA.ChartOfAccounts_Типовой", collection: false },
      { name: "СчетДоходовНУ", toType: "StandardODATA.ChartOfAccounts_Налоговый", collection: false },
    ],
  });
  entities.set(`${SALE_SET}_Товары`, {
    properties: ["Номенклатура_Key", "СчетУчетаБУ_Key"].map((n) => p(n)),
    navigations: [
      { name: "СчетУчетаБУ", toType: "StandardODATA.ChartOfAccounts_Типовой", collection: false },
    ],
  });
  return f;
}

const sc = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const GUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe("quick_sale: опровергнутое предупреждение fillFromSample снимается точечно", () => {
  it("успешная групповая подстановка убирает «не совпала», источник — без GUID", async () => {
    const f = await withSaleMeta(fake1C({ store: noteStore(false) }));
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.ready).toBe(true);
    expect(plan.payload.Услуги[0]).toMatchObject({
      СчетДоходовБУ_Key: ACC_BU,
      СчетДоходовНУ_Key: ACC_NU,
    });
    // Опровергнутое предупреждение ушло именно для этой строки.
    expect(plan.notes.join("\n")).not.toContain(STALE);
    // Откуда настройки — понятно из filledFrom: номера и даты проведённых актов, без GUID.
    const filled = plan.filledFrom.join(" ");
    expect(filled).toMatch(/согласованный профиль группы из 2 проведённых актов/);
    expect(GUID_RE.test(filled)).toBe(false);
    expect(f.posts).toEqual([]);
  });

  it("без профиля предупреждение сохраняется: один чужой пример — не образец", async () => {
    const f = await withSaleMeta(fake1C({ store: noteStore(true) }));
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.payload.Услуги[0].СчетДоходовБУ_Key).toBeUndefined();
    expect(plan.payload.Услуги[0].СчетДоходовНУ_Key).toBeUndefined();
    // Настоящее предупреждение на месте: счета не подставлены и причина названа.
    expect(plan.notes.join("\n")).toContain(STALE);
    expect(f.posts).toEqual([]);
  });
});
