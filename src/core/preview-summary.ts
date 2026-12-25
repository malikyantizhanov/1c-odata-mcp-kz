import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import type { WritePlan } from "./engine.js";
import { guidOf, guidValue, sameRef } from "../odata/guid.js";
import { fetchByKeys } from "../odata/pagination.js";
import { WRITE_READS, withReadScope } from "../odata/read-scope.js";
import type { MetadataMap, ODataEntity } from "../types/odata.js";
import { labelFields, readPreviewReferences } from "../tools/preview-references.js";
import { COMMON_TARGETS, accountChartTarget, humanize } from "../tools/preview-view.js";

/**
 * Имена ссылок для утверждаемой карточки generic REST: создание и правка.
 *
 * Задача: generic preview раньше отдавал только payload и тех. поля в card — интерфейс показывал
 * «Выбрано в 1С» вместо названий организации, счёта, договора, валюты, статей и аналитики. Отдельная
 * сессия при повторной проверке теряет предыдущее prepare, поэтому имена подкладываем прямо в ответ
 * предпросмотра: `card.summary.known` = { guid: "Человекочитаемое имя" }.
 *
 * Границы (намеренно жёсткие):
 * - только чтение при формировании ответа; план, payload, steps, target/digest, confirm и тело для 1С не трогаем;
 * - только ссылки, реально лежащие в отправляемом payload (шапка + строки табличных частей, включая
 *   составные поля с `<поле>_Type`); Ref_Key самого создаваемого документа и пустые ссылки исключены;
 * - имя — только с доказательством: строка найдена адресным чтением именно своего типа, DeletionMark не true,
 *   папки (IsFolder) исключены там, где флаг есть в метаданных; без доказательства имя не выводим, вид не роняем;
 * - чтение групповое по типам (пачки fetchByKeys), без сканирования справочников и без GET на каждую строку;
 *   общий потолок — 50 ссылок, как у читаемого view;
 * - один guid под двумя типами с разными именами — не сливаем, такую запись пропускаем.
 */

const EMPTY = "00000000-0000-0000-0000-000000000000";
const MAX_REFS = 50;

const isGuid = (v: unknown): v is string => guidValue(v) !== undefined && !sameRef(v, EMPTY);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Имя набора строк табличной части из типа поля: Collection(StandardODATA.<Набор>_RowType). */
function rowEntitySet(type: unknown): string | undefined {
  return typeof type === "string"
    ? (/^Collection\(StandardODATA\.(.+)_RowType\)$/.exec(type)?.[1] ?? undefined)
    : undefined;
}

const TYPE_NAME =
  /^(Catalog|Document|ChartOfAccounts|ChartOfCharacteristicTypes|ChartOfCalculationTypes)_[\p{L}\p{N}_]+$/u;

/** Одна типизированная ссылка из payload создания: куда указывает и где лежит. */
interface CreateReferenceSlot {
  target: string;
  ref: string;
  field: string;
  table?: string | undefined;
  rowNumber?: number | undefined;
  boundCatalog?: boolean;
}

/**
 * Все guid-ссылки payload (шапка + все строки табличных частей, включая составные поля с `<поле>_Type`)
 * в порядке обхода — та же привязка, что у читаемого view: шапка через навигацию $metadata/_Type,
 * строки — через навигацию набора строк/_Key и явный `<поле>_Type`. Ref_Key создаваемого документа
 * и пустые ссылки исключены. Без потолка имён: проверка недействительных ссылок смотрит все строки.
 */
