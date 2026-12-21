import { CATALOGS } from "../../config/mapping.js";
import type { Connection } from "../../context.js";
import { minorUnits } from "../../odata/document-totals.js";
import { EMPTY_GUID, guidValue, sameRef } from "../../odata/guid.js";
import { fetchAll, fetchByKeys } from "../../odata/pagination.js";
import { and, buildQuery, cmp, odataGuid, or } from "../../odata/query.js";
import type { DocumentFields, Row } from "./document-fields.js";
import { contractActiveOn } from "../../odata/contracts.js";
import { ownerFieldOf } from "../../odata/owner.js";
import { BREAKDOWN, ROW_AMOUNT, expectedPaymentOperation } from "./payment-basis.js";

/**
 * Счета учёта расчётов (БУ) в строках платёжки/кассы берутся не из кодов и не
 * из истории, а только из регистра сведений
 * «InformationRegister_СчетаУчетаРасчетовСКонтрагентами» этой базы (только GET).
 *
 * Ключи регистра: Организация_Key, Контрагент_Key, Договор_Key (нулевой GUID —
 * общая настройка) и ВидРасчетовПоДоговору (строка-перечисление:
 * РасчетыВВалютеРегламентированногоУчета, РасчетыВИностраннойВалюте или пустая
 * строка — настройка по умолчанию). Поля со счетами зависят от стороны:
 * входящая ОплатаПокупателя — СчетУчетаРасчетовСПокупателем_Key и
 * СчетУчетаАвансовПолученных_Key, исходящая ОплатаПоставщику —
 * СчетУчетаРасчетовСПоставщиком_Key и СчетУчетаАвансовВыданных_Key (ссылки на
 * ChartOfAccounts_Типовой). В строках обязательны СчетУчетаРасчетовСКонтрагентомБУ_Key
 * и СчетУчетаРасчетовПоАвансам_Key — но только те колонки, что опубликованы в
 * метаданных этой схемы. План счетов заранее неизвестен, пустой аванс в
 * регистре — тоже значение, а не повод выдумывать ссылку.
 *
 * Правило подстановки: среди применимых записей (без чужих организации,
 * контрагента и договора) побеждает самая частная настройка; при известном
 * типе расчётов смотрятся записи этого типа и по умолчанию, иначе требуется
 * единогласие по всем типам. Кандидат пишется, только если обе ссылки
 * подтверждены активными счетами Типового (не помечен, не группа, не
 * забалансовый). Иначе — только типизированный вопрос, готовой записи нет.
 * Явные значения строк не перезаписываются; образец и история не читаются.
 */

export const SETTLEMENT_REGISTER = "InformationRegister_СчетаУчетаРасчетовСКонтрагентами";
export const BU_SETTLE = "СчетУчетаРасчетовСКонтрагентомБУ_Key";
export const BU_ADVANCE = "СчетУчетаРасчетовПоАвансам_Key";
const SETTLEMENT_SUM = "СуммаВзаиморасчетов";
const CONTRACT_CURRENCY = "ВалютаВзаиморасчетов_Key";
const KIND_DEFAULT = "";
const KIND_REGULATED = "РасчетыВВалютеРегламентированногоУчета";
const KIND_FOREIGN = "РасчетыВИностраннойВалюте";
const CHART = "ChartOfAccounts_Типовой";
const ZERO = EMPTY_GUID;
/** Потолок отбора настроек: больше строк — отбор неполный, единогласие недоказуемо. */
export const SETTLEMENT_RULE_LIMIT = 200;

const BUYER_FIELDS = {
  settle: "СчетУчетаРасчетовСПокупателем_Key",
  advance: "СчетУчетаАвансовПолученных_Key",
};
const SUPPLIER_FIELDS = {
  settle: "СчетУчетаРасчетовСПоставщиком_Key",
  advance: "СчетУчетаАвансовВыданных_Key",
};
const BUYER_OPS = new Set(["ОплатаПокупателя", "ВозвратДенежныхСредствПокупателю"]);
const SUPPLIER_OPS = new Set(["ОплатаПоставщику", "ВозвратДенежныхСредствПоставщиком"]);

export interface SettlementHint {
  path: string;
  value: string;
  label: string;
  source: string;
}

export interface SettlementBlock {
  field: string;
  label: string;
  text: string;
}

