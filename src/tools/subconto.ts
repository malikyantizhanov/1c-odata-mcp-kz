import type { Connection } from "../context.js";
import { isEmptyReferenceValue, isReferenceType, sameReferenceValue } from "../odata/guid.js";
import { InputError } from "../errors.js";
import { catalogOfRef, OWNER_CATALOGS } from "../odata/owner.js";
import { fetchAll } from "../odata/pagination.js";
import { buildQuery } from "../odata/query.js";
import type { EntityMeta, ODataEntity } from "../types/odata.js";
import { shortList } from "./_shared.js";

/**
 * Субконто затрат в строках документов («Услуги» поступления, «Начисления» и т.п.): поля СубконтоЗатратБУ1..3 /
 * СубконтоЗатратНУ1..3 — составные ссылки: значение (Ref_Key) + <поле>_Type («StandardODATA.Catalog_СтатьиЗатрат»).
 * Какой справочник в каком слоте — задаёт счёт затрат (ExtDimensionTypes плана счетов), поэтому «Статья затрат» —
 * не отдельный реквизит, а субконто счёта 7210/7110/8110. Без _Type 1С запись не принимает или кладёт пустое значение.
 */

const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isGuid = (v: unknown): v is string =>
  typeof v === "string" && GUID_RE.test(v.replace(/[{}']/g, ""));
const filled = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "" && v.replace(/[{}']/g, "") !== EMPTY_GUID;

/** Виды субконто (наименование элемента плана видов характеристик, регистр не важен) → справочник значения. */
export const SUBCONTO_ENTITY_BY_KIND: Readonly<Record<string, string>> = {
  "статьи затрат": "Catalog_СтатьиЗатрат",
  подразделения: "Catalog_ПодразделенияОрганизаций",
  "номенклатурные группы": "Catalog_НоменклатурныеГруппы",
  номенклатура: "Catalog_Номенклатура",
  контрагенты: "Catalog_Контрагенты",
  договоры: "Catalog_ДоговорыКонтрагентов",
  склады: "Catalog_Склады",
  "основные средства": "Catalog_ОсновныеСредства",
  "нематериальные активы": "Catalog_НематериальныеАктивы",
  "статьи движения денежных средств": "Catalog_СтатьиДвиженияДенежныхСредств",
  "работники организации": "Catalog_СотрудникиОрганизаций",
  "объекты строительства": "Catalog_ОбъектыСтроительства",
  "биологические активы": "Catalog_БиологическиеАктивы",
  "ценные бумаги": "Catalog_ЦенныеБумаги",
  "расходы будущих периодов": "Catalog_РасходыБудущихПериодов",
  "доходы будущих периодов": "Catalog_ДоходыБудущихПериодов",
};

export const KIND_ARTICLE = "статьи затрат";
export const KIND_DEPARTMENT = "подразделения";
export const KIND_GROUP = "номенклатурные группы";
export const KIND_COUNTERPARTY = "контрагенты";

export type Stage = "БУ" | "НУ";
export const STAGES: readonly Stage[] = ["БУ", "НУ"];
const DEFAULT_CHART: Record<Stage, string> = {
  БУ: "ChartOfAccounts_Типовой",
  НУ: "ChartOfAccounts_Налоговый",
};

/** План счетов реквизита: по навигации строки, иначе — обычный для БУ и НУ. */
export const chartOf = (meta: EntityMeta | undefined, name: string, stage: Stage): string =>
  meta?.navigations?.find((n) => n.name === name)?.toType.replace(/^StandardODATA\./, "") ??
  DEFAULT_CHART[stage];

export interface SubcontoSlot {
  index: number;
  /** Наименование вида субконто («Статьи затрат»); undefined — вид не удалось прочитать. */
  kind?: string | undefined;
  /** Справочник значений (Catalog_…), если известен. */
  entity?: string | undefined;
}
export interface AccountLayout {
  code: string;
  slots: SubcontoSlot[];
}

export const typeName = (entity: string): string => `StandardODATA.${entity}`;
const entityOfType = (t: string): string => t.replace(/^StandardODATA\./, "");

const BARE_TYPE_RE =
  /^(Catalog|Document|ChartOfAccounts|ChartOfCharacteristicTypes|ChartOfCalculationTypes|ExchangePlan|BusinessProcess|Task)_/;

/**
 * Тип составной ссылки (<поле>_Type) без пространства имён — «Catalog_НоменклатурныеГруппы» — 1С не принимает
 * («Недопустимое значение … составного типа»): дописываем «StandardODATA.» в шапке и в строках табличных частей.
 */
export function withTypeNamespace<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v: unknown) => withTypeNamespace(v)) as T;
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>))
    out[k] =
      k.endsWith("_Type") && typeof v === "string" && BARE_TYPE_RE.test(v.trim())
        ? typeName(v.trim())
        : withTypeNamespace(v);
  return out as T;
}

