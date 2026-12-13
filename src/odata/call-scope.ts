import { AsyncLocalStorage } from "node:async_hooks";
import type { WriteReport } from "./write-verification.js";
import type { Connection } from "../context.js";

/**
 * Подключения, к которым обратился текущий вызов инструмента (через ServerContext.db). Нужны guard(): отказ
 * «не опубликовано в OData» мог прийти по устаревшей карте $metadata — guard сверяет состав этих баз и повторяет вызов.
 */
const scope = new AsyncLocalStorage<{ connections: Set<Connection>; writes: WriteReport[] }>();

export function withCallScope<T>(fn: () => Promise<T>): Promise<T> {
  return scope.run({ connections: new Set(), writes: [] }, fn);
}

export function noteConnection(conn: Connection): void {
  scope.getStore()?.connections.add(conn);
}

export function scopeConnections(): Connection[] {
  return [...(scope.getStore()?.connections ?? [])];
}

export function noteWrite(report: WriteReport) {
  scope.getStore()?.writes.push(report);
}

export function writeReport() {
  const writes = scope.getStore()?.writes ?? [];
  if (writes.length < 2) return writes[0];
  return {
    writeChecks: writes,
    ...(writes.every((w) => w.outcome === "applied")
      ? { outcome: "applied" }
      : { versionCheck: "unavailable" }),
    ...(writes.some((w) => w.reconciled) ? { reconciled: true } : {}),
  };
}
