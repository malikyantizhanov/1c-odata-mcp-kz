/**
 * Справка о периоде услуги в счетах покупателю для REST prepare.
 *
 * Задача: в строке табличной части «Услуги» счёта (Номенклатура_Key, Содержание,
 * Количество, Цена, Сумма) явно указан месяц обслуживания. В нескольких подряд
 * счетах этот месяц — следующий за месяцем даты документа, а у соседнего клиента
 * может быть текущий или предыдущий. Копировать такой счёт вслепую рискованно,
 * поэтому prepare показывает период нового счёта только как вариант и требует
 * уточнения, а не перезаписывает автоматически.
 *
 * Только чтение и только из уже полученных строк в памяти: новых запросов к 1С
 * helper не делает. В ответ метода hint попадает тем же путём, что и остальной
 * documentHistory — через spread `...related` в prepareRest (см. rest.ts: finish),
 * а наружу уходит JSON или text/toon через losslessToon в rest/http.ts. Поэтому
 * здесь только JSON-примитивы: строки, числа, boolean, null, массивы и объекты.
 * Исходные тексты строк, суммы, ставки, цены и персональные данные в hint не
 * копируются — только даты YYYY-MM-DD, периоды YYYY-MM и смещения в месяцах.
 */

export const CUSTOMER_INVOICE_SETS: ReadonlySet<string> = new Set([
  "Document_СчетНаОплатуПокупателю",
  "Document_СчетНаОплатуПокупателя",
  "Document_СчетПокупателю",
]);

export function isCustomerInvoiceSet(entitySet: string): boolean {
  return CUSTOMER_INVOICE_SETS.has(entitySet);
}

export type ServicePeriodRelation = "next-month" | "same-month" | "prev-month" | "other";

export type ServicePeriodHintStatus =
  "proposed" | "needs_clarification" | "no_evidence" | "not_applicable" | "insufficient_context";

export interface ServicePeriodObservation {
  /** Дата документа-источника наблюдения, YYYY-MM-DD. */
  date: string;
  /** Явно указанный в строке период услуги, YYYY-MM. */
  period: string;
  /** Смещение периода услуги от месяца даты документа, в месяцах. */
  offset: number;
  /** Проведён ли документ-источник. Непроведённые — только справка. */
  posted: boolean;
}

export interface ServicePeriodRepeat {
  status: "none" | "same_period_found" | "unknown";
  detail: string | null;
}

export interface ServicePeriodHint {
  status: ServicePeriodHintStatus;
  /** true — период нельзя подставлять автоматически, уточните у бухгалтера. */
  needsClarification: boolean;
  /** Единая связь периода услуги с датой документа, если установлена. */
  relation: ServicePeriodRelation | null;
  /** Сжатые наблюдения без текстов строк и персональных данных. */
  observed: ServicePeriodObservation[];
  /** Предлагаемый период услуги для новой даты, YYYY-MM; null — не предлагать. */
  proposedPeriod: string | null;
  /**
   * Вопросный месяц-кандидат для нового счёта, YYYY-MM. Только справка-вопрос
   * по непроведённым счетам: proposedPeriod при этом всегда null.
   * Отсутствует — вариант не установлен (причина — в explanation).
   */
  monthForChoice?: string;
  /** Статус проверки: нет ли уже счёта с предлагаемым периодом. */
  repeat: ServicePeriodRepeat;
  /** Существенные расхождения, мешающие предложению. */
  discrepancies: string[];
  /** Короткое объяснение для бухгалтера. */
  explanation: string;
}

type Row = Record<string, unknown>;

const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
const guidText = (value: unknown): string | null =>
  typeof value === "string" &&
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value) &&
  value.toLowerCase() !== EMPTY_GUID
    ? value
    : null;

const monthIndexOf = (year: number, month: number): number => year * 12 + (month - 1);

const periodOfIndex = (index: number): string => {
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
};

