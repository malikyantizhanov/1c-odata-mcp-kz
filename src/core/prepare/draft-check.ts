import { numeric } from "../../odata/decimal-input.js";
import { isPaymentHistorySet } from "../payment-context.js";
import { guidValue, EMPTY_GUID } from "../../odata/guid.js";
import { minorUnits } from "../../odata/document-totals.js";
import { aliasFor, keyOf } from "../normalize-workflow.js";
import { SERVICE_WRITE } from "../mapping.js";
import { textOf } from "./lookups.js";
import {
  bindingFor,
  obj,
  pointer,
  type DocumentFields,
  type Issue,
  type Param,
  type Row,
} from "./document-fields.js";
import { validateTypedValue, type TypedField } from "./typed-fields.js";

type Binding = DocumentFields["header"][number];
const empty = (v: unknown) => v === null || v === "" || v === undefined;
const record = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const date = /^\d{4}-\d{2}-\d{2}$/;
const cashFields = new Set([
  "СуммаДокумента",
  "СуммаОперации",
  "СуммаПлатежа",
  "СуммаВзаиморасчетов",
  "СуммаНДС",
  "СуммаНДСДокумента",
  "Сумма",
  "СуммаКомиссии",
]);
const forbidden = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "confirm",
  "operationId",
  "writeWith",
  "deleted",
  "posted",
  "id",
  "DataVersion",
]);
const knownContainers = ["fields", "attributes", "header"];
const specialInputs = new Set(["sampleRef", "prepareAnotherPayment"]);
function issue(path: string, code: string, message: string, expected?: string): Issue {
  return { path, code, message, ...(expected ? { expected } : {}) };
}
function calendar(value: unknown) {
  if (typeof value !== "string" || !date.test(value)) return false;
  const d = new Date(value + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().startsWith(value + "T");
}
function cast(
  param: Param,
  field: TypedField | undefined,
  value: unknown,
  path: string,
): { value: unknown; error?: Issue } {
  const reject = (text: string, code = "invalid_type") => ({
    value,
    error: issue(path, code, text, param.edm ?? param.kind),
  });
  const title = "«" + param.label + "»";
  if (empty(value)) {
    if (param.required || field?.nullable === false)
      return reject("Заполните поле " + title + ".", "required");
    return { value };
  }
  if (param.kind === "month" && (typeof value !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)))
    return reject("Укажите расчётный месяц в формате ГГГГ-ММ.", "invalid_period");
  if (param.kind === "enum") {
    const found = typeof value === "string" && param.allowedValues?.find((v) => keyOf(v) === keyOf(value));
    if (!found)
      return reject(
        "Выберите одно из допустимых значений поля " + title + " для этой базы.",
        "invalid_choice",
      );
    return { value: found };
  }
  if (param.kind === "reference" || param.kind === "composite") {
    // Labels can enter the resolver but never become an unverified GUID.
    if (!((typeof value === "string" || record(value)) && textOf(value)))
      return reject("Для " + title + " нужна ссылка или точные данные для поиска.");
    if (guidValue(textOf(value)) === EMPTY_GUID)
      return reject("Ссылка в поле " + title + " пуста. Укажите действующий объект.");
    return { value };
  }
  if (param.kind === "array")
    return Array.isArray(value) ? { value } : reject("Нужен список для " + title + ".");
  if (param.kind === "object")
    return record(value) ? { value } : reject("Укажите набор полей для " + title + ".");
  let normalized: unknown = value;
  if (["number", "decimal", "double", "integer"].includes(param.kind)) {
    const n = numeric(value);
    if (n === undefined || (param.kind === "integer" && !Number.isSafeInteger(n)))
      return reject(
        "Передайте " +
          (param.kind === "integer" ? "целое число" : "точное числовое значение") +
          " для " +
          title +
          ".",
      );
    if (
      (param.minimum !== undefined && n < param.minimum) ||
      (param.maximum !== undefined && n > param.maximum) ||
      (param.exclusiveMinimum !== undefined && n <= param.exclusiveMinimum)
    )
      return reject("Проверьте допустимый диапазон поля " + title + ".", "range");
    if (cashFields.has(param.onec) && param.scale === undefined && minorUnits(n) === undefined)
      return reject("Укажите сумму с точностью до сотых. Автоматическое округление отключено.", "scale");
    normalized = n;
  } else if (param.kind === "boolean") {
    if (typeof value !== "boolean") return reject("В поле " + title + " передайте true или false.");
  } else if (param.kind === "date") {
    if (!calendar(value) && (!field || field.kind !== "datetime" || !String(value).includes("T")))
      return reject("Проверьте календарную дату для " + title + ".", "invalid_date");
  } else if (param.kind === "string" && typeof value !== "string")
    return reject("Передайте текст для " + title + ". Коды и номера нужно сохранять с ведущими нулями.");
  if (typeof normalized === "string") {
    const n = [...normalized].length;
    if (
      (param.maxLength !== undefined && n > param.maxLength) ||
      (param.minLength !== undefined && n < param.minLength)
    )
      return reject("Проверьте длину текста в " + title + ".", "length");
    if (
      (param.onec === "КодНазначенияПлатежа" || param.input === "paymentCode") &&
      !/^\d{3}$/.test(normalized)
    )
      return reject("КНП должен содержать ровно три цифры, включая начальные нули.", "invalid_code");
  }
  if (field && field.type && field.kind !== "unknown") {
    const result = validateTypedValue(
      field,
      field.kind === "decimal" && typeof value === "string" ? value : normalized,
    );
    if (!result.ok) return reject(result.reason);
  }
  return { value: normalized };
}

