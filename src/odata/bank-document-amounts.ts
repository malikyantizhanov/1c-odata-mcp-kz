import { DOCUMENTS } from "../config/mapping.js";
import { ProblemError } from "../errors.js";
import type { ODataEntity as Row } from "../types/odata.js";
import { minorUnits } from "./document-totals.js";
import { EMPTY_GUID, guidValue } from "./guid.js";
import { buildQuery } from "./query.js";

const bankDocuments = new Set<string>([...DOCUMENTS.bankIn, ...DOCUMENTS.bankOut]);
const section = "РасшифровкаПлатежа";
const payment = "СуммаПлатежа";
const settlement = "СуммаВзаиморасчетов";
const settlementCurrency = "ВалютаВзаиморасчетов_Key";
const contract = "ДоговорКонтрагента_Key";
const directOperations = new Set([
  "ПрочееПоступлениеБезналичныхДенежныхСредств",
  "ПрочееСписаниеБезналичныхДенежныхСредств",
]);
const settlementOperations = new Map([
  ["Document_ПлатежноеПоручениеВходящее", ["ОплатаПокупателя", "ВозвратДенежныхСредствПоставщиком"]],
  ["Document_ПлатежноеПоручениеИсходящее", ["ОплатаПоставщику", "ВозвратДенежныхСредствПокупателю"]],
  [
    "Document_ПлатежныйОрдерПоступлениеДенежныхСредств",
    ["ОплатаПокупателя", "ВозвратДенежныхСредствПоставщиком"],
  ],
  [
    "Document_ПлатежныйОрдерСписаниеДенежныхСредств",
    ["ОплатаПоставщику", "ВозвратДенежныхСредствПокупателю"],
  ],
]);

export const isBankPaymentCopy = (entitySet: string) => settlementOperations.has(entitySet);
export const requiresBankSettlement = (set: string, operation: string) =>
  settlementOperations.get(set)?.includes(operation) ?? false;
export const isDirectBankPayment = (operation: string) => directOperations.has(operation);

const ownCurrencyExchange = new Set([
  "ПриобретениеИностраннойВалюты",
  "ПоступленияОтПродажиИностраннойВалюты",
]);

export const isOwnCurrencyExchange = (operation: unknown) => ownCurrencyExchange.has(String(operation ?? ""));

export const isBankDocument = (set: string) => bankDocuments.has(set);

const ref = (value: unknown) => {
  const guid = guidValue(value);
  return guid === EMPTY_GUID ? undefined : guid;
};
const present = (value: unknown) => value !== undefined && value !== null && value !== "";
function invalid(what: string, param: string, hint: string): never {
  throw new ProblemError({ code: "invalid_input", status: 422, what, param, hint });
}

/** Validates a materialized create command. A technical zero row carries no payment allocation. */
export async function assertBankDocumentAmounts(
  set: string,
  payload: Row,
  read?: (path: string) => Promise<Row>,
): Promise<void> {
  if (!isBankDocument(set)) return;
  const total = minorUnits(payload.СуммаДокумента);
  if (present(payload.СуммаДокумента) && (total === undefined || total < 0n))
    invalid(
      "Сумма банковского документа должна быть неотрицательной.",
      "СуммаДокумента",
      "Передайте корректную СуммаДокумента в fields.",
    );
  const table = payload[section];
  if (table == null) return;
  if (!Array.isArray(table) || table.some((item) => !item || typeof item !== "object" || Array.isArray(item)))
    invalid(
      "Расшифровка платежа должна состоять из строк.",
      section,
      "Передайте таблицу РасшифровкаПлатежа с суммами её строк.",
    );
  const rows = table as Row[];
  const active = rows.some((row) =>
    [payment, settlement, "СуммаНДС"].some((field) => present(row[field]) && minorUnits(row[field]) !== 0n),
  );
  if (!active) {
    // 1C can materialize one empty technical row for a header-only payment.
    // This exception never applies to actual customer or supplier settlements.
    if (
      rows.length > 1 ||
      (rows.length === 1 &&
        (requiresBankSettlement(set, String(payload.ВидОперации ?? "")) ||
          minorUnits(rows[0]![payment]) !== 0n))
    )
      invalid(
        "Проверьте пустые строки расшифровки платежа.",
        section,
        "Укажите суммы строк платежа и их распределение.",
      );
    return;
  }

  const payments = rows.map((row) => minorUnits(row[payment]));
  if (
    total === undefined ||
    payments.some((value) => value === undefined || value < 0n) ||
    payments.reduce<bigint>((sum, value) => sum + (value ?? 0n), 0n) !== total
  )
    invalid(
      "Сумма платежей в расшифровке расходится с суммой банковского документа.",
      section,
      "Укажите неотрицательную СуммаПлатежа в каждой строке РасшифровкаПлатежа. " +
        "Общая сумма платежей должна совпадать с СуммаДокумента в шапке.",
    );

  const docCurrency = ref(payload.ВалютаДокумента_Key);
  const contracts = new Map<string, string | undefined>();
  let documentInTenge: boolean | undefined;
  for (const [i, row] of rows.entries()) {
    if (!present(row[settlement])) continue;
    const settled = minorUnits(row[settlement]);
    const param = `${section}[${row.LineNumber ?? i + 1}].${settlement}`;
    if (settled === undefined || settled < 0n)
      invalid(
        "Сумма взаиморасчётов должна быть неотрицательной.",
        param,
        "Укажите корректную СуммаВзаиморасчетов в валюте договора.",
      );
    if (!docCurrency || isOwnCurrencyExchange(payload.ВидОперации)) continue;
    const declaredCurrency = ref(row[settlementCurrency]);
    const contractRef = ref(row[contract] ?? payload[contract]);
    if (read && contractRef && !contracts.has(contractRef)) {
      const card = await read(
        `Catalog_ДоговорыКонтрагентов(guid'${contractRef}')${buildQuery({ select: [settlementCurrency] })}`,
      ).catch(() => undefined);
      contracts.set(contractRef, ref(card?.[settlementCurrency]));
    }
    const contractCurrency = contractRef ? contracts.get(contractRef) : undefined;
    if (declaredCurrency && contractCurrency && declaredCurrency !== contractCurrency)
      invalid(
        "Валюта взаиморасчётов строки расходится с валютой договора.",
        param,
        "Проверьте валюту взаиморасчётов в строке и выбранный договор.",
      );
    const knownCurrency = declaredCurrency ?? contractCurrency;
    const directTenge =
      !knownCurrency &&
      !contractRef &&
      directOperations.has(String(payload.ВидОперации ?? "")) &&
      minorUnits(row.КурсВзаиморасчетов) === 100n &&
      minorUnits(row.КратностьВзаиморасчетов) === 100n;
    if (read && directTenge && documentInTenge === undefined) {
      const card = await read(
        `Catalog_Валюты(guid'${docCurrency}')${buildQuery({ select: ["Code"] })}`,
      ).catch(() => undefined);
      documentInTenge = ["398", "KZT"].includes(String(card?.Code ?? "").toUpperCase());
    }
    if ((knownCurrency === docCurrency || (directTenge && documentInTenge)) && settled !== payments[i])
      invalid(
        "Сумма взаиморасчётов расходится с суммой платежа в той же валюте.",
        param,
        "Сверьте СуммаПлатежа и СуммаВзаиморасчетов в этой строке.",
      );
  }
}
