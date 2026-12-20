import { describe, expect, it } from "vitest";
import {
  GROUP_PROFILE_MIN_DOCS,
  pickExactServiceSample,
  selectGroupServiceProfile,
  type GroupCandidateDoc,
} from "../src/tools/quick-sale.js";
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
 * Групповой профиль услуг реализации (синтетика, без реальных данных).
 * Проверяет: точная номенклатура не теряется за последней чужой строкой,
 * а для новой услуги в той же группе применяется только согласованный профиль
 * из нескольких проведённых актов (валюта/операция/НДС/группа), с привязкой
 * аналитики к текущей номенклатуре и её группе. Preview + тело POST через fake-1c.
 */

const INVOICE = id(130);
const SALE_SET = "Document_РеализацияТоваровУслуг";
const GROUP = id(152);
const OTHER_GROUP = id(153);
const NEW_SVC = id(154);
const EXACT_SVC = id(155);
const FOREIGN_SVC = id(156);
const OTHER_SVC1 = id(157);
const OTHER_SVC2 = id(158);
const ACC_BU = id(160);
const ACC_NU = id(161);
const ACC_BU_ALT = id(162);
const ACC_NU_ALT = id(163);
const USER = id(150);

const svcRow = (nom: string, sum: number, extra: Row = {}): Row => ({
  LineNumber: 1,
  Номенклатура_Key: nom,
  Содержание: `Услуга ${nom.slice(-4)}`,
  Количество: 1,
  Цена: sum,
  Сумма: sum,
  СтавкаНДС_Key: VAT_NONE,
  СуммаНДС: 0,
  ...extra,
});

const postedSale = (ref: string, num: string, svcNom: string, extraRow: Row = {}): Row => ({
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
  УчитыватьКПН: true,
  Услуги: [
    {
      ...svcRow(svcNom, 1000),
      СчетДоходовБУ_Key: ACC_BU,
      СчетДоходовНУ_Key: ACC_NU,
      СубконтоДоходовБУ2: GROUP,
      СубконтоДоходовБУ2_Type: "StandardODATA.Catalog_НоменклатурныеГруппы",
      СубконтоДоходовНУ2: svcNom,
      СубконтоДоходовНУ2_Type: "StandardODATA.Catalog_Номенклатура",
      ...extraRow,
    },
  ],
  Товары: [],
});

function profileStore(opts: { conflict?: boolean; single?: boolean; deletedAcc?: boolean } = {}): Store {
  const store = baseStore();
  store["Catalog_НоменклатурныеГруппы"] = [
    { Ref_Key: GROUP, Description: "Группа услуг", DeletionMark: false },
    { Ref_Key: OTHER_GROUP, Description: "Чужая группа", DeletionMark: false },
  ];
  store["Catalog_Номенклатура"] = [
    {
      Ref_Key: NEW_SVC,
      Code: "00000000901",
      Description: "Новая услуга группы",
      Услуга: true,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      НоменклатурнаяГруппа_Key: GROUP,
      IsFolder: false,
      DeletionMark: false,
    },
    {
      Ref_Key: OTHER_SVC1,
      Code: "00000000902",
      Description: "Старая услуга 1",
      Услуга: true,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      НоменклатурнаяГруппа_Key: GROUP,
      IsFolder: false,
      DeletionMark: false,
    },
    {
      Ref_Key: OTHER_SVC2,
      Code: "00000000903",
      Description: "Старая услуга 2",
      Услуга: true,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      НоменклатурнаяГруппа_Key: GROUP,
      IsFolder: false,
      DeletionMark: false,
    },
  ];
  store["ChartOfAccounts_Типовой"] = [
    { Ref_Key: ACC_BU, Code: "6010", DeletionMark: opts.deletedAcc ? true : false },
  ];
  store["ChartOfAccounts_Налоговый"] = [{ Ref_Key: ACC_NU, Code: "6010Н", DeletionMark: false }];
  if (opts.conflict) {
    store["ChartOfAccounts_Типовой"]!.push({ Ref_Key: ACC_BU_ALT, Code: "6020", DeletionMark: false });
    store["ChartOfAccounts_Налоговый"]!.push({ Ref_Key: ACC_NU_ALT, Code: "6020Н", DeletionMark: false });
  }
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
  const first = postedSale(id(170), "00000000051", OTHER_SVC1);
  const secondExtra: Row = opts.conflict
    ? { СчетДоходовБУ_Key: ACC_BU_ALT, СчетДоходовНУ_Key: ACC_NU_ALT }
    : {};
  const second = postedSale(id(171), "00000000052", OTHER_SVC2, secondExtra);
  store[SALE_SET] = opts.single ? [first] : [first, second];
  return store;
}

