import { activeDocuments } from "../odata/active-documents.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError, ProblemError } from "../errors.js";
import { guidOf, sameRef } from "../odata/guid.js";
import { fetchAll, fetchMatches } from "../odata/pagination.js";
import { and, cmp, odataGuid } from "../odata/query.js";
import { resolveOrgOrDefault } from "../odata/orgs.js";
import { wrapExecution } from "../odata/write-operation-context.js";
import { createResultSchema } from "../schemas/output.js";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import { databaseField, guard, ok, organizationField } from "./_shared.js";
import { cleanName, monthLabel, monthLastDay, monthStart, realRef } from "./payroll-data.js";
import { ACCRUAL, ACCRUAL_KINDS, VACATION_KINDS, responsibleFields, shiftMonth } from "./payroll-vacation.js";
import { confirmField, createOrPreview } from "./write.js";
import { prepareDocument } from "./write-documents.js";

/**
 * Начисление зарплаты за месяц (Казахстан, 1С:Бухгалтерия 3.0 для РК). Решение владельца: суммы, налоги и удержания
 * считает 1С, коннектор их НЕ считает. MCP создаёт НЕПРОВЕДЁННОЕ «Начисление зарплаты работникам организаций» за
 * месяц: шапка (организация, дата — последний день месяца 23:59:59, ПериодРегистрации — 1-е число, подразделение,
 * способ отражения, ответственный) и строки «Начисления» по плановым начислениям сотрудников из кадровых данных 1С —
 * сотрудник, физлицо, вид расчёта, размер, подразделение, период. Без «Результат» и отработанного времени: их
 * заполняет 1С кнопкой «Рассчитать» (в rag-buh — сервис onec-calc по ref созданного документа).
 *
 * Плановые начисления — как «Автозаполнение» 1С и onec-calc (проверено на проде): проведённые «Приём на работу»
 * (РаботникиОрганизации.ДатаПриема, ОсновныеНачисления) и «Кадровое перемещение» (РаботникиОрганизации.ДатаНачала,
 * ОсновныеНачисления с Действие, «Прекратить» = 0) организации; увольнение — «Увольнение из организаций»
 * (РаботникиОрганизации.ДатаУвольнения). По сотруднику и виду расчёта события не позже конца месяца: размер на
 * 1-е число — последнее событие ≤ 1-го, изменения внутри месяца дают отрезки; отрезки обрезаются периодом работы
 * (приём — увольнение; уволен и принят снова — новый период). Строка — ненулевой отрезок. Документы не опубликованы —
 * регистр «Плановые начисления работников организаций» (набор записей _RecordType, последняя запись на конец месяца);
 * нет и его — строки прошлого проведённого начисления за 12 месяцев (кроме видов «по среднему»).
 *
 * Блокеры (предпросмотр отвечает ready:false с причиной, confirm не проходит): в месяце никто не работает; выбранный
 * сотрудник не работает в месяце; строк не осталось; период закрыт датой запрета изменения; за месяц уже есть
 * начисление зарплаты организации — пока не передан allowDuplicate=true.
 */

export const PAYROLL_ACCRUAL_TOOL = "write.payroll.create_payroll_accrual";

const EMPLOYEES = "Catalog_СотрудникиОрганизаций";
const DEPARTMENTS = "Catalog_ПодразделенияОрганизаций";
export const REFLECTIONS = "Catalog_СпособыОтраженияЗарплатыВРеглУчете";
const HIRING = "Document_ПриемНаРаботуВОрганизацию";
const TRANSFER = "Document_КадровоеПеремещениеОрганизаций";
const DISMISSAL = "Document_УвольнениеИзОрганизаций";
/** Регистр подчинён регистратору: строки — в наборе записей <Регистр>_RecordType. */
const PLANNED_RECORDS = "InformationRegister_ПлановыеНачисленияРаботниковОрганизаций_RecordType";
const CLOSING_ON = "Constant_ИспользоватьДатыЗапретаИзменения";
const CLOSING = "InformationRegister_ДатыЗапретаИзменения";
const EMPTY_DATE = "0001-01-01T00:00:00";
const GUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** Сколько вариантов отдавать в allowedValues ошибки ввода (REST) и перечислять в тексте ответа (MCP). */
const MAX_OPTIONS = 50;
const MAX_IN_TEXT = 30;

const day = (v: unknown): string | undefined =>
  typeof v === "string" && v && v !== EMPTY_DATE ? v.slice(0, 10) : undefined;
const ruDate = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
const lower = (s: string) => cleanName(s).toLowerCase().replace(/ё/g, "е");
const sizeOf = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v !== 0 ? v : undefined;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const rowsOf = (d: ODataEntity, table: string): ODataEntity[] =>
  Array.isArray(d[table]) ? (d[table] as ODataEntity[]) : [];
/** День до даты (YYYY-MM-DD). */
const dayBefore = (d: string): string =>
  new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) - 1)).toISOString().slice(0, 10);
const maxDay = (a: string, b: string) => (a > b ? a : b);
const minDay = (a: string, b: string) => (a < b ? a : b);

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const PERIOD_TEXT = "period — месяц начисления в формате YYYY-MM (например 2027-01)";

export const payrollAccrualInput = {
  database: databaseField,
  organization: organizationField,
  period: z
    .string()
    .trim()
    .regex(PERIOD, PERIOD_TEXT)
    .describe(
      "Месяц начисления YYYY-MM (обязательно): ПериодРегистрации — 1-е число, дата документа — последний день",
    ),
  employees: z
    .array(z.string().trim().min(1).max(200))
    .max(200)
    .optional()
    .describe(
      "Сотрудники: ФИО (или часть) или Ref_Key из «Сотрудники организаций»; не задано — все, кто работает в месяце по кадровым документам 1С",
    ),
  accrualKind: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Вид начисления (ChartOfCalculationTypes_ОсновныеНачисленияОрганизаций): Ref_Key или наименование — вместо вида из плановых начислений; отпуск и больничный по среднему не принимаются",
    ),
  department: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Подразделение организации (Ref_Key или наименование) для шапки и всех строк; по умолчанию — из приёма/перемещения сотрудника",
    ),
  reflection: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Способ отражения зарплаты в учёте (Catalog_СпособыОтраженияЗарплатыВРеглУчете): Ref_Key или наименование; по умолчанию не заполняется",
    ),
  responsibleRef: z
    .string()
    .optional()
    .describe("Ref_Key пользователя-ответственного (Catalog_Пользователи)"),
  comment: z.string().max(500).optional().describe("Комментарий"),
  allowDuplicate: z
    .boolean()
    .optional()
    .describe("true — создать, даже если за этот месяц уже есть начисление зарплаты организации"),
  confirm: confirmField,
};

