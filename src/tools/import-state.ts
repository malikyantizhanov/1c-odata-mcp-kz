import { createHash } from "node:crypto";
import type { ODataEntity } from "../types/odata.js";

export const receiptHeaderFields = [
  "Организация_Key",
  "Контрагент_Key",
  "ДоговорКонтрагента_Key",
  "ВалютаДокумента_Key",
  "Склад_Key",
  "СчетУчетаРасчетовСКонтрагентом_Key",
  "СчетУчетаРасчетовПоАвансам_Key",
  "ВидУчетаНУ_Key",
  "УчитыватьКПН",
  "СобытиеОС_Key",
  "Автор_Key",
  "Ответственный_Key",
  "ПодразделениеОрганизации_Key",
  "СтруктурноеПодразделение_Key",
  "ВидОперации",
  "УчитыватьНДС",
  "СуммаВключаетНДС",
  "ТипЦен_Key",
];
export const receiptAccountingFields = [
  "СчетУчетаБУ_Key",
  "СчетУчетаНУ_Key",
  "НДСВидОборота",
  "НДСВидПоступления_Key",
];

// 1С дополняет сохранённые строки пустыми полями и отдаёт некоторые числа строками.
function values(row: ODataEntity, keys: string[]) {
  return keys.map((k) => {
    const v = row[k];
    if (
      v == null ||
      v === false ||
      v === "00000000-0000-0000-0000-000000000000" ||
      v === "StandardODATA.Undefined"
    )
      return "";
    if (k === "Date") return String(v).slice(0, 10);
    return String(v).trim();
  });
}
function rows(doc: ODataEntity, section: string, keys: string[]) {
  return [...((doc[section] as ODataEntity[] | undefined) ?? [])]
    .sort((a, b) => Number(a.LineNumber) - Number(b.LineNumber))
    .map((r) => values(r, keys));
}
function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
export function receiptFingerprint(doc: ODataEntity) {
  return digest([
    values(doc, [
      ...receiptHeaderFields,
      "Date",
      "СуммаДокумента",
      "КурсВзаиморасчетов",
      "КратностьВзаиморасчетов",
    ]),
    rows(doc, "Товары", [
      ...receiptAccountingFields,
      "LineNumber",
      "Номенклатура_Key",
      "ЕдиницаИзмерения_Key",
      "СтавкаНДС_Key",
      "Количество",
      "Цена",
      "Сумма",
      "Коэффициент",
    ]),
    ...["Услуги", "ОС"].map((section) => (doc[section] as unknown[] | undefined)?.length ?? 0),
  ]);
}
export function sntFingerprint(doc: ODataEntity, header: string[]) {
  const keys = [
    "LineNumber",
    "НомерСтрокиСНТ",
    "Товар",
    "Товар_Type",
    "ТоварНаименование",
    "ПризнакПроисхождения",
    "ЕдиницаИзмерения_Key",
    "ЕдиницаИзмеренияКод",
    "КодТНВЭД",
    "GTIN",
    "КоэффициентПересчета",
    "Количество",
    "Цена",
    "СуммаБезНалогов",
    "Сумма",
    "ОборотПоРеализации",
    "СтавкаНДС_Key",
    "БезНДС",
    "ВесНетто",
  ];
  return digest([
    values(doc, header),
    ...["ТоварыВС", "ТоварыЭкспортныйКонтроль", "Товары"].map((section) => rows(doc, section, keys)),
  ]);
}