/** Планы видов характеристик: Ref_Key → наименование (читаем один раз на соединение и план). */
const isKindSet = (set: string): boolean => set.startsWith("ChartOfCharacteristicTypes_");
const kindCache = new WeakMap<object, Map<string, Map<string, string>>>();
async function kindNames(conn: Connection, pvc: string): Promise<Map<string, string>> {
  const perConn = kindCache.get(conn) ?? new Map<string, Map<string, string>>();
  kindCache.set(conn, perConn);
  const cached = perConn.get(pvc);
  if (cached) return cached;
  const map = new Map<string, string>();
  try {
    const { rows } = await fetchAll(conn.client, pvc, { select: ["Ref_Key", "Description"] }, 100, 500);
    for (const r of rows) map.set(String(r["Ref_Key"]).toLowerCase(), String(r["Description"] ?? ""));
  } catch {
    // нет прав/не опубликован — слоты останутся без названия вида
  }
  perConn.set(pvc, map);
  return map;
}

/**
 * Субконто счёта (ExtDimensionTypes плана счетов) с видами и справочниками значений. Место субконто — LineNumber:
 * 25.12.2026 у 2 375 из 24 887 счетов 55 баз 1С отдала строки не по порядку (7210: «2: Подразделения, 1: Статьи
 * затрат»), и статья затрат уходила на место подразделения.
 */
export async function accountLayout(
  conn: Connection,
  chart: string,
  accountRef: string,
): Promise<AccountLayout | undefined> {
  let acc: ODataEntity;
  try {
    acc = await conn.client.getEntity(`${chart}(guid'${accountRef.replace(/[{}']/g, "")}')${buildQuery({})}`);
  } catch {
    return undefined;
  }
  const dims = (acc["ExtDimensionTypes"] as ODataEntity[] | undefined) ?? [];
  const meta = await conn.getMetadata();
  const available = await conn.available();
  const names = new Map<string, string>();
  for (const kinds of await Promise.all([...available].filter(isKindSet).map((set) => kindNames(conn, set))))
    for (const [k, v] of kinds) names.set(k, v);
  const slots = dims
    .map((d, i): SubcontoSlot => {
      const kind = names.get(String(d["ExtDimensionType_Key"]).toLowerCase());
      const entity = kind ? SUBCONTO_ENTITY_BY_KIND[kind.trim().toLowerCase()] : undefined;
      return {
        index: Number(d["LineNumber"]) || i + 1,
        kind,
        entity: entity && meta.entities.has(entity) ? entity : undefined,
      };
    })
    .sort((a, b) => a.index - b.index);
  return { code: String(acc["Code"] ?? ""), slots };
}

const slotKind = (s: SubcontoSlot): string => (s.kind ?? "").trim().toLowerCase();

