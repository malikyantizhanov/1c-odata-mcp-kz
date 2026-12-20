import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import {
  isOwnCurrencyExchange,
  requiresBankSettlement,
} from "../odata/bank-document-amounts.js";
import { buildQuery } from "../odata/query.js";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import {
  currencyByRef,
  rateForDocument,
  refOrNone,
  type CurrencyInfo,
} from "./currency-kz.js";

/**
 * Курс взаиморасчётов в строках документа (РасшифровкаПлатежа платёжек, ПКО/РКО и др.), если он не передан.
 *
 * В форме 1С курс, кратность и сумма взаиморасчётов заполняются при выборе договора; при записи через OData формы нет —
 * поля оставались 0 (прод 09.11.2026: все 19 платёжек по выписке IGS Caspian — курс 0, кратность 0, сумма 0; у
 * бухгалтера в тех же тенговых платёжках — 1, 1, сумма платежа). Здесь — как в форме: валюта взаиморасчётов договора
 * строки (нет договора — валюта документа; у непустого договора без валюты курс не подставляем),
 * курс строго на дату документа из регистра «Курсы валют» (тенге — 1/1; записи на эту дату нет — курс не подставляется, заметка с последним загруженным),
 * сумма взаиморасчётов — сумма платежа (в другой валюте — пересчёт через курсы обеих валют). Явно переданное не трогаем.
 * Курса валюты в 1С нет — поле остаётся пустым и в заметках об этом сказано (сценарий спрашивает бухгалтера).
 *
 * Правило «KZT→KZT — 1/1»: для рабочей строки (сумма > 0) с подтверждёнными тенговыми валютами договора и документа
 * недостающее доводится до 1/1 и равной суммы расчётов, неверная кратность при явно заданном курсе чинится до 1,
 * а явно заданный положительный курс ≠ 1 (устаревшее значение из истории) блокируется понятной ошибкой до записи.
 * KZT не присваивается неизвестной и удалённой валюте, иностранной валюте, операциям обмена валюты,
 * недоступному/удалённому договору, договору без валюты и пустой служебной строке.
 *
 * Технические строки без активного взаиморасчёта (isTechnicalNoSettlementRow) не трогаем вообще:
 * операции без договора (ПереводНаДругойСчет, Прочее* безналичных, выплаты/налоги) с одной служебной
 * расшифровкой без договора, валюты взаиморасчётов, счёта на оплату и настоящего основания — 0/0
 * с нулевой суммой остаётся 0/0, а явная 1/1 с нулевой или справочной суммой пропускается
 * без перекройки и без блока. Валюта взаиморасчётов по одной валюте документа доказанной
 * не считается, договор не требуем. Счета учёта БУ/НУ сами по себе расчёт не подтверждают,
 * ссылка-ведомость фондов/зарплаты в ДокументОснование_Type — не счёт на оплату.
 * Независимо от технической строки недоказанный fallback settleRef=docCur (договор нулевой,
 * валюты нет) не доказывает KZT→KZT для пересчёта или блокировки суммы: в операциях без
 * обязательного взаиморасчёта такая строка тоже возвращается как есть. Обязательные расчёты
 * (Оплата, Возвраты), обмен валюты, явные строки с доказательствами и случай без информации
 * о виде операции идут прежним путём; в остальных доказанных случаях KZT→KZT — 1/1.
 */

const RATE = "КурсВзаиморасчетов";
const MULT = "КратностьВзаиморасчетов";
const SUM = "СуммаВзаиморасчетов";
const CONTRACT = "ДоговорКонтрагента_Key";
const ROW_CURRENCY = "ВалютаВзаиморасчетов_Key";
const DOC_CURRENCY = "ВалютаДокумента_Key";

