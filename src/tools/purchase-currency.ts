import type { Connection } from "../context.js";
import { CATALOGS } from "../config/mapping.js";
import { EMPTY_GUID, guidValue, sameRef } from "../odata/guid.js";
import { odataGuid } from "../odata/query.js";
import { currencyByRef, rateForDocument, type CurrencyInfo } from "./currency-kz.js";

/**
 * Валюта «Поступления товаров и услуг» из договора (оба пути записи: профильный
 * write.purchase.create_services_receipt и общий REST write.document.create_document).
 *
 * Картина из двух живых подключений: в 1С у накладных бухгалтера есть ВалютаДокумента_Key,
 * в сохранённых исходных запросах явной валюты нет, но выбран ДоговорКонтрагента_Key с
 * ВалютаВзаиморасчетов_Key на активный Catalog_Валюты (Code «398»). Договор активный, не папка,
 * Owner совпадает с Контрагент_Key, Организация та же; ВидДоговора — «СПоставщиком» или «Прочее».
 * При воспроизведении оба пути отдавали квитанцию без валюты, курса и кратности — форма 1С при
 * записи через OData их не подставляет, поэтому определяем валюту на предпросмотре.
 *
 * Правила (повторное использование существующего решения подготовки валюты):
 * - только Document_ПоступлениеТоваровУслуг; другие виды не трогаем;
 * - источник валюты — только проверенный чтением договор: не удалён, не папка, владелец
 *   совпадает с контрагентом документа, организация совпадает (когда обе стороны известны),
 *   валюта взаиморасчётов — ссылка на существующую неудалённую карточку Catalog_Валюты;
 * - явную валюту не перезаписываем; доказанный конфликт явной валюты с валютой договора —
 *   вопрос с объяснением (mismatch), а не тихая замена;
 * - курс/кратность не трогаем, если заданы; тенге — 1/1 (КратностьВзаиморасчетов — с учётом
 *   типа поля в $metadata: Int64 в 1С часто строка «1»); чужая валюта — только курс из
 *   регистра «Курсы валют» на дату документа (rateForDocument), 1:1 не подставляем;
 * - нет доказательств (нет договора, договор/валюта не читаются, справочники отключены) —
 *   payload не меняем и ничего не ломаем.
 */

export const PURCHASE_RECEIPT_SET = "Document_ПоступлениеТоваровУслуг";

const CURRENCY_KEY = "ВалютаДокумента_Key";
const RATE_KEY = "КурсВзаиморасчетов";
const MULT_KEY = "КратностьВзаиморасчетов";
const CONTRACT_KEY = "ДоговорКонтрагента_Key";
const COUNTERPARTY_KEY = "Контрагент_Key";
const ORG_KEY = "Организация_Key";

export interface PurchaseCurrencyResult {
  /** Итоговая шапка (новый объект; входной не меняется). */
  payload: Record<string, unknown>;
  notes: string[];
  /** Доказанный конфликт явной валюты с валютой договора — вопрос пользователю. */
  mismatch?: string | undefined;
  /** Валюта документа после применения (явная или из договора), если подтверждена. */
  currency?: CurrencyInfo | undefined;
}

const validRef = (v: unknown): string | undefined => {
  const id = guidValue(v);
  return id && id !== EMPTY_GUID ? id : undefined;
};

const hasRate = (payload: Record<string, unknown>): boolean => Number(payload[RATE_KEY] ?? 0) > 0;

const currencyLabel = (c: CurrencyInfo): string =>
  [c.name || undefined, c.code || undefined].filter(Boolean).join(" ") || c.ref;