export interface AnalyticsWant {
  article?: string | undefined;
  department?: string | undefined;
  group?: string | undefined;
  counterparty?: string | undefined;
}
const WANT_KINDS: ReadonlyArray<[keyof AnalyticsWant, string, string]> = [
  ["article", KIND_ARTICLE, "статья затрат"],
  ["department", KIND_DEPARTMENT, "подразделение"],
  ["group", KIND_GROUP, "номенклатурная группа"],
  ["counterparty", KIND_COUNTERPARTY, "контрагент"],
];

/**
 * Раскладывает статью затрат, подразделение, номенклатурную группу и контрагента по слотам субконто счёта.
 * Статья затрат — главное: при strict её отсутствие у счёта — ошибка (иначе значение ушло бы не туда или пропало).
 * Остальное, чего у счёта нет, пропускается с предупреждением (warnings); quiet — виды, о которых молчим
 * (значение подставлено по умолчанию, а не запрошено явно, напр. контрагент документа).
 */
export function placeAnalytics(
  layout: AccountLayout,
  stage: Stage,
  want: AnalyticsWant,
  opts: {
    strict?: boolean;
    quiet?: ReadonlyArray<keyof AnalyticsWant>;
    filled?: (field: string) => boolean;
  } = {},
): { fields: Record<string, string>; warnings: string[]; skipped: string[]; error?: string } {
  const fields: Record<string, string> = {};
  const warnings: string[] = [];
  /** Что назвали, а места у счёта нет: «подразделение». */
  const skipped: string[] = [];
  for (const [key, kind, label] of WANT_KINDS) {
    const ref = want[key];
    if (!ref) continue;
    const slot = layout.slots.find((s) => slotKind(s) === kind);
    const have = layout.slots.map((s) => `${s.index}) ${s.kind ?? "?"}`).join(", ") || "субконто нет";
    if (!slot) {
      if (opts.quiet?.includes(key)) continue;
      const text = `У счёта затрат ${layout.code} (${stage}) нет субконто «${kind}» — ${label} не задаётся. Субконто счёта: ${have}.`;
      if (key === "article" && opts.strict)
        return {
          fields,
          warnings,
          skipped,
          error: `${text} Выберите другой счёт затрат или уберите ${label}.`,
        };
      warnings.push(`${text} Пропущено.`);
      skipped.push(label);
      continue;
    }
    if (!slot.entity) {
      const text = `Не удалось определить справочник для субконто «${slot.kind}» счёта ${layout.code} (${stage}) — тип значения неизвестен.`;
      if (key === "article" && opts.strict) return { fields, warnings, skipped, error: text };
      warnings.push(`${text} Пропущено.`);
      skipped.push(label);
      continue;
    }
    const field = "СубконтоЗатрат" + stage + slot.index;
    if (opts.quiet?.includes(key) && opts.filled?.(field)) continue;
    fields[field] = ref;
    fields[`СубконтоЗатрат${stage}${slot.index}_Type`] = typeName(slot.entity);
  }
  return { fields, warnings, skipped };
}

const rowSetOf = (type: string): string | undefined =>
  /^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(type)?.[1];

/**
 * Дописывает недостающие <Субконто…>_Type в строках табличных частей по счёту затрат строки, проверяет заданные
 * типы и предупреждает о пустых субконто «Статьи затрат». Возвращает итог по каждой строке для предпросмотра.
 */
