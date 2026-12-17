import { baseStore, fake1C, id, ORG, type Row, type Store } from "./fake-1c.js";

/**
 * Подставная 1С для начисления зарплаты за месяц (write.payroll.create_payroll_accrual, сценарий
 * /v1/workflows/payroll), по образцу Aru Market (живая проверка 17.12.2026): кадровые документы — приём на работу,
 * кадровое перемещение, увольнение (как «Автозаполнение» 1С и onec-calc); регистр плановых начислений подчинён
 * регистратору — строки только в наборе _RecordType (без «Действие»); константа и регистр дат запрета изменения;
 * виды расчёта; проведённое начисление ноября; январский документ только с отпуском.
 */

export const PAYROLL_TOOL = "write.payroll.create_payroll_accrual";
export const ACCRUAL = "Document_НачислениеЗарплатыРаботникамОрганизаций";
export const KINDS = "ChartOfCalculationTypes_ОсновныеНачисленияОрганизаций";
export const HIRING = "Document_ПриемНаРаботуВОрганизацию";
export const TRANSFER = "Document_КадровоеПеремещениеОрганизаций";
export const DISMISSAL = "Document_УвольнениеИзОрганизаций";
export const PLANNED = "InformationRegister_ПлановыеНачисленияРаботниковОрганизаций";
export const PLANNED_RECORDS = `${PLANNED}_RecordType`;
export const CLOSING = "InformationRegister_ДатыЗапретаИзменения";
export const CLOSING_ON = "Constant_ИспользоватьДатыЗапретаИзменения";
export const P1 = id(701);
export const P2 = id(702);
export const P3 = id(703);
export const P4 = id(704);
export const P5 = id(705);
export const EMP1 = id(711);
export const EMP2 = id(712);
export const EMP_NEW = id(713);
export const EMP_GONE = id(714);
export const EMP_BACK = id(715);
export const DEPT = id(720);
export const DEPT2 = id(721);
export const OTHER_ORG_DEPT = id(722);
export const BY_DAYS = id(731);
export const REVERSE = id(732);
export const VAC = id(733);
export const BONUS = id(734);
export const REFLECT = id(741);
export const USER = id(751);

const props = (names: string[]) =>
  names.map((name) => ({
    name,
    type:
      name === "Date" || name.startsWith("Дата") || name === "ПериодРегистрации"
        ? "Edm.DateTime"
        : "Edm.String",
  }));

/** Метаданные документа как в $metadata Aru Market (.payroll-ref.md): шапка и строки «Начисления». */
export const PAYROLL_ENTITIES = {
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
        "ПодразделениеОрганизации_Key",
        "СпособОтраженияВБухучете_Key",
        "ВидРасчета_Key",
        "Комментарий",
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
      "ОтработаноЧасов",
      "ДатаНачала",
      "ДатаОкончания",
      "ДополнительныеДанные",
    ]),
  },
};

