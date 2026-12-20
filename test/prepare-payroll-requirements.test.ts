import { describe, expect, it } from "vitest";
import type { DocumentFields } from "../src/core/prepare/document-fields.js";
import { payrollRequirements } from "../src/core/prepare/payroll-requirements.js";

/**
 * payrollRequirements: чистые синтетические проверки кадровых, зарплатных и
 * налоговых расчётных документов. Без сети и внешних сервисов: схема собирается
 * вручную, поля и таблицы — уже разрешённые имена 1С.
 */

type Binding = DocumentFields["header"][number];
const M = "2026-09-01T00:00:00";
const EMP = "11111111-1111-4111-8111-111111111111";
const KIND = "22222222-2222-4222-8222-222222222222";
const CP = "33333333-3333-4333-8333-333333333333";
const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";

const TRF = "Document_КадровоеПеремещениеОрганизаций";
const DIS = "Document_УвольнениеИзОрганизаций";
const TRIP = "Document_КомандировкиОрганизаций";
const ACCR = "Document_НачислениеЗарплатыРаботникамОрганизаций";
const HOLD = "Document_РасчетУдержанийРаботниковОрганизаций";
const SOC = "Document_РасчетСНиСО";
const POST = "Document_ОтражениеЗарплатыВРеглУчете";
const STMT = "Document_ЗарплатаКВыплатеОрганизаций";
const INC = "Document_РегистрацияПрочихДоходовВЦеляхНалогообложения";
const ASSET = "Document_РасчетНалоговПриПоступленииАктивовУслуг";

const binding = (onec: string, path: string, allowedValues?: string[]): Binding => ({
  param: {
    path,
    input: onec,
    onec,
    label: onec,
    kind: "reference",
    edm: null,
    required: false,
    target: null,
    dependsOn: [],
    source: "metadata",
    ...(allowedValues ? { allowedValues } : {}),
  },
  aliases: [],
  key: onec,
});

const schemaFor = (
  entitySet: string,
  header: string[],
  tables: Record<string, string[]>,
  extra: { action?: string; workflow?: string; allowed?: Record<string, string[]> } = {},
): DocumentFields => ({
  header: header.map((h) =>
    binding(h, h === "Организация_Key" ? "/organization" : `/draft/${h}`, extra.allowed?.[h]),
  ),
  tables: new Map(
    Object.entries(tables).map(([t, cols]) => [
      t,
      cols.map((c) => ({ ...binding(c, `/draft/tables/${t}/*/${c}`), table: t })),
    ]),
  ),
  entitySet,
  blockedTables: new Set(),
  action: extra.action ?? "create",
  unknown: false,
  ...(extra.workflow ? { workflow: extra.workflow } : {}),
});

const paths = (issues: ReturnType<typeof payrollRequirements>) => issues.map((i) => i.path);

describe("вне области обработчика", () => {
  it("чужой набор возвращает [] даже на пустом вводе", () => {
    expect(payrollRequirements(schemaFor("Document_РеализацияТоваровУслуг", [], {}), {}, {})).toEqual([]);
  });
  it("не create возвращает []", () => {
    const s = schemaFor(ACCR, ["ПериодРегистрации"], { Начисления: ["Сотрудник_Key"] }, { action: "patch" });
    expect(payrollRequirements(s, {}, {})).toEqual([]);
  });
  it("специализированный workflow возвращает []", () => {
    const s = schemaFor(ACCR, ["ПериодРегистрации"], {}, { workflow: "payroll" });
    expect(payrollRequirements(s, {}, {})).toEqual([]);
  });
});

