import type { Connection } from "../../context.js";
import { guidValue, EMPTY_GUID, sameRef } from "../../odata/guid.js";
import { and, cmp, odataGuid, or } from "../../odata/query.js";
import { keyOf } from "../normalize-workflow.js";
import type { Issue } from "./document-fields.js";
import type { Lookups } from "./lookups.js";
import { liveRowOk } from "./candidates.js";

/**
 * Точная проекция естественных имён кадровых документов (только чтение, prepare).
 *
 * Фактическая семантика OData для Document_КомандировкиОрганизаций:
 * - СтранаНазначения (Edm.String) — место назначения: населённый пункт и/или страна, текстом.
 *   Город сюда; в «Организацию назначения» город неверен.
 * - ОрганизацияНазначения (Edm.String) — только ПРИНИМАЮЩАЯ организация, текстом.
 * - РаботникиОрганизации[]: Сотрудник_Key (Edm.Guid → Catalog_СотрудникиОрганизаций),
 *   ФизЛицо_Key (Edm.Guid → Catalog_ФизическиеЛица), ДатаНачала/ДатаОкончания (Edm.DateTime),
 *   Цель (Edm.String).
 *
 * Сопоставление — только точное (нормализация регистра/«ё»/пробелов), без нечёткого
 * автовыбора. Неоднозначность и пропуски — явные вопросы на уточнение, а не молчаливые
 * подстановки. Пишутся только реально опубликованные в этой базе колонки.
 */

type Row = Record<string, unknown>;

export const HR_TRIP_SET = "Document_КомандировкиОрганизаций";
export const HR_TRANSFER_SET = "Document_КадровоеПеремещениеОрганизаций";
export const HR_DISMISSAL_SET = "Document_УвольнениеИзОрганизаций";
export const HR_ROW_TABLE = "РаботникиОрганизации";

/** Наборы, для которых действует проекция строк «Работники организации». */
export const HR_ROW_SETS: ReadonlySet<string> = new Set([HR_TRIP_SET, HR_TRANSFER_SET, HR_DISMISSAL_SET]);

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const isEmpty = (v: unknown): boolean => {
  if (v === undefined || v === null || v === "") return false;
  if (typeof v !== "string") return true;
  const t = v.trim();
  return t === "" || t.toLowerCase() === EMPTY_GUID || t.startsWith("0001-01-01");
};
const emptyCell = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === "string" && isEmpty(v));

const sameText = (a: unknown, b: unknown): boolean => {
  if (guidValue(text(a)) && guidValue(text(b))) return guidValue(text(a)) === guidValue(text(b));
  return text(a) === text(b);
};

/** Каноническая колонка → точные принимаемые имена (сравниваются через keyOf, без нечёткости). */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  Сотрудник_Key: ["employee", "сотрудник"],
  ФизЛицо_Key: ["физлицо", "физическоелицо", "person", "individual", "физлицо_key", "физическоелицо_key"],
  ДатаНачала: ["startdate", "from", "датаначала", "начало"],
  ДатаОкончания: ["enddate", "to", "датаокончания", "окончание"],
  ДатаУвольнения: ["dismissaldate", "датаувольнения"],
  Цель: ["цель", "целькомандировки", "purpose"],
  СтранаНазначения: ["destination", "местеназначения", "местоназначения", "странаназначения"],
  ОрганизацияНазначения: ["организацияназначения", "принимающаяорганизация", "hostorganization", "hostorg"],
};

const CANONICAL = new Set(Object.keys(SYNONYMS));

/** Найти в строке ключ, точно соответствующий канонической колонке (или самой себе). */
function findKey(row: Row, canonical: string): string | undefined {
  if (Object.hasOwn(row, canonical)) return canonical;
  const wanted = new Set((SYNONYMS[canonical] ?? []).map(keyOf));
  return Object.keys(row).find((k) => wanted.has(keyOf(k)));
}

export interface HrPublished {
  header: Set<string>;
  tables: Map<string, Set<string>>;
}

const issue = (path: string, code: string, message: string, expected?: string): Issue =>
  expected === undefined ? { path, code, message } : { path, code, message, expected };

const rowLabelOf = (_published: HrPublished, column: string): string =>
  column === "Сотрудник_Key"
    ? "сотрудника"
    : column === "ФизЛицо_Key"
      ? "физическое лицо"
      : column === "ДатаНачала"
        ? "дату начала"
        : column === "ДатаОкончания"
          ? "дату окончания"
          : column === "ДатаУвольнения"
            ? "дату увольнения"
            : column === "Цель"
              ? "цель"
              : `поле «${column}»`;