export async function fillSubcontoTypes(
  conn: Connection,
  em: EntityMeta,
  payload: Record<string, unknown>,
  requireServiceArticles = false,
): Promise<{ payload: Record<string, unknown>; notes: string[]; missingArticles: string[] }> {
  const meta = await conn.getMetadata();
  const out: Record<string, unknown> = { ...withTypeNamespace(payload) };
  const notes: string[] = [];
  const missingArticles: string[] = [];
  const layouts = new Map<string, Promise<AccountLayout | undefined>>();
  const names = new Map<string, Promise<string | undefined>>();
  const nameOf = (entity: string, ref: string) => {
    const key = `${entity}|${ref}`;
    if (!names.has(key))
      names.set(
        key,
        conn.client
          .getEntity(
            `${entity}(guid'${ref.replace(/[{}']/g, "")}')${buildQuery({ select: ["Description"] })}`,
          )
          .then((e) => (e["Description"] ? String(e["Description"]) : undefined))
          .catch(() => undefined),
      );
    return names.get(key)!;
  };
  for (const part of em.properties) {
    const rowSet = rowSetOf(part.type);
    const rowMeta = rowSet ? meta.entities.get(rowSet) : undefined;
    const rows = out[part.name];
    if (!rowMeta || !Array.isArray(rows)) continue;
    if (!rowMeta.properties.some((p) => p.name.startsWith("СубконтоЗатрат"))) continue;
    const copy = (rows as Array<Record<string, unknown>>).map((r) => ({ ...r }));
    out[part.name] = copy;
    for (const [i, row] of copy.entries()) {
      const where = `${part.name}, строка ${i + 1}`;
      for (const stage of STAGES) {
        const accRef = row[`СчетЗатрат${stage}_Key`];
        const subs = [1, 2, 3].filter((n) => filled(row[`СубконтоЗатрат${stage}${n}`]));
        if (!filled(accRef) || !isGuid(accRef)) {
          if (subs.length)
            notes.push(
              `${where}: задано субконто затрат ${stage}, но счёт затрат ${stage} не задан или не разрешён в ссылку — тип субконто не проверен.`,
            );
          continue;
        }
        const chart = chartOf(rowMeta, `СчетЗатрат${stage}`, stage);
        const key = `${chart}|${accRef}`;
        if (!layouts.has(key)) layouts.set(key, accountLayout(conn, chart, accRef));
        const layout = await layouts.get(key)!;
        if (!layout) {
          if (subs.length)
            notes.push(`${where}: счёт затрат ${stage} не прочитан в ${chart} — тип субконто не проверен.`);
          continue;
        }
        const lines: string[] = [];
        for (const slot of layout.slots) {
          const field = `СубконтоЗатрат${stage}${slot.index}`;
          const value = row[field];
          if (!filled(value)) {
            if (part.name === "Услуги" && slotKind(slot) === KIND_ARTICLE) {
              const question = `${where}: укажите статью затрат для счёта ${layout.code} (${stage}), субконто ${slot.index}. Затем согласуйте заполненную строку.`;
              if (requireServiceArticles) throw new InputError(question);
              missingArticles.push(question);
            }
            notes.push(
              `${where}: слот ${slot.index} (вид «${slot.kind ?? "не прочитан"}») счёта ${layout.code} (${stage}) не заполнен` +
                (slotKind(slot) === KIND_ARTICLE
                  ? " — проводка пойдёт с пустой статьёй; найдите её: read.catalog.list_catalog (Catalog_СтатьиЗатрат)."
                  : "."),
            );
            continue;
          }
          const given = row[`${field}_Type`];
          if (typeof given === "string" && given) {
            const full = given.startsWith("StandardODATA.") ? given : typeName(given);
            row[`${field}_Type`] = full;
            if (slot.entity && entityOfType(full) !== slot.entity)
              notes.push(
                `${where}: ${field} — тип ${entityOfType(full)}, а субконто ${slot.index} счёта ${layout.code} — «${slot.kind}» (${slot.entity}).`,
              );
          } else if (slot.entity) {
            row[`${field}_Type`] = typeName(slot.entity);
          } else {
            notes.push(
              `${where}: тип для ${field} не определён (вид субконто ${slot.kind ?? "не прочитан"}) — передайте ${field}_Type.`,
            );
            continue;
          }
          const ent = entityOfType(String(row[`${field}_Type`]));
          const label = await nameOf(ent, String(value));
          lines.push(`${slot.index}) ${slot.kind ?? ent}: ${label ? `«${label}»` : String(value)} [${ent}]`);
        }
        for (const n of subs)
          if (!layout.slots.some((s) => s.index === n))
            notes.push(
              `${where}: ${stage}-субконто ${n} задано, а у счёта ${layout.code} всего ${layout.slots.length} субконто.`,
            );
        if (lines.length)
          notes.push(`Субконто затрат ${stage}, ${where}, счёт ${layout.code}: ${lines.join("; ")}.`);
      }
    }
  }
  return { payload: out, notes, missingArticles };
}

