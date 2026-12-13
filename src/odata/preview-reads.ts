import { AsyncLocalStorage } from "node:async_hooks";
import type { ODataEntity } from "../types/odata.js";

// Наблюдение ограничено одним чтением карточки и одним клиентом. Оно не подменяет
// запросы бизнес-проверок, а только позволяет повторно показать уже прочитанную ссылку.
type Observer = (set: string, row: ODataEntity, full: boolean) => void;
const scope = new AsyncLocalStorage<{ client: object; observe: Observer }>();

export function withPreviewReads<T>(client: object, observe: Observer, build: () => Promise<T>) {
  return scope.run({ client, observe }, build);
}

export function notePreviewRead(client: object, path: string, rows: ODataEntity[]) {
  const current = scope.getStore();
  if (!current || current.client !== client) return;
  const set = /^([\p{L}\p{N}_]+)(?:\([^/]*?\))?(?:\?|$)/u.exec(path)?.[1];
  if (!set) return;
  const full = !/[?&](?:\$|%24)select=/i.test(path);
  for (const row of rows) if (row?.Ref_Key) current.observe(set, row, full);
}
