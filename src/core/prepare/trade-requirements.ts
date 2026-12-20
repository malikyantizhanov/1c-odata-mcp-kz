import { EMPTY_GUID } from "../../odata/guid.js";
import type { DocumentFields, Issue } from "./document-fields.js";

/**
 * Смысловые требования товарных документов для создания через общую схему:
 * основание либо строки, запрет пустых строк и нулевого количества.
 * По метаданным конфигурации и правилам kz-flow (реализация услуг
 * допустима и с видом «Товары»; услуга поступления — строкой с
 * содержанием, только с суммой — без количества). Вопросы только
 * к опубликованным полям: нет биндинга — нет проверки.
 */

type Row = Record<string, unknown>;
const rowsOf = (v: unknown): Row[] =>
  Array.isArray(v) ? v.filter((r): r is Row => !!r && typeof r === "object" && !Array.isArray(r)) : [];
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const filled = (v: unknown): boolean => {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim() !== "" && v.trim() !== EMPTY_GUID;
  if (typeof v === "number" || typeof v === "boolean") return true;
  return Object.keys(v).length > 0;
};
/** Дробное допускается, ноль и мусор запрещены. */
const qtyOf = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  const n = Number(v.trim().replace(",", "."));
  return Number.isFinite(n) ? n : undefined;
};

const head = (s: DocumentFields, name: string) => s.header.find((b) => b.param.onec === name);
const column = (s: DocumentFields, t: string, name: string) =>
  s.tables.get(t)?.find((b) => b.param.onec === name);
const hasTable = (s: DocumentFields, t: string): boolean => s.tables.has(t);
const cellPath = (s: DocumentFields, t: string, i: number, name: string): string =>
  column(s, t, name)?.param.path.replace("/*/", `/${i}/`) ?? `/draft/tables/${t}/${i}/${name}`;
const req = (path: string, message: string): Issue => ({ path, code: "required", message });
const conflict = (path: string, message: string): Issue => ({ path, code: "conflict", message });

const TRADE_SETS = new Set([
  "Document_РеализацияТоваровУслуг",
  "Document_ПоступлениеТоваровУслуг",
  "Document_СчетНаОплатуПокупателю",
  "Document_СчетНаОплатуПоставщику",
  "Document_СчетНаОплатуПоставщика",
  "Document_ВозвратТоваровОтПокупателя",
  "Document_ВозвратТоваровПоставщику",
  "Document_СчетФактураВыданный",
  "Document_СчетФактураПолученный",
  "Document_СписаниеТоваров",
  "Document_Доверенность",
  "Document_КомплектацияНоменклатуры",
  "Document_ЗаявлениеОВвозеТоваровИУплатеКосвенныхНалогов",
  "Document_ПеремещениеТоваров",
  "Document_ОприходованиеТоваров",
]);

const LINE_TABLES = ["Товары", "Услуги", "ОС", "НМА", "Комплектующие"];
/** Поступление строит услугу только с суммой (количество подставится как 1). */
const SUM_ONLY_OK = new Set(["Document_ПоступлениеТоваровУслуг"]);
const isEmptyRow = (row: Row): boolean =>
  !Object.entries(row).some(([k, v]) => !["Ref_Key", "LineNumber", "DataVersion"].includes(k) && filled(v));

