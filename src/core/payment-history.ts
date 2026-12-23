import { activeDocuments } from "../odata/active-documents.js";
import { DOCUMENTS } from "../config/mapping.js";
import type { Connection } from "../context.js";
import { assertBankDocumentAmounts } from "../odata/bank-document-amounts.js";
import { cmp, odataGuid } from "../odata/query.js";
import type { EntityMeta, MetadataMap } from "../types/odata.js";
import {
  closest,
  localStamp,
  moment,
  runHistories,
  SIMILAR_MAX,
  similarity,
  type HistorySteps,
} from "./history-samples.js";
import {
  asRow,
  comparePayments,
  describe,
  hasContext,
  optionalFields,
  ownAccountFields,
  ref,
  specialTables,
  text,
  twinScore,
} from "./payment-history-similarity.js";

type Row = Record<string, unknown>;
type Status = "found" | "none" | "insufficient_context" | "unavailable";

export interface PaymentHistory {
  sourcePayment?: Row;
  similarPayments: Row[];
  paymentHistory: {
    status: Status;
    needsChoice: boolean;
    reason?: string;
    limitations?: string[];
    referencesVerified?: boolean;
    explanation?: string;
    scope?: {
      entitySet: string;
      searchedEntitySets: string[];
      organizationRef: string | null;
      ownAccountRef: string | null;
      currencyRef: string | null;
      since: string | null;
      before: string | null;
      maxCandidatesPerSet: number;
      maxResults: number;
      examined: number;
      found: number;
      differingPatterns: number;
      limited: boolean;
      rejectedInconsistentAmounts: number;
      sourceAmountsConsistent: boolean;
    };
  };
}

const perSetLimit = 100;
const lookbackDays = 370;
const dayMs = 86_400_000;
const sets = new Set<string>([...DOCUMENTS.bankIn, ...DOCUMENTS.bankOut]);

export function isPaymentHistorySet(entitySet: string): boolean {
  return sets.has(entitySet);
}

function sourceRow(source: Row): Row {
  const row = { ...source, ...asRow(source.fields) };
  const tables = asRow(source.tables);
  for (const name of ["РасшифровкаПлатежа", ...specialTables]) {
    if (tables && Object.hasOwn(tables, name)) row[name] = tables[name];
  }
  row.Date ??= row.date;
  return row;
}

function published(entity: EntityMeta | undefined, current: Row) {
  const props = new Map(entity?.properties.map((p) => [p.name, p.type]));
  const choices = ownAccountFields.filter((name) => props.get(name) === "Edm.Guid");
  const account = choices.find((name) => ref(current[name])) ?? choices[0];
  const dateType = props.get("Date");
  if (
    !account ||
    (dateType !== "Edm.DateTime" && dateType !== "Edm.DateTimeOffset") ||
    !["Организация_Key", "ВалютаДокумента_Key", "Ref_Key"].every((key) => props.get(key) === "Edm.Guid") ||
    !["Posted", "DeletionMark"].every((key) => props.get(key) === "Edm.Boolean")
  )
    return;
  const select = [
    ...new Set([
      "Ref_Key",
      "Date",
      "Posted",
      "DeletionMark",
      "Организация_Key",
      account,
      "ВалютаДокумента_Key",
      ...optionalFields.filter((key) => props.has(key)),
      ...[...props.keys()].filter((key) => /^Субконто(Дт|Кт)(БУ|НУ)[1-3](_Type)?$/u.test(key)),
    ]),
  ];
  return { account, dateType, select };
}

const unique = (values: string[]) => (values.length === 1 ? values[0]! : null);
const populated = (values: string[]) => (values.length ? values : null);
const multiple = (values: string[]) => (values.length > 1 ? values : null);

type Fact = ReturnType<typeof describe>;
type Match = NonNullable<ReturnType<typeof comparePayments>>;
type Candidate = {
  entitySet: string;
  fact: Fact;
  match: Match;
  id: string;
  when: number;
  differentType: boolean;
};

