import { minorUnits } from "../odata/document-totals.js";
import { EMPTY_GUID, guidValue } from "../odata/guid.js";

type Row = Record<string, unknown>;

export const breakdownName = "РасшифровкаПлатежа";
export const specialTables = [
  "ПеречислениеЗаработнойПлаты",
  "ВозвратЗаработнойПлаты",
  "ПеречислениеПенсионныхВзносов",
  "ПеречислениеСоциальныхОтчислений",
  "ПеречислениеЕдиныхПлатежей",
];
export const ownAccountFields = ["СчетОрганизации_Key", "БанковскийСчетОрганизации_Key"];

const contractFields = ["ДоговорКонтрагента_Key", "Договор_Key"];
const cashFlowFields = ["СтатьяДвиженияДенежныхСредств_Key", "СтатьяДДС_Key"];
const ledgerFields = [
  "СчетУчетаРасчетовСКонтрагентомБУ_Key",
  "СчетУчетаРасчетовСКонтрагентом_Key",
  "СчетУчетаРасчетов_Key",
  "СчетУчета_Key",
  "СчетУчетаЗаработнойПлаты_Key",
  "СчетУчетаЗаработнойПлатыБУ_Key",
];
const taxLedgerFields = [
  "СчетУчетаРасчетовСКонтрагентомНУ_Key",
  "СчетУчетаРасчетовНУ_Key",
  "СчетУчетаЗаработнойПлатыНУ_Key",
];
const advanceFields = ["СчетУчетаРасчетовПоАвансам_Key", "СчетУчетаРасчетовПоАвансамБУ_Key"];
const basisFields = [
  "ДокументОснование",
  "ДокументОснование_Key",
  "ДокументРасчетовСКонтрагентом",
  "ДокументРасчетовСКонтрагентом_Key",
  "СчетНаОплату_Key",
  "Ведомость_Key",
  "Документ_Key",
];
const employeeFields = ["Физлицо_Key", "ФизЛицо_Key", "Сотрудник_Key"];

export const optionalFields = [
  "Number",
  "ВидОперации",
  "СуммаДокумента",
  "Контрагент_Key",
  "СчетКонтрагента_Key",
  "БанковскийСчетКонтрагента_Key",
  "КодНазначенияПлатежа",
  "КНП",
  "НазначениеПлатежа",
  "Комментарий",
  "КодБК",
  "КБК",
  "ВидНалога_Key",
  "ВидПлатежа",
  "СчетБанк_Key",
  "СчетБанкНУ_Key",
  "ДокументОснование_Type",
  ...contractFields,
  ...cashFlowFields,
  ...ledgerFields,
  ...taxLedgerFields,
  ...advanceFields,
  ...basisFields,
  ...employeeFields,
  breakdownName,
  ...specialTables,
];

export function asRow(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;
}

export function ref(value: unknown): string | null {
  const guid = guidValue(value);
  return guid && guid !== EMPTY_GUID ? guid : null;
}

export function text(value: unknown): string | null {
  return (typeof value === "string" || typeof value === "number") && String(value).trim()
    ? String(value).trim()
    : null;
}

function field(row: Row, names: string[]): string | null {
  return names.map((name) => ref(row[name])).find((value) => value !== null) ?? null;
}

function rowList(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(asRow).filter((item): item is Row => !!item) : [];
}

function refs(rows: Row[], names: string[]): string[] {
  return [
    ...new Set(
      rows.flatMap((row) => names.map((name) => ref(row[name])).filter((v): v is string => v !== null)),
    ),
  ].sort();
}

function spelling(value: string) {
  return value.toLowerCase().replaceAll("ё", "е").normalize("NFC");
}

const commonWords = new Set([
  "оплата",
  "платеж",
  "согласно",
  "сумма",
  "комиссия",
  "банк",
  "банка",
  "тенге",
  "kzt",
  "выплата",
  "перечисление",
  "договору",
  "договор",
  "предоплата",
  "возврат",
]);