export function collectCreateReferenceSlots(
  entitySet: string,
  payload: Record<string, unknown>,
  meta: MetadataMap | undefined,
): CreateReferenceSlot[] {
  const ownRef = typeof payload.Ref_Key === "string" ? guidValue(payload.Ref_Key) : undefined;
  const em = meta?.entities.get(entitySet);
  const navOf = (base: string): string | undefined =>
    em?.navigations?.find((n) => n.name === base)?.toType ?? COMMON_TARGETS[base] ?? accountChartTarget(base);
  const rowMetaOf = (table: string): ReturnType<NonNullable<typeof meta>["entities"]["get"]> => {
    const prop = em?.properties.find((p) => p.name === table);
    const set = prop ? rowEntitySet(prop.type) : undefined;
    return meta?.entities.get(set ?? entitySet + "_" + table);
  };
  const headerTarget = (name: string): string | undefined => {
    const base = name.replace(/_Key$/, "");
    return str((payload as ODataEntity)[base + "_Type"]).replace(/^StandardODATA\./, "") || navOf(base);
  };
  const typedTarget = (name: string, row: unknown[], columns: Map<string, number>): string | undefined => {
    const index = columns.get(name + "_Type");
    const type = index === undefined ? "" : str(row[index]).replace(/^StandardODATA\./, "");
    return TYPE_NAME.test(type) ? type : undefined;
  };
  const slots: CreateReferenceSlot[] = [];
  const push = (
    target: string | undefined,
    value: unknown,
    loc: { field: string; table?: string; rowNumber?: number; boundCatalog?: boolean },
  ): void => {
    if (!target || !isGuid(value)) return;
    target = target.replace(/^StandardODATA\./, "");
    if (ownRef && sameRef(value, ownRef)) return;
    const ref = guidOf(value);
    if (ownRef && ref === ownRef) return;
    slots.push({ target, ref, ...loc });
  };
  // Шапка: всё, кроме Ref_Key самого документа; пустые ссылки _Key пропускаем (как читаемый view).
  for (const [name, value] of Object.entries(payload)) {
    if (value === undefined || Array.isArray(value) || name === "Ref_Key") continue;
    push(headerTarget(name), value, { field: name });
  }
  // Табличные части: только массивы объектов (многострочность — все строки).
  for (const [name, value] of Object.entries(payload)) {
    if (!Array.isArray(value)) continue;
    const rows = (value as Array<Record<string, unknown>>).filter((r) => r && typeof r === "object");
    if (!rows.length) continue;
    const cols: string[] = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
    const rm = rowMetaOf(name);
    const columns = new Map(rm?.properties.map((prop) => [prop.name, prop.type]));
    const indices = new Map(cols.map((c, i) => [c, i]));
    rows.forEach((r, ri) => {
      const row = cols.map((c) => r[c]);
      cols.forEach((c, i) => {
        const value = row[i];
        if (!isGuid(value)) return;
        if (ownRef && sameRef(value, ownRef)) return;
        const loc = { field: c, table: name, rowNumber: ri + 1 };
        if (c.endsWith("_Key")) {
          const base = c.slice(0, -4);
          const nav = rm?.navigations?.find((n) => n.name === base && !n.collection)?.toType;
          const boundCatalog = !!nav && columns.get(c) === "Edm.Guid";
          push(nav ?? COMMON_TARGETS[base] ?? accountChartTarget(base), value, { ...loc, boundCatalog });
        } else if (c !== "Ref_Key") {
          const boundCatalog = columns.has(c) && columns.has(c + "_Type");
          push(typedTarget(c, row, indices), value, { ...loc, boundCatalog });
        }
      });
    });
  }
  return slots;
}

/**
 * Новые ссылки строк должны быть подтверждены в своём справочнике. Имя поля и подпись
 * того же GUID из другого справочника не подтверждают тип. Это отдельное условие записи:
 * отсутствие доступа или строки не означает, что сам объект удалён.
 */
