import { describe, expect, it } from "vitest";
import { selectGroupServiceProfile, type GroupCandidateDoc } from "../src/tools/quick-sale.js";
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
 * Безопасность группового профиля услуг: fail-closed проверки активности,
 * отсев помеченных/непроверенных образцов, защита явных настроек строк,
 * построчные настройки без переноса чужой номенклатуры и рабочие подсказки.
 * Всё синтетика, без реальных данных.
 */

const SALE_SET = "Document_РеализацияТоваровУслуг";
const GROUP = id(252);
const NEW_SVC = id(254);
const EXACT_A = id(255);
const EXACT_B = id(256);
const OTHER_SVC1 = id(257);
const OTHER_SVC2 = id(258);
const ACC_BU = id(260);
const ACC_NU = id(261);
const ACC_BU_ALT = id(262);
const ACC_NU_ALT = id(263);
const USER = id(250);
const INVOICE = id(230);

const svcRow = (nom: string, bu: string, nu: string, extra: Row = {}): Row => ({
  LineNumber: 1,
  Номенклатура_Key: nom,
  Содержание: `Услуга ${nom.slice(-4)}`,
  Количество: 1,
  Цена: 1000,
  Сумма: 1000,
  СтавкаНДС_Key: VAT_NONE,
  СуммаНДС: 0,
  СчетДоходовБУ_Key: bu,
  СчетДоходовНУ_Key: nu,
  СубконтоДоходовБУ2: GROUP,
  СубконтоДоходовБУ2_Type: "StandardODATA.Catalog_НоменклатурныеГруппы",
  СубконтоДоходовНУ2: nom,
  СубконтоДоходовНУ2_Type: "StandardODATA.Catalog_Номенклатура",
  ...extra,
});

const postedSale = (ref: string, num: string, rows: Row[]): Row => ({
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
  СуммаДокумента: 1000 * rows.length,
  Услуги: rows,
  Товары: [],
});

const invoiceOn = (noms: string[]): Row => ({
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
  СуммаДокумента: 500 * noms.length,
  Услуги: noms.map((nom, i) => ({
    LineNumber: i + 1,
    Номенклатура_Key: nom,
    Содержание: `Услуга ${nom.slice(-4)}`,
    Количество: 1,
    Цена: 500,
    Сумма: 500,
    СтавкаНДС_Key: VAT_NONE,
    СуммаНДС: 0,
  })),
  Товары: [],
  ОС: [],
});

function profileStore(): Store {
  const store = baseStore();
  store["Catalog_НоменклатурныеГруппы"] = [
    { Ref_Key: GROUP, Description: "Группа услуг", DeletionMark: false },
  ];
  const nom = (ref: string, code: string, name: string, extra: Row = {}): Row => ({
    Ref_Key: ref,
    Code: code,
    Description: name,
    Услуга: true,
    БазоваяЕдиницаИзмерения_Key: UNIT,
    НоменклатурнаяГруппа_Key: GROUP,
    IsFolder: false,
    DeletionMark: false,
    ...extra,
  });
  store["Catalog_Номенклатура"] = [
    nom(NEW_SVC, "00000000901", "Новая услуга группы"),
    nom(EXACT_A, "00000000904", "Точная услуга А"),
    nom(EXACT_B, "00000000905", "Точная услуга Б"),
    nom(OTHER_SVC1, "00000000902", "Старая услуга 1"),
    nom(OTHER_SVC2, "00000000903", "Старая услуга 2"),
  ];
  store["ChartOfAccounts_Типовой"] = [
    { Ref_Key: ACC_BU, Code: "6010", DeletionMark: false },
    { Ref_Key: ACC_BU_ALT, Code: "6020", DeletionMark: false },
  ];
  store["ChartOfAccounts_Налоговый"] = [
    { Ref_Key: ACC_NU, Code: "6010Н", DeletionMark: false },
    { Ref_Key: ACC_NU_ALT, Code: "6020Н", DeletionMark: false },
  ];
  store["Catalog_Пользователи"] = [{ Ref_Key: USER, Description: "Тестовый пользователь" }];
  store["Document_СчетНаОплатуПокупателю"] = [invoiceOn([NEW_SVC])];
  store[SALE_SET] = [
    postedSale(id(270), "00000000051", [svcRow(OTHER_SVC1, ACC_BU, ACC_NU)]),
    postedSale(id(271), "00000000052", [svcRow(OTHER_SVC2, ACC_BU, ACC_NU)]),
  ];
  return store;
}

