import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { guard } from "./_shared.js";
import { InputError } from "../errors.js";
import type { ODataEntity } from "../types/odata.js";

// Разные operationId одного импорта могут прийти одновременно из нескольких сессий HTTP.
const confirmations = new Map<string, Promise<void>>();
export function importTool(
  ctx: ServerContext,
  name: string,
  args: { database?: string | undefined; confirm: boolean },
  work: (conn: Connection) => Promise<CallToolResult>,
) {
  return guard(name, async () => {
    const conn = ctx.db(args.database);
    if (!args.confirm) return work(conn);
    const key = conn.cfg.baseUrl;
    const result = (confirmations.get(key) ?? Promise.resolve()).then(() => work(conn));
    const finished = result.then(
      () => {},
      () => {},
    );
    confirmations.set(key, finished);
    try {
      return await result;
    } finally {
      if (confirmations.get(key) === finished) confirmations.delete(key);
    }
  });
}

export const RECEIPT = "Document_ПоступлениеТоваровУслуг";
export const ITEM = "Catalog_Номенклатура";
export const PARTY = "Catalog_Контрагенты";
export const CONTRACT = "Catalog_ДоговорыКонтрагентов";
export const UNIT = "Catalog_КлассификаторЕдиницИзмерения";
export const guid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Нужна ссылка 1С (GUID)");
export const stringOf = (v: unknown) => String(v ?? "").trim();
export const refOf = (v: unknown) => {
  const s = stringOf(v).toLowerCase();
  return s === "00000000-0000-0000-0000-000000000000" ? "" : s;
};
export const rowsOf = (doc: ODataEntity, section: string): ODataEntity[] =>
  Array.isArray(doc[section]) ? (doc[section] as ODataEntity[]) : [];

export function requiredRef(value: unknown, label: string): string {
  const ref = refOf(value);
  if (!ref || !guid.safeParse(ref).success) throw new InputError(`Уточните ${label}: в 1С нет ссылки.`);
  return ref;
}

export function positive(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new InputError(`Уточните ${label}: нужно число больше нуля.`);
  return n;
}

export function cents(value: number): number {
  const scaled = value * 100;
  return Math.round(scaled + Number.EPSILON * Math.max(1, Math.abs(scaled)));
}

export function moneyCents(value: unknown, label: string) {
  const amount = positive(value, label);
  const rounded = cents(amount);
  if (
    !Number.isSafeInteger(rounded) ||
    Math.abs(amount * 100 - rounded) > Number.EPSILON * Math.max(1, rounded)
  )
    throw new InputError(`Проверьте ${label}: сумма должна быть указана с точностью до копейки.`);
  return rounded;
}

export function checkLine(quantity: unknown, price: unknown, amount: unknown, line: number) {
  const qty = positive(quantity, `количество в строке ${line}`);
  const unitPrice = positive(price, `цену в строке ${line}`);
  const sum = positive(amount, `сумму в строке ${line}`);
  if (cents(qty * unitPrice) !== moneyCents(sum, `сумму строки ${line}`))
    throw new InputError(
      `Строка ${line}: количество × цена не совпадает с суммой ${sum}. Сверьте с ТОРГ-12.`,
    );
  return { qty, price: unitPrice, sum };
}

export const weightSchema = z.object({
  line: z.number().int().positive().describe("LineNumber строки поступления"),
  grossKg: z.number().positive().describe("Масса брутто всей строки по ТОРГ-12, кг"),
});
export type Weight = z.infer<typeof weightSchema>;

export function weightsByLine(goods: ODataEntity[], weights: Weight[]) {
  const result = new Map<number, number>();
  const lines = new Set(goods.map((g) => Number(g.LineNumber)));
  if (lines.size !== goods.length || [...lines].some((n) => !Number.isInteger(n) || n < 1))
    throw new InputError("В поступлении не уникальны номера строк товаров. Уточните поступление.");
  for (const w of weights) {
    if (!lines.has(w.line) || result.has(w.line))
      throw new InputError(
        `Проверьте массу брутто: строка ${w.line} повторяется или отсутствует в поступлении.`,
      );
    result.set(w.line, positive(w.grossKg, `массу брутто строки ${w.line} в кг`));
  }
  const missing = [...lines].filter((n) => !result.has(n));
  if (missing.length)
    throw new InputError(
      `Укажите массу брутто в кг по ТОРГ-12 для строк поступления: ${missing.join(", ")}.`,
    );
  return result;
}

