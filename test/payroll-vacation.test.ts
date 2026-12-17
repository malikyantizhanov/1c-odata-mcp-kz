/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { describe, expect, it } from "vitest";
import { calendarDays, shiftMonth } from "../src/tools/payroll-vacation.js";
import { KZ_WRITE_TOOLS } from "../src/tools/write-kz.js";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";

/**
 * Отпускные: документ «Начисление зарплаты работникам организаций» с видом расчёта «Оплата отпуска» (как в Aru
 * Market, документ № 16). MCP пишет шапку, сотрудников и период отпуска, «Результат» не пишет — сумму считает 1С.
 */

const ACCRUAL = "Document_НачислениеЗарплатыРаботникамОрганизаций";
const KINDS = "ChartOfCalculationTypes_ОсновныеНачисленияОрганизаций";
const P1 = id(501);
const P2 = id(502);
const EMP1 = id(511);
const EMP2 = id(512);
const EMP_GONE = id(513);
const DEPT = id(520);
const SALARY_KIND = id(521);
const VAC = id(522);
const COMP = id(523);
const DISMISS = id(524);
const OWN_VAC = id(525);
const USER = id(541);
const OP = "11111111-2222-4333-8444-555555555555";

const props = (names: string[]) =>
  names.map((name) => ({ name, type: name === "Date" ? "Edm.DateTime" : "Edm.String" }));
const entities = {
  [ACCRUAL]: {
    properties: [
      ...props([
        "Ref_Key",
        "Number",
        "Date",
        "Posted",
        "DeletionMark",
        "Организация_Key",
        "Ответственный_Key",
        "ПериодРегистрации",
        "ВидРасчета_Key",
        "Комментарий",
        "РучнаяКорректировка",
      ]),
      { name: "Начисления", type: `Collection(StandardODATA.${ACCRUAL}_Начисления_RowType)` },
    ],
  },
  [`${ACCRUAL}_Начисления`]: {
    properties: props([
      "LineNumber",
      "Сотрудник_Key",
      "Физлицо_Key",
      "ВидРасчета_Key",
      "Размер",
      "Результат",
      "ПодразделениеОрганизации_Key",
      "ОтработаноДней",
      "ДатаНачала",
      "ДатаОкончания",
    ]),
  },
};

const emp = (ref: string, name: string, person: string, extra: Row = {}): Row => ({
  Ref_Key: ref,
  Description: name,
  Физлицо_Key: person,
  Организация_Key: ORG,
  ТекущееПодразделениеОрганизации_Key: DEPT,
  ДатаПриемаНаРаботу: "2026-01-01T00:00:00",
  ДатаУвольнения: "0001-01-01T00:00:00",
  DeletionMark: false,
  IsFolder: false,
  ...extra,
});
const kind = (ref: string, name: string, predefined: string, method: string): Row => ({
  Ref_Key: ref,
  Description: name,
  PredefinedDataName: predefined,
  СпособРасчета: method,
  DeletionMark: false,
});
const vacDoc = (n: number, posted: boolean, line: Row, extra: Row = {}): Row => ({
  Ref_Key: id(600 + n),
  Number: String(n).padStart(11, "0"),
  Date: "2026-10-31T23:59:59",
  Posted: posted,
  DeletionMark: false,
  Организация_Key: ORG,
  ПериодРегистрации: "2026-12-01T00:00:00",
  ВидРасчета_Key: VAC,
  Начисления: [{ LineNumber: "1", Сотрудник_Key: EMP1, Физлицо_Key: P1, ВидРасчета_Key: VAC, ...line }],
  ...extra,
});

