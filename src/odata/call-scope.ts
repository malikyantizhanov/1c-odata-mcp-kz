import { AsyncLocalStorage } from "node:async_hooks";
import type { Connection } from "../context.js";

/**
 * Подключения, к которым обратился текущий вызов инструмента (через ServerContext.db). Нужны guard(): отказ
 * «не опубликовано в OData» мог прийти по устаревшей карте $metadata — guard сверяет состав этих баз и повторяет вызов.
 */
const scope = new AsyncLocalStorage<Set<Connection>>();

export function withCallScope<T>(fn: () => Promise<T>): Promise<T> {
  return scope.run(new Set(), fn);
}

export function noteConnection(conn: Connection): void {
  scope.getStore()?.add(conn);
}

export function scopeConnections(): Connection[] {
  return [...(scope.getStore() ?? [])];
}