async function assertTypedRowCatalogs(
  conn: Connection,
  plan: WritePlan,
  checked: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  if (
    !["create", "patch", "replace"].includes(plan.kind) ||
    !plan.entitySet.startsWith("Document_") ||
    plan.lines?.op === "delete" ||
    !plan.payload ||
    !Object.values(plan.payload).some((v) => Array.isArray(v) && v.length)
  )
    return;
  const meta = await conn.getMetadata();
  const slots = (row: ODataEntity) =>
    collectCreateReferenceSlots(plan.entitySet, row, meta).filter(
      (s) => s.boundCatalog && s.target.startsWith("Catalog_") && TYPE_NAME.test(s.target),
    );
  let changed = slots(plan.payload);
  if (!changed.length) return;
  if (plan.id && plan.kind !== "create") {
    // Правка строки отправляет таблицу целиком. Проверяем новую ячейку, не трогаем
    // неизменённые ссылки и не разрешаем перенос старого ключа в другую строку.
    const before = await conn.client.getEntity(plan.entitySet + "(guid'" + plan.id + "')?$format=json");
    const key = (s: CreateReferenceSlot) => JSON.stringify([s.table, s.rowNumber, s.field, s.target, s.ref]);
    const unchanged = new Set(slots(before).map(key));
    changed = changed.filter((slot) => !unchanged.has(key(slot)));
  }
  const groups = new Map<string, CreateReferenceSlot[]>();
  for (const slot of changed) {
    const group = groups.get(slot.target) ?? [];
    group.push(slot);
    groups.set(slot.target, group);
  }
  const proven = await Promise.all(
    [...groups].map(async ([target, group]) => {
      const columns = new Set(meta.entities.get(target)?.properties.map((p) => p.name));
      const verified = new Set(checked.get(target));
      if (!checked.has(target) && columns.has("Ref_Key")) {
        const select = ["Ref_Key", "DeletionMark", "IsFolder"].filter((name) => columns.has(name));
        const result = await fetchByKeys(
          conn.client,
          target,
          group.map((s) => s.ref),
          { select },
        ).catch(() => undefined);
        for (const row of result?.truncated ? [] : (result?.rows ?? [])) {
          const ref = guidValue(row.Ref_Key);
          if (ref && row.DeletionMark !== true && row.IsFolder !== true) verified.add(ref);
        }
      }
      return [target, group, verified] as const;
    }),
  );
  for (const [target, group, verified] of proven) {
    const missing = group.find((s) => !verified.has(s.ref));
    if (missing)
      throw new ProblemError({
        code: "invalid_reference",
        status: 422,
        param: `${missing.table}[${missing.rowNumber! - 1}].${missing.field}`,
        what:
          `Таблица «${humanize(missing.table!)}», строка ${missing.rowNumber}, поле «${humanize(missing.field)}». ` +
          `Не удалось подтвердить действующий элемент справочника «${humanize(target.slice(8))}» в этой базе.`,
        hint: "Проверьте справочник, выберите существующий элемент и повторите предпросмотр.",
        details: { expectedEntitySet: target },
      });
  }
}

/**
 * Явно недействительная ссылка в payload создания: коллекция из привязки выше есть в $metadata,
 * чтение по Ref_Key прошло, а 1С отдала DeletionMark === true (карточка помечена на удаление)
 * или IsFolder === true (папка, а не элемент). Клиентские флаги не читаем, ссылки не подменяем.
 *
 * Границы (намеренно жёсткие):
 * - отсутствует в коллекции — не вывод (незагруженный каталог, нет прав, чужой id без привязки);
 * - ошибка чтения или нет метаданных — проверки нет, цель не роняем;
 * - один guid под двумя типами с разными ответами не сливаем: живой показ гасит чужую пометку;
 * - в причине — только поле и номер строки, без GUID и без названий объектов.
 */
export interface InvalidCreateReference {
  field: string;
  table?: string | undefined;
  rowNumber?: number | undefined;
  kind: "deleted" | "folder";
  /** Коллекция 1С из привязки — для диагностики, не для показа пользователю. */
  target: string;
}

/**
 * Один набор адресных чтений на предпросмотр или подтверждение. Между ними не кэшируем.
 *
 * Справочники читаются одновременно: у платежа их больше десяти, и по одному это 7–10 секунд на документ
 * (24.12.2026). labels — вместе с пометкой взять и названия: карточка предпросмотра берёт их из этого же
 * чтения (read-scope), второго прохода по тем же справочникам нет.
 */