async function withMeta(f: ReturnType<typeof fake1C>, serviceNavigations: boolean) {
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
    // Вариант реальных метаданных: в навигации RowType счетов может не быть,
    // а планы счетов ChartOfAccounts_* опубликованы как EntityType.
    navigations: serviceNavigations
      ? [
          { name: "СчетДоходовБУ", toType: "StandardODATA.ChartOfAccounts_Типовой", collection: false },
          { name: "СчетДоходовНУ", toType: "StandardODATA.ChartOfAccounts_Налоговый", collection: false },
        ]
      : [],
  });
  entities.set(`${SALE_SET}_Товары`, {
    properties: ["Номенклатура_Key", "СчетУчетаБУ_Key"].map((n) => p(n)),
    navigations: [],
  });
  if (!serviceNavigations) {
    entities.set("ChartOfAccounts_Типовой", { properties: [p("Ref_Key"), p("DeletionMark")] });
    entities.set("ChartOfAccounts_Налоговый", { properties: [p("Ref_Key"), p("DeletionMark")] });
  }
  return f;
}

const make = async (store: Store, navs = true) => withMeta(fake1C({ store }), navs);
const sc = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const errText = (r: { content?: unknown }) => JSON.stringify(r.content);

const docOf = (nom: string, bu: string, nu: string, posted = true): GroupCandidateDoc => ({
  ref: `doc-${nom.slice(-4)}`,
  number: "1",
  date: "2026-09-10",
  orgRef: ORG,
  currencyRef: KZT,
  operation: "Услуги",
  vat: false,
  vatIncl: true,
  posted,
  rows: [svcRow(nom, bu, nu)],
});

const baseArgs = (groups: Map<string, string>) => ({
  nomRef: NEW_SVC,
  groupRef: GROUP,
  orgRef: ORG,
  currencyRef: KZT,
  operation: "Услуги",
  vat: false,
  vatIncl: true,
  rowFields: [
    "СчетДоходовБУ_Key",
    "СчетДоходовНУ_Key",
    "СубконтоДоходовБУ2",
    "СубконтоДоходовБУ2_Type",
    "СубконтоДоходовНУ2",
    "СубконтоДоходовНУ2_Type",
    "ВидУчетаНУ_Key",
  ],
  candidateGroups: groups,
});

describe("quick_sale: чистая функция профиля — строгость и расхождения", () => {
  const groups = new Map([
    [OTHER_SVC1, GROUP],
    [OTHER_SVC2, GROUP],
    [NEW_SVC, GROUP],
  ]);

  it("расхождение персональной аналитики видно в diverged, счета — согласованные", () => {
    const a = { ...docOf(OTHER_SVC1, ACC_BU, ACC_NU) };
    const b = { ...docOf(OTHER_SVC2, ACC_BU, ACC_NU) };
    (a.rows[0] as Row)["ВидУчетаНУ_Key"] = id(301);
    (b.rows[0] as Row)["ВидУчетаНУ_Key"] = id(302);
    const res = selectGroupServiceProfile({ ...baseArgs(groups), candidates: [a, b] });
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    expect(res.values).toMatchObject({ СчетДоходовБУ_Key: ACC_BU, СчетДоходовНУ_Key: ACC_NU });
    expect(res.diverged).toContain("ВидУчетаНУ_Key");
  });

  it("непроведённые акты — не образцы", () => {
    const res = selectGroupServiceProfile({
      ...baseArgs(groups),
      candidates: [docOf(OTHER_SVC1, ACC_BU, ACC_NU, false), docOf(OTHER_SVC2, ACC_BU, ACC_NU, false)],
    });
    expect(res.status).toBe("insufficient");
  });
});