const norm = (value: unknown): string | undefined => {
  const id = guidValue(value);
  return id && id !== EMPTY_GUID ? id : undefined;
};

const vidOf = (row: Row): string => String(row["ВидРасчетовПоДоговору"] ?? "").trim();

const pairKey = (settle: string | undefined, advance: string | undefined): string =>
  (settle ?? "") + "|" + (advance ?? "");

/** Активность счёта подтверждена строками самого Типового; отсутствие колонки — не признак. */
const chartDead = (card: Row): boolean =>
  card.DeletionMark === true ||
  card.IsFolder === true ||
  card["ЭтоГруппа"] === true ||
  card["Забалансовый"] === true;

const parseSum = (value: unknown): bigint | undefined => {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const text = String(value)
    .replace(/[ \u00a0\u202f]/g, "")
    .replace(",", ".");
  if (!text || !/^[+-]?\d+(\.\d{1,2})?$/.test(text)) return undefined;
  try {
    return minorUnits(text) ?? undefined;
  } catch {
    return undefined;
  }
};

type SettlementInput = {
  conn: Connection;
  schema: DocumentFields;
  operation: unknown;
  org?: string | undefined;
  counterparty?: string | undefined;
  /** Договор из проверенного основания; проверка основания не выполнялась — proofRan=false. */
  contractId?: string | undefined;
  proofRan: boolean;
  docCurrencyRef?: string | undefined;
  tengeRef?: string | undefined;
  writeWith: { args: Row; rest: { body: Row } };
  resolvedFields: Row;
  direct?: { date: string; source: Row };
};

