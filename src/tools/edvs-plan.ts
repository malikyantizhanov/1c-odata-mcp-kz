import { guidOf, sameRef } from "../odata/guid.js";
import { InputError } from "../errors.js";
import type { ODataEntity as Row } from "../types/odata.js";

export const EDVS = "Document_ЭлектронныйДокументВС";
export const KIT = "Document_КомплектацияНоменклатуры";
export const ITEMS = "Catalog_Номенклатура";
export const SOURCES = "Catalog_ИсточникиПроисхождения";
export const ESF = "Document_ЭСФ";
export const VS = "AccumulationRegister_ТоварыНаВиртуальныхСкладах";
export const ZERO = "00000000-0000-0000-0000-000000000000";
export const typeOf = (set: string) => "StandardODATA." + set;
export const str = (v: unknown) => String(v ?? "").trim();
export const ref = (v: unknown) => (sameRef(str(v), ZERO) ? "" : guidOf(str(v)).toLowerCase());
export const rows = (v: unknown): Row[] => (Array.isArray(v) ? v : []);
export const componentKey = (item: unknown, unit: unknown) => ref(item) + "/" + ref(unit);

export function carriesBatch(row: Row) {
  return !!(
    ref(row.ИсточникПроисхождения_Key) ||
    ref(row.ДокументПартии) ||
    (row.ДокументПартии_Type && row.ДокументПартии_Type !== typeOf("Undefined"))
  );
}

export interface Snapshot {
  at: string;
  kit: Row;
  sender: Row;
  history: Row[]; // Только проведённые детализации этой организации и ВС до at.
  balances: Row[];
  postings: Row[]; // Субконто и ресурсы RecordsWithExtDimensions.
  sources: Record<string, Row>;
  esf: Record<string, Row>;
  items: Record<string, Row>;
  unitCodes: Record<string, string>;
  unitNames?: Record<string, string>;
  unitRatios?: Record<string, number>; // Количество базовых единиц для пары номенклатура / единица.
  relatedProducts?: Row[]; // Кандидаты той же группы только для подсказок в форме.
  goodsCodes: Record<string, string>;
  countryCodes: Record<string, string>;
  kz: string;
  lotChoices?: Record<string, string>;
}

export interface Batch {
  ref: string;
  number: string;
  available?: { onDate: number; now: number }; // Остатки партии в единице комплектации.
  lines: number[]; // Несколько строк ЭСФ могут образовать одну партию регистра.
}

export interface Plan {
  document: Row;
  basisVersion?: string; // Состояние исходной карточки, к которой относятся согласованные правки.
  catalogChanges?: { item: string; name: string; field: string; value: string | boolean }[];
  batches: Batch[]; // В порядке ИсходныеТовары. Пустая партия имеет ref="".
  reviewItems?: string[]; // Номенклатура, для которой распределение можно уточнить в черновике.
}

function quantity(v: unknown): number {
  const n = Number(v);
  if (
    !Number.isFinite(n) ||
    !Number.isSafeInteger(Math.round(n * 1e6)) ||
    n < 0 ||
    Math.abs(n * 1e6 - Math.round(n * 1e6)) > 0.00001 ||
    v == null ||
    v === ""
  )
    throw new InputError("Проверьте количество в комплектации, проводках и остатках ВС.");
  return Math.round(n * 1e6); // целые миллионные для распределения дробных количеств
}

function cents(v: unknown): number {
  const n = Number(v);
  if (v == null || v === "" || !Number.isFinite(n) || n < 0 || !Number.isSafeInteger(Math.round(n * 100)))
    throw new InputError("Не определена сумма проводки комплектации.");
  return Math.round(n * 100);
}

// Половина копейки округляется вверх. Целочисленное деление сохраняет точность и на больших суммах.
function proportion(sum: number, part: number, whole: number) {
  const twice = 2n * BigInt(sum) * BigInt(part);
  return Number((twice + BigInt(whole)) / (2n * BigInt(whole)));
}

export function validateKit(kit: Row, org: string) {
  if (!sameRef(kit.Организация_Key, org))
    throw new InputError("Комплектация относится к другой организации.");
  if (kit.DeletionMark || kit.Posted !== true)
    throw new InputError("Комплектация помечена на удаление или не проведена.");
  if (kit.ВидОперации !== "Комплектация") throw new InputError("Для ЭДВС требуется операция «Комплектация».");
  if (!ref(kit.Номенклатура_Key) || !quantity(kit.Количество) || !rows(kit.Комплектующие).length)
    throw new InputError("В комплектации отсутствуют изделие, количество или комплектующие.");
}