/** Справочники, в которых ищем ссылку составного поля без _Type: виды субконто и типовые владельцы. */
export const COMPOSITE_REF_CATALOGS: readonly string[] = [
  ...new Set([
    ...Object.values(SUBCONTO_ENTITY_BY_KIND),
    ...OWNER_CATALOGS,
    "Catalog_Валюты",
    "Catalog_Кассы",
  ]),
];

/** Счёт, по субконто которого раскладывается поле: СубконтоДоходовБУ2 → СчетДоходовБУ_Key, СубконтоДт1 → СчетДт_Key. */
const subcontoAccount = (field: string): { account: string; stage: Stage; index: number } | undefined => {
  const m = /^Субконто(.*?)(\d)$/u.exec(field);
  if (!m) return undefined;
  return { account: `Счет${m[1]}_Key`, stage: m[1]!.endsWith("НУ") ? "НУ" : "БУ", index: Number(m[2]) };
};

/** При смене счёта даже одноимённые слоты могут относиться к другим справочникам. */
export function changedSlotAccount(field: string, before: ODataEntity, patch: ODataEntity): boolean {
  const slot = subcontoAccount(field.replace(/_Type$/, ""));
  return (
    !!slot &&
    Object.hasOwn(patch, slot.account) &&
    !sameReferenceValue(before[slot.account], patch[slot.account])
  );
}

/** При очистке слота его вид нельзя определить по пустой ссылке. Берём тип из того же
 * снимка документа, пока счёт не изменился. Явный выбор типа всегда важнее. */
export function retainEmptyTypes(before: ODataEntity, patch: ODataEntity): void {
  for (const [field, value] of Object.entries(patch)) {
    if (!isEmptyReferenceValue(value)) continue;
    const key = field + "_Type";
    const type = before[key];
    if (Object.hasOwn(patch, key) || typeof type !== "string" || changedSlotAccount(field, before, patch))
      continue;
    if (
      type === "Edm.String" ||
      (isReferenceType(type) && (subcontoAccount(field) || isEmptyReferenceValue(before[field])))
    )
      patch[key] = type;
  }
}

/**
 * Составные поля (СубконтоДоходовБУ1..3, СубконтоРасходов…, СубконтоДт/Кт и др.): 1С требует рядом <Имя>_Type, а агент
 * часто передаёт только Ref_Key. Дописываем _Type в шапке и строках табличных частей:
 *  1) поле субконто со счётом в той же строке (СчетДоходовБУ_Key…) — по виду субконто счёта (ExtDimensionTypes);
 *  2) иначе — по справочнику, где найден Ref_Key (COMPOSITE_REF_CATALOGS).
 * Не определили — InputError с коротким списком допустимых типов (первые 10 и «и ещё N»).
 * СубконтоЗатрат… здесь уже обработаны fillSubcontoTypes (у них _Type к этому моменту есть).
 */