function record(candidate: Candidate): Row {
  const { entitySet, fact, match, id, differentType } = candidate;
  const { row } = fact;
  return {
    id,
    number: typeof row.Number === "string" ? row.Number : text(row.Number),
    date: text(row.Date),
    amount:
      typeof row.СуммаДокумента === "number" && Number.isFinite(row.СуммаДокумента)
        ? row.СуммаДокумента
        : text(row.СуммаДокумента),
    posted: true,
    deleted: false,
    entitySet,
    operation: fact.operation,
    paymentCode: fact.paymentCode,
    purpose: fact.purpose,
    budgetCode: fact.budgetCode,
    taxRef: fact.taxRef,
    organizationRef: ref(row.Организация_Key),
    ownAccountRef: fact.ownAccount,
    currencyRef: ref(row.ВалютаДокумента_Key),
    counterpartyRef: fact.counterparty,
    counterpartyRefs: multiple(fact.counterparties),
    counterpartyAccountRef: fact.counterpartyAccount,
    contractRef: unique(fact.contracts),
    contractRefs: multiple(fact.contracts),
    basisRef: unique(fact.bases),
    basisRefs: multiple(fact.bases),
    basisType: unique(fact.basisTypes),
    basisTypes: multiple(fact.basisTypes),
    cashFlowRef: unique(fact.flows),
    cashFlowRefs: multiple(fact.flows),
    bankLedgerRef: fact.bankLedger,
    bankTaxLedgerRef: fact.bankTaxLedger,
    ledgerRef: unique(fact.ledgers),
    ledgerRefs: multiple(fact.ledgers),
    ledgerSources: fact.ledgerSources,
    taxLedgerRef: unique(fact.taxLedgers),
    taxLedgerRefs: multiple(fact.taxLedgers),
    advanceLedgerRef: unique(fact.advances),
    advanceLedgerRefs: multiple(fact.advances),
    employeeRefs: populated(fact.employees),
    lineDetails: fact.lineDetails,
    analytics: fact.analytics,
    matchReasons: match.matchReasons,
    differences:
      [differentType ? "Другой вид банковского документа" : null, match.differences]
        .filter(Boolean)
        .join(" · ") || null,
    counterpartyAnalyticsCompatible: match.counterpartyAnalyticsCompatible,
  };
}

function fallbackSet(entitySet: string) {
  const direction = DOCUMENTS.bankIn.some((set) => set === entitySet) ? DOCUMENTS.bankIn : DOCUMENTS.bankOut;
  return direction.find((set) => set !== entitySet);
}

function strongContext(source: Fact) {
  return (
    source.contracts.length > 0 ||
    source.bases.length > 0 ||
    source.employees.length > 0 ||
    !!(
      (source.counterparty || source.counterpartyAccount) &&
      (source.operation || source.words.length >= 2)
    ) ||
    (source.kind === "bank-fee" && source.words.length >= 3)
  );
}

async function consistentAmounts(entitySet: string, row: Row): Promise<boolean> {
  try {
    // Deliberately omit the lookup callback. History checks local evidence only.
    await assertBankDocumentAmounts(entitySet, row);
    return true;
  } catch {
    return false;
  }
}

/** Read-only cash history. The examples neither change the command nor authorize a draft. */
export async function paymentHistory(
  conn: Connection,
  entitySet: string,
  input: Row,
): Promise<PaymentHistory | undefined> {
  if (!isPaymentHistorySet(entitySet)) return;
  return (await paymentHistories(conn, entitySet, [input]))[0];
}

/** То же для многих платежей: выборки с общей областью читаются одним запросом. */
export function paymentHistories(
  conn: Connection,
  entitySet: string,
  inputs: readonly Row[],
): Promise<PaymentHistory[]> {
  return runHistories(
    conn,
    inputs.map((input) => steps(conn, entitySet, input)),
  );
}

