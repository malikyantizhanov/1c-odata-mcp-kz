import { ITEM, RECEIPT } from "../../src/tools/import-goods.js";
import { SNT } from "../../src/tools/snt-create.js";
import { BUYER, CONTRACT, fake1C, id, ORG, UNIT, VAT16, type Row } from "./fake-1c.js";

export const basisRef = id(410);
export const sampleRef = id(411);
export const newSntRef = id(412);
export const vsRef = id(413);
export const ekRef = id(414);
export const zeroVat = id(415);
const rub = id(416);
const account = id(417);
export const on = "2026-03-12";
const classify = (item: string, code: string, origin: string) => ({
  LineNumber: "1",
  НомерСтрокиСНТ: 1,
  Товар: item,
  КодТНВЭД: code,
  ПризнакПроисхождения: origin,
  СтавкаНДС_Key: zeroVat,
  ЕдиницаИзмерения_Key: UNIT,
  ВесНетто: 9999,
});

export function importStore(): Record<string, Row[]> {
  const sample: Row = {
    Ref_Key: sampleRef,
    Number: "-И-00004",
    НомерСНТ: "4",
    Date: "2026-03-06T12:00:00",
    DeletionMark: false,
    Posted: false,
    Статус: "Черновик",
    Состояние: "Сформирован",
    ТипСНТ: "Первичная",
    ВидОперации: "Ввоз",
    ВидВвоза: "Импорт",
    Направление: "Исходящий",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    Поставщик: BUYER,
    Получатель: ORG,
    Грузоотправитель: BUYER,
    Грузополучатель: ORG,
    ПоставщикНаименование: "Поставщик",
    ПоставщикИдентификатор: "1".repeat(10),
    ГрузополучательНаименование: "Получатель",
    ГрузополучательИдентификатор: "Получатель-ID",
    ПолучательНаименование: "Получатель",
    ПолучательИдентификатор: "Получатель-ID",
    ГрузоотправительНаименование: "Поставщик",
    ГрузоотправительИдентификатор: "1".repeat(10),
    ПоставщикНерезидент: true,
    ГрузоотправительНерезидент: true,
    ПоставщикКодСтраны: "RU",
    ПоставщикКодСтраныОтправки: "RU",
    ГрузоотправительКодСтраныОтправки: "RU",
    ГрузополучательКодСтраныОтправки: "KZ",
    ПолучательКодСтраны: "KZ",
    ПолучательКодСтраныДоставки: "KZ",
    Поставщик_Type: "StandardODATA.Catalog_Контрагенты",
    Грузоотправитель_Type: "StandardODATA.Catalog_Контрагенты",
    Получатель_Type: "StandardODATA.Catalog_Организации",
    Грузополучатель_Type: "StandardODATA.Catalog_Организации",
    ДокументОснование: id(439),
    ДокументОснование_Type: `StandardODATA.${RECEIPT}`,
    СкладПолучатель: id(419),
    СкладПолучатель_Type: "StandardODATA.Catalog_ВиртуальныеСклады",
    СкладДоставкиИдентификатор: "12",
    АдресОтправки: "Отправка",
    АдресДоставки: "Доставка",
    ДоговорПоставки_Key: CONTRACT,
    ДоговорПоставкиДата: "2026-01-01T00:00:00",
    ДоговорПоставкиНомер: "T-1",
    ДоговорПоставкиУсловияПоставки: "FCA",
    ДоговорПоставкиУсловияОплаты: "Перевод",
    УникальныйНомерВалютногоКонтроля: "Контроль образца",
    ЕстьТоварыЭК: true,
    ДатаОтгрузкиТовара: "2026-03-06T00:00:00",
    ВалютаКод: "RUB",
    Валюта_Key: rub,
    КурсВалюты: 5,
    АвтомобильныйТранспорт: true,
    Перевозчик: id(423),
    Перевозчик_Type: "StandardODATA.Catalog_Контрагенты",
    НомерТС: "ТС образца",
    Водитель: "Водитель образца",
    СведенияОГрузе: [{ LineNumber: 1 }],
    ЭЦП: "подпись образца",
    РегистрационныйНомерИСЭСФ: "номер обмена",
    СуммаДокумента: 30,
    Товары: [],
    ТоварыВС: [classify(vsRef, "3922100000", "2")],
    ТоварыЭкспортныйКонтроль: [classify(ekRef, "8481801100", "1")],
  };
  const receipt: Row = {
    Ref_Key: basisRef,
    Date: "2026-03-10T11:20:00",
    Number: "00000000078",
    Posted: true,
    DeletionMark: false,
    ВидОперации: "Импорт",
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    Склад_Key: id(420),
    СуммаДокумента: 70,
    ВалютаДокумента_Key: rub,
    КурсВзаиморасчетов: 5.6,
    КратностьВзаиморасчетов: 1,
    ВидВходящегоДокумента: "Накладная",
    НомерВходящегоДокумента: "I-8",
    ДатаВходящегоДокумента: "2026-03-01T00:00:00",
    Комментарий: "",
    Товары: [
      {
        LineNumber: "1",
        Номенклатура_Key: vsRef,
        Количество: 3,
        Цена: 10,
        Сумма: 30,
        СчетУчетаБУ_Key: account,
        ЕдиницаИзмерения_Key: UNIT,
        СтавкаНДС_Key: VAT16,
      },
      {
        LineNumber: "2",
        Номенклатура_Key: ekRef,
        Количество: 2,
        Цена: 20,
        Сумма: 40,
        СчетУчетаБУ_Key: account,
        ЕдиницаИзмерения_Key: UNIT,
        СтавкаНДС_Key: VAT16,
      },
    ],
  };
  return {
    [SNT]: [sample],
    [RECEIPT]: [receipt],
    Catalog_Организации: [{ Ref_Key: ORG, Description: "Получатель" }],
    Catalog_Контрагенты: [
      {
        Ref_Key: BUYER,
        Description: "Поставщик",
        DeletionMark: false,
        ИдентификационныйКодЛичности: "1".repeat(10),
        ЮридическийАдрес: "Отправка",
      },
    ],
    Catalog_ДоговорыКонтрагентов: [
      {
        Ref_Key: CONTRACT,
        Owner_Key: BUYER,
        Организация_Key: ORG,
        НомерДоговора: "T-1",
        ДатаДоговора: "2026-01-01T00:00:00",
        ВидДоговора: "СПоставщиком",
        DeletionMark: false,
      },
    ],
    [ITEM]: [
      [vsRef, "100", "Деталь малая", "3922100000"],
      [ekRef, "200", "Клапан сборный", "8481801100"],
    ].map(([ref, art, name, code]) => ({
      Ref_Key: ref,
      Description: `${name} (${art})`,
      НаименованиеПолное: `${name} (${art})`,
      Code: "ITEM-" + art,
      Артикул: art,
      КодТНВЭД: code,
      КодНацКаталога: `00${art}`,
      Parent_Key: id(424),
      НоменклатурнаяГруппа_Key: id(425),
      ВидНДСПриИмпорте: "НДС",
      СтавкаНДС_Key: VAT16,
      БазоваяЕдиницаИзмерения_Key: UNIT,
      IsFolder: false,
      DeletionMark: false,
    })),
    Catalog_СтавкиНДС: [
      { Ref_Key: VAT16, Description: "16%" },
      { Ref_Key: id(427), Description: "Без НДС" },
      { Ref_Key: zeroVat, Description: "0 %" },
    ],
    Catalog_КлассификаторЕдиницИзмерения: [{ Ref_Key: UNIT, Code: "796", Description: "шт" }],
    Catalog_Валюты: [{ Ref_Key: rub, Code: "643", Description: "RUB" }],
    ChartOfAccounts_Типовой: [{ Ref_Key: account, Code: "1330" }],
    InformationRegister_КурсыВалют: [{ Period: on + "T00:00:00", Валюта_Key: rub, Курс: 5.7, Кратность: 1 }],
  };
}
export const weights = [
  { line: 2, grossKg: 0.45 },
  { line: 1, grossKg: 8.5 },
];
export const draftArgs = { basisRef, weights, date: on };
export const receiptArgs = {
  organizationRef: ORG,
  supplierRef: BUYER,
  contractNumber: "T-1",
  invoiceNumber: "T-2",
  invoiceDate: on,
  date: on,
  lines: [{ name: "Деталь малая (100)", quantity: 4, price: 25, amount: 100, grossKg: 5 }],
  total: 100,
};
export const copyArgs = { name: "Деталь малая (300)", article: "300", sampleRef: vsRef };
export function importBase(link = false) {
  const store = importStore();
  if (link)
    store[SNT]!.push({
      ...store[SNT]![0],
      Ref_Key: newSntRef,
      СуммаДокумента: store[RECEIPT]![0]!.СуммаДокумента,
      КурсВалюты: store[RECEIPT]![0]!.КурсВзаиморасчетов,
      ...Object.fromEntries(
        ["ТоварыВС", "ТоварыЭкспортныйКонтроль"].map((section, i) => {
          const { Количество, Цена, Сумма } = (store[RECEIPT]![0]!.Товары as Row[])[i]!;
          return [section, [{ ...(store[SNT]![0]![section] as Row[])[0], Количество, Цена, Сумма }]];
        }),
      ),
      НомерСНТ: "5",
      Number: "-И-00005",
      Date: on + "T09:00:00",
      ДокументОснование: basisRef,
    });
  return fake1C({ store, honorSelect: true });
}
