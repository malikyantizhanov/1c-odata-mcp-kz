import { sameRef } from "../odata/guid.js";
import { InputError } from "../errors.js";
import { fingerprintWriteInput } from "../odata/write-operation-context.js";
import type { EntityMeta, MetadataMap, ODataEntity as Row } from "../types/odata.js";
import { validGtin, validTn } from "./edvs-answers.js";
import { EDVS, ZERO, buildEdvs, ref, rows, str, type Plan, type Snapshot } from "./edvs-plan.js";

const hash = (value: unknown) => fingerprintWriteInput("ЭДВС", { value });
export function version(plan: Plan, postings: Row[]) {
  return hash([
    plan,
    postings
      .filter((p) => p.Active !== false)
      .map((p) => [p.ExtDimensionDr1, p.ExtDimensionCr1, p.КоличествоCr, p.Сумма].map(str))
      .sort(),
  ]);
}
// Свободные скалярные реквизиты конфигурации не требуют отдельной команды правки.
// Связи, происхождение партии и состояние документа проверяются по прочитанному образцу.
const systemField =
  /^(?:Ref_Key|DataVersion|Number|Posted|DeletionMark|Predefined|ExchangeLoad|СсылочныйИдентификатор|Проведен|ПометкаУдаления|Автор|Статус|Состояние|Идентификатор|Удалить|odata\.|@)/u;
function compareFields(
  actual: Row,
  expected: Row,
  editable: string[],
  label: string,
  meta: EntityMeta | undefined,
  changes: Set<string>,
) {
  for (const field of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (hash(actual[field]) === hash(expected[field])) continue;
    if (editable.includes(field)) {
      if (["Комментарий", "ОтправительАдрес", "ПолучательАдрес"].includes(field))
        changes.add(label + " · " + field + " — " + str(actual[field]));
      continue;
    }
    const property = meta?.properties.find((p) => p.name === field);
    const extra =
      property && !Object.hasOwn(expected, field) && !systemField.test(field) && !/(_Key|_Type)$/.test(field);
    const typed =
      extra &&
      ((["Edm.String", "Edm.DateTime", "Edm.DateTimeOffset"].includes(property.type) &&
        typeof actual[field] === "string") ||
        (property.type === "Edm.Boolean" && typeof actual[field] === "boolean") ||
        (/^Edm\.(Decimal|Double|Int16|Int32|Int64)$/.test(property.type) &&
          typeof actual[field] === "number" &&
          Number.isFinite(actual[field])));
    if (typed || (field === "ВозможенЭкспорт" && typeof actual[field] === "boolean")) {
      changes.add(label + " · " + field + " — " + str(actual[field]));
      continue;
    }
    throw new InputError(label + " — поле «" + field + "» расходится с данными 1С.");
  }
}
function validAmount(row: Row, label: string) {
  for (const f of ["Количество", "Цена", "Сумма"]) {
    const v = row[f],
      scale = f === "Количество" ? 1e6 : 100;
    if (
      typeof v !== "number" ||
      !Number.isFinite(v) ||
      v < 0 ||
      (f === "Количество" && !v) ||
      !Number.isSafeInteger(Math.round(v * scale)) ||
      Math.abs(Math.round(v * scale) - v * scale) > 0.00001
    )
      throw new InputError(label + " — проверьте " + f.toLowerCase() + ".");
  }
  if (
    Math.abs(Number(row.Сумма) - Number(row.Цена) * Number(row.Количество)) >
    (Number(row.Количество) + 1) * 0.005 + 1e-7
  )
    throw new InputError(label + " — цена, количество и сумма расходятся.");
}
function validateCodes(row: Row, sample: Row, d: Snapshot, label: string) {
  if (
    !str(row.ТоварНаименование) ||
    (!str(row.ЕдиницаИзмеренияКод) && (ref(row.ИсточникПроисхождения_Key) || sample.ЕдиницаИзмеренияКод))
  )
    throw new InputError(label + " — укажите наименование и код единицы.");
  if (row.КодТНВЭД !== sample.КодТНВЭД && !validTn(str(row.КодТНВЭД)))
    throw new InputError(label + " — проверьте десятизначный код ТН ВЭД.");
  if (row.GTIN !== sample.GTIN && row.GTIN) {
    const v = str(row.GTIN);
    if (!validGtin(v)) throw new InputError(label + " — проверьте длину и контрольную цифру GTIN.");
  }
  if (!sameRef(row.ГСВС_Key, sample.ГСВС_Key) || row.СоставнойКодГСВС !== sample.СоставнойКодГСВС) {
    if (
      !ref(row.ГСВС_Key) ||
      !row.СоставнойКодГСВС ||
      row.СоставнойКодГСВС !== d.goodsCodes[ref(row.ГСВС_Key)]
    )
      throw new InputError(label + " — ссылка и составной код ГСВС должны совпадать со справочником 1С.");
  }
}

