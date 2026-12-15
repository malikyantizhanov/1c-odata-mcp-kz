import { AsyncLocalStorage } from "node:async_hooks";
import type { WriteReport } from "./write-verification.js";
import type { Connection } from "../context.js";
import { noteCallDatabase } from "../tools/call-log.js";

/**
 * Подключения, к которым обратился текущий вызов инструмента (через ServerContext.db). Нужны guard(): отказ
 * «не опубликовано в OData» мог прийти по устаревшей карте $metadata — guard сверяет состав этих баз и повторяет вызов.
 */
const scope = new AsyncLocalStorage<{
  connections: Set<Connection>;
  writes: { report: WriteReport; target: WriteReport }[];
  reconciled?: boolean;
}>();

export function withCallScope<T>(fn: () => Promise<T>): Promise<T> {
  return scope.run({ connections: new Set(), writes: [] }, fn);
}

export function noteConnection(conn: Connection): void {
  scope.getStore()?.connections.add(conn);
  noteCallDatabase(conn.cfg.name);
}

export function scopeConnections(): Connection[] {
  return [...(scope.getStore()?.connections ?? [])];
}

export function noteReconciliation() {
  const current = scope.getStore();
  if (current) current.reconciled = true;
}

export function noteWrite(report: WriteReport, target: WriteReport) {
  scope.getStore()?.writes.push({ report, target });
}

export function writeReport(review?: WriteReport) {
  const current = scope.getStore();
  const writes = current?.writes ?? [];
  const reconciled =
    current?.reconciled || writes.some((w) => w.report.reconciled) ? { reconciled: true } : {};
  if (!writes.length) return current?.reconciled ? reconciled : undefined;
  if (review) return { writeChecks: [...writes.map((w) => ({ ...w.target, ...w.report })), review] };
  if (writes.length === 1 || writes.every((w) => w.report.versionCheck === "unavailable"))
    return { ...writes[0]!.report, ...reconciled };
  return {
    writeChecks: writes.map((w) => ({ ...w.target, ...w.report })),
    ...(writes.every((w) => w.report.outcome === "applied")
      ? { outcome: "applied" }
      : { versionCheck: "unavailable" }),
    ...reconciled,
  };
}
