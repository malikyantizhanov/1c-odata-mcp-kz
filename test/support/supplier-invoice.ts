import { BANK_ACC, baseStore, fake1C, id, KZT, ORG, UNIT, type Row, type Store } from "./fake-1c.js";

/**
 * Подставная 1С для счёта на оплату поставщика (write.purchase.create_supplier_invoice, сценарий
 * /v1/workflows/supplier-invoice) по образцу Aru Market (живая проверка 17.12.2026): поставщики «Кселл АО»
 * (БИН 980540002879, «Без договора» вида «С поставщиком»), «СМС-центр ТОО», «Частная компания Ailat AI Ltd.»
 * (договор «№1 от 19.12.2025» и два «Без договора» — «С поставщиком» и «Прочее»), «Magnum Cash&Carry ТОО» (только
 * «Прочее»), «СДЭК Центральная Азия» (два «Прочее»); номенклатура — услуги и товары как в Aru; ставки НДС, валюты с
 * курсом USD, счета организации (СтруктурнаяЕдиница) и счёт поставщика; дата запрета изменения 30.06.2026.
 */

export const SI_TOOL = "write.purchase.create_supplier_invoice";
export const SI = "Document_СчетНаОплатуПоставщика";

export const KCELL = id(601);
export const SMS = id(602);
export const AILAT = id(603);
export const MAGNUM = id(604);
export const CDEK = id(605);
export const TWIN_A = id(606);
export const TWIN_B = id(607);
export const TRADESPACE = id(608);
export const BIRZHA = id(609);
export const BUYER_ONLY = id(610);
export const KCELL_BIN = "980540002879";

export const C_KCELL = id(611);
export const C_KCELL_ATS = id(612);
export const C_SMS = id(613);
export const C_AILAT_1 = id(614);
export const C_AILAT_NONE = id(615);
export const C_AILAT_OTHER = id(616);
export const C_MAGNUM = id(617);
export const C_CDEK_1 = id(618);
export const C_CDEK_2 = id(619);
export const C_TRADE_AST = id(620);
export const C_TRADE_MINI = id(621);
export const C_KCELL_FOREIGN_ORG = id(622);
export const C_TRADE_USD = id(623);
export const C_BUYER_ONLY = id(624);
/** Банк с «Казахстан» в названии: при поиске «Кселл Казахстан» — ниже «Кселл АО» (редкое слово весомее). */
export const HALYK = id(625);

export const N_SMS = id(631);
export const N_DELIVERY = id(632);
export const N_CUP = id(633);
export const N_CREAM_KUNDE = id(634);
export const N_CREAM_BETA = id(635);
export const N_PLATE = id(636);
export const N_LINK_1 = id(637);
export const N_LINK_2 = id(638);
export const N_LAPTOP = id(639);
export const N_RENT = id(640);
/** Товар со ставкой номенклатуры «без НДС». */
export const N_WATER = id(649);

export const VAT16 = id(641);
export const VAT_NONE = id(642);
export const VAT0 = id(643);
export const VAT12 = id(644);
export const USD = id(645);
export const RUB = id(646);
export const ACC_IBAN = id(651);
export const ACC_USD = id(652);
export const ACC_SUPPLIER = id(653);
export const ACC_OTHER = id(654);
export const STORE = id(661);
export const KG = id(662);
export const OLD_INVOICE = id(671);
export const IBAN = "KZ04821LG4ME10000006";

const props = (names: string[]) =>
  names.map((name) => ({
    name,
    type: name === "Date" || name.startsWith("Дата") ? "Edm.DateTime" : "Edm.String",
  }));

