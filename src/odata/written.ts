import { AsyncLocalStorage } from "node:async_hooks";
import { guidOf } from "./guid.js";

/**
 * Что записала операция. Отмечает сам HTTP-клиент при отправке POST/PATCH, поэтому ни один путь записи (черновик,
 * сценарий, договор внутри сценария, проведение) не остаётся без проверки: после операции коннектор одним разом
 * перечитывает эти объекты по GUID (src/core/readback.ts) и отдаёт итог вместе с ответом.
 */
export interface WrittenObject {
  entitySet: string;
  ref: string;
  /** Действия в порядке отправки. */
  ops: Array<"create" | "patch" | "post" | "unpost">;
  /** Отправленные значения; у нескольких правок остаётся последнее. */
  fields: Record<string, unknown>;
  /** Ответа 1С на последнее действие не было: дошло ли оно, покажет только чтение. */
  lost?: boolean;
  /** Объект целиком, прочитанный уже после последней записи: повторный GET не нужен. */
  seen?: Record<string, unknown>;
  /** Проводки и движения, прочитанные после последнего проведения или его отмены. */
  registers?: Promise<unknown>;
}

const scope = new AsyncLocalStorage<Map<string, WrittenObject>>();
const CREATE = /^([^\s()/?#]+)(?:\?|$)/;
const OBJECT = /^([^\s()/?#]+)\(guid'([0-9a-fA-F-]{36})'\)(?:\/(Post|Unpost)(?:\(\))?)?(?:\?|$)/;

/** Внешняя операция владеет списком: вложенные вызовы инструментов дописывают в него же. */
export function trackWritten<T>(work: () => Promise<T>): Promise<T> {
  return scope.getStore() ? work() : scope.run(new Map(), work);
}

export function trackingWritten(): boolean {
  return scope.getStore() !== undefined;
}

export function writtenObjects(): WrittenObject[] {
  return [...(scope.getStore()?.values() ?? [])];
}

/** Объект, уже прочитанный целиком после последней записи в него: второе чтение подряд вернёт то же самое. */
export function seenAfterWrite(entitySet: string, ref: string): Record<string, unknown> | undefined {
  return scope.getStore()?.get(`${entitySet}:${guidOf(ref)}`)?.seen;
}

/**
 * Проводки и движения документа после проведения нужны и ответу инструмента, и проверке операции: читаются один раз.
 * Следующая запись в документ прочитанное сбрасывает.
 */
export function registersAfterWrite<T>(entitySet: string, ref: string, read: () => Promise<T>): Promise<T> {
  const written = scope.getStore()?.get(`${entitySet}:${guidOf(ref)}`);
  if (!written) return read();
  return (written.registers ??= read()) as Promise<T>;
}

/** Полное чтение объекта после записи (без $select) засчитывается проверке операции. */
export function noteRead(path: string, row: unknown): void {
  const store = scope.getStore();
  if (!store?.size || path.includes("$select")) return;
  const target = OBJECT.exec(path);
  if (!target || target[3] || !row || typeof row !== "object") return;
  const written = store.get(`${target[1]}:${guidOf(target[2]!)}`);
  if (written && guidOf(String((row as { Ref_Key?: unknown }).Ref_Key ?? "")) === written.ref)
    written.seen = row as Record<string, unknown>;
}

/** Запрос записи ушёл в 1С. settle(false) — 1С его отклонила; settle(undefined) — ответа не было. */
export function noteSent(path: string, method: string, body: unknown): (done: boolean | undefined) => void {
  const store = scope.getStore();
  if (!store) return () => undefined;
  const target = OBJECT.exec(path);
  const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const entitySet = target?.[1] ?? CREATE.exec(path)?.[1];
  const ref = guidOf(String(target?.[2] ?? (method === "POST" ? payload.Ref_Key : "") ?? ""));
  // Регистры сведений пишутся по составному ключу: своего GUID у записи нет.
  if (!entitySet || !ref) return () => undefined;
  const op: WrittenObject["ops"][number] = target?.[3]
    ? target[3] === "Post"
      ? "post"
      : "unpost"
    : target
      ? "patch"
      : "create";
  return (done) => {
    if (done === false) return;
    const key = `${entitySet}:${ref}`;
    const row = store.get(key) ?? { entitySet, ref, ops: [], fields: {} };
    const { Ref_Key: _ref, ...fields } = payload;
    row.ops.push(op);
    Object.assign(
      row.fields,
      fields,
      op === "post" ? { Posted: true } : op === "unpost" ? { Posted: false } : {},
    );
    delete row.seen;
    delete row.registers;
    if (done === undefined) row.lost = true;
    else delete row.lost;
    store.delete(key);
    store.set(key, row);
  };
}
