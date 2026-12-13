import { sameRef } from "../odata/guid.js";
import { z } from "zod";
import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import { fetchMatches } from "../odata/pagination.js";
import { and, buildQuery, cmp, odataGuid, or, withTextFilter } from "../odata/query.js";
import type { ODataEntity } from "../types/odata.js";

export const sntAnswers = z
  .record(z.string(), z.string().trim().min(1).max(1024))
  .optional()
  .describe("Ответы бухгалтера по id полей из questions. Пустой словарь запрашивает форму уточнения.");
type Option = { id: string; label: string };
type Field = { id: string; question: string; options: Option[]; allow_custom: true };

export class SntQuestions extends InputError {
  constructor(
    readonly questions: Field[],
    note: string,
  ) {
    super([note, ...questions.map((q) => q.question)].filter(Boolean).join(" "));
  }
}

export class SntForm {
  private fields: Field[] = [];
  readonly warnings: string[] = [];
  constructor(readonly answers: Record<string, string> = {}) {}
  field(
    key: string,
    label: string,
    choices: string[] | Option[] = [],
    validate?: (s: string) => boolean,
  ): string {
    const id = "snt." + key;
    const options = choices.map((c) => (typeof c === "string" ? { id: c, label: c } : c));
    const text = this.answers[id]?.trim() ?? "";
    const matches = options.filter((o) =>
      [o.id, o.label].some((s) => s.toLowerCase() === text.toLowerCase()),
    );
    const value = matches.length === 1 ? matches[0]!.id : text;
    if (value && (validate ? validate(value) : !options.length || options.some((o) => o.id === value)))
      return value;
    this.fields.push({
      id,
      question: label + (text ? " Проверьте введённое значение." : ""),
      options,
      allow_custom: true,
    });
    return "";
  }
  check(note = "") {
    if (this.fields.length) throw new SntQuestions(this.fields, note);
  }
}

export function lineOrigin(form: SntForm | undefined, key: string, label: string, fallback?: string) {
  const choices = ["1", "2", "3", "4", "5", "6"];
  if (!form?.answers["snt." + key] && fallback && choices.includes(fallback)) return fallback;
  return form?.field(key, label + "Какой признак происхождения?", choices) ?? "";
}

export function lineTariff(
  form: SntForm | undefined,
  key: string,
  label: string,
  known: string,
  history: string[] = [],
) {
  const valid = (value: string) => /^\d{10}$/.test(value);
  if (!form?.answers["snt." + key] && valid(known)) return known;
  if (!form) throw new InputError(label + "Уточните код ТН ВЭД (10 цифр).");
  const choices = [...new Set([known, ...history].filter(valid))];
  const value = form.field(key, label + "Какой код ТН ВЭД (10 цифр)?", choices, valid);
  if (value && known && value !== known)
    form.warnings.push(label + "ТН ВЭД по уточнению бухгалтера " + value + ", в 1С " + known + ".");
  return value;
}

export const seriesOptions = ["Короткое число", "С ведущими нулями"];
export function seriesExample(style: string) {
  return { Number: "00001", НомерСНТ: style === seriesOptions[1] ? "00001" : "1" };
}

export async function catalogField(
  conn: Connection,
  form: SntForm,
  set: string,
  key: string,
  label: string,
  eligible: (row: ODataEntity) => boolean = () => true,
  autoSingle = false,
  scope?: string,
  proposed = "",
  whenEmpty?: () => void,
) {
  const text = (form.answers["snt." + key] ?? proposed).trim();
  const searchFields = [
    "Code",
    "Description",
    ...(set === "Catalog_Номенклатура"
      ? ["Артикул"]
      : set === "Catalog_ДоговорыКонтрагентов"
        ? ["НомерДоговора"]
        : []),
  ];
  const published = (await conn.available()).has(set);
  if (!published)
    throw new InputError(
      "Справочник " +
        set.replace("Catalog_", "") +
        " не опубликован. Для выбора значения нужна карточка из 1С.",
    );
  const selectable = (r: ODataEntity) => !r.DeletionMark && !r.IsFolder && eligible(r);
  const byRef = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(text);
  const lower = text.toLowerCase();
  const matches = (r: ODataEntity) =>
    byRef
      ? sameRef(r.Ref_Key, text)
      : searchFields.some(
          (field) =>
            String(r[field] ?? "")
              .trim()
              .toLowerCase() === lower,
        );
  // Подстрока в артикуле или номере может дать много соседних значений.
  // Ограничиваем варианты для формы только после точного отбора.
  const suggestions = async () =>
    (await conn.client.getCollection(set + buildQuery({ filter: scope, top: 51 }))).value;
  let rows: ODataEntity[];
  if (text) {
    const exact = await withTextFilter((term) => {
      const keyFilter = byRef
        ? cmp("Ref_Key", "eq", odataGuid(text))
        : or(...searchFields.map((field) => term(field, text)));
      return fetchMatches(
        conn.client,
        set,
        { filter: and(scope, keyFilter) },
        51,
        (r) => selectable(r) && matches(r),
      );
    });
    if (exact.length === 1) return exact[0];
    rows = exact.length ? exact.slice(0, 51) : (await suggestions()).filter(selectable);
  } else if (autoSingle && scope) {
    rows = (await fetchMatches(conn.client, set, { filter: scope }, 51, selectable)).slice(0, 51);
    if (rows.length === 1) return rows[0];
  } else {
    const page = await suggestions();
    rows = page.filter(selectable);
    if (autoSingle && rows.length === 1 && page.length < 51) return rows[0];
  }
  if (!rows.length && whenEmpty) {
    whenEmpty();
    return undefined;
  }
  const optionLabel = (row: ODataEntity) => {
    if (set === "Catalog_ДоговорыКонтрагентов" && row.НомерДоговора) {
      const date = String(row.ДатаДоговора || "").slice(0, 10);
      return [row.Description, "№ " + row.НомерДоговора, date && !date.startsWith("0001") ? "от " + date : ""]
        .filter(Boolean)
        .join(" ");
    }
    return String(row.Description || row.Code || row.Ref_Key);
  };
  const options = rows.map((r) => ({
    id: String(r.Ref_Key),
    label:
      optionLabel(r) +
      (rows.some((other) => other !== r && optionLabel(other) === optionLabel(r))
        ? " · " + (r.Code || r.Ref_Key)
        : ""),
  }));
  const selected = form.field(key, label, options, (value) => options.some((o) => o.id === value));
  return rows.find((r) => sameRef(r.Ref_Key, selected));
}