/** Метаданные документа как в $metadata Aru Market (.si-ref.md): шапка, «Товары», «Услуги», «ОС». */
export const SI_ENTITIES = {
  [SI]: {
    properties: [
      ...props([
        "Ref_Key",
        "DataVersion",
        "Number",
        "Date",
        "DeletionMark",
        "Posted",
        "Автор_Key",
        "ВалютаДокумента_Key",
        "ДоговорКонтрагента_Key",
        "КодНазначенияПлатежа",
        "Комментарий",
        "Контрагент_Key",
        "КратностьВзаиморасчетов",
        "КурсВзаиморасчетов",
        "Организация_Key",
        "Ответственный_Key",
        "Склад_Key",
        "СтруктурнаяЕдиница",
        "СуммаВключаетНДС",
        "СуммаДокумента",
        "ТипЦен_Key",
        "УчитыватьНДС",
        "СтруктурноеПодразделение_Key",
        "НомерВходящегоДокумента",
        "ДатаВходящегоДокумента",
        "СтруктурнаяЕдиница_Type",
      ]),
      { name: "Товары", type: `Collection(StandardODATA.${SI}_Товары_RowType)` },
      { name: "Услуги", type: `Collection(StandardODATA.${SI}_Услуги_RowType)` },
      { name: "ОС", type: `Collection(StandardODATA.${SI}_ОС_RowType)` },
    ],
    navigations: [
      { name: "Контрагент", toType: "Catalog_Контрагенты", collection: false },
      { name: "ДоговорКонтрагента", toType: "Catalog_ДоговорыКонтрагентов", collection: false },
      { name: "Организация", toType: "Catalog_Организации", collection: false },
      { name: "ВалютаДокумента", toType: "Catalog_Валюты", collection: false },
      { name: "Склад", toType: "Catalog_Склады", collection: false },
    ],
  },
  [`${SI}_Товары`]: {
    properties: props([
      "Ref_Key",
      "LineNumber",
      "Номенклатура_Key",
      "ЕдиницаИзмерения_Key",
      "Цена",
      "Сумма",
      "СтавкаНДС_Key",
      "СуммаНДС",
      "Коэффициент",
      "Количество",
    ]),
    navigations: [
      { name: "Номенклатура", toType: "Catalog_Номенклатура", collection: false },
      { name: "ЕдиницаИзмерения", toType: "Catalog_КлассификаторЕдиницИзмерения", collection: false },
      { name: "СтавкаНДС", toType: "Catalog_СтавкиНДС", collection: false },
    ],
  },
  [`${SI}_Услуги`]: {
    properties: props([
      "Ref_Key",
      "LineNumber",
      "Содержание",
      "Количество",
      "Цена",
      "Сумма",
      "СтавкаНДС_Key",
      "СуммаНДС",
      "Номенклатура_Key",
    ]),
    navigations: [
      { name: "Номенклатура", toType: "Catalog_Номенклатура", collection: false },
      { name: "СтавкаНДС", toType: "Catalog_СтавкиНДС", collection: false },
    ],
  },
  [`${SI}_ОС`]: { properties: props(["Ref_Key", "LineNumber", "ОсновноеСредство_Key", "Сумма"]) },
};

const cp = (ref: string, name: string, bin: string, code: string, extra: Row = {}): Row => ({
  Ref_Key: ref,
  Code: code,
  Description: name,
  НаименованиеПолное: name,
  ИдентификационныйКодЛичности: bin,
  ОсновнойДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
  IsFolder: false,
  DeletionMark: false,
  ...extra,
});
const contract = (ref: string, owner: string, name: string, kind: string, extra: Row = {}): Row => ({
  Ref_Key: ref,
  Code: "",
  Description: name,
  НомерДоговора: "",
  ДатаДоговора: "0001-01-01T00:00:00",
  Owner_Key: owner,
  Организация_Key: ORG,
  ВидДоговора: kind,
  ВалютаВзаиморасчетов_Key: KZT,
  ДатаНачалаДействияДоговора: "0001-01-01T00:00:00",
  ДатаОкончанияДействияДоговора: "0001-01-01T00:00:00",
  IsFolder: false,
  DeletionMark: false,
  ...extra,
});
const item = (ref: string, code: string, name: string, service: boolean, extra: Row = {}): Row => ({
  Ref_Key: ref,
  Code: code,
  Description: name,
  НаименованиеПолное: name,
  Услуга: service,
  БазоваяЕдиницаИзмерения_Key: service ? "00000000-0000-0000-0000-000000000000" : UNIT,
  СтавкаНДС_Key: "00000000-0000-0000-0000-000000000000",
  IsFolder: false,
  DeletionMark: false,
  ...extra,
});