// Область записи в справочник задают оставленные в карточке пары «номенклатура — поле».
export function catalogScope(normal: Plan, approved: Plan): Plan {
  const keys = new Set(approved.catalogChanges?.map((c) => c.item + "/" + c.field));
  const { catalogChanges, ...plan } = normal;
  const kept = catalogChanges?.filter((c) => keys.has(c.item + "/" + c.field));
  return kept?.length ? { ...plan, catalogChanges: kept } : plan;
}

export function catalogForDocument(normal: Plan, approved: Plan): Plan {
  const requested = approved.catalogChanges ?? [];
  const permitted = catalogScope(normal, approved).catalogChanges ?? [];
  const unapproved = () =>
    new InputError("Состав записи в справочник не подтверждён. Уточните реквизиты в форме.");
  if (requested.length !== permitted.length) throw unapproved();
  const all = [...rows(approved.document.Товары), ...rows(approved.document.ИсходныеТовары)];
  const next = permitted.flatMap((change) => {
    const wanted = requested.find((c) => sameRef(c.item, change.item) && c.field === change.field);
    if (!wanted || wanted.name !== change.name) throw unapproved();
    const lines = all.filter((r) => sameRef(r.Товар, change.item));
    if (!lines.length) return [];
    if (change.field === "ПризнакУчетаНаВиртуальномСкладе") {
      if (wanted.value !== change.value) throw unapproved();
      return lines.every((r) => !ref(r.ИсточникПроисхождения_Key)) ? [change] : [];
    }
    const values = new Set(lines.map((r) => str(r[change.field])));
    const [value] = values;
    if (values.size !== 1 || !value || value === ZERO)
      throw new InputError(
        change.name + " — для записи поля «" + change.field + "» в справочник согласуйте одно значение.",
      );
    if (wanted.value !== change.value && wanted.value !== value) throw unapproved();
    return [{ ...change, value }];
  });
  const { catalogChanges: _previous, ...plan } = approved;
  return next.length ? { ...plan, catalogChanges: next } : plan;
}