/** Элемент справочника для выбора по ссылке или наименованию. */
interface Option {
  ref: string;
  name: string;
}

/** Период работы: приём — увольнение (включительно; без увольнения — открыт). */
interface Employment {
  start: string;
  end?: string | undefined;
}

interface Employee extends Option {
  person?: string | undefined;
  department?: string | undefined;
  periods: Employment[];
}

interface Kind extends Option {
  /** «По среднему» (отпуск, больничный): не начисление зарплаты месяца. */
  average: boolean;
  /** «Оклад от обратного» (на руки): сумму на руки 1С держит в ДополнительныеДанные строки. */
  reverse: boolean;
}

/** Отрезок строки: даты внутри месяца, размер, подразделение, сумма «на руки» (ДополнительныеДанные). */
interface Segment {
  start: string;
  end: string;
  size?: number | undefined;
  department?: string | undefined;
  extra?: number | undefined;
}

/** Плановое начисление сотрудника в месяце: вид расчёта и его отрезки. */
interface PlanKind {
  kind: string;
  segments: Segment[];
}

type Source = "documents" | "register" | "previous" | "accrualKind";

interface Blocker {
  code: string;
  field: string;
  message: string;
}

const label = (o: Option) => `${o.name} (${o.ref})`;

/**
 * Выбор по ссылке (guid в строке, в том числе «Имя (guid)» из allowedValues) или наименованию: точное, затем часть.
 * Не найден или неоднозначен — 422 с вариантами: в тексте (MCP) — до 30 «имя (id)», allowedValues (REST) — «имя (id)»,
 * details.options — {id, name}.
 */
function pick<T extends Option>(
  list: readonly T[],
  query: string,
  opts: { param: string; what: string; allowed?: readonly Option[]; prefer?: (o: T) => boolean },
): T {
  const allowed = opts.allowed ?? list;
  const problem = (code: string, what: string, candidates: readonly Option[] = allowed) => {
    const shown = candidates.slice(0, MAX_IN_TEXT).map(label);
    const more = candidates.length - shown.length;
    return new ProblemError({
      code,
      what,
      hint: candidates.length
        ? `Допустимые значения ${opts.param} (имя или id): ${shown.join("; ")}${more > 0 ? `; и ещё ${more}` : ""}.`
        : `Допустимых значений ${opts.param} нет.`,
      param: opts.param,
      allowedValues: candidates.slice(0, MAX_OPTIONS).map(label),
      details: { options: candidates.slice(0, MAX_OPTIONS).map((o) => ({ id: o.ref, name: o.name })) },
      status: 422,
    });
  };
  const ref = GUID_IN_TEXT.exec(query)?.[0];
  if (ref) {
    const hit = list.find((o) => sameRef(o.ref, ref));
    if (!hit) throw problem("invalid_value", `${opts.what} ${guidOf(ref)} не найден(о).`);
    return hit;
  }
  const q = lower(query);
  const exact = list.filter((o) => lower(o.name) === q);
  const matched = exact.length ? exact : list.filter((o) => lower(o.name).includes(q));
  // Однофамильцы: из нескольких — единственный подходящий (работающий в месяце).
  const preferred = matched.length > 1 && opts.prefer ? matched.filter(opts.prefer) : [];
  const found = preferred.length === 1 ? preferred : matched;
  if (found.length === 1) return found[0]!;
  if (!found.length) throw problem("invalid_value", `${opts.what} «${query}» не найден(о).`);
  throw problem("ambiguous_reference", `По «${query}» найдено несколько.`, found);
}

/** Поля $select, которые есть в метаданных объекта (иначе 1С отвергает запрос). */
const selectable = (em: EntityMeta | undefined, fields: readonly string[]) =>
  em ? fields.filter((f) => f === "Ref_Key" || em.properties.some((p) => p.name === f)) : [...fields];