export function checkDraft(schema: DocumentFields, draft: Row) {
  const issues: Issue[] = [];
  const copying = schema.action === "copy";
  const tableNames = [...schema.tables.keys()];
  const claimed = new Map<string, { value: unknown; path: string }>();
  const submitted = new Set<string>();
  const refs = schema.header;
  const wf = schema.workflow;
  function check(value: unknown, key: string, fields: Binding[], path: string, output: Row, scope: string) {
    const param = bindingFor(fields, key);
    if (!param) {
      if (
        key.endsWith("_Type") &&
        fields.some((b) => b.param.compositeType === key) &&
        typeof value === "string"
      )
        return;
      if (
        wf &&
        scope !== "" &&
        ["sum", "total", "amount", "сумма"].includes(key.toLowerCase()) &&
        fields.some((b) => b.param.input === "price")
      ) {
        if (numeric(value) === undefined)
          issues.push(issue(path, "invalid_type", "Проверьте сумму строки.", "number"));
        return;
      }
      if (schema.unknown || !fields.length) return;
      issues.push(
        issue(
          path,
          "unknown_field",
          "Поле не принимается для этого действия. Выберите параметр из fieldGuide.",
        ),
      );
      return;
    }
    const result = cast(param.param, param.field, value, path);
    if (result.error) {
      issues.push(result.error);
      return;
    }
    const identity = scope + "|" + param.param.path;
    const prior = claimed.get(identity);
    if (prior && JSON.stringify(prior.value) !== JSON.stringify(result.value))
      issues.push(
        issue(
          prior.path,
          "conflict",
          "Поле передано несколько раз с разными значениями. Сверьте также " + path + ".",
        ),
      );
    claimed.set(identity, { value: result.value, path });
    output[key] = result.value;
  }
  function visit(raw: Row, parent: string, container?: string): Row {
    const output: Row = { ...raw };
    for (const [key, value] of Object.entries(raw)) {
      const path = parent + "/" + pointer(key);
      if (
        SERVICE_WRITE.has(key) ||
        forbidden.has(key) ||
        key === "Автор_Key" ||
        key === "РучнаяКорректировка"
      ) {
        issues.push(issue(path, "read_only", "Поле задаётся системой или отдельным действием 1С."));
        continue;
      }
      if (key === "tables" || knownContainers.includes(key) || (copying && key === "changes")) {
        if (parent !== "/draft" || !record(value)) {
          issues.push(issue(path, "invalid_type", "Ожидается набор реквизитов."));
          continue;
        }
        output[key] = visit(value, path, key);
        continue;
      }
      if (copying && key === "lines" && Array.isArray(value)) {
        output[key] = value.map((line, i) => {
          if (!record(line)) return line;
          const address = path + "/" + i;
          const fields = obj(line.fields);
          const out = { ...fields };
          for (const [k, v] of Object.entries(fields)) {
            const matches = [...schema.tables.values()].filter((a) => bindingFor(a, k));
            if (
              !matches.length &&
              tableNames.length &&
              [...schema.tables.values()].some((cols) => cols.length)
            ) {
              issues.push(
                issue(address + "/fields/" + pointer(k), "unknown_field", "Неизвестное поле строки копии."),
              );
              continue;
            }
            for (const cols of matches) check(v, k, cols, address + "/fields/" + pointer(k), out, address);
          }
          return { ...line, ...(line.fields ? { fields: out } : {}) };
        });
        continue;
      }
      if (specialInputs.has(key)) {
        if (
          key === "prepareAnotherPayment" &&
          (parent !== "/draft" ||
            schema.action !== "create" ||
            !isPaymentHistorySet(schema.entitySet) ||
            typeof value !== "boolean")
        )
          issues.push(issue(path, "invalid_choice", "Уточните, требуется ли отдельный новый платёж."));
        if (
          key === "sampleRef" &&
          (parent !== "/draft" || schema.action !== "create" || typeof value !== "string" || !value.trim())
        )
          issues.push(issue(path, "invalid_type", "Укажите проверенную ссылку на образец документа."));
        continue;
      }
      if (
        schema.action === "create" &&
        isPaymentHistorySet(schema.entitySet) &&
        ["basis", "basisRef"].includes(key)
      ) {
        if (!textOf(value))
          issues.push(issue(path, "invalid_basis", "Нужен номер или ссылка на документ-основание."));
        continue;
      }
      if (container === "tables" || (Array.isArray(value) && !bindingFor(refs, key))) {
        const alias = key === "services" ? "Услуги" : key === "goods" ? "Товары" : key;
        const name = tableNames.includes(alias) ? alias : wf ? aliasFor(key, tableNames) : undefined;
        if (schema.action === "patch" && !name) continue;
        if (!name || !Array.isArray(value)) {
          if (!schema.unknown)
            issues.push(
              issue(path, "unknown_table", "Табличная часть недоступна для выбранного вида операции."),
            );
          continue;
        }
        if (submitted.has(name)) {
          issues.push(
            issue(path, "conflict", "Раздел документа передан дважды. Оставьте один список строк."),
          );
          continue;
        }
        submitted.add(name);
        const members = schema.tables.get(name) ?? [];
        if (!members.length && value.length)
          issues.push(issue(path, "unknown_columns", "В этой базе не удалось проверить реквизиты строк."));
        output[key] = value.map((line, i) => {
          const address = path + "/" + i;
          if (!record(line)) {
            if (!(wf && typeof line === "string"))
              issues.push(issue(address, "invalid_row", "В строке нужен объект с реквизитами."));
            return line;
          }
          const out: Row = { ...line };
          for (const [k, v] of Object.entries(line)) {
            if (SERVICE_WRITE.has(k) || ["__proto__", "constructor", "prototype"].includes(k)) {
              issues.push(
                issue(address + "/" + pointer(k), "read_only", "Служебное поле строки нельзя задавать."),
              );
              continue;
            }
            const product = members.find(
              (b) => b.param.onec === "Номенклатура_Key" || b.key === "nomenclature",
            );
            // A goods/service line accepts its display name, not an arbitrary column in an unrelated table.
            const itemKey =
              product &&
              !bindingFor(members, k) &&
              ["name", "item", "service", "product", "ref", "nomenclature"].includes(k)
                ? product.param.input
                : k;
            if (itemKey !== k) delete out[k];
            check(v, itemKey, members, address + "/" + pointer(k), out, address);
          }
          return out;
        });
        continue;
      }
      check(value, key, refs, path, output, "");
    }
    return output;
  }
  return { draft: visit(draft, "/draft"), issues };
}