function checkRow(
  s: DocumentFields,
  set: string,
  table: string,
  row: Row,
  i: number,
  issues: Issue[],
): boolean {
  const n = i + 1;
  const service = table === "Услуги";
  const named = set === "Document_Доверенность" && table === "Товары";
  const asset = table === "ОС" || table === "НМА";
  const id =
    table === "ОС"
      ? "ОсновноеСредство_Key"
      : table === "НМА"
        ? "НематериальныйАктив_Key"
        : named
          ? "НаименованиеТовара"
          : "Номенклатура_Key";
  const what = named ? "наименование" : asset ? "объект" : "номенклатуру";
  const at = (col: string): string => cellPath(s, table, i, col);
  const bad = (col: string, message: string, code = "required"): false => {
    issues.push(code === "range" ? { path: at(col), code, message } : req(at(col), message));
    return false;
  };
  if (isEmptyRow(row)) {
    const anchor = (service ? ["Содержание", id] : [id])
      .concat("Количество")
      .find((c) => column(s, table, c));
    issues.push(
      req(
        anchor ? at(anchor) : `/draft/tables/${table}/${i}`,
        `Строка ${n}: пустая — заполните её или удалите.`,
      ),
    );
    return false;
  }
  let ok = true;
  if (service) {
    if (
      (column(s, table, id) || column(s, table, "Содержание")) &&
      !filled(row[id]) &&
      !filled(row["Содержание"])
    )
      ok =
        bad(
          column(s, table, "Содержание") ? "Содержание" : id,
          `Строка ${n}: укажите услугу — номенклатуру или содержание.`,
        ) && ok;
  } else if (column(s, table, id) && !filled(row[id])) {
    ok = bad(id, `Строка ${n}: укажите ${what}.`) && ok;
  }
  if (column(s, table, "Количество")) {
    const qty = qtyOf(row["Количество"]);
    if (qty === undefined && !filled(row["Количество"])) {
      const sumOnly = service && SUM_ONLY_OK.has(set) && column(s, table, "Сумма") && filled(row["Сумма"]);
      if (!sumOnly) ok = bad("Количество", `Строка ${n}: укажите количество больше нуля.`) && ok;
    } else if (qty === undefined || qty <= 0) {
      ok = bad("Количество", `Строка ${n}: количество должно быть больше нуля.`, "range") && ok;
    }
  }
  return ok;
}

/** Основание: шапка (составное поле или ссылка) либо строки таблицы оснований. */
const basisOf = (s: DocumentFields, fields: Row, tables: Record<string, unknown>): boolean => {
  const header = head(s, "ДокументОснование") ?? head(s, "ДокументОснование_Key");
  return (
    (!!header && filled(fields[header.param.onec])) ||
    (hasTable(s, "ДокументыОснования") &&
      rowsOf(tables["ДокументыОснования"]).some((r) => filled(r["ДокументОснование"])))
  );
};

/** [поле шапки, текст вопроса, пропускать при основании]. */
type HeadRule = [string, string, boolean];
const CP: HeadRule = ["Контрагент_Key", "Укажите контрагента.", false];
const CP_BASIS: HeadRule = ["Контрагент_Key", "Укажите контрагента.", true];
const SKL: HeadRule = ["Склад_Key", "Укажите склад.", false];
const SKL_BASIS: HeadRule = ["Склад_Key", "Укажите склад.", true];
// prettier-ignore
const HEAD_RULES: Record<string, { head: HeadRule[]; basisMention: boolean }> = {
  Document_СчетНаОплатуПокупателю: { head: [CP], basisMention: false },
  Document_СчетНаОплатуПоставщика: { head:[CP], basisMention:false },
  Document_СчетНаОплатуПоставщику: { head: [CP], basisMention: false },
  Document_ВозвратТоваровОтПокупателя: { head: [CP_BASIS], basisMention: true },
  Document_ВозвратТоваровПоставщику: { head: [CP_BASIS], basisMention: true },
  Document_СчетФактураПолученный: { head: [], basisMention: false },
  Document_СписаниеТоваров: { head: [SKL_BASIS], basisMention: true },
  Document_Доверенность: { head: [["ФизЛицо_Key", "Укажите, кому выдана доверенность.", false], CP_BASIS], basisMention: true },
  Document_ОприходованиеТоваров: { head: [SKL], basisMention: false },
};

