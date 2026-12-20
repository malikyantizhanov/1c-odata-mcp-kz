import { minorUnits } from "../../odata/document-totals.js";
import { EMPTY_GUID, guidValue } from "../../odata/guid.js";
import type { BasisCheck, BasisDocument } from "./linked-documents.js";

type Row = Record<string, unknown>;

/**
 * Справочная информация о НДС счёта-основания для строки расшифровки платежа.
 *
 * НДС в строке `РасшифровкаПлатежа` реально отличается от общей суммы НДС по
 * счёту даже при совпадении суммы платежа в шапке (другая организация, ставка,
 * частичная оплата), поэтому модуль НИКОГДА:
 * - не копирует ставки и суммы в `writeWith`/`resolvedFields`;
 * - не меняет существо платежа, вид операции и готовность;
 * - не блокирует выбор вопросом: неоднозначность означает тишину, а не блок.
 *
 * Единственный допустимый выход — selectable-варианты в уже существующем
 * контракте `fieldOptions` (`source: "verified_basis"`) плюс поясняющая
 * заметка, которая прямо отличает НДС счёта от НДС платежа. Приоритет всегда
 * у выписки и явно указанных бухгалтером значений.
 *
 * Подсказка возможна только при одновременном выполнении условий:
 * единственное доказанное основание (`basisCheck.status === "found"`,
 * `complete`), проведённый счёт из той же организации/контрагента/валюты,
 * доказанная сумма НДС (`vatComplete`), полное совпадение суммы платежа
 * с суммой счёта (никакой частичной оплаты), совместимая по типу колонка
 * строки и — для ставки — одна ставка по всем строкам счёта, доказанная
 * уже загруженным справочником. Проверок каталога модуль не делает сам:
 * доказательство передаётся через `publishedRateRefs`, без него ставка
 * не предлагается. Причина каждого удержания возвращается в `withheld`.
 */
export type InvoiceVatWithholdCode =
  | "basis-unproven"
  | "ambiguous-basis"
  | "invoice-unposted"
  | "currency-mismatch"
  | "non-invoice-operation"
  | "amount-unknown"
  | "amount-mismatch"
  | "partial-payment"
  | "vat-incomplete"
  | "explicit-rate-wins"
  | "explicit-amount-wins"
  | "no-rate-column"
  | "no-amount-column"
  | "incompatible-rate-column"
  | "incompatible-amount-column"
  | "rates-unknown"
  | "rates-incomplete"
  | "multi-rate"
  | "rate-unverified"
  | "rate-unpublished";

export interface InvoiceVatColumn {
  /** Путь варианта в уже существующем контракте fieldOptions (строка 0). */
  path: string;
  /** Вид колонки из схемы (`reference`/`composite` для ставки, `decimal` для суммы). */
  kind: string;
}

export interface InvoiceVatRequest {
  /** Совпавший проверенный документ из `basisDocuments`. */
  document: BasisDocument | undefined;
  /** Сколько оснований подтверждено: подсказка только при ровно одном. */
  basisCount: number;
  check: Pick<BasisCheck, "status" | "complete">;
  /** Ожидаемая операция оплаты по счёту для этого набора (`ОплатаПоставщику`/`ОплатаПокупателя`). */
  expectedOperation: string | undefined;
  /** Разрешённое значение `ВидОперации` платежа. */
  operation: unknown;
  /** Разрешённая `СуммаДокумента` платежа. */
  paymentAmount: unknown;
  /** Разрешённая `СуммаПлатежа` строки (до неё — сумма документа). */
  rowAmount: unknown;
  /** Валюта платежа совпадает с валютой счёта (scope уже доказан подбором). */
  currencyMatch: boolean;
  /** Уже заданная `СтавкаНДС_Key` строки: выписка и бухгалтер важнее. */
  explicitRateRef: unknown;
  /** Уже заданная `СуммаНДС` строки. */
  explicitAmount: unknown;
  /** Строки `Товары`+`Услуги` проверенной карточки счёта; отсутствие — только сумма. */
  invoiceLines: unknown;
  /** GUID ставок, доказанных уже загруженным справочником. Без него ставка не предлагается. */
  publishedRateRefs?: ReadonlySet<string> | undefined;
  rateColumn: InvoiceVatColumn | undefined;
  amountColumn: InvoiceVatColumn | undefined;
  /** Подпись счёта для честных подписей, например `№ 12 от 2026-10-01`. */
  invoiceLabel?: string | undefined;
}

