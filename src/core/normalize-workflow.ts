import { z } from "zod";
import type { CallWarning } from "../tools/call-log.js";

type Row = Record<string, unknown>;
const groups = [
  "organization organizationRef org организация",
  "name description title наименование название ФИО",
  "inn bin iin инн бин иин идентификационныйКодЛичности",
  "bik bic бик",
  "accountNumber iban номерСчета",
  "counterpartyRef counterparty buyer supplier контрагент покупатель поставщик ownerRef",
  "ownerRef owner владелец",
  "contractRef contract договор договорКонтрагента",
  "kind type вид видДоговора",
  "date дата",
  "number номер номерДоговора",
  "comment комментарий",
  "period month период месяц",
  "personRef person employee employeeRef сотрудник физическоеЛицо",
  "personRefs employees persons сотрудники",
  "warehouseRef warehouse склад",
  "unitRef unit единицаИзмерения",
  "nomenclatureRef nomenclature item itemRef product номенклатура товар",
  "price цена",
  "amount sum сумма",
  "components lines rows items goods товары комплектующие услуги services entries проводки",
  "employees rows lines сотрудники",
  "startDate from датаНачала начало",
  "endDate to датаОкончания окончание",
  "quantity qty количество",
  "operation видОперации",
  "responsibleRef responsible ответственный",
  "content содержание",
  "unitRef единица",
  "quarter квартал",
  "bankAccount структурнаяЕдиница",
  "invoiceNumber номерНакладной",
  "invoiceDate датаНакладной",
  "amount суммаДокумента",
  "accountNumber иик расчетныйСчет",
  "fullName полноеНаименование",
  "folder folderId parentId",
  "basisRef basisId saleId receiptId",
  "invoiceRef invoiceId",
  "documentRef documentId operationIdRef",
  "validUntil expires срокДействия",
  "basisRef basis saleRef sale receiptRef receipt основание документОснование",
  "invoiceRef invoice счетФактура",
  "documentRef operationRef document операция",
  "parent parentRef родитель",
  "folder folderRef parentRef папка родитель",
  "currency currencyRef валюта",
  "sampleRef sample образец",
  "fund фонд",
  "fullName наименованиеПолное",
  "article артикул",
  "isService услуга",
  "account счетУчета",
  "paymentMethod способВыплаты",
  "vatRate ставкаНДС",
  "vatRateRef ставкаНДС",
  "debit debitAccount дебет счетДт",
  "credit creditAccount кредит счетКт",
  "purpose назначениеПлатежа",
  "bankAccount bankAccountRef банковскийСчет",
  "paymentCode кнп кодНазначенияПлатежа",
  "costArticle статьяЗатрат",
  "department подразделение",
  "cashFlowItem статьяДвиженияДенежныхСредств",
].map((g) => g.split(" "));
export const keyOf = (s: string) =>
  s.toLowerCase().replace(/_key$/, "").replace(/[ _-]/g, "").replaceAll("ё", "е");
export function aliasFor(key: string, keys: string[]) {
  const norm = keyOf(key);
  const exact = keys.find((k) => keyOf(k) === norm);
  if (exact) return exact;
  for (const group of groups)
    if (group.some((k) => keyOf(k) === norm)) {
      const found = group.find((k) => keys.includes(k));
      if (found) return found;
    }
  return keys.find((k) => keyOf(k).replace(/ref$/, "") === norm.replace(/ref$/, ""));
}
const object = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
export function normalizeWorkflow(shape: z.ZodRawShape, body: Row) {
  const warnings: CallWarning[] = [];
  function convert(input: Row, fields: z.ZodRawShape): Row {
    const result: Row = {};
    for (const [key, value] of Object.entries(input)) {
      if (
        (key === "fields" || key === "tables" || key === "header") &&
        !Object.hasOwn(fields, key) &&
        object(value)
      ) {
        for (const [k, v] of Object.entries(convert(value, fields)))
          if (!Object.hasOwn(input, k)) result[k] = v;
        continue;
      }
      const name =
        aliasFor(key, Object.keys(fields)) ??
        (["ref", "item", "nomenclature", "номенклатура", "номенклатура_key"].includes(key.toLowerCase()) &&
        "ref" in fields &&
        "price" in fields
          ? "ref"
          : undefined);
      if (!name) {
        warnings.push({ code: "ignored_field", param: key, detail: "Лишнее поле пропущено." });
        continue;
      }
      if (name !== key && Object.hasOwn(input, name)) continue;
      if (name !== key)
        warnings.push({
          code: "autocorrected",
          param: key,
          from: key,
          to: name,
          detail: "Использовано принятое название поля.",
        });
      let schema = fields[name] as z.ZodType;
      while (
        schema instanceof z.ZodOptional ||
        schema instanceof z.ZodDefault ||
        schema instanceof z.ZodNullable
      )
        schema = schema.unwrap() as z.ZodType;
      if (schema instanceof z.ZodArray && Array.isArray(value)) {
        const el = schema.element;
        result[name] = value.map((v) =>
          object(v) && el instanceof z.ZodObject
            ? convert(v, el.shape)
            : object(v) && el instanceof z.ZodString
              ? (v.ref ?? v.guid ?? v.id ?? v.name)
              : v,
        );
      } else if (schema instanceof z.ZodString && object(value))
        result[name] = value.guid ?? value.id ?? value.ref ?? value.name;
      else result[name] = value;
    }
    return result;
  }
  return { args: convert(body, shape), warnings };
}