interface InvoiceLine {
  batch: Batch;
  lastLine: number;
  turn: string;
  row: Row;
}

function invoiceLines(d: Snapshot) {
  const result = new Map<string, InvoiceLine>();
  for (const [doc, invoice] of Object.entries(d.esf)) {
    if (invoice.DeletionMark) continue;
    for (const row of [...rows(invoice.Товары)].sort((a, b) => Number(a.LineNumber) - Number(b.LineNumber))) {
      const source = ref(row.ИсточникПроисхождения_Key);
      if (!source || !sameRef(d.sources[source]?.ДокументПартии, doc)) continue;
      const previous = result.get(source);
      const number = Number(row.LineNumber);
      const positions = [...(previous?.batch.lines ?? []), number];
      const sameOrigin =
        !previous || str(previous.row.ПризнакПроисхождения) === str(row.ПризнакПроисхождения);
      result.set(source, {
        batch: { ref: doc, number: str(invoice.Number), lines: positions },
        lastLine: number,
        turn: str(invoice.ДатаОборота),
        row: sameOrigin ? row : { ...row, ПризнакПроисхождения: "" },
      });
    }
  }
  return result;
}

function compareInvoice(a: InvoiceLine, b: InvoiceLine) {
  return (
    a.turn.localeCompare(b.turn) ||
    a.batch.number.localeCompare(b.batch.number, "ru", { numeric: true }) ||
    a.batch.ref.localeCompare(b.batch.ref)
  );
}

function priority(line: InvoiceLine, last?: InvoiceLine) {
  if (!last) return 0;
  if (sameRef(line.batch.ref, last.batch.ref)) return line.lastLine >= last.lastLine ? 0 : 2;
  return 1;
}

const common = {
  Товар_Type: typeOf(ITEMS),
  ВозможенЭкспорт: true,
  ТипПошлины: "НеУстановлено",
  ФизическаяМетка: "",
  НомерЗаявленияВРамкахТС: "",
  ДатаСертификатаПроисхождения: "0001-01-01T00:00:00",
  ТоварНаименованиеВРамкахТС: "",
  НомерПозицииВДекларацииИлиЗаявлении: "",
  Крепость: 0,
  ПинКод: "",
  УдалитьПризнакУчетаНаВиртуальномСкладе: false,
  ДополнительныйИдентификатор: 0,
  GTIN: "",
};
const sourceFields = [
  "ТипПошлины",
  "СтранаПроисхожденияТовара_Key",
  "ТипПроисхождения",
  "НомерЗаявленияВРамкахТС",
  "НомерПозицииВДекларацииИлиЗаявлении",
  "ТоварНаименованиеВРамкахТС",
  "Крепость",
  "ПинКод",
  "ДополнительныйИдентификатор",
];

export interface OriginChoice {
  allow_custom?: boolean;
  input_type?: "number";
  min?: number;
  max?: number;
  field: string;
  question: string;
  options: { value: string; label: string; hint: string; recommended: boolean }[];
}

function origin(source: Row, sign: unknown) {
  return [
    sign,
    source.ТипПроисхождения,
    source.СтранаПроисхожденияТовара_Key,
    source.ТипПошлины,
    source.НомерЗаявленияВРамкахТС,
    source.НомерПозицииВДекларацииИлиЗаявлении,
  ]
    .map(str)
    .join("|");
}

interface Lot {
  source: Row;
  key: string;
  qty: number;
  invoice?: InvoiceLine;
  available?: Batch["available"];
}