const docMonthIndex = (date: unknown): number | null => {
  if (typeof date !== "string") return null;
  const match = /^(\d{4})-(\d{2})-\d{2}/.exec(date.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
  if (year < 2000 || year > 2099) return null;
  return monthIndexOf(year, month);
};

const MONTH_NAMES: Array<{ pattern: RegExp; month: number }> = [
  { pattern: /январ[ьяе]|(?<![\p{L}])янв(?![\p{L}])/u, month: 1 },
  { pattern: /феврал[ьяе]|(?<![\p{L}])фев(?![\p{L}])/u, month: 2 },
  { pattern: /марта?е?|(?<![\p{L}])мар(?![\p{L}])/u, month: 3 },
  { pattern: /апрел[ьяе]|(?<![\p{L}])апр(?![\p{L}])/u, month: 4 },
  { pattern: /ма[яйе](?![\p{L}])/u, month: 5 },
  { pattern: /июн[ьяе]|(?<![\p{L}])июн(?![\p{L}])/u, month: 6 },
  { pattern: /июл[ьяе](?![\p{L}])/u, month: 7 },
  { pattern: /август[ае]?|(?<![\p{L}])авг(?![\p{L}])/u, month: 8 },
  { pattern: /сентябр[ьяе]|(?<![\p{L}])сент?(?![\p{L}])/u, month: 9 },
  { pattern: /октябр[ьяе]|(?<![\p{L}])окт(?![\p{L}])/u, month: 10 },
  { pattern: /ноябр[ьяе]|(?<![\p{L}])ноя(?![\p{L}])/u, month: 11 },
  { pattern: /декабр[ьяе]|(?<![\p{L}])дек(?![\p{L}])/u, month: 12 },
];

const YEAR_PATTERN = /\b(20\d{2})\b/g;
const NUMERIC_PATTERNS = [/\b(0[1-9]|1[0-2])[./](20\d{2})\b/g, /\b(20\d{2})-(0[1-9]|1[0-2])\b/g];

/**
 * Явно указанный месяц и год услуги в тексте строки, YYYY-MM.
 * Без года (один месяц), с несколькими разными месяцами/годами — null:
 * гипотеза вместо факта не выдаётся.
 */
export function parseServicePeriodText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.toLowerCase().replace(/ё/g, "е");
  if (!text.trim()) return null;
  const found = new Set<string>();
  for (const { pattern, month } of MONTH_NAMES) {
    if (!pattern.test(text)) continue;
    YEAR_PATTERN.lastIndex = 0;
    const years = new Set<string>();
    for (let m = YEAR_PATTERN.exec(text); m; m = YEAR_PATTERN.exec(text)) years.add(m[1]!);
    if (years.size !== 1) return null;
    found.add(`${[...years][0]}-${String(month).padStart(2, "0")}`);
  }
  for (const pattern of NUMERIC_PATTERNS) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      const yearFirst = m[1]!.length === 4;
      const year = yearFirst ? m[1]! : m[2]!;
      const month = yearFirst ? m[2]! : m[1]!;
      found.add(`${year}-${month}`);
    }
  }
  return found.size === 1 ? [...found][0]! : null;
}

const serviceRefsOf = (row: Row): { refs: string[]; multi: boolean } => {
  const lines = Array.isArray(row["Услуги"]) ? row["Услуги"] : [];
  const refs = new Set<string>();
  let multi = false;
  for (const line of lines) {
    if (!line || typeof line !== "object" || Array.isArray(line)) continue;
    const ref = guidText((line as Row)["Номенклатура_Key"]);
    if (ref) {
      if (refs.size && !refs.has(ref)) multi = true;
      refs.add(ref);
    }
  }
  return { refs: [...refs].sort(), multi };
};

/** Явные периоды услуги по строкам документа; несколько разных — неоднозначность. */
const periodsOf = (row: Row): { periods: string[]; ambiguous: boolean; hasLines: boolean } => {
  const lines = Array.isArray(row["Услуги"]) ? row["Услуги"] : [];
  const rows = lines.filter((l): l is Row => !!l && typeof l === "object" && !Array.isArray(l));
  if (!rows.length) return { periods: [], ambiguous: false, hasLines: false };
  const periods = new Set<string>();
  let dated = 0;
  for (const line of rows) {
    const period = parseServicePeriodText(line["Содержание"]);
    if (period) {
      dated++;
      periods.add(period);
    }
  }
  if (!dated) return { periods: [], ambiguous: false, hasLines: true };
  return {
    periods: [...periods].sort(),
    ambiguous: periods.size > 1,
    hasLines: true,
  };
};