const rowsOf = (draft: Row, table: string): Row[] => {
  const direct = draft[table];
  const nested = (draft.tables as Row | undefined)?.[table];
  const v = Array.isArray(direct) ? direct : nested;
  if (!Array.isArray(v)) return [];
  return v.filter((r): r is Row => !!r && typeof r === "object" && !Array.isArray(r));
};

/**
 * Спроецировать естественные имена в канонические реквизиты 1С.
 * Не затирает существующие строки, не разносит одно значение молча по нескольким людям,
 * явные конфликты возвращает вопросами, а не выбором за бухгалтера.
 */
export function projectHrDraft(
  draft: Row,
  published: HrPublished,
  entitySet: string,
): { draft: Row; issues: Issue[] } {
  if (!HR_ROW_SETS.has(entitySet)) return { draft, issues: [] };
  const issues: Issue[] = [];
  const out: Row = { ...draft };

  // Сводный вид верха (header/fields/attributes + корень), массивы — отдельно.
  const merged: Row = {
    ...rowOf(draft.header),
    ...rowOf(draft.fields),
    ...rowOf(draft.attributes),
    ...out,
  };

  const takeScalar = (canonical: string): { key?: string; value?: unknown } => {
    if (Object.hasOwn(merged, canonical) && !Array.isArray(merged[canonical]))
      return { key: canonical, value: merged[canonical] };
    const hit = findKey(merged, canonical);
    if (hit === undefined || hit === canonical) return {};
    if (Array.isArray(merged[hit])) return {};
    return { key: hit, value: merged[hit] };
  };

  // Два разных написания одной колонки с разными значениями — конфликт, не автовыбор.
  for (const canonical of CANONICAL) {
    const keys = Object.keys(merged).filter(
      (k) =>
        !Array.isArray(merged[k]) &&
        (k === canonical || (SYNONYMS[canonical] ?? []).some((s) => keyOf(s) === keyOf(k))),
    );
    const distinct = [...new Set(keys.map((k) => JSON.stringify(merged[k])))];
    if (keys.length > 1 && distinct.length > 1) {
      issues.push(
        issue(
          `/draft/${keys[0]}`,
          "conflict",
          `Поле указано дважды по-разному («${keys.join("» и «")}»). Оставьте одно значение.`,
        ),
      );
    }
  }
  if (issues.some((i) => i.code === "conflict")) return { draft: out, issues };

  const table = published.tables.has(HR_ROW_TABLE) ? HR_ROW_TABLE : undefined;
  const rowCols = table ? (published.tables.get(table) ?? new Set<string>()) : new Set<string>();

  const scalarOf = (canonical: string): unknown => takeScalar(canonical).value;
  // Убрать поглощённый синоним из верха, чтобы checkDraft не жаловался на unknown_field.
  // Каноническое имя тоже убираем, когда оно не является реквизитом шапки этой базы.
  const consumeKey = (canonical: string, dropCanonical = false): void => {
    const { key } = takeScalar(canonical);
    if (key && (key !== canonical || dropCanonical)) {
      if (key === canonical && published.header.has(canonical)) return;
      delete out[key];
      for (const group of ["header", "fields", "attributes"]) {
        const fields = rowOf(out[group]);
        if (Object.hasOwn(fields, key)) {
          const copy = { ...fields };
          delete copy[key];
          out[group] = copy;
        }
      }
    }
  };
  const dropRowScalar = (canonical: string): void => consumeKey(canonical, !published.header.has(canonical));

  // Шапка командировки: место — только в СтранаНазначения, принимающая сторона — только явно.
  if (entitySet === HR_TRIP_SET) {
    for (const canonical of ["СтранаНазначения", "ОрганизацияНазначения"] as const) {
      if (!published.header.has(canonical)) continue;
      const value = scalarOf(canonical);
      if (value === undefined || (typeof value === "string" && value.trim() === "")) continue;
      if (typeof value !== "string") {
        issues.push(
          issue(
            `/draft/${canonical}`,
            "invalid_type",
            `Укажите ${canonical === "СтранаНазначения" ? "место назначения" : "принимающую организацию"} текстом.`,
          ),
        );
        continue;
      }
      if (!emptyCell(out[canonical]) && !sameText(out[canonical], value)) {
        issues.push(
          issue(
            `/draft/${canonical}`,
            "conflict",
            `Поле «${canonical}» указано дважды по-разному. Оставьте одно значение.`,
          ),
        );
        continue;
      }
      out[canonical] = value;
      consumeKey(canonical);
    }
  }

  // Строки: какие колонки реально опубликованы — только в них и пишем.
  const rowTargets = [
    "Сотрудник_Key",
    "ФизЛицо_Key",
    "ДатаНачала",
    "ДатаОкончания",
    "ДатаУвольнения",
    "Цель",
  ].filter((c) => rowCols.has(c));
  const scalars = new Map<string, unknown>();
  for (const c of rowTargets) {
    const v = scalarOf(c);
    if (v !== undefined && !(typeof v === "string" && v.trim() === "" && c !== "Цель")) scalars.set(c, v);
    else if (v !== undefined && c === "Цель" && typeof v === "string" && v.trim() !== "") scalars.set(c, v);
  }

  /**
   * Каноническое представление строк — массив на верхнем уровне черновика (`out[table]`),
   * его ждут тесты и checkDraft. Вложенный контейнер `tables` только читается на входе
   * (rowsOf) ради совместимости, но никогда не пишется: две копии неизбежно расходились бы.
   * Пришедший вложенный вид затираем, чтобы строка не двоилась.
   */
  const syncTables = (table: string, next: Row[]): void => {
    out[table] = next;
    const nested = out.tables as Row | undefined;
    if (nested && typeof nested === "object" && !Array.isArray(nested) && Array.isArray(nested[table])) {
      const copy = { ...nested };
      delete copy[table];
      if (Object.keys(copy).length) out.tables = copy;
      else delete out.tables;
    }
  };

  const rows = table ? rowsOf(out, table) : [];
  if (table && rows.length === 0 && scalars.size > 0) {
    const single: Row = {};
    for (const [c, v] of scalars) single[c] = v;
    syncTables(table, [single]);
    for (const c of scalars.keys()) dropRowScalar(c);
    return { draft: out, issues };
  }

  if (table && rows.length === 1) {
    const row = { ...rows[0]! };
    for (const [c, v] of scalars) {
      if (emptyCell(row[c])) {
        row[c] = v;
        dropRowScalar(c);
      } else if (!sameText(row[c], v)) {
        issues.push(
          issue(
            `/draft/tables/${table}/0/${c}`,
            "conflict",
            `В строке 1 указано и «${rowLabelOf(published, c)}» из строки, и отдельное значение — оставьте одно.`,
          ),
        );
      } else dropRowScalar(c);
    }
    syncTables(table, [row]);
    return { draft: out, issues };
  }

  if (table && rows.length > 1) {
    // Одно значение на нескольких людей молча не разносим — просим указать построчно.
    for (const [c, v] of scalars) {
      const missing = rows.filter((r) => emptyCell(r[c]));
      const present = rows.filter((r) => !emptyCell(r[c]));
      if (missing.length === 0) {
        if (present.every((r) => sameText(r[c], v))) dropRowScalar(c);
        else
          issues.push(
            issue(
              `/draft/tables/${table}`,
              "conflict",
              `Отдельное значение и строки различаются в «${rowLabelOf(published, c)}». Укажите значение в каждой строке.`,
            ),
          );
        continue;
      }
      if (present.length > 0 && !present.every((r) => sameText(r[c], v))) {
        issues.push(
          issue(
            `/draft/tables/${table}`,
            "conflict",
            `Отдельное значение и строки различаются в «${rowLabelOf(published, c)}». Укажите значение в каждой строке.`,
          ),
        );
        continue;
      }
      issues.push(
        issue(
          `/draft/tables/${table}`,
          "ambiguous",
          `Одно значение «${rowLabelOf(published, c)}» на ${rows.length} строк не разношу. Укажите его в каждой строке «Работники организации».`,
        ),
      );
    }
    return { draft: out, issues };
  }
  return { draft: out, issues };
}