export function tradeRequirements(
  schema: DocumentFields,
  fields: Record<string, unknown>,
  tables: Record<string, unknown>,
): Issue[] {
  if (schema.action !== "create" || schema.unknown) return [];
  if (!TRADE_SETS.has(schema.entitySet)) return [];
  const issues: Issue[] = [];
  const set = schema.entitySet;

  let lines = 0;
  for (const table of LINE_TABLES) {
    if (!hasTable(schema, table)) continue;
    rowsOf(tables[table]).forEach((row, i) => {
      if (checkRow(schema, set, table, row, i, issues)) lines += 1;
    });
  }
  const basis = basisOf(schema, fields, tables);
  const basisField = head(schema, "ДокументОснование") ?? head(schema, "ДокументОснование_Key");
  const anchorTable = LINE_TABLES.find((t) => hasTable(schema, t)) ?? "Товары";
  const needAnchor = (basisMention: boolean, message = ""): void => {
    if (lines > 0 || basis) return;
    issues.push(
      req(
        `/draft/tables/${anchorTable}`,
        message || (basisMention ? "Добавьте строки или укажите документ-основание." : "Добавьте строки."),
      ),
    );
  };
  const needHead = (name: string, message: string, basisSkips: boolean): void => {
    if (basisSkips && basis) return;
    const binding = head(schema, name);
    if (!binding || filled(fields[binding.param.onec])) return;
    issues.push(req(binding.param.path, message));
  };

  switch (set) {
    case "Document_РеализацияТоваровУслуг":
    case "Document_ПоступлениеТоваровУслуг": {
      needAnchor(true);
      if (!basis) {
        needHead("Контрагент_Key", "Укажите контрагента.", false);
        if (rowsOf(tables["Товары"] ?? []).some((row) => !isEmptyRow(row)))
          needHead("Склад_Key", "Укажите склад.", false);
      }
      return issues;
    }
    case "Document_СчетФактураВыданный": {
      const main = head(schema, "ОсновнойСчетФактура_Key");
      if (!basis && !(main && filled(fields[main.param.onec])))
        issues.push(req(basisField?.param.path ?? "/draft/ДокументОснование", "Укажите документ-основание."));
      if (lines === 0) issues.push(req(`/draft/tables/${anchorTable}`, "Добавьте строки."));
      return issues;
    }
    case "Document_КомплектацияНоменклатуры": {
      needHead("Номенклатура_Key", "Укажите, что комплектуете.", false);
      const qtyBinding = head(schema, "Количество");
      const qty = qtyBinding ? qtyOf(fields[qtyBinding.param.onec]) : undefined;
      if (qtyBinding && (qty === undefined || qty <= 0))
        issues.push(req(qtyBinding.param.path, "Укажите количество комплекта больше нуля."));
      needHead("Склад_Key", "Укажите склад.", false);
      if (hasTable(schema, "Комплектующие") && lines === 0)
        issues.push(req("/draft/tables/Комплектующие", "Добавьте комплектующие."));
      return issues;
    }
    case "Document_ЗаявлениеОВвозеТоваровИУплатеКосвенныхНалогов": {
      const rowBasis = ["Товары", "ОС"].some(
        (t) => hasTable(schema, t) && rowsOf(tables[t]).some((r) => filled(r["ДокументОснование_Key"])),
      );
      if (!basis && !rowBasis)
        issues.push(
          req(basisField?.param.path ?? "/draft/ДокументОснование_Key", "Укажите поступление-основание."),
        );
      needAnchor(false, "Добавьте строки.");
      return issues;
    }
    case "Document_ПеремещениеТоваров": {
      needHead("СкладОтправитель_Key", "Укажите склад-отправитель.", false);
      needHead("СкладПолучатель_Key", "Укажите склад-получатель.", false);
      const from = head(schema, "СкладОтправитель_Key");
      const to = head(schema, "СкладПолучатель_Key");
      if (
        from &&
        to &&
        filled(fields[from.param.onec]) &&
        str(fields[from.param.onec]).trim() === str(fields[to.param.onec]).trim()
      )
        issues.push(conflict(to.param.path, "Склады совпадают — укажите разные склады."));
      needAnchor(false);
      return issues;
    }
    default: {
      const rule = HEAD_RULES[set] ?? { head: [], basisMention: false };
      needAnchor(rule.basisMention);
      for (const [name, message, basisSkips] of rule.head) needHead(name, message, basisSkips);
      return issues;
    }
  }
}