export interface ServicePeriodInput {
  entitySet: string;
  /** Дата нового документа, из которой считается предложение. */
  sourceDate: unknown;
  sourceContract: string | null;
  sourceService: string | null;
  /** Опубликована ли табличная часть «Услуги» у вида. */
  servicesPublished: boolean;
  /** Уже полученные проведённые строки выборки (без новых запросов). */
  posted: Row[];
  /** Уже полученные непроведённые строки-справки (без новых запросов). */
  drafts: Row[];
}

interface Signal extends ServicePeriodObservation {
  service: string;
  contract: string | null;
  monthIndex: number;
}

const toSignal = (row: Row, posted: boolean): Signal | null => {
  const when = docMonthIndex(row["Date"]);
  if (when === null) return null;
  const date = typeof row["Date"] === "string" ? row["Date"].slice(0, 10) : null;
  if (!date) return null;
  const { periods, ambiguous } = periodsOf(row);
  if (ambiguous || periods.length !== 1) return null;
  const period = periods[0]!;
  const [year, month] = period.split("-").map(Number);
  const periodIndex = monthIndexOf(year!, month!);
  const { refs, multi } = serviceRefsOf(row);
  if (multi || refs.length !== 1) return null;
  return {
    date,
    period,
    offset: periodIndex - when,
    posted,
    service: refs[0]!,
    contract: guidText(row["ДоговорКонтрагента_Key"]),
    monthIndex: when,
  };
};

const relationOf = (offset: number): ServicePeriodRelation =>
  offset === 1 ? "next-month" : offset === 0 ? "same-month" : offset === -1 ? "prev-month" : "other";

export function emptyServicePeriodHint(
  status: ServicePeriodHintStatus,
  explanation: string,
  discrepancies: string[] = [],
): ServicePeriodHint {
  return {
    status,
    needsClarification: status === "needs_clarification" || status === "insufficient_context",
    relation: null,
    observed: [],
    proposedPeriod: null,
    repeat: {
      status: status === "proposed" ? "none" : "unknown",
      detail: null,
    },
    discrepancies,
    explanation,
  };
}

const relationTextOf = (relation: ServicePeriodRelation): string =>
  relation === "next-month"
    ? "следующий за месяцем даты"
    : relation === "same-month"
      ? "тот же месяц, что и дата"
      : relation === "prev-month"
        ? "предыдущий перед месяцем даты"
        : "со смещением в месяцах от даты";

/**
 * Справка-вопрос по одним непроведённым счетам (проведённых нет).
 * Предложения нет: proposedPeriod всегда null, needsClarification всегда true.
 * Вопросный месяц monthForChoice ставится только при устойчивой картине:
 * больше двух подряд идущих месяцев справок с единой связью периода и даты,
 * одна услуга, один договор (пустой и заполненный не смешиваются), без
 * разрывов и конфликтов. Цена и суммы в справках игнорируются — они не
 * переносятся. Противоречивые и неполные выборки варианта не дают, причина
 * называется честно. Разрешений на запись или копирование не выдаётся.
 */
function assessDraftOnlyQuestion(
  drafts: Signal[],
  newDateIndex: number,
  observed: ServicePeriodObservation[],
  discrepancies: string[],
  ambiguousDrafts: number,
): ServicePeriodHint {
  const deny = (why: string): ServicePeriodHint => ({
    status: "needs_clarification",
    needsClarification: true,
    relation: null,
    observed,
    proposedPeriod: null,
    repeat: { status: "unknown", detail: null },
    discrepancies,
    explanation:
      `По непроведённым справкам вопрос о периоде не ставится: ${why}. ` +
      "Период нового счёта уточните по первичке; непроведённые счета проводок не дают и ничего не разрешают.",
  });
  if (ambiguousDrafts > 0)
    return deny(`в ${ambiguousDrafts} справ. разные периоды в строках — опора противоречива`);
  const contracts = new Set<string | null>(drafts.map((s) => s.contract));
  if (contracts.size > 1)
    return deny("справки относятся к разным договорам, пустой и заполненный не смешиваются");
  const offsets = new Set(drafts.map((s) => s.offset));
  if (offsets.size > 1) return deny("связь периода услуги с датой документа в справках не едина");
  if (drafts.length < 3) return deny("одинаково датированных справок подряд меньше трёх");
  const months = [...new Set(drafts.map((s) => s.monthIndex))].sort((a, b) => a - b);
  if (months.length < 3) return deny("справки не покрывают три разных подряд идущих месяца документов");
  if (!months.every((m, i) => i === 0 || m === months[i - 1]! + 1))
    return deny("месяцы справок идут с разрывом");
  const offset = [...offsets][0]!;
  const relation = relationOf(offset);
  const monthForChoice = periodOfIndex(newDateIndex + offset);
  const from = periodOfIndex(months[0]!);
  const to = periodOfIndex(months[months.length - 1]!);
  return {
    status: "needs_clarification",
    needsClarification: true,
    relation,
    observed,
    proposedPeriod: null,
    monthForChoice,
    repeat: { status: "unknown", detail: null },
    discrepancies,
    explanation:
      `По ${drafts.length} непроведённым справкам подряд (периоды ${from}…${to}) связь едина: ` +
      `период услуги — ${relationTextOf(relation)}, для новой даты это ${monthForChoice}. ` +
      "Это только вопрос, а не предложение: непроведённые счета проводок не дают, " +
      `суммы и цены из справок не переносятся — какой месяц указать в новом счёте, уточните у бухгалтера: ${monthForChoice}?`,
  };
}

