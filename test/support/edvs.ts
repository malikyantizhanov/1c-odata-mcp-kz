import { vi } from "vitest";
import { EDVS, KIT, ITEMS, ESF, SOURCES, VS, rows, typeOf } from "../../src/tools/edvs-plan.js";
import { productSource } from "../../src/tools/edvs-kitting.js";
import { fake1C, id, ORG, type Row, type Store } from "./fake-1c.js";

const READ = "read.warehouse.prepare_kitting_edvs",
  WRITE = "write.warehouse.create_kitting_edvs";
const basis = id(701),
  product = id(702),
  component = id(703),
  wh = id(704),
  unit = id(705),
  country = id(706),
  gs = id(707);
const first = id(710),
  second = id(711),
  invoice = id(712);
const args = { basisRef: basis, organizationRef: ORG, date: "2026-06-03T12:00:00" };
const sender = {
  СкладОтправитель_Key: wh,
  СкладОтправительИдентификатор: 51,
  СкладОтправительНаименование: "Виртуальный склад",
  ОтправительНаименование: "Учебная организация",
  ОтправительИдентификатор: "000000000001",
  ОтправительАдрес: "Тестовый адрес",
};
const balance = (src: string, qty: number) => ({
  Организация_Key: ORG,
  Склад_Key: wh,
  Номенклатура: component,
  ЕдиницаИзмерения_Key: unit,
  ИсточникПроисхождения_Key: src,
  ДокументПартии: invoice,
  ДокументПартии_Type: typeOf(ESF),
  КоличествоBalance: qty,
});
const invoiceLine = (source: string, n: number) => ({
  LineNumber: n,
  ИсточникПроисхождения_Key: source,
  ПризнакПроисхождения: "4",
  ТоварНаименование: "Деталь",
});
export function fixture() {
  const kit: Row = {
    Ref_Key: basis,
    Number: "000007",
    Date: "2026-06-01T10:00:00",
    Posted: true,
    DeletionMark: false,
    ВидОперации: "Комплектация",
    Организация_Key: ORG,
    Номенклатура_Key: product,
    Количество: 2,
    ЕдиницаИзмерения_Key: unit,
    Склад_Key: id(720),
    Комплектующие: [{ Номенклатура_Key: component, Количество: 3, ЕдиницаИзмерения_Key: unit }],
  };
  const history: Row = {
    Ref_Key: id(721),
    Date: "2026-06-02T12:00:00",
    Number: "Э-1",
    Posted: true,
    DeletionMark: false,
    ТипФормы: "Детализация",
    ВидДетализации: "Комплектация",
    Организация_Key: ORG,
    ...sender,
    ДокументОснование: id(722),
    ДокументОснование_Type: typeOf(KIT),
    ИсходныеТовары: [
      { LineNumber: 1, Товар: component, ЕдиницаИзмерения_Key: unit, ИсточникПроисхождения_Key: second },
    ],
    Товары: [
      {
        Товар: product,
        ТоварНаименование: "Изделие",
        ГСВС_Key: gs,
        СоставнойКодГСВС: "01.02-1234567890",
        КодТНВЭД: "1234567890",
        ЕдиницаИзмерения_Key: unit,
        ЕдиницаИзмеренияКод: "796",
        СтранаПроисхожденияТовара_Key: country,
        GTIN: "",
      },
    ],
  };
  const store: Store = {
    Catalog_Организации: [
      {
        Ref_Key: ORG,
        Description: sender.ОтправительНаименование,
        ИдентификационныйНомер: sender.ОтправительИдентификатор,
      },
    ],
    Catalog_ВидыКонтактнойИнформации: [{ Ref_Key: id(743), PredefinedDataName: "ЮрАдресОрганизации" }],
    InformationRegister_КонтактнаяИнформация: [
      {
        Объект: ORG,
        Объект_Type: typeOf("Catalog_Организации"),
        Тип: "Адрес",
        Вид: id(743),
        Вид_Type: typeOf("Catalog_ВидыКонтактнойИнформации"),
        Представление: sender.ОтправительАдрес,
      },
    ],
    [KIT]: [kit],
    [EDVS]: [history],
    [ITEMS]: [
      { Ref_Key: product, Description: "Изделие", ГСВС_Key: gs, КодТНВЭД: "1234567890" },
      { Ref_Key: component, Description: "Деталь" },
    ],
    [SOURCES]: [first, second].map((Ref_Key) => ({
      Ref_Key,
      Номенклатура: component,
      ДокументПартии: invoice,
      ДокументПартии_Type: typeOf(ESF),
      ТипПроисхождения: "Производство",
      ТипПошлины: "НеУстановлено",
      СтранаПроисхожденияТовара_Key: country,
      ГСВС_Key: gs,
      КодТНВЭД: "1234567890",
    })),
    [ESF]: [
      {
        Ref_Key: invoice,
        DeletionMark: false,
        Number: "003",
        Date: "2026-05-02T00:00:00",
        ДатаОборота: "2026-05-01T00:00:00",
        Товары: [invoiceLine(first, 1), invoiceLine(second, 2), invoiceLine(second, 3)],
      },
    ],
    [VS + "/Balance"]: [balance(first, 2), balance(second, 1)],
    [VS + "_RecordType"]: [],
    "AccountingRegister_Типовой/RecordsWithExtDimensions": [
      {
        Recorder: basis,
        Recorder_Type: typeOf(KIT),
        ExtDimensionCr1: component,
        ExtDimensionDr1: product,
        КоличествоCr: 3,
        Сумма: 100.01,
      },
    ],
    Catalog_КлассификаторЕдиницИзмерения: [{ Ref_Key: unit, Code: "796" }],
    Catalog_КлассификаторСтранМира: [{ Ref_Key: country, КодАльфа2: "KZ" }],
    Catalog_ГСВС: [{ Ref_Key: gs, СоставнойКод: "01.02-1234567890" }],
    Catalog_ВиртуальныеСклады: [
      {
        Ref_Key: wh,
        Description: "Виртуальный склад",
        DeletionMark: false,
        Организация_Key: ORG,
        ИдентификаторСклада: 51,
      },
    ],
  };
  const f = fake1C({ store, honorSelect: true });
  return { ...f, kit, history };
}
// Некоторые конфигурации заполняют источник изделия уже при записи нового документа.
export function automaticSource(f: ReturnType<typeof fixture>, linkRow = true) {
  const http = vi.mocked(f.conn.client.request).getMockImplementation()!;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    const result = await http(...params);
    if (params[0].startsWith(EDVS + "?") && params[1] === "POST") {
      const doc = f.store[EDVS]!.at(-1)!;
      const product = rows(doc.Товары)[0]!;
      const source = { Ref_Key: id(741), ...productSource(doc, product) };
      f.store[SOURCES]!.push(source);
      if (linkRow) doc.Товары = [{ ...product, ИсточникПроисхождения_Key: source.Ref_Key }];
    }
    return result;
  });
}

export { READ, WRITE, args, wh, first, second, sender, balance };
