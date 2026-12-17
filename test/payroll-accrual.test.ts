/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { describe, expect, it } from "vitest";
import { KZ_WRITE_TOOLS } from "../src/tools/write-kz.js";
import { id, ORG, type Row } from "./support/fake-1c.js";
import {
  ACCRUAL,
  BONUS,
  BY_DAYS,
  DEPT,
  DEPT2,
  EMP1,
  EMP2,
  EMP_BACK,
  EMP_GONE,
  EMP_NEW,
  OTHER_ORG_DEPT,
  P1,
  P2,
  P3,
  P5,
  PAYROLL_TOOL as T,
  PLANNED,
  PLANNED_RECORDS,
  REFLECT,
  REVERSE,
  USER,
  VAC,
  accrualDoc,
  payrollFake as setup,
} from "./support/payroll-accrual.js";

/**
 * Начисление зарплаты за месяц (как образец Aru Market № 1 от 31.01.2027): MCP пишет шапку и строки «Начисления» по
 * плановым начислениям из кадровых документов (как «Автозаполнение» 1С и onec-calc) — сотрудник, физлицо, вид
 * расчёта, размер, подразделение, отрезок месяца; «Результат» и отработанное время не пишет — их считает 1С.
 */

type Res = { structuredContent?: any; isError?: boolean; content: Array<{ text?: string }> };
const text = (r: Res) => r.content.map((c) => c.text ?? "").join("\n");
const notes = (r: Res) => ((r.structuredContent?.notes ?? []) as string[]).join("\n");
const error = (r: Res) => r.structuredContent?.error ?? {};
const brief = (lines: Row[]) =>
  lines.map((l) => [
    l["Сотрудник_Key"],
    l["ВидРасчета_Key"],
    l["Размер"],
    String(l["ДатаНачала"]).slice(0, 10),
    String(l["ДатаОкончания"]).slice(0, 10),
    l["ПодразделениеОрганизации_Key"],
  ]);

