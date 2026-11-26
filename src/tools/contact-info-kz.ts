import type { Connection } from "../context.js";
import { ODataError } from "../odata/errors.js";
import { contactKindsForCounterparties, type ContactKind } from "../odata/refdata.js";

/**
 * Контактная информация контрагента в казахстанской БП: юр. адрес, телефон, email хранятся не в табличной части
 * карточки (её у Catalog_Контрагенты нет), а в регистре сведений КонтактнаяИнформация — запись на ключ
 * (Объект, Тип, Вид). Так их заводит и сама 1С: у 334 юр. адресов базы Business Education заполнено одно
 * «Представление» (текст адреса). Запись — upsert: нет записи — POST в набор регистра, есть — PATCH по ключу
 * (повторный POST 1С отвергает: «Запись с такими полями уже существует»). Проверено на тестовой базе 26.11.2026.
 */

export const KZ_CONTACT_REGISTER = "InformationRegister_КонтактнаяИнформация";
const OBJECT_TYPE = "StandardODATA.Catalog_Контрагенты";
const KIND_TYPE = "StandardODATA.Catalog_ВидыКонтактнойИнформации";

export interface KzContactInput {
  phone?: string | undefined;
  email?: string | undefined;
  address?: string | undefined;
}

export interface KzContactItem {
  /** Подпись для предпросмотра: «Юридический адрес», «Телефон», «Email». */
  field: string;
  kind: string;
  type: string;
  /** Текущее значение в 1С (undefined — записи нет). */
  before?: string | undefined;
  after: string;
}

const LABELS = { address: "Юридический адрес", phone: "Телефон", email: "Email" } as const;

const guid = (ref: string): string => ref.replace(/[{}']/g, "");

function keyPath(objectRef: string, kind: ContactKind): string {
  return (
    `${KZ_CONTACT_REGISTER}(Объект='${guid(objectRef)}',Объект_Type='${OBJECT_TYPE}',Тип='${kind.тип}',` +
    `Вид='${guid(kind.key)}',Вид_Type='${KIND_TYPE}')?$format=json`
  );
}

async function current(conn: Connection, objectRef: string, kind: ContactKind): Promise<string | undefined> {
  try {
    const row = await conn.client.getEntity(keyPath(objectRef, kind));
    const text = String(row["Представление"] ?? "").trim();
    return text || undefined;
  } catch (e) {
    if (e instanceof ODataError && e.kind === "not_found") return undefined;
    throw e;
  }
}

/**
 * План записи: какие виды КИ будут записаны и что в них сейчас. objectRef не задан (контрагент ещё создаётся) —
 * без текущих значений. Вид не найден в справочнике — в notes, значение не пишется.
 */
export async function kzContactPlan(
  conn: Connection,
  objectRef: string | undefined,
  input: KzContactInput,
): Promise<{ items: KzContactItem[]; notes: string[] }> {
  const wanted = (["address", "phone", "email"] as const).filter((k) => input[k]?.trim());
  if (!wanted.length) return { items: [], notes: [] };
  const kinds = await contactKindsForCounterparties(conn);
  const items: KzContactItem[] = [];
  const notes: string[] = [];
  for (const k of wanted) {
    const kind = kinds[k];
    if (!kind) {
      notes.push(
        `${LABELS[k]} не записан: в справочнике «Виды контактной информации» нет вида для контрагентов.`,
      );
      continue;
    }
    items.push({
      field: LABELS[k],
      kind: kind.key,
      type: kind.тип,
      before: objectRef ? await current(conn, objectRef, kind) : undefined,
      after: input[k]!.trim(),
    });
  }
  return { items, notes };
}

/** Записывает план в регистр (upsert). Возвращает, что сделано по каждому полю; ошибки — в notes, не исключением. */
export async function kzContactApply(
  conn: Connection,
  objectRef: string,
  items: KzContactItem[],
): Promise<{
  written: Array<{ field: string; value: string; action: "created" | "updated" | "unchanged" }>;
  notes: string[];
}> {
  const written: Array<{ field: string; value: string; action: "created" | "updated" | "unchanged" }> = [];
  const notes: string[] = [];
  for (const item of items) {
    const kind: ContactKind = { key: item.kind, тип: item.type };
    try {
      const before = await current(conn, objectRef, kind);
      if (before === item.after) {
        written.push({ field: item.field, value: item.after, action: "unchanged" });
        continue;
      }
      if (before === undefined) {
        try {
          await conn.client.createRecord(KZ_CONTACT_REGISTER, {
            Объект: guid(objectRef),
            Объект_Type: OBJECT_TYPE,
            Тип: kind.тип,
            Вид: guid(kind.key),
            Вид_Type: KIND_TYPE,
            Представление: item.after,
          });
          written.push({ field: item.field, value: item.after, action: "created" });
          continue;
        } catch (e) {
          // запись появилась между чтением и POST (или была с пустым «Представлением») — меняем её
          if (!(e instanceof ODataError && /уже существует/i.test(e.message))) throw e;
        }
      }
      await conn.client.patchRecord(keyPath(objectRef, kind), { Представление: item.after });
      written.push({ field: item.field, value: item.after, action: "updated" });
    } catch (e) {
      notes.push(`${item.field} не записан: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { written, notes };
}

/** Строки предпросмотра: «Юридический адрес: «…» → «…»». */
export function kzContactPreview(items: KzContactItem[]): Array<Record<string, string | null>> {
  return items.map((i) => ({
    field: i.field,
    before: i.before ?? null,
    after: i.after,
    ...(i.before === i.after ? { note: "уже так в 1С — не изменится" } : {}),
  }));
}

/** Текущие юр. адрес / телефон / email контрагента (для карточки контрагента); не читается — пусто. */
export async function kzContactsOf(conn: Connection, objectRef: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  try {
    const kinds = await contactKindsForCounterparties(conn);
    for (const k of ["address", "phone", "email"] as const) {
      const kind = kinds[k];
      if (!kind) continue;
      const v = await current(conn, objectRef, kind);
      if (v) out[k] = v;
    }
  } catch {
    // регистр не опубликован / нет прав — карточка без контактов
  }
  return out;
}