function physicalLots(
  itemBalances: Row[],
  item: string,
  unit: string,
  lines: Map<string, InvoiceLine>,
  sources: Snapshot["sources"],
  hasBatches: boolean,
) {
  const eligible = itemBalances.filter(
    (b) =>
      sameRef(b.ЕдиницаИзмерения_Key, unit) &&
      Number.isFinite(Number(b.КоличествоBalance)) &&
      Number(b.КоличествоBalance) > 0,
  );

  const lots: Lot[] = [];
  let incomplete = itemBalances.some(
    (b) => sameRef(b.ЕдиницаИзмерения_Key, unit) && !Number.isFinite(Number(b.КоличествоBalance)),
  );
  for (const b of eligible) {
    const key = ref(b.ИсточникПроисхождения_Key);
    const available = {
      onDate: Number(b.onDate ?? b.КоличествоBalance),
      now: Number(b.now ?? b.КоличествоBalance),
    };
    const source = sources[key],
      invoice = lines.get(key);
    if (
      !key &&
      !ref(b.ДокументПартии) &&
      (!b.ДокументПартии_Type || b.ДокументПартии_Type === typeOf("Undefined"))
    ) {
      if (!hasBatches) lots.push({ source: {}, key: "", qty: quantity(b.КоличествоBalance), available });
    } else if (
      !source ||
      source.DeletionMark ||
      !sameRef(source.Номенклатура, item) ||
      !invoice ||
      source.ДокументПартии_Type !== typeOf(ESF) ||
      b.ДокументПартии_Type !== typeOf(ESF) ||
      !sameRef(b.ДокументПартии, invoice.batch.ref) ||
      !invoice.lastLine ||
      !invoice.batch.number ||
      !invoice.turn ||
      !str(invoice.row.ПризнакПроисхождения)
    ) {
      incomplete = true;
    } else {
      lots.push({ source, key, qty: quantity(b.КоличествоBalance), invoice, available });
    }
  }
  return { eligible, incomplete, lots };
}

// Тот же отбор источника и строки ЭСФ, что и при распределении расхода.
export function stockByUnit(d: Snapshot) {
  const lines = invoiceLines(d);
  const inventory = d.balances.filter(
    (b) =>
      sameRef(b.Организация_Key, d.kit.Организация_Key) &&
      sameRef(b.Склад_Key, d.sender.СкладОтправитель_Key),
  );
  return (item: string) => {
    const balances = inventory.filter((b) => sameRef(b.Номенклатура, item));
    const hasBatches = balances.some(carriesBatch);
    const byUnit = new Map<string, number>();
    for (const u of new Set(balances.map((b) => str(b.ЕдиницаИзмерения_Key)))) {
      const { lots } = physicalLots(balances, item, u, lines, d.sources, hasBatches);
      const amount = lots.reduce((n, lot) => n + lot.qty, 0) / 1e6;
      if (amount) byUnit.set(u, amount);
    }
    return { byUnit, hasBatches };
  };
}

function allocation(lots: Lot[], remaining: number) {
  const parts: string[] = [];
  for (const lot of lots) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, lot.qty);
    const invoice = lot.invoice!;
    parts.push(
      take / 1e6 +
        " — ЭСФ № " +
        invoice.batch.number +
        ", стр. " +
        invoice.batch.lines.join(", ") +
        " (" +
        [lot.source.ТипПроисхождения, lot.source.НомерЗаявленияВРамкахТС].filter(Boolean).join(", ") +
        ")",
    );
    remaining -= take;
  }
  return parts.join(" + ");
}

export class LotSelectionError extends InputError {}

