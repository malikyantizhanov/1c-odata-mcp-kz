import { z } from "zod";
import type { Connection } from "../context.js";
import { guidValue, isEmptyReferenceValue, sameRef } from "../odata/guid.js";
import type { EntityMeta } from "../types/odata.js";
import { InputError } from "../errors.js";
import { resolveCatalogItem } from "./catalog-lookup.js";
import { resolveAccountCodes } from "./kz-flow.js";
import {
  accountLayout,
  chartOf,
  fillCompositeTypes,
  fillSubcontoTypes,
  isGuid,
  placeAnalytics,
  STAGES,
  type Stage,
} from "./subconto.js";

/**
 * Аналитика затрат в строках УЖЕ существующего документа (поступление услуг и др.): счёт затрат БУ/НУ, статья затрат,
 * подразделение, номенклатурная группа, контрагент и явные СубконтоЗатратБУ1..3 / НУ1..3. Раскладка по слотам и
 * `_Type` — по субконто счёта затрат, как в write.purchase.create_services_receipt. Только подготовка строк:
 * запись (PATCH табличной части) — в инструментах изменения строк, по dry-run/confirm.
 */
const ARTICLES = "Catalog_СтатьиЗатрат";
const DEPARTMENTS = "Catalog_ПодразделенияОрганизаций";
const GROUPS = "Catalog_НоменклатурныеГруппы";
const COUNTERPARTIES = "Catalog_Контрагенты";

/** Явные слоты субконто строки: СубконтоЗатратБУ1..3/НУ1..3, СубконтоДоходовБУn, СубконтоРасходов…n и т.п. */
export const SUBCONTO_FIELD_RE = /^Субконто\p{L}*[1-3]$/u;
const COST_SUBCONTO_RE = /^СубконтоЗатрат(БУ|НУ)[1-3]$/;

export const analyticsFields = {
  costAccount: z
    .string()
    .optional()
    .describe(
      "Счёт затрат БУ: код Типового плана ('7210', '7310') или Ref_Key. Без него берётся счёт, уже стоящий в строке. " +
        "При смене счёта прежние субконто БУ строки очищаются",
    ),
  taxCostAccount: z
    .string()
    .optional()
    .describe("Счёт затрат НУ: код Налогового плана ('7210Н') или Ref_Key; при смене субконто НУ очищаются"),
  costArticle: z
    .string()
    .optional()
    .describe(
      "Статья затрат: код (цифры, напр. 000000104 или 104), название (часть) или Ref_Key (Catalog_СтатьиЗатрат); " +
        "найти — read.catalog.list_catalog",
    ),
  department: z.string().optional().describe("Подразделение: название, код или Ref_Key"),
  nomenclatureGroup: z
    .string()
    .optional()
    .describe("Номенклатурная группа: название, код или Ref_Key — если у счёта есть такое субконто"),
  subcontoCounterparty: z
    .string()
    .optional()
    .describe("Контрагент для слота «Контрагенты» субконто: название, код или Ref_Key (Catalog_Контрагенты)"),
  subconto: z
    .record(
      z
        .string()
        .regex(
          SUBCONTO_FIELD_RE,
          "ключ — поле субконто строки: СубконтоЗатратБУ1..3, СубконтоДоходовБУ1..3 и т.п.",
        ),
      z.string(),
    )
    .optional()
    .describe(
      'Явные значения слотов: {"СубконтоЗатратБУ1":"<Ref_Key>","СубконтоДоходовБУ1":"<Ref_Key>"}. Перекрывают то, что ' +
        "подобрано по названиям; <поле>_Type сервер допишет сам — по виду субконто счёта строки (СчетЗатрат…/СчетДоходов…) " +
        "или по справочнику, где найден Ref_Key",
    ),
};

export const analyticsObject = z.object(analyticsFields);
export type LineAnalytics = z.infer<typeof analyticsObject>;

export const hasAnalytics = (a: Partial<LineAnalytics> | undefined): a is LineAnalytics =>
  !!a &&
  !!(
    a.costAccount ||
    a.taxCostAccount ||
    a.costArticle ||
    a.department ||
    a.nomenclatureGroup ||
    a.subcontoCounterparty ||
    (a.subconto && Object.keys(a.subconto).length)
  );

/** Выделяет из объекта строки поля аналитики (остальное остаётся строкой товара). */
export function pickAnalytics(l: Partial<LineAnalytics>): LineAnalytics | undefined {
  const a: Partial<LineAnalytics> = {};
  for (const k of Object.keys(analyticsFields) as Array<keyof LineAnalytics>) {
    if (l[k] !== undefined) (a as Record<string, unknown>)[k] = l[k];
  }
  return hasAnalytics(a) ? a : undefined;
}

