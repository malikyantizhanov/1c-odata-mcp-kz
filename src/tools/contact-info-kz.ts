import type { Connection } from "../context.js";
import { ODataError } from "../odata/errors.js";
import { WriteReview, writeRegister } from "../odata/write-verification.js";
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

async function currentRow(conn: Connection, objectRef: string, kind: ContactKind) {
  try {
    return await conn.client.getEntity(keyPath(objectRef, kind));
  } catch (e) {
    if (e instanceof ODataError && e.kind === "not_found") return undefined;
    throw e;
  }
}

async function current(conn: Connection, objectRef: string, kind: ContactKind) {
  return String((await currentRow(conn, objectRef, kind))?.Представление ?? "").trim() || undefined;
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

/** Обычный отказ одного поля попадает в notes. При неопределённом результате останавливаем запись. */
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
      const read = () => currentRow(conn, objectRef, kind);
      const before = await read();
      if (String(before?.Представление ?? "").trim() === item.after) {
        written.push({ field: item.field, value: item.after, action: "unchanged" });
        continue;
      }
      const fields = { Представление: item.after };
      const path = keyPath(objectRef, kind);
      if (!before) {
        const record = {
          Объект: guid(objectRef),
          Объект_Type: OBJECT_TYPE,
          Тип: kind.тип,
          Вид: guid(kind.key),
          Вид_Type: KIND_TYPE,
          ...fields,
        };
        await writeRegister(
          KZ_CONTACT_REGISTER,
          "POST",
          record,
          () => conn.client.createRecord(KZ_CONTACT_REGISTER, record),
          read,
        );
      } else if (before.DataVersion) {
        await conn.client.patch(path, fields, before);
      } else {
        await writeRegister(
          KZ_CONTACT_REGISTER,
          "PATCH",
          fields,
          () => conn.client.patchRecord(path, fields),
          read,
        );
      }
      written.push({ field: item.field, value: item.after, action: before ? "updated" : "created" });
    } catch (e) {
      if (e instanceof WriteReview)
        throw new WriteReview(e.report, { ref: objectRef, contactInfo: written, field: item.field });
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