export const invoiceLineSchema = z.object({
  article: z.string().min(1),
  quantity: z.number().positive(),
  price: z.number().positive(),
  amount: z.number().positive(),
  grossKg: z.number().positive(),
});
type InvoiceLine = z.infer<typeof invoiceLineSchema>;

/** Сверка по артикулу и учётным данным также работает при другом порядке строк в накладной. */
export function invoiceWeights(
  goods: ODataEntity[],
  items: Map<string, ODataEntity>,
  lines: InvoiceLine[],
  total: unknown,
  invoiceTotal: unknown,
): Weight[] {
  if (lines.length !== goods.length || moneyCents(invoiceTotal, "итог ТОРГ-12") !== cents(Number(total)))
    throw new InputError("Число строк или итог ТОРГ-12 расходятся с поступлением. Сверьте основание.");
  const signature = (article: string, qty: unknown, price: unknown, amount: unknown) =>
    JSON.stringify([article, Number(qty), Number(price), cents(Number(amount))]);
  const grouped = new Map<string, number[]>();
  for (const l of lines) {
    const k = signature(l.article, l.quantity, l.price, l.amount);
    const group = grouped.get(k);
    if (group) group.push(l.grossKg);
    else grouped.set(k, [l.grossKg]);
  }
  return goods.map((g) => {
    const article = stringOf(items.get(refOf(g.Номенклатура_Key))?.Артикул);
    const matches = grouped.get(signature(article, g.Количество, g.Цена, g.Сумма));
    if (!matches?.length)
      throw new InputError(
        `Строка поступления ${g.LineNumber}, артикул ${article}: нет совпадения по количеству, цене и сумме в ТОРГ-12.`,
      );
    if (new Set(matches).size > 1)
      throw new InputError(
        `Артикул ${article} повторяется с разными массами. Укажите массу брутто по номерам строк поступления.`,
      );
    return { line: Number(g.LineNumber), grossKg: matches.pop()! };
  });
}

export const decisionSchema = z.object({
  line: z.number().int().positive(),
  section: z.enum(["ВС", "ЭК"]).optional(),
  origin: z
    .string()
    .regex(/^[1-6]$/)
    .optional(),
});
export type LineDecision = z.infer<typeof decisionSchema>;

const VS = "ТоварыВС";
const EK = "ТоварыЭкспортныйКонтроль";
type Section = typeof VS | typeof EK;
const sections = [VS, EK] as const;
// Наблюдавшиеся однозначные коды служат запасным вариантом после истории этой организации.
const observed = new Map<string, Section>([
  ...["8481801100", "8481900000", "8481801900", "7020008000"].map((c) => [c, EK] as const),
  ...["7324900009", "3922900000", "7418200000", "6910900000", "3922100000"].map((c) => [c, VS] as const),
]);