type Row = Record<string, unknown>;
const EMPTY = "00000000-0000-0000-0000-000000000000";
const isFilled = (v: unknown): boolean =>
  typeof v === "string" && v.trim() !== "" && v.replace(/[{}']/g, "") !== EMPTY;

/** Аналитика затрат по смыслу, без номера субконто: место каждой в строке определяет счёт затрат этой строки. */
export type CostAnalytics = Partial<
  Pick<LineAnalytics, "costArticle" | "department" | "nomenclatureGroup" | "subcontoCounterparty">
>;
const COST_NAMES: Readonly<Record<string, keyof CostAnalytics>> = {
  costarticle: "costArticle",
  costitem: "costArticle",
  статьязатрат: "costArticle",
  department: "department",
  подразделение: "department",
  подразделениезатрат: "department",
  nomenclaturegroup: "nomenclatureGroup",
  номенклатурнаягруппа: "nomenclatureGroup",
  subcontocounterparty: "subcontoCounterparty",
};

/** Подсказка схемы ресурса: какие поля строки можно назвать по смыслу. */
export const COST_BY_MEANING = {
  fields: ["СтатьяЗатрат", "Подразделение", "НоменклатурнаяГруппа"],
  note: "При создании — названием, кодом или guid: место в СубконтоЗатрат определит счёт затрат строки.",
} as const;

/**
 * Поле строки — аналитика затрат по смыслу («СтатьяЗатрат», costArticle, «Подразделение»)? Только если у строк есть
 * субконто затрат, а своей колонки с этим именем нет: у начислений и ОС «Подразделение» — обычный реквизит.
 */
export function costAnalyticsName(
  name: string,
  columns: ReadonlySet<string>,
): keyof CostAnalytics | undefined {
  const bare = name.replace(/_Key$/, "");
  if (!columns.has("СубконтоЗатратБУ1") || columns.has(bare) || columns.has(`${bare}_Key`)) return undefined;
  return COST_NAMES[bare.replace(/[\s_-]+/g, "").toLowerCase()];
}

/**
 * Раскладка аналитики затрат по субконто счёта строки: статья затрат, подразделение, номенклатурная группа и
 * контрагент — ссылкой, кодом или названием. Один экземпляр на запрос: справочники и счета читаются один раз на все
 * строки. Меняет строку на месте. Возвращает предупреждения и названное, чему нет места у счёта затрат БУ.
 */
export function costAnalyticsPlacer(conn: Connection, rowMeta: EntityMeta | undefined) {
  const lookups = new Map<string, Promise<string>>();
  const lookup = (entity: string, value: string | undefined, label: string) => {
    if (!value) return Promise.resolve(undefined);
    const key = `${entity}|${value}`;
    if (!lookups.has(key))
      lookups.set(
        key,
        resolveCatalogItem(conn, entity, value, label).then((r) => r.ref),
      );
    return lookups.get(key)!;
  };
  const layouts = new Map<string, ReturnType<typeof accountLayout>>();
  const layoutOf = (stage: Stage, account: string) => {
    const name = `СчетЗатрат${stage}`;
    const chart = chartOf(rowMeta, name, stage);
    const key = `${chart}|${account}`;
    if (!layouts.has(key))
      layouts.set(
        key,
        (async () => {
          if (guidValue(account)) return accountLayout(conn, chart, account);
          const meta = { ...rowMeta, properties: [] } as unknown as EntityMeta;
          const { payload } = await resolveAccountCodes(conn, meta, { [`${name}_Key`]: account });
          return accountLayout(conn, chart, String(payload[`${name}_Key`]));
        })(),
      );
    return layouts.get(key)!;
  };
  return async (
    row: Row,
    named: CostAnalytics,
    where: string,
    opts: {
      /** Контрагент документа — в слот «Контрагенты», молча, если такого слота у счёта нет. */
      counterparty?: string | undefined;
      /** Как называется параметр счёта затрат у вызывающего — для текста ошибки. */
      account: string;
      /** Слот «Контрагенты», заполненный раньше, контрагентом документа не затирать. */
      keepFilled?: boolean;
    },
  ): Promise<{ warnings: string[]; skipped: Array<{ what: string; account: string }> }> => {
    const article = await lookup(ARTICLES, named.costArticle, "Статья затрат");
    const department = await lookup(DEPARTMENTS, named.department, "Подразделение");
    const group = await lookup(GROUPS, named.nomenclatureGroup, "Номенклатурная группа");
    const own = await lookup(COUNTERPARTIES, named.subcontoCounterparty, "Контрагент (субконто)");
    const explicit = !!(article || department || group || own);
    const want = { article, department, group, counterparty: own ?? opts.counterparty };
    const warnings: string[] = [];
    const skipped: Array<{ what: string; account: string }> = [];
    for (const stage of STAGES) {
      const account = row[`СчетЗатрат${stage}_Key`];
      if (!isFilled(account)) {
        if (explicit && stage === "БУ")
          throw new InputError(
            `${where}: статья затрат/подразделение — субконто счёта затрат, а счёт в строке не указан; укажите ${opts.account} (напр. '7210').`,
          );
        continue;
      }
      const layout = await layoutOf(stage, account as string);
      if (!layout) {
        if (explicit && stage === "БУ")
          throw new InputError(
            `${where}: счёт затрат ${String(account)} не прочитан в плане счетов — не удалось определить субконто.`,
          );
        warnings.push(`${where}: счёт затрат ${stage} не прочитан в плане счетов — субконто не определены.`);
        continue;
      }
      // Статья затрат обязательна для БУ-счёта (ошибка, если у счёта нет такого субконто). Остальное и всё по НУ —
      // предупреждение: налоговый счёт часто устроен иначе, и пропуск лучше, чем отказ.
      const placed = placeAnalytics(layout, stage, want, {
        strict: stage === "БУ",
        quiet: own ? [] : ["counterparty"],
        ...(opts.keepFilled ? { filled: (field: string) => isFilled(row[field]) } : {}),
      });
      if (placed.error) throw new InputError(`${where}: ${placed.error}`);
      Object.assign(row, placed.fields);
      warnings.push(...placed.warnings.map((w) => `${where}: ${w}`));
      if (stage === "БУ") skipped.push(...placed.skipped.map((what) => ({ what, account: layout.code })));
    }
    return { warnings, skipped };
  };
}

const watched = (k: string) => /^СчетЗатрат(БУ|НУ)_Key$/.test(k) || /^Субконто\p{L}*[1-3](_Type)?$/u.test(k);

/**
 * Применяет аналитику к строкам табличной части: specs[i] относится к rows[i] (undefined — строку не трогаем).
 * Возвращает новые строки и notes: что изменится в строке (старое → новое) и предупреждения по слотам.
 */
export async function applyLineAnalytics(
  conn: Connection,
  p: {
    entitySet: string;
    section: string;
    rows: Row[];
    specs: Array<LineAnalytics | undefined>;
    /** Контрагент документа — подставляется в слот «Контрагенты» (молча, если такого слота у счёта нет). */
    documentCounterparty?: string | undefined;
  },
): Promise<{ rows: Row[]; notes: string[] }> {
  const meta = await conn.getMetadata();
  const em = meta.entities.get(p.entitySet);
  const rowMeta = meta.entities.get(`${p.entitySet}_${p.section}`);
  if (!em || !rowMeta)
    throw new InputError(`${p.entitySet}: табличной части «${p.section}» нет в $metadata.`);
  // Без субконто затрат в строках — можно задать только явные слоты других субконто (доходов и т.п.).
  const costOnly = (sp: LineAnalytics) =>
    !!(sp.costAccount || sp.taxCostAccount || sp.costArticle || sp.department || sp.nomenclatureGroup) ||
    !!sp.subcontoCounterparty ||
    Object.keys(sp.subconto ?? {}).some((k) => COST_SUBCONTO_RE.test(k));
  if (
    !rowMeta.properties.some((x) => x.name.startsWith("СубконтоЗатрат")) &&
    p.specs.some((sp) => sp && costOnly(sp))
  )
    throw new InputError(
      `В табличной части «${p.section}» документа ${p.entitySet} нет субконто затрат (СубконтоЗатратБУn/НУn) — ` +
        "аналитика затрат здесь не задаётся.",
    );
  const touched = p.specs.map((s) => !!s);
  const original = p.rows.map((r) => ({ ...r }));
  let rows = p.rows.map((r) => ({ ...r }));

  // Счета затрат: коды → Ref_Key (одним запросом на план), только там, где счёт задан явно.
  const stubs = rows.map((_, i) => ({
    ...(p.specs[i]?.costAccount ? { СчетЗатратБУ_Key: p.specs[i]!.costAccount! } : {}),
    ...(p.specs[i]?.taxCostAccount ? { СчетЗатратНУ_Key: p.specs[i]!.taxCostAccount! } : {}),
  }));
  const resolved = (await resolveAccountCodes(conn, em, { [p.section]: stubs })).payload[p.section] as Row[];
  rows = rows.map((r, i) => {
    const out = { ...r };
    for (const stage of STAGES) {
      const nu = resolved[i]?.[`СчетЗатрат${stage}_Key`];
      if (typeof nu === "string" && nu) {
        if (!sameRef(out[`СчетЗатрат${stage}_Key`], nu)) {
          out[`СчетЗатрат${stage}_Key`] = nu;
          for (const n of [1, 2, 3]) {
            out[`СубконтоЗатрат${stage}${n}`] = EMPTY;
            out[`СубконтоЗатрат${stage}${n}_Type`] = "StandardODATA.Undefined";
          }
        }
      }
    }
    return out;
  });

  const place = costAnalyticsPlacer(conn, rowMeta);
  const notes: string[] = [];
  for (const [i, spec] of p.specs.entries()) {
    if (!spec) continue;
    const row = rows[i]!;
    const where = `${p.section}, строка ${i + 1}`;
    if (spec.costArticle || spec.department || spec.nomenclatureGroup || spec.subcontoCounterparty)
      notes.push(
        ...(
          await place(row, spec, where, {
            counterparty: p.documentCounterparty,
            account: "costAccount",
            keepFilled: true,
          })
        ).warnings,
      );
    for (const [field, value] of Object.entries(spec.subconto ?? {})) {
      if (!SUBCONTO_FIELD_RE.test(field)) throw new InputError(`${where}: недопустимое поле ${field}.`);
      if (!rowMeta.properties.some((x) => x.name === field))
        throw new InputError(
          `${where}: в строках «${p.section}» нет поля ${field}; есть: ` +
            (rowMeta.properties
              .map((x) => x.name)
              .filter((n) => SUBCONTO_FIELD_RE.test(n))
              .join(", ") || "полей субконто нет") +
            ".",
        );
      if (!isGuid(value))
        throw new InputError(`${where}: ${field} — ожидается Ref_Key (GUID), получено «${value}».`);
      row[field] = value.replace(/[{}']/g, "");
      // Очистка сохраняет тип слота. При смене счёта он уже сброшен в Undefined выше.
      if (!isEmptyReferenceValue(row[field])) delete row[`${field}_Type`];
    }
  }

  // _Type по виду субконто счёта, проверка типов и предупреждения о пустых слотах — только по тронутым строкам.
  const costTypes = await fillSubcontoTypes(conn, em, { [p.section]: rows });
  // Прочие составные слоты (СубконтоДоходовБУn и т.п.): _Type по счёту строки или справочнику ссылки.
  // Нетронутые строки не проверяем (пустые объекты вместо них — номера строк в notes сохраняются).
  const otherTypes = await fillCompositeTypes(conn, em, {
    [p.section]: (costTypes.payload[p.section] as Row[]).map((r, i) => (touched[i] ? r : {})),
  });
  const filledTypes = { notes: [...costTypes.notes, ...otherTypes.notes] };
  const typed = otherTypes.payload[p.section] as Row[];
  rows = rows.map((r, i) => (touched[i] ? typed[i]! : r));
  const touchedNo = new Set(touched.flatMap((t, i) => (t ? [i + 1] : [])));
  for (const n of filledTypes.notes) {
    const m = /строка (\d+)/.exec(n);
    if (m && touchedNo.has(Number(m[1]))) notes.push(n);
  }

  // Что именно изменится (старое → новое): по строкам, счетам и слотам субконто.
  const changes: string[] = [];
  for (const [i, r] of rows.entries()) {
    if (!touched[i]) continue;
    const diffs: string[] = [];
    for (const k of new Set([...Object.keys(r), ...Object.keys(original[i]!)])) {
      if (!watched(k)) continue;
      const before = isFilled(original[i]![k]) || /_Type$/.test(k) ? String(original[i]![k] ?? "") : "";
      const after = isFilled(r[k]) || /_Type$/.test(k) ? String(r[k] ?? "") : "";
      if (before !== after) diffs.push(`${k}: ${before || "пусто"} → ${after || "пусто"}`);
    }
    changes.push(
      `Строка ${i + 1} (${p.section}): ${diffs.length ? diffs.join("; ") : "изменений аналитики нет — значения уже такие"}.`,
    );
  }
  return { rows, notes: [...changes, ...notes] };
}