/** Реквизиты, нужные для сравнения платежа: ими же читаются источники списком. */
export function paymentFields(meta: MetadataMap, entitySet: string): string[] | undefined {
  const names = new Set(meta.entities.get(entitySet)?.properties.map((p) => p.name));
  const fields = published(meta.entities.get(entitySet), {});
  return fields && [...new Set([...fields.select, ...ownAccountFields.filter((f) => names.has(f))])];
}

async function* steps(conn: Connection, entitySet: string, input: Row): HistorySteps<PaymentHistory> {
  const row = sourceRow(input);
  const source = describe(row);
  const before = moment(row.Date);
  const since = before === undefined ? undefined : before - lookbackDays * dayMs;
  const scope = {
    entitySet,
    searchedEntitySets: [] as string[],
    organizationRef: ref(row.Организация_Key),
    ownAccountRef: source.ownAccount,
    currencyRef: ref(row.ВалютаДокумента_Key),
    since: since === undefined ? null : localStamp(since),
    before: before === undefined ? null : localStamp(before),
    maxCandidatesPerSet: perSetLimit,
    maxResults: SIMILAR_MAX,
    examined: 0,
    found: 0,
    differingPatterns: 0,
    limited: false,
    rejectedInconsistentAmounts: 0,
    sourceAmountsConsistent: await consistentAmounts(entitySet, row),
  };
  const limitations = [
    "Предыдущие платежи служат примерами заполнения. Для записи требуется новое согласование.",
    "Поиск охватывает только указанные виды документов и ограниченный период.",
    ...(!scope.sourceAmountsConsistent
      ? [
          "Суммы в исходной расшифровке противоречат сумме платежа. Сообщите об этом отдельно. Для изменения распределения требуется явная просьба.",
        ]
      : []),
  ];
  const result = (
    status: Status,
    reason: string,
    rows: Row[] = [],
    needsChoice = status !== "found",
  ): PaymentHistory => ({
    similarPayments: rows,
    paymentHistory: { status, needsChoice, reason, limitations, scope },
  });
  const { organizationRef, ownAccountRef, currencyRef } = scope;
  if (!organizationRef || !ownAccountRef || !currencyRef || before === undefined || since === undefined)
    return result(
      "insufficient_context",
      "Нужны организация, собственный банковский счёт, валюта и дата платежа.",
    );
  if (!hasContext(source))
    return result(
      "insufficient_context",
      "Для сравнения нужно назначение платежа, контрагент, договор или основание.",
    );

  let meta: MetadataMap;
  try {
    meta = await conn.getMetadata();
  } catch {
    return result("unavailable", "Не удалось прочитать метаданные базы для проверки истории платежей.");
  }
  if (!published(meta.entities.get(entitySet), row))
    return result("unavailable", "В публикации нет всех полей для надёжной проверки банковской истории.");

  async function* read(set: string): HistorySteps<Candidate[]> {
    const fields = published(meta.entities.get(set), row)!;
    scope.searchedEntitySets.push(set);
    const page = yield {
      entitySet: set,
      select: fields.select,
      scope: [
        cmp("Организация_Key", "eq", odataGuid(organizationRef!)),
        cmp("ВалютаДокумента_Key", "eq", odataGuid(currencyRef!)),
        cmp("Posted", "eq", "true"),
        cmp("DeletionMark", "eq", "false"),
      ],
      own: [[fields.account, ownAccountRef!]],
      dateType: fields.dateType,
      since: since!,
      before: before!,
      top: perSetLimit,
    };
    scope.limited ||= page.limited;
    if (!fields.select.includes("РасшифровкаПлатежа"))
      limitations.push(
        `Для ${set} расшифровка платежа не опубликована. Счета строк и договоры могут быть неизвестны.`,
      );
    // Check all representations of a reference before accepting any of them.
    const active = new Set(activeDocuments(page.value.filter((v) => asRow(v) !== undefined)));
    const previous: Candidate[] = [];
    const seen = new Set<string>();
    let rejected = 0;
    for (const value of page.value.slice(0, perSetLimit)) {
      scope.examined++;
      const doc = asRow(value);
      const id = ref(doc?.Ref_Key);
      const when = moment(doc?.Date);
      if (
        !doc ||
        !id ||
        seen.has(id) ||
        id === ref(row.Ref_Key) ||
        when === undefined ||
        when >= before! ||
        when < since! ||
        ref(doc.Организация_Key) !== organizationRef ||
        ref(doc[fields.account]) !== ownAccountRef ||
        ref(doc.ВалютаДокумента_Key) !== currencyRef ||
        doc.Posted !== true ||
        !active.has(doc)
      ) {
        rejected++;
        continue;
      }
      seen.add(id);
      const fact = describe(doc);
      const match = comparePayments(source, fact);
      if (!match) continue;
      if (!(await consistentAmounts(set, doc))) {
        scope.rejectedInconsistentAmounts++;
        continue;
      }
      previous.push({ entitySet: set, fact, match, id, when, differentType: set !== entitySet });
    }
    if (rejected > 0)
      limitations.push(`Ответ ${set} содержал ${rejected} неподходящих или неполных строк. Они исключены.`);
    if (rejected > 0 && seen.size === 0)
      throw new Error("Ни одна строка ответа не прошла проверку контекста.");
    return previous;
  }

  try {
    let candidates = yield* read(entitySet);
    if (!candidates.length && strongContext(source)) {
      const alternate = fallbackSet(entitySet);
      if (alternate && published(meta.entities.get(alternate), row)) candidates = yield* read(alternate);
    }
    if (scope.limited) limitations.push("Достигнут предел выборки. Более старые документы не проверялись.");
    scope.found = candidates.length;
    if (scope.rejectedInconsistentAmounts > 0)
      limitations.push(
        `Исключено документов с несогласованными суммами платежа и расшифровки — ${scope.rejectedInconsistentAmounts}.`,
      );
    if (!candidates.length) {
      if (scope.limited || scope.rejectedInconsistentAmounts > 0 || !scope.sourceAmountsConsistent)
        return result(
          "insufficient_context",
          "По доступной выборке нельзя подтвердить подходящий образец. Уточните реквизиты платежа.",
        );
      return result("none", "В проверенной выборке похожих проведённых платежей не найдено.");
    }
    const twin = twinScore(source);
    const { chosen, differingPatterns, best } = closest(candidates, twin, SIMILAR_MAX);
    scope.differingPatterns = differingPatterns;
    if (!chosen.length)
      return result("none", `Близких образцов нет: самый похожий прошлый платёж совпадает на ${best} %.`);
    const splitLedgers = source.ledgerSources || chosen.some((v) => v.fact.ledgerSources !== null);
    if (splitLedgers)
      limitations.push(
        "В платеже или образце несколько счетов. Проверьте шапку и строки отдельно. Единого счёта для переноса нет.",
      );
    const needsChoice =
      Boolean(splitLedgers) ||
      differingPatterns > 1 ||
      !scope.sourceAmountsConsistent ||
      (scope.limited && chosen.length < 2) ||
      scope.rejectedInconsistentAmounts > 0 ||
      chosen.some((candidate) => candidate.differentType || !candidate.match.counterpartyAnalyticsCompatible);
    if (differingPatterns > 1)
      limitations.push(
        "Примеры расходятся по виду операции, статьям ДДС или счетам. Способ учёта должен подтвердить бухгалтер.",
      );
    return result(
      "found",
      needsChoice
        ? "Найдены примеры, требующие выбора способа учёта."
        : "Найдены сопоставимые проведённые платежи.",
      chosen.map((c) => ({ ...record(c), similarity: similarity(c.match.score, twin) })),
      needsChoice,
    );
  } catch {
    return result("unavailable", "Не удалось получить и проверить выборку банковских платежей в 1С.");
  }
}