export function importTables(
  goods: ODataEntity[],
  items: Map<string, ODataEntity>,
  units: Map<string, string>,
  weights: Map<number, number>,
  history: ODataEntity[],
  sample: ODataEntity,
  vat: string,
  total: unknown,
  decisions: LineDecision[] = [],
) {
  const byLine = new Map(decisions.map((d) => [d.line, d]));
  if (byLine.size !== decisions.length || decisions.some((d) => !weights.has(d.line)))
    throw new InputError("Сверьте номера строк с уточнениями по разделу или происхождению.");
  const evidence = history.flatMap((doc) =>
    sections.flatMap((section) => rowsOf(doc, section).map((row) => ({ section, row, doc }))),
  );
  const perItem = new Map<string, typeof evidence>();
  const perCode = new Map<string, typeof evidence>();
  for (const e of evidence) {
    for (const [index, key] of [
      [perItem, refOf(e.row.Товар)],
      [perCode, stringOf(e.row.КодТНВЭД)],
    ] as const) {
      const group = index.get(key);
      if (group) group.push(e);
      else index.set(key, [e]);
    }
  }
  const sampleNums = sections.map((s) => rowsOf(sample, s).map((r) => Number(r.НомерСтрокиСНТ)));
  const numbered = sampleNums.flat();
  const continuous = sampleNums.every((ns) => ns.length > 0) && new Set(numbered).size === numbered.length;
  const tables: Record<Section, ODataEntity[]> = { [VS]: [], [EK]: [] };
  let sumCents = 0;
  for (const [i, g] of goods.entries()) {
    const n = Number(g.LineNumber);
    const ref = refOf(g.Номенклатура_Key);
    const item = items.get(ref);
    if (!item || item.DeletionMark || item.IsFolder)
      throw new InputError(`Не найдена номенклатура строки ${n} поступления.`);
    const name = stringOf(item.НаименованиеПолное) || stringOf(item.Description);
    const code = stringOf(item.КодТНВЭД);
    if (!/^\d{10}$/.test(code))
      throw new InputError(`Уточните код ТН ВЭД для строки ${n} «${name}» в номенклатуре.`);
    const sameItem = (perItem.get(ref) ?? []).filter((e) => stringOf(e.row.КодТНВЭД) === code);
    const byCode = perCode.get(code) ?? [];
    const choices = new Set((sameItem.length ? sameItem : byCode).map((e) => e.section));
    // Код с известными разными разделами нельзя классифицировать по другому товару.
    const decision = byLine.get(n);
    let section: Section | undefined;
    if (sameItem.length || code !== "6810990000") {
      if (choices.size === 1) section = [...choices][0];
      if (!choices.size) section = observed.get(code);
    }
    if (decision?.section) {
      const selected = decision.section === "ЭК" ? EK : VS;
      if (section && section !== selected)
        throw new InputError(
          `Уточнённый раздел строки ${n} расходится с данными о товаре ${name}. Проверьте ТН ВЭД ${code}.`,
        );
      section = selected;
    }
    if (!section)
      throw new InputError(
        `Уточните раздел ВС или экспортный контроль для строки ${n} «${name}», ТН ВЭД ${code}: нет однозначного образца.`,
      );
    const sampleRows = rowsOf(sample, section);
    const origins = (rows: ODataEntity[]) => [
      ...new Set(rows.map((r) => stringOf(r.ПризнакПроисхождения)).filter(Boolean)),
    ];
    const exactOrigin = sameItem.find((e) => stringOf(e.row.ПризнакПроисхождения));
    if (decision?.origin && exactOrigin && stringOf(exactOrigin.row.ПризнакПроисхождения) !== decision.origin)
      throw new InputError(
        `Уточнённый признак происхождения строки ${n} расходится с прошлой СНТ по этому товару.`,
      );
    let candidates = origins(sampleRows.filter((r) => stringOf(r.КодТНВЭД) === code));
    if (!candidates.length) candidates = origins(sampleRows);
    if (!candidates.length) candidates = origins(sections.flatMap((s) => rowsOf(sample, s)));
    const origin =
      decision?.origin ??
      (exactOrigin
        ? stringOf(exactOrigin.row.ПризнакПроисхождения)
        : candidates.length === 1
          ? candidates[0]
          : undefined);
    if (!origin) throw new InputError(`Уточните признак происхождения строки ${n} «${name}».`);
    const unit = requiredRef(
      refOf(g.ЕдиницаИзмерения_Key) || item.БазоваяЕдиницаИзмерения_Key,
      `единицу измерения строки ${n}`,
    );
    const unitCode = units.get(unit);
    if (!unitCode) throw new InputError(`Уточните код единицы измерения строки ${n} «${name}».`);
    const line = checkLine(g.Количество, g.Цена, g.Сумма, n);
    sumCents += cents(line.sum);
    const rowNo = continuous ? i + 1 : tables[section].length + 1;
    tables[section].push({
      LineNumber: String(tables[section].length + 1),
      НомерСтрокиСНТ: rowNo,
      Товар: ref,
      Товар_Type: `StandardODATA.${ITEM}`,
      ТоварНаименование: name,
      ПризнакПроисхождения: origin,
      ЕдиницаИзмерения_Key: unit,
      ЕдиницаИзмеренияКод: unitCode,
      КодТНВЭД: code,
      GTIN: stringOf(item.КодНацКаталога),
      КоэффициентПересчета: 1,
      Количество: line.qty,
      Цена: line.price,
      СуммаБезНалогов: line.sum,
      Сумма: line.sum,
      ОборотПоРеализации: line.sum,
      СтавкаНДС_Key: vat,
      БезНДС: false,
      ДополнительныйИдентификатор: "0",
      ДополнительныйИдентификаторПолучатель: "0",
      ВесНетто: weights.get(n),
    });
  }
  if (sumCents !== moneyCents(total, "сумму поступления"))
    throw new InputError(
      `Итог строк ${sumCents / 100} RUB расходится с итогом поступления ${total} RUB. Сверьте суммы.`,
    );
  return { ...tables, Товары: [], ЕстьТоварыЭК: tables[EK].length > 0, СуммаДокумента: sumCents / 100 };
}
