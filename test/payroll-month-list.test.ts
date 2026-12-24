import { describe, expect, it } from "vitest";
import { listResource, prepareCreate, type CoreContext } from "../src/core/engine.js";
import { baseStore, fake1C, id, ORG } from "./support/fake-1c.js";

/**
 * Зарплатный документ бывает с датой позже месяца, за который он сделан: ведомость на компенсацию за август — от
 * декабря. По спискам за период и по сотруднику её должно быть видно, иначе вывод «ведомости нет» ложный.
 */

const STATEMENTS = "Document_ЗарплатаКВыплатеОрганизаций";
const DEDUCTIONS = "Document_РасчетУдержанийРаботниковОрганизаций";
const EMPLOYEES = "Catalog_СотрудникиОрганизаций";
const PERSON = id(901);
const CARD = id(902);
const FIRED = id(903);
const OTHER = id(904);

const statement = (n: number, date: string, month: string, amount: number, person: string, extra = {}) => ({
  Ref_Key: id(n),
  Number: String(n),
  Date: `${date}T12:00:00`,
  Posted: false,
  DeletionMark: false,
  Организация_Key: ORG,
  СуммаДокумента: amount,
  ПериодНачисленияЗарплаты: `${month}-01T00:00:00`,
  КраткийСоставДокумента: person === PERSON ? "Иванов И.И." : "Петров П.П.",
  Зарплата: [{ LineNumber: "1", Физлицо_Key: person, Сумма: amount }],
  ...extra,
});

function setup() {
  const store = baseStore();
  store[STATEMENTS] = [
    statement(24, "2026-08-31", "2026-08", 100000, OTHER),
    statement(31, "2026-12-10", "2026-08", 130529, PERSON),
    statement(30, "2026-12-07", "2026-11", 601120, OTHER),
    statement(32, "2026-12-11", "2026-08", 5, OTHER, { DeletionMark: true }),
  ];
  store[`${STATEMENTS}_Зарплата`] = store[STATEMENTS]!.map((d) => ({
    Ref_Key: d.Ref_Key,
    Физлицо_Key: (d as { Зарплата: Array<{ Физлицо_Key: string }> }).Зарплата[0]!.Физлицо_Key,
  }));
  const deduction = (n: number) => ({
    Ref_Key: id(n),
    Number: String(n),
    Date: "2026-08-31T12:00:00",
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    ПериодРегистрации: "2026-08-01T00:00:00",
    ИсчисленныйОПВ: [],
  });
  store[DEDUCTIONS] = [deduction(9), deduction(10)];
  store[`${DEDUCTIONS}_ИсчисленныйОПВ`] = [
    { Ref_Key: id(9), ФизЛицо: PERSON, ФизЛицо_Type: "StandardODATA.Catalog_ФизическиеЛица" },
    { Ref_Key: id(10), ФизЛицо: OTHER, ФизЛицо_Type: "StandardODATA.Catalog_ФизическиеЛица" },
  ];
  store[EMPLOYEES] = [
    {
      Ref_Key: CARD,
      Description: "Иванов Иван Нəби",
      Code: "1",
      DeletionMark: false,
      Физлицо_Key: PERSON,
      ДатаУвольнения: "0001-01-01T00:00:00",
    },
    {
      Ref_Key: FIRED,
      Description: "Иванов Иван (прежний) Әли",
      Code: "2",
      DeletionMark: false,
      Физлицо_Key: PERSON,
      ДатаУвольнения: "2026-08-04T00:00:00",
    },
  ];
  const columns = (set: string, table: string) => ({
    entitySet: set,
    class: "document",
    properties: [
      ...Object.keys(store[set]![0]!)
        .filter((name) => name !== table)
        .map((name) => ({
          name,
          ...(name === "Date" || /^Период/.test(name) ? { type: "Edm.DateTime" } : {}),
          ...(name === "Posted" ? { type: "Edm.Boolean" } : {}),
        })),
      { name: table, type: `Collection(StandardODATA.${set}_${table}_RowType)` },
    ],
  });
  const { conn, gets } = fake1C({
    store,
    writable: true,
    entities: {
      [STATEMENTS]: columns(STATEMENTS, "Зарплата"),
      [DEDUCTIONS]: columns(DEDUCTIONS, "ИсчисленныйОПВ"),
    },
  });
  return { ctx: { conn } as CoreContext, gets };
}
const numbers = (rows: Array<Record<string, unknown>>) => rows.map((row) => row.number);