export async function checkDocumentReferences(
  conn: Connection,
  plan: WritePlan,
  { labels = false }: { labels?: boolean } = {},
): Promise<InvalidCreateReference | undefined> {
  const { value } = await withReadScope(
    conn.client,
    async () => {
      const checked = new Map<string, Set<string>>();
      if (plan.kind === "create" && plan.payload) {
        const invalid = await findInvalidCreateReference(
          conn,
          plan.entitySet,
          plan.payload,
          checked,
          labels,
        ).catch(() => undefined);
        if (invalid) return invalid;
      }
      await assertTypedRowCatalogs(conn, plan, checked);
      return undefined;
    },
    WRITE_READS,
  );
  return value;
}

export async function findInvalidCreateReference(
  conn: Connection,
  entitySet: string,
  payload: Record<string, unknown>,
  checked?: Map<string, Set<string>>,
  labels = false,
): Promise<InvalidCreateReference | undefined> {
  const meta = await conn.getMetadata().catch(() => undefined);
  if (!meta) return undefined;
  const slots = collectCreateReferenceSlots(entitySet, payload, meta);
  if (!slots.length) return undefined;
  const refsOf = new Map<string, Set<string>>();
  for (const s of slots) {
    let set = refsOf.get(s.target);
    if (!set) refsOf.set(s.target, (set = new Set()));
    set.add(s.ref);
  }
  const kinds = new Map<string, "deleted" | "folder">();
  const targets = new Map<string, string>();
  const alive = new Set<string>();
  const answers = await Promise.all(
    [...refsOf].map(async ([target, refs]) => {
      const props = meta.entities.get(target)?.properties.map((p) => p.name);
      if (!props) return undefined; // коллекции нет в $metadata — выводов не делаем
      const has = new Set(props);
      const flags = ["DeletionMark", "IsFolder"].filter((f) => has.has(f));
      if (!flags.length) return undefined; // флагов нет — доказать недействительность нечем
      const read = (select: string[]) => fetchByKeys(conn.client, target, [...refs], { select });
      const plain = ["Ref_Key", ...flags];
      try {
        // Названия — дополнение: если с ними чтение не прошло, пометку всё равно проверяем.
        const result = labels
          ? await read([...new Set([...plain, ...labelFields(target, has)])]).catch(() => read(plain))
          : await read(plain);
        return { target, refs, folders: flags.includes("IsFolder"), result };
      } catch {
        return { target, refs, folders: false, result: undefined }; // ошибка чтения — не доказательство, цель не роняем
      }
    }),
  );
  for (const answer of answers) {
    if (!answer) continue;
    const { target, refs, folders, result } = answer;
    const verified = new Set<string>();
    if (!result?.truncated) checked?.set(target, verified);
    if (!result) continue;
    const byRef = new Map(result.rows.map((r) => [guidOf(str(r.Ref_Key)), r]));
    for (const ref of refs) {
      const row = byRef.get(ref);
      if (!row) continue; // отсутствует — не вывод (см. границы выше)
      if (row.DeletionMark === true) {
        kinds.set(ref, "deleted");
        targets.set(ref, target);
      } else if (folders && row.IsFolder === true) {
        kinds.set(ref, "folder");
        targets.set(ref, target);
      } else {
        alive.add(ref);
        verified.add(ref);
      }
    }
  }
  for (const s of slots) {
    const kind = kinds.get(s.ref);
    if (!kind || alive.has(s.ref)) continue;
    return {
      field: s.field,
      ...(s.table ? { table: s.table, rowNumber: s.rowNumber } : {}),
      kind,
      target: targets.get(s.ref) ?? s.target,
    };
  }
  return undefined;
}

/** Причина понятная бухгалтеру: поле и номер строки, без GUID и без названий объектов. */
export function describeInvalidCreateReference(inv: InvalidCreateReference): {
  reason: string;
  hint: string;
} {
  const where = inv.table
    ? `Табличная часть «${humanize(inv.table)}», строка ${inv.rowNumber}, поле «${humanize(inv.field)}»`
    : `Поле «${humanize(inv.field)}»`;
  const cause =
    inv.kind === "deleted"
      ? "выбранное значение помечено на удаление в 1С"
      : "выбранное значение — папка в 1С, нужен элемент, а не папка";
  return {
    reason: `${where}: ${cause}.`,
    hint: "Выберите действующее значение и сделайте новый предпросмотр.",
  };
}

