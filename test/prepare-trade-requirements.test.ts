import { describe, expect, it } from "vitest";
import { tradeRequirements } from "../src/core/prepare/trade-requirements.js";
import type { DocumentFields, Issue } from "../src/core/prepare/document-fields.js";

type Binding = DocumentFields["header"][number];
const G1 = "11111111-1111-1111-1111-111111111111";
const G2 = "22222222-2222-2222-2222-222222222222";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const ORG = { Организация_Key: G1 };
const ORG_CP = { ...ORG, Контрагент_Key: G2 };
const GOODS1 = { Товары: [{ Номенклатура_Key: G1, Количество: 1 }] };

const bind = (onec: string, table?: string): Binding =>
  ({
    param: {
      path: table ? `/draft/tables/${table}/*/${onec}` : `/draft/${onec}`,
      input: onec,
      onec,
      label: onec,
      kind: "reference",
      edm: "Edm.Guid",
      required: false,
      target: null,
      dependsOn: [],
      source: "metadata",
    },
    field: undefined,
    key: onec,
    aliases: [],
    ...(table ? { table } : {}),
  }) as Binding;

const schema = (
  entitySet: string,
  headerCols: string[],
  tablesCols: Record<string, string[]>,
  action = "create",
): DocumentFields => ({
  header: headerCols.map((c) => bind(c)),
  tables: new Map(Object.entries(tablesCols).map(([t, cols]) => [t, cols.map((c) => bind(c, t))])),
  entitySet,
  blockedTables: new Set<string>(),
  action,
  unknown: false,
});

const SALES = () =>
  schema(
    "Document_РеализацияТоваровУслуг",
    [
      "Организация_Key",
      "Контрагент_Key",
      "ДоговорКонтрагента_Key",
      "Склад_Key",
      "ВидОперации",
      "ДокументОснование",
    ],
    { Товары: ["Номенклатура_Key", "Количество"], Услуги: ["Номенклатура_Key", "Содержание", "Количество"] },
  );
const RECEIPT = () =>
  schema(
    "Document_ПоступлениеТоваровУслуг",
    ["Организация_Key", "Контрагент_Key", "Склад_Key", "ДокументОснование"],
    {
      Товары: ["Номенклатура_Key", "Количество"],
      Услуги: ["Номенклатура_Key", "Содержание", "Количество", "Сумма"],
    },
  );

const paths = (issues: Issue[]): string[] => issues.map((i) => i.path);
const has = (issues: Issue[], path: string): boolean => paths(issues).includes(path);

/** Сообщения — языком бухгалтера: без путей, ключей 1С и ломаных кавычек. */
const expectHuman = (issues: Issue[]): void => {
  for (const i of issues) {
    expect(i.path.startsWith("/draft/")).toBe(true);
    expect(i.message).not.toContain("/draft/");
    expect(i.message).not.toContain("_Key");
    expect(i.message).not.toContain("_Type");
    expect(i.message.match(/«/g)?.length ?? 0).toBe(i.message.match(/»/g)?.length ?? 0);
  }
};

