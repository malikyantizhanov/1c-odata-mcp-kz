import type { Connection } from "../context.js";
import { ensureHeaderCurrency, type HeaderCurrencyResult } from "./header-currency.js";

/**
 * Валюта «Поступления товаров и услуг» из договора (оба пути записи: профильный
 * write.purchase.create_services_receipt и общий REST write.document.create_document).
 *
 * Тонкая обёртка над общим путём шапки (./header-currency.js): вся проверка —
 * в одном месте, поведение для Поступления — как у общего пути. Контракт прежний:
 * только Document_ПоступлениеТоваровУслуг, иначе сквозной проход без чтений;
 * результат — payload/notes/mismatch/rateMismatch/currency.
 */

export const PURCHASE_RECEIPT_SET = "Document_ПоступлениеТоваровУслуг";

/** Итог шапки Поступления (форма — как у общего пути). */
export type PurchaseCurrencyResult = HeaderCurrencyResult;

export async function ensurePurchaseCurrency(
  conn: Connection,
  entitySet: string,
  header: Record<string, unknown>,
): Promise<PurchaseCurrencyResult> {
  if (entitySet !== PURCHASE_RECEIPT_SET) return { payload: header, notes: [] };
  return ensureHeaderCurrency(conn, entitySet, header);
}