const REFLECTIONS = "Catalog_СпособыОтраженияЗарплатыВРеглУчете";
const REFLECTION = "СпособОтраженияВБухучете_Key";
const EMPTY_REF = "00000000-0000-0000-0000-000000000000";
const R_DEFAULT = id(531);
const R_OTHER = id(532);
const R_DRAFT = id(533);
const POSTINGS = "AccountingRegister_Типовой_RecordType";
/** Метаданные с «Способом отражения в бухучёте» в шапке начисления (как в БК для РК на проде). */
const withReflection = {
  ...entities,
  // Набор записей регистра «Типовой» — post_document читает проводки (у этих документов их нет).
  [POSTINGS]: {
    entitySet: POSTINGS,
    class: "accountingRegister",
    properties: props([
      "Recorder",
      "Period",
      "LineNumber",
      "Active",
      "AccountDr_Key",
      "AccountCr_Key",
      "Сумма",
    ]),
  },
  // entitySet и class — чтобы post_document прочитал проводки (регистратор — документ).
  [ACCRUAL]: {
    entitySet: ACCRUAL,
    class: "document",
    properties: [...entities[ACCRUAL].properties, ...props([REFLECTION])],
  },
};
/** Начисление оклада организации (проведённое или нет) со способом отражения в шапке. */
const salaryDoc = (n: number, date: string, posted: boolean, reflection: string): Row => ({
  Ref_Key: id(700 + n),
  Number: String(n).padStart(11, "0"),
  Date: date,
  Posted: posted,
  DeletionMark: false,
  Организация_Key: ORG,
  ПериодРегистрации: `${date.slice(0, 7)}-01T00:00:00`,
  [REFLECTION]: reflection,
  Начисления: [
    { LineNumber: "1", Сотрудник_Key: EMP2, Физлицо_Key: P2, ВидРасчета_Key: SALARY_KIND, Результат: 1 },
  ],
});

function setup(opts: { readOnly?: boolean; reflection?: boolean } = {}) {
  const store = baseStore();
  if (opts.reflection) {
    store[REFLECTIONS] = [
      { Ref_Key: R_DEFAULT, Description: "Отражение начислений по умолчанию", DeletionMark: false },
      { Ref_Key: R_OTHER, Description: "Отражение на 7210", DeletionMark: false },
      { Ref_Key: R_DRAFT, Description: "Черновой способ", DeletionMark: false },
    ];
    store[POSTINGS] = [];
    store["AccountingRegister_Типовой"] = [];
  }
  store["Catalog_ФизическиеЛица"] = [
    { Ref_Key: P1, Description: "Касымова Диана Сериковна." },
    { Ref_Key: P2, Description: "Жумабекова Алина Ерлановна" },
  ];
  store["Catalog_Пользователи"] = [{ Ref_Key: USER, Description: "Бухгалтер" }];
  store["Catalog_СотрудникиОрганизаций"] = [
    emp(EMP1, "Касымова Диана Сериковна.", P1),
    emp(EMP2, "Жумабекова Алина Ерлановна", P2),
    emp(EMP_GONE, "Уволенный Сотрудник", id(503), { ДатаУвольнения: "2026-08-15T00:00:00" }),
  ];
  store[KINDS] = [
    kind(SALARY_KIND, "Оклад по дням", "ОкладПоДням", "ПоМесячнойТарифнойСтавкеПоДням"),
    kind(VAC, "Оплата отпуска", "ОплатаПоСреднемуОтп", "ПоСреднемуЗаработкуДляОтпуска"),
    kind(COMP, "Компенсация отпуска", "КомпенсацияОтпускаБезУвольнения", "ПоСреднемуЗаработкуДляОтпуска"),
    kind(
      DISMISS,
      "Компенсация отпуска при увольнении",
      "КомпенсацияОтпуска",
      "ПоСреднемуЗаработкуДляОтпуска",
    ),
    kind(OWN_VAC, "Отпуск (свой)", "", "ПоСреднемуЗаработкуДляОтпуска"),
  ];
  store[ACCRUAL] = [
    // Оклад за декабрь — другое начисление того же месяца.
    {
      Ref_Key: id(611),
      Number: "00000000011",
      Date: "2026-12-31T00:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      ПериодРегистрации: "2026-12-01T00:00:00",
      Начисления: [
        { LineNumber: "1", Сотрудник_Key: EMP2, Физлицо_Key: P2, ВидРасчета_Key: SALARY_KIND, Результат: 1 },
      ],
    },
    // Рассчитанный и проведённый отпуск EMP1 в декабре.
    vacDoc(16, true, {
      ДатаНачала: "2026-12-01T00:00:00",
      ДатаОкончания: "2026-12-20T00:00:00",
      Результат: 50000,
    }),
    // Помеченный на удаление — не мешает и не показывается.
    vacDoc(
      17,
      false,
      { ДатаНачала: "2026-11-01T00:00:00", ДатаОкончания: "2026-11-10T00:00:00", Результат: 0 },
      { DeletionMark: true },
    ),
  ];
  return fake1C({
    store,
    entities: opts.reflection ? withReflection : entities,
    readOnly: opts.readOnly ?? false,
  });
}