/** A payment without an invoice needs separate evidence. Never infer a contract or a currency. */
async function verifiedDirectPayment(opts: SettlementInput, rows: Row[]): Promise<boolean> {
  if (
    !opts.direct ||
    opts.operation !== expectedPaymentOperation(opts.schema.entitySet) ||
    !norm(opts.org) ||
    !norm(opts.counterparty) ||
    !norm(opts.tengeRef) ||
    !sameRef(opts.docCurrencyRef, opts.tengeRef)
  )
    return false;
  const { source, date } = opts.direct;
  const linked = (r: Row) =>
    Object.entries(r).some(
      ([name, value]) =>
        /^(?:basis(?:Ref|Document)?|sampleRef|СчетНаОплату(?:_Key)?|ДокументОснование(?:_Key|_Type)?|ДокументРасчетовСКонтрагентом(?:_Key|_Type)?|Сделка(?:_Key|_Type)?)$/i.test(
          name,
        ) &&
        value != null &&
        value !== "" &&
        value !== ZERO &&
        value !== "StandardODATA.Undefined",
    );
  if (linked(source) || linked(opts.resolvedFields) || linked(opts.writeWith.args) || rows.some(linked))
    return false;
  if (!rows.some((r) => !norm(r[BU_SETTLE]) || !norm(r[BU_ADVANCE]))) return false;
  const total = parseSum(opts.resolvedFields.СуммаДокумента);
  const contract = norm(rows[0]?.ДоговорКонтрагента_Key);
  if (!contract || !total || total <= 0n) return false;
  let sum = 0n;
  for (const row of rows) {
    const payment = parseSum(row[ROW_AMOUNT]);
    if (
      norm(row.ДоговорКонтрагента_Key) !== contract ||
      payment === undefined ||
      payment <= 0n ||
      [row.КурсВзаиморасчетов, row.КратностьВзаиморасчетов].some(
        (v) => v !== undefined && parseSum(v) !== 100n,
      )
    )
      return false;
    sum += payment;
  }
  if (sum !== total) return false;
  const cols = opts.schema.tables.get(BREAKDOWN);
  if ([BU_SETTLE, BU_ADVANCE].some((k) => cols?.find((c) => c.param.onec === k)?.param.target !== CHART))
    return false;
  const meta = await opts.conn.getMetadata();
  const available = await opts.conn.available();
  const contractSet = CATALOGS.contracts.find((s) => available.has(s));
  if (!contractSet) return false;
  const owner = ownerFieldOf(meta.entities.get(contractSet)?.properties ?? []);
  if (!owner) return false;
  const card = async (set: string, ref: string, more: string[] = []) => {
    if (!available.has(set)) return;
    const props = new Set(meta.entities.get(set)?.properties.map((p) => p.name));
    if (!props.has("Ref_Key") || !props.has("DeletionMark")) return;
    const select = ["Ref_Key", "DeletionMark", "IsFolder", "ЭтоГруппа", "Организация_Key", ...more].filter(
      (k) => props.has(k),
    );
    const found = await opts.conn.client.getEntity(set + "(" + odataGuid(ref) + ")" + buildQuery({ select }));
    if (
      !sameRef(found.Ref_Key, ref) ||
      found.DeletionMark !== false ||
      (props.has("IsFolder") && found.IsFolder !== false) ||
      (props.has("ЭтоГруппа") && found.ЭтоГруппа !== false) ||
      (norm(found.Организация_Key) && !sameRef(found.Организация_Key, opts.org))
    )
      return;
    return found;
  };
  const [organization, party, deal] = await Promise.all([
    card("Catalog_Организации", opts.org!),
    card("Catalog_Контрагенты", opts.counterparty!),
    card(contractSet, contract, [
      owner.field,
      owner.field + "_Type",
      "ВидДоговора",
      CONTRACT_CURRENCY,
      "ДатаНачалаДействияДоговора",
      "ДатаОкончанияДействияДоговора",
    ]),
  ]);
  if (
    !organization ||
    !party ||
    !deal ||
    !sameRef(deal.Организация_Key, opts.org) ||
    !sameRef(deal[owner.field], opts.counterparty) ||
    (owner.kind === "composite" &&
      String(deal[owner.field + "_Type"]).replace(/^StandardODATA\./, "") !== "Catalog_Контрагенты") ||
    deal.ВидДоговора !== (opts.operation === "ОплатаПокупателя" ? "СПокупателем" : "СПоставщиком") ||
    !sameRef(deal[CONTRACT_CURRENCY], opts.tengeRef) ||
    !contractActiveOn(deal, date)
  )
    return false;
  return ["ДатаНачалаДействияДоговора", "ДатаОкончанияДействияДоговора"].every((k) => {
    if (!meta.entities.get(contractSet)?.properties.some((p) => p.name === k)) return true;
    const day = String(deal[k] ?? "").slice(0, 10);
    const t = new Date(day + "T00:00:00Z");
    return (
      /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(t.valueOf()) && t.toISOString().slice(0, 10) === day
    );
  });
}
/**
 * Подставляет счета БУ из регистра в уже собранные строки расшифровки.
 * Мутирует только строки (writeWith.args/rest.body/resolvedFields), шапку,
 * суммы и валюту не трогает. Возвращает подсказки для fieldOptions и заметки;
 * blocked означает «не готово»: caller обнуляет writeWith и задаёт вопрос.
 * Не бросает на ожидаемых отказах чтения — они тоже дают blocked, а не
 * ложную готовность. Нейтральный возврат (без blocked и без hints) — когда
 * колонок БУ нет в схеме, операция не расчётная, строк нет или проверка
 * основания не выполнялась: поведение вызывается прежним.
 */
