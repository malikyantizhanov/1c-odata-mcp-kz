/**
 * Маппинг бизнес-понятий на объекты 1С:Бухгалтерия для Казахстана.
 *
 * Это «ожидаемые» имена. Реальные имена объектов берутся из $metadata
 * при старте; если объект из этого списка не найден в базе, инструмент
 * сообщит об этом понятно, а не упадёт. Кандидаты перечислены по
 * убыванию вероятности — выбирается первый, присутствующий в карте.
 */

export const CATALOGS = {
  counterparties: ["Catalog_Контрагенты"],
  nomenclature: ["Catalog_Номенклатура"],
  organizations: ["Catalog_Организации"],
  contracts: ["Catalog_ДоговорыКонтрагентов", "Catalog_Договоры"],
  warehouses: ["Catalog_Склады", "Catalog_СкладыМеста"],
  banks: ["Catalog_Банки"],
  bankAccounts: ["Catalog_БанковскиеСчета"],
  currencies: ["Catalog_Валюты"],
  priceTypes: ["Catalog_ТипыЦенНоменклатуры", "Catalog_ТипыЦен"],
  cashflowItems: ["Catalog_СтатьиДвиженияДенежныхСредств"],
  physicalPersons: ["Catalog_ФизическиеЛица"],
  nomenclatureGroups: ["Catalog_НоменклатурныеГруппы"],
} as const;

// Платёжные ордера КЗ имеют отдельную календарную дату выписки. Не путать с поручениями.
const INCOMING_INSTRUCTION = "Document_ПлатежноеПоручениеВходящее";
const OUTGOING_INSTRUCTION = "Document_ПлатежноеПоручениеИсходящее";
const RECEIPT_ORDER = "Document_ПлатежныйОрдерПоступлениеДенежныхСредств";
const PAYMENT_ORDER = "Document_ПлатежныйОрдерСписаниеДенежныхСредств";
export function isBankInstruction(entitySet: string): boolean {
  return entitySet === INCOMING_INSTRUCTION || entitySet === OUTGOING_INSTRUCTION;
}
export function isBankVoucher(entitySet: string): boolean {
  return entitySet === RECEIPT_ORDER || entitySet === PAYMENT_ORDER;
}

export const DOCUMENTS = {
  sales: ["Document_РеализацияТоваровУслуг", "Document_РеализацияТоваровИУслуг"],
  customerInvoice: ["Document_СчетНаОплатуПокупателю", "Document_СчетПокупателю"],
  purchases: ["Document_ПоступлениеТоваровУслуг", "Document_ПоступлениеТоваровИУслуг"],
  supplierInvoice: ["Document_СчетНаОплатуПоставщика"],
  returnFromCustomer: ["Document_ВозвратТоваровОтПокупателя"],
  returnToSupplier: ["Document_ВозвратТоваровПоставщику"],
  // Казахстан: банк — платёжные поручения и платёжные ордера (у каждого свой набор полей, их
  // учитывают инструменты по метаданным).
  bankIn: [INCOMING_INSTRUCTION, RECEIPT_ORDER],
  bankOut: [OUTGOING_INSTRUCTION, PAYMENT_ORDER],
  cashIn: ["Document_ПриходныйКассовыйОрдер"],
  cashOut: ["Document_РасходныйКассовыйОрдер"],
  // Счета-фактуры на основании реализации или поступления.
  issuedInvoice: ["Document_СчетФактураВыданный"],
  receivedInvoice: ["Document_СчетФактураПолученный"],
} as const;

export const REGISTERS = {
  /** Регистр бухгалтерии (главная книга) — сальдо/обороты по счетам. */
  accounting: ["AccountingRegister_Типовой"],
  /** Остатки товаров по складам. */
  stock: ["AccumulationRegister_ТоварыНаСкладах", "AccumulationRegister_ТоварыОрганизаций"],
  /** Периодический регистр: директор/гл.бухгалтер/кассир организации (может быть не опубликован). */
  responsiblePersons: [
    "InformationRegister_ОтветственныеЛицаОрганизаций",
    "InformationRegister_ОтветственныеЛицаОрганизации",
  ],
} as const;

/**
 * Префиксы счетов плана счетов БК для аналитики через регистр Типовой.
 * Берётся как startswith(Code, prefix) — покрывает все субсчета группы.
 */
export const ACCOUNT_PREFIX = {
  receivables: ["1210"], // расчёты с покупателями (дебиторка = Dr)
  payables: ["3310"], // расчёты с поставщиками (кредиторка = Cr)
  inventory: ["1310", "1320", "1330", "1350"], // товары / материалы / готовая продукция
  revenue: ["6010"], // выручка
} as const;

/** Общие поля документов БК (для $select и нормализации). */
export const DOC_FIELDS = {
  ref: "Ref_Key",
  number: "Number",
  date: "Date",
  posted: "Posted",
  deletionMark: "DeletionMark",
  amount: "СуммаДокумента",
  counterparty: "Контрагент_Key",
  organization: "Организация_Key",
} as const;

/** Поля справочника контрагентов. */
export const COUNTERPARTY_FIELDS = {
  ref: "Ref_Key",
  name: "Description",
  code: "Code",
  inn: "ИдентификационныйКодЛичности",
  fullName: "НаименованиеПолное",
  isFolder: "IsFolder",
} as const;

/** Возвращает первое имя-кандидата, присутствующее в карте сущностей. */
export function resolveEntity(
  candidates: readonly string[],
  available: ReadonlySet<string>,
): string | undefined {
  return candidates.find((name) => available.has(name));
}