const rowOf = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});

// Это ссылки на два разных справочника. Синонимы одного не определяют другой.
const personRef = (row: Row) =>
  guidValue(row["ФизЛицо_Key"] ?? row["Физлицо_Key"] ?? row["ФизическоеЛицо_Key"]);

/**
 * Строго согласованная пара физлицо/сотрудник при единственном подтверждённом совпадении.
 * Только чтение: карточки справочников, фильтры по удалённым и чужой организации.
 * Не найдено / неоднозначно / конфликт — без подстановки (вопрос задаст общий цикл).
 */
export async function completeHrRowPair(
  conn: Connection,
  lookup: Lookups,
  opts: {
    employeeSet: string | undefined;
    individualSet: string | undefined;
    org: string | undefined;
    row: Row;
    publishedRowCols: Set<string>;
    publishedEmployeeCols: Set<string>;
  },
): Promise<{ issues: Issue[]; changed: boolean }> {
  const issues: Issue[] = [];
  const { employeeSet, individualSet, org, row, publishedRowCols, publishedEmployeeCols } = opts;
  const empCol = ["Сотрудник_Key"].find((c) => publishedRowCols.has(c));
  const fizCol = ["ФизЛицо_Key", "Физлицо_Key"].find((c) => publishedRowCols.has(c));
  if (!empCol || !fizCol) return { issues, changed: false };

  const emp = guidValue(row[empCol]);
  const fiz = personRef(row);
  if (emp && fiz) {
    // Оба указаны: сверяем пару по карточке сотрудника, молча не перезаписываем.
    if (!employeeSet || !publishedEmployeeCols.size) return { issues, changed: false };
    const card = await readCard(conn, employeeSet, emp).catch(() => undefined);
    if (!card || card.DeletionMark === true || card.IsFolder === true) return { issues, changed: false };
    if (org && card["Организация_Key"] !== undefined && !sameRef(card["Организация_Key"], org)) {
      issues.push(
        issue(
          `/draft/${empCol}`,
          "conflict",
          "Сотрудник оформлен в другой организации. Укажите сотрудника этой организации.",
        ),
      );
      return { issues, changed: false };
    }
    const cardFiz = fizRefOf(card);
    if (cardFiz && cardFiz !== fiz) {
      issues.push(
        issue(
          `/draft/${fizCol}`,
          "conflict",
          "Сотрудник и физическое лицо из разных пар: карточка сотрудника указывает на другое физлицо. Уточните обе ссылки.",
        ),
      );
    }
    return { issues, changed: false };
  }

  if (emp && !fiz && employeeSet && publishedEmployeeCols.size) {
    const card = await readCard(conn, employeeSet, emp).catch(() => undefined);
    if (!card) return { issues, changed: false };
    if (card.DeletionMark === true || card.IsFolder === true || (card as Row)["ЭтоГруппа"] === true)
      return { issues, changed: false };
    if (org && card["Организация_Key"] !== undefined && !sameRef(card["Организация_Key"], org)) {
      issues.push(
        issue(
          `/draft/${empCol}`,
          "conflict",
          "Сотрудник оформлен в другой организации. Укажите сотрудника этой организации.",
        ),
      );
      return { issues, changed: false };
    }
    const cardFiz = fizRefOf(card);
    if (!cardFiz || !individualSet) return { issues, changed: false };
    const person = await readCard(conn, individualSet, cardFiz).catch(() => undefined);
    if (!person || person.DeletionMark === true) return { issues, changed: false };
    row[fizCol] = cardFiz;
    const name = text(person.Description);
    if (name && lookup) lookup.remember("/draft/" + fizCol, [{ guid: cardFiz, name, score: 1 }]);
    return { issues, changed: true };
  }

  if (fiz && !emp && employeeSet) {
    const fizFilter = orEqFiz(publishedEmployeeCols, fiz);
    if (!fizFilter) return { issues, changed: false };
    const filter = and(
      "DeletionMark eq false",
      fizFilter,
      org && publishedEmployeeCols.has("Организация_Key")
        ? cmp("Организация_Key", "eq", odataGuid(org))
        : undefined,
    );
    if (!filter) return { issues, changed: false };
    const found = await conn.client
      .getCollection(`${employeeSet}?$filter=${encodeURIComponent(filter)}&$top=3&$format=json`)
      .then((r) => (Array.isArray((r as { value?: unknown }).value) ? (r as { value: Row[] }).value : []))
      .catch(() => undefined);
    if (!found) return { issues, changed: false };
    const live = found.filter(liveRowOk);
    if (live.length !== 1) return { issues, changed: false };
    const only = live[0]!;
    if (org && only["Организация_Key"] !== undefined && !sameRef(only["Организация_Key"], org))
      return { issues, changed: false };
    const onlyGuid = guidValue(only.Ref_Key);
    if (!onlyGuid) return { issues, changed: false };
    row[empCol] = onlyGuid;
    const name = text(only.Description);
    if (name && lookup) lookup.remember("/draft/" + empCol, [{ guid: onlyGuid, name, score: 1 }]);
    return { issues, changed: true };
  }
  return { issues, changed: false };
}

const fizRefOf = (card: Row): string | undefined =>
  guidValue(card["Физлицо_Key"] ?? card["ФизическоеЛицо_Key"] ?? card["ФизЛицо"]) ?? undefined;

const orEqFiz = (published: Set<string>, fiz: string): string | undefined => {
  const cols = ["Физлицо_Key", "ФизическоеЛицо_Key", "ФизЛицо"].filter((c) => published.has(c));
  if (!cols.length) return undefined;
  return or(...cols.map((c) => cmp(c, "eq", odataGuid(fiz))));
};

async function readCard(conn: Connection, set: string, ref: string): Promise<Row | undefined> {
  const row = await conn.client.getEntity<Row>(`${set}(guid'${ref}')?$format=json`);
  return row && typeof row === "object" ? row : undefined;
}