describe("write.payroll.create_payroll_accrual: строки из кадровых документов", () => {
  it("в списке казахстанских инструментов записи", () => {
    expect(KZ_WRITE_TOOLS).toContain(T);
  });

  it("январь: шапка как у образца; приём, перемещение, повторный приём; без Результат; регистр не читается", async () => {
    const { call, posts, gets } = setup();
    const r = (await call(T, { period: "2027-01" })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(posts).toHaveLength(0);
    const sc = r.structuredContent;
    expect(sc).toMatchObject({ dryRun: true, period: "01.2027", organization: "Aru Market ИП" });
    expect(sc.operationId).toBeTruthy();
    expect(sc.payload).toMatchObject({
      Организация_Key: ORG,
      Date: "2027-01-31T23:59:59",
      ПериодРегистрации: "2027-01-01T00:00:00",
      ПодразделениеОрганизации_Key: DEPT,
      Posted: false,
    });
    expect(sc.payload).not.toHaveProperty("СпособОтраженияВБухучете_Key");
    expect(sc.payload).not.toHaveProperty("ВидРасчета_Key");
    expect(brief(sc.payload.Начисления)).toEqual([
      // Уволен 31.08.2026 и принят снова 20.01.2027 — новый период и новый размер.
      [EMP_BACK, BY_DAYS, 120000, "2027-01-20", "2027-01-31", DEPT],
      // 600 000 — из перемещения с 01.11.2026; непроведённое (777 777), помеченное и чужое — не учтены.
      [EMP1, BY_DAYS, 600000, "2027-01-01", "2027-01-31", DEPT],
      // Премия прекращена перемещением с 15.12.2026 — только оклад.
      [EMP2, REVERSE, 150000, "2027-01-01", "2027-01-31", DEPT2],
      [EMP_NEW, BY_DAYS, 300000, "2027-01-15", "2027-01-31", DEPT],
    ]);
    expect(sc.payload.Начисления[0]).toMatchObject({ Физлицо_Key: P5 });
    for (const line of sc.payload.Начисления) {
      expect(line).not.toHaveProperty("Результат");
      expect(line).not.toHaveProperty("ОтработаноДней");
      expect(line).not.toHaveProperty("ДополнительныеДанные");
    }
    expect(sc.employees.map((e: any) => [e.employee, e.accrualKind, e.source])).toEqual([
      ["Возвращенцев Пётр", "Оклад по дням", "documents"],
      ["Касымова Диана Сериковна", "Оклад по дням", "documents"],
      ["Кот Котович", "Оклад от обратного", "documents"],
      ["Новенький Сотрудник", "Оклад по дням", "documents"],
    ]);
    expect(sc.possibleDuplicates).toEqual([]);
    expect(notes(r)).toContain("Суммы, налоги и удержания MCP не считает");
    expect(notes(r)).toContain("Новенький Сотрудник — Оклад по дням 300000 (15.01.2027–31.01.2027)");
    expect(notes(r)).toContain("кадровые документы 1С");
    expect(notes(r)).toContain("Дата запрета изменения не проверена");
    expect(notes(r)).toContain("Ответственный не передан");
    // «От обратного» без суммы на руки в кадровых данных — предупреждение.
    expect(notes(r)).toMatch(/«Оклад от обратного» \(на руки\): Кот Котович — .*1С рассчитает/);
    // Сам регистр (подчинён регистратору) и его набор записей не запрашиваются: хватило документов.
    expect(gets.some((p) => p.startsWith(`${PLANNED}?`) || p.startsWith(PLANNED_RECORDS))).toBe(false);
  });

  it("декабрь: прекращение премии внутри месяца и увольнение 10.12 — отрезки", async () => {
    const { call } = setup();
    const r = (await call(T, { period: "2026-12" })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(brief(r.structuredContent.payload.Начисления)).toEqual([
      [EMP1, BY_DAYS, 600000, "2026-12-01", "2026-12-31", DEPT],
      [EMP2, REVERSE, 150000, "2026-12-01", "2026-12-31", DEPT2],
      [EMP2, BONUS, 10, "2026-12-01", "2026-12-14", DEPT2],
      [EMP_GONE, BY_DAYS, 200000, "2026-12-01", "2026-12-10", DEPT],
    ]);
  });

  it("март: перемещение 16.03 — две строки с размерами и подразделениями отрезков", async () => {
    const { call } = setup();
    const r = (await call(T, { period: "2027-03", employees: ["Касымова"] })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(brief(r.structuredContent.payload.Начисления)).toEqual([
      [EMP1, BY_DAYS, 600000, "2027-03-01", "2027-03-15", DEPT],
      [EMP1, BY_DAYS, 650000, "2027-03-16", "2027-03-31", DEPT2],
    ]);
  });

  it("один сотрудник по ФИО; accrualKind, department, reflection, ответственный и комментарий", async () => {
    const { call } = setup();
    const r = (await call(T, {
      period: "2027-01",
      employees: ["кот"],
      accrualKind: "Оклад по дням",
      department: "Основное",
      reflection: REFLECT,
      responsibleRef: USER,
      comment: "Зарплата за январь",
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    const p = r.structuredContent.payload;
    expect(p).toMatchObject({
      ПодразделениеОрганизации_Key: DEPT,
      СпособОтраженияВБухучете_Key: REFLECT,
      Ответственный_Key: USER,
      Комментарий: "Зарплата за январь",
    });
    expect(p.Начисления).toEqual([
      expect.objectContaining({
        Сотрудник_Key: EMP2,
        ВидРасчета_Key: BY_DAYS,
        Размер: 150000,
        ПодразделениеОрганизации_Key: DEPT,
      }),
    ]);
    expect(notes(r)).toContain("Вид начисления — «Оклад по дням» (accrualKind)");
    expect(notes(r)).not.toContain("«Оклад от обратного» (на руки)");
  });

  it("кадровые документы не опубликованы — набор записей регистра (_RecordType); у кого нет — прошлое начисление", async () => {
    const { call, gets } = setup({ staff: false });
    const r = (await call(T, { period: "2027-01" })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(brief(r.structuredContent.payload.Начисления)).toEqual([
      [EMP1, BY_DAYS, 600000, "2027-01-01", "2027-01-31", DEPT],
      [EMP2, REVERSE, 150000, "2027-01-01", "2027-01-31", DEPT2],
      [EMP_NEW, BY_DAYS, 300000, "2027-01-15", "2027-01-31", DEPT],
    ]);
    expect(gets.some((p) => p.startsWith(`${PLANNED_RECORDS}?`))).toBe(true);
    expect(gets.some((p) => p.startsWith(`${PLANNED}?`))).toBe(false);
    expect(notes(r)).toContain("регистр «Плановые начисления работников организаций»");
    // Возвращенцева нет ни в регистре, ни в прошлом начислении.
    expect(r.structuredContent.skipped).toEqual([expect.objectContaining({ ref: EMP_BACK })]);
  });

  it("нет ни документов, ни регистра — прошлое начисление (с суммой на руки «от обратного»); без них — предупреждение", async () => {
    const { call } = setup({ staff: false, register: false });
    const r = (await call(T, { period: "2027-01" })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    const lines = r.structuredContent.payload.Начисления as Row[];
    expect(lines.map((l) => [l["Сотрудник_Key"], l["ВидРасчета_Key"], l["Размер"]])).toEqual([
      [EMP1, BY_DAYS, 600000],
      [EMP2, REVERSE, 150000],
    ]);
    expect(lines[1]).toMatchObject({ ДополнительныеДанные: 150000 });
    expect(notes(r)).toContain("прошлое проведённое начисление (№ 5 за 11.2026)");
    expect(notes(r)).toContain("Новенький Сотрудник — строки нет: нет плановых начислений");
    expect(notes(r)).not.toContain("«Оклад от обратного» (на руки)");
    expect(r.structuredContent.skipped.map((s: any) => s.ref).sort()).toEqual([EMP_NEW, EMP_BACK].sort());
  });
});

describe("write.payroll.create_payroll_accrual: ошибки ввода и блокеры", () => {
  it("неверный period — понятная ошибка ввода", async () => {
    const { call } = setup();
    for (const period of ["2027-1", "январь", "2027-13", "2027-01-15"]) {
      const r = (await call(T, { period })) as Res;
      expect(r.isError, period).toBe(true);
      expect(text(r)).toContain("YYYY-MM");
    }
  });

  it("неизвестный сотрудник — 422; текст перечисляет работающих в месяце (имя и id); ничего не создаётся", async () => {
    const { call, posts } = setup();
    const r = (await call(T, { period: "2027-01", employees: ["Нетакого"] })) as Res;
    expect(r.isError).toBe(true);
    expect(error(r)).toMatchObject({ code: "invalid_value", param: "employees", status: 422 });
    const allowed = [
      `Возвращенцев Пётр (${EMP_BACK})`,
      `Касымова Диана Сериковна (${EMP1})`,
      `Кот Котович (${EMP2})`,
      `Новенький Сотрудник (${EMP_NEW})`,
    ];
    expect(error(r).allowedValues).toEqual(allowed);
    for (const v of allowed) expect(text(r)).toContain(v);
    expect(text(r)).not.toContain("Уволенный");
    expect(error(r).details.options[1]).toEqual({ id: EMP1, name: "Касымова Диана Сериковна" });
    // Значение из allowedValues принимается как есть.
    const again = (await call(T, { period: "2027-01", employees: [allowed[2]!] })) as Res;
    expect(again.isError, text(again)).toBeFalsy();
    expect(again.structuredContent.payload.Начисления).toHaveLength(1);
    // Неоднозначный — с кандидатами в тексте.
    const many = (await call(T, { period: "2027-01", employees: ["о"] })) as Res;
    expect(error(many)).toMatchObject({ code: "ambiguous_reference", param: "employees" });
    expect(text(many)).toContain(`Кот Котович (${EMP2})`);
    expect(posts).toHaveLength(0);
  });

  it("текст ошибки — не больше 30 вариантов и «и ещё N»", async () => {
    const { call, store } = setup();
    store["Catalog_ПодразделенияОрганизаций"]!.push(
      ...Array.from({ length: 40 }, (_, i) => ({
        Ref_Key: id(3000 + i),
        Description: `Отдел ${String(i).padStart(2, "0")}`,
        Owner_Key: ORG,
        DeletionMark: false,
      })),
    );
    const r = (await call(T, { period: "2027-01", department: "Бухгалтерия" })) as Res;
    expect(error(r)).toMatchObject({ code: "invalid_value", param: "department" });
    expect(text(r)).toContain("и ещё 12");
    expect(error(r).allowedValues).toHaveLength(42);
  });

  it("неизвестный accrualKind — 422 с видами начисления зарплаты (без отпуска) в тексте; чужое подразделение — 422", async () => {
    const { call } = setup();
    const r = (await call(T, { period: "2027-01", accrualKind: "Сдельная" })) as Res;
    expect(error(r)).toMatchObject({ code: "invalid_value", param: "accrualKind" });
    expect(error(r).allowedValues).toEqual([
      `Оклад от обратного (${REVERSE})`,
      `Оклад по дням (${BY_DAYS})`,
      `Премия (${BONUS})`,
    ]);
    expect(text(r)).toContain(`Оклад по дням (${BY_DAYS})`);
    expect(text(r)).not.toContain("Оплата отпуска");
    const vac = (await call(T, { period: "2027-01", accrualKind: VAC })) as Res;
    expect(error(vac)).toMatchObject({ code: "invalid_value", param: "accrualKind" });
    const dept = (await call(T, { period: "2027-01", department: OTHER_ORG_DEPT })) as Res;
    expect(error(dept)).toMatchObject({ code: "invalid_value", param: "department" });
    expect(error(dept).allowedValues).toHaveLength(2);
    expect(text(dept)).toContain(`Склад (${DEPT2})`);
    const refl = (await call(T, { period: "2027-01", reflection: "Нет такого" })) as Res;
    expect(error(refl)).toMatchObject({ param: "reflection" });
    expect(text(refl)).toContain(`Отражение начислений по умолчанию (${REFLECT})`);
  });

  it("месяц до первого приёма — блокер no_employees; confirm не проходит", async () => {
    const { call, posts } = setup();
    const r = (await call(T, { period: "2026-02" })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ dryRun: true, ready: false });
    expect(r.structuredContent.operationId).toBeUndefined();
    expect(r.structuredContent.blockers).toEqual([
      expect.objectContaining({ code: "no_employees", field: "period" }),
    ]);
    expect(r.structuredContent.questions[0].text).toContain("нет работающих сотрудников");
    const c = (await call(T, {
      period: "2026-02",
      confirm: true,
      operationId: "11111111-2222-4333-8444-555555555555",
    })) as Res;
    expect(c.isError).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it("выбранный сотрудник не работает в месяце (по кадровым документам) — блокер с причиной", async () => {
    const { call } = setup();
    const r = (await call(T, { period: "2026-12", employees: [EMP_NEW] })) as Res;
    expect(r.structuredContent.ready).toBe(false);
    expect(r.structuredContent.blockers[0]).toMatchObject({ code: "employee_not_working" });
    expect(r.structuredContent.blockers[0].message).toContain("принят(а) 15.01.2027");
    const gone = (await call(T, { period: "2027-01", employees: ["Уволенный"] })) as Res;
    expect(gone.structuredContent.blockers[0].message).toContain("уволен(а) 10.12.2026");
    // Между увольнением и повторным приёмом — не работает.
    const between = (await call(T, { period: "2026-10", employees: ["Возвращенцев"] })) as Res;
    expect(between.structuredContent.blockers[0].message).toContain("принят(а) 20.01.2027");
    // До увольнения 31.08 — работал.
    const before = (await call(T, { period: "2026-08", employees: [EMP_BACK] })) as Res;
    expect(before.isError, text(before)).toBeFalsy();
    expect(brief(before.structuredContent.payload.Начисления)).toEqual([
      [EMP_BACK, BY_DAYS, 100000, "2026-08-01", "2026-08-31", DEPT],
    ]);
  });

  it("начисление за месяц уже есть — possibleDuplicates и блокер; allowDuplicate=true — предпросмотр с предупреждением", async () => {
    const { call, store } = setup();
    store[ACCRUAL]!.push(
      accrualDoc(
        8,
        "2027-01-01T00:00:00",
        [{ Сотрудник_Key: EMP2, Физлицо_Key: P2, ВидРасчета_Key: REVERSE }],
        { Posted: false },
      ),
    );
    const r = (await call(T, { period: "2027-01" })) as Res;
    expect(r.structuredContent.ready).toBe(false);
    expect(r.structuredContent.blockers).toEqual([
      expect.objectContaining({ code: "duplicate_month", field: "allowDuplicate" }),
    ]);
    expect(r.structuredContent.possibleDuplicates).toEqual([
      expect.objectContaining({
        ref: id(808),
        number: "00000000008",
        posted: false,
        kinds: ["Оклад от обратного"],
      }),
    ]);
    const forced = (await call(T, { period: "2027-01", allowDuplicate: true })) as Res;
    expect(forced.isError, text(forced)).toBeFalsy();
    expect(forced.structuredContent.operationId).toBeTruthy();
    expect(forced.structuredContent.possibleDuplicates).toHaveLength(1);
    expect(notes(forced)).toContain("создаётся ещё один (allowDuplicate=true)");
    expect(notes(forced)).not.toContain("Оклад повторно не начисляйте");
  });

  it("даты запрета: константа выключена — «не используются» (запись 31.12.1979 не мешает)", async () => {
    const { call } = setup({ closing: { use: false, date: "2099-12-31" } });
    const r = (await call(T, { period: "2027-01" })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ready).toBeUndefined();
    expect(notes(r)).toContain("Даты запрета изменения в базе не используются");
  });

  it("даты запрета включены: конец месяца ≤ ДатаЗапрета — блокер period_closed; раньше — «месяц открыт»", async () => {
    const { call, store } = setup({ closing: { use: true, date: "2027-01-31" } });
    const r = (await call(T, { period: "2027-01" })) as Res;
    expect(r.structuredContent.blockers).toEqual([expect.objectContaining({ code: "period_closed" })]);
    expect(r.structuredContent.blockers[0].message).toContain("31.01.2027");
    store["InformationRegister_ДатыЗапретаИзменения"]![0]!["ДатаЗапрета"] = "1979-12-31T00:00:00";
    const open = (await call(T, { period: "2027-01" })) as Res;
    expect(open.isError, text(open)).toBeFalsy();
    expect(open.structuredContent.ready).toBeUndefined();
    // Личная дата пользователя и дата другой организации (2099) не применяются.
    expect(notes(open)).toContain("Дата запрета изменения: 31.12.1979 — месяц открыт");
    expect(notes(open)).toContain("личные даты запрета");
  });
});

describe("write.payroll.create_payroll_accrual: запись", () => {
  it("confirm с operationId — POST документа без Результат; ответ — ref, number, date, posted:false, period, employees", async () => {
    const { call, posts } = setup();
    const args = { period: "2027-01", employees: [EMP1, EMP_NEW] };
    const preview = (await call(T, args)) as Res;
    expect(preview.isError, text(preview)).toBeFalsy();
    const r = (await call(T, {
      ...args,
      confirm: true,
      operationId: preview.structuredContent.operationId,
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.set).toBe(ACCRUAL);
    const body = posts[0]!.body;
    expect(body).toMatchObject({
      Date: "2027-01-31T23:59:59",
      ПериодРегистрации: "2027-01-01T00:00:00",
      Posted: false,
    });
    const keys = [
      "LineNumber",
      "ВидРасчета_Key",
      "ДатаНачала",
      "ДатаОкончания",
      "ПодразделениеОрганизации_Key",
      "Размер",
      "Сотрудник_Key",
      "Физлицо_Key",
    ];
    expect((body["Начисления"] as Row[]).map((l) => Object.keys(l).sort())).toEqual([keys, keys]);
    expect(body["Начисления"]).toEqual([
      expect.objectContaining({ Физлицо_Key: P1 }),
      expect.objectContaining({ Физлицо_Key: P3, ДатаНачала: "2027-01-15T00:00:00" }),
    ]);
    expect(r.structuredContent).toMatchObject({
      created: true,
      ref: body["Ref_Key"],
      posted: false,
      period: "01.2027",
      employees: [
        expect.objectContaining({ ref: EMP1, accrualKind: "Оклад по дням" }),
        expect.objectContaining({ ref: EMP_NEW, startDate: "2027-01-15" }),
      ],
    });
    expect(r.structuredContent.number).toBeTruthy();
    expect(r.structuredContent.date).toBe("2027-01-31");
    expect(notes(r)).toContain("«Рассчитать»");
  });

  it("дубль появился между предпросмотром и confirm — в 1С ничего не уходит", async () => {
    const { call, store, posts } = setup();
    const preview = (await call(T, { period: "2027-01" })) as Res;
    store[ACCRUAL]!.push(
      accrualDoc(9, "2027-01-01T00:00:00", [
        { Сотрудник_Key: EMP1, Физлицо_Key: P1, ВидРасчета_Key: BY_DAYS },
      ]),
    );
    const r = (await call(T, {
      period: "2027-01",
      confirm: true,
      operationId: preview.structuredContent.operationId,
    })) as Res;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/новый предпросмотр/i);
    expect(posts).toHaveLength(0);
  });

  it("READ_ONLY: предпросмотр есть, запись — нет", async () => {
    const ro = setup({ readOnly: true });
    const p = (await ro.call(T, { period: "2027-01" })) as Res;
    const denied = (await ro.call(T, {
      period: "2027-01",
      confirm: true,
      operationId: p.structuredContent?.operationId ?? "11111111-2222-4333-8444-555555555555",
    })) as Res;
    expect(denied.isError).toBe(true);
    expect(ro.posts).toHaveLength(0);
  });
});