type Res = { structuredContent?: any; isError?: boolean; content: Array<{ text?: string }> };
const text = (r: Res) => r.content.map((c) => c.text ?? "").join("\n");
const notes = (r: Res) => ((r.structuredContent?.notes ?? []) as string[]).join("\n");
const T = "write.payroll.create_vacation_accrual";

describe("отпуск: даты", () => {
  it("календарные дни включительно и сдвиг месяца", () => {
    expect(calendarDays("2026-12-01", "2026-12-24")).toBe(24);
    expect(calendarDays("2026-02-27", "2026-03-02")).toBe(4);
    expect(shiftMonth("2026-12-01T00:00:00", 3)).toBe("2027-03-01T00:00:00");
    expect(shiftMonth("2026-02-01T00:00:00", -3)).toBe("2025-11-01T00:00:00");
  });

  it("инструмент записи — в списке казахстанских", () => {
    expect(KZ_WRITE_TOOLS).toContain(T);
  });
});

describe("write.payroll.create_vacation_accrual", () => {
  it("предпросмотр: шапка с видом «Оплата отпуска», строка с периодом и подразделением, без Результат", async () => {
    const { call, posts } = setup();
    const r = (await call(T, {
      employees: [{ employee: "Жумабекова", startDate: "2026-12-07", endDate: "2026-12-30" }],
      date: "2026-12-01",
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(posts).toHaveLength(0);
    const p = r.structuredContent.payload;
    expect(p).toMatchObject({
      Организация_Key: ORG,
      ПериодРегистрации: "2026-12-01T00:00:00",
      ВидРасчета_Key: VAC,
      Posted: false,
    });
    expect(p.Начисления).toEqual([
      expect.objectContaining({
        Сотрудник_Key: EMP2,
        Физлицо_Key: P2,
        ВидРасчета_Key: VAC,
        ДатаНачала: "2026-12-07T00:00:00",
        ДатаОкончания: "2026-12-30T00:00:00",
        ПодразделениеОрганизации_Key: DEPT,
      }),
    ]);
    expect(p.Начисления[0]).not.toHaveProperty("Результат");
    expect(notes(r)).toContain("Жумабекова Алина Ерлановна — 07.12.2026–30.12.2026 (24 календ. дн.)");
    expect(notes(r)).toContain("MCP не считает");
    expect(notes(r)).toContain("дни отпуска не оплачены окладом");
    expect(notes(r)).not.toContain("Оклад повторно не начисляйте");
    expect(notes(r)).toContain("Ответственный не передан");
  });

  it("компенсация, свой вид, период и ответственный; чужой вид — отказ", async () => {
    const { call } = setup();
    const comp = (await call(T, {
      employees: [{ employee: EMP2, startDate: "2027-01-05", endDate: "2027-01-09" }],
      kind: "compensation",
      period: "2027-01",
      responsibleRef: USER,
      comment: "ZZ",
    })) as Res;
    expect(comp.isError, text(comp)).toBeFalsy();
    expect(comp.structuredContent.payload).toMatchObject({
      ВидРасчета_Key: COMP,
      ПериодРегистрации: "2027-01-01T00:00:00",
      Ответственный_Key: USER,
      Комментарий: "ZZ",
    });
    const own = (await call(T, {
      employees: [{ employee: EMP2, startDate: "2027-01-05", endDate: "2027-01-09" }],
      calculationTypeRef: OWN_VAC,
    })) as Res;
    expect(own.structuredContent.payload.ВидРасчета_Key).toBe(OWN_VAC);
    const bad = (await call(T, {
      employees: [{ employee: EMP2, startDate: "2027-01-05", endDate: "2027-01-09" }],
      calculationTypeRef: SALARY_KIND,
    })) as Res;
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("это не вид расчёта отпуска");
  });

  it.each([false, true])(
    "проверяет виды расчёта за первой тысячей и все страницы начислений, пересечение %s",
    async (clash) => {
      const { call, conn, store, posts } = setup();
      const input = { employees: [{ employee: EMP1, startDate: "2026-12-25", endDate: "2026-12-29" }] };
      store[KINDS]!.unshift(
        ...Array.from({ length: 1001 }, (_, i) => kind(id(5000 + i), "Начисление " + i, "", "")),
      );
      conn.behavior.pageSize = 100;
      conn.behavior.analyticsMaxRows = 1;
      store[ACCRUAL]!.unshift(
        ...Array.from({ length: 110 }, (_, i) =>
          vacDoc(1000 + i, true, {
            Сотрудник_Key: EMP2,
            ДатаНачала: "2026-12-24",
            ДатаОкончания: "2026-12-31",
          }),
        ),
      );
      const preview = await call(T, input);
      expect(preview.isError, text(preview as Res)).toBeFalsy();
      if (clash)
        store[ACCRUAL]!.push(vacDoc(2000, true, { ДатаНачала: "2026-12-26", ДатаОкончания: "2026-12-28" }));
      const result = await call(T, {
        ...input,
        operationId: preview.structuredContent!.operationId,
        confirm: true,
      });
      if (clash) {
        expect(result.isError).toBe(true);
        expect(text((await call(T, input)) as Res)).toContain("отпуск уже начислен");
      } else expect(result.isError, text(result as Res)).toBeFalsy();
      expect(posts).toHaveLength(clash ? 0 : 1);
    },
  );

  it("формат ссылок сотрудника и вида расчёта не скрывает повторный отпуск", async () => {
    const { call, store } = setup();
    const doc = store[ACCRUAL]![1]!;
    Object.assign((doc.Начисления as Row[])[0]!, {
      ВидРасчета_Key: "guid'" + VAC + "'",
      Сотрудник_Key: "{" + EMP1 + "}",
    });
    const result = await call(T, {
      employees: [{ employee: EMP1, startDate: "2026-12-15", endDate: "2026-12-28" }],
    });
    expect(result.isError).toBe(true);
    expect(text(result as Res)).toContain("Оплата отпуска");
  });

  it("пересечение с начисленным отпуском — отказ; allowDuplicate — предупреждение; помеченный не мешает", async () => {
    const { call } = setup();
    const dup = (await call(T, {
      employees: [{ employee: "Касымова", startDate: "2026-12-15", endDate: "2026-12-28" }],
    })) as Res;
    expect(dup.isError).toBe(true);
    expect(text(dup)).toContain(
      "№ 00000000016 от 2026-10-31 (Оплата отпуска 01.12.2026–20.12.2026, проведён)",
    );
    const forced = (await call(T, {
      employees: [{ employee: "Касымова", startDate: "2026-12-15", endDate: "2026-12-28" }],
      allowDuplicate: true,
    })) as Res;
    expect(forced.isError, text(forced)).toBeFalsy();
    expect(notes(forced)).toContain("Внимание: на эти даты отпуск уже начислен");
    const nov = (await call(T, {
      employees: [{ employee: "Касымова", startDate: "2026-11-01", endDate: "2026-11-10" }],
    })) as Res;
    expect(nov.isError, text(nov)).toBeFalsy();
  });

  it("проверки входа: даты наоборот, уволенный, нет сотрудника, несколько, пересечение в запросе", async () => {
    const { call } = setup();
    const swap = (await call(T, {
      employees: [{ employee: EMP2, startDate: "2026-12-10", endDate: "2026-12-01" }],
    })) as Res;
    expect(text(swap)).toContain("раньше первого");
    const gone = (await call(T, {
      employees: [{ employee: EMP_GONE, startDate: "2026-09-01", endDate: "2026-09-10" }],
    })) as Res;
    expect(text(gone)).toContain("уволен 15.08.2026");
    const dismissal = (await call(T, {
      employees: [{ employee: EMP_GONE, startDate: "2026-09-01", endDate: "2026-09-10" }],
      kind: "dismissal",
    })) as Res;
    expect(dismissal.isError, text(dismissal)).toBeFalsy();
    expect(dismissal.structuredContent.payload.ВидРасчета_Key).toBe(DISMISS);
    const none = (await call(T, {
      employees: [{ employee: "Нетакого", startDate: "2026-12-01", endDate: "2026-12-02" }],
    })) as Res;
    expect(text(none)).toContain("не найден");
    const many = (await call(T, {
      employees: [{ employee: "а", startDate: "2026-12-01", endDate: "2026-12-02" }],
    })) as Res;
    expect(text(many)).toContain("несколько сотрудников");
    const self = (await call(T, {
      employees: [
        { employee: EMP2, startDate: "2027-02-01", endDate: "2027-02-10" },
        { employee: EMP2, startDate: "2027-02-05", endDate: "2027-02-12" },
      ],
    })) as Res;
    expect(text(self)).toContain("пересекаются");
  });

  it("журнал: confirm без предпросмотра — отказ; dry-run → confirm создаёт; READ_ONLY не пишет", async () => {
    const args = { employees: [{ employee: EMP2, startDate: "2027-02-01", endDate: "2027-02-14" }] };
    const { call, posts } = setup();
    const blind = (await call(T, { ...args, confirm: true, operationId: OP })) as Res;
    expect(blind.isError).toBe(true);
    const plan = (await call(T, args)) as Res;
    const r = (await call(T, {
      ...args,
      confirm: true,
      operationId: plan.structuredContent.operationId,
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.set).toBe(ACCRUAL);
    expect(posts[0]!.body["Posted"]).toBe(false);
    const ro = setup({ readOnly: true });
    const p2 = (await ro.call(T, args)) as Res;
    const denied = (await ro.call(T, {
      ...args,
      confirm: true,
      operationId: p2.structuredContent?.operationId ?? OP,
    })) as Res;
    expect(denied.isError).toBe(true);
    expect(ro.posts).toHaveLength(0);
  });

  it("созданный нерассчитанный отпуск post_document не проводит (Результат 0)", async () => {
    const args = { employees: [{ employee: EMP2, startDate: "2027-02-01", endDate: "2027-02-14" }] };
    const { call, store, actions } = setup();
    const plan = (await call(T, args)) as Res;
    const r = (await call(T, {
      ...args,
      confirm: true,
      operationId: plan.structuredContent.operationId,
    })) as Res;
    const ref = r.structuredContent.ref ?? r.structuredContent.created?.Ref_Key;
    expect(ref, text(r)).toBeTruthy();
    const preview = (await call("write.document.post_document", {
      entitySet: ACCRUAL,
      ref,
      post: true,
    })) as Res;
    expect(notes(preview)).toMatch(/Результат/);
    const post = (await call("write.document.post_document", {
      entitySet: ACCRUAL,
      ref,
      post: true,
      confirm: true,
    })) as Res;
    expect(post.isError, text(post)).toBe(true);
    expect(actions).toHaveLength(0);
    expect(store[ACCRUAL]!.find((d) => d["Ref_Key"] === ref)!["Posted"]).toBe(false);
  });
});

describe("create_vacation_accrual: способ отражения в бухучёте (прод 17.12.2026)", () => {
  const args = { employees: [{ employee: EMP2, startDate: "2027-02-01", endDate: "2027-02-14" }] };

  it("по умолчанию — из последнего проведённого начисления организации с непустым способом; предпросмотр его называет", async () => {
    const { call, store, posts } = setup({ reflection: true });
    store[ACCRUAL]!.push(
      salaryDoc(1, "2026-10-31T23:59:59", true, R_OTHER),
      salaryDoc(2, "2026-11-30T23:59:59", true, R_DEFAULT),
      // Позже, но не подходят: не проведён, пустой способ, другая организация, помечен на удаление.
      salaryDoc(3, "2026-12-31T23:59:59", false, R_DRAFT),
      salaryDoc(4, "2026-12-15T23:59:59", true, EMPTY_REF),
      { ...salaryDoc(5, "2026-12-20T23:59:59", true, R_DRAFT), Организация_Key: id(999) },
      { ...salaryDoc(6, "2026-12-25T23:59:59", true, R_DRAFT), DeletionMark: true },
    );
    const plan = (await call(T, args)) as Res;
    expect(plan.isError, text(plan)).toBeFalsy();
    expect(plan.structuredContent.payload[REFLECTION]).toBe(R_DEFAULT);
    expect(notes(plan)).toContain(
      "Способ отражения в бухучёте: «Отражение начислений по умолчанию» — как в последнем проведённом начислении № 2 от 30.11.2026",
    );
    expect(notes(plan)).not.toContain("БЕЗ бухгалтерских проводок");
    const r = (await call(T, {
      ...args,
      confirm: true,
      operationId: plan.structuredContent.operationId,
    })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(posts[0]!.body[REFLECTION]).toBe(R_DEFAULT);
  });

  it("reflection — по наименованию или ссылке; неизвестный — отказ с вариантами", async () => {
    const { call, store } = setup({ reflection: true });
    store[ACCRUAL]!.push(salaryDoc(2, "2026-11-30T23:59:59", true, R_DEFAULT));
    const byName = (await call(T, { ...args, reflection: "на 7210" })) as Res;
    expect(byName.isError, text(byName)).toBeFalsy();
    expect(byName.structuredContent.payload[REFLECTION]).toBe(R_OTHER);
    expect(notes(byName)).toContain("Способ отражения в бухучёте: «Отражение на 7210».");
    const byRef = (await call(T, { ...args, reflection: R_DRAFT })) as Res;
    expect(byRef.structuredContent.payload[REFLECTION]).toBe(R_DRAFT);
    const bad = (await call(T, { ...args, reflection: "Нет такого" })) as Res;
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("reflection");
    expect(text(bad)).toContain("Отражение начислений по умолчанию");
  });

  it("проведённых начислений со способом нет — поле не заполняется, предупреждение о проводках", async () => {
    const { call, store } = setup({ reflection: true });
    store[ACCRUAL]!.push(salaryDoc(4, "2026-12-15T23:59:59", true, EMPTY_REF));
    const r = (await call(T, args)) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.payload).not.toHaveProperty(REFLECTION);
    expect(notes(r)).toContain("способ отражения в бухучёте не заполнен");
    expect(notes(r)).toContain("БЕЗ бухгалтерских проводок");
  });

  it("реквизита нет в метаданных — поле не пишется, reflection не применяется", async () => {
    const { call } = setup();
    const r = (await call(T, args)) as Res;
    expect(r.structuredContent.payload).not.toHaveProperty(REFLECTION);
    expect(notes(r)).not.toContain("Способ отражения");
    const given = (await call(T, { ...args, reflection: "по умолчанию" })) as Res;
    expect(given.isError, text(given)).toBeFalsy();
    expect(given.structuredContent.payload).not.toHaveProperty(REFLECTION);
    expect(notes(given)).toContain("reflection не записан");
  });

  it("post_document: рассчитанное начисление без способа отражения — подсказка про способ, не про договор", async () => {
    const { call, store } = setup({ reflection: true });
    const calculated = (n: number, reflection: string) =>
      vacDoc(
        n,
        false,
        {
          Сотрудник_Key: EMP2,
          Физлицо_Key: P2,
          ДатаНачала: "2027-03-01T00:00:00",
          ДатаОкончания: "2027-03-05T00:00:00",
          Результат: 42000,
        },
        { ВидРасчета_Key: COMP, ПериодРегистрации: "2027-03-01T00:00:00", [REFLECTION]: reflection },
      );
    store[ACCRUAL]!.push(calculated(50, EMPTY_REF), calculated(51, R_DEFAULT));
    const post = (n: number, confirm: boolean) =>
      call("write.document.post_document", {
        entitySet: ACCRUAL,
        ref: id(600 + n),
        post: true,
        confirm,
      }) as Promise<Res>;

    const preview = await post(50, false);
    expect(preview.isError, text(preview)).toBeFalsy();
    expect(preview.structuredContent.ready).not.toBe(false);
    expect(notes(preview)).toContain("Не заполнен способ отражения в бухучёте");
    const done = await post(50, true);
    expect(done.isError, text(done)).toBeFalsy();
    const s = done.structuredContent;
    expect(s.posted).toBe(true);
    expect(store[ACCRUAL]!.find((d) => d["Ref_Key"] === id(650))!["Posted"]).toBe(true);
    expect(s.postings.count).toBe(0);
    expect(s.noPostingsReason).toBe("missing_reflection");
    expect(s.postingsNote).toContain("Не заполнен способ отражения в бухучёте");
    expect(s.postingsNote).toContain("как в прошлом начислении");
    expect(s.postingsNote).toContain("write.document.update_document");
    expect(s.postingsNote).not.toMatch(/договор|Расшифровк/i);

    // Способ заполнен — прежний текст без подсказки про способ.
    expect(notes(await post(51, false))).not.toContain("способ отражения");
    const filled = (await post(51, true)).structuredContent;
    expect(filled.noPostingsReason).toBeUndefined();
    expect(filled.postingsNote).toBe(
      "Документ проведён, но проводок по бухгалтерскому учёту не сформировал.",
    );
  });
});

describe("read.payroll.get_vacations", () => {
  it("строки отпуска с периодом, днями, суммой и статусом; оклад и помеченные — нет", async () => {
    const { call, store } = setup();
    store[ACCRUAL]!.push(
      vacDoc(
        18,
        false,
        {
          Сотрудник_Key: EMP2,
          Физлицо_Key: P2,
          ДатаНачала: "2026-12-21T00:00:00",
          ДатаОкончания: "2026-12-25T00:00:00",
        },
        { Date: "2026-12-01T00:00:00" },
      ),
    );
    const r = (await call("read.payroll.get_vacations", { from: "2026-11-01", to: "2026-12-31" })) as Res;
    expect(r.isError, text(r)).toBeFalsy();
    const sc = r.structuredContent;
    expect(sc.count).toBe(2);
    expect(sc.totalPosted).toBe(50000);
    expect(sc.vacations[0]).toMatchObject({
      employee: "Касымова Диана Сериковна",
      document: "00000000016",
      kind: "Оплата отпуска",
      startDate: "2026-12-01",
      endDate: "2026-12-20",
      calendarDays: 20,
      amount: 50000,
      status: "posted",
    });
    expect(sc.vacations[1]).toMatchObject({
      employee: "Жумабекова Алина Ерлановна",
      status: "not_calculated",
    });
    expect(sc.note).toContain("с суммой 0");
    const one = (await call("read.payroll.get_vacations", {
      from: "2026-12-01",
      to: "2026-12-31",
      employee: "жумаб",
    })) as Res;
    expect(one.structuredContent.count).toBe(1);
    const none = (await call("read.payroll.get_vacations", { from: "2027-03-01", to: "2027-03-31" })) as Res;
    expect(none.structuredContent.count).toBe(0);
  });
});