describe("quick_sale: fail-closed проверки активности в плане", () => {
  it("помеченная на удаление номенклатура образца исключается — профиля нет", async () => {
    const store = profileStore();
    const card = store["Catalog_Номенклатура"]!.find((r) => r["Ref_Key"] === OTHER_SVC2)!;
    card["DeletionMark"] = true;
    const f = await make(store);
    const plan = sc(await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" }));
    expect(plan.payload.Услуги[0].СчетДоходовБУ_Key).toBeUndefined();
    expect(plan.payload.Услуги[0].СчетДоходовНУ_Key).toBeUndefined();
    expect(f.posts).toEqual([]);
  });

  it("счёт образца без карточки в плане счетов — не подтверждён, переноса нет", async () => {
    const store = profileStore();
    store[SALE_SET]![1] = postedSale(id(271), "00000000052", [svcRow(OTHER_SVC2, id(299), ACC_NU)]);
    const f = await make(store);
    const plan = sc(await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" }));
    expect(plan.payload.Услуги[0].СчетДоходовБУ_Key).toBeUndefined();
    expect(plan.notes.join(" ")).toMatch(/согласованного профиля|не заполнены/);
    expect(f.posts).toEqual([]);
  });

  it("ошибка чтения планов счетов — согласия нет, переноса нет", async () => {
    const f = await make(profileStore());
    f.failGetOn((path: string) =>
      path.startsWith("ChartOfAccounts_") ? new Error("Неожиданный ответ OData (500)") : undefined,
    );
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, errText(preview)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.payload.Услуги[0].СчетДоходовБУ_Key).toBeUndefined();
    expect(f.posts).toEqual([]);
  });

  it("счета без навигаций RowType, но с опубликованными планами счетов — профиль работает", async () => {
    const f = await make(profileStore(), false);
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, errText(preview)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.ready).toBe(true);
    expect(plan.payload.Услуги[0]).toMatchObject({
      СчетДоходовБУ_Key: ACC_BU,
      СчетДоходовНУ_Key: ACC_NU,
      СубконтоДоходовБУ2: GROUP,
      СубконтоДоходовНУ2: NEW_SVC,
    });
    expect(f.posts).toEqual([]);
  });

  it("удалённая группа — профиль не применяется", async () => {
    const store = profileStore();
    store["Catalog_НоменклатурныеГруппы"]![0]!["DeletionMark"] = true;
    const f = await make(store);
    const plan = sc(await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" }));
    expect(plan.payload.Услуги[0].СчетДоходовБУ_Key).toBeUndefined();
    expect(f.posts).toEqual([]);
  });
});

describe("quick_sale: построчность, явные настройки и подсказки", () => {
  it("точная услуга из своего акта не перезаписывается групповым профилем", async () => {
    const store = profileStore();
    store["Document_СчетНаОплатуПокупателю"] = [invoiceOn([EXACT_A])];
    store[SALE_SET]!.unshift(postedSale(id(269), "00000000050", [svcRow(EXACT_A, ACC_BU_ALT, ACC_NU_ALT)]));
    const f = await make(store);
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, errText(preview)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.ready).toBe(true);
    expect(plan.payload.Услуги[0]).toMatchObject({
      Номенклатура_Key: EXACT_A,
      СчетДоходовБУ_Key: ACC_BU_ALT,
      СчетДоходовНУ_Key: ACC_NU_ALT,
      СубконтоДоходовНУ2: EXACT_A,
    });
    expect(f.posts).toEqual([]);
  });

  it("две точные услуги из разных актов получают свои настройки отдельно", async () => {
    const store = profileStore();
    store["Document_СчетНаОплатуПокупателю"] = [invoiceOn([EXACT_A, EXACT_B])];
    store[SALE_SET] = [
      postedSale(id(269), "00000000050", [{ ...svcRow(EXACT_A, ACC_BU, ACC_NU), LineNumber: 1 }]),
      postedSale(id(272), "00000000054", [{ ...svcRow(EXACT_B, ACC_BU_ALT, ACC_NU_ALT), LineNumber: 1 }]),
    ];
    const f = await make(store);
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, errText(preview)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.ready).toBe(true);
    const rows = plan.payload.Услуги as Row[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ Номенклатура_Key: EXACT_A, СчетДоходовБУ_Key: ACC_BU });
    expect(rows[1]).toMatchObject({ Номенклатура_Key: EXACT_B, СчетДоходовБУ_Key: ACC_BU_ALT });
    expect(rows[0]!["СубконтоДоходовНУ2"]).toBe(EXACT_A);
    expect(rows[1]!["СубконтоДоходовНУ2"]).toBe(EXACT_B);
    expect(f.posts).toEqual([]);
  });

  it("конфликт даёт рабочие варианты без несуществующей команды выбора", async () => {
    const store = profileStore();
    store[SALE_SET]![1] = postedSale(id(271), "00000000052", [svcRow(OTHER_SVC2, ACC_BU_ALT, ACC_NU_ALT)]);
    const f = await make(store);
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, errText(preview)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.ready).toBe(false);
    const choice = (plan.choices as Row[]).find((c) => String(c["field"]).includes("services[0].accounts"));
    expect(choice).toBeDefined();
    const howTo = String(choice!["howTo"] ?? "");
    expect(howTo).not.toMatch(/profile 1\/2|выберите profile/i);
    expect(howTo).toMatch(/1С/);
    expect(JSON.stringify(choice)).toMatch(/провед/);
    expect(f.posts).toEqual([]);
  });
});