describe("кадровые: перемещение и увольнение", () => {
  const trf = () =>
    schemaFor(TRF, ["Организация_Key"], {
      РаботникиОрганизации: ["Сотрудник_Key", "ФизЛицо_Key", "ДатаНачала"],
      ОсновныеНачисления: ["Сотрудник_Key", "ВидРасчета_Key"],
    });
  it("пустой ввод: одна ошибка — нет строк", () => {
    const out = payrollRequirements(trf(), {}, {});
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ path: "/draft/tables/РаботникиОрганизации", code: "required" });
  });
  it("ручное исправление: сотрудник есть — дальше дата", () => {
    const out = payrollRequirements(trf(), {}, { РаботникиОрганизации: [{ Сотрудник_Key: EMP }] });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: "required" });
    expect(out[0]!.path).toContain("/draft/tables/РаботникиОрганизации/0/");
  });
  it("строка без сотрудника и даты: обе ошибки с номером строки", () => {
    const out = payrollRequirements(trf(), {}, { РаботникиОрганизации: [{}] });
    expect(out).toHaveLength(2);
    expect(paths(out).every((p) => p.includes("/0/"))).toBe(true);
  });
  it("корректная строка: []", () => {
    const tables = { РаботникиОрганизации: [{ Сотрудник_Key: EMP, ДатаНачала: "2026-09-15T00:00:00" }] };
    expect(payrollRequirements(trf(), {}, tables)).toEqual([]);
  });
  it("начисления без вида расчёта: required, с видом — []", () => {
    const base = { РаботникиОрганизации: [{ Сотрудник_Key: EMP, ДатаНачала: "2026-09-15" }] };
    const noKind = payrollRequirements(trf(), {}, { ...base, ОсновныеНачисления: [{ Сотрудник_Key: EMP }] });
    expect(noKind.some((i) => i.code === "required" && i.path.includes("ВидРасчета_Key"))).toBe(true);
    expect(
      payrollRequirements(
        trf(),
        {},
        { ...base, ОсновныеНачисления: [{ ФизЛицо_Key: EMP, ВидРасчета_Key: KIND }] },
      ),
    ).toEqual([]);
  });
  it("увольнение: пусто — строки, полно — [], пустой GUID — нет сотрудника", () => {
    const s = () =>
      schemaFor(DIS, ["Организация_Key"], {
        РаботникиОрганизации: ["Сотрудник_Key", "Физлицо_Key", "ДатаУвольнения"],
      });
    expect(payrollRequirements(s(), {}, {})).toHaveLength(1);
    expect(
      payrollRequirements(s(), {}, { РаботникиОрганизации: [{ Физлицо_Key: EMP, ДатаУвольнения: M }] }),
    ).toEqual([]);
    const bad = payrollRequirements(
      s(),
      {},
      { РаботникиОрганизации: [{ Сотрудник_Key: EMPTY_GUID, ДатаУвольнения: "0001-01-01T00:00:00" }] },
    );
    expect(bad.length).toBeGreaterThanOrEqual(2);
  });
  it("увольнение: не календарная дата — invalid_date", () => {
    const s = schemaFor(DIS, [], { РаботникиОрганизации: ["Сотрудник_Key", "ДатаУвольнения"] });
    const out = payrollRequirements(
      s,
      {},
      { РаботникиОрганизации: [{ Сотрудник_Key: EMP, ДатаУвольнения: "вчера" }] },
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: "invalid_date" });
  });
});

describe("командировки", () => {
  const s = () =>
    schemaFor(TRIP, [], { РаботникиОрганизации: ["Сотрудник_Key", "ДатаНачала", "ДатаОкончания"] });
  it("пусто — одна ошибка строк", () => {
    expect(payrollRequirements(s(), {}, {})).toHaveLength(1);
  });
  it("окончание раньше начала — invalid_range", () => {
    const out = payrollRequirements(
      s(),
      {},
      {
        РаботникиОрганизации: [{ Сотрудник_Key: EMP, ДатаНачала: "2026-09-10", ДатаОкончания: "2026-09-05" }],
      },
    );
    expect(out.some((i) => i.code === "invalid_range")).toBe(true);
  });
  it("корректный приказ: []", () => {
    const tables = {
      РаботникиОрганизации: [{ Сотрудник_Key: EMP, ДатаНачала: "2026-09-10", ДатаОкончания: "2026-09-12" }],
    };
    expect(payrollRequirements(s(), {}, tables)).toEqual([]);
  });
});

