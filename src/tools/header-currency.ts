import type { Connection } from "../context.js";
import { CATALOGS } from "../config/mapping.js";
import { guidValue, isEmptyReferenceValue, sameRef } from "../odata/guid.js";
import { odataGuid } from "../odata/query.js";
import { currencyByRef, rateForDocument, type CurrencyInfo } from "./currency-kz.js";

/**
 * Валюта, курс и кратность шапки ЛЮБОГО документа с курсом взаиморасчётов
 * (общий путь записи: write.document.create_document / copy_document и REST
 * /v1/documents) — из проверенного чтением договора, а не из дефолта базы.
 *
 * Мотивация — реальные записи без курса/кратности: счета поставщика и
 * счета-фактуры через create_document без курса и кратности (часто и без валюты
 * документа при активном договоре, контрагенте, организации и валюте 398),
 * копия с 0/0. Форма 1С при записи через OData курс не подставляет.
 *
 * Правила (только шапка, табличные части и платежи не трогаем):
 * - работает для любого набора, где $metadata публикует ВалютаДокумента_Key,
 *   КурсВзаиморасчетов и ДоговорКонтрагента_Key (+ Контрагент_Key для проверки
 *   владельца); остальных наборов не касается (сквозной проход без чтений);
 * - источник валюты — только проверенный чтением договор: не удалён, не папка,
 *   владелец совпадает с контрагентом документа, организация совпадает (когда
 *   обе стороны известны), валюта взаиморасчётов — ссылка на существующую
 *   неудалённую карточку Catalog_Валюты; неподтверждённые поля не трогаем;
 * - явную валюту не перезаписываем; доказанный конфликт явной валюты с валютой
 *   договора — вопрос с объяснением (mismatch), а не тихая замена;
 * - курс/кратность не трогаем, если заданы; тенге — 1/1 (Кратность — с учётом
 *   типа поля в $metadata: Int64 в 1С часто строка «1»); чужая валюта — только
 *   курс из регистра «Курсы валют» на дату документа (rateForDocument), 1:1 не
 *   подставляем; тип курса — всегда число (Edm.Double);
 * - явное положительное противоречие при доказанных KZT документа и KZT
 *   взаиморасчётов (курс/кратность > 0 и ≠ 1) — rateMismatch: причина до записи,
 *   молча оставлять его в записи или игнорировать запрещено; нулевая заглушка
 *   (0 из образца/копии) противоречием не считается — перезаполняется 1/1;
 * - нет доказательств (нет договора, договор/валюта не читаются, справочники
 *   отключены) — payload не меняем и ничего не ломаем.
 */

const CURRENCY_KEY = "ВалютаДокумента_Key";
const RATE_KEY = "КурсВзаиморасчетов";
const MULT_KEY = "КратностьВзаиморасчетов";
const CONTRACT_KEY = "ДоговорКонтрагента_Key";
const COUNTERPARTY_KEY = "Контрагент_Key";
const ORG_KEY = "Организация_Key";

export interface HeaderCurrencyResult {
  /** Итоговая шапка (новый объект; входная не меняется). */
  payload: Record<string, unknown>;
  notes: string[];
  /** Доказанный конфликт явной валюты с валютой договора — вопрос пользователю. */
  mismatch?: string | undefined;
  /** Явный курс/кратность против подтверждённых KZT документа и KZT взаиморасчётов — причина до записи. */
  rateMismatch?: string | undefined;
  /** Валюта документа после применения (явная или из договора), если подтверждена. */
  currency?: CurrencyInfo | undefined;
}

const validRef = (v: unknown): string | undefined => {
  if (v === undefined || isEmptyReferenceValue(v)) return undefined;
  return guidValue(v);
};

/** Отсутствующее значение валюты: нет ключа, null/undefined, пустая строка или пустой GUID. */
const absentRef = (v: unknown): boolean => v === undefined || isEmptyReferenceValue(v);

const hasRate = (payload: Record<string, unknown>): boolean => Number(payload[RATE_KEY] ?? 0) > 0;

const currencyLabel = (c: CurrencyInfo): string =>
  [c.name || undefined, c.code || undefined].filter(Boolean).join(" ") || c.ref;

