import type { MetadataMap } from "../../types/odata.js";
import { EMPTY_GUID, guidValue } from "../../odata/guid.js";
import { KZ_FLOW_BY_SET } from "../../tools/kz-flow.js";
import { TRANSFERS } from "../../tools/payroll-write.js";
import { humanLabel } from "../human-errors.js";
import { SERVICE_WRITE } from "../mapping.js";
import { fieldKey, refs, textOf } from "./lookups.js";
import { aliasFor, keyOf } from "../normalize-workflow.js";
import { typedFields, type TypedField } from "./typed-fields.js";
import type { describeResource } from "../describe.js";
import { getResource } from "../registry/index.js";
import { isPaymentHistorySet } from "../payment-context.js";

export type Row = Record<string, unknown>;
export type DocumentInfo = Awaited<ReturnType<typeof describeResource>>;
export const obj = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
export const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
export const gid = (v: unknown) => {
  const id = guidValue(textOf(v));
  return id && id !== EMPTY_GUID ? id : undefined;
};
export const pointer = (s: string) => s.replace(/~/g, "~0").replace(/\//g, "~1");

/**
 * Расчётные операции банковских и кассовых документов, где договор — аналитика
 * взаиморасчётов и потому обязателен: оплаты поставщику/от покупателя и возвраты
 * денег по ним. Остальные операции (зарплата, налоги, фонды, подотчёт, прочие
 * списания/поступления, переводы на свой счёт, кассовые) договор не требуют:
 * его отсутствие — допустимое состояние, а не вопрос. Проверка только по имени
 * операции 1С, без привязок к клиентам и суммам.
 */
const SETTLEMENT_CONTRACT_OPERATIONS = new Set([
  "ОплатаПоставщику",
  "ОплатаПокупателя",
  "ВозвратДенежныхСредствПоставщиком",
  "ВозвратДенежныхСредствПокупателю",
]);
export function contractRequiredForOperation(operation: unknown): boolean {
  return typeof operation === "string" && SETTLEMENT_CONTRACT_OPERATIONS.has(operation.trim());
}
export type Issue = { path: string; code: string; message: string; expected?: string };
export type Param = {
  path: string;
  input: string;
  onec: string;
  label: string;
  kind: string;
  edm: string | null;
  required: boolean;
  target: string | null;
  dependsOn: string[];
  allowedValues?: string[];
  hint?: string;
  scale?: number;
  precision?: number;
  maxLength?: number;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  compositeType?: string;
  source: "metadata" | "workflow";
};
type Binding = { param: Param; field?: TypedField; aliases: readonly string[]; table?: string; key: string };
export type DocumentFields = {
  header: Binding[];
  tables: Map<string, Binding[]>;
  entitySet: string;
  blockedTables: Set<string>;
  workflow?: string;
  action: string;
  unknown: boolean;
  operation?: string;
};

const names: Record<string, string[]> = {
  organization: ["Организация_Key"],
  buyer: ["Контрагент_Key", "Покупатель_Key"],
  supplier: ["Контрагент_Key", "Поставщик_Key"],
  counterparty: ["Контрагент_Key"],
  contract: ["ДоговорКонтрагента_Key", "Договор_Key"],
  cash_desk: ["Касса_Key"],
  bank_account: ["СчетОрганизации_Key", "БанковскийСчетОрганизации_Key", "СтруктурнаяЕдиница"],
  counterparty_bank_account: ["СчетКонтрагента_Key"],
  currency: ["ВалютаДокумента_Key", "Валюта_Key"],
  paymentCode: ["КодНазначенияПлатежа", "КНП"],
  incomingNumber: ["НомерВходящегоДокумента"],
  incomingDate: ["ДатаВходящегоДокумента"],
  nomenclature: ["Номенклатура_Key"],
  warehouse: ["Склад_Key"],
  department: ["Подразделение_Key", "ПодразделениеОрганизации_Key"],
  cost_article: ["СтатьяЗатрат_Key"],
  cash_flow_item: ["СтатьяДвиженияДенежныхСредств_Key", "СтатьяДДС_Key"],
  unit: ["ЕдиницаИзмерения_Key"],
  quantity: ["Количество"],
  price: ["Цена"],
  amount: ["СуммаДокумента", "СуммаОперации", "Сумма", "СуммаПлатежа"],
  total: ["СуммаДокумента"],
  content: ["Содержание"],
  operation: ["ВидОперации"],
  date: ["Date"],
  from: ["ДатаНачала"],
  to: ["ДатаОкончания"],
  vat_rate: ["СтавкаНДС_Key"],
  vatAmount: ["СуммаНДС"],
  sumIncludesVat: ["СуммаВключаетНДС"],
  amountIncludesVat: ["СуммаВключаетНДС"],
  applyVat: ["УчитыватьНДС"],
  comment: ["Комментарий"],
  exchangeRate: ["КурсВзаиморасчетов"],
  rate: ["КурсВзаиморасчетов"],
  rateMultiplicity: ["КратностьВзаиморасчетов"],
  multiplier: ["КратностьВзаиморасчетов"],
  responsible: ["Ответственный_Key"],
  number: ["Number"],
  purpose: ["НазначениеПлатежа"],
  employee: ["Сотрудник_Key", "ФизическоеЛицо_Key"],
  person: ["ФизЛицо_Key", "ФизическоеЛицо_Key"],
  basis: ["ДокументОснование"],
};
const paymentTables = new Map([
  ["ПеречислениеЗаработнойПлаты", "ПеречислениеЗаработнойПлаты"],
  ["ПеречислениеПенсионныхВзносов", "ПеречислениеПенсионныхВзносов"],
  ["ПеречислениеСоциальныхОтчислений", "ПеречислениеСоциальныхОтчислений"],
  ["ПеречислениеПоИсполнительнымЛистам", "ПеречислениеПоИсполнительнымЛистам"],
  ["ПеречислениеНДССИзмененнымСрокомУплаты", "ПеречислениеНДССИзмененнымСрокомУплаты"],
  ["ПеречислениеДенежныхСредствПодотчетнику", "ПеречислениеВПодотчет"],
  ["ПеречислениеЕдиногоПлатежа", "ПеречислениеЕдиныхПлатежей"],
  ["ПеречислениеПрочихВыплат", "ПеречислениеПрочихВыплат"],
  ["ПеречислениеПрочихДоходов", "ПеречислениеПрочихДоходов"],
]);
const commonRefs: Record<string, string> = {
  Договор_Key: "Catalog_ДоговорыКонтрагентов",
  Сотрудник_Key: "Catalog_СотрудникиОрганизаций",
  Номенклатура_Key: "Catalog_Номенклатура",
  ДоговорКонтрагента_Key: "Catalog_ДоговорыКонтрагентов",
  СчетУчетаРасчетовСКонтрагентомБУ_Key: "ChartOfAccounts_Типовой",
  СчетУчетаРасчетовСКонтрагентомНУ_Key: "ChartOfAccounts_Налоговый",
  СчетУчетаРасчетовПоАвансам_Key: "ChartOfAccounts_Типовой",
  СтатьяДвиженияДенежныхСредств_Key: "Catalog_СтатьиДвиженияДенежныхСредств",
};
const enumNames: Record<string, string> = {
  Document_ПлатежноеПоручениеИсходящее: "ВидыОперацийППИсходящее",
  Document_ПлатежноеПоручениеВходящее: "ВидыОперацийПоступлениеБезналичныхДенежныхСредств",
  Document_ПлатежныйОрдерПоступлениеДенежныхСредств: "ВидыОперацийПоступлениеБезналичныхДенежныхСредств",
  Document_ПлатежныйОрдерСписаниеДенежныхСредств: "ВидыОперацийСписаниеБезналичныхДенежныхСредств",
  Document_РеализацияТоваровУслуг: "ВидыОперацийРеализацияТоваров",
  Document_ПоступлениеТоваровУслуг: "ВидыОперацийПоступлениеТоваровУслуг",
  Document_ПриходныйКассовыйОрдер: "ВидыОперацийПКО",
  Document_РасходныйКассовыйОрдер: "ВидыОперацийРКО",
  Document_ОПВПеречислениеВФонды: "ВидыОперацийОПВПеречислениеВФонды",
  Document_СОПеречислениеВФонды: "ВидыОперацийСОПеречислениеВФонды",
  Document_КомплектацияНоменклатуры: "ВидыОперацийКомплектацияНоменклатуры",
  Document_РегистрацияПрочихДоходовВЦеляхНалогообложения: "ВидыОперацийРегистрацияПрочихДоходов",
};
export function fieldValues(
  meta: MetadataMap,
  set: string,
  field: TypedField,
  table?: string,
): string[] | undefined {
  if (field.enumType) return meta.enumTypes?.get(field.enumType) ?? [];
  const key = table ? table + "." + field.name : field.name;
  let expected = KZ_FLOW_BY_SET.get(set)?.enums?.[key];
  if (!table && field.name === "ВидОперации") {
    const transfer = Object.values(TRANSFERS).find((x) => x.entitySet === set);
    if (transfer) expected = Object.values(transfer.kinds);
  }
  if (!expected) return;
  const enumName = key === "ВидОперации" ? enumNames[set] : undefined;
  if (meta.enumTypes && enumName) {
    const found = meta.enumTypes.get(enumName);
    return found ? expected.filter((v) => found.includes(v)) : [];
  }
  if (meta.enumTypes) {
    const matches = [...meta.enumTypes.values()].filter(
      (values) => values.length === expected.length && values.every((v) => expected.includes(v)),
    );
    return matches.length === 1 ? [...expected] : [];
  }
  return [...expected];
}
// Parameters of a REST workflow can describe an action, rather than a single raw 1C property.
const workflowLabels: Record<string, string> = {
  buyerName: "Наименование покупателя для сверки",
  createNew: "Создать новую позицию",
  allowDuplicate: "Подтверждение повторного документа",
  byDocument: "Вести сверку по документам",
  basisRef: "Документ-основание",
  basisYear: "Год основания",
  basisDate: "Дата основания",
  advanceAccount: "Счёт авансов",
  settlementAccount: "Счёт расчётов",
  expenseAccount: "Счёт затрат в бухгалтерском учёте",
  taxExpenseAccount: "Счёт затрат в налоговом учёте",
  subcontoCounterparty: "Контрагент в аналитике затрат",
  sampleAccounting: "Реквизиты учёта выбранной строки",
  costSample: "Строка образца затрат",
  sampleRef: "Документ-образец",
  periodStart: "Начало периода",
  periodEnd: "Конец периода",
  paymentMethod: "Способ выплаты",
  personRefs: "Физические лица",
  fields: "Дополнительные реквизиты",
  content: "Содержание услуги",
  nomenclatureGroup: "Номенклатурная группа",
  applyVat: "Учитывать НДС",
  amountIncludesVat: "НДС включён в сумму",
  sumIncludesVat: "НДС включён в цену",
  print: "Печатная форма",
  receiveFrom: "От кого получить",
  responsibleRef: "Ответственный",
};
function parameterLabel(input: string, onec: string, spec: Row) {
  const label = workflowLabels[input] ?? humanLabel(onec || input);
  if (label !== "Реквизит")
    return label.replaceAll("нДС", "НДС").replaceAll("бУ", "БУ").replaceAll("нУ", "НУ");
  const human =
    typeof spec.description === "string" ? spec.description.split(/[.:;(—]/u)[0]?.trim() : undefined;
  return human && human.length <= 90 ? human : input;
}
function refTarget(
  meta: MetadataMap,
  set: string,
  field: TypedField | undefined,
  role: string,
  table?: string,
): string | null {
  const name = field?.name ?? "";
  const links = meta.entities.get(table ? set + "_" + table : set)?.navigations ?? [];
  const target = links.find((n) => n.name === name.replace(/_Key$/, ""))?.toType;
  if (target && target !== "End" && target !== "Begin") return target.replace(/^StandardODATA\./, "");
  const explicit = commonRefs[name];
  if (explicit && meta.entities.has(explicit)) return explicit;
  const item = refs[role];
  if (item) {
    const sets = getResource(item)?.onecNames ?? [item];
    return sets.find((k) => meta.entities.has(k)) ?? null;
  }
  return null;
}
export function bindingFor(known: readonly Binding[], name: string): Binding | undefined {
  const exact =
    known.find((v) => v.param.input === name) ??
    known.find((v) => v.param.onec === name && v.param.kind === "reference") ??
    known.find((v) => v.param.onec === name);
  if (exact) return exact;
  const matches = known.filter((v) =>
    [v.param.input, v.param.onec, ...v.aliases].some((a) => a && keyOf(a) === keyOf(name)),
  );
  if (matches.length === 1) return matches[0];
  const candidate = aliasFor(
    name,
    known.map((b) => b.param.input),
  );
  if (candidate) return known.find((b) => b.param.input === candidate);
  const role = aliasFor(
    name,
    known.map((b) => b.key),
  );
  const byRole = known.filter((b) => b.key === role);
  return byRole.length === 1 ? byRole[0] : undefined;
}
export function sourcePath(k: string, table?: string): string {
  return (table ? "/draft/tables/" + pointer(table) + "/*/" : "/draft/") + pointer(k);
}
export function documentFields(
  meta: MetadataMap,
  info: DocumentInfo,
  set: string,
  action: string,
  draft: Row,
  workflow?: { name: string; schema: Row },
): DocumentFields {
  const typed = typedFields(meta, set);
  const header: Binding[] = [],
    tables = new Map<string, Binding[]>(),
    blockedTables = new Set<string>();
  const input = { ...obj(draft.fields), ...obj(draft.attributes), ...draft };
  const operation = textOf(
    input.ВидОперации ?? input.operation ?? obj(draft.header).ВидОперации ?? obj(draft.header).operation,
  );
  const transfer =
    workflow?.name === "fund-transfer"
      ? Object.entries(TRANSFERS).find(([, entry]) => entry.entitySet === set)
      : undefined;
  const result = {
    header,
    tables,
    entitySet: set,
    blockedTables,
    workflow: workflow?.name,
    action,
    unknown: typed.unknown,
    operation,
  };
  const make = (
    name: string,
    field: TypedField | undefined,
    required: boolean,
    path: string,
    table?: string,
    spec: Row = {},
    aliases: readonly string[] = [],
  ): Binding => {
    const key = name === "ref" && table ? "nomenclature" : fieldKey(name);
    const onec = field?.name ?? "";
    const actual = field ? fieldValues(meta, set, field, table) : undefined;
    const options = strings(spec.enum);
    let limits = options.length ? options : actual;
    if (transfer && !table) {
      if (name === "fund") limits = [transfer[0]];
      if (name === "kind") {
        const kind = typed.header.find((f) => f.name === "ВидОперации");
        const published = kind ? fieldValues(meta, set, kind) : undefined;
        limits = options.filter((v) => {
          const operation = transfer[1].kinds[v];
          return operation !== undefined && (!operation || !published || published.includes(operation));
        });
      }
    }
    const link = refTarget(meta, set, field, key, table);
    const related = table ? typed.tables.find((t) => t.name === table)?.fields : typed.header;
    const composite = !!onec && related?.some((f) => f.name === onec + "_Type");
    const type = String(spec.type ?? "");
    const kind =
      limits !== undefined
        ? "enum"
        : composite
          ? "composite"
          : link || field?.kind === "guid" || field?.kind === "reference"
            ? "reference"
            : type === "number" && field?.kind !== "integer"
              ? "decimal"
              : type && type !== "string"
                ? type
                : field?.kind === "datetime"
                  ? "date"
                  : field?.kind === "double"
                    ? "decimal"
                    : (field?.kind ?? (type || "string"));
    const dependsOn =
      key === "contract"
        ? ["organization", "counterparty"]
        : key === "counterparty_bank_account"
          ? ["counterparty", "currency"]
          : key === "bank_account" || key === "cash_desk"
            ? ["organization", "currency"]
            : key === "unit"
              ? ["nomenclature"]
              : key === "basis"
                ? ["organization", "counterparty"]
                : [];
    const param: Param = {
      path,
      input: name,
      onec,
      label: parameterLabel(name, onec, spec),
      kind,
      edm: field?.type ?? null,
      required,
      target: kind === "reference" || kind === "composite" || field?.kind === "guid" ? link : null,
      dependsOn,
      source: workflow ? "workflow" : "metadata",
      ...(limits !== undefined ? { allowedValues: limits } : {}),
      ...(composite ? { compositeType: onec + "_Type" } : {}),
    };
    for (const k of ["minimum", "maximum", "exclusiveMinimum", "minLength", "maxLength"] as const)
      if (typeof spec[k] === "number") param[k] = spec[k] as number;
    for (const k of ["scale", "precision", "maxLength"] as const)
      if (field?.[k] !== undefined) param[k] = field[k];
    if (
      name === "period" &&
      workflow &&
      ["payroll", "payroll-statement", "fund-transfer", "vacation-accrual"].includes(workflow.name)
    ) {
      param.kind = "month";
      param.hint = "Расчётный месяц в формате ГГГГ-ММ. Дата документа может отличаться.";
    }
    if (name === "period" && workflow?.name === "operation-entries") {
      param.kind = "date";
      param.label = "Дата проводок";
    }
    if (name === "employees" && workflow?.name === "payroll") {
      param.dependsOn = ["organization", "period"];
      param.hint =
        "Для выбранных сотрудников передайте ссылки или ФИО. Если список пропущен, используются все работавшие в этом месяце.";
    }
    if (name === "paymentCode" || onec === "КодНазначенияПлатежа")
      param.hint = "Три цифры в виде текста, включая начальные нули.";
    if (onec === "СтранаНазначения")
      param.hint =
        "Место назначения текстом: населённый пункт и/или страна. Город — сюда, не в «Организацию назначения».";
    if (onec === "ОрганизацияНазначения")
      param.hint = "Только принимающая организация текстом. Город и страну — в «Страну назначения».";
    if (onec === "Цель" && table === "РаботникиОрганизации") param.hint = "Цель командировки текстом.";
    if (workflow?.name === "fund-transfer" && name === "kind") param.dependsOn = ["fund"];
    if (name === "allowDuplicate" || name === "createNew")
      param.hint = "Только по явному решению пользователя.";
    if (workflow?.name === "supplier-invoice" && table && name === "content")
      param.hint = "Для услуги без номенклатуры передайте содержание и kind=services. Пустой GUID не нужен.";
    if (workflow?.name.startsWith("quick-") && table && name === "ref")
      param.hint = "Передайте проверенную ссылку или название для поиска в name.";

    if (kind === "reference" && !link && field?.kind === "guid")
      param.hint = "Нет опубликованной связи. До проверки объекта не подставляйте ссылку.";
    if (
      param.kind === "decimal" &&
      field?.kind === "double" &&
      param.scale === undefined &&
      /^(Сумма|СуммаДокумента|СуммаОперации|СуммаПлатежа|СуммаНДС)$/.test(onec)
    )
      param.hint = "Сумма с точностью до сотых. Скрытого округления нет.";
    return { param, field, key, aliases, table };
  };
  if (workflow) {
    const properties = obj(workflow.schema.properties);
    for (const [key, raw] of Object.entries(properties)) {
      const spec = obj(raw),
        required = strings(workflow.schema.required).includes(key);
      const path = "/draft/" + pointer(key);
      if (spec.type === "array") {
        const entry = obj(spec.items);
        const children = obj(entry.properties);
        if (!Object.keys(children).length) {
          header.push(make(key, undefined, required, path, undefined, spec));
          continue;
        }
        const lines = Array.isArray(draft[key]) ? (draft[key] as Row[]) : [];
        const table =
          key === "lines"
            ? lines.some((l) => obj(l).kind === "goods") || draft.goods
              ? "Товары"
              : "Услуги"
            : key;
        const cols = typed.tables.find((t) => t.name === table)?.fields ?? [];
        const members = Object.entries(children).map(([name, value]) => {
          const names1 = names[name === "ref" ? "nomenclature" : fieldKey(name)] ?? [];
          const hit = cols.find((p) => names1.includes(p.name));
          return make(
            name,
            hit,
            strings(entry.required).includes(name),
            path + "/*/" + pointer(name),
            table,
            obj(value),
          );
        });
        tables.set(key, members);
        continue;
      }
      const headerMap = names[fieldKey(key)] ?? [];
      const field = typed.header.find((p) => headerMap.includes(p.name));
      header.push(
        make(
          key,
          field,
          required,
          key === "date" || key === "organization" ? "/" + key : path,
          undefined,
          spec,
        ),
      );
    }
    return result;
  }
  const specs = [...info.fields, ...info.attributes];
  const copy = action === "copy";
  for (const f of typed.header) {
    const s = specs.find((v) => v.onecName === f.name);
    if (
      !f.editable ||
      /^Удалить/.test(f.name) ||
      SERVICE_WRITE.has(f.name) ||
      !s?.writable ||
      f.name === "Автор_Key" ||
      f.name === "РучнаяКорректировка"
    )
      continue;
    const name = copy ? f.name : s.name;
    let path = copy ? "/draft/fields/" + pointer(name) : sourcePath(name);
    if ((f.name === "Date" && action !== "patch") || (f.name === "Организация_Key" && action === "create"))
      path = f.name === "Date" ? "/date" : "/organization";
    header.push(
      make(
        name,
        f,
        f.nullable === false || (["date", "organization", "amount"].includes(s.name) && action === "create"),
        path,
        undefined,
        {},
        [...(s.aliases ?? []), s.name],
      ),
    );
  }
  for (const t of typed.tables) {
    if (info.tables.find((r) => r.name === t.name)?.calculatedBy1c) {
      blockedTables.add(t.name);
      continue;
    }
    if (
      isPaymentHistorySet(set) &&
      operation &&
      [...paymentTables.values()].includes(t.name) &&
      t.name !== paymentTables.get(operation)
    ) {
      blockedTables.add(t.name);
      continue;
    }
    const bindings = t.fields
      .filter((f) => f.editable && !/^Удалить/.test(f.name) && !SERVICE_WRITE.has(f.name))
      .map((f) =>
        make(
          f.name,
          f,
          f.nullable === false,
          copy ? "/draft/lines/*/fields/" + pointer(f.name) : sourcePath(f.name, t.name),
          t.name,
        ),
      );
    if (copy && isPaymentHistorySet(set) && t.name !== "РасшифровкаПлатежа") continue;
    tables.set(t.name, bindings);
  }
  return result;
}
export function guideFor(schema: DocumentFields) {
  const header = schema.header.map((b) => b.param);
  return {
    entitySet: schema.entitySet,
    action: schema.action,
    source: schema.unknown ? "unavailable" : "metadata",
    ...(schema.workflow ? { workflow: schema.workflow } : {}),
    header,
    tables: [...schema.tables].map(([name, bindings]) => ({ name, columns: bindings.map((b) => b.param) })),
  };
}