/**
 * Детерминированная оценка периода услуги по уже загруженным строкам.
 * Предложение — только при единственной устойчивой истории: не менее трёх
 * разных подряд идущих месяцев документов с одной связью периода и даты,
 * одна организация/покупатель/валюта (обеспечено выборкой), одна услуга,
 * без разрывов и конфликтов, договор — при наличии в источнике.
 */
export function assessInvoiceServicePeriod(input: ServicePeriodInput): ServicePeriodHint {
  const { entitySet, sourceContract, sourceService, servicesPublished, posted, drafts } = input;
  if (!isCustomerInvoiceSet(entitySet))
    return emptyServicePeriodHint(
      "not_applicable",
      "Вид не является счётом покупателю — справка о периоде услуги не строится.",
    );
  const newDateIndex = docMonthIndex(input.sourceDate);
  if (newDateIndex === null || typeof input.sourceDate !== "string")
    return emptyServicePeriodHint(
      "insufficient_context",
      "Нужна дата нового документа, чтобы соотнести период услуги.",
    );
  if (!servicesPublished)
    return emptyServicePeriodHint(
      "insufficient_context",
      "Вид не публикует табличную часть «Услуги» — период услуги проверить не по чему.",
    );

  const discrepancies: string[] = [];
  const postedSignals: Signal[] = [];
  let ambiguousPosted = 0;
  let multiServicePosted = 0;
  let contractMismatch = 0;
  let serviceMismatch = 0;
  for (const row of posted) {
    const signal = toSignal(row, true);
    if (!signal) {
      const { ambiguous, hasLines } = periodsOf(row);
      if (ambiguous) ambiguousPosted++;
      else if (hasLines) {
        const { refs, multi } = serviceRefsOf(row);
        if (multi || refs.length > 1) multiServicePosted++;
      }
      continue;
    }
    if (sourceService && signal.service !== sourceService) {
      serviceMismatch++;
      continue;
    }
    if (sourceContract && signal.contract !== sourceContract) {
      contractMismatch++;
      continue;
    }
    postedSignals.push(signal);
  }

  const draftSignals: Signal[] = [];
  let ambiguousDrafts = 0;
  for (const row of drafts) {
    const signal = toSignal(row, false);
    if (!signal) {
      if (periodsOf(row).ambiguous) ambiguousDrafts++;
      continue;
    }
    if (sourceService && signal.service !== sourceService) continue;
    if (sourceContract && signal.contract !== sourceContract) continue;
    draftSignals.push(signal);
  }

  if (ambiguousPosted)
    discrepancies.push(
      `В ${ambiguousPosted} пров. док. разные периоды в строках — исключены, период неоднозначен.`,
    );
  if (multiServicePosted)
    discrepancies.push(`В ${multiServicePosted} пров. док. несколько услуг — исключены, нужна одна услуга.`);
  if (serviceMismatch)
    discrepancies.push(`${serviceMismatch} пров. док. с другой услугой — вне области справки.`);
  if (contractMismatch)
    discrepancies.push(`${contractMismatch} пров. док. с другим договором — вне области справки.`);
  if (ambiguousDrafts)
    discrepancies.push(
      `В ${ambiguousDrafts} непров. справках разные периоды в строках — как опора не годятся.`,
    );

  const usable = postedSignals;
  // При пустых проведённых единый сервис считается по непроведённым справкам:
  // иначе 0 проведённых + N справок одной услуги ложно читались бы как
  // «несколько услуг».
  const scopeSignals = usable.length ? usable : draftSignals;
  const services = new Set(scopeSignals.map((s) => s.service));
  const service = services.size === 1 ? [...services][0]! : null;

  const observed: ServicePeriodObservation[] = [...postedSignals, ...draftSignals]
    .sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : a.posted === b.posted ? 0 : a.posted ? -1 : 1,
    )
    .slice(0, 8)
    .map(({ date, period, offset, posted: isPosted }) => ({
      date,
      period,
      offset,
      posted: isPosted,
    }));

  if (!usable.length && !draftSignals.length)
    return {
      ...emptyServicePeriodHint(
        "no_evidence",
        "В проверенных документах нет строк услуги с явно указанным месяцем и годом — период уточните по первичке.",
        discrepancies,
      ),
      observed,
    };

  if (!service) {
    return {
      status: "needs_clarification",
      needsClarification: true,
      relation: null,
      observed,
      proposedPeriod: null,
      repeat: { status: "unknown", detail: null },
      discrepancies: [
        ...discrepancies,
        "История затрагивает несколько услуг — единый паттерн не установлен.",
      ],
      explanation:
        "Периоды услуги в истории относятся к разным услугам. Уточните, за какую услугу и какой месяц выставляется счёт.",
    };
  }

  const offsets = new Set(usable.map((s) => s.offset));
  const months = [...new Set(usable.map((s) => s.monthIndex))].sort((a, b) => a - b);
  const consecutive = months.length >= 3 && months.every((m, i) => i === 0 || m === months[i - 1]! + 1);
  const relation = offsets.size === 1 ? relationOf([...offsets][0]!) : null;

  const draftOnly = !usable.length && draftSignals.length > 0;
  if (draftOnly)
    return assessDraftOnlyQuestion(draftSignals, newDateIndex, observed, discrepancies, ambiguousDrafts);
  if (usable.length < 3 || !consecutive || !relation) {
    const why =
      usable.length < 3
        ? "надёжных проведённых наблюдений меньше трёх"
        : !consecutive
          ? "месяцы документов идут с разрывом"
          : "связь периода услуги с датой документа не едина";
    return {
      status: "needs_clarification",
      needsClarification: true,
      relation,
      observed,
      proposedPeriod: null,
      repeat: { status: "unknown", detail: null },
      discrepancies,
      explanation:
        `История услуги заметна, но для предложения мало: ${why}. ` +
        "Период нового счёта покажите как вариант и уточните у бухгалтера; соседние формы не сверялись.",
    };
  }

  const offset = [...offsets][0]!;
  const proposedPeriod = periodOfIndex(newDateIndex + offset);
  const clash = [...postedSignals, ...draftSignals].find((s) => s.period === proposedPeriod);
  if (clash) {
    return {
      status: "needs_clarification",
      needsClarification: true,
      relation,
      observed,
      proposedPeriod,
      repeat: {
        status: "same_period_found",
        detail: `Период ${proposedPeriod} уже указан в ${clash.posted ? "проведённом" : "непроведённом"} документе от ${clash.date} — возможно, счёт за этот месяц уже выставлялся.`,
      },
      discrepancies,
      explanation:
        `По устойчивой истории период нового счёта — ${proposedPeriod}, но такой период уже встречается. ` +
        "Не копируйте прошлый счёт вслепую: уточните, выставлялся ли счёт за этот месяц.",
    };
  }

  return {
    status: "proposed",
    needsClarification: false,
    relation,
    observed,
    proposedPeriod,
    repeat: { status: "none", detail: null },
    discrepancies,
    explanation:
      `По ${months.length} подряд идущим месяцам период услуги — ${relation === "next-month" ? "следующий за месяцем даты" : relation === "same-month" ? "тот же месяц, что и дата" : relation === "prev-month" ? "предыдущий перед месяцем даты" : `со смещением ${offset} мес.`} (${proposedPeriod} для новой даты). ` +
      "Это вариант, а не автоподстановка: ставки, цены и договор из истории не переносятся; соседние формы не сверялись.",
  };
}