export function supplierInvoiceStore(): Store {
  const store = baseStore();
  store["Catalog_Контрагенты"] = [
    ...store["Catalog_Контрагенты"]!,
    cp(KCELL, "Кселл АО", KCELL_BIN, "000000507"),
    cp(SMS, "СМС-центр ТОО", "120740016808", "000000611"),
    cp(AILAT, "Частная компания Ailat AI Ltd.", "241240900233", "000000053"),
    cp(MAGNUM, "Magnum Cash-Carry ТОО", "081040004326", "000000300"),
    cp(CDEK, "СДЭК Центральная Азия", "120440014325", "000000377"),
    cp(TWIN_A, "Альфа Сервис ТОО", "111111111111", "000000901"),
    cp(TWIN_B, "Альфа Сервис ИП", "222222222222", "000000902"),
    cp(TRADESPACE, 'ТОО "TRADESPACE KZ"', "333333333333", "000000903", {
      НаименованиеПолное: 'Товарищество с ограниченной ответственностью "TRADESPACE KZ"',
    }),
    cp(
      BIRZHA,
      "Частная компания «Биржа Международного финансового центра «Астана»»",
      "170240900040",
      "000000904",
    ),
    cp(BUYER_ONLY, "Бета Трейд ТОО", "444444444444", "000000905"),
    cp(HALYK, "АО «Народный Банк Казахстана»", "940140000385", "000000906"),
  ];
  store["Catalog_ДоговорыКонтрагентов"] = [
    ...store["Catalog_ДоговорыКонтрагентов"]!,
    contract(C_KCELL, KCELL, "Без договора", "СПоставщиком"),
    contract(C_KCELL_ATS, KCELL, "Договор Виртуальный АТС №11748 от 13.05.2026г.", "Прочее", {
      НомерДоговора: "11748",
      ДатаДоговора: "2026-05-13T00:00:00",
    }),
    // Договор Кселл с другой организацией — не виден.
    contract(C_KCELL_FOREIGN_ORG, KCELL, "Договор поставки", "СПоставщиком", { Организация_Key: id(99) }),
    contract(C_SMS, SMS, "Без договора", "СПоставщиком"),
    contract(C_AILAT_1, AILAT, "№1 от 19.12.2025", "СПоставщиком", {
      НомерДоговора: "№1",
      ДатаДоговора: "2025-12-19T00:00:00",
    }),
    contract(C_AILAT_NONE, AILAT, "Без договора", "СПоставщиком"),
    contract(C_AILAT_OTHER, AILAT, "Без договора", "Прочее"),
    contract(C_MAGNUM, MAGNUM, "Без договора", "Прочее"),
    contract(C_CDEK_1, CDEK, "KU-KZ-ALM1-1458 от 24.06.2025", "Прочее", { НомерДоговора: "KU-KZ-ALM1-1458" }),
    contract(C_CDEK_2, CDEK, "Без договора", "Прочее"),
    contract(C_TRADE_AST, TRADESPACE, "Договор № AST 053/09.26 от 04.09.2026", "СПоставщиком", {
      НомерДоговора: "AST 053/09.26",
      ДатаДоговора: "2026-09-04T00:00:00",
    }),
    contract(C_TRADE_MINI, TRADESPACE, "Договор миниоф56 аренда", "СПоставщиком", { НомерДоговора: "МО-56" }),
    contract(C_TRADE_USD, TRADESPACE, "Контракт USD-7", "СПоставщиком", {
      НомерДоговора: "USD-7",
      ВалютаВзаиморасчетов_Key: USD,
    }),
    contract(C_BUYER_ONLY, BUYER_ONLY, "Договор продажи № 5", "СПокупателем", { НомерДоговора: "5" }),
  ];
  store["Catalog_Номенклатура"] = [
    ...store["Catalog_Номенклатура"]!,
    item(N_SMS, "00000000165", "Услуги СМС рассылок", true),
    item(N_DELIVERY, "00000000233", "Услуги экспресс-доставки по накладной", true),
    item(N_CUP, "00000000339", "Стакан 10 шт 250мл", false),
    item(N_CREAM_KUNDE, "00000000413", "СЛИВКИ KUNDE СУХИЕ 500ГР ПАК", false, { СтавкаНДС_Key: VAT16 }),
    item(N_CREAM_BETA, "00000000388", "СЛИВКИ BETA CAFFITO СУХИЕ 500ГР СТАБ/Б", false),
    item(N_PLATE, "00000000501", "Тарелка 25,5 см белая", false),
    item(N_LINK_1, "00000000502", "Услуги связи", true),
    item(N_LINK_2, "00000000503", "Услуги связи", true),
    item(N_LAPTOP, "00000000504", "Ноутбук HP 250 G8", false),
    item(N_RENT, "00000000505", "Аренда помещения", true),
    item(N_WATER, "00000000506", "Вода питьевая 19 л", false, { СтавкаНДС_Key: VAT_NONE }),
  ];
  store["Catalog_СтавкиНДС"] = [
    { Ref_Key: VAT0, Description: "0%", DeletionMark: false },
    { Ref_Key: VAT12, Description: "12%", DeletionMark: false },
    { Ref_Key: VAT16, Description: "16%", DeletionMark: false },
    { Ref_Key: VAT_NONE, Description: "без НДС", DeletionMark: false },
    { Ref_Key: id(647), Description: "без НДС - не РК", DeletionMark: false },
    { Ref_Key: id(648), Description: "НДС 12%", DeletionMark: false },
  ];
  store["Catalog_Валюты"] = [
    ...store["Catalog_Валюты"]!.map((c) => ({ ...c, DeletionMark: false })),
    { Ref_Key: USD, Code: "840", Description: "USD", DeletionMark: false },
    { Ref_Key: RUB, Code: "643", Description: "RUB", DeletionMark: false },
  ];
  store["InformationRegister_КурсыВалют"] = [
    { Period: "2026-12-01T00:00:00", Валюта_Key: USD, Курс: 512.5, Кратность: 1 },
    { Period: "2026-12-10T00:00:00", Валюта_Key: USD, Курс: 515.2, Кратность: 1 },
  ];
  store["Catalog_БанковскиеСчета"] = [
    {
      ...store["Catalog_БанковскиеСчета"]![0]!,
      ВалютаДенежныхСредств_Key: KZT,
      ДатаЗакрытия: "0001-01-01T00:00:00",
      DeletionMark: false,
    },
    {
      Ref_Key: ACC_IBAN,
      Description: `${IBAN} Основной расчетный счет`,
      НомерСчета: IBAN,
      Owner: ORG,
      Owner_Type: "StandardODATA.Catalog_Организации",
      ВалютаДенежныхСредств_Key: KZT,
      ДатаЗакрытия: "0001-01-01T00:00:00",
      DeletionMark: false,
    },
    {
      Ref_Key: ACC_USD,
      Description: "Валютный USD",
      НомерСчета: "KZ0796502F0016205802",
      Owner: ORG,
      Owner_Type: "StandardODATA.Catalog_Организации",
      ВалютаДенежныхСредств_Key: USD,
      ДатаЗакрытия: "0001-01-01T00:00:00",
      DeletionMark: false,
    },
    {
      Ref_Key: ACC_SUPPLIER,
      Description: "Счёт Кселл",
      НомерСчета: "KZ556017111000002778",
      Owner: KCELL,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      ВалютаДенежныхСредств_Key: KZT,
      ДатаЗакрытия: "0001-01-01T00:00:00",
      DeletionMark: false,
    },
  ];
  store["Catalog_БанковскиеСчета"]!.push({
    Ref_Key: ACC_OTHER,
    Description: "Счёт Альфа Сервис",
    НомерСчета: "KZ04821LG4ME10000099",
    Owner: TWIN_A,
    Owner_Type: "StandardODATA.Catalog_Контрагенты",
    ВалютаДенежныхСредств_Key: KZT,
    ДатаЗакрытия: "0001-01-01T00:00:00",
    DeletionMark: false,
  });
  store["Catalog_Склады"] = [
    { Ref_Key: STORE, Code: "001", Description: "Основной склад", IsFolder: false, DeletionMark: false },
  ];
  store["Catalog_КлассификаторЕдиницИзмерения"] = [
    ...store["Catalog_КлассификаторЕдиницИзмерения"]!,
    { Ref_Key: KG, Code: "166", Description: "кг", НаименованиеПолное: "Килограмм" },
  ];
  store["Catalog_Пользователи"] = [{ Ref_Key: id(681), Description: "Ариадна Черкасова" }];
  store["InformationRegister_ДатыЗапретаИзменения"] = [
    {
      Пользователь: "ДляВсехПользователей",
      Объект: "",
      Объект_Type: "StandardODATA.Undefined",
      ДатаЗапрета: "2026-06-30T00:00:00",
    },
  ];
  store[SI] = [
    {
      Ref_Key: OLD_INVOICE,
      Number: "00000000004",
      Date: "2026-12-02T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: KCELL,
      ДоговорКонтрагента_Key: C_KCELL,
      НомерВходящегоДокумента: "КС-100",
      ДатаВходящегоДокумента: "2026-12-01T00:00:00",
      СуммаДокумента: 11200,
    },
    // Помеченный на удаление счёт с тем же номером — не дубль.
    {
      Ref_Key: id(672),
      Number: "00000000003",
      Date: "2026-11-02T10:00:00",
      Posted: false,
      DeletionMark: true,
      Организация_Key: ORG,
      Контрагент_Key: SMS,
      НомерВходящегоДокумента: "СМС-7",
      ДатаВходящегоДокумента: "0001-01-01T00:00:00",
      СуммаДокумента: 5000,
    },
  ];
  return store;
}

export { BANK_ACC };

export const supplierInvoiceFake = (opts: { printOnCreate?: boolean; readOnly?: boolean } = {}) =>
  fake1C({
    store: supplierInvoiceStore(),
    entities: SI_ENTITIES,
    readOnly: opts.readOnly ?? false,
    ...(opts.printOnCreate === false ? { printOnCreate: false } : {}),
  });