/**
 * Карта guid → человекочитаемое имя для ссылок создаваемого документа или изменённых реквизитов, или undefined, когда показать нечего
 * (нет ссылок, нет прав чтения, всё помечено/папки, ошибка чтения — предпросмотр при этом целый).
 */
export async function buildSummaryKnown(
  conn: Connection,
  entitySet: string,
  ...payloads: Array<Record<string, unknown>>
): Promise<Record<string, string> | undefined> {
  const meta = await conn.getMetadata().catch(() => undefined);

  // Сбор ссылок ровно как читаемый view; потолок имён — как у читаемого view.
  const wanted = new Map<string, Set<string>>();
  let requested = 0;
  for (const s of payloads.flatMap((p) => collectCreateReferenceSlots(entitySet, p, meta))) {
    let refs = wanted.get(s.target);
    if (!refs?.has(s.ref)) {
      if (requested >= MAX_REFS) continue;
      if (!refs) wanted.set(s.target, (refs = new Set()));
      refs.add(s.ref);
      requested++;
    }
  }
  if (!wanted.size) return undefined;

  // Имена — проверенным примитивом (групповые чтения по типам, названия через referenceName).
  let references: Awaited<ReturnType<typeof readPreviewReferences>>;
  try {
    references = await readPreviewReferences(conn, wanted);
  } catch {
    return undefined;
  }

  // Строгая активность: DeletionMark уже отсеян частично (true → пропуск); папки и отсутствующие флаги
  // проверяем адресной выборкой Ref_Key + флаги по каждому типу. Без доказательства — без имени.
  const propsOf = (target: string): Set<string> | undefined => {
    const list = meta?.entities.get(target)?.properties.map((p) => p.name);
    return list ? new Set(list) : undefined;
  };
  const candidates = new Map<string, { name: string; target: string }>();
  for (const [target, refs] of wanted) {
    for (const ref of refs) {
      const found = references.get(target + "/" + ref);
      if (!found?.name || found.deletionMark === true) continue;
      candidates.set(target + "/" + ref, { name: found.name, target });
    }
  }
  if (!candidates.size) return undefined;

  const byTarget = new Map<string, string[]>();
  for (const [key, c] of candidates) {
    const list = byTarget.get(c.target) ?? [];
    list.push(key.split("/").slice(1).join("/"));
    byTarget.set(c.target, list);
  }
  const alive = new Set(candidates.keys());
  await Promise.all(
    [...byTarget].map(async ([target, refs]) => {
      const props = propsOf(target);
      // Метаданных нет — строгую проверку флагов провести нечем, довольствуемся deletionMark выше.
      if (!props) return;
      const flags = ["DeletionMark", "IsFolder"].filter((f) => props.has(f));
      if (!flags.length) return;
      const page = await fetchByKeys(conn.client, target, refs, {
        select: ["Ref_Key", ...flags],
      }).catch(() => undefined);
      const byRef = new Map(page?.rows.map((r) => [guidOf(str(r.Ref_Key)), r]));
      for (const ref of refs) {
        const row = byRef.get(ref);
        if (!row || flags.some((f) => row[f] !== false)) alive.delete(target + "/" + ref);
      }
    }),
  );

  // Слияние между типами запрещено: один guid с разными именами — пропускаем целиком.
  const namesOfGuid = new Map<string, Set<string>>();
  for (const key of alive) {
    const guid = key.split("/").slice(1).join("/");
    const name = candidates.get(key)!.name;
    let set = namesOfGuid.get(guid);
    if (!set) namesOfGuid.set(guid, (set = new Set()));
    set.add(name);
  }
  const known: Record<string, string> = {};
  for (const key of alive) {
    const guid = key.split("/").slice(1).join("/");
    const names = namesOfGuid.get(guid)!;
    if (names.size !== 1) continue;
    if (!(guid in known)) known[guid] = [...names][0]!;
  }
  return Object.keys(known).length ? known : undefined;
}