describe("списки зарплатных документов", () => {
  it("показывают месяц зарплаты и состав, а документ того же месяца с поздней датой — отдельно", async () => {
    const { ctx } = setup();
    const list = await listResource(ctx, "payout-statements", { from: "2026-08-01", to: "2026-09-30" });
    expect(numbers(list.data)).toEqual(["24"]);
    expect(list.data[0]).toMatchObject({ accrualMonth: "2026-08", people: "Петров П.П." });
    expect(list.sameMonths?.count).toBe(1);
    expect(list.sameMonths?.data[0]).toMatchObject({
      number: "31",
      date: "2026-12-10T12:00:00",
      accrualMonth: "2026-08",
      amount: 130529,
      people: "Иванов И.И.",
    });
    expect(list.totals?.count).toBe(1);
  });

  it("отбирают по месяцу зарплаты независимо от даты и не ищут соседей второй раз", async () => {
    const { ctx } = setup();
    const list = await listResource(ctx, "payout-statements", { accrualMonth: "2026-08" });
    expect(numbers(list.data).sort()).toEqual(["24", "31"]);
    expect(list.sameMonths).toBeUndefined();
    const all = await listResource(ctx, "payout-statements", { from: "2026-08-01", to: "2026-12-31" });
    expect(all.data).toHaveLength(3);
    expect(all.sameMonths).toBeUndefined();
  });

  it.each([
    ["физлицом", PERSON],
    ["карточкой сотрудника", CARD],
    ["второй карточкой того же человека", FIRED],
  ])("отбирают по сотруднику, заданному %s", async (_name, employee) => {
    const { ctx } = setup();
    expect(numbers((await listResource(ctx, "payout-statements", { employee })).data)).toEqual(["31"]);
    expect(numbers((await listResource(ctx, "deductions", { employee })).data)).toEqual(["9"]);
  });

  it("соседние документы отбираются теми же условиями", async () => {
    const { ctx } = setup();
    const list = await listResource(ctx, "payout-statements", {
      from: "2026-08-01",
      to: "2026-09-30",
      employee: OTHER,
    });
    expect(numbers(list.data)).toEqual(["24"]);
    expect(list.sameMonths).toBeUndefined();
  });

  it("названного по имени сотрудника находят и после увольнения", async () => {
    const { ctx } = setup();
    const ids = async (query: Record<string, string>) =>
      (await listResource(ctx, "employees", query)).data.map((row) => row.id).sort();
    expect(await ids({})).toEqual([CARD]);
    expect(await ids({ q: "Иванов" })).toEqual([CARD, FIRED]);
    expect(await ids({ q: "Иванов", status: "active" })).toEqual([CARD]);
    expect(await ids({ status: "any" })).toEqual([CARD, FIRED]);
    // Латинская «Ə» вместо казахской «Ә» и наоборот.
    expect(await ids({ q: "Əли" })).toEqual([FIRED]);
    expect(await ids({ q: "Нəби" })).toEqual([CARD]);
    expect(await ids({ q: "Нәби" })).toEqual([CARD]);
  });

  it("месяц зарплаты записывается первым числом", async () => {
    const { ctx } = setup();
    const plan = await prepareCreate(ctx, "payout-statements", {
      date: "2026-12-10",
      accrualMonth: "2026-08",
    });
    expect(JSON.stringify(plan)).toContain('"ПериодНачисленияЗарплаты":"2026-08-01T00:00:00"');
  });
});