function purposeWords(raw: string) {
  return (
    spelling(raw)
      .replace(/\(\s*(?:расчетный\s+)?документ\s*(?:№|#|номер)[^)]*\)/g, " ")
      .replace(/расчетный\s+документ\s*(?:№|#|номер).*$/, " ")
      .replace(/(?:[,.;]\s*|\s+)ндс\s+(?:в\s*т\.?\s*ч\.?|\d|#).*$/, " ")
      .match(/[а-яa-z]{3,}/g)
      ?.filter((word) => !commonWords.has(word)) ?? []
  );
}

function kind(row: Row, purpose: string, operation: string, paymentCode: string | null, employees: string[]) {
  const normalized = spelling(purpose);
  if (
    /РасчетыПоКредитамИЗаймам/i.test(operation) ||
    /заемщик|кредитор|погашен[а-я]*\s+(?:кредит|займ|заем)/i.test(normalized) ||
    /погашен[а-я]*\s+(?:основн[а-я]*\s+долг|вознагражден)/.test(normalized)
  ) {
    const principal = /основн[а-я]*\s+долг|тело (?:кредит|займ)/.test(normalized);
    const interest = /вознагражден|процент/.test(normalized);
    if (/пени|пеню|штраф/.test(normalized)) return "loan-penalty";
    return principal && interest
      ? "loan-mixed"
      : principal
        ? "loan-principal"
        : interest
          ? "loan-interest"
          : "loan";
  }
  if (/комисси[яиюей]|тариф[а-я]*\s+банка/.test(normalized) || paymentCode === "841") return "bank-fee";
  if (
    /заработнойплаты/i.test(operation) ||
    paymentCode === "332" ||
    /зарплат|заработн[а-я]*\s+плат|карт[\s-]*счет[а-я]*\s+сотрудник/.test(normalized)
  ) {
    if (
      employees.length > 1 ||
      /для зачисления|согласно спискам|реестр|карт[\s-]*счет[а-я]*\s+сотрудникам/.test(normalized)
    )
      return "payroll-bank";
    if (employees.length || /сотруднику|работнику|физическ[а-я]*\s+лицу/.test(normalized))
      return "payroll-person";
    return "payroll";
  }
  if (
    /перечислениеналога|перечисление.*отчислен|перечисление.*взнос/i.test(operation) ||
    ref(row.ВидНалога_Key) ||
    text(row.КодБК ?? row.КБК) ||
    /(?:^|[^а-я])(?:опв|восмс|оосмс|ипн|кпн)(?=$|[^а-я])|налог|пен[яиюей]|штраф/.test(normalized)
  ) {
    return /(?:^|[^а-я])пен(?:я|и|ю|ей|е|ям|ями)(?=$|[^а-я])|штраф/.test(normalized) ||
      /пени|штраф/i.test(text(row.ВидПлатежа) ?? "")
      ? "budget-penalty"
      : "budget";
  }
  return "ordinary";
}

/** Keep the type with every value. A subconto is evidence about the past payment only. */
function analyticsOf(row: Row) {
  const fields = Object.keys(row)
    .filter((k) => /^Субконто(Дт|Кт)(БУ|НУ)[1-3]$/u.test(k))
    .sort();
  const entries = [];
  for (const key of fields) {
    const raw = text(row[key]);
    const type = text(row[key + "_Type"])?.replace(/^StandardODATA\./, "");
    if (!raw || raw === EMPTY_GUID || type === "Undefined") continue;
    const title = key.replace(/^Субконто(Дт|Кт)(БУ|НУ)([1-3])$/u, "$1 $2 $3");
    entries.push([title, type, raw].filter(Boolean).join(" · "));
  }
  return entries.length ? entries.join(" / ") : null;
}

export function describe(row: Row) {
  const lines = rowList(row[breakdownName]);
  const activeLines = lines.filter(
    (line) =>
      minorUnits(line.СуммаПлатежа) !== 0n ||
      (minorUnits(line.СуммаВзаиморасчетов) ?? 0n) !== 0n ||
      (minorUnits(line.СуммаНДС) ?? 0n) !== 0n,
  );
  const bases = specialTables.flatMap((name) => rowList(row[name]));
  const purpose = text(row.НазначениеПлатежа) ?? text(row.Комментарий);
  const operation = text(row.ВидОперации);
  const paymentCode = text(row.КодНазначенияПлатежа) ?? text(row.КНП);
  const budgetCode = text(row.КодБК) ?? text(row.КБК);
  const employees = refs([row, ...lines, ...bases], employeeFields);
  const counterparties = refs([row, ...activeLines], ["Контрагент_Key"]);
  const ledgers = refs([row, ...activeLines, ...bases], ledgerFields);
  const taxLedgers = refs([row, ...activeLines, ...bases], taxLedgerFields);
  const ledgerSources =
    ledgers.length > 1 || taxLedgers.length > 1
      ? [
          { location: "Шапка", item: row },
          ...activeLines.map((item, i) => ({ location: "Строка " + (text(item.LineNumber) ?? i + 1), item })),
          ...bases.map((item, i) => ({
            location: "Ведомость, строка " + (text(item.LineNumber) ?? i + 1),
            item,
          })),
        ].flatMap(({ location, item }) => {
          const ledgerRef = field(item, ledgerFields);
          const taxLedgerRef = field(item, taxLedgerFields);
          return ledgerRef || taxLedgerRef ? [{ location, ledgerRef, taxLedgerRef }] : [];
        })
      : null;
  return {
    row,
    purpose,
    words: purposeWords(purpose ?? ""),
    operation,
    kind: kind(row, purpose ?? "", operation ?? "", paymentCode, employees),
    analytics: analyticsOf(row),
    paymentCode,
    budgetCode,
    taxRef: ref(row.ВидНалога_Key),
    printedContract:
      spelling(purpose ?? "").match(/договор[а-я]*\s*(?:№|#)\s*([а-яa-z0-9\w/-]+)/)?.[1] ?? null,
    counterparty: counterparties.length === 1 ? counterparties[0]! : null,
    counterparties,
    counterpartyAccount: field(row, ["СчетКонтрагента_Key", "БанковскийСчетКонтрагента_Key"]),
    ownAccount: field(row, ownAccountFields),
    bankLedger: ref(row.СчетБанк_Key),
    bankTaxLedger: ref(row.СчетБанкНУ_Key),
    employees,
    contracts: refs([row, ...activeLines], contractFields),
    bases: refs([row, ...lines, ...bases], basisFields),
    basisTypes: [
      ...new Set(
        [row, ...lines, ...bases].flatMap((item) =>
          basisFields
            .filter((name) => ref(item[name]))
            .map((name) => text(item[name.replace(/_Key$/, "") + "_Type"]) ?? null)
            .filter((value) => value !== null),
        ),
      ),
    ].sort(),
    flows: refs([row, ...activeLines, ...bases], cashFlowFields),
    ledgers,
    ledgerSources,
    taxLedgers,
    advances: refs([row, ...activeLines], advanceFields),
    linePatterns: [
      ...new Set(
        lines.map((line) =>
          JSON.stringify(
            [ledgerFields, taxLedgerFields, advanceFields, cashFlowFields].map((names) =>
              refs([line], names),
            ),
          ),
        ),
      ),
    ].sort(),
    lineDetails: lines.length
      ? lines
          .map((line, index) =>
            [
              `Строка ${text(line.LineNumber) ?? index + 1}`,
              ["Платёж", line.СуммаПлатежа],
              ["Взаиморасчёты", line.СуммаВзаиморасчетов],
              ["Курс взаиморасчётов", line.КурсВзаиморасчетов],
              ["Кратность", line.КратностьВзаиморасчетов],
              ["НДС", line.СуммаНДС],
              ["Валюта взаиморасчётов", ref(line.ВалютаВзаиморасчетов_Key)],
              ...[
                ["Договор", contractFields],
                ["Статья ДДС", cashFlowFields],
                ["БУ", ledgerFields],
                ["НУ", taxLedgerFields],
                ["Авансы", advanceFields],
                ["Основание", basisFields],
              ].map(([label, names]) => [label, refs([line], names as string[]).join(", ") || null]),
            ]
              .flatMap((entry) =>
                typeof entry === "string"
                  ? [entry]
                  : text(entry[1]) !== null
                    ? [`${entry[0]}: ${text(entry[1])}`]
                    : [],
              )
              .join(" · "),
          )
          .join("\n")
      : null,
  };
}
type Fact = ReturnType<typeof describe>;
const intersects = (a: string[], b: string[]) => a.some((value) => b.includes(value));
const eq = (a: string | null, b: string | null) => a !== null && a === b;
const differ = (a: string | null, b: string | null) => a !== null && b !== null && a !== b;
const identical = (a: string[], b: string[]) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

function purposeMatches(source: string[], candidate: string[]): boolean {
  const a = [...new Set(source)];
  const b = [...new Set(candidate)];
  const common = a.filter((word) => b.includes(word)).length;
  return common >= 2 && common / Math.max(a.length, b.length) >= 0.8;
}

export function hasContext(source: Fact) {
  return !!(
    source.counterparty ||
    source.counterpartyAccount ||
    source.contracts.length ||
    source.bases.length ||
    source.employees.length ||
    source.printedContract ||
    source.taxRef ||
    source.budgetCode ||
    source.words.length >= 2
  );
}

export function comparePayments(source: Fact, candidate: Fact) {
  if (source.kind !== candidate.kind && !(source.kind === "loan" && candidate.kind.startsWith("loan-")))
    return;
  const sourcePartyDifferent = differ(source.counterparty, candidate.counterparty);
  const party = eq(source.counterparty, candidate.counterparty);
  const partyAccount = !sourcePartyDifferent && eq(source.counterpartyAccount, candidate.counterpartyAccount);
  const contract = intersects(source.contracts, candidate.contracts);
  const basis = intersects(source.bases, candidate.bases);
  const employee = intersects(source.employees, candidate.employees);
  const samePrintedContract = eq(source.printedContract, candidate.printedContract);
  const purpose = purposeMatches(source.words, candidate.words);
  const operation = eq(source.operation, candidate.operation);
  const paymentCode = eq(source.paymentCode, candidate.paymentCode);
  const budget = eq(source.budgetCode, candidate.budgetCode) || eq(source.taxRef, candidate.taxRef);

  if (source.kind.startsWith("loan")) {
    if (
      sourcePartyDifferent ||
      differ(source.printedContract, candidate.printedContract) ||
      (source.contracts.length > 0 && candidate.contracts.length > 0 && !contract) ||
      !(contract || samePrintedContract || (party && basis))
    )
      return;
  } else if (source.kind === "bank-fee") {
    const exactSingleService =
      source.words.length === 1 &&
      identical(source.words, candidate.words) &&
      /^(?:перевод|обслуживание|ведение|эквайринг|выдачу|снятие)$/.test(source.words[0]!) &&
      (party || partyAccount || paymentCode);
    if ((!purpose && !exactSingleService) || differ(source.paymentCode, candidate.paymentCode)) return;
  } else if (source.kind.startsWith("payroll")) {
    if (source.employees.length && candidate.employees.length && !employee) return;
    if (!(employee || basis || (party && (purpose || operation) && source.kind !== "payroll-person"))) return;
  } else if (source.kind.startsWith("budget")) {
    if (
      differ(source.taxRef, candidate.taxRef) ||
      (differ(source.budgetCode, candidate.budgetCode) && !eq(source.taxRef, candidate.taxRef))
    )
      return;
    if (!(budget || basis || (party && purpose))) return;
  } else if (
    !((party || partyAccount) && (operation || purpose || paymentCode || contract || basis)) &&
    !((contract || basis) && (operation || purpose || basis)) &&
    !(purpose && operation && !sourcePartyDifferent)
  ) {
    return;
  }

  const signals: Array<[boolean, number, string]> = [
    [employee, 11, "Тот же сотрудник"],
    [basis, 10, "Совпадает документ-основание"],
    [contract, 9, "Совпадает ссылка на договор"],
    [samePrintedContract, 7, "Тот же номер договора в назначении"],
    [partyAccount, 6, "Совпадает счёт получателя или плательщика"],
    [party, 5, "Тот же контрагент"],
    [purpose, 5, "Сходное содержание назначения платежа"],
    [budget, 4, "Совпадает вид платежа в бюджет"],
    [operation, 3, "Тот же вид операции"],
    [paymentCode, 2, "Тот же КНП"],
    [intersects(source.ledgers, candidate.ledgers), 7, "Совпадает счёт БУ"],
    [intersects(source.taxLedgers, candidate.taxLedgers), 7, "Совпадает счёт НУ"],
  ];
  const matches = signals.filter(([present]) => present);
  const differences = [
    sourcePartyDifferent ? "Другой контрагент. Его аналитику нельзя использовать для текущего платежа" : null,
    differ(source.operation, candidate.operation) ? "Другой вид операции" : null,
    source.kind === "loan" && candidate.kind !== "loan"
      ? "Подтип кредита в исходном назначении не указан"
      : null,
    differ(source.paymentCode, candidate.paymentCode) ? "Другой КНП" : null,
    differ(source.budgetCode, candidate.budgetCode) ? "Другой КБК" : null,
    source.contracts.length && candidate.contracts.length && !identical(source.contracts, candidate.contracts)
      ? "Другой состав договоров"
      : null,
    source.ledgers.length && candidate.ledgers.length && !identical(source.ledgers, candidate.ledgers)
      ? "Другие счета БУ"
      : null,
    source.taxLedgers.length &&
    candidate.taxLedgers.length &&
    !identical(source.taxLedgers, candidate.taxLedgers)
      ? "Другие счета НУ"
      : null,
    differ(source.analytics, candidate.analytics) ? "Другие субконто" : null,
    source.flows.length && candidate.flows.length && !identical(source.flows, candidate.flows)
      ? "Другие статьи ДДС"
      : null,
  ].filter((value) => value !== null);
  return {
    score: matches.reduce((total, [, weight]) => total + weight, 0) - (sourcePartyDifferent ? 2 : 0),
    matchReasons: matches.map(([, , label]) => label).join(" · "),
    differences: differences.length ? differences.join(" · ") : null,
    counterpartyAnalyticsCompatible: party,
    pattern: JSON.stringify([
      candidate.operation,
      candidate.budgetCode,
      candidate.bankLedger,
      candidate.bankTaxLedger,
      candidate.ledgers,
      candidate.taxLedgers,
      candidate.advances,
      candidate.flows,
      candidate.linePatterns,
      candidate.analytics,
    ]),
  };
}

/**
 * Баллы точного двойника платежа — мера для доли сходства. Для банковской комиссии важна услуга, а не банк: сторона и
 * её счёт поднимают образец, но их несовпадение не делает его непохожим.
 */
export function twinScore(source: Fact): number | undefined {
  const twin = comparePayments(source, source)?.score;
  if (twin === undefined || source.kind !== "bank-fee") return twin;
  return twin - (source.counterparty ? 5 : 0) - (source.counterpartyAccount ? 6 : 0);
}
