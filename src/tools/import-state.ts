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

const numericFields = new Set([
  "LineNumber",
  "НомерСтрокиСНТ",
  "СуммаДокумента",
  "КурсВзаиморасчетов",
  "КратностьВзаиморасчетов",
  "КурсВалюты",
  "Количество",
  "Цена",
  "Сумма",
  "Коэффициент",
  "КоэффициентПересчета",
  "СуммаБезНалогов",
  "ОборотПоРеализации",
  "СтавкаНДСЧисло",
  "СуммаНДС",
  "ВесНетто",
]);

export function entityTag(row: ODataEntity): string | undefined {
  const tag = row["odata.etag"] ?? row["@odata.etag"];
  if (typeof tag === "string" && tag) return tag;
  const version = row.DataVersion;
  return typeof version === "string" && version ? 'W/"' + version + '"' : undefined;
}

// 1С дополняет сохранённые строки пустыми полями и отдаёт некоторые числа строками.
function values(row: ODataEntity, keys: string[]) {
  return keys.map((k) => {
    const v = row[k] ?? (k === "СтавкаНДСЧисло" || k === "СуммаНДС" ? 0 : undefined);
    if (
      v == null ||
      v === false ||
      v === "00000000-0000-0000-0000-000000000000" ||
      v === "StandardODATA.Undefined"
    )
      return "";
    if (k === "Date") return String(v).slice(0, 10);
    const text = String(v).trim();
    if (numericFields.has(k)) {
      const decimal = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
      if (decimal) {
        const fraction = decimal[3] ?? "";
        const digits = (decimal[2] + fraction).replace(/^0+/, "");
        if (!digits) return "0";
        const significant = digits.replace(/0+$/, "");
        const exponent =
          BigInt(decimal[4] ?? 0) + BigInt(digits.length - significant.length - fraction.length);
        return (decimal[1] === "-" ? "-" : "") + significant + "e" + exponent;
      }
    }
    return text;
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
    "СтавкаНДСЧисло",
    "СуммаНДС",
    "БезНДС",
    "ВесНетто",
  ];
  return digest([
    values(doc, header),
    ...["ТоварыВС", "ТоварыЭкспортныйКонтроль", "Товары"].map((section) => rows(doc, section, keys)),
  ]);
}