export async function applySettlementAccounts(
  opts: SettlementInput,
): Promise<{ hints: SettlementHint[]; notes: string[]; blocked?: SettlementBlock }> {
  const op = typeof opts.operation === "string" ? opts.operation : undefined;
  const fields =
    op && BUYER_OPS.has(op) ? BUYER_FIELDS : op && SUPPLIER_OPS.has(op) ? SUPPLIER_FIELDS : undefined;
  if (!fields || (!opts.proofRan && !opts.direct) || !opts.org) return { hints: [], notes: [] };
  const cols = opts.schema.tables.get(BREAKDOWN);
  if (!cols || !cols.length) return { hints: [], notes: [] };
  const published = new Set(cols.map((b) => b.param.onec));
  if (!published.has(BU_SETTLE) || !published.has(BU_ADVANCE)) return { hints: [], notes: [] };
  const asRow = (value: unknown): Row =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
  const tablesOf = (container: Row): Row[] => {
    const tables = asRow(container.tables);
    const list = tables[BREAKDOWN];
    if (Array.isArray(list)) return list.map(asRow);
    const flat = (container as Row)[BREAKDOWN];
    return Array.isArray(flat) ? flat.map(asRow) : [];
  };
  const argRows = tablesOf(asRow(opts.writeWith.args));
  if (!argRows.length) return { hints: [], notes: [] };
  if (opts.direct && !(await verifiedDirectPayment(opts, argRows).catch(() => false)))
    return { hints: [], notes: [] };
  const block = (text: string): { hints: SettlementHint[]; notes: string[]; blocked: SettlementBlock } => ({
    hints: [],
    notes: [],
    blocked: { field: "tables", label: "Расшифровка платежа", text },
  });

  const pathFor = (index: number, onec: string): string => {
    const found = cols.find((b) => b.param.onec === onec)?.param.path;
    const template =
      typeof found === "string" && found.includes("/*/") ? found : `/draft/tables/${BREAKDOWN}/*/${onec}`;
    return template.replace("/*/", `/${index}/`);
  };
  const hintSource = "settlement_register";

  let meta: Awaited<ReturnType<Connection["getMetadata"]>>;
  let available: ReadonlySet<string>;
  try {
    meta = await opts.conn.getMetadata();
    available = await opts.conn.available();
  } catch {
    return block(
      "Настройки счетов учёта расчётов не прочитаны (регистр «Счета учёта расчётов с контрагентами» недоступен). " +
        `Укажите ${BU_SETTLE} и ${BU_ADVANCE} в строках расшифровки.`,
    );
  }
  if (
    !available.has(SETTLEMENT_REGISTER) ||
    !meta.entities.has(SETTLEMENT_REGISTER) ||
    !available.has(CHART)
  ) {
    return block(
      "Счета учёта расчётов (БУ) не подтверждены: регистр «Счета учёта расчётов с контрагентами» или план счетов «Типовой» " +
        `не опубликован в этой базе. Укажите ${BU_SETTLE} и ${BU_ADVANCE} в строках расшифровки.`,
    );
  }
  const regProps = new Set(meta.entities.get(SETTLEMENT_REGISTER)?.properties.map((p) => p.name) ?? []);
  const keyCols = ["Организация_Key", "Контрагент_Key", "Договор_Key"] as const;
  if (
    !keyCols.every((k) => regProps.has(k)) ||
    !regProps.has(fields.settle) ||
    !regProps.has(fields.advance)
  ) {
    return block(
      "В регистре «Счета учёта расчётов с контрагентами» этой базы нет нужных колонок для этой операции. " +
        `Укажите ${BU_SETTLE} и ${BU_ADVANCE} в строках расшифровки.`,
    );
  }
  const hasKind = regProps.has("ВидРасчетовПоДоговору");
  const activity = opts.direct ? ["Active", "Активность", "DeletionMark"].filter((n) => regProps.has(n)) : [];
  if (opts.direct && regProps.has("Period"))
    return block(
      "Для периодического регистра нужна проверка настроек на дату документа. Уточните счета расчётов и авансов.",
    );

  // Строки с разными явными договорами одной настройкой не закрываются.
  const effectiveContracts = new Set<string>();
  for (const line of argRows) {
    const explicit = norm(line["ДоговорКонтрагента_Key"]) ?? norm(line["ДоговорКонтрагента"]);
    const effective = explicit ?? opts.contractId;
    if (explicit && opts.contractId && explicit !== opts.contractId)
      return block("Договор в строке отличается от договора основания. Уточните договор строки.");
    if (effective) effectiveContracts.add(effective);
    if (effectiveContracts.size > 1)
      return block(
        "В строках разные договоры: одна настройка счетов им не подходит. Уточните счета каждой строки.",
      );
  }
  const contractId = effectiveContracts.size === 1 ? [...effectiveContracts][0]! : undefined;

  // Отбор: свои или общие (нулевые) ключи; чужие организация/контрагент/договор отсекаются здесь и проверяются ниже.
  const zeroLit = odataGuid(ZERO);
  const eqOwn = (col: string, own: string | undefined): string | undefined => {
    if (!own) return cmp(col, "eq", zeroLit);
    return or(cmp(col, "eq", odataGuid(own)), cmp(col, "eq", zeroLit));
  };
  const select = [
    "Организация_Key",
    "Контрагент_Key",
    "Договор_Key",
    ...(hasKind ? ["ВидРасчетовПоДоговору"] : []),
    ...activity,
    fields.settle,
    fields.advance,
  ];
  let rules: Row[];
  try {
    const page = await fetchAll(
      opts.conn.client,
      SETTLEMENT_REGISTER,
      {
        select,
        filter: and(
          ...activity.map((k) => k + (k === "DeletionMark" ? " eq false" : " eq true")),
          eqOwn("Организация_Key", opts.org),
          eqOwn("Контрагент_Key", opts.counterparty),
          contractId ? eqOwn("Договор_Key", contractId) : cmp("Договор_Key", "eq", zeroLit),
        ),
      },
      opts.conn.behavior.pageSize,
      SETTLEMENT_RULE_LIMIT + 1,
    );
    rules = page.rows as Row[];
    if (page.truncated || rules.length > SETTLEMENT_RULE_LIMIT)
      return block(
        "Отбор настроек счетов учёта неполный (строк больше лимита). Единогласие не доказано: " +
          `укажите ${BU_SETTLE} и ${BU_ADVANCE} в строках расшифровки.`,
      );
  } catch {
    return block(
      "Настройки счетов учёта расчётов не прочитаны (регистр «Счета учёта расчётов с контрагентами» недоступен). " +
        `Укажите ${BU_SETTLE} и ${BU_ADVANCE} в строках расшифровки.`,
    );
  }
  if (
    opts.direct &&
    rules.some(
      (r) =>
        keyCols.some((k) => !guidValue(r[k])) ||
        activity.some((k) => r[k] !== (k !== "DeletionMark")) ||
        (hasKind && typeof r.ВидРасчетовПоДоговору !== "string"),
    )
  )
    return block(
      "В регистре не удалось подтвердить область действия настроек. Проверьте счета расчётов и авансов.",
    );
  const applicable = rules.filter((r) => {
    const org = norm(r["Организация_Key"]);
    if (org && org !== opts.org) return false;
    const party = norm(r["Контрагент_Key"]);
    if (party && party !== opts.counterparty) return false;
    const deal = norm(r["Договор_Key"]);
    if (deal && deal !== contractId) return false;
    return true;
  });

  // Тип расчётов — только из подтверждённой валюты договора (имя реквизита по метаданным, не константой вслепую).
  let concrete: string | undefined;
  let contractCurrency: string | undefined;
  const needCurrency =
    published.has(SETTLEMENT_SUM) || applicable.some((r) => hasKind && vidOf(r) !== KIND_DEFAULT);
  if (opts.direct) {
    contractCurrency = opts.tengeRef;
    concrete = KIND_REGULATED;
  } else if (needCurrency && contractId) {
    const contractSet = CATALOGS.contracts.find((s) => available.has(s));
    const contractProps = contractSet
      ? new Set(meta.entities.get(contractSet)?.properties.map((p) => p.name) ?? [])
      : new Set<string>();
    const currencyField = contractProps.has(CONTRACT_CURRENCY)
      ? CONTRACT_CURRENCY
      : [...contractProps].find((n) => /алют/i.test(n) && n.endsWith("_Key"));
    if (contractSet && currencyField) {
      try {
        const card = await opts.conn.client.getEntity(
          `${contractSet}(${odataGuid(contractId)})${buildQuery({ select: ["Ref_Key", currencyField] })}`,
        );
        contractCurrency = norm(card?.[currencyField]);
      } catch {
        contractCurrency = undefined;
      }
      if (contractCurrency && opts.tengeRef)
        concrete = sameRef(contractCurrency, opts.tengeRef) ? KIND_REGULATED : KIND_FOREIGN;
    }
  }
  const docCurrency = norm(opts.docCurrencyRef);
  const pool = concrete
    ? applicable.filter((r) => {
        const v = hasKind ? vidOf(r) : KIND_DEFAULT;
        return v === KIND_DEFAULT || v === concrete;
      })
    : applicable;
  if (!pool.length)
    return block(
      "Для этой организации, контрагента и договора нет настройки счетов учёта расчётов. " +
        `Укажите ${BU_SETTLE} и ${BU_ADVANCE} в строках расшифровки.`,
    );

  // Самая частная настройка побеждает общую: договор важнее контрагента, те — важнее организации и типа.
  const score = (r: Row): number =>
    (norm(r["Договор_Key"]) ? 4 : 0) +
    (norm(r["Контрагент_Key"]) ? 2 : 0) +
    (norm(r["Организация_Key"]) ? 1 : 0) +
    (hasKind && vidOf(r) !== KIND_DEFAULT ? 1 : 0);
  const top = Math.max(...pool.map(score));
  const winners = pool.filter((r) => score(r) === top);
  const pairs = new Map<string, { settle?: string; advance?: string }>();
  for (const r of winners) {
    const settle = norm(r[fields.settle]);
    const advance = norm(r[fields.advance]);
    pairs.set(pairKey(settle, advance), { settle, advance });
  }
  const distinct = [...pairs.values()];
  const needAdvanceNote = (advance: string | undefined): boolean => !advance;

  // Проверка счетов — одним запросом по всем ссылкам-кандидатам, без N+1.
  const verifyPairs = async (
    list: Array<{ settle?: string; advance?: string }>,
  ): Promise<Array<{ settle?: string; advance?: string; ok: boolean }>> => {
    const refs = [...new Set(list.flatMap((p) => [p.settle, p.advance]).filter((v): v is string => !!v))];
    if (!refs.length) return list.map((p) => ({ ...p, ok: !!p.settle }));
    const chartProps = new Set(meta.entities.get(CHART)?.properties.map((p) => p.name) ?? []);
    const selectChart = [
      "Ref_Key",
      "DeletionMark",
      "IsFolder",
      "ЭтоГруппа",
      "Забалансовый",
      ...(opts.direct ? ["ЗапретитьИспользоватьВПроводках"] : []),
    ].filter((n) => n === "Ref_Key" || chartProps.has(n));
    let cards: Row[];
    try {
      const page = await fetchByKeys(opts.conn.client, CHART, refs, {
        select: selectChart,
        maxRows: refs.length + 1,
      });
      cards = page.rows as Row[];
      if (page.truncated || cards.length !== refs.length) return list.map((p) => ({ ...p, ok: false }));
    } catch {
      return list.map((p) => ({ ...p, ok: false }));
    }
    const dead = new Map(
      cards.map((c) => [
        norm(c.Ref_Key),
        chartDead(c) ||
          (!!opts.direct &&
            (c.DeletionMark !== false || selectChart.some((k) => k !== "Ref_Key" && c[k] !== false))),
      ]),
    );
    return list.map((p) => ({
      ...p,
      ok: !!p.settle && dead.get(p.settle) === false && (p.advance ? dead.get(p.advance) === false : true),
    }));
  };

  if (distinct.length !== 1) {
    // Неоднозначность не угадывается: проверенные варианты — альтернативами, готовность — только вопросом.
    const capped = distinct.slice(0, 6);
    const checked = await verifyPairs(capped);
    const hints: SettlementHint[] = [];
    checked
      .filter((p) => p.ok && p.settle && p.advance)
      .forEach((p, variant) => {
        hints.push({
          path: pathFor(0, BU_SETTLE),
          value: p.settle!,
          label: `Счёт расчётов из регистра (вариант ${variant + 1}). Проверьте перед проведением.`,
          source: hintSource,
        });
        hints.push({
          path: pathFor(0, BU_ADVANCE),
          value: p.advance!,
          label: `Счёт авансов из регистра (вариант ${variant + 1}). Проверьте перед проведением.`,
          source: hintSource,
        });
      });
    return {
      hints,
      notes: [],
      blocked: {
        field: "tables",
        label: "Расшифровка платежа",
        text:
          "Настройки счетов учёта для этой организации, контрагента и договора расходятся — один вариант выбрать нельзя. " +
          `Укажите ${BU_SETTLE} и ${BU_ADVANCE} в строках расшифровки.`,
      },
    };
  }

  const single = distinct[0]!;
  const [checked] = await verifyPairs([single]);
  if (!checked?.ok || !checked.settle) {
    return block(
      "Счёт из регистра «Счета учёта расчётов с контрагентами» не подтверждён активным счётом плана «Типовой». " +
        `Укажите ${BU_SETTLE} и ${BU_ADVANCE} в строках расшифровки.`,
    );
  }
  const { settle, advance } = checked;

  // Явное значение строки побеждает предложение; расхождение — вопрос, не перезапись.
  for (const line of argRows) {
    const cur = norm(line[BU_SETTLE]);
    if (cur && cur !== settle)
      return block("Счёт расчётов в строке отличается от настройки регистра. Уточните счёт строки.");
    const curAdvance = norm(line[BU_ADVANCE]);
    if (curAdvance && advance && curAdvance !== advance)
      return block("Счёт авансов в строке отличается от настройки регистра. Уточните счёт строки.");
  }

  // Сумма взаиморасчётов — только 1:1 при равенстве подтверждённых валют договора и документа; курс не выдумывается.
  const needSum =
    published.has(SETTLEMENT_SUM) &&
    !!docCurrency &&
    !!contractCurrency &&
    sameRef(docCurrency, contractCurrency);
  if (needSum) {
    for (const line of argRows) {
      const pay = parseSum(line[ROW_AMOUNT]);
      if (pay === undefined) continue;
      const cur = line[SETTLEMENT_SUM];
      if (cur === undefined || cur === null || cur === "") continue;
      const curSum = parseSum(cur);
      if (curSum === undefined || curSum !== pay)
        return block(
          "Сумма взаиморасчётов строки расходится с суммой платежа в той же валюте. Сверьте суммы строки.",
        );
    }
  }

  const hints: SettlementHint[] = [];
  const notes: string[] = [];
  const put = (rows: Row[], index: number, onec: string, value: string, label: string): void => {
    const line = rows[index]!;
    if (!norm(line[onec])) {
      line[onec] = value;
      hints.push({ path: pathFor(index, onec), value, label, source: hintSource });
    }
  };
  const bodyRows = tablesOf(asRow(opts.writeWith.rest.body));
  const mirror = bodyRows.length === argRows.length ? bodyRows : undefined;
  argRows.forEach((_, i) => {
    put(
      argRows,
      i,
      BU_SETTLE,
      settle,
      "Счёт расчётов из регистра «Счета учёта расчётов с контрагентами». Проверьте перед проведением.",
    );
    if (advance)
      put(
        argRows,
        i,
        BU_ADVANCE,
        advance,
        "Счёт авансов из регистра «Счета учёта расчётов с контрагентами». Проверьте перед проведением.",
      );
    if (mirror && mirror[i] !== argRows[i]) {
      if (!norm(mirror[i]![BU_SETTLE])) mirror[i]![BU_SETTLE] = argRows[i]![BU_SETTLE];
      if (advance && !norm(mirror[i]![BU_ADVANCE])) mirror[i]![BU_ADVANCE] = advance;
    }
    if (
      needSum &&
      (argRows[i]![SETTLEMENT_SUM] === undefined ||
        argRows[i]![SETTLEMENT_SUM] === null ||
        argRows[i]![SETTLEMENT_SUM] === "")
    ) {
      argRows[i]![SETTLEMENT_SUM] = argRows[i]![ROW_AMOUNT];
      if (
        mirror?.[i] &&
        (mirror[i]![SETTLEMENT_SUM] === undefined ||
          mirror[i]![SETTLEMENT_SUM] === null ||
          mirror[i]![SETTLEMENT_SUM] === "")
      )
        mirror[i]![SETTLEMENT_SUM] = argRows[i]![ROW_AMOUNT];
    }
  });
  const syncContainer = (container: Row): void => {
    const tables = asRow(container.tables);
    if (Array.isArray(tables[BREAKDOWN])) return;
    if (Array.isArray((container as Row)[BREAKDOWN])) {
      (container as Row)[BREAKDOWN] = argRows;
      return;
    }
    container.tables = { ...tables, [BREAKDOWN]: argRows };
    if (BREAKDOWN in container) (container as Row)[BREAKDOWN] = argRows;
  };
  syncContainer(asRow(opts.writeWith.args));
  syncContainer(asRow(opts.writeWith.rest.body));
  (opts.resolvedFields as Row)[BREAKDOWN] = argRows;
  notes.push(
    "Счета учёта (БУ) предложены из регистра «Счета учёта расчётов с контрагентами». Проверьте перед проведением.",
  );
  if (needSum) notes.push("Сумма взаиморасчётов подставлена 1:1 — валюты договора и документа совпадают.");

  if (needAdvanceNote(advance)) {
    return {
      hints,
      notes,
      blocked: {
        field: "tables",
        label: "Расшифровка платежа",
        text: `В настройке регистра счёт авансов пуст. Укажите ${BU_ADVANCE} в строках расшифровки.`,
      },
    };
  }
  return { hints, notes };
}
