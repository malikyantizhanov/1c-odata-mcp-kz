import type { DocumentFields, Issue } from "./document-fields.js";

/** Validate the period and staff inputs of a generic draft. The 1C calculation workflow
 * remains responsible for its own computed rows and for determining monetary results. */
type Row = Record<string, unknown>;
type Ctx = { schema: DocumentFields; fields: Record<string, unknown>; tables: Record<string, unknown> };

const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
const EMPTY_DATE = "0001-01-01";
const PERSON_KEYS = ["Сотрудник_Key", "ФизЛицо_Key", "Физлицо_Key", "ФизическоеЛицо_Key", "ФизЛицо"];
const TAX_SUMS = [
  "Налог",
  "Взнос",
  "Отчисление",
  "ОблагаемаяБаза",
  "ПримененныйВычет",
  "РазрешенныйВычет",
  "ПримененнаяЛьгота",
  "НалогСПревышения",
];
const INCOME_OPS = ["ДоходыВНатуральнойФорме", "ДоходыИП", "ДоходыКонтрагентов"];
const TABLE_LABEL: Record<string, string> = {
  РаботникиОрганизации: "Работники организации",
  ОсновныеНачисления: "Основные начисления",
  Начисления: "Начисления",
  ФизическиеЛица: "Физические лица",
  Зарплата: "Зарплата",
  СведенияОДоходах: "Сведения о доходах",
};

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const isEmpty = (v: unknown): boolean => {
  if (v === undefined || v === null || v === "") return true;
  if (typeof v !== "string") return false;
  const t = v.trim();
  return t === "" || t.toLowerCase() === EMPTY_GUID || t.startsWith(EMPTY_DATE);
};
const rowsOf = (tables: Record<string, unknown>, name: string): Row[] => {
  const v = tables[name];
  if (!Array.isArray(v)) return [];
  return v.filter((r): r is Row => !!r && typeof r === "object" && !Array.isArray(r));
};
const personOf = (row: Row): string | undefined => {
  for (const k of PERSON_KEYS) {
    const t = text(row[k]);
    if (t && !isEmpty(t)) return t;
  }
  return undefined;
};
const realDay = (y: string, m: string, d: string): boolean => {
  const dt = new Date(`${y}-${m}-${d}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().startsWith(`${y}-${m}-${d}`);
};
const isMonthStart = (v: unknown): boolean => {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(0[1-9]|1[0-2])-01(?:[T ].*)?$/.exec(v.trim());
  return !!m && realDay(m[1]!, m[2]!, "01");
};
const isDay = (v: unknown): boolean => {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(v.trim());
  return !!m && realDay(m[1]!, m[2]!, m[3]!);
};
const numOf = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim().replace(/\s+/g, "").replace(",", "."));
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
};

const headerPath = (schema: DocumentFields, onec: string): string =>
  schema.header.find((b) => b.param.onec === onec)?.param.path ?? `/draft/${onec}`;
const headerLabel = (schema: DocumentFields, onec: string, fallback: string): string =>
  schema.header.find((b) => b.param.onec === onec)?.param.label || fallback;
const cellBinding = (schema: DocumentFields, table: string, onec: string) =>
  schema.tables.get(table)?.find((b) => b.param.onec === onec);
const cellPath = (schema: DocumentFields, table: string, onec: string, i: number): string => {
  const base = cellBinding(schema, table, onec)?.param.path ?? `/draft/tables/${table}/*/${onec}`;
  return base.includes("/*/") ? base.replace("/*/", `/${i}/`) : `${base}/${i}`;
};
const tableLabel = (t: string): string => TABLE_LABEL[t] ?? t;
const editable = (schema: DocumentFields, table: string): boolean => schema.tables.has(table);

const issue = (path: string, code: string, message: string, expected?: string): Issue =>
  expected === undefined ? { path, code, message } : { path, code, message, expected };

const checkPeriod = (ctx: Ctx, onec: string, fallback: string): Issue[] => {
  const v = ctx.fields[onec];
  const name = `«${headerLabel(ctx.schema, onec, fallback)}»`;
  if (isEmpty(v))
    return [
      issue(headerPath(ctx.schema, onec), "required", `Укажите месяц — первое число месяца в поле ${name}.`),
    ];
  if (!isMonthStart(v))
    return [
      issue(
        headerPath(ctx.schema, onec),
        "invalid_period",
        `${name}: нужно первое число месяца. Дата документа может отличаться от месяца начисления.`,
        "ГГГГ-ММ-01T00:00:00",
      ),
    ];
  return [];
};

const checkRows = (ctx: Ctx, table: string): Issue[] =>
  rowsOf(ctx.tables, table).length
    ? []
    : [
        issue(
          `/draft/tables/${table}`,
          "required",
          `Добавьте хотя бы одну строку в «${tableLabel(table)}» — без сотрудников документ пуст.`,
        ),
      ];

const checkRowPersons = (ctx: Ctx, table: string, fallbackKey: string): Issue[] => {
  if (!editable(ctx.schema, table) && rowsOf(ctx.tables, table).length) return [];
  const out: Issue[] = [];
  rowsOf(ctx.tables, table).forEach((row, i) => {
    if (personOf(row)) return;
    const key = PERSON_KEYS.find((k) => cellBinding(ctx.schema, table, k)) ?? fallbackKey;
    out.push(
      issue(
        cellPath(ctx.schema, table, key, i),
        "required",
        `Укажите сотрудника в строке ${i + 1} таблицы «${tableLabel(table)}».`,
      ),
    );
  });
  return out;
};

const checkRowDate = (ctx: Ctx, table: string, onec: string, what: string): Issue[] => {
  const out: Issue[] = [];
  rowsOf(ctx.tables, table).forEach((row, i) => {
    const v = row[onec];
    const path = cellPath(ctx.schema, table, onec, i);
    if (isEmpty(v))
      out.push(issue(path, "required", `Укажите ${what} в строке ${i + 1} таблицы «${tableLabel(table)}».`));
    else if (!isDay(v))
      out.push(issue(path, "invalid_date", `${what} в строке ${i + 1}: проверьте календарную дату.`));
  });
  return out;
};

const checkRowMonth = (ctx: Ctx, table: string, onec: string, what: string): Issue[] => {
  const out: Issue[] = [];
  rowsOf(ctx.tables, table).forEach((row, i) => {
    const v = row[onec];
    const path = cellPath(ctx.schema, table, onec, i);
    if (isEmpty(v))
      out.push(issue(path, "required", `Укажите ${what} в строке ${i + 1} таблицы «${tableLabel(table)}».`));
    else if (!isMonthStart(v))
      out.push(
        issue(
          path,
          "invalid_period",
          `${what} в строке ${i + 1}: нужно первое число месяца.`,
          "ГГГГ-ММ-01T00:00:00",
        ),
      );
  });
  return out;
};

const checkRowRef = (ctx: Ctx, table: string, onec: string, what: string): Issue[] => {
  const out: Issue[] = [];
  rowsOf(ctx.tables, table).forEach((row, i) => {
    if (!isEmpty(row[onec])) return;
    out.push(
      issue(
        cellPath(ctx.schema, table, onec, i),
        "required",
        `Укажите ${what} в строке ${i + 1} таблицы «${tableLabel(table)}».`,
      ),
    );
  });
  return out;
};

/** Ручное заполнение расчётных частей: первая заполненная сумма на таблицу. */
const checkCalculated = (ctx: Ctx, table: string, cols: readonly string[], what: string): Issue[] => {
  if (!editable(ctx.schema, table)) return [];
  for (const [i, row] of rowsOf(ctx.tables, table).entries()) {
    const col = cols.find((c) => {
      const v = row[c];
      return typeof v === "number" ? v !== 0 : !isEmpty(v);
    });
    if (col)
      return [
        issue(
          cellPath(ctx.schema, table, col, i),
          "calculated",
          `${what}: сумму рассчитывает 1С — очистите поле в строке ${i + 1}, расчёт выполняется в 1С.`,
        ),
      ];
  }
  return [];
};

const TRANSFER = "Document_КадровоеПеремещениеОрганизаций";
const DISMISSAL = "Document_УвольнениеИзОрганизаций";
const TRIP = "Document_КомандировкиОрганизаций";
const ACCRUAL = "Document_НачислениеЗарплатыРаботникамОрганизаций";
const WITHHOLD = "Document_РасчетУдержанийРаботниковОрганизаций";
const SOCIAL = "Document_РасчетСНиСО";
const POSTING = "Document_ОтражениеЗарплатыВРеглУчете";
const STATEMENT = "Document_ЗарплатаКВыплатеОрганизаций";
const INCOME = "Document_РегистрацияПрочихДоходовВЦеляхНалогообложения";
const ASSET_TAX = "Document_РасчетНалоговПриПоступленииАктивовУслуг";

const TAX_TABLES = [
  "ИсчисленныйСН",
  "ИсчисленныеСО",
  "ИсчисленныйОППВ",
  "ИсчисленныеООСМС",
  "ИсчисленныйОПВР",
];
const HOLD_TABLES = ["ИсчисленныйИПН", "ИсчисленныйОПВ", "ИсчисленныеВОСМС", "ВычетыИПН"];
const ASSET_TABLES = [
  "ИсчисленныйИПН",
  "ИсчисленныйОПВ",
  "ИсчисленныеСО",
  "ИсчисленныйСН",
  "ИсчисленныеВОСМС",
  "ВычетыИПН",
];
const FLAG_TABLE: ReadonlyArray<readonly [string, string, string]> = [
  ["УчитыватьИПН", "ИсчисленныйИПН", "ИПН"],
  ["УчитыватьОПВ", "ИсчисленныйОПВ", "ОПВ"],
  ["УчитыватьСО", "ИсчисленныеСО", "СО"],
  ["УчитыватьСН", "ИсчисленныйСН", "СН"],
  ["УчитыватьВОСМС", "ИсчисленныеВОСМС", "ВОСМС"],
];

interface Rule {
  headers: readonly string[];
  tables: readonly string[];
  check: (ctx: Ctx) => Issue[];
}

const staffDates = (ctx: Ctx, onec: string, what: string): Issue[] => [
  ...checkRows(ctx, "РаботникиОрганизации"),
  ...checkRowPersons(ctx, "РаботникиОрганизации", "Сотрудник_Key"),
  ...checkRowDate(ctx, "РаботникиОрганизации", onec, what),
];

const RULES: Record<string, Rule> = {
  [TRANSFER]: {
    headers: [],
    tables: ["РаботникиОрганизации", "ОсновныеНачисления"],
    check: (ctx) => [
      ...staffDates(ctx, "ДатаНачала", "дату начала"),
      ...(rowsOf(ctx.tables, "ОсновныеНачисления").length && editable(ctx.schema, "ОсновныеНачисления")
        ? [
            ...checkRowPersons(ctx, "ОсновныеНачисления", "Сотрудник_Key"),
            ...checkRowRef(ctx, "ОсновныеНачисления", "ВидРасчета_Key", "вид расчёта"),
          ]
        : []),
    ],
  },
  [DISMISSAL]: {
    headers: [],
    tables: ["РаботникиОрганизации"],
    check: (ctx) => staffDates(ctx, "ДатаУвольнения", "дату увольнения"),
  },
  [TRIP]: {
    headers: [],
    tables: ["РаботникиОрганизации"],
    check: (ctx) => {
      const out = [
        ...checkRows(ctx, "РаботникиОрганизации"),
        ...checkRowPersons(ctx, "РаботникиОрганизации", "Сотрудник_Key"),
        ...checkRowDate(ctx, "РаботникиОрганизации", "ДатаНачала", "дату начала"),
        ...checkRowDate(ctx, "РаботникиОрганизации", "ДатаОкончания", "дату окончания"),
      ];
      rowsOf(ctx.tables, "РаботникиОрганизации").forEach((row, i) => {
        if (
          isDay(row["ДатаНачала"]) &&
          isDay(row["ДатаОкончания"]) &&
          text(row["ДатаОкончания"]) < text(row["ДатаНачала"])
        )
          out.push(
            issue(
              cellPath(ctx.schema, "РаботникиОрганизации", "ДатаОкончания", i),
              "invalid_range",
              `Дата окончания раньше даты начала в строке ${i + 1} таблицы «Работники организации».`,
            ),
          );
      });
      return out;
    },
  },
  [ACCRUAL]: {
    headers: ["ПериодРегистрации"],
    tables: ["Начисления"],
    check: (ctx) => [
      ...checkPeriod(ctx, "ПериодРегистрации", "Период регистрации"),
      ...(rowsOf(ctx.tables, "Начисления").length
        ? editable(ctx.schema, "Начисления")
          ? [
              ...checkRowPersons(ctx, "Начисления", "Сотрудник_Key"),
              ...checkRowRef(ctx, "Начисления", "ВидРасчета_Key", "вид расчёта"),
              ...checkCalculated(ctx, "Начисления", ["Результат"], "«Результат»"),
            ]
          : []
        : checkRows(ctx, "Начисления")),
    ],
  },
  [WITHHOLD]: {
    headers: ["ПериодРегистрации"],
    tables: ["ФизическиеЛица", ...HOLD_TABLES, "Удержания", "НалоговыеВычеты"],
    check: (ctx) => [
      ...checkPeriod(ctx, "ПериодРегистрации", "Период регистрации"),
      ...checkRows(ctx, "ФизическиеЛица"),
      ...checkRowPersons(ctx, "ФизическиеЛица", "ФизическоеЛицо_Key"),
      ...HOLD_TABLES.flatMap((t) => checkCalculated(ctx, t, TAX_SUMS, `«${tableLabel(t)}»`)),
      ...checkRowPersons(ctx, "Удержания", "ФизЛицо_Key"),
      ...checkRowPersons(ctx, "НалоговыеВычеты", "ФизЛицо_Key"),
    ],
  },
  [SOCIAL]: {
    headers: ["ПериодРегистрации"],
    tables: ["ФизическиеЛица", ...TAX_TABLES],
    check: (ctx) => [
      ...checkPeriod(ctx, "ПериодРегистрации", "Период регистрации"),
      ...checkRows(ctx, "ФизическиеЛица"),
      ...checkRowPersons(ctx, "ФизическиеЛица", "ФизическоеЛицо_Key"),
      ...TAX_TABLES.flatMap((t) => checkCalculated(ctx, t, TAX_SUMS, `«${tableLabel(t)}»`)),
    ],
  },
  [POSTING]: {
    headers: ["ПериодРегистрации"],
    tables: ["ОтражениеВУчете"],
    check: (ctx) => [
      ...checkPeriod(ctx, "ПериодРегистрации", "Период регистрации"),
      ...checkCalculated(ctx, "ОтражениеВУчете", ["Сумма"], "«Отражение в учёте»"),
    ],
  },
  [STATEMENT]: {
    headers: ["ПериодНачисленияЗарплаты"],
    tables: ["Зарплата"],
    check: (ctx) => {
      const out = [
        ...checkPeriod(ctx, "ПериодНачисленияЗарплаты", "Период начисления зарплаты"),
        ...checkRows(ctx, "Зарплата"),
        ...checkRowPersons(ctx, "Зарплата", "Физлицо_Key"),
        ...checkCalculated(ctx, "Зарплата", ["Сумма", "СуммаКВыплате"], "Суммы ведомости"),
      ];
      const total = numOf(ctx.fields["СуммаДокумента"]);
      if (total !== undefined && total !== 0)
        out.push(
          issue(
            headerPath(ctx.schema, "СуммаДокумента"),
            "calculated",
            "Итог ведомости заполняет 1С из остатков через отдельный инструмент — уберите сумму.",
          ),
        );
      return out;
    },
  },
  [INCOME]: {
    headers: ["ПериодРегистрации", "ВидОперации"],
    tables: ["СведенияОДоходах"],
    check: (ctx) => {
      const out = [...checkPeriod(ctx, "ПериодРегистрации", "Период регистрации")];
      const op = text(ctx.fields["ВидОперации"]);
      const allowed =
        ctx.schema.header.find((b) => b.param.onec === "ВидОперации")?.param.allowedValues ?? INCOME_OPS;
      if (!op) out.push(issue(headerPath(ctx.schema, "ВидОперации"), "required", "Выберите вид операции."));
      else if (!allowed.some((a) => a.toLowerCase() === op.toLowerCase()))
        out.push(
          issue(
            headerPath(ctx.schema, "ВидОперации"),
            "invalid_choice",
            "Выберите вид операции из списка этой базы.",
            allowed.join(", "),
          ),
        );
      out.push(
        ...checkRows(ctx, "СведенияОДоходах"),
        ...checkRowPersons(ctx, "СведенияОДоходах", "ФизЛицо"),
        ...checkRowMonth(ctx, "СведенияОДоходах", "МесяцНалоговогоПериода", "месяц налогового периода"),
        ...(ctx.schema.tables
          .get("СведенияОДоходах")
          ?.some((b) => b.param.onec === "ВидРасчета_Key" && b.param.required)
          ? checkRowRef(ctx, "СведенияОДоходах", "ВидРасчета_Key", "вид расчёта")
          : []),
      );
      rowsOf(ctx.tables, "СведенияОДоходах").forEach((row, i) => {
        const v = row["СуммаДохода"];
        const path = cellPath(ctx.schema, "СведенияОДоходах", "СуммаДохода", i);
        if (isEmpty(v))
          out.push(
            issue(path, "required", `Укажите сумму дохода в строке ${i + 1} таблицы «Сведения о доходах».`),
          );
        else if (numOf(v) === undefined || numOf(v)! <= 0)
          out.push(issue(path, "invalid_sum", `Сумма дохода в строке ${i + 1} должна быть больше нуля.`));
      });
      return out;
    },
  },
  [ASSET_TAX]: {
    headers: ["ПериодРегистрации", "Контрагент_Key"],
    tables: ASSET_TABLES,
    check: (ctx) => {
      const out = [...checkPeriod(ctx, "ПериодРегистрации", "Период регистрации")];
      if (isEmpty(ctx.fields["Контрагент_Key"]))
        out.push(
          issue(
            headerPath(ctx.schema, "Контрагент_Key"),
            "required",
            "Укажите контрагента — чью выплату облагаем.",
          ),
        );
      const lived = ASSET_TABLES.flatMap((t) => rowsOf(ctx.tables, t));
      if (!lived.length)
        out.push(
          issue(
            "/draft/tables/ИсчисленныйИПН",
            "required",
            "Добавьте строки расчёта (физлицо и суммы) — хотя бы в одну таблицу «Исчисленный …».",
          ),
        );
      for (const t of ASSET_TABLES) out.push(...checkRowPersons(ctx, t, "ФизЛицо_Key"));
      for (const [flag, table, label] of FLAG_TABLE) {
        const f = ctx.fields[flag];
        if (f === true && !rowsOf(ctx.tables, table).length)
          out.push(
            issue(
              `/draft/tables/${table}`,
              "required",
              `Включён флаг «Учитывать ${label}», но нет строк «${tableLabel(table)}» — добавьте строки или снимите флаг.`,
            ),
          );
        if (f === false && rowsOf(ctx.tables, table).length)
          out.push(
            issue(
              `/draft/tables/${table}`,
              "conflict",
              `Флаг «Учитывать ${label}» снят, но строки «${tableLabel(table)}» заполнены — включите флаг или уберите строки.`,
            ),
          );
      }
      return out;
    },
  },
};

export function payrollRequirements(
  schema: DocumentFields,
  fields: Record<string, unknown>,
  tables: Record<string, unknown>,
): Issue[] {
  const rule = schema.entitySet ? RULES[schema.entitySet] : undefined;
  if (!rule || schema.action !== "create" || schema.workflow) return [];
  const issues = rule.check({ schema, fields, tables });
  if (issues.length < 2) return issues;
  const lively =
    rule.headers.some((h) => !isEmpty(fields[h])) || rule.tables.some((t) => rowsOf(tables, t).length > 0);
  return lively ? issues : issues.slice(0, 1);
}