describe("начисление зарплаты", () => {
  const s = () =>
    schemaFor(ACCR, ["ПериодРегистрации"], {
      Начисления: ["Сотрудник_Key", "Физлицо_Key", "ВидРасчета_Key", "Результат"],
    });
  it("пустой ввод: только месяц, не россыпь по всем полям", () => {
    const out = payrollRequirements(s(), {}, {});
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: "required" });
    expect(out[0]!.path).toBe("/draft/ПериодРегистрации");
  });
  it("месяц есть, строк нет — нужны строки", () => {
    const out = payrollRequirements(s(), { ПериодРегистрации: M }, {});
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ path: "/draft/tables/Начисления", code: "required" });
  });
  it("середина месяца — invalid_period с expected", () => {
    const out = payrollRequirements(s(), { ПериодРегистрации: "2026-09-15T00:00:00" }, {});
    expect(out.some((i) => i.code === "invalid_period" && typeof i.expected === "string")).toBe(true);
  });
  it("корректный месяц и строка: []", () => {
    const tables = { Начисления: [{ Сотрудник_Key: EMP, ВидРасчета_Key: KIND, Размер: 500000 }] };
    expect(payrollRequirements(s(), { ПериодРегистрации: M }, tables)).toEqual([]);
  });
  it("ручной «Результат» запрещён", () => {
    const tables = { Начисления: [{ Сотрудник_Key: EMP, ВидРасчета_Key: KIND, Результат: 100 }] };
    const out = payrollRequirements(s(), { ПериодРегистрации: M }, tables);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: "calculated" });
    expect(out[0]!.path).toContain("/draft/tables/Начисления/0/Результат");
  });
  it("нулевой «Результат» — не заполнение", () => {
    const tables = { Начисления: [{ Сотрудник_Key: EMP, ВидРасчета_Key: KIND, Результат: 0 }] };
    expect(payrollRequirements(s(), { ПериодРегистрации: M }, tables)).toEqual([]);
  });
  it("заблокированная таблица: пусто — подсказка, строки — дело draft-check", () => {
    const blocked = schemaFor(ACCR, ["ПериодРегистрации"], {});
    const empty = payrollRequirements(blocked, {}, {});
    expect(empty).toHaveLength(1);
    expect(
      payrollRequirements(blocked, { ПериодРегистрации: M }, { Начисления: [{ Сотрудник_Key: EMP }] }),
    ).toEqual([]);
  });
});

describe("расчёты удержаний и СН/СО", () => {
  const hold = () =>
    schemaFor(HOLD, ["ПериодРегистрации"], {
      ФизическиеЛица: ["ФизическоеЛицо_Key"],
      ИсчисленныйИПН: ["ФизЛицо", "Налог"],
      Удержания: ["ФизЛицо_Key"],
    });
  it("пусто — один месяц", () => {
    expect(payrollRequirements(hold(), {}, {})).toHaveLength(1);
  });
  it("месяц и физлица без сумм: []", () => {
    const tables = { ФизическиеЛица: [{ ФизическоеЛицо_Key: EMP }] };
    expect(payrollRequirements(hold(), { ПериодРегистрации: M }, tables)).toEqual([]);
  });
  it("суммы в исчисленной части запрещены", () => {
    const tables = {
      ФизическиеЛица: [{ ФизическоеЛицо_Key: EMP }],
      ИсчисленныйИПН: [{ ФизЛицо: EMP, Налог: 100 }],
    };
    const out = payrollRequirements(hold(), { ПериодРегистрации: M }, tables);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: "calculated" });
  });
  it("соцналог: суммы в исчисленной части запрещены, физлица — []", () => {
    const s = schemaFor(SOC, ["ПериодРегистрации"], {
      ФизическиеЛица: ["ФизическоеЛицо_Key"],
      ИсчисленныйСН: ["ФизЛицо_Key", "Налог"],
    });
    expect(
      payrollRequirements(s, { ПериодРегистрации: M }, { ФизическиеЛица: [{ ФизическоеЛицо_Key: EMP }] }),
    ).toEqual([]);
    const out = payrollRequirements(
      s,
      { ПериодРегистрации: M },
      {
        ФизическиеЛица: [{ ФизическоеЛицо_Key: EMP }],
        ИсчисленныйСН: [{ ФизЛицо_Key: EMP, Налог: 50 }],
      },
    );
    expect(out.some((i) => i.code === "calculated")).toBe(true);
  });
  it("отражение: пусто — месяц, месяц — []", () => {
    const s = schemaFor(POST, ["ПериодРегистрации"], {});
    expect(payrollRequirements(s, {}, {})).toHaveLength(1);
    expect(payrollRequirements(s, { ПериодРегистрации: M }, {})).toEqual([]);
  });
});

