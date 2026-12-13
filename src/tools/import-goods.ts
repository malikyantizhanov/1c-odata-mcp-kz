import { guidOf } from "../odata/guid.js";
import { wrapExecution } from "../odata/write-operation-context.js";
import { lineOrigin, lineTariff, SntQuestions, type SntForm } from "./snt-questions.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ReconciledImport, importFactFields } from "../odata/write-journal.js";
import { guard, ok } from "./_shared.js";
import { InputError } from "../errors.js";
import type { ODataEntity } from "../types/odata.js";

// Разные operationId одного импорта могут прийти одновременно из нескольких сессий HTTP.
const confirmations = new Map<string, Promise<void>>();
export function importTool(
  ctx: ServerContext,
  name: string,
  args: { database?: string | undefined; confirm: boolean } & Record<string, unknown>,
  work: (
    conn: Connection,
    identity: string[],
    confirm: boolean,
    questionBasis: (doc: ODataEntity) => void,
  ) => Promise<CallToolResult>,
) {
  return guard(name, async () => {
    const conn = ctx.db(args.database);
    const fields =
      name === "write.snt.create_import_draft" || name === "write.snt.create_draft"
        ? ["basisRef"]
        : name === "write.purchase.create_import_receipt"
          ? ["organizationRef", "supplierRef", "invoiceDate", "invoiceNumber"]
          : name === "write.catalog.copy_import_item"
            ? ["article"]
            : [];
    const identity = [
      name,
      ...fields.map((k) => {
        const value = stringOf(args[k]).normalize().toUpperCase();
        return k.endsWith("Ref") ? value.replace(/^\{(.+)\}$/, "$1") : value;
      }),
    ];
    const run = async (execute?: () => Promise<CallToolResult>) => {
      const confirming = args.confirm || !!execute;
      let basis: ODataEntity | undefined;
      const questionBasis = (doc: ODataEntity) => {
        basis = {
          ref: doc.Ref_Key,
          number: doc.Number,
          date: stringOf(doc.Date).slice(0, 10),
          lines: doc.Товары ?? [],
        };
      };
      try {
        if (execute) return await execute();
        return await work(conn, identity, args.confirm, questionBasis);
      } catch (error) {
        if (error instanceof SntQuestions && !args.confirm)
          return ok({
            dryRun: true,
            ready: false,
            note: error.message,
            questions: error.questions,
            ...(basis ? { basis } : {}),
          });
        if (!(error instanceof ReconciledImport)) throw error;
        const actual = error.actual;
        const fact = await work(conn, identity, false, questionBasis).catch(() => undefined);
        if (fact?.structuredContent?.existing) {
          const problem = confirming ? await conn.client.agreedImportDifference(actual) : undefined;
          return ok({ ...fact.structuredContent, dryRun: !confirming, ...(problem ? { problem } : {}) });
        }
        return ok({
          existing: true,
          created: false,
          ready: false,
          dryRun: !confirming,
          ref: actual.Ref_Key,
          number: actual.Number,
          code: actual.Code,
          ...importFactFields(actual),
          payload: actual,
          problem:
            "В 1С найдена предыдущая запись " +
            stringOf(actual.НомерСНТ || actual.Number || actual.Code) +
            " по ссылке. Сверьте её реквизиты с накладной.",
        });
      }
    };
    if (!args.confirm) {
      const result = await run();
      wrapExecution((execute) => serialize(() => run(execute)));
      return result;
    }
    return serialize(run);

    async function serialize(task: () => Promise<CallToolResult>) {
      // Номера СНТ одной базы назначаются последовательно. Остальные записи независимы по ключу.
      const key = JSON.stringify([
        conn.cfg.baseUrl,
        name === "write.snt.create_import_draft" || name === "write.snt.create_draft"
          ? "Document_СНТ"
          : identity,
      ]);
      const result = (confirmations.get(key) ?? Promise.resolve()).then(task);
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
  const s = guidOf(stringOf(v)).toLowerCase();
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

export function invoiceOrder(lines: InvoiceLine[]) {
  return (
    "Порядок строк " +
    createHash("sha256")
      .update(JSON.stringify(lines.map((l) => [l.article, l.quantity, l.price, l.amount, l.grossKg])))
      .digest("hex")
  );
}

export function goodsSignature(goods: ODataEntity[], itemKey: string) {
  return JSON.stringify(
    goods
      .map((r) =>
        [
          requiredRef(r[itemKey], "номенклатуру"),
          positive(r.Количество, "количество"),
          positive(r.Цена, "цену"),
          moneyCents(r.Сумма, "сумму строки"),
        ].join("|"),
      )
      .sort(),
  );
}

/** Сверка по артикулу и учётным данным также работает при другом порядке строк в накладной. */
export function invoiceWeights(
  goods: ODataEntity[],
  items: Map<string, ODataEntity>,
  lines: InvoiceLine[],
  total: unknown,
  invoiceTotal: unknown,
  weights: Weight[] = [],
  knownOrder = false,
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
  const explicit = weights.length ? weightsByLine(goods, weights) : undefined;
  return goods.map((g, index) => {
    const article = stringOf(items.get(refOf(g.Номенклатура_Key))?.Артикул);
    const matches = grouped.get(signature(article, g.Количество, g.Цена, g.Сумма));
    if (!matches?.length)
      throw new InputError(
        `Строка поступления ${g.LineNumber}, артикул ${article}: нет совпадения по количеству, цене и сумме в ТОРГ-12.`,
      );
    const ordered = lines[index]!;
    const desired =
      explicit?.get(Number(g.LineNumber)) ??
      (knownOrder &&
      signature(article, g.Количество, g.Цена, g.Сумма) ===
        signature(ordered.article, ordered.quantity, ordered.price, ordered.amount)
        ? ordered.grossKg
        : undefined);
    if (desired !== undefined) {
      const found = matches.indexOf(desired);
      if (found < 0)
        throw new InputError("Уточнённая масса брутто не совпадает с массой этой строки ТОРГ-12.");
      matches.splice(found, 1);
      return { line: Number(g.LineNumber), grossKg: desired };
    }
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
type Evidence = { section: Section; row: ODataEntity; doc: ODataEntity };
// Раздел задаёт код ТН ВЭД, но правило менялось: коды смесителей шли в ВС до осени 2023 г., потом — только в ЭК,
// а разовые ручные переносы встречаются и позже. Поэтому решают последние СНТ с этим кодом, а не вся история.
const RECENT_SNTS = 3;
const newest = (a: Evidence, b: Evidence) => stringOf(b.doc.Date).localeCompare(stringOf(a.doc.Date));
/** Значение, единое для всех строк последних СНТ с этими свидетельствами; разнобой — undefined. */
function recentValue(evidence: Evidence[], value: (e: Evidence) => string): string | undefined {
  const known = evidence.filter((e) => value(e));
  const docs = [...new Set([...known].sort(newest).map((e) => e.doc))].slice(0, RECENT_SNTS);
  const values = new Set(known.filter((e) => docs.includes(e.doc)).map(value));
  return values.size === 1 ? [...values][0] : undefined;
}
function sectionByHistory(byCode: Evidence[], ref: string): Section | undefined {
  // Свежие СНТ расходятся — решает последнее размещение этого же товара.
  return (
    (recentValue(byCode, (e) => e.section) as Section | undefined) ??
    byCode.filter((e) => refOf(e.row.Товар) === ref).sort(newest)[0]?.section
  );
}
// Наблюдавшиеся однозначные коды служат запасным вариантом, когда кода нет в истории этой организации.
const observed = new Map<string, Section>([
  ...["8481801100", "8481900000", "8481801900", "7020008000"].map((c) => [c, EK] as const),
  ...["7324900009", "3922900000", "7418200000", "6910900000", "3922100000"].map((c) => [c, VS] as const),
]);

export function continuousSntNumbers(sample: ODataEntity) {
  const numbers = sections.map((s) => rowsOf(sample, s).map((r) => Number(r.НомерСтрокиСНТ)));
  const all = numbers.flat();
  return (
    numbers.every((group) => group.length > 0) &&
    all.every((n) => Number.isInteger(n) && n > 0) &&
    new Set(all).size === all.length
  );
}

export const importLineKey = (g: ODataEntity, item?: ODataEntity) =>
  "line." + g.LineNumber + "." + stringOf(item?.Артикул || g.Номенклатура_Key) + ".";

export function importTables(
  goods: ODataEntity[],
  items: Map<string, ODataEntity>,
  units: Map<string, string>,
  weights: Map<number, number>,
  history: ODataEntity[],
  sample: ODataEntity,
  vat: { key: string; without: boolean },
  total: unknown,
  decisions: LineDecision[] = [],
  form?: SntForm,
) {
  const byLine = new Map(decisions.map((d) => [d.line, d]));
  if (byLine.size !== decisions.length || decisions.some((d) => !weights.has(d.line)))
    throw new InputError("Сверьте номера строк с уточнениями по разделу или происхождению.");
  const evidence: Evidence[] = history.flatMap((doc) =>
    sections.flatMap((section) => rowsOf(doc, section).map((row) => ({ section, row, doc }))),
  );
  const perItem = new Map<string, Evidence[]>();
  const perCode = new Map<string, Evidence[]>();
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
  const continuous = continuousSntNumbers(sample);
  const tables: Record<Section, ODataEntity[]> = { [VS]: [], [EK]: [] };
  let sumCents = 0;
  for (const [i, g] of goods.entries()) {
    const n = Number(g.LineNumber);
    const ref = refOf(g.Номенклатура_Key);
    const item = items.get(ref);
    if (item?.Услуга) throw new InputError("В строке " + n + " поступления указана услуга. Сверьте товар.");
    if (!item || item.DeletionMark || item.IsFolder)
      throw new InputError(`Не найдена номенклатура строки ${n} поступления.`);
    const field = importLineKey(g, item);
    const name =
      stringOf(item.НаименованиеПолное) ||
      stringOf(item.Description) ||
      form?.field(
        field + "name",
        "Строка " + n + ", артикул " + stringOf(item.Артикул) + ". Какое наименование товара указать?",
      );
    if (!name && !form) throw new InputError("Уточните наименование товара в строке " + n + ".");
    const prompt = "Строка " + n + " «" + name + "». ";
    const code = lineTariff(
      form,
      field + "tariff",
      prompt,
      stringOf(item.КодТНВЭД),
      (perItem.get(ref) ?? []).map((e) => stringOf(e.row.КодТНВЭД)),
    );
    if (!code) continue;
    const sameItem = (perItem.get(ref) ?? []).filter((e) => stringOf(e.row.КодТНВЭД) === code);
    const byCode = perCode.get(code) ?? [];
    const decision = byLine.get(n);
    let section = byCode.length ? sectionByHistory(byCode, ref) : observed.get(code);
    if (decision?.section) {
      const selected = decision.section === "ЭК" ? EK : VS;
      if (section && section !== selected)
        throw new InputError(
          `Уточнённый раздел строки ${n} расходится с данными о товаре ${name}. Проверьте ТН ВЭД ${code}.`,
        );
      section = selected;
    }
    if (!section && form) {
      const selected = form.field(field + "section", prompt + "Какой раздел для ТН ВЭД " + code + "?", [
        "ВС",
        "ЭК",
      ]);
      if (selected) section = selected === "ЭК" ? EK : VS;
      else continue;
    }
    if (!section)
      throw new InputError(
        `Уточните раздел ВС или экспортный контроль для строки ${n} «${name}», ТН ВЭД ${code}: ` +
          (byCode.length
            ? "в последних СНТ этот код был в обоих разделах."
            : "в прошлых СНТ организации этого кода нет."),
      );
    const sampleRows = rowsOf(sample, section);
    const origins = (rows: ODataEntity[]) => [
      ...new Set(rows.map((r) => stringOf(r.ПризнакПроисхождения)).filter(Boolean)),
    ];
    let candidates = origins(sampleRows.filter((r) => stringOf(r.КодТНВЭД) === code));
    // Признак другого раздела не подходит: в ЭК и ВС он у одних и тех же кодов разный.
    if (!candidates.length) candidates = origins(sampleRows);
    // Признак, как и раздел, задаёт код: в последних СНТ он един для кода в разделе, а у самого товара бывал другим.
    const inSection = byCode.filter((e) => e.section === section && stringOf(e.row.ПризнакПроисхождения));
    const attribute = (e: Evidence) => stringOf(e.row.ПризнакПроисхождения);
    const knownOrigin =
      decision?.origin ??
      recentValue(inSection, attribute) ??
      recentValue(
        sameItem.filter((e) => e.section === section),
        attribute,
      ) ??
      (!inSection.length && candidates.length === 1 ? candidates[0] : undefined);
    const origin = lineOrigin(form, field + "origin", prompt, knownOrigin);
    if (!origin && form) continue;
    if (!origin) throw new InputError(`Уточните признак происхождения строки ${n} «${name}».`);
    const unit = requiredRef(
      refOf(g.ЕдиницаИзмерения_Key) || item.БазоваяЕдиницаИзмерения_Key,
      `единицу измерения строки ${n}`,
    );
    const unitCode =
      units.get(unit) ||
      form?.field(field + "unitCode", prompt + "Какой код у единицы измерения?", [], (v) =>
        /^\d{3,4}$/.test(v),
      );
    if (!unitCode && form) continue;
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
      // 1С при заполнении СНТ по поступлению ставит GTIN из карточки только в раздел ВС: в разделе ЭК он пуст
      // и при заполненном коде национального каталога (сверка с СНТ, созданными в 1С, 12.2026).
      GTIN: section === VS ? stringOf(item.КодНацКаталога) : "",
      КоэффициентПересчета: 1,
      Количество: line.qty,
      Цена: line.price,
      СуммаБезНалогов: line.sum,
      Сумма: line.sum,
      ОборотПоРеализации: line.sum,
      СтавкаНДС_Key: vat.key,
      БезНДС: vat.without,
      СтавкаНДСЧисло: 0,
      СуммаНДС: 0,
      ДополнительныйИдентификатор: "0",
      ДополнительныйИдентификаторПолучатель: "0",
      ВесНетто: weights.get(n),
    });
  }
  form?.check();
  if (sumCents !== moneyCents(total, "сумму поступления"))
    throw new InputError(
      `Итог строк ${sumCents / 100} RUB расходится с итогом поступления ${total} RUB. Сверьте суммы.`,
    );
  return { ...tables, Товары: [], ЕстьТоварыЭК: tables[EK].length > 0, СуммаДокумента: sumCents / 100 };
}