function chooseOrigin(
  lots: Lot[],
  qty: number,
  previous: string | undefined,
  lastKey: string,
  field: string,
  name: string,
  d: Snapshot,
): OriginChoice | "split" | undefined {
  const profile = (lot: Lot) => origin(lot.source, lot.invoice?.row.ПризнакПроисхождения);
  const first = lots[0];
  if (!first?.invoice) {
    if (d.lotChoices?.[field])
      throw new LotSelectionError("Для выбранной партии «" + name + "» больше нет остатка.");
    return;
  }
  const sameLot = first.key === lastKey && profile(first) === previous;
  // При выборе следующей партии сохраняем остаток последней использованной, если дальше есть выбор.
  const afterFirst = lots.slice(1);
  const keepFirst = sameLot && first.qty < qty && new Set(afterFirst.map((l) => profile(l))).size > 1;
  const candidates = keepFirst ? afterFirst : lots;
  const ordered = (selected: Lot) => [
    ...(keepFirst ? [first] : []),
    selected,
    ...candidates.filter((lot) => lot !== selected),
  ];
  const selectedKey = d.lotChoices?.[field];
  if (selectedKey) {
    const number = selectedKey.match(/ЭСФ\s*(?:№|номер|#)?\s*([\p{L}\d./_-]+)/iu)?.[1];
    const position = selectedKey.match(/стр(?:ока|оке|оку|\.)?\s*(?:№\s*)?(\d+)/iu)?.[1];
    const matched = candidates.filter(
      (lot) =>
        lot.key === selectedKey.toLowerCase() ||
        (number &&
          lot.invoice?.batch.number.toLowerCase() === number.toLowerCase() &&
          (!position || lot.invoice.batch.lines.includes(Number(position)))),
    );
    if (matched.length > 1)
      throw new LotSelectionError("Уточните строку ЭСФ или ссылку на партию «" + name + "».");
    const selected = matched[0];
    if (!selected)
      throw new LotSelectionError("Выбранная партия «" + name + "» изменилась. Пересмотрите остатки.");
    lots.splice(0, lots.length, ...ordered(selected));
    return;
  }
  if (sameLot && first.qty >= qty) return;
  const profiles = new Set(candidates.map(profile));
  if (profiles.size < 2) return;
  // Если выбор одной партии не определяет разбивку, бухгалтер видит весь исходный
  // расход в черновике и может изменить количества непосредственно в 1С.
  const remaining = qty - (keepFirst ? first.qty : 0);
  if (candidates.length > 2 && candidates.some((lot) => lot.qty < remaining)) return "split";
  if (previous && candidates[0]!.qty >= remaining && profile(candidates[0]!) === previous) return;
  // Сначала физическая партия по истории расхода, затем прежнее происхождение и другие
  // варианты. Несколько ЭСФ с теми же реквизитами дают одну альтернативу.
  const alternatives = new Map<string, Lot>();
  for (const lot of candidates) {
    const key = profile(lot);
    if (!alternatives.has(key)) alternatives.set(key, lot);
  }
  const firstCandidate = candidates[0]!;
  const previousLot = previous && alternatives.get(previous);
  const offered = [
    ...new Set([firstCandidate, ...(previousLot ? [previousLot] : []), ...alternatives.values()]),
  ].slice(0, 3);
  const availability =
    previous && !profiles.has(previous) ? " Прошлое происхождение с теми же реквизитами недоступно." : "";
  return {
    field,
    allow_custom: true,
    question:
      "Какую партию использовать для «" +
      name +
      "»?" +
      (keepFirst
        ? " Из прежней партии списывается " +
          first.qty / 1e6 +
          ", осталось распределить " +
          (qty - first.qty) / 1e6 +
          "."
        : "") +
      availability +
      (offered.length < candidates.length
        ? " Можно указать другую доступную партию по ссылке или номеру и строке ЭСФ."
        : ""),
    options: offered.map((lot, index) => {
      const key = profile(lot);
      const src = lot.source,
        invoice = lot.invoice!;
      return {
        value: lot.key,
        recommended: index === 0,
        hint: allocation(ordered(lot), qty),
        label: [
          index === 0 ? "Исходное распределение" : "",
          key === previous
            ? lot.key === lastKey
              ? "Как в прошлый раз"
              : "Прежние реквизиты происхождения"
            : "",
          "ЭСФ № " + invoice.batch.number,
          "стр. " + invoice.batch.lines.join(", "),
          str(src.ТипПроисхождения),
          d.countryCodes[ref(src.СтранаПроисхожденияТовара_Key)],
          "признак " + str(invoice.row.ПризнакПроисхождения),
          str(src.ТипПошлины),
          src.НомерЗаявленияВРамкахТС && "заявление " + str(src.НомерЗаявленияВРамкахТС),
          src.НомерПозицииВДекларацииИлиЗаявлении && "поз. " + str(src.НомерПозицииВДекларацииИлиЗаявлении),
        ]
          .filter(Boolean)
          .join(" · "),
      };
    }),
  };
}

export function buildEdvs(d: Snapshot) {
  const choices: OriginChoice[] = [];
  let splitAllocation = false;
  const reviewItems = new Set<string>();
  const k = d.kit;
  validateKit(k, str(k.Организация_Key));
  const problems: string[] = [];
  const history = d.history
    .filter((h) => str(h.Date) < d.at)
    .sort((a, b) => str(b.Date).localeCompare(str(a.Date)) || str(b.Ref_Key).localeCompare(str(a.Ref_Key)));
  const productRef = ref(k.Номенклатура_Key);
  const previousProduct =
    history.flatMap((h) => rows(h.Товары)).find((r) => sameRef(r.Товар, productRef)) ?? {};
  const previous = new Map<string, Row>();
  const lastBatchRow = new Map<string, Row>();
  for (const h of history) {
    const sorted = [...rows(h.ИсходныеТовары)].sort((a, b) => Number(b.LineNumber) - Number(a.LineNumber));
    for (const r of sorted) {
      const item = str(r.Товар);
      const key = componentKey(item, r.ЕдиницаИзмерения_Key);
      if (!previous.has(key)) previous.set(key, r);
      if (!lastBatchRow.has(item) && ref(r.ИсточникПроисхождения_Key)) lastBatchRow.set(item, r);
    }
  }
  const lines = invoiceLines(d);
  const inputs: Row[] = [];
  const batches: Batch[] = [];
  const groups = new Map<string, { item: string; unit: string; qty: number }>();
  for (const row of rows(k.Комплектующие)) {
    const item = ref(row.Номенклатура_Key),
      unit = ref(row.ЕдиницаИзмерения_Key);
    const qty = quantity(row.Количество);
    if (!item || !unit || !qty)
      throw new InputError("В строке комплектации отсутствуют товар, единица или количество.");
    const key = componentKey(item, unit);
    const group = groups.get(key) ?? { item, unit, qty: 0 };
    group.qty += qty;
    groups.set(key, group);
  }
  const costs = new Map<string, { sum: number; qty: number }>();
  for (const p of d.postings) {
    if (p.Active === false || !sameRef(p.ExtDimensionDr1, productRef)) continue;
    const item = ref(p.ExtDimensionCr1);
    const key = p.edvsUnit ? componentKey(item, p.edvsUnit) : item;
    const cost = costs.get(key) ?? { sum: 0, qty: 0 };
    cost.sum += cents(p.Сумма);
    cost.qty += quantity(p.КоличествоCr);
    costs.set(key, cost);
  }
  const expectedCost = [...costs.values()].reduce((total, p) => total + p.sum, 0);
  const itemsInKit = new Set([...groups.values()].map((g) => g.item));
  if ([...costs.keys()].some((key) => !itemsInKit.has(key.split("/")[0]!)))
    problems.push("В проводках выпуска есть номенклатура, отсутствующая среди комплектующих.");
  for (const { item, unit, qty } of groups.values()) {
    const card = d.items[item] ?? {};
    const prior = previous.get(componentKey(item, unit));
    const name = str(card.Description || prior?.ТоварНаименование);
    const label = name || item;
    const perUnit = costs.get(componentKey(item, unit));
    const cost = perUnit ?? costs.get(item);
    if (
      !cost ||
      cost.qty !== qty ||
      (!perUnit && [...groups.values()].some((g) => g.item === item && g.unit !== unit))
    ) {
      problems.push("Проводки комплектации не подтверждают стоимость и количество — " + label + ".");
      continue;
    }
    const itemBalances = d.balances.filter(
      (b) =>
        sameRef(b.Организация_Key, k.Организация_Key) &&
        sameRef(b.Склад_Key, d.sender.СкладОтправитель_Key) &&
        sameRef(b.Номенклатура, item),
    );
    const priorBatch = lastBatchRow.get(item);
    const lastKey = ref(priorBatch?.ИсточникПроисхождения_Key);
    const last = lines.get(lastKey);
    const hasBatches = itemBalances.some(carriesBatch);
    const { eligible, incomplete, lots } = physicalLots(
      itemBalances,
      item,
      unit,
      lines,
      d.sources,
      hasBatches,
    );
    lots.sort((a, b) => {
      if (!a.invoice || !b.invoice) return Number(!a.invoice) - Number(!b.invoice);
      return (
        priority(a.invoice, last) - priority(b.invoice, last) ||
        compareInvoice(a.invoice, b.invoice) ||
        a.invoice.lastLine - b.invoice.lastLine ||
        a.key.localeCompare(b.key)
      );
    });
    if (!hasBatches && !eligible.length && !incomplete && card.ПризнакУчетаНаВиртуальномСкладе === false) {
      lots.push({ source: {}, key: "", qty });
    }
    const previousOrigin =
      priorBatch && (priorBatch.ТипПроисхождения || last)
        ? origin(
            { ...d.sources[lastKey], ...priorBatch },
            priorBatch.ПризнакПроисхождения ?? last?.row.ПризнакПроисхождения,
          )
        : undefined;
    const field = "lot_" + item + "_" + unit;
    const choiceName = name || str(lots[0]?.invoice?.row.ТоварНаименование) || label;
    const choice = chooseOrigin(lots, qty, previousOrigin, lastKey, field, choiceName, d);
    if (choice) reviewItems.add(item);
    if (choice === "split") splitAllocation = true;
    else if (choice) choices.push(choice);
    let left = qty;
    for (const lot of lots) {
      if (!left) break;
      const take = Math.min(lot.qty, left);
      const src = lot.source;
      const country = ref(src.СтранаПроисхожденияТовара_Key || (lot.key ? "" : d.kz));
      const gs = Object.hasOwn(card, "ГСВС_Key")
        ? ref(card.ГСВС_Key)
        : ref(src.ГСВС_Key) || ref(prior?.ГСВС_Key);
      const row: Row = {
        ...common,
        LineNumber: inputs.length + 1,
        Товар: item,
        ТоварНаименование: name || str(lot.invoice?.row.ТоварНаименование),
        ЕдиницаИзмерения_Key: unit,
        ЕдиницаИзмеренияКод: d.unitCodes[unit] || str(prior?.ЕдиницаИзмеренияКод),
        УдалитьКодКПВЭД: "",
        ТипПроисхождения: "ПроисхождениеНеопределено",
        КодТНВЭД: Object.hasOwn(card, "КодТНВЭД")
          ? str(card.КодТНВЭД)
          : str(src.КодТНВЭД) || str(prior?.КодТНВЭД),
        ГСВС_Key: gs || ZERO,
        GTIN: Object.hasOwn(card, "GTIN") ? str(card.GTIN) : str(src.GTIN) || str(prior?.GTIN),
        СтранаПроисхожденияТовара_Key: country || ZERO,
        СтранаПроисхожденияТовараКод:
          d.countryCodes[country] ?? (country && sameRef(country, d.kz) ? "KZ" : ""),
        СоставнойКодГСВС:
          d.goodsCodes[gs] ??
          ((gs && gs === ref(src.ГСВС_Key) ? str(src.ГСВСТоварПартии) : "") ||
            (gs && gs === ref(prior?.ГСВС_Key) ? str(prior?.СоставнойКодГСВС) : "")),
        ИсточникПроисхождения_Key: lot.key || ZERO,
        ПризнакПроисхождения: str(lot.invoice?.row.ПризнакПроисхождения),
        Количество: take / 1e6,
        Цена: proportion(cost.sum, 1e6, qty) / 100,
        ФизическаяМетка: str(src.МеткаТовара),
        ДатаСертификатаПроисхождения:
          src.ДатаСертификатаПроисхожденияТовара ?? common.ДатаСертификатаПроисхождения,
      };
      for (const f of sourceFields) if (src[f] != null) row[f] = src[f];
      left -= take;
      // Каждая партия округляется независимо. Итоги двух таблиц могут различаться на копейки.
      row.Сумма = proportion(cost.sum, take, qty) / 100;
      if (
        !row.ТоварНаименование ||
        (lot.key && !row.ЕдиницаИзмеренияКод) ||
        (gs && !row.СоставнойКодГСВС) ||
        (country && !row.СтранаПроисхожденияТовараКод)
      )
        problems.push("Неполные реквизиты комплектующего «" + label + "».");
      inputs.push(row);
      const batch = lot.invoice?.batch ?? { ref: "", number: "", lines: [] };
      batches.push(lot.available ? { ...batch, available: lot.available } : batch);
    }
    if (left)
      problems.push(
        "«" +
          label +
          "»: нужно " +
          qty / 1e6 +
          ", на виртуальном складе " +
          eligible.reduce((sum, b) => sum + quantity(b.КоличествоBalance), 0) / 1e6 +
          " в единице комплектации." +
          (incomplete
            ? " Не удалось подтвердить количество или реквизиты партии. Подтверждено по партиям: " +
              (qty - left) / 1e6 +
              "."
            : ""),
      );
  }

  const item = d.items[productRef] ?? {};
  const unit = ref(k.ЕдиницаИзмерения_Key);
  const gs = ref(Object.hasOwn(item, "ГСВС_Key") ? item.ГСВС_Key : previousProduct.ГСВС_Key);
  const product: Row = {
    ...common,
    LineNumber: 1,
    Товар: productRef,
    ТоварНаименование: str(item.Description || previousProduct.ТоварНаименование),
    ЕдиницаИзмерения_Key: unit,
    ЕдиницаИзмеренияКод:
      d.unitCodes[unit] ||
      (sameRef(previousProduct.ЕдиницаИзмерения_Key, unit) ? str(previousProduct.ЕдиницаИзмеренияКод) : ""),
    ГСВС_Key: gs || ZERO,
    СоставнойКодГСВС:
      d.goodsCodes[gs] ??
      (gs && gs === ref(previousProduct.ГСВС_Key) ? str(previousProduct.СоставнойКодГСВС) : ""),
    КодТНВЭД: str(Object.hasOwn(item, "КодТНВЭД") ? item.КодТНВЭД : previousProduct.КодТНВЭД),
    GTIN: str(Object.hasOwn(item, "GTIN") ? item.GTIN : previousProduct.GTIN),
    СтранаПроисхожденияТовараКод: "KZ",
    СтранаПроисхожденияТовара_Key: d.kz || ZERO,
    ТипПроисхождения: "Производство",
    ПризнакПроисхождения: "4",
    ИсточникПроисхождения_Key: ZERO,
    ИсточникПроисхожденияПолучатель_Key: ZERO,
    ДополнительныйИдентификаторПолучатель: 0,
    Количество: Number(k.Количество),
    Цена: proportion(expectedCost, 1e6, quantity(k.Количество)) / 100,
    Сумма: expectedCost / 100,
  };
  const missing = [
    !product.ТоварНаименование && "наименование",
    (!unit || !product.ЕдиницаИзмеренияКод) && "код единицы измерения",
    (!gs || !product.СоставнойКодГСВС) && "код ГСВС",
    !product.КодТНВЭД && "код ТН ВЭД",
    !d.kz && "страна производства",
  ].filter(Boolean);
  if (missing.length)
    problems.push(
      "В карточке изделия «" +
        (product.ТоварНаименование || "комплектация № " + str(k.Number)) +
        "» " +
        (missing.length === 1 ? "отсутствует " : "отсутствуют ") +
        missing.join(", ") +
        ".",
    );
  const document: Row = {
    ...d.sender,
    Date: d.at,
    Организация_Key: k.Организация_Key,
    ТипФормы: "Детализация",
    ВидДетализации: "Комплектация",
    Статус: "Созданный",
    Состояние: "НеПодлежитОтправке",
    ПрефиксВидаДокумента: "КН",
    НомерПакета: "01",
    ВерсияУТТН: 0,
    КорректировкаИП: false,
    СкладПолучатель_Key: ZERO,
    СкладПолучательИдентификатор: 0,
    СкладПолучательНаименование: "",
    ДокументОснование: k.Ref_Key,
    ДокументОснование_Type: typeOf(KIT),
    НомерУчетногоДокумента: k.Number,
    ДатаИсходногоДокумента: str(k.Date).slice(0, 10) + "T00:00:00",
    Комментарий: String(k.Комментарий ?? ""),
    Товары: [product],
    ИсходныеТовары: inputs,
    ОбщаяСуммаТоваров: product.Сумма,
    ОбщаяСуммаИсходныхТоваров: inputs.reduce((n, r) => n + cents(r.Сумма), 0) / 100,
  };
  if (
    !ref(document.СкладОтправитель_Key) ||
    !Number(document.СкладОтправительИдентификатор) ||
    !document.СкладОтправительНаименование ||
    ["Наименование", "Идентификатор", "Адрес"].some((f) => !str(document["Отправитель" + f]))
  )
    problems.push("Уточните реквизиты организации и виртуального склада-отправителя.");
  return {
    plan: { document, batches, ...(splitAllocation ? { reviewItems: [...reviewItems] } : {}) },
    problems: [...new Set(problems)],
    choices: splitAllocation ? [] : choices,
  };
}