export async function ensurePurchaseCurrency(
  conn: Connection,
  entitySet: string,
  header: Record<string, unknown>,
): Promise<PurchaseCurrencyResult> {
  const passthrough = (): PurchaseCurrencyResult => ({ payload: header, notes: [] });
  if (entitySet !== PURCHASE_RECEIPT_SET) return passthrough();
  let meta: Awaited<ReturnType<Connection["getMetadata"]>>;
  let available: ReadonlySet<string>;
  try {
    meta = await conn.getMetadata();
    available = await conn.available();
  } catch {
    return passthrough();
  }
  const em = meta.entities.get(entitySet);
  const props = new Set((em?.properties ?? []).map((p) => p.name));
  if (!props.has(CURRENCY_KEY)) return passthrough();
  const contractSet = CATALOGS.contracts.find((s) => available.has(s));
  const currencySet = CATALOGS.currencies.find((s) => available.has(s));
  if (!contractSet || !currencySet) return passthrough();

  const explicitRef = validRef(header[CURRENCY_KEY]);
  const contractRef = validRef(header[CONTRACT_KEY]);
  const cpRef = validRef(header[COUNTERPARTY_KEY]);
  const orgRef = validRef(header[ORG_KEY]);
  const date = String(header["Date"] ?? "").slice(0, 10);
  const dateSet = /^\d{4}-\d{2}-\d{2}$/.test(date);

  // Явная валюта и валюта договора читаются параллельно: независимые карточки.
  const [explicit, contract] = await Promise.all([
    explicitRef ? currencyByRef(conn, explicitRef).catch(() => undefined) : Promise.resolve(undefined),
    contractRef
      ? readContract(conn, meta, contractSet, contractRef, cpRef, orgRef)
      : Promise.resolve(undefined),
  ]);
  const contractCurrency = contract?.currencyRef
    ? await currencyByRef(conn, contract.currencyRef).catch(() => undefined)
    : undefined;

  const notes: string[] = [];
  if (explicit && contractCurrency && !sameRef(explicit.ref, contractCurrency.ref)) {
    const mismatch =
      `Валюта документа ${currencyLabel(explicit)} отличается от валюты взаиморасчётов договора ` +
      `«${contract!.name}» (${currencyLabel(contractCurrency)}). 1С ведёт взаиморасчёты в валюте договора — ` +
      `оставлена явная валюта ${currencyLabel(explicit)}, курс не подставлен. ` +
      `Проверьте договор или валюту: какая валюта должна быть в накладной?`;
    return { payload: header, notes, mismatch, currency: explicit };
  }

  const currency = explicit ?? contractCurrency ?? undefined;
  if (!currency) {
    if (contract && !contractCurrency)
      notes.push(
        `Валюта договора «${contract.name}» не подтверждена справочником «Валюты» — ` +
          `ВалютаДокумента не подставлена, проверьте карточку договора в 1С.`,
      );
    return { payload: header, notes, currency: undefined };
  }

  const out: Record<string, unknown> = { ...header };
  if (!explicit && contract && contractCurrency) {
    out[CURRENCY_KEY] = contractCurrency.ref;
    notes.push(
      `Валюта документа ${currencyLabel(contractCurrency)} — из договора «${contract.name}» ` +
        `(валюта взаиморасчётов; вид договора «${contract.kind}»).`,
    );
  }
  if (props.has(RATE_KEY) && !hasRate(out)) {
    if (currency.isTenge) {
      out[RATE_KEY] = 1;
      if (props.has(MULT_KEY)) out[MULT_KEY] = multiplicityOf(meta, entitySet, 1);
    } else if (!dateSet) {
      notes.push(
        `Курс взаиморасчётов ${currencyLabel(currency)} не заполнен: нет даты документа — ` +
          `курс берётся из регистра «Курсы валют» на дату. Передайте дату или курс явно.`,
      );
    } else {
      const rate = await rateForDocument(conn, currency, date).catch(() => undefined);
      if (rate) {
        out[RATE_KEY] = rate.rate;
        if (props.has(MULT_KEY)) out[MULT_KEY] = multiplicityOf(meta, entitySet, rate.multiplier);
        notes.push(
          `Курс взаиморасчётов ${currencyLabel(currency)} ${rate.rate} за ${rate.multiplier} — ` +
            `курс из 1С на дату документа ${date}. Если по договору или в банке другой курс — передайте его явно.`,
        );
      } else {
        notes.push(
          `Курс взаиморасчётов не заполнен: в 1С нет курса ${currencyLabel(currency)} на ${date} ` +
            `(или там только курс 1 — курсы не загружены). Загрузите курс на эту дату в 1С или передайте ` +
            `${RATE_KEY} и ${MULT_KEY} явно; 1:1 для валютного документа не подставляем.`,
        );
      }
    }
  }
  return { payload: out, notes, currency };
}

interface ProvenContract {
  name: string;
  kind: string;
  currencyRef: string;
}

const publishedIn = (
  meta: Awaited<ReturnType<Connection["getMetadata"]>>,
  set: string,
  name: string,
): boolean => meta.entities.get(set)?.properties?.some((p) => p.name === name) ?? false;

/** Договор чтением: активный, не папка, владелец — контрагент документа, организация та же. Иначе — undefined. */
async function readContract(
  conn: Connection,
  meta: Awaited<ReturnType<Connection["getMetadata"]>>,
  contractSet: string,
  contractRef: string,
  cpRef: string | undefined,
  orgRef: string | undefined,
): Promise<ProvenContract | undefined> {
  let card: Record<string, unknown>;
  try {
    card = (await conn.client.getEntity(`${contractSet}(${odataGuid(contractRef)})`)) as Record<
      string,
      unknown
    >;
  } catch {
    return undefined;
  }
  if (validRef(card["Ref_Key"]) !== contractRef) return undefined;
  if (card["IsFolder"] === true) return undefined;
  if (card["DeletionMark"] === true) return undefined;
  if (publishedIn(meta, contractSet, "DeletionMark") && card["DeletionMark"] !== false) return undefined;
  if (!cpRef) return undefined;
  // Владелец не опубликован или не прочитан — подтвердить нельзя, валюту не трогаем.
  if (!publishedIn(meta, contractSet, "Owner_Key") && !publishedIn(meta, contractSet, "Owner"))
    return undefined;
  const owner = validRef(card["Owner_Key"]) ?? validRef(card["Owner"]);
  if (!owner || !sameRef(owner, cpRef)) return undefined;
  const cardOrg = validRef(card[ORG_KEY]);
  if (cardOrg && orgRef && !sameRef(cardOrg, orgRef)) return undefined;
  const currencyRef = validRef(card["ВалютаВзаиморасчетов_Key"]);
  if (!currencyRef) return undefined;
  return {
    name: String(card["Description"] ?? contractRef),
    kind: String(card["ВидДоговора"] ?? ""),
    currencyRef,
  };
}

/** Кратность с учётом типа поля в $metadata: Int64 в 1С часто идёт строкой «1». */
function multiplicityOf(
  meta: Awaited<ReturnType<Connection["getMetadata"]>>,
  entitySet: string,
  value: number,
): number | string {
  const type = meta.entities.get(entitySet)?.properties?.find((p) => p.name === MULT_KEY)?.type;
  return type === "Edm.String" ? String(value) : value;
}