export function validateEditedPlan(d: Snapshot, normal: Plan, approved: Plan, meta: MetadataMap) {
  const changes = new Set<string>();
  const { basisVersion, ...card } = approved;
  if (hash(card) === hash(normal)) return [];
  if (!basisVersion)
    throw new InputError("Для правки комплектующих нужна исходная карточка с актуальными остатками.");
  const doc = approved.document,
    output = rows(doc.Товары),
    inputs = rows(doc.ИсходныеТовары);
  if (output.length !== 1 || !inputs.length || inputs.length !== approved.batches.length)
    throw new InputError("Проверьте строку изделия и партии комплектующих.");
  if (hash(approved.reviewItems ?? []) !== hash(normal.reviewItems ?? []))
    throw new InputError("Список комплектующих для проверки происхождения изменился. Обновите карточку.");

  compareFields(
    doc,
    normal.document,
    [
      "Комментарий",
      "ОтправительАдрес",
      "ПолучательАдрес",
      "Товары",
      "ИсходныеТовары",
      "ОбщаяСуммаИсходныхТоваров",
      "ОбщаяСуммаТоваров",
    ],
    "Шапка ЭДВС",
    meta.entities.get(EDVS),
    changes,
  );
  if (!str(doc.ОтправительАдрес) || doc.ОтправительАдрес !== doc.ПолучательАдрес)
    throw new InputError("Уточните адрес организации в шапке ЭДВС.");
  const editable = [
    "LineNumber",
    "Количество",
    "Сумма",
    "Цена",
    "GTIN",
    "КодТНВЭД",
    "ГСВС_Key",
    "СоставнойКодГСВС",
    "ТоварНаименование",
  ];
  const product = output[0]!,
    expected = rows(normal.document.Товары)[0]!;
  compareFields(product, expected, editable, "Изделие", meta.entities.get(EDVS + "_Товары"), changes);
  validateCodes(product, expected, d, "Изделие");
  validAmount(product, "Изделие");
  if (product.LineNumber !== 1 || !product.КодТНВЭД || !ref(product.ГСВС_Key))
    throw new InputError("Проверьте коды изделия и номер строки выпуска.");
  const inputTotal = inputs.reduce((n, r) => n + Math.round(Number(r.Сумма) * 100), 0) / 100;
  if (
    doc.ОбщаяСуммаТоваров !== product.Сумма ||
    doc.ОбщаяСуммаИсходныхТоваров !== inputTotal ||
    Math.abs(inputTotal - Number(product.Сумма)) > (inputs.length + 1) * 0.005 + 1e-7
  )
    throw new InputError(
      "Итоги выпуска и расхода должны соответствовать суммам строк с учётом округления партий.",
    );
  if (
    hash(inputs) === hash(normal.document.ИсходныеТовары) &&
    hash(approved.batches) === hash(normal.batches)
  )
    return [...changes];
  const groups = new Map<string, number[]>();
  inputs.forEach((row, i) => {
    validAmount(row, "Комплектующее, строка " + (i + 1));
    if (row.LineNumber !== i + 1) throw new InputError("Проверьте номера строк комплектующих.");
    const key = [row.Товар, row.ЕдиницаИзмерения_Key, row.ИсточникПроисхождения_Key].join("/");
    const group = groups.get(key) ?? [];
    group.push(i);
    groups.set(key, group);
  });
  for (const indices of groups.values()) {
    const row = inputs[indices[0]!]!,
      sku = ref(row.Товар),
      unit = ref(row.ЕдиницаИзмерения_Key),
      source = ref(row.ИсточникПроисхождения_Key);
    const qty = Math.round(indices.reduce((n, i) => n + Number(inputs[i]!.Количество), 0) * 1e6) / 1e6,
      label = "Комплектующее «" + str(row.ТоварНаименование) + "»";
    if (!d.items[sku] || d.items[sku]!.DeletionMark || !unit)
      throw new InputError(label + " — номенклатура или единица не подтверждена в 1С.");
    // Одна проверка на сумму всех списаний той же партии, в том числе после разбивки строки.
    const probe = buildEdvs({
      ...d,
      kit: {
        ...d.kit,
        Комплектующие: [{ Номенклатура_Key: sku, ЕдиницаИзмерения_Key: unit, Количество: qty }],
      },
      postings: [{ ExtDimensionDr1: product.Товар, ExtDimensionCr1: sku, КоличествоCr: qty, Сумма: 0 }],
      balances: source ? d.balances.filter((b) => ref(b.ИсточникПроисхождения_Key) === source) : d.balances,
      lotChoices: {},
    });
    const live = rows(probe.plan.document.ИсходныеТовары);
    if (probe.problems.length || live.length !== 1 || ref(live[0]?.ИсточникПроисхождения_Key) !== source)
      throw new InputError(
        label + " — не подтверждён расход " + qty + " из выбранной партии. " + probe.problems.join(" "),
      );
    for (const i of indices) {
      compareFields(
        inputs[i]!,
        live[0]!,
        editable,
        label,
        meta.entities.get(EDVS + "_ИсходныеТовары"),
        changes,
      );
      validateCodes(inputs[i]!, live[0]!, d, label);
      if (hash(approved.batches[i]) !== hash(probe.plan.batches[0]))
        throw new InputError(label + " — проверьте ЭСФ, строки и доступный остаток этой партии.");
    }
  }
  return [...changes];
}
