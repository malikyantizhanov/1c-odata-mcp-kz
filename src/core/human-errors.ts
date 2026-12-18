import { resourceForEntitySet } from "./registry/index.js";

const labels: Record<string, string> = {
  action: "Действие",
  draft: "Черновик",
  paymentCode: "Код назначения платежа",
  purpose: "Назначение платежа",
  operation: "Вид операции",
  paymentMethod: "Способ выплаты",
  ownerKind: "Вид владельца",
  legalType: "Вид лица",
  account: "Счёт учёта",
  taxAccount: "Счёт налогового учёта",
  responsible: "Ответственный",
  calculationType: "Вид начисления",
  startDate: "Начало отпуска",
  endDate: "Окончание отпуска",
  incomingDate: "Дата входящего документа",
  incomingNumber: "Входящий номер",
  from: "Начало периода",
  to: "Конец периода",
  invoiceNumber: "Номер накладной",
  invoiceDate: "Дата накладной",
  total: "Итого",
  contractNumber: "Номер договора",
  fullName: "Полное наименование",
  article: "Артикул",
  folder: "Папка",
  code: "Код",
  address: "Адрес",
  phone: "Телефон",
  email: "Электронная почта",
  debit: "Дебет",
  credit: "Кредит",
  content: "Содержание",
  accrualKind: "Вид начисления",
  reflection: "Способ отражения",
  currencyMode: "Валюта расчётов",
  priceType: "Тип цен",
  supplierName: "Поставщик",
  supplierInn: "БИН поставщика",
  turnoverDate: "Дата оборота",
  warehouseSample: "Образец склада",
  saleDate: "Дата реализации",
  vatAmount: "Сумма НДС",
  Ref_Key: "Ссылка",
  DataVersion: "Версия",
  Description: "Наименование",
  Code: "Код",
  Number: "Номер",
  Date: "Дата",
  Parent: "Папка",
  Owner: "Владелец",
  organization: "Организация",
  counterparty: "Контрагент",
  contract: "Договор",
  bank_account: "Банковский счёт",
  counterparty_bank_account: "Счёт контрагента",
  warehouse: "Склад",
  department: "Подразделение",
  cash_flow_item: "Статья движения денежных средств",
  cost_article: "Статья затрат",
  employee: "Сотрудник",
  currency: "Валюта",
  vat_rate: "Ставка НДС",
  unit: "Единица измерения",
  sample: "Образец",
  nomenclature: "Номенклатура",
  name: "Наименование",
  date: "Дата",
  amount: "Сумма",
  comment: "Комментарий",
  period: "Период",
  number: "Номер",
  lines: "Строки",
  services: "Услуги",
  goods: "Товары",
  employees: "Сотрудники",
  entries: "Проводки",
  components: "Комплектующие",
  quantity: "Количество",
  price: "Цена",
  person: "Физическое лицо",
  basis: "Основание",
  sale: "Реализация",
  buyer: "Покупатель",
  supplier: "Поставщик",
  kind: "Вид",
  fund: "Фонд",
  quarter: "Квартал",
  accountNumber: "Номер счёта",
  bik: "БИК",
  inn: "БИН или ИИН",
  owner: "Владелец",
  validUntil: "Срок действия",
  document: "Документ",
  id: "Документ",
  answers: "Ответы",
  personRefs: "Сотрудники",
  СтруктурнаяЕдиница: "Банковский счёт организации",
  ДоговорКонтрагента: "Договор контрагента",
  СчетУчетаРасчетовСКонтрагентом: "Счёт расчётов с контрагентом",
};
export function humanLabel(key: string) {
  const name = key
    .replace(/^StandardODATA\./i, "")
    .replace(/_(Key|Type)$/i, "")
    .replace(/Ref$/, "");
  return (
    labels[key] ??
    labels[name] ??
    (/^\w+_/.test(name) ? resourceForEntitySet(name)?.title : undefined) ??
    (/[а-яё]/i.test(name)
      ? name
          .replace(/^[A-Za-z]+_/, "")
          .replace(/([а-яё])([А-ЯЁ])/g, (_, a, b) => a + " " + b.toLowerCase())
          .replaceAll("_", " ")
      : "Реквизит")
  );
}
export function humanError(
  raw: string,
  fallback = "Не удалось выполнить запрос. Проверьте данные и повторите попытку.",
) {
  if (/период.*закрыт|закрыт.*период|дата запрета|запрещено изменять/i.test(raw))
    return "Период закрыт для редактирования в 1С. Выберите открытую дату или откройте период.";
  if (/cannot convert|Edm\.Guid|значением объектного типа/i.test(raw))
    return "Не удалось сопоставить выбранное значение со справочником 1С. Выберите вариант из списка.";
  const field = /поле объекта не обнаружено\s*\(([^)]+)\)/i.exec(raw);
  if (field) {
    const label = humanLabel(field[1]!);
    return /[a-z_]/i.test(label)
      ? "В этой базе 1С у документа нет такого реквизита."
      : "В этой базе 1С у документа нет реквизита «" + label + "».";
  }
  const clean = raw
    .replace(/\[[a-z_]+\]/gi, "")
    .replace(/StandardODATA\./gi, "")
    .replace(
      /(?:Document|Catalog|InformationRegister|AccumulationRegister|AccountingRegister|ChartOfAccounts|Enum)_[\p{L}\d_]+|[\p{L}\d_]+_(?:Key|Type)\b|DataVersion/gu,
      humanLabel,
    )
    .replace(/\s+/g, " ")
    .trim();
  return !/[а-яё]/i.test(clean) || /[a-z_$<>]|[0-9a-f]{8}-/i.test(clean) ? fallback : clean;
}