describe("ведомость к выплате", () => {
  const s = () =>
    schemaFor(STMT, ["ПериодНачисленияЗарплаты", "СуммаДокумента"], { Зарплата: ["Физлицо_Key", "Сумма"] });
  it("пусто — один месяц начисления", () => {
    const out = payrollRequirements(s(), {}, {});
    expect(out).toHaveLength(1);
    expect(out[0]!.path).toBe("/draft/ПериодНачисленияЗарплаты");
  });
  it("строки без сумм: [] (суммы — дело инструмента)", () => {
    const tables = { Зарплата: [{ Физлицо_Key: EMP }] };
    expect(payrollRequirements(s(), { ПериодНачисленияЗарплаты: M }, tables)).toEqual([]);
  });
  it("ручные суммы запрещены", () => {
    const out = payrollRequirements(
      s(),
      { ПериодНачисленияЗарплаты: M },
      { Зарплата: [{ Физлицо_Key: EMP, Сумма: 10 }] },
    );
    expect(out.some((i) => i.code === "calculated")).toBe(true);
    const total = payrollRequirements(
      s(),
      { ПериодНачисленияЗарплаты: M, СуммаДокумента: 10 },
      { Зарплата: [{ Физлицо_Key: EMP }] },
    );
    expect(total.some((i) => i.code === "calculated")).toBe(true);
  });
});

describe("прочие доходы в целях налогообложения", () => {
  const s = (allowed?: string[]) =>
    schemaFor(
      INC,
      ["ПериодРегистрации", "ВидОперации"],
      { СведенияОДоходах: ["ФизЛицо", "МесяцНалоговогоПериода", "ВидРасчета_Key", "СуммаДохода"] },
      allowed ? { allowed: { ВидОперации: allowed } } : {},
    );
  const row = () => ({
    ФизЛицо: "Иван Иванов",
    ФизЛицо_Type: "StandardODATA.Catalog_ФизическиеЛица",
    МесяцНалоговогоПериода: M,
    ВидРасчета_Key: KIND,
    СуммаДохода: 100000,
  });
  it("пусто — только месяц", () => {
    const out = payrollRequirements(s(), {}, {});
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: "required" });
  });
  it("чужой вид операции — invalid_choice с expected", () => {
    const out = payrollRequirements(
      s(["ДоходыИП", "ДоходыКонтрагентов"]),
      { ПериодРегистрации: M, ВидОперации: "ДоходыФизлиц" },
      { СведенияОДоходах: [row()] },
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: "invalid_choice" });
    expect(out[0]!.expected).toContain("ДоходыИП");
  });
  it("полный доход именем физлица: []", () => {
    expect(
      payrollRequirements(
        s(),
        { ПериодРегистрации: M, ВидОперации: "ДоходыИП" },
        { СведенияОДоходах: [row()] },
      ),
    ).toEqual([]);
  });
  it("нулевая сумма — invalid_sum", () => {
    const out = payrollRequirements(
      s(),
      { ПериодРегистрации: M, ВидОперации: "ДоходыИП" },
      { СведенияОДоходах: [{ ...row(), СуммаДохода: 0 }] },
    );
    expect(out.some((i) => i.code === "invalid_sum")).toBe(true);
  });
});

describe("налоги при поступлении активов и услуг", () => {
  const s = () =>
    schemaFor(ASSET, ["ПериодРегистрации", "Контрагент_Key", "УчитыватьИПН"], {
      ИсчисленныйИПН: ["ФизЛицо_Key", "Налог"],
      ИсчисленныйСН: ["ФизЛицо_Key", "Налог"],
    });
  it("пусто — только месяц", () => {
    expect(payrollRequirements(s(), {}, {})).toHaveLength(1);
  });
  it("месяц без контрагента и строк — обе ошибки", () => {
    const out = payrollRequirements(s(), { ПериодРегистрации: M }, {});
    expect(out.some((i) => i.path.includes("Контрагент"))).toBe(true);
    expect(out.some((i) => i.path.startsWith("/draft/tables/"))).toBe(true);
  });
  it("суммы задаёт вызывающий: полный расчёт — []", () => {
    const tables = { ИсчисленныйИПН: [{ ФизЛицо_Key: EMP, Налог: 12000 }] };
    expect(payrollRequirements(s(), { ПериодРегистрации: M, Контрагент_Key: CP }, tables)).toEqual([]);
  });
  it("флаг без строк и строки без флага", () => {
    const need = payrollRequirements(
      s(),
      { ПериодРегистрации: M, Контрагент_Key: CP, УчитыватьИПН: true },
      {},
    );
    expect(need.some((i) => i.code === "required" && i.path.includes("ИсчисленныйИПН"))).toBe(true);
    const clash = payrollRequirements(
      s(),
      { ПериодРегистрации: M, Контрагент_Key: CP, УчитыватьИПН: false },
      { ИсчисленныйИПН: [{ ФизЛицо_Key: EMP, Налог: 1 }] },
    );
    expect(clash.some((i) => i.code === "conflict")).toBe(true);
  });
});
