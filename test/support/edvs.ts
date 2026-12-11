import { vi } from "vitest";
import { EDVS, KIT, ITEMS, ESF, SOURCES, VS, ZERO, rows, typeOf } from "../../src/tools/edvs-plan.js";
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
export function emulatePosting(f: ReturnType<typeof fixture>, automatic: boolean, broken = false) {
  const action = f.conn.client.action.bind(f.conn.client);
  vi.spyOn(f.conn.client, "action").mockImplementation(async (path) => {
    const result = await action(path);
    const doc = f.store[EDVS]!.at(-1)!;
    const out = { ...rows(doc.Товары)[0]! };
    doc.Товары = [out];
    if (path.includes("/Post") && automatic && out.ИсточникПроисхождения_Key === ZERO) {
      const source = { Ref_Key: id(741), ...productSource(doc, out) };
      f.store[SOURCES]!.push(source);
      out.ИсточникПроисхождения_Key = source.Ref_Key;
    }
    const movement = (r: Row, direction: string, docRef: string, kind: string) => ({
      Recorder: doc.Ref_Key,
      Recorder_Type: typeOf(EDVS),
      Period: doc.Date,
      Active: true,
      Организация_Key: ORG,
      RecordType: direction,
      Склад_Key: wh,
      Номенклатура: r.Товар,
      ЕдиницаИзмерения_Key: unit,
      ИсточникПроисхождения_Key: r.ИсточникПроисхождения_Key,
      ДокументПартии: docRef,
      ДокументПартии_Type: kind,
      Количество: r.Количество,
      Цена: r.Цена,
    });
    f.store[VS + "_RecordType"] = path.includes("/Unpost")
      ? []
      : [
          ...rows(doc.ИсходныеТовары).map((r) => movement(r, "Expense", invoice, typeOf(ESF))),
          movement(out, "Receipt", String(doc.Ref_Key), typeOf(EDVS)),
        ];
    if (broken) f.store[VS + "_RecordType"]!.pop();
    return result;
  });
}

export { READ, WRITE, args, wh, first, second, sender, balance };