export async function fillCompositeTypes(
  conn: Connection,
  em: EntityMeta,
  payload: Record<string, unknown>,
): Promise<{ payload: Record<string, unknown>; notes: string[]; unresolved: string[] }> {
  const meta = await conn.getMetadata();
  const available = await conn.available();
  const notes: string[] = [];
  /** Из notes — только то, что 1С без ответа человека не примет. */
  const unresolved: string[] = [];
  const layouts = new Map<string, Promise<AccountLayout | undefined>>();
  const located = new Map<string, Promise<string | undefined>>();
  const candidates = COMPOSITE_REF_CATALOGS.filter((c) => available.has(c));
  const locate = (ref: string) => {
    const key = ref.toLowerCase();
    if (!located.has(key)) located.set(key, catalogOfRef(conn, ref, candidates));
    return located.get(key)!;
  };
  const fill = async (
    row: Record<string, unknown>,
    rowMeta: EntityMeta,
    where: string,
  ): Promise<Record<string, unknown>> => {
    const names = new Set(rowMeta.properties.map((p) => p.name));
    const out = { ...row };
    // Тип без значения 1С не хранит (вернёт Undefined), и сверка записи называла это расхождением.
    for (const key of Object.keys(out)) {
      const field = key.replace(/_Type$/, "");
      if (field !== key && names.has(field) && !Object.hasOwn(out, field)) delete out[key];
    }
    for (const [field, value] of Object.entries(row)) {
      if (field.endsWith("_Type") || !names.has(`${field}_Type`)) continue;
      if (!filled(value) || !isGuid(value)) continue;
      const given = out[`${field}_Type`];
      if (typeof given === "string" && given.trim() && !/Undefined$/.test(given)) continue;
      let entity: string | undefined;
      let how = "";
      const sub = subcontoAccount(field);
      const acc = sub ? out[sub.account] : undefined;
      if (sub && filled(acc) && isGuid(acc)) {
        const chart = chartOf(rowMeta, sub.account.replace(/_Key$/, ""), sub.stage);
        const key = `${chart}|${acc}`;
        if (!layouts.has(key)) layouts.set(key, accountLayout(conn, chart, acc));
        const slot = (await layouts.get(key)!)?.slots.find((s) => s.index === sub.index);
        if (slot?.entity) {
          entity = slot.entity;
          how = `по субконто ${sub.index} счёта (${slot.kind ?? "?"})`;
        }
      }
      if (!entity) {
        entity = await locate(value);
        if (entity) how = "по справочнику, где найдена ссылка";
      }
      if (!entity && !sub) {
        // Не субконто (ДокументОснование и т.п. — бывает и документом): не гадаем, подсказываем.
        const text =
          `${where}: ${field} — составное поле без ${field}_Type; тип ссылки ${value} не определён (в справочниках её нет) — ` +
          `передайте ${field}_Type (напр. «StandardODATA.Document_…»), иначе 1С запись не примет.`;
        notes.push(text);
        unresolved.push(text);
        continue;
      }
      if (!entity)
        throw new InputError(
          `${where}: ${field} — составное поле, 1С требует ${field}_Type, а тип ссылки ${value} определить не удалось ` +
            `(нет ни в одном справочнике; счёт ${sub!.account} не задан или его субконто не прочитаны). ` +
            `Передайте ${field}_Type, напр. «StandardODATA.Catalog_СтатьиЗатрат». Допустимые типы: ` +
            `${shortList(candidates.map(typeName), 10, ", ") || "см. read.schema.describe_entity"}.`,
        );
      out[`${field}_Type`] = typeName(entity);
      notes.push(`${where}: ${field}_Type = ${typeName(entity)} — ${how}.`);
    }
    return out;
  };
  let out = await fill(withTypeNamespace(payload), em, em.entitySet);
  for (const part of em.properties) {
    const rowSet = rowSetOf(part.type);
    const rowMeta = rowSet ? meta.entities.get(rowSet) : undefined;
    const rows = out[part.name];
    if (!rowMeta || !Array.isArray(rows)) continue;
    if (!rowMeta.properties.some((p) => p.name.endsWith("_Type"))) continue;
    const next: Array<Record<string, unknown>> = [];
    for (const [i, r] of (rows as Array<Record<string, unknown>>).entries())
      next.push(await fill(r, rowMeta, `${part.name}, строка ${i + 1}`));
    out = { ...out, [part.name]: next };
  }
  return { payload: out, notes, unresolved };
}