export interface InvoiceVatHint {
  path: string;
  value: string;
  label: string;
  source: "verified_basis";
}

export interface InvoiceVatWithheld {
  field: "vat_rate" | "vat_amount" | "vat";
  code: InvoiceVatWithholdCode;
  reason: string;
}

export interface InvoiceVatEvidence {
  /** Только selectable-варианты; писать их в платёж решает бухгалтер. */
  hints: InvoiceVatHint[];
  /** Пояснения: отличие НДС счёта от НДС платежа и причина отказа при частичной оплате. */
  notes: string[];
  /** Почему значение не предложено — по каждой причине отдельно. */
  withheld: InvoiceVatWithheld[];
}

const asRow = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};

const validRef = (value: unknown): string | undefined => {
  const id = guidValue(value);
  return id && id !== EMPTY_GUID ? id : undefined;
};

const toCents = (value: unknown): bigint | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return minorUnits(value);
};

const money = (value: number): string => value.toFixed(2);

export function assessInvoiceVat(req: InvoiceVatRequest): InvoiceVatEvidence {
  const hints: InvoiceVatHint[] = [];
  const notes: string[] = [];
  const withheld: InvoiceVatWithheld[] = [];
  const hold = (field: InvoiceVatWithheld["field"], code: InvoiceVatWithholdCode, reason: string): void => {
    withheld.push({ field, code, reason });
  };

  const label = req.invoiceLabel ? " " + req.invoiceLabel : "";
  const doc = req.document;

  if (!doc || req.check.status !== "found" || !req.check.complete || req.basisCount !== 1) {
    hold(
      "vat",
      !doc || req.check.status !== "found" || !req.check.complete ? "basis-unproven" : "ambiguous-basis",
      !doc || req.check.status !== "found" || !req.check.complete
        ? "Основание-счёт не подтверждено однозначно: НДС счёта не предлагается."
        : "Подтверждено несколько оснований: неясно, чей НДС показывать, значение не предлагается.",
    );
    return { hints, notes, withheld };
  }
  if (doc.posted !== true) {
    hold("vat", "invoice-unposted", "Счёт-основание не проведён: это справка, а не доказательство НДС.");
    return { hints, notes, withheld };
  }
  if (!req.currencyMatch) {
    hold("vat", "currency-mismatch", "Валюта платежа и счёта различаются: НДС счёта не предлагается.");
    return { hints, notes, withheld };
  }
  const op = typeof req.operation === "string" ? req.operation.trim() : "";
  if (!req.expectedOperation || op !== req.expectedOperation) {
    hold(
      "vat",
      "non-invoice-operation",
      "Операция платежа не является оплатой по счёту: НДС счёта не предлагается.",
    );
    return { hints, notes, withheld };
  }

  const invoiceCents = toCents(doc.amount);
  const paymentCents = toCents(req.paymentAmount);
  const effectiveCents = req.rowAmount === undefined ? paymentCents : toCents(req.rowAmount);
  if (
    invoiceCents === undefined ||
    invoiceCents === 0n ||
    paymentCents === undefined ||
    effectiveCents === undefined
  ) {
    hold(
      "vat",
      "amount-unknown",
      "Сумма счёта или платежа не доказана числом до копеек: полное совпадение не проверяется.",
    );
    return { hints, notes, withheld };
  }
  if (effectiveCents !== invoiceCents || paymentCents !== invoiceCents) {
    hold(
      "vat",
      effectiveCents < invoiceCents ? "partial-payment" : "amount-mismatch",
      effectiveCents < invoiceCents
        ? "Платёж меньше суммы счёта: НДС строки относится к оплаченной части, значение счёта не предлагается."
        : "Сумма платежа не совпадает с суммой счёта: НДС счёта не предлагается.",
    );
    if (
      typeof doc.vat === "number" &&
      Number.isFinite(doc.vat) &&
      doc.vatComplete &&
      effectiveCents < invoiceCents
    )
      notes.push(
        "НДС счёта-основания" +
          label +
          " относится ко всей сумме счёта, а платёж частичный: сумму НДС строки рассчитайте от оплаченной части, значение счёта не подставляется.",
      );
    return { hints, notes, withheld };
  }

  if (
    typeof doc.vat !== "number" ||
    toCents(doc.vat) === undefined ||
    doc.vat > Number(doc.amount) ||
    !doc.vatComplete
  ) {
    hold("vat", "vat-incomplete", "Сумма НДС счёта не доказана полностью: значение не предлагается.");
    return { hints, notes, withheld };
  }

  const explicitRate = validRef(req.explicitRateRef);
  const explicitAmount = req.explicitAmount;

  const rateCol = req.rateColumn;
  if (!rateCol) hold("vat_rate", "no-rate-column", "В строке расшифровки нет колонки ставки НДС.");
  else if (rateCol.kind !== "reference" && rateCol.kind !== "composite")
    hold(
      "vat_rate",
      "incompatible-rate-column",
      "Колонка ставки НДС не ссылочная: GUID ставки туда не предлагается.",
    );
  else if (explicitRate)
    hold(
      "vat_rate",
      "explicit-rate-wins",
      "В строке уже указана ставка НДС: значение счёта не предлагается.",
    );
  else {
    const lines = Array.isArray(req.invoiceLines) ? req.invoiceLines.map(asRow) : undefined;
    if (!lines || !lines.length) {
      hold("vat_rate", "rates-unknown", "Строки счёта недоступны: единая ставка не доказана.");
    } else {
      const refs = lines.map((line) => validRef(line["СтавкаНДС_Key"]));
      if (refs.some((rate) => !rate)) {
        hold("vat_rate", "rates-incomplete", "Не у каждой строки счёта указана ставка НДС.");
      } else {
        const distinct = [...new Set(refs as string[])];
        if (distinct.length > 1) {
          hold("vat_rate", "multi-rate", "В счёте несколько ставок НДС: одна ставка строки не выводится.");
        } else {
          const rate = distinct[0]!;
          if (!req.publishedRateRefs) {
            hold(
              "vat_rate",
              "rate-unverified",
              "Ставка из счёта не сверена с загруженным справочником: GUID не предлагается.",
            );
          } else if (!req.publishedRateRefs.has(rate)) {
            hold(
              "vat_rate",
              "rate-unpublished",
              "Ставка из счёта отсутствует в загруженном справочнике: значение не предлагается.",
            );
          } else {
            hints.push({
              path: rateCol.path,
              value: rate,
              label: "Ставка НДС из счёта-основания" + label + " (справочно, сверьте со строкой платежа).",
              source: "verified_basis",
            });
          }
        }
      }
    }
  }

  const amountCol = req.amountColumn;
  if (!amountCol) hold("vat_amount", "no-amount-column", "В строке расшифровки нет колонки суммы НДС.");
  else if (amountCol.kind !== "decimal")
    hold(
      "vat_amount",
      "incompatible-amount-column",
      "Колонка суммы НДС не денежная: значение туда не предлагается.",
    );
  else if (explicitAmount !== undefined)
    hold(
      "vat_amount",
      "explicit-amount-wins",
      "В строке уже указана сумма НДС: значение счёта не предлагается.",
    );
  else {
    hints.push({
      path: amountCol.path,
      value: money(doc.vat),
      label:
        "Сумма НДС по счёту-основанию" +
        label +
        ": " +
        money(doc.vat) +
        " (справочно, сверьте с НДС строки платежа).",
      source: "verified_basis",
    });
  }

  if (hints.length)
    notes.push(
      "НДС счёта-основания" +
        label +
        " дан для сверки. Это не значение строки платежа. При частичной оплате или другой ставке НДС платежа может отличаться. Приоритет у выписки и явно указанных значений.",
    );
  return { hints, notes, withheld };
}