/** Сотрудники организации (не помеченные на удаление): карточка — имя, физлицо, текущее подразделение, даты. */
async function orgEmployees(
  conn: Connection,
  orgRef: string,
): Promise<Array<Option & { person?: string; department?: string; hired?: string; dismissed?: string }>> {
  if (!(await conn.available()).has(EMPLOYEES))
    throw new InputError(`Справочник ${EMPLOYEES} не опубликован в OData — сотрудников взять неоткуда.`);
  const em = (await conn.getMetadata()).entities.get(EMPLOYEES);
  const { rows } = await fetchAll(
    conn.client,
    EMPLOYEES,
    {
      filter: and(
        cmp("DeletionMark", "eq", "false"),
        cmp("IsFolder", "eq", "false"),
        cmp("Организация_Key", "eq", odataGuid(orgRef)),
      ),
      select: selectable(em, [
        "Ref_Key",
        "Description",
        "Физлицо_Key",
        "ТекущееПодразделениеОрганизации_Key",
        "ДатаПриемаНаРаботу",
        "ДатаУвольнения",
      ]),
    },
    conn.behavior.pageSize,
    conn.behavior.maxRows,
  );
  return (rows as ODataEntity[])
    .map((r) => {
      const person = realRef(r["Физлицо_Key"]);
      const department = realRef(r["ТекущееПодразделениеОрганизации_Key"]);
      const hired = day(r["ДатаПриемаНаРаботу"]);
      const dismissed = day(r["ДатаУвольнения"]);
      return {
        ref: guidOf(String(r["Ref_Key"])),
        name: cleanName(String(r["Description"] ?? "")),
        ...(person ? { person } : {}),
        ...(department ? { department } : {}),
        ...(hired ? { hired } : {}),
        ...(dismissed ? { dismissed } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "ru") || a.ref.localeCompare(b.ref));
}

/** Событие планового начисления: дата действия, размер («Прекратить» — 0), порядок, сумма «на руки». */
interface AccrualEvent {
  date: string;
  size: number;
  order: string;
  extra?: number | undefined;
}

/** Кадровые документы организации (проведённые): приёмы, увольнения, подразделения, события начислений. */
interface Staffing {
  hires: Map<string, string[]>;
  dismissals: Map<string, string[]>;
  persons: Map<string, string>;
  departments: Map<string, Array<{ date: string; order: string; department: string }>>;
  /** Сотрудник → вид расчёта → события. */
  events: Map<string, Map<string, AccrualEvent[]>>;
}

/** Проведённые документы организации (не помеченные на удаление) с нужными табличными частями. */
async function postedDocs(
  conn: Connection,
  set: string,
  orgRef: string,
  tables: readonly string[],
): Promise<ODataEntity[]> {
  if (!(await conn.available()).has(set)) return [];
  const em = (await conn.getMetadata()).entities.get(set);
  const rows = await fetchMatches(
    conn.client,
    set,
    {
      filter: and(
        cmp("Организация_Key", "eq", odataGuid(orgRef)),
        cmp("Posted", "eq", "true"),
        cmp("DeletionMark", "eq", "false"),
      ),
      select: selectable(em, ["Ref_Key", "Number", "Date", "DeletionMark", ...tables]),
    },
    conn.behavior.pageSize,
  );
  return activeDocuments(rows);
}

/**
 * Кадровые данные из проведённых «Приём на работу», «Кадровое перемещение» и «Увольнение» (как «Автозаполнение» 1С и
 * onec-calc). undefined — «Приём на работу» не опубликован в OData.
 */
async function staffing(conn: Connection, orgRef: string): Promise<Staffing | undefined> {
  if (!(await conn.available()).has(HIRING)) return undefined;
  const st: Staffing = {
    hires: new Map(),
    dismissals: new Map(),
    persons: new Map(),
    departments: new Map(),
    events: new Map(),
  };
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => m.set(k, [...(m.get(k) ?? []), v]);
  const orderOf = (d: ODataEntity, line: unknown, date: string) =>
    `${date}#${String(d["Date"] ?? "")}#${guidOf(String(d["Ref_Key"]))}#${String(line ?? "").padStart(6, "0")}`;
  const staffRows = (d: ODataEntity, dateField: string) => {
    const dates = new Map<string, string>();
    for (const r of rowsOf(d, "РаботникиОрганизации")) {
      const emp = realRef(r["Сотрудник_Key"]);
      const date = day(r[dateField]) ?? day(d["Date"]);
      if (!emp || !date) continue;
      dates.set(emp, date);
      const person = realRef(r["ФизЛицо_Key"]) ?? realRef(r["Физлицо_Key"]);
      if (person) st.persons.set(emp, person);
      const department = realRef(r["ПодразделениеОрганизации_Key"]);
      if (department)
        push(st.departments, emp, { date, order: orderOf(d, r["LineNumber"], date), department });
    }
    return dates;
  };
  const accruals = (d: ODataEntity, dates: Map<string, string>, transfer: boolean) => {
    for (const r of rowsOf(d, "ОсновныеНачисления")) {
      const emp = realRef(r["Сотрудник_Key"]);
      const kind = realRef(r["ВидРасчета_Key"]);
      const date = (emp && dates.get(emp)) ?? day(d["Date"]);
      if (!emp || !kind || !date) continue;
      const stop = transfer && /прекрат/i.test(String(r["Действие"] ?? ""));
      const byKind = st.events.get(emp) ?? new Map<string, AccrualEvent[]>();
      push(byKind, kind, {
        date,
        size: stop ? 0 : num(r["Размер"]),
        order: orderOf(d, r["LineNumber"], date),
        ...(!stop && sizeOf(r["ДополнительныеДанные"]) ? { extra: num(r["ДополнительныеДанные"]) } : {}),
      });
      st.events.set(emp, byKind);
    }
  };
  for (const d of await postedDocs(conn, HIRING, orgRef, ["РаботникиОрганизации", "ОсновныеНачисления"])) {
    const dates = staffRows(d, "ДатаПриема");
    for (const [emp, date] of dates) push(st.hires, emp, date);
    accruals(d, dates, false);
  }
  for (const d of await postedDocs(conn, TRANSFER, orgRef, ["РаботникиОрганизации", "ОсновныеНачисления"]))
    accruals(d, staffRows(d, "ДатаНачала"), true);
  for (const d of await postedDocs(conn, DISMISSAL, orgRef, ["РаботникиОрганизации"]))
    for (const r of rowsOf(d, "РаботникиОрганизации")) {
      const emp = realRef(r["Сотрудник_Key"]);
      const date = day(r["ДатаУвольнения"]) ?? day(d["Date"]);
      if (emp && date) push(st.dismissals, emp, date);
    }
  return st;
}

/**
 * Периоды работы по датам приёма и увольнения: приём открывает период (повторный приём в открытом — самый ранний
 * остаётся), увольнение закрывает; уволен и принят снова позже — новый период.
 */
function employmentPeriods(hires: readonly string[], dismissals: readonly string[]): Employment[] {
  const events = [
    ...hires.map((d) => ({ d, hire: true })),
    ...dismissals.map((d) => ({ d, hire: false })),
  ].sort((a, b) => a.d.localeCompare(b.d) || Number(b.hire) - Number(a.hire));
  const out: Employment[] = [];
  let open: Employment | undefined;
  for (const e of events) {
    if (e.hire && !open) open = { start: e.d };
    else if (!e.hire && open) {
      out.push({ ...open, end: e.d });
      open = undefined;
    }
  }
  if (open) out.push(open);
  return out;
}

/** Части месяца, в которые сотрудник работает. */
const monthRanges = (e: Employee, first: string, last: string): Array<{ start: string; end: string }> =>
  e.periods
    .filter((p) => p.start <= last && (!p.end || p.end >= first))
    .map((p) => ({ start: maxDay(p.start, first), end: minDay(p.end ?? last, last) }));

/**
 * Отрезки месяца по событиям одного вида расчёта (алгоритм onec-calc): размер на 1-е число — последнее событие ≤ 1-го,
 * каждое изменение внутри месяца открывает новый отрезок; нулевые («Прекратить») отбрасываются.
 */
function segmentsOf(events: readonly AccrualEvent[], first: string, last: string): Segment[] {
  const sorted = events.filter((e) => e.date <= last).sort((a, b) => a.order.localeCompare(b.order));
  let size = 0;
  let extra: number | undefined;
  for (const e of sorted.filter((x) => x.date <= first)) ({ size, extra } = e);
  const out: Segment[] = [];
  let start = first;
  for (const e of sorted.filter((x) => x.date > first)) {
    if (e.size === size && e.extra === extra) continue;
    out.push({ start, end: dayBefore(e.date), size, extra });
    start = e.date;
    ({ size, extra } = e);
  }
  out.push({ start, end: last, size, extra });
  return out.filter((s) => s.size !== 0 && s.start <= s.end);
}

/** Виды основных начислений (не помеченные на удаление): «по среднему», «от обратного». */
async function accrualKinds(conn: Connection): Promise<Kind[]> {
  if (!(await conn.available()).has(ACCRUAL_KINDS))
    throw new InputError(
      `План видов расчёта ${ACCRUAL_KINDS} не опубликован в OData — вид начисления взять неоткуда.`,
    );
  const em = (await conn.getMetadata()).entities.get(ACCRUAL_KINDS);
  const rows = await fetchMatches(
    conn.client,
    ACCRUAL_KINDS,
    {
      filter: cmp("DeletionMark", "eq", "false"),
      select: selectable(em, ["Ref_Key", "Description", "PredefinedDataName", "СпособРасчета"]),
    },
    conn.behavior.pageSize,
  );
  const vacation = new Set<string>(Object.values(VACATION_KINDS).map((v) => v.predefined));
  return (rows as ODataEntity[])
    .map((r) => {
      const name = String(r["Description"] ?? "");
      const method = String(r["СпособРасчета"] ?? "");
      const predefined = String(r["PredefinedDataName"] ?? "");
      return {
        ref: guidOf(String(r["Ref_Key"])),
        name,
        average: method.startsWith("ПоСреднему") || vacation.has(predefined),
        reverse: /от обратного/i.test(name) || /обратн/i.test(method) || /обратн/i.test(predefined),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "ru") || a.ref.localeCompare(b.ref));
}

/** Элементы справочника (подразделения организации, способы отражения): ссылка и наименование. */
async function catalogOptions(
  conn: Connection,
  set: string,
  title: string,
  ownerRef?: string,
): Promise<Option[]> {
  if (!(await conn.available()).has(set))
    throw new InputError(`Справочник «${title}» (${set}) не опубликован в OData.`);
  const em = (await conn.getMetadata()).entities.get(set);
  const has = (f: string) => !em || em.properties.some((p) => p.name === f);
  const { rows } = await fetchAll(
    conn.client,
    set,
    {
      filter: and(
        cmp("DeletionMark", "eq", "false"),
        ownerRef && em?.properties.some((p) => p.name === "Owner_Key")
          ? cmp("Owner_Key", "eq", odataGuid(ownerRef))
          : undefined,
      ),
      select: selectable(em, ["Ref_Key", "Description", ...(has("IsFolder") ? ["IsFolder"] : [])]),
    },
    conn.behavior.pageSize,
    conn.behavior.maxRows,
  );
  return (rows as ODataEntity[])
    .filter((r) => r["IsFolder"] !== true)
    .map((r) => ({ ref: guidOf(String(r["Ref_Key"])), name: String(r["Description"] ?? "") }))
    .sort((a, b) => a.name.localeCompare(b.name, "ru") || a.ref.localeCompare(b.ref));
}

/** Способ отражения зарплаты по ссылке или наименованию (параметр reflection начисления месяца и отпускных). */
export async function pickReflection(
  conn: Connection,
  query: string,
): Promise<{ ref: string; name: string }> {
  return pick(
    await catalogOptions(conn, REFLECTIONS, "Способы отражения зарплаты в регламентированном учёте"),
    query,
    { param: "reflection", what: "Способ отражения зарплаты" },
  );
}

/** Вид расчёта и размер (запасные источники: регистр, прошлое начисление). */
interface Planned {
  kind: string;
  size?: number | undefined;
  department?: string | undefined;
  extra?: number | undefined;
}

/**
 * Запасной источник: набор записей регистра «Плановые начисления» (_RecordType) — последняя активная запись по
 * сотруднику и виду расчёта с Period ≤ конца месяца; размер 0 — начисления нет. undefined — не опубликован.
 */
async function plannedFromRegister(
  conn: Connection,
  orgRef: string,
  last: string,
  notes: string[],
): Promise<Map<string, Planned[]> | undefined> {
  const em = (await conn.getMetadata()).entities.get(PLANNED_RECORDS);
  if (!em) return undefined;
  const has = (f: string) => em.properties.some((p) => p.name === f);
  const { rows, truncated } = await fetchAll(
    conn.client,
    PLANNED_RECORDS,
    {
      filter: and(
        cmp("Period", "le", `datetime'${last}T23:59:59'`),
        has("Организация_Key") ? cmp("Организация_Key", "eq", odataGuid(orgRef)) : undefined,
      ),
    },
    conn.behavior.pageSize,
    conn.behavior.analyticsMaxRows,
  );
  if (truncated)
    notes.push(
      `Внимание: регистр плановых начислений прочитан не полностью (больше ${conn.behavior.analyticsMaxRows} записей) — проверьте виды и размеры строк в 1С.`,
    );
  const latest = new Map<string, ODataEntity>();
  const order = (x: ODataEntity) =>
    `${String(x["Period"] ?? "")}#${String(x["LineNumber"] ?? "").padStart(6, "0")}`;
  for (const r of rows as ODataEntity[]) {
    if (r["Active"] === false) continue;
    const emp = realRef(r["Сотрудник_Key"]);
    const kind = realRef(r["ВидРасчета_Key"]) ?? realRef(r["ВидРасчетаИзмерение_Key"]);
    if (!emp || !kind) continue;
    const prev = latest.get(`${emp}:${kind}`);
    if (!prev || order(prev) <= order(r)) latest.set(`${emp}:${kind}`, r);
  }
  const out = new Map<string, Planned[]>();
  for (const [key, r] of latest) {
    const size = sizeOf(r["Размер"]);
    if (!size) continue;
    const [emp, kind] = key.split(":") as [string, string];
    out.set(emp, [...(out.get(emp) ?? []), { kind, size }]);
  }
  return out;
}

/**
 * Запасной источник: строки сотрудников из последнего проведённого начисления организации за 12 месяцев до месяца
 * (не «по среднему»). Ключ — сотрудник; значение — строки и документ, откуда они.
 */
async function plannedFromPrevious(
  conn: Connection,
  orgRef: string,
  month: string,
  average: ReadonlySet<string>,
  wanted: ReadonlySet<string>,
): Promise<Map<string, { lines: Planned[]; document: string }>> {
  const out = new Map<string, { lines: Planned[]; document: string; order: string }>();
  if (!wanted.size) return new Map();
  const docs = await fetchMatches(
    conn.client,
    ACCRUAL,
    {
      filter: and(
        cmp("DeletionMark", "eq", "false"),
        cmp("Posted", "eq", "true"),
        cmp("Организация_Key", "eq", odataGuid(orgRef)),
        cmp("ПериодРегистрации", "ge", `datetime'${shiftMonth(month, -12)}'`),
        cmp("ПериодРегистрации", "lt", `datetime'${month}'`),
      ),
      select: ["Ref_Key", "Number", "Date", "ПериодРегистрации", "Начисления"],
    },
    conn.behavior.pageSize,
  );
  for (const d of docs as ODataEntity[]) {
    const order = `${String(d["ПериодРегистрации"] ?? "")}#${String(d["Date"] ?? "")}#${String(d["Ref_Key"])}`;
    const byEmp = new Map<string, Planned[]>();
    for (const l of rowsOf(d, "Начисления")) {
      const emp = realRef(l["Сотрудник_Key"]);
      const kind = realRef(l["ВидРасчета_Key"]);
      if (!emp || !kind || !wanted.has(emp) || average.has(kind)) continue;
      const list = byEmp.get(emp) ?? [];
      if (list.some((p) => p.kind === kind)) continue;
      list.push({
        kind,
        size: sizeOf(l["Размер"]),
        department: realRef(l["ПодразделениеОрганизации_Key"]),
        extra: sizeOf(l["ДополнительныеДанные"]),
      });
      byEmp.set(emp, list);
    }
    const document = `№ ${String(d["Number"] ?? "").replace(/^0+/, "") || "?"} за ${monthLabel(String(d["ПериодРегистрации"] ?? ""))}`;
    for (const [emp, lines] of byEmp) {
      const prev = out.get(emp);
      if (!prev || prev.order < order) out.set(emp, { lines, document, order });
    }
  }
  return new Map([...out].map(([k, v]) => [k, { lines: v.lines, document: v.document }]));
}

/**
 * Начисления зарплаты организации за месяц (не помеченные на удаление), кроме документов только с отпуском или
 * больничным по среднему: возможные дубли.
 */
async function monthAccruals(
  conn: Connection,
  orgRef: string,
  month: string,
  kinds: ReadonlyMap<string, Kind>,
): Promise<Array<Record<string, unknown>>> {
  const em = (await conn.getMetadata()).entities.get(ACCRUAL);
  const rows = await fetchMatches(
    conn.client,
    ACCRUAL,
    {
      filter: and(
        cmp("DeletionMark", "eq", "false"),
        cmp("Организация_Key", "eq", odataGuid(orgRef)),
        cmp("ПериодРегистрации", "eq", `datetime'${month}'`),
      ),
      select: selectable(em, ["Ref_Key", "Number", "Date", "Posted", "ВидРасчета_Key", "Начисления"]),
    },
    conn.behavior.pageSize,
  );
  return (rows as ODataEntity[])
    .filter((d) => {
      const used = rowsOf(d, "Начисления")
        .map((l) => realRef(l["ВидРасчета_Key"]))
        .filter((k): k is string => !!k);
      const head = realRef(d["ВидРасчета_Key"]);
      const all = used.length ? used : head ? [head] : [];
      return !all.length || all.some((k) => !kinds.get(k)?.average);
    })
    .map((d) => {
      const lines = rowsOf(d, "Начисления");
      const names = [
        ...new Set(
          lines
            .map((l) => realRef(l["ВидРасчета_Key"]))
            .filter((k): k is string => !!k)
            .map((k) => kinds.get(k)?.name ?? k),
        ),
      ];
      return {
        ref: guidOf(String(d["Ref_Key"])),
        number: String(d["Number"] ?? ""),
        date: String(d["Date"] ?? "").slice(0, 10),
        posted: d["Posted"] === true,
        employees: new Set(lines.map((l) => realRef(l["Сотрудник_Key"])).filter(Boolean)).size,
        kinds: names,
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref));
}

/**
 * Дата запрета изменения (БСП): константа «Использовать даты запрета изменения» и регистр «Даты запрета изменения» —
 * записи «ДляВсехПользователей» с пустым Объект, разделом или этой организацией; наибольшая дата.
 * state: off — константа false (даты не используются); unknown — не опубликовано или не прочиталось.
 */
export async function closingDate(
  conn: Connection,
  orgRef: string,
): Promise<{ state: "off" | "on" | "unknown"; date?: string; personal?: boolean }> {
  const available = await conn.available();
  try {
    if (available.has(CLOSING_ON)) {
      const c = await conn.client.getEntity(CLOSING_ON);
      const values = Array.isArray(c["value"]) ? (c["value"] as ODataEntity[]) : [c];
      if (values[0]?.["Value"] === false) return { state: "off" };
    }
    if (!available.has(CLOSING)) return { state: "unknown" };
    const { rows } = await fetchAll(
      conn.client,
      CLOSING,
      {},
      conn.behavior.pageSize,
      conn.behavior.analyticsMaxRows,
    );
    let date: string | undefined;
    let personal = false;
    for (const r of rows as ODataEntity[]) {
      const d = day(r["ДатаЗапрета"]);
      if (!d) continue;
      if (String(r["Пользователь"] ?? "") !== "ДляВсехПользователей") {
        personal = true;
        continue;
      }
      const obj = r["Объект"];
      const type = String(r["Объект_Type"] ?? "");
      const general = !realRef(obj) || /РазделыДатЗапретаИзменения/.test(type) || sameRef(obj, orgRef);
      if (general && (!date || d > date)) date = d;
    }
    return { state: "on", ...(date ? { date } : {}), ...(personal ? { personal } : {}) };
  } catch {
    return { state: "unknown" };
  }
}

/** Строка начисления для плана и для документа. */
interface Line {
  emp: Employee;
  kind: string;
  size?: number | undefined;
  extra?: number | undefined;
  department?: string | undefined;
  start: string;
  end: string;
  source: Source;
}

const SOURCE_TEXT: Readonly<Record<Exclude<Source, "accrualKind">, string>> = {
  documents: "кадровые документы 1С («Приём на работу», «Кадровое перемещение»), как «Автозаполнение»",
  register: "регистр «Плановые начисления работников организаций» на конец месяца",
  previous: "прошлое проведённое начисление",
};

export function registerPayrollAccrualTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    PAYROLL_ACCRUAL_TOOL,
    {
      title: "Начисление зарплаты за месяц (документ без расчёта)",
      description:
        "Казахстан. Создаёт НЕПРОВЕДЁННОЕ «Начисление зарплаты работникам организаций» за месяц period (YYYY-MM): " +
        "дата — последний день месяца 23:59:59, ПериодРегистрации — 1-е число; строки «Начисления» — по плановым " +
        "начислениям сотрудников, как «Автозаполнение» 1С: проведённые «Приём на работу» и «Кадровое перемещение» " +
        "(вид расчёта, размер, подразделение; изменение внутри месяца — отдельная строка со своими датами), период " +
        "строки обрезан приёмом и увольнением. Суммы, налоги и удержания MCP НЕ считает и «Результат» не пишет: " +
        "«Рассчитать» и «Провести» — в 1С (или onec-calc по ref документа). employees — ФИО или Ref_Key (пусто — все, " +
        "кто работает в месяце); accrualKind — свой вид начисления вместо планового; department, reflection — " +
        "подразделение и способ отражения; неизвестное значение — ошибка с перечнем допустимых. Блокеры (никто не " +
        "работает, сотрудник не работает в месяце, период закрыт, за месяц уже есть начисление зарплаты — " +
        "allowDuplicate=true) предпросмотр показывает в blockers (ready:false), confirm с ними не проходит. По " +
        "умолчанию предпросмотр; создание — confirm=true с operationId после согласия. " +
        'Пример: {"period":"2027-01"}.',
      inputSchema: payrollAccrualInput,
      outputSchema: createResultSchema,
    },
    (a) =>
      guard(PAYROLL_ACCRUAL_TOOL, async () => {
        if (!PERIOD.test(String(a.period ?? "").trim()))
          throw new ProblemError({
            code: "invalid_value",
            what: `${PERIOD_TEXT}; получено «${String(a.period ?? "")}».`,
            param: "period",
            status: 422,
          });
        const conn = ctx.db(a.database);
        const org = await resolveOrgOrDefault(conn, a.organization);
        const month = monthStart(a.period.trim());
        const first = month.slice(0, 10);
        const last = monthLastDay(month);
        const monthName = monthLabel(month);
        const notes: string[] = [];
        const warnings: string[] = [];
        const blockers: Blocker[] = [];

        // Сотрудники: карточка (имя, физлицо, текущее подразделение) и периоды работы — по кадровым документам;
        // кадровых документов по сотруднику нет (или «Приём на работу» не опубликован) — по датам карточки.
        const st = await staffing(conn, org.ref);
        const all: Employee[] = (await orgEmployees(conn, org.ref)).map((c) => {
          const hires = st?.hires.get(c.ref) ?? [];
          const dismissals = st?.dismissals.get(c.ref) ?? [];
          return {
            ref: c.ref,
            name: c.name,
            person: st?.persons.get(c.ref) ?? c.person,
            department: c.department,
            periods: employmentPeriods(
              hires.length ? hires : c.hired ? [c.hired] : [],
              dismissals.length ? dismissals : c.dismissed ? [c.dismissed] : [],
            ),
          };
        });
        const works = (e: Employee) => monthRanges(e, first, last).length > 0;
        const working = all.filter(works);
        const kinds = await accrualKinds(conn);
        const kindBy = new Map(kinds.map((k) => [k.ref, k]));
        const salaryKinds = kinds.filter((k) => !k.average);

        // Входные значения: неизвестное или неоднозначное — 422 с вариантами, до чтения остального.
        let chosen: Employee[];
        if (a.employees?.length) {
          chosen = [];
          for (const q of a.employees) {
            const e = pick(all, q, {
              param: "employees",
              what: `Сотрудник организации «${org.name}»`,
              allowed: working,
              prefer: works,
            });
            if (!chosen.some((c) => c.ref === e.ref)) chosen.push(e);
          }
          for (const e of chosen.filter((x) => !works(x))) {
            const future = e.periods.find((p) => p.start > last);
            const past = [...e.periods].reverse().find((p) => p.end && p.end < first);
            blockers.push({
              code: "employee_not_working",
              field: "employees",
              message: future
                ? `${e.name} принят(а) ${ruDate(future.start)} — в ${monthName} ещё не работает.`
                : past?.end
                  ? `${e.name} уволен(а) ${ruDate(past.end)} — в ${monthName} уже не работает.`
                  : `${e.name}: приёма на работу в кадровых данных 1С нет — в ${monthName} не работает.`,
            });
          }
          chosen = chosen.filter(works);
        } else chosen = working;
        const kind = a.accrualKind
          ? pick(salaryKinds, a.accrualKind, { param: "accrualKind", what: "Вид начисления зарплаты" })
          : undefined;
        const departments =
          a.department || (await conn.available()).has(DEPARTMENTS)
            ? await catalogOptions(conn, DEPARTMENTS, "Подразделения организаций", org.ref)
            : [];
        const department = a.department
          ? pick(departments, a.department, {
              param: "department",
              what: `Подразделение организации «${org.name}»`,
            })
          : undefined;
        const reflection = a.reflection ? await pickReflection(conn, a.reflection) : undefined;

        if (!working.length)
          blockers.push({
            code: "no_employees",
            field: "period",
            message: `В ${monthName} в организации «${org.name}» нет работающих сотрудников по кадровым данным 1С (приём на работу и увольнение).`,
          });

        // Плановые начисления: кадровые документы; нет событий по сотруднику — регистр; нет и его — прошлое начисление.
        const fromDocs = new Map<string, PlanKind[]>();
        for (const e of chosen) {
          const byKind = st?.events.get(e.ref);
          if (!byKind?.size || ![...byKind.values()].some((ev) => ev.some((x) => x.date <= last))) continue;
          const ranges = monthRanges(e, first, last);
          const staff = (st?.departments.get(e.ref) ?? []).sort((x, y) => x.order.localeCompare(y.order));
          const deptAt = (d: string) => [...staff].reverse().find((s) => s.date <= d)?.department;
          const plan: PlanKind[] = [];
          for (const [k, events] of [...byKind].sort(([x], [y]) => x.localeCompare(y))) {
            if (kindBy.get(k)?.average) continue;
            const segments: Segment[] = [];
            for (const s of segmentsOf(events, first, last))
              for (const r of ranges) {
                const start = maxDay(s.start, r.start);
                const end = minDay(s.end, r.end);
                if (start <= end) segments.push({ ...s, start, end, department: deptAt(start) });
              }
            if (segments.length) plan.push({ kind: k, segments });
          }
          fromDocs.set(e.ref, plan);
        }
        const rest = chosen.filter((e) => !fromDocs.has(e.ref));
        const register = rest.length ? await plannedFromRegister(conn, org.ref, last, warnings) : undefined;
        const previous = await plannedFromPrevious(
          conn,
          org.ref,
          month,
          new Set(kinds.filter((k) => k.average).map((k) => k.ref)),
          new Set(rest.filter((e) => !register?.get(e.ref)?.length).map((e) => e.ref)),
        );
        const planOf = (e: Employee): { source?: Source; plan: PlanKind[]; document?: string } => {
          const docs = fromDocs.get(e.ref);
          if (docs) return { source: "documents", plan: docs };
          const ranges = monthRanges(e, first, last);
          const spread = (p: Planned): PlanKind => ({
            kind: p.kind,
            segments: ranges.map((r) => ({ ...r, size: p.size, department: p.department, extra: p.extra })),
          });
          const reg = register?.get(e.ref)?.filter((p) => !kindBy.get(p.kind)?.average);
          if (reg?.length) return { source: "register", plan: reg.map(spread) };
          const prev = previous.get(e.ref);
          if (prev) return { source: "previous", plan: prev.lines.map(spread), document: prev.document };
          return { plan: [] };
        };

        const lines: Line[] = [];
        const skipped: Array<{ employee: string; ref: string; reason: string }> = [];
        const sources = new Map<Source, string[]>();
        const prevDocs = new Set<string>();
        for (const e of chosen) {
          if (!e.person) {
            skipped.push({
              employee: e.name,
              ref: e.ref,
              reason: "в карточке сотрудника не заполнено физлицо",
            });
            continue;
          }
          const { source, plan, document } = planOf(e);
          if (document) prevDocs.add(document);
          if (source) sources.set(source, [...(sources.get(source) ?? []), e.name]);
          if (kind) {
            // Свой вид вместо плановых: отрезки основного (наибольшего) планового начисления.
            const lastSize = (p: PlanKind) => p.segments.at(-1)?.size ?? 0;
            const main = [...plan].sort((x, y) => lastSize(y) - lastSize(x))[0];
            if (plan.length > 1)
              warnings.push(
                `${e.name}: плановых начислений ${plan.length} — в документ «${kind.name}» с размером основного (${lastSize(main!) || "—"}).`,
              );
            if (!main?.segments.some((s) => s.size))
              warnings.push(`${e.name}: размер начисления в кадровых данных не найден — укажите его в 1С.`);
            const segments = main?.segments ?? monthRanges(e, first, last);
            for (const s of segments)
              lines.push({ emp: e, ...s, kind: kind.ref, extra: undefined, source: "accrualKind" });
            continue;
          }
          if (!plan.length) {
            skipped.push({
              employee: e.name,
              ref: e.ref,
              reason:
                source === "documents"
                  ? "плановые начисления в кадровых документах прекращены или нулевые"
                  : "нет плановых начислений (кадровые документы, регистр, прошлое начисление) — передайте accrualKind или оформите приём/перемещение в 1С",
            });
            continue;
          }
          for (const p of plan)
            for (const s of p.segments) lines.push({ emp: e, ...s, kind: p.kind, source: source! });
        }
        for (const s of skipped) warnings.push(`${s.employee} — строки нет: ${s.reason}.`);
        if (chosen.length && !lines.length)
          blockers.push({
            code: "nothing_to_accrue",
            field: "accrualKind",
            message: `Ни для одного сотрудника нет строки начисления: ${skipped.map((s) => `${s.employee} — ${s.reason}`).join("; ")}.`,
          });
        // «Оклад от обратного»: сумму на руки 1С держит в ДополнительныеДанные; источник её не дал — посчитает 1С.
        const reverseNoExtra = [
          ...new Set(lines.filter((l) => kindBy.get(l.kind)?.reverse && !l.extra).map((l) => l.emp.name)),
        ];
        if (reverseNoExtra.length)
          warnings.push(
            `«Оклад от обратного» (на руки): ${reverseNoExtra.join(", ")} — сумму на руки (ДополнительныеДанные) кадровые данные не дали; 1С рассчитает её при «Рассчитать»/«Автозаполнении» — проверьте в документе.`,
          );

        // Период закрыт датой запрета изменения.
        const closing = await closingDate(conn, org.ref);
        if (closing.date && last <= closing.date)
          blockers.push({
            code: "period_closed",
            field: "period",
            message: `Период закрыт: дата запрета изменения ${ruDate(closing.date)} — документ от ${ruDate(last)} 1С не запишет. Откройте период в 1С или выберите другой месяц.`,
          });
        notes.push(
          closing.state === "off"
            ? "Даты запрета изменения в базе не используются (константа «Использовать даты запрета изменения» выключена)."
            : closing.state === "unknown"
              ? "Дата запрета изменения не проверена: в OData этой базы не опубликованы её константа и регистр. Если период закрыт, 1С откажет при записи."
              : closing.date
                ? `Дата запрета изменения: ${ruDate(closing.date)} — ${last <= closing.date ? "месяц закрыт" : "месяц открыт"}.`
                : "Дата запрета изменения для всех пользователей не установлена — месяц открыт.",
        );
        if (closing.personal)
          notes.push("Есть личные даты запрета отдельных пользователей — их коннектор не проверяет.");

        // Начисление зарплаты за этот месяц уже есть — дубль.
        const duplicates = await monthAccruals(conn, org.ref, month, kindBy);
        const dupText = duplicates
          .map((d) => `№ ${String(d.number)} от ${String(d.date)}${d.posted ? " (проведён)" : ""}`)
          .join(", ");
        if (duplicates.length && !a.allowDuplicate)
          blockers.push({
            code: "duplicate_month",
            field: "allowDuplicate",
            message: `За ${monthName} уже есть начисление зарплаты организации: ${dupText}. Откройте его в 1С; если нужен ещё один документ (например, другое начисление), передайте allowDuplicate=true.`,
          });
        else if (duplicates.length)
          warnings.push(
            `За ${monthName} уже есть начисление зарплаты: ${dupText} — создаётся ещё один (allowDuplicate=true).`,
          );

        const kindName = (ref: string) => kindBy.get(ref)?.name ?? ref;
        const deptName = (ref?: string) =>
          ref ? (departments.find((d) => sameRef(d.ref, ref))?.name ?? ref) : undefined;
        const lineDept = (l: Line) => department?.ref ?? l.department ?? l.emp.department;
        const view = lines.map((l) => ({
          employee: l.emp.name,
          ref: l.emp.ref,
          accrualKind: kindName(l.kind),
          accrualKindRef: l.kind,
          ...(l.size !== undefined ? { size: l.size } : {}),
          ...(l.extra !== undefined ? { netAmount: l.extra } : {}),
          ...(lineDept(l) ? { department: deptName(lineDept(l)), departmentRef: lineDept(l) } : {}),
          startDate: l.start,
          endDate: l.end,
          source: l.source,
        }));
        const summary = {
          database: conn.cfg.name,
          organization: org.name,
          period: monthName,
          employees: view,
          ...(skipped.length ? { skipped } : {}),
          possibleDuplicates: duplicates,
        };

        notes.unshift(
          `Начисление зарплаты за ${monthName}: ` +
            (view.length
              ? view
                  .map(
                    (v) =>
                      `${v.employee} — ${v.accrualKind}${v.size !== undefined ? ` ${v.size}` : ""}` +
                      (v.startDate !== first || v.endDate !== last
                        ? ` (${ruDate(v.startDate)}–${ruDate(v.endDate)})`
                        : ""),
                  )
                  .join("; ")
              : "строк нет") +
            ".",
          "Документ создаётся без проведения. Суммы, налоги и удержания MCP не считает и «Результат» не заполняет: " +
            "откройте документ в 1С → «Рассчитать» (отработанное время, «Результат»), проверьте и проведите; в rag-buh " +
            "это делает onec-calc по ref документа. Удержания ИПН/ОПВ/ВОСМС и СН/СО/ОПВР/ООСМС (или ЕП) — расчётные " +
            "документы месяца в 1С; проверка — read.payroll.check_month.",
          kind
            ? `Вид начисления — «${kind.name}» (accrualKind) вместо плановых.`
            : "Виды и размеры — " +
                (sources.size
                  ? (["documents", "register", "previous"] as const)
                      .filter((s) => sources.has(s))
                      .map(
                        (s) =>
                          `${SOURCE_TEXT[s]}${s === "previous" && prevDocs.size ? ` (${[...prevDocs].sort().join(", ")})` : ""}` +
                          (sources.size > 1 ? `: ${sources.get(s)!.join(", ")}` : ""),
                      )
                      .join("; ")
                  : "плановых начислений не найдено") +
                ".",
        );

        if (blockers.length) {
          if (a.confirm)
            throw new ProblemError({
              code: "precondition_failed",
              what: `Начисление за ${monthName} не создано: ${blockers.map((b) => b.message).join(" ")}`,
              hint: "Ничего не записано. Исправьте причину и сделайте новый предпросмотр.",
              param: blockers[0]!.field,
              details: { blockers, possibleDuplicates: duplicates },
              status: 409,
            });
          return ok({
            dryRun: true,
            ready: false,
            ...summary,
            blockers,
            questions: blockers.map((b) => ({ field: b.field, text: b.message })),
            notes: [...notes, ...warnings],
            note: "Предпросмотр: запись невозможна, пока есть blockers. Ничего не создано.",
          });
        }

        const responsible = await responsibleFields(conn, a.responsibleRef, notes);
        const em = (await conn.getMetadata()).entities.get(ACCRUAL);
        const rowMeta = (await conn.getMetadata()).entities.get(`${ACCRUAL}_Начисления`);
        const only = (meta: EntityMeta | undefined, fields: Record<string, unknown>) =>
          Object.fromEntries(
            Object.entries(fields).filter(
              ([k, v]) => v !== undefined && (!meta || meta.properties.some((p) => p.name === k)),
            ),
          ) as Record<string, string | number | boolean>;
        // Подразделение шапки: заданное или самое частое в строках.
        const counts = new Map<string, number>();
        for (const l of lines) if (lineDept(l)) counts.set(lineDept(l)!, (counts.get(lineDept(l)!) ?? 0) + 1);
        const headDept =
          department?.ref ?? [...counts].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0];
        const prepared = await prepareDocument(conn, {
          organization: org.name,
          entitySet: ACCRUAL,
          date: `${last}T23:59:59`,
          fields: only(em, {
            Организация_Key: org.ref,
            ПериодРегистрации: month,
            ПодразделениеОрганизации_Key: headDept,
            СпособОтраженияВБухучете_Key: reflection?.ref,
            ...responsible,
            Комментарий: a.comment,
          }),
          tables: {
            Начисления: lines.map((l) =>
              only(rowMeta, {
                Сотрудник_Key: l.emp.ref,
                Физлицо_Key: l.emp.person,
                ВидРасчета_Key: l.kind,
                Размер: l.size,
                ДополнительныеДанные: l.extra,
                ПодразделениеОрганизации_Key: lineDept(l),
                ДатаНачала: `${l.start}T00:00:00`,
                ДатаОкончания: `${l.end}T00:00:00`,
              }),
            ),
          },
        });
        // Общая подсказка «оклад повторно не начисляйте» — уже в blockers/warnings (дубль месяца).
        const own = prepared.notes.filter((n) => !n.startsWith("У этих сотрудников уже есть начисление"));
        const decorate = (r: CallToolResult): CallToolResult =>
          r.isError || !r.structuredContent
            ? r
            : ok({
                ...r.structuredContent,
                ...(r.structuredContent.dryRun ? summary : { period: monthName, employees: view }),
              });
        const result = await createOrPreview(conn, ACCRUAL, prepared.payload, a.confirm ?? false, [
          ...notes,
          ...warnings,
          ...own,
        ]);
        wrapExecution(async (execute) => decorate(await execute()));
        return decorate(result);
      }),
  );
}