const low = (v: unknown): string =>
  String(v ?? "")
    .replace(/[{}']/g, "")
    .toLowerCase();
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Тип основания в шапке/строке: ссылка на ведомость, а не на расчётный документ. */
const HEADER_BASIS_TYPE = "ДокументОснование_Type";
/** Окончания типов ведомостей, которые — не счёт на оплату и не доказывают расчёт по договору. */
const AUX_STATEMENT_BASIS_SUFFIX = /(ПеречислениеВФонды|ВозвратВзносов|ЗарплатаКВыплатеОрганизаций)$/;

/**
 * Ссылка на вспомогательную ведомость (перечисление/возврат взносов в фонды,
 * зарплатная ведомость): такой ДокументОснование — не счёт на оплату и сам по себе
 * не подтверждает активный взаиморасчёт в расшифровке платежа.
 */
function isAuxStatementBasis(
  row: Record<string, unknown>,
  header: Record<string, unknown>,
): boolean {
  const t = row[HEADER_BASIS_TYPE] ?? header[HEADER_BASIS_TYPE];
  if (typeof t !== "string" || !t) return false;
  return AUX_STATEMENT_BASIS_SUFFIX.test(t.replace(/^StandardODATA\./, ""));
}

/** Счёт на оплату в строке или шапке — доказательство активного взаиморасчёта. */
const INVOICE_KEYS = ["СчетНаОплату_Key", "СчетНаОплату"];
/** Основание/расчётный документ в строке или шапке — доказательство активного взаиморасчёта. */
const BASIS_KEYS = [
  "ДокументОснование",
  "ДокументОснование_Key",
  "ДокументРасчетовСКонтрагентом",
  "ДокументРасчетовСКонтрагентом_Key",
  "Основание",
  "Сделка",
];
/** Договор в строке или шапке — доказательство активного взаиморасчёта. */
const SETTLEMENT_CONTRACT_KEYS = [CONTRACT, "Договор_Key", "Договор"];
/** Счета учёта расчётов в строке или шапке — доказательство активного взаиморасчёта. */
const SETTLEMENT_ACCOUNT_KEYS = [
  "СчетУчетаРасчетов_Key",
  "СчетУчетаРасчетовСКонтрагентом_Key",
  "СчетУчетаРасчетовСКонтрагентомБУ_Key",
  "СчетУчетаРасчетовСКонтрагентомНУ_Key",
  "СчетУчетаРасчетовПоАвансам_Key",
];

const hasEvidenceValue = (v: unknown): boolean => {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") {
    const t = v.replace(/[{}']/g, "").trim().toLowerCase();
    return t !== "" && t !== "00000000-0000-0000-0000-000000000000";
  }
  if (typeof v === "number") return v !== 0;
  return true;
};

/**
 * Техническая строка без активного взаиморасчёта: общий метод для POST и PATCH
 * (fillSettlementActiveLines идёт через fillSettlementRates).
 *
 * true — когда по виду операции взаиморасчёт договором не регламентирован, а в строке
 * и шапке нет ни договора, ни валюты взаиморасчётов, ни счёта на оплату, ни настоящего
 * основания (ссылка-ведомость фондов/зарплаты в ДокументОснование_Type основанием
 * не считается), ни счетов учёта расчётов: реальные ПереводНаДругойСчет, Прочее*
 * безналичных, выплаты и налоги с одной служебной расшифровкой. Конвертации там нет —
 * строку возвращаем как есть: 0/0 с нулевой суммой не доводим до 1/1, явную 1/1
 * с нулевой или справочной суммой не перекраиваем и не блокируем, договор не требуем,
 * валюту взаиморасчётов по одной валюте документа доказанной не считаем.
 *
 * false — прежний путь без изменений: обязательные расчёты (ОплатаПоставщику,
 * ОплатаПокупателя и возвраты через requiresBankSettlement), отдельный обмен валюты,
 * явные строки с любым доказательством и случай без информации о виде операции
 * (пустой ВидОперации) — в остальных случаях KZT→KZT по-прежнему всегда 1/1.
 */
export function isTechnicalNoSettlementRow(
  entitySet: string | undefined,
  operation: unknown,
  row: Record<string, unknown>,
  header: Record<string, unknown>,
): boolean {
  if (typeof operation !== "string" || !operation) return false;
  if (isOwnCurrencyExchange(operation)) return false;
  if (entitySet && requiresBankSettlement(entitySet, operation)) return false;
  const seen = (key: string): boolean =>
    hasEvidenceValue(row[key]) || hasEvidenceValue(header[key]);
  if (seen(ROW_CURRENCY)) return false;
  if (SETTLEMENT_CONTRACT_KEYS.some(seen)) return false;
  if (INVOICE_KEYS.some(seen)) return false;
  if (
    BASIS_KEYS.some((k) => {
      // Ведомость фондов/зарплаты в ДокументОснование_Type — не основание расчёта.
      if (
        isAuxStatementBasis(row, header) &&
        (k === "ДокументОснование" || k === "ДокументОснование_Key")
      )
        return false;
      return seen(k);
    })
  )
    return false;
  if (SETTLEMENT_ACCOUNT_KEYS.some(seen)) return false;
  return true;
}

/**
 * Недоказанный fallback валюты документа: договор нулевой, явной валюты
 * взаиморасчётов нет, счёта на оплату и настоящего основания нет — одна валюта
 * документа сама по себе не доказывает KZT→KZT. Счета учёта БУ/НУ в шапке/строке —
 * реквизиты учёта, а не подтверждение расчёта по договору; ссылка-ведомость
 * фондов/зарплаты — не счёт на оплату.
 *
 * true — строку вернуть как есть независимо от isTechnicalNoSettlementRow: без
 * пересчёта суммы взаиморасчётов, без блока «а для тенге они всегда равны» и без
 * автоподстановки 1/1. Строгий путь сохраняется для обязательных расчётов
 * (Оплата/Возвраты через requiresBankSettlement), пустого вида операции, явной
 * валюты, договора (у него свой путь), явного счёта на оплату и настоящего основания.
 */
export function isUnprovenDocCurrencyFallback(
  entitySet: string | undefined,
  operation: unknown,
  row: Record<string, unknown>,
  header: Record<string, unknown>,
): boolean {
  if (typeof operation !== "string" || !operation) return false;
  if (isOwnCurrencyExchange(operation)) return false;
  if (entitySet && requiresBankSettlement(entitySet, operation)) return false;
  const seen = (key: string): boolean =>
    hasEvidenceValue(row[key]) || hasEvidenceValue(header[key]);
  // Доказанная валюта расчётов (явная или договора) — не fallback, у неё свой путь.
  if (seen(ROW_CURRENCY)) return false;
  if (SETTLEMENT_CONTRACT_KEYS.some(seen)) return false;
  // Явный счёт на оплату и настоящее основание — активный взаиморасчёт: прежний строгий путь.
  if (INVOICE_KEYS.some(seen)) return false;
  if (!isAuxStatementBasis(row, header) && BASIS_KEYS.some(seen)) return false;
  return true;
}

interface ContractState {
  /** Карточка договора прочиталась. */
  found: boolean;
  /** Договор помечен на удаление. */
  deleted: boolean;
  /** Валюта взаиморасчётов договора (может отсутствовать в карточке). */
  currency: string | undefined;
  /** Организация договора, если поле есть в карточке. */
  org: string | undefined;
  /** Владелец/контрагент договора, если поле есть в карточке. */
  owner: string | undefined;
}

async function probeContract(
  conn: Connection,
  contractSet: string,
  contractRef: string,
): Promise<ContractState> {
  const missing: ContractState = {
    found: false,
    deleted: false,
    currency: undefined,
    org: undefined,
    owner: undefined,
  };
  try {
    // Only select fields published by this configuration. Navigation names
    // such as Owner cannot be used as ordinary fields in a 1C projection.
    const metadata = (await conn.getMetadata()).entities.get(contractSet);
    const published = new Set(metadata?.properties.map((p) => p.name) ?? []);
    const select = [
      "Ref_Key",
      "DeletionMark",
      "ВалютаВзаиморасчетов_Key",
      "Организация_Key",
      "Организация",
      "Owner_Key",
      "Owner",
      "Контрагент_Key",
      "Владелец_Key",
    ].filter((k) => published.has(k));
    const card = (await conn.client.getEntity(
      `${contractSet}(guid'${contractRef.replace(/[{}']/g, "")}')${buildQuery({
        ...(select.length && select.includes("ВалютаВзаиморасчетов_Key")
          ? { select }
          : {}),
      })}`,
    )) as ODataEntity;
    const got = refOrNone(card?.["Ref_Key"]);
    if (!card || got === undefined || low(got) !== low(contractRef))
      return missing;
    return {
      found: true,
      deleted: card["DeletionMark"] === true,
      currency: refOrNone(card["ВалютаВзаиморасчетов_Key"]),
      org: refOrNone(card["Организация_Key"] ?? card["Организация"]),
      owner: refOrNone(
        card["Owner_Key"] ??
          card["Owner"] ??
          card["Контрагент_Key"] ??
          card["Владелец_Key"],
      ),
    };
  } catch {
    return missing;
  }
}

/**
 * Точечный контекст PATCH для строк расшифровки: предыдущие значения тех же строк
 * (по фактическим номерам) и прежняя шапка. Нужен только чтобы при простом PATCH
 * суммы платежа довести сохранённую авто-сумму KZT/KZT за новым платежом — и только
 * там, где текущая пара валют ДОКАЗАНА как KZT/KZT. Для чужих валют, неизвестных,
 * сменённых договора/валюты и несовпадающих номеров строк автоподстановка запрещена.
 */
export interface SettlementPatchContext {
  /** Фактические номера строк части (1…n); без них — порядковые внутри payload. */
  lineNumbers?: number[] | undefined;
  /** Прежние строки тех же номеров (позиционно к rows); нет элемента — связи нет. */
  prevRows?: Array<Record<string, unknown> | undefined> | undefined;
  /** Прежняя шапка (для договорённости, унаследованной от шапки). */
  prevHeader?: Record<string, unknown> | undefined;
}

export async function fillSettlementRates(
  conn: Connection,
  em: EntityMeta,
  payload: Record<string, unknown>,
  patch?: SettlementPatchContext | undefined,
): Promise<{ payload: Record<string, unknown>; notes: string[] }> {
  const meta = await conn.getMetadata();
  const date = String(payload["Date"] ?? "").slice(0, 10);
  const docCur = refOrNone(payload[DOC_CURRENCY]);
  const exchange = isOwnCurrencyExchange(payload["ВидОперации"]);
  const notes = new Set<string>();
  let out = payload;
  const contracts = new Map<string, ContractState>();
  const contractStateOf = async (
    set: string,
    ref: string,
  ): Promise<ContractState> => {
    const key = low(ref);
    let st = contracts.get(key);
    if (!st) {
      st = await probeContract(conn, set, ref);
      contracts.set(key, st);
    }
    return st;
  };
  // Валюты кэшируем на весь вызов: на каждую строку не ходим в каталог повторно.
  const currencyCache = new Map<string, CurrencyInfo | undefined>();
  const cachedCurrencyByRef = async (
    ref: string | undefined,
  ): Promise<CurrencyInfo | undefined> => {
    const key = refOrNone(ref);
    if (!key) return undefined;
    const ck = low(key);
    if (currencyCache.has(ck)) return currencyCache.get(ck);
    const info = await currencyByRef(conn, key);
    currencyCache.set(ck, info);
    return info;
  };
  let docCurInfo: CurrencyInfo | null | undefined;
  const loadDocCurrency = async (): Promise<CurrencyInfo | undefined> => {
    if (docCurInfo === undefined)
      docCurInfo = docCur ? await cachedCurrencyByRef(docCur) : null;
    return docCurInfo ?? undefined;
  };
  for (const prop of em.properties) {
    const m = /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(
      prop.type ?? "",
    );
    const rows = out[prop.name];
    if (!m || !Array.isArray(rows) || !rows.length) continue;
    const rm = meta.entities.get(m[1]!);
    const types = new Map(
      (rm?.properties ?? []).map((p) => [p.name, p.type ?? ""]),
    );
    if (!types.has(RATE)) continue;
    const contractSet = (
      rm?.navigations?.find((n) => n.name === "ДоговорКонтрагента")?.toType ??
      "Catalog_ДоговорыКонтрагентов"
    ).replace(/^StandardODATA\./, "");
    const asType = (name: string, v: number): unknown =>
      types.get(name) === "Edm.String" ? String(v) : v;
    const next: Array<Record<string, unknown>> = [];
    for (const [i, raw] of (rows as Array<Record<string, unknown>>).entries()) {
      // Фактический номер строки части: точечные вызовы передают подмножество строк,
      // порядковый номер внутри него («строка 1») здесь не используется — иначе
      // «строка 10» и «строка 11» в заметках испортятся.
      const rowNo = patch?.lineNumbers?.[i] ?? i + 1;
      const where = `${prop.name}, строка ${rowNo}`;
      const amount = Number(raw["СуммаПлатежа"] ?? raw["Сумма"] ?? 0);
      const hasAmount = amount > 0;
      const explicitRate = Number(raw[RATE] ?? 0) > 0;
      const contractRef = refOrNone(raw[CONTRACT] ?? out[CONTRACT]);
      // Техническая строка без активного взаиморасчёта: по операции договор не положен
      // и доказательств в строке/шапке нет — возвращаем как есть, до чтений каталогов.
      // 0/0 с нулевой суммой не доводим до 1/1, явную 1/1 с чужой справочной суммой
      // не перекраиваем и не блокируем. Обязательные расчёты, обмен, явные строки
      // и вид без информации идут прежним путём ниже.
      if (
        isTechnicalNoSettlementRow(em.entitySet, out["ВидОперации"], raw, out)
      ) {
        next.push(raw);
        continue;
      }
      // Недоказанный fallback валюты документа (isUnprovenDocCurrencyFallback): договор
      // нулевой, валюты взаиморасчётов нет — одна валюта документа не доказывает KZT→KZT.
      // Строку возвращаем как есть даже при счетах учёта БУ/НУ в шапке/строке: без пересчёта
      // суммы, без блока «для тенге они всегда равны», без автоподстановки 1/1.
      if (
        isUnprovenDocCurrencyFallback(
          em.entitySet,
          out["ВидОперации"],
          raw,
          out,
        )
      ) {
        next.push(raw);
        continue;
      }
      // Явный курс при недоступной базе: любое чтение может упасть — тогда строку не трогаем вообще,
      // как раньше (действующий сценарий недоступной базы и явного валютного курса).
      const safe = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
        if (!explicitRate) return fn();
        try {
          return await fn();
        } catch {
          return undefined;
        }
      };
      let contractCurrency: string | undefined;
      let contractUnusable = false;
      if (contractRef) {
        const st = await safe(() => contractStateOf(contractSet, contractRef));
        if (!st || !st.found || st.deleted) contractUnusable = true;
        else {
          contractCurrency = st.currency;
          // Договор из карточки сверяем с шапкой без лишних обращений к каталогам.
          const docOrg = refOrNone(out["Организация_Key"]);
          const docCp = refOrNone(out["Контрагент_Key"]);
          if (docOrg && st.org && low(docOrg) !== low(st.org))
            contractUnusable = true;
          else if (docCp && st.owner && low(docCp) !== low(st.owner))
            contractUnusable = true;
        }
      }
      if (contractUnusable) {
        if (!explicitRate)
          notes.add(
            `Курс взаиморасчётов не заполнен (${where}): договор контрагента недоступен в этой базе ` +
              `(не найден или помечен на удаление). Проверьте договор или передайте ${RATE} и ${MULT} в строке.`,
          );
        next.push(raw);
        continue;
      }
      const declaredRef = refOrNone(raw[ROW_CURRENCY]);
      let declared: CurrencyInfo | undefined;
      if (declaredRef) {
        declared = await safe(() => cachedCurrencyByRef(declaredRef));
        if (!declared) {
          if (!explicitRate)
            notes.add(
              `Курс взаиморасчётов не заполнен (${where}): валюта взаиморасчётов строки не найдена ` +
                `в справочнике «Валюты». Проверьте ссылку или передайте ${RATE} и ${MULT} в строке.`,
            );
          next.push(raw);
          continue;
        }
      }
      if (
        declared &&
        contractCurrency &&
        low(declared.ref) !== low(contractCurrency)
      ) {
        notes.add(
          `Курс взаиморасчётов не заполнен (${where}): валюта взаиморасчётов строки ` +
            `(${declared.name || declared.code}) расходится с валютой договора. Проверьте валюту в строке и договор.`,
        );
        next.push(raw);
        continue;
      }
      const doc = await safe(loadDocCurrency);
      if (explicitRate && doc === undefined && docCur) {
        // Не удалось подтвердить валюту документа (в т.ч. недоступная база) — явную строку не трогаем.
        next.push(raw);
        continue;
      }
      // У непустого договора нет валюты взаиморасчётов — валюту платежа не подставляем.
      if (contractRef && !contractCurrency && !declaredRef) {
        if (!explicitRate)
          notes.add(
            `Курс взаиморасчётов не заполнен (${where}): у договора нет валюты. ` +
              `Проверьте договор или укажите курс вручную.`,
          );
        next.push(raw);
        continue;
      }
      const settleRef =
        declaredRef ?? contractCurrency ?? (contractRef ? undefined : docCur);
      const cur = await safe(() => cachedCurrencyByRef(settleRef));
      if (!cur) {
        next.push(raw);
        continue;
      }
      // Подтверждённая пара KZT→KZT: settlement-строка в тенге И валюта документа в тенге.
      const kztPair =
        hasAmount &&
        !exchange &&
        cur.isTenge &&
        (doc?.isTenge ?? false) &&
        (!declared || declared.isTenge);
      if (kztPair && types.has(SUM) && hasAmount) {
        const sNum = Number(raw[SUM]);
        const sumKept =
          raw[SUM] !== undefined &&
          raw[SUM] !== null &&
          raw[SUM] !== "" &&
          sNum > 0;
        if (sumKept && sNum !== amount) {
          // PATCH простого изменения суммы платежа: новая строка сохранила прежнюю
          // авто-сумму (обе прежние суммы совпадали между собой), связь с той же
          // строкой, валютой и договором стабильна — доводим за новым платежом.
          // Явно заданную отличающуюся сумму не трогаем — отказ ниже.
          // Место — только здесь, при ДОКАЗАННОЙ текущей паре KZT/KZT.
          const prev = patch?.prevRows?.[i];
          if (
            prev &&
            typeof prev === "object" &&
            !Array.isArray(prev) &&
            Object.hasOwn(raw, SUM)
          ) {
            const oldPay = Number(prev["СуммаПлатежа"] ?? prev["Сумма"] ?? 0);
            const oldSum = Number(prev[SUM]);
            const newC = refOrNone(raw[CONTRACT]) ?? refOrNone(out[CONTRACT]);
            const oldC =
              refOrNone(prev[CONTRACT]) ??
              refOrNone(patch?.prevHeader?.[CONTRACT]) ??
              refOrNone(out[CONTRACT]);
            const docNew = refOrNone(out[DOC_CURRENCY]);
            const docOld =
              refOrNone(patch?.prevHeader?.[DOC_CURRENCY]) ?? docNew;
            const stable =
              oldPay > 0 &&
              oldSum === oldPay &&
              sNum === oldSum &&
              amount !== oldPay &&
              low(newC ?? "") === low(oldC ?? "") &&
              low(refOrNone(raw[ROW_CURRENCY]) ?? "") ===
                low(refOrNone(prev[ROW_CURRENCY]) ?? "") &&
              low(docNew ?? "") === low(docOld ?? "");
            if (stable) {
              raw[SUM] = raw["СуммаПлатежа"] ?? raw["Сумма"];
              notes.add(
                `${where}: сумма расчётов обновлена за суммой платежа.`,
              );
            } else
              throw new InputError(
                `${where}: сумма расчётов ${sNum} не равна сумме платежа ${amount}, ` +
                  `а для тенге они всегда равны. Исправьте сумму или уберите её — подставим сами.`,
              );
          } else
            throw new InputError(
              `${where}: сумма расчётов ${sNum} не равна сумме платежа ${amount}, ` +
                `а для тенге они всегда равны. Исправьте сумму или уберите её — подставим сами.`,
            );
        }
      }
      if (explicitRate) {
        // Явный курс: валюту не пересчитываем. Для KZT→KZT курс обязан быть ровно 1 —
        // устаревшее значение из истории блокируем до записи, кратность чиним до 1.
        if (!kztPair) {
          next.push(raw);
          continue;
        }
        const rateNum = Number(raw[RATE]);
        if (rateNum !== 1)
          throw new InputError(
            `${where}: для KZT→KZT курс всегда 1 с кратностью 1. ` +
              `Исправьте ${RATE} на 1 или уберите курс — подставим сами.`,
          );
        const row: Record<string, unknown> = { ...raw };
        if (types.has(MULT) && Number(raw[MULT]) !== 1) {
          row[MULT] = asType(MULT, 1);
          notes.add(
            `${where}: ${MULT} исправлена на 1 — для тенгового договора и тенговой валюты документа ` +
              `кратность всегда 1 (курс уже задан явно).`,
          );
        }
        if (types.has(SUM) && hasAmount) {
          const s = raw[SUM];
          if (s === undefined || s === null || s === "") row[SUM] = amount;
        }
        next.push(row);
        continue;
      }
      if (exchange && cur.isTenge) {
        notes.add(
          `Курс взаиморасчётов не заполнен (${where}): операция обмена валюты — курс 1/1 не подставляется. ` +
            `Передайте ${RATE} и ${MULT} в строке явно.`,
        );
        next.push(raw);
        continue;
      }
      if (!hasAmount && cur.isTenge) {
        // Пустая служебная строка (нулевые суммы) — KZT 1/1 не присваиваем.
        next.push(raw);
        continue;
      }
      const rate = await rateForDocument(conn, cur, date);
      const onDate =
        !rate || cur.isTenge || String(rate.period ?? "").slice(0, 10) === date;
      if (rate && !onDate) {
        // курс только на дату документа: запись от более ранней даты — курс не загрузили (в базах курс есть на каждый
        // календарный день, и на выходные тоже) — не подставляем устаревший молча
        notes.add(
          `Курс взаиморасчётов не заполнен: в 1С нет курса ${cur.name || cur.code} на дату документа ${date} ` +
            `(последний загруженный — ${rate.rate} от ${String(rate.period ?? "").slice(0, 10)}). Загрузите курс на эту ` +
            "дату в 1С или передайте КурсВзаиморасчетов и КратностьВзаиморасчетов в строке.",
        );
        next.push(raw);
        continue;
      }
      if (!rate) {
        notes.add(
          `Курс взаиморасчётов не заполнен: в 1С нет курса ${cur.name || cur.code} на ${date}. Загрузите курсы валют ` +
            "или передайте КурсВзаиморасчетов и КратностьВзаиморасчетов в строке.",
        );
        next.push(raw);
        continue;
      }
      const row: Record<string, unknown> = {
        ...raw,
        [RATE]: asType(RATE, rate.rate),
      };
      if (types.has(MULT)) row[MULT] = asType(MULT, rate.multiplier);
      if (types.has(SUM) && !(Number(raw[SUM] ?? 0) > 0) && hasAmount) {
        if (!docCur || low(docCur) === low(cur.ref)) row[SUM] = amount;
        else {
          const dc = await cachedCurrencyByRef(docCur);
          const dr = dc ? await rateForDocument(conn, dc, date) : undefined;
          if (dr)
            row[SUM] = round2(
              ((amount * dr.rate) / dr.multiplier) *
                (rate.multiplier / rate.rate),
            );
          else
            notes.add(
              `Сумма взаиморасчётов строки ${rowNo} не пересчитана: нет курса валюты документа на ${date}.`,
            );
        }
      }
      if (!cur.isTenge)
        notes.add(
          `Курс взаиморасчётов: ${cur.name || cur.code} ${rate.rate} за ${rate.multiplier} — курс из 1С на дату документа ` +
            `${date}. Если по договору или в банке другой курс — передайте его явно.`,
        );
      next.push(row);
    }
    out = { ...out, [prop.name]: next };
  }
  return { payload: out, notes: [...notes] };
}

/**
 * Точечное заполнение активных строк новой REST-ветки (POST/PATCH …/lines): только указанные строки,
 * несвязанные старые не трогаем. Фактические номера строк и прежние значения уходят в общий метод —
 * он нумерует заметки сразу правильно (замена «строка 1» через split портила бы «строку 10»).
 */
export async function fillSettlementActiveLines(
  conn: Connection,
  em: EntityMeta,
  header: Record<string, unknown>,
  table: string,
  rows: Array<Record<string, unknown>>,
  lineNumbers: number[],
  patch?: Omit<SettlementPatchContext, "lineNumbers"> | undefined,
): Promise<{ rows: Array<Record<string, unknown>>; notes: string[] }> {
  if (!rows.length) return { rows, notes: [] };
  // Один вызов общего метода на все активные строки: кэши договоров/валют внутри
  // fillSettlementRates делятся, лишних обращений к 1С на однотипных строках нет.
  // В header лежат только реквизиты шапки (без других таблиц) — несвязанные части не трогаем.
  const filled = await fillSettlementRates(
    conn,
    em,
    { ...header, [table]: rows },
    { ...patch, lineNumbers },
  );
  const out = (
    Array.isArray(filled.payload[table])
      ? (filled.payload[table] as Array<Record<string, unknown>>)
      : rows
  ).slice(0, rows.length);
  while (out.length < rows.length) out.push(rows[out.length]!);
  return { rows: out, notes: filled.notes };
}
