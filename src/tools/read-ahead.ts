import type { Connection } from "../context.js";
import { collectCreateReferenceSlots } from "../core/preview-summary.js";
import { sharesReads } from "../odata/read-scope.js";

/**
 * Чтения наперёд. Проверки документа идут одна за другой, и каждая сама читает нужную ей карточку: ответ 1С — 0,6–1 с,
 * поэтому время складывается из числа шагов, а не из объёма. Ссылки известны ещё до проверок — карточки по ним
 * запрашиваются вместе, а проверки берут готовый ответ (odata/read-scope).
 */

const READY = /^(?:Catalog|ChartOfAccounts)_/;

/** Карточки всех справочников и счетов, на которые ссылается документ. Отказ назовёт та проверка, которой он важен. */
export async function readReferences(
  conn: Connection,
  entitySet: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!sharesReads(conn.client)) return;
  const meta = await conn.getMetadata();
  const refs = new Set(
    collectCreateReferenceSlots(entitySet, payload, meta)
      .filter((r) => READY.test(r.target) && meta.entities.has(r.target))
      .map((r) => `${r.target}(guid'${r.ref}')?$format=json`),
  );
  await Promise.all([...refs].map((path) => conn.client.getEntity(path).catch(() => undefined)));
}

/** Начинает чтение сейчас, ответ (или ошибку) отдаёт там, где он понадобится по порядку проверок. */
export function ahead<T>(read: () => Promise<T>): () => Promise<T> {
  const started = (async () => read())();
  started.catch(() => undefined);
  return () => started;
}