const emp = (ref: string, name: string, person: string, extra: Row = {}): Row => ({
  Ref_Key: ref,
  Description: name,
  Физлицо_Key: person,
  Организация_Key: ORG,
  ТекущееПодразделениеОрганизации_Key: DEPT,
  ДатаПриемаНаРаботу: "2026-06-01T00:00:00",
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
const lines = (rows: Row[]) => rows.map((r, i) => ({ LineNumber: String(i + 1), ...r }));
/** Кадровый документ организации ORG (проведён, если не сказано иное). */
const staffDoc = (n: number, date: string, tables: Record<string, Row[]>, extra: Row = {}): Row => ({
  Ref_Key: id(900 + n),
  Number: String(n).padStart(11, "0"),
  Date: `${date}T09:00:00`,
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  ...Object.fromEntries(Object.entries(tables).map(([t, rows]) => [t, lines(rows)])),
  ...extra,
});
const hired = (employee: string, person: string, date: string, department: string): Row => ({
  Сотрудник_Key: employee,
  ФизЛицо_Key: person,
  ПодразделениеОрганизации_Key: department,
  Должность_Key: id(780),
  ДатаПриема: `${date}T00:00:00`,
});
const accrual = (employee: string, kindRef: string, size: number, extra: Row = {}): Row => ({
  Сотрудник_Key: employee,
  ВидРасчета_Key: kindRef,
  Размер: size,
  ...extra,
});
const record = (period: string, employee: string, kindRef: string, size: number): Row => ({
  Period: `${period}T00:00:00`,
  Recorder: id(901),
  Recorder_Type: `StandardODATA.${HIRING}`,
  LineNumber: 1,
  Active: true,
  Сотрудник_Key: employee,
  Организация_Key: ORG,
  ВидРасчетаИзмерение_Key: kindRef,
  ВидРасчета_Key: kindRef,
  Размер: size,
  ОбособленноеПодразделение_Key: "00000000-0000-0000-0000-000000000000",
});

/**
 * Кадровая история (документы):
 * - Касымова: приём 01.06.2026 «Оклад по дням» 500 000 (Основное); перемещение с 01.11.2026 — 600 000; с 16.03.2027 —
 *   650 000 и подразделение «Склад» (две строки в марте);
 * - Кот: приём 01.06.2026 «Оклад от обратного» 150 000 и «Премия» 10 (Склад); с 15.12.2026 премия прекращена;
 * - Новенький: приём 15.01.2027, 300 000;
 * - Уволенный: приём 01.06.2026, 200 000; уволен 10.12.2026;
 * - Возвращенцев: приём 01.03.2026, 100 000; уволен 31.08.2026; принят снова 20.01.2027 — 120 000.
 * Не учитываются: непроведённое перемещение, помеченный на удаление приём, приём другой организации.
 */
function staffDocs(store: Store): void {
  store[HIRING] = [
    staffDoc(1, "2026-06-01", {
      РаботникиОрганизации: [
        hired(EMP1, P1, "2026-06-01", DEPT),
        hired(EMP2, P2, "2026-06-01", DEPT2),
        hired(EMP_GONE, P4, "2026-06-01", DEPT),
      ],
      ОсновныеНачисления: [
        accrual(EMP1, BY_DAYS, 500000),
        accrual(EMP2, REVERSE, 150000),
        accrual(EMP2, BONUS, 10),
        accrual(EMP_GONE, BY_DAYS, 200000),
      ],
    }),
    staffDoc(2, "2027-01-15", {
      РаботникиОрганизации: [hired(EMP_NEW, P3, "2027-01-15", DEPT)],
      ОсновныеНачисления: [accrual(EMP_NEW, BY_DAYS, 300000)],
    }),
    staffDoc(3, "2026-03-01", {
      РаботникиОрганизации: [hired(EMP_BACK, P5, "2026-03-01", DEPT)],
      ОсновныеНачисления: [accrual(EMP_BACK, BY_DAYS, 100000)],
    }),
    staffDoc(4, "2027-01-20", {
      РаботникиОрганизации: [hired(EMP_BACK, P5, "2027-01-20", DEPT)],
      ОсновныеНачисления: [accrual(EMP_BACK, BY_DAYS, 120000)],
    }),
    staffDoc(
      5,
      "2026-06-01",
      {
        РаботникиОрганизации: [hired(EMP1, P1, "2026-06-01", DEPT)],
        ОсновныеНачисления: [accrual(EMP1, BY_DAYS, 999999)],
      },
      { DeletionMark: true, Posted: false },
    ),
    staffDoc(
      6,
      "2026-06-01",
      {
        РаботникиОрганизации: [hired(EMP1, P1, "2026-06-01", DEPT)],
        ОсновныеНачисления: [accrual(EMP1, BY_DAYS, 888888)],
      },
      { Организация_Key: id(99) },
    ),
  ];
  const moved = (employee: string, date: string, department: string): Row => ({
    Сотрудник_Key: employee,
    ПодразделениеОрганизации_Key: department,
    ДатаНачала: `${date}T00:00:00`,
  });
  store[TRANSFER] = [
    staffDoc(11, "2026-11-01", {
      РаботникиОрганизации: [moved(EMP1, "2026-11-01", DEPT)],
      ОсновныеНачисления: [accrual(EMP1, BY_DAYS, 600000, { Действие: "Изменить" })],
    }),
    staffDoc(12, "2026-12-15", {
      РаботникиОрганизации: [moved(EMP2, "2026-12-15", DEPT2)],
      ОсновныеНачисления: [accrual(EMP2, BONUS, 0, { Действие: "Прекратить" })],
    }),
    staffDoc(13, "2027-03-16", {
      РаботникиОрганизации: [moved(EMP1, "2027-03-16", DEPT2)],
      ОсновныеНачисления: [accrual(EMP1, BY_DAYS, 650000, { Действие: "Изменить" })],
    }),
    // Не проведено — не учитывается.
    staffDoc(
      14,
      "2027-01-01",
      {
        РаботникиОрганизации: [moved(EMP1, "2027-01-01", DEPT)],
        ОсновныеНачисления: [accrual(EMP1, BY_DAYS, 777777, { Действие: "Изменить" })],
      },
      { Posted: false },
    ),
  ];
  const fired = (employee: string, date: string): Row => ({
    Сотрудник_Key: employee,
    ДатаУвольнения: `${date}T00:00:00`,
  });
  store[DISMISSAL] = [
    staffDoc(21, "2026-12-10", { РаботникиОрганизации: [fired(EMP_GONE, "2026-12-10")] }),
    staffDoc(22, "2026-08-31", { РаботникиОрганизации: [fired(EMP_BACK, "2026-08-31")] }),
  ];
}

/** Документ начисления зарплаты организации ORG за месяц period (проведён, если не сказано иное). */
export const accrualDoc = (n: number, period: string, rows: Row[], extra: Row = {}): Row => ({
  Ref_Key: id(800 + n),
  Number: String(n).padStart(11, "0"),
  Date: `${period.slice(0, 7)}-28T23:59:59`,
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  ПериодРегистрации: period,
  Начисления: lines(rows),
  ...extra,
});

export interface PayrollOpts {
  /** false — кадровые документы не опубликованы (тогда — регистр, затем прошлое начисление). */
  staff?: boolean;
  /** false — регистр плановых начислений не опубликован. */
  register?: boolean;
  /** Даты запрета: константа «Использовать даты запрета изменения» и общая дата (плюс личная и чужой организации). */
  closing?: { use: boolean; date: string };
}

export function payrollStore(opts: PayrollOpts = {}): Store {
  const store = baseStore();
  if (opts.closing) {
    store[CLOSING_ON] = [{ Value: opts.closing.use }];
    store[CLOSING] = [
      {
        Раздел_Key: id(760),
        Объект: "",
        Объект_Type: "StandardODATA.Undefined",
        Пользователь: "ДляВсехПользователей",
        Пользователь_Type: "StandardODATA.ВидыНазначенияДатЗапрета",
        ДатаЗапрета: `${opts.closing.date}T00:00:00`,
        ОписаниеДатыЗапрета: "",
        Комментарий: "",
      },
      {
        Раздел_Key: id(760),
        Объект: "",
        Объект_Type: "StandardODATA.Undefined",
        Пользователь: USER,
        Пользователь_Type: "StandardODATA.Catalog_Пользователи",
        ДатаЗапрета: "2099-12-31T00:00:00",
      },
      {
        Раздел_Key: id(760),
        Объект: id(99),
        Объект_Type: "StandardODATA.Catalog_Организации",
        Пользователь: "ДляВсехПользователей",
        Пользователь_Type: "StandardODATA.ВидыНазначенияДатЗапрета",
        ДатаЗапрета: "2099-12-31T00:00:00",
      },
    ];
  }
  store["Catalog_ФизическиеЛица"] = [
    { Ref_Key: P1, Description: "Касымова Диана Сериковна." },
    { Ref_Key: P2, Description: "Кот Котович" },
    { Ref_Key: P3, Description: "Новенький Сотрудник" },
    { Ref_Key: P4, Description: "Уволенный Сотрудник" },
    { Ref_Key: P5, Description: "Возвращенцев Пётр" },
  ];
  store["Catalog_Пользователи"] = [{ Ref_Key: USER, Description: "Ариадна Черкасова" }];
  // Карточки сотрудников: даты — как после кадровых документов (запасной источник, когда документы не опубликованы).
  store["Catalog_СотрудникиОрганизаций"] = [
    emp(EMP1, "Касымова Диана Сериковна.", P1),
    emp(EMP2, "Кот Котович", P2, { ТекущееПодразделениеОрганизации_Key: DEPT2 }),
    emp(EMP_NEW, "Новенький Сотрудник", P3, { ДатаПриемаНаРаботу: "2027-01-15T00:00:00" }),
    emp(EMP_GONE, "Уволенный Сотрудник", P4, { ДатаУвольнения: "2026-12-10T00:00:00" }),
    emp(EMP_BACK, "Возвращенцев Пётр", P5, { ДатаПриемаНаРаботу: "2027-01-20T00:00:00" }),
  ];
  store["Catalog_ПодразделенияОрганизаций"] = [
    { Ref_Key: DEPT, Description: "Основное подразделение", Owner_Key: ORG, DeletionMark: false },
    { Ref_Key: DEPT2, Description: "Склад", Owner_Key: ORG, DeletionMark: false },
    { Ref_Key: OTHER_ORG_DEPT, Description: "Чужое подразделение", Owner_Key: id(99), DeletionMark: false },
  ];
  store["Catalog_СпособыОтраженияЗарплатыВРеглУчете"] = [
    { Ref_Key: REFLECT, Description: "Отражение начислений по умолчанию", DeletionMark: false },
  ];
  store[KINDS] = [
    kind(BY_DAYS, "Оклад по дням", "ОкладПоДням", "ПоМесячнойТарифнойСтавкеПоДням"),
    kind(REVERSE, "Оклад от обратного", "", "ПоМесячнойТарифнойСтавкеПоДням"),
    kind(BONUS, "Премия", "Премия", "ПроцентомОтОклада"),
    kind(VAC, "Оплата отпуска", "ОплатаПоСреднемуОтп", "ПоСреднемуЗаработкуДляОтпуска"),
  ];
  if (opts.staff !== false) staffDocs(store);
  if (opts.register !== false) {
    // Сам регистр подчинён регистратору: у EntitySet только Recorder и RecordSet — строки читаются из _RecordType.
    store[PLANNED] = [{ Recorder: id(901), Recorder_Type: `StandardODATA.${HIRING}`, RecordSet: [] }];
    store[PLANNED_RECORDS] = [
      record("2026-06-01", EMP1, BY_DAYS, 500000),
      record("2026-11-01", EMP1, BY_DAYS, 600000),
      // Запись будущего месяца к январю не применяется.
      record("2027-02-01", EMP1, BY_DAYS, 700000),
      record("2026-06-01", EMP2, REVERSE, 150000),
      record("2026-06-01", EMP2, BONUS, 10),
      // Премия прекращена: размер 0.
      record("2026-12-15", EMP2, BONUS, 0),
      record("2027-01-15", EMP_NEW, BY_DAYS, 300000),
      record("2026-06-01", EMP_GONE, BY_DAYS, 200000),
    ];
  }
  store[ACCRUAL] = [
    // Ноябрьское начисление (проведено) — образец «как в прошлом начислении»; у «от обратного» — сумма на руки.
    accrualDoc(5, "2026-11-01T00:00:00", [
      {
        Сотрудник_Key: EMP1,
        Физлицо_Key: P1,
        ВидРасчета_Key: BY_DAYS,
        Размер: 600000,
        Результат: 600000,
        ПодразделениеОрганизации_Key: DEPT,
      },
      {
        Сотрудник_Key: EMP2,
        Физлицо_Key: P2,
        ВидРасчета_Key: REVERSE,
        Размер: 150000,
        Результат: 184729.07,
        ДополнительныеДанные: 150000,
        ПодразделениеОрганизации_Key: DEPT2,
      },
    ]),
    // Отпуск в январе — документ только с отпуском дублем не считается.
    accrualDoc(6, "2027-01-01T00:00:00", [{ Сотрудник_Key: EMP1, Физлицо_Key: P1, ВидРасчета_Key: VAC }], {
      ВидРасчета_Key: VAC,
      Posted: false,
    }),
    // Помеченное на удаление начисление января — не дубль.
    accrualDoc(
      7,
      "2027-01-01T00:00:00",
      [{ Сотрудник_Key: EMP1, Физлицо_Key: P1, ВидРасчета_Key: BY_DAYS }],
      { DeletionMark: true },
    ),
  ];
  return store;
}

export const payrollFake = (opts: PayrollOpts & { readOnly?: boolean; printOnCreate?: boolean } = {}) =>
  fake1C({
    store: payrollStore(opts),
    entities: PAYROLL_ENTITIES,
    readOnly: opts.readOnly ?? false,
    ...(opts.printOnCreate === false ? { printOnCreate: false } : {}),
  });