describe("tradeRequirements", () => {
  it("возвращает [] для неопубликованных видов и не-create", () => {
    const payment = schema("Document_ПлатежноеПоручениеИсходящее", ["Организация_Key"], {});
    expect(tradeRequirements(payment, {}, {})).toEqual([]);
    expect(tradeRequirements({ ...SALES(), action: "patch" }, {}, {})).toEqual([]);
    expect(tradeRequirements({ ...SALES(), unknown: true }, {}, {})).toEqual([]);
    const inv = schema("Document_ИнвентаризацияТоваровНаСкладе", ["Организация_Key"], {});
    expect(tradeRequirements(inv, {}, {})).toEqual([]);
    const extra = schema("Document_ПоступлениеДопРасходов", ["Организация_Key"], {});
    expect(tradeRequirements(extra, {}, {})).toEqual([]);
  });

  it("реализация только с организацией: требует строки и контрагента", () => {
    const issues = tradeRequirements(SALES(), ORG, {});
    expectHuman(issues);
    expect(has(issues, "/draft/tables/Товары")).toBe(true);
    expect(has(issues, "/draft/Контрагент_Key")).toBe(true);
    expect(issues.every((i) => /строки|контрагент/i.test(i.message))).toBe(true);
  });

  it("реализация: смешанные товары и услуги, дробное количество — готова", () => {
    const f = { ...ORG_CP, Склад_Key: G1, ВидОперации: "Товары" };
    const t = {
      Товары: [{ Номенклатура_Key: G1, Количество: 0.5 }],
      Услуги: [{ Содержание: "Доставка", Количество: 1 }],
    };
    expect(tradeRequirements(SALES(), f, t)).toEqual([]);
  });

  it("реализация услуг без номенклатуры, но с содержанием — допускается", () => {
    const f = { ...ORG_CP, ВидОперации: "Услуги" };
    expect(
      tradeRequirements(SALES(), f, { Услуги: [{ Содержание: "Консультация", Количество: 2 }] }),
    ).toEqual([]);
  });

  it("реализация: услуга без номенклатуры и содержания — вопрос в строку", () => {
    const f = { ...ORG_CP, ВидОперации: "Услуги" };
    const issues = tradeRequirements(SALES(), f, { Услуги: [{ Количество: 1 }] });
    expectHuman(issues);
    expect(has(issues, "/draft/tables/Услуги/0/Содержание")).toBe(true);
    expect(issues.some((i) => /строка 1/i.test(i.message))).toBe(true);
  });

  it("реализация: вид операции «Товары» при одних услугах — выбор пользователя, блока нет", () => {
    // kz-flow: услуги — табличная часть «Услуги» при виде операции «Услуги» или «Товары».
    const f = { ...ORG_CP, ВидОперации: "Товары" };
    const t = { Услуги: [{ Содержание: "Доставка", Количество: 1 }] };
    expect(tradeRequirements(SALES(), f, t)).toEqual([]);
  });

  it("реализация на основании: контрагент, склад и строки не требуются", () => {
    expect(tradeRequirements(SALES(), { ...ORG, ДокументОснование: G2 }, {})).toEqual([]);
  });

  it("поступление: товары без склада — вопрос к складу", () => {
    const t = { Товары: [{ Номенклатура_Key: G1, Количество: 3 }] };
    const issues = tradeRequirements(RECEIPT(), ORG_CP, t);
    expectHuman(issues);
    expect(has(issues, "/draft/Склад_Key")).toBe(true);
  });

  it("поступление услуг без склада и основание вместо строк — готово", () => {
    const t = { Услуги: [{ Содержание: "Аренда", Количество: 1 }] };
    expect(tradeRequirements(RECEIPT(), ORG_CP, t)).toEqual([]);
    expect(tradeRequirements(RECEIPT(), { ...ORG, ДокументОснование: G2 }, {})).toEqual([]);
  });

  it("поступление: услуга только с суммой — количество не требуется, ноль — блок", () => {
    const t = { Услуги: [{ Содержание: "Аренда", Сумма: 50000 }] };
    expect(tradeRequirements(RECEIPT(), ORG_CP, t)).toEqual([]);
    const zero = { Услуги: [{ Содержание: "Аренда", Сумма: 50000, Количество: 0 }] };
    const issues = tradeRequirements(RECEIPT(), ORG_CP, zero);
    expectHuman(issues);
    expect(issues.some((i) => i.code === "range" && i.path === "/draft/tables/Услуги/0/Количество")).toBe(
      true,
    );
  });

  it("пустая строка и нулевое количество блокируют", () => {
    const f = { ...ORG_CP, Склад_Key: G1 };
    const t = {
      Товары: [{ Номенклатура_Key: G1, Количество: 1 }, {}, { Номенклатура_Key: G2, Количество: 0 }],
    };
    const issues = tradeRequirements(SALES(), f, t);
    expectHuman(issues);
    expect(issues.some((i) => /пустая/i.test(i.message))).toBe(true);
    expect(issues.some((i) => i.code === "range")).toBe(true);
  });

  it("счёт покупателю без строк и контрагента блокируется", () => {
    const s = schema("Document_СчетНаОплатуПокупателю", ["Организация_Key", "Контрагент_Key"], {
      Товары: ["Номенклатура_Key", "Количество"],
      Услуги: ["Содержание", "Количество"],
    });
    const issues = tradeRequirements(s, ORG, {});
    expectHuman(issues);
    expect(issues.length).toBeGreaterThan(0);
    expect(tradeRequirements(s, ORG_CP, GOODS1)).toEqual([]);
  });

  it("счёт-фактура выданный: нужно и основание, и строки", () => {
    const s = schema(
      "Document_СчетФактураВыданный",
      ["Организация_Key", "Контрагент_Key", "ДокументОснование", "ОсновнойСчетФактура_Key"],
      { Товары: ["Номенклатура_Key", "Количество"], ДокументыОснования: ["ДокументОснование"] },
    );
    const onlyLines = tradeRequirements(s, ORG_CP, GOODS1);
    expectHuman(onlyLines);
    expect(has(onlyLines, "/draft/ДокументОснование")).toBe(true);
    const onlyBasis = tradeRequirements(s, { ...ORG, ДокументОснование: G2 }, {});
    expect(has(onlyBasis, "/draft/tables/Товары")).toBe(true);
    const f = { ...ORG_CP, ДокументОснование: G2 };
    const t = { ...GOODS1, ДокументыОснования: [{ ДокументОснование: G2 }] };
    expect(tradeRequirements(s, f, t)).toEqual([]);
  });

  it("счёт-фактура полученный: строки обязательны, основание — нет", () => {
    const s = schema(
      "Document_СчетФактураПолученный",
      ["Организация_Key", "Контрагент_Key", "ДокументОснование"],
      { Услуги: ["Номенклатура_Key", "Содержание", "Количество"] },
    );
    expect(tradeRequirements(s, ORG, {})).not.toEqual([]);
    const t = { Услуги: [{ Содержание: "Связь", Количество: 1 }] };
    expect(tradeRequirements(s, ORG_CP, t)).toEqual([]);
  });

  it("возврат: основание заменяет строки и контрагента", () => {
    const s = schema(
      "Document_ВозвратТоваровОтПокупателя",
      ["Организация_Key", "Контрагент_Key", "ДокументОснование"],
      { Товары: ["Номенклатура_Key", "Количество"] },
    );
    expect(tradeRequirements(s, { ...ORG, ДокументОснование: G2 }, {})).toEqual([]);
    expect(tradeRequirements(s, ORG, {}).length).toBeGreaterThan(0);
  });

  it("списание: склад обязателен, пустой GUID — не склад", () => {
    const s = schema("Document_СписаниеТоваров", ["Организация_Key", "Склад_Key", "ДокументОснование"], {
      Товары: ["Номенклатура_Key", "Количество"],
    });
    const issues = tradeRequirements(s, { ...ORG, Склад_Key: EMPTY }, GOODS1);
    expectHuman(issues);
    expect(has(issues, "/draft/Склад_Key")).toBe(true);
    expect(tradeRequirements(s, { ...ORG, Склад_Key: G1 }, GOODS1)).toEqual([]);
  });

  it("доверенность: нужны физлицо, контрагент и строки", () => {
    const s = schema(
      "Document_Доверенность",
      ["Организация_Key", "ФизЛицо_Key", "Контрагент_Key", "ДокументОснование_Key"],
      { Товары: ["НаименованиеТовара", "Количество"] },
    );
    const issues = tradeRequirements(s, ORG, {});
    expectHuman(issues);
    expect(has(issues, "/draft/ФизЛицо_Key")).toBe(true);
    const f = { ...ORG_CP, ФизЛицо_Key: G1 };
    const t = { Товары: [{ НаименованиеТовара: "Бумага А4", Количество: 10 }] };
    expect(tradeRequirements(s, f, t)).toEqual([]);
  });

  it("комплектация: комплект, количество, склад и комплектующие", () => {
    const s = schema(
      "Document_КомплектацияНоменклатуры",
      ["Организация_Key", "Номенклатура_Key", "Количество", "Склад_Key"],
      { Комплектующие: ["Номенклатура_Key", "Количество"] },
    );
    const issues = tradeRequirements(s, ORG, {});
    expectHuman(issues);
    expect(has(issues, "/draft/Номенклатура_Key")).toBe(true);
    expect(has(issues, "/draft/Склад_Key")).toBe(true);
    expect(has(issues, "/draft/tables/Комплектующие")).toBe(true);
    const f = { ...ORG, Номенклатура_Key: G1, Количество: 1, Склад_Key: G1 };
    expect(tradeRequirements(s, f, { Комплектующие: [{ Номенклатура_Key: G2, Количество: 2 }] })).toEqual([]);
  });

  it("заявление о ввозе: нужно поступление-основание и строки", () => {
    const s = schema(
      "Document_ЗаявлениеОВвозеТоваровИУплатеКосвенныхНалогов",
      ["Организация_Key", "Контрагент_Key", "ДокументОснование_Key"],
      { Товары: ["Номенклатура_Key", "Количество", "ДокументОснование_Key"] },
    );
    const noBasis = tradeRequirements(s, ORG, { Товары: [{ Номенклатура_Key: G1, Количество: 5 }] });
    expectHuman(noBasis);
    expect(has(noBasis, "/draft/ДокументОснование_Key")).toBe(true);
    const f = { ...ORG, ДокументОснование_Key: G2 };
    expect(tradeRequirements(s, f, { Товары: [{ Номенклатура_Key: G1, Количество: 5 }] })).toEqual([]);
  });

  it("перемещение: склады и неравенство складов", () => {
    const s = schema(
      "Document_ПеремещениеТоваров",
      ["Организация_Key", "СкладОтправитель_Key", "СкладПолучатель_Key"],
      { Товары: ["Номенклатура_Key", "Количество"] },
    );
    const same = tradeRequirements(s, { ...ORG, СкладОтправитель_Key: G1, СкладПолучатель_Key: G1 }, GOODS1);
    expectHuman(same);
    expect(same.some((i) => i.code === "conflict" && i.path === "/draft/СкладПолучатель_Key")).toBe(true);
    const moved = { ...ORG, СкладОтправитель_Key: G1, СкладПолучатель_Key: G2 };
    expect(tradeRequirements(s, moved, GOODS1)).toEqual([]);
  });

  it("вопросы только к опубликованным полям", () => {
    const s = schema("Document_РеализацияТоваровУслуг", ["Организация_Key", "ДокументОснование"], {
      Товары: ["Номенклатура_Key", "Количество"],
    });
    const issues = tradeRequirements(s, ORG, {});
    expectHuman(issues);
    expect(issues.length).toBeGreaterThan(0);
    expect(has(issues, "/draft/Контрагент_Key")).toBe(false);
    expect(has(issues, "/draft/Склад_Key")).toBe(false);
  });
});