export async function ensureHeaderCurrency(
  conn: Connection,
  entitySet: string,
  header: Record<string, unknown>,
): Promise<HeaderCurrencyResult> {
  const passthrough = (): HeaderCurrencyResult => ({ payload: header, notes: [] });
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
  // Общий путь — только для документов с курсом в шапке; иначе не наш случай.
  if (!props.has(CURRENCY_KEY) || !props.has(RATE_KEY)) return passthrough();
  if (!props.has(CONTRACT_KEY) || !props.has(COUNTERPARTY_KEY)) return passthrough();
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
  // Явное значение есть (не отсутствие и не пустой GUID), но справочник «Валюты»
  // его не подтвердил (нет карточки, пометка на удаление): чужая непроверенная ссылка —
  // не отсутствие. Валюту из договора не подставляем, шапку не трогаем.
  if (!absentRef(header[CURRENCY_KEY]) && !explicit) {
    notes.push(
      `Валюта документа не подтверждена справочником «Валюты» — оставлена как есть, ` +
        `валюта из договора не подставлена. Проверьте карточку валюты в 1С.`,
    );
    return { payload: header, notes, currency: undefined };
  }
  if (explicit && contractCurrency && !sameRef(explicit.ref, contractCurrency.ref)) {
    const mismatch =
      `Валюта документа ${currencyLabel(explicit)} отличается от валюты взаиморасчётов договора ` +
      `«${contract!.name}» (${currencyLabel(contractCurrency)}). 1С ведёт взаиморасчёты в валюте договора — ` +
      `оставлена явная валюта ${currencyLabel(explicit)}, курс не подставлен. ` +
      `Проверьте договор или валюту: какая валюта должна быть в документе?`;
    return { payload: header, notes, mismatch, currency: explicit };
  }

  const currency = explicit ?? contractCurrency ?? undefined;
  // Тенге: курс всегда 1, кратность всегда 1. Явное положительное значение,
  // отличное от 1/1, при подтверждённых KZT документа и KZT взаиморасчётов —
  // противоречие: молча оставлять его в записи нельзя, нужна причина до записи.
  // Нулевая заглушка (0 из образца/копии) противоречием не считается — ниже она
  // перезаполняется 1/1.
  const explicitRateVal = Number(header[RATE_KEY]);
  const explicitMultVal = Number(header[MULT_KEY]);
  const explicitRateSet = Number.isFinite(explicitRateVal) && explicitRateVal > 0;
  const explicitMultSet = Number.isFinite(explicitMultVal) && explicitMultVal > 0;
  if (
    currency?.isTenge &&
    contract &&
    contractCurrency?.isTenge &&
    ((explicitRateSet && explicitRateVal !== 1) || (explicitMultSet && explicitMultVal !== 1))
  ) {
    const rateMismatch =
      `Документ и договор в тенге (валюта взаиморасчётов — ${currencyLabel(contractCurrency)}): ` +
      `курс взаиморасчётов всегда 1, кратность 1. Передано ${RATE_KEY}=${String(header[RATE_KEY])}, ` +
      `${MULT_KEY}=${String(header[MULT_KEY])} — для тенге такие значения не записываются. ` +
      `Уберите курс и кратность (для тенге всегда 1/1) или смените валюту, если взаиморасчёты валютные.`;
    return { payload: header, notes, rateMismatch, currency };
  }
  if (!currency) {
    if (contract && !contractCurrency)
      notes.push(
        `Валюта договора «${contract.name}» не подтверждена справочником «Валюты» — ` +
          `${CURRENCY_KEY} не подставлена, проверьте карточку договора в 1С.`,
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
  // Тенге с уже заданным курсом 1: пропущенная или нулевая кратность — тоже 1.
  // Только при доказанных KZT документа и KZT взаиморасчётов; противоречие 1/100
  // выше уже вернуло rateMismatch, сюда оно не доходит.
  if (currency?.isTenge && contract && contractCurrency?.isTenge && props.has(MULT_KEY)) {
    const mult = Number(out[MULT_KEY]);
    if (!Number.isFinite(mult) || mult <= 0) out[MULT_KEY] = multiplicityOf(meta, entitySet, 1);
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