async function withRichMeta(f: ReturnType<typeof fake1C>) {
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
      p("ДатаНачалаОтчетногоПериода", "Edm.DateTime"),
      p("ДатаОкончанияОтчетногоПериода", "Edm.DateTime"),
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

const make = async (store: Store) => withRichMeta(fake1C({ store }));
const sc = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const errText = (r: { content?: unknown }) => JSON.stringify(r.content);

const docOf = (nom: string, bu: string, nu: string, group: string): GroupCandidateDoc => ({
  ref: `doc-${nom.slice(-4)}`,
  number: "1",
  date: "2026-09-10",
  orgRef: ORG,
  currencyRef: KZT,
  operation: "Услуги",
  vat: false,
  vatIncl: true,
  posted: true,
  rows: [
    {
      Номенклатура_Key: nom,
      СчетДоходовБУ_Key: bu,
      СчетДоходовНУ_Key: nu,
      СубконтоДоходовБУ2: group,
      СубконтоДоходовБУ2_Type: "StandardODATA.Catalog_НоменклатурныеГруппы",
      СубконтоДоходовНУ2: nom,
      СубконтоДоходовНУ2_Type: "StandardODATA.Catalog_Номенклатура",
    },
  ],
});

describe("quick_sale: точный образец не теряется за чужой строкой", () => {
  it("предпочитает проведённый документ с нужной номенклатурой, а не последнюю чужую", () => {
    const exact = {
      Ref_Key: "exact",
      DeletionMark: false,
      Организация_Key: ORG,
      Posted: true,
      Услуги: [{ Номенклатура_Key: EXACT_SVC, СчетДоходовБУ_Key: ACC_BU }],
    };
    const foreign = {
      Ref_Key: "foreign",
      DeletionMark: false,
      Организация_Key: ORG,
      Posted: true,
      Услуги: [{ Номенклатура_Key: FOREIGN_SVC, СчетДоходовБУ_Key: ACC_BU }],
    };
    expect(pickExactServiceSample([exact, foreign] as never, ORG, [EXACT_SVC])?.["Ref_Key"]).toBe("exact");
    expect(pickExactServiceSample([foreign, exact] as never, ORG, [EXACT_SVC])?.["Ref_Key"]).toBe("exact");
    expect(pickExactServiceSample([exact, foreign] as never, ORG, [id(999)])?.["Ref_Key"]).toBe("exact");
  });
});

describe("quick_sale: групповой профиль услуг (чистые функции)", () => {
  const groups = new Map([
    [OTHER_SVC1, GROUP],
    [OTHER_SVC2, GROUP],
    [NEW_SVC, GROUP],
  ]);
  const fields = [
    "СчетДоходовБУ_Key",
    "СчетДоходовНУ_Key",
    "СубконтоДоходовБУ2",
    "СубконтоДоходовБУ2_Type",
    "СубконтоДоходовНУ2",
    "СубконтоДоходовНУ2_Type",
  ];
  const base = {
    nomRef: NEW_SVC,
    groupRef: GROUP,
    orgRef: ORG,
    currencyRef: KZT,
    operation: "Услуги",
    vat: false,
    vatIncl: true,
    rowFields: fields,
    candidateGroups: groups,
  };

  it("согласованный профиль двух актов привязывает аналитику к текущей позиции", () => {
    const res = selectGroupServiceProfile({
      ...base,
      candidates: [docOf(OTHER_SVC1, ACC_BU, ACC_NU, GROUP), docOf(OTHER_SVC2, ACC_BU, ACC_NU, GROUP)],
    });
    expect(res.status).toBe("ok");
    expect(GROUP_PROFILE_MIN_DOCS).toBe(2);
    if (res.status !== "ok") return;
    expect(res.values).toMatchObject({ СчетДоходовБУ_Key: ACC_BU, СчетДоходовНУ_Key: ACC_NU });
    expect(res.values["СубконтоДоходовБУ2"]).toBe(GROUP);
    expect(res.values["СубконтоДоходовНУ2"]).toBe(NEW_SVC);
    expect(res.sources).toHaveLength(2);
  });

  it("конфликт счетов — safe-stop с профилями, без значений", () => {
    const res = selectGroupServiceProfile({
      ...base,
      candidates: [
        docOf(OTHER_SVC1, ACC_BU, ACC_NU, GROUP),
        docOf(OTHER_SVC2, ACC_BU_ALT, ACC_NU_ALT, GROUP),
      ],
    });
    expect(res.status).toBe("conflict");
    if (res.status !== "conflict") return;
    expect(res.profiles).toHaveLength(2);
  });

  it("один чужой пример — недостаточно, без переноса", () => {
    const res = selectGroupServiceProfile({
      ...base,
      candidates: [docOf(OTHER_SVC1, ACC_BU, ACC_NU, GROUP)],
    });
    expect(res.status).toBe("insufficient");
  });

  it("чужая валюта/операция/НДС/группа — профиль не применяется", () => {
    const otherGroup = new Map([[OTHER_SVC1, OTHER_GROUP]]);
    const diffCurrency = selectGroupServiceProfile({
      ...base,
      currencyRef: id(777),
      candidates: [docOf(OTHER_SVC1, ACC_BU, ACC_NU, GROUP), docOf(OTHER_SVC2, ACC_BU, ACC_NU, GROUP)],
    });
    expect(diffCurrency.status).toBe("insufficient");
    const diffGroup = selectGroupServiceProfile({
      ...base,
      candidates: [docOf(OTHER_SVC1, ACC_BU, ACC_NU, GROUP), docOf(OTHER_SVC2, ACC_BU, ACC_NU, GROUP)],
      candidateGroups: otherGroup,
    });
    expect(diffGroup.status).toBe("insufficient");
  });
});

describe("quick_sale: preview и POST через fake-1c", () => {
  it("точная номенклатура заполняется из проведённого образца несмотря на последнюю чужую", async () => {
    const store = profileStore();
    store["Catalog_Номенклатура"]!.push({
      Ref_Key: EXACT_SVC,
      Code: "00000000904",
      Description: "Точная услуга",
      Услуга: true,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      НоменклатурнаяГруппа_Key: GROUP,
      IsFolder: false,
      DeletionMark: false,
    });
    store["Catalog_Номенклатура"]!.push({
      Ref_Key: FOREIGN_SVC,
      Code: "00000000905",
      Description: "Чужая услуга",
      Услуга: true,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      НоменклатурнаяГруппа_Key: GROUP,
      IsFolder: false,
      DeletionMark: false,
    });
    // Старый проведённый акт с точной номенклатурой.
    store[SALE_SET]!.unshift(postedSale(id(169), "00000000050", EXACT_SVC));
    // Последний акт — чужая номенклатура (не должен затенять точный).
    store[SALE_SET]!.push(postedSale(id(172), "00000000053", FOREIGN_SVC));
    // Счёт-основание — на точную услугу.
    store["Document_СчетНаОплатуПокупателю"] = [
      {
        Ref_Key: INVOICE,
        Number: "00000000078",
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
        СуммаДокумента: 700,
        Услуги: [svcRow(EXACT_SVC, 700)],
        Товары: [],
        ОС: [],
      },
    ];
    const f = await make(store);
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, errText(preview)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.ready).toBe(true);
    expect(plan.lines[0]).toMatchObject({ nomenclatureRef: EXACT_SVC, sum: 700 });
    const payload = plan.payload.Услуги[0];
    expect(payload).toMatchObject({ СчетДоходовБУ_Key: ACC_BU, СчетДоходовНУ_Key: ACC_NU });
    const done = await f.call("write.sales.quick_sale", {
      basis: INVOICE,
      date: "2026-10-08",
      confirm: true,
      operationId: plan.operationId,
    });
    expect(done.isError, errText(done)).toBeFalsy();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.body.Услуги[0]).toMatchObject({
      Номенклатура_Key: EXACT_SVC,
      СчетДоходовБУ_Key: ACC_BU,
      СчетДоходовНУ_Key: ACC_NU,
    });
  });

  it("новая услуга в той же группе: preview и POST несут согласованный профиль с привязкой", async () => {
    const f = await make(profileStore());
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, errText(preview)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.ready).toBe(true);
    const payload = plan.payload.Услуги[0];
    expect(payload).toMatchObject({
      Номенклатура_Key: NEW_SVC,
      СчетДоходовБУ_Key: ACC_BU,
      СчетДоходовНУ_Key: ACC_NU,
      СубконтоДоходовБУ2: GROUP,
      СубконтоДоходовНУ2: NEW_SVC,
    });
    expect(plan.filledFrom.join(" ")).toMatch(/согласованный профиль группы из 2 проведённых актов/);
    const done = await f.call("write.sales.quick_sale", {
      basis: INVOICE,
      date: "2026-10-08",
      confirm: true,
      operationId: plan.operationId,
    });
    expect(done.isError, errText(done)).toBeFalsy();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.body.Услуги[0]).toMatchObject({
      Номенклатура_Key: NEW_SVC,
      СчетДоходовБУ_Key: ACC_BU,
      СчетДоходовНУ_Key: ACC_NU,
      СубконтоДоходовБУ2: GROUP,
      СубконтоДоходовНУ2: NEW_SVC,
    });
    expect(f.posts[0]!.body.Услуги[0].LineNumber).toBe(1);
  });

  it("конфликт профилей — безопасная остановка с выбором, без лишних записей", async () => {
    const f = await make(profileStore({ conflict: true }));
    const preview = await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" });
    expect(preview.isError, errText(preview)).toBeFalsy();
    const plan = sc(preview);
    expect(plan.ready).toBe(false);
    expect(plan.choices.length).toBeGreaterThan(0);
    expect(plan.choices.some((c: Row) => String(c["field"]).includes("services[0].accounts"))).toBe(true);
    expect(f.posts).toEqual([]);
  });

  it("один чужой пример и удалённый счёт — без переноса, только предпросмотр", async () => {
    const single = await make(profileStore({ single: true }));
    const one = sc(await single.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" }));
    expect(one.ready).toBe(true);
    expect(one.payload.Услуги[0].СчетДоходовБУ_Key).toBeUndefined();
    expect(single.posts).toEqual([]);

    const deleted = await make(profileStore({ deletedAcc: true }));
    const two = sc(await deleted.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" }));
    expect(two.payload.Услуги[0].СчетДоходовБУ_Key).toBeUndefined();
    expect(deleted.posts).toEqual([]);
  });

  it("порядок и ссылки строк счёта сохраняются", async () => {
    const store = profileStore();
    const secondNew = id(159);
    store["Catalog_Номенклатура"]!.push({
      Ref_Key: secondNew,
      Code: "00000000906",
      Description: "Вторая новая услуга",
      Услуга: true,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      НоменклатурнаяГруппа_Key: GROUP,
      IsFolder: false,
      DeletionMark: false,
    });
    store["Document_СчетНаОплатуПокупателю"]![0]!.Услуги = [
      { ...svcRow(NEW_SVC, 300), LineNumber: 2 },
      { ...svcRow(secondNew, 200), LineNumber: 1 },
    ];
    store["Document_СчетНаОплатуПокупателю"]![0]!.СуммаДокумента = 500;
    const f = await make(store);
    const plan = sc(await f.call("write.sales.quick_sale", { basis: INVOICE, date: "2026-10-08" }));
    expect(plan.lines.map((l: Row) => l.nomenclatureRef)).toEqual([secondNew, NEW_SVC]);
    expect(plan.payload.Услуги.map((r: Row) => r["Номенклатура_Key"])).toEqual([secondNew, NEW_SVC]);
    expect(plan.payload.Услуги.map((r: Row) => r["LineNumber"])).toEqual([1, 2]);
  });
});