/** Resolve aliases first, then check the actual values produced by mappers and sample inheritance. */
export function checkMapped(schema: DocumentFields, fields: Row, tables: Row): Issue[] {
  const issues: Issue[] = [];
  function validate(values: Row, bindings: Binding[], i?: number) {
    for (const b of bindings) {
      const p = b.param;
      if (!b.field?.type || !p.onec || !Object.hasOwn(values, p.onec)) continue;
      const value = values[p.onec];
      const path = i === undefined ? p.path : p.path.replace("/*/", "/" + i + "/");
      if (p.kind === "composite" || p.kind === "reference") continue; // assertReferenceValues checks these links.
      const result = cast(p, b.field, value, path);
      if (result.error) issues.push(result.error);
      else if (
        ["decimal", "double", "number", "integer"].includes(p.kind) &&
        !empty(value) &&
        typeof value !== "number" &&
        !(b.field.type === "Edm.Int64" && typeof value === "string" && /^[+-]?\d+$/.test(value))
      )
        issues.push(issue(path, "invalid_type", "После подготовки ожидается число.", p.edm ?? p.kind));
    }
  }
  validate(fields, schema.header);
  for (const [table, rows] of Object.entries(tables)) {
    const cols = schema.tables.get(table);
    if (cols && Array.isArray(rows)) rows.forEach((r, i) => validate(obj(r), cols, i));
  }
  return issues;
}
