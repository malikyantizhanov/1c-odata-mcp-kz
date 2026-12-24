import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { withBatch } from "./quick-batch.js";
import type { Connection } from "../context.js";
import type { JournalEntry } from "../odata/write-journal.js";
import { WriteReview, type OperationStep, type WriteReport } from "../odata/write-verification.js";
import {
  fingerprintWriteInput,
  newCreateId,
  withPreviewClock,
  reviewPreview,
  confirmPreview,
} from "../odata/write-operation-context.js";
import { UncertainWrite } from "../odata/errors.js";
import { completePreview } from "./readable-result.js";
import { fail, ok } from "./_shared.js";
import { InputError } from "../errors.js";

/** Id шага составной операции: детерминированный UUID (вариант RFC 4122, версия 8) из operationId и имени шага. */
export function subOperationId(operationId: string, step: string): string {
  const h = createHash("sha256").update(`${operationId.toLowerCase()}\n${step}`).digest("hex");
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export const subRequestHash = (requestHash: string, step: string): string =>
  createHash("sha256").update(`${requestHash}\n${step}`).digest("hex");

const legacySteps = new Map([
  ["invoice", "write.sales.quick_invoice"],
  ["sale", "write.sales.quick_sale"],
  ["act", "write.counterparty.quick_reconciliation"],
  ["taxInvoice", "write.sales.tax_invoice_from_sale"],
]);

/** До формата 2 у плана не было своего файла. Ищем только однозначную связь по ID,
 * включая незавершённые шаги создания договора и позиций (до ста строк в старой схеме). */
export async function legacyGroup(conn: Connection, id: string) {
  const children: { name: string; entry: JournalEntry }[] = [];
  const names = [
    ...legacySteps.keys(),
    "contract",
    ...Array.from({ length: 100 }, (_, i) => "nomenclature:" + i),
  ];
  for (const name of names) {
    const childId = subOperationId(id, name);
    const entry = await conn.client.operationEntry(childId);
    if (entry?.version === 1 && entry.operationId === childId && entry.database === conn.cfg.name)
      children.push({ name, entry });
  }
  if (!children.length) return;
  const operationSteps = children.map(({ name, entry }) => ({
    name,
    operationId: entry.operationId,
    state: entry.state,
    ...(entry.result?.Ref_Key ? { savedRef: entry.result.Ref_Key } : {}),
  }));
  const documents = children.filter((c) => legacySteps.has(c.name));
  const doc = documents.length === 1 ? documents[0] : undefined;
  const ref = doc?.entry.result?.Ref_Key;
  if (doc && ref && children.every((c) => c.entry.state === "succeeded" && c.entry.result?.Ref_Key))
    return {
      step: doc.name,
      requestHash: doc.entry.requestHash,
      result: { status: "succeeded", refKey: ref, ref, operationSteps, entitySet: doc.entry.entitySet },
    };
  if (children.every((c) => c.entry.state === "prepared"))
    return { result: { status: "prepared", needsNewCard: true, operationSteps } };
  return {
    result: {
      status: "uncertain",
      outcome: "outcome_unknown" as const,
      operationSteps,
      incomplete: true,
      problem: "Найдены шаги прежней операции. Сверьте их состояние в 1С до нового создания.",
    },
  };
}

type GroupResult = WriteReport & { status: string; operationSteps: OperationStep[] };

/** У общего плана нет своего POST. После перезапуска проверяем все согласованные дочерние записи. */
export async function groupStatus(
  conn: Connection,
  group: JournalEntry,
  reconcile = true,
): Promise<GroupResult> {
  const operationSteps: OperationStep[] = [];
  let found = false;
  let details: WriteReport | undefined;
  for (const step of group.operationSteps ?? []) {
    const id = step.operationId;
    const current: OperationStep = { ...step, state: "outcome_unknown" };
    operationSteps.push(current);
    if (!id) continue;
    // Исполнитель ждёт сверки по ID конкретного POST, в том числе когда статус
    // запросили по ID всего плана. Внутри проверки остаются и GET, и фиксация исхода.
    await conn.client.inspectOperation(id, async () => {
      const child = await conn.client.operationEntry(id);
      if (!child) return;
      current.state = child.state;
      if (child.state === "succeeded") current.savedRef = child.result?.Ref_Key;
      // Прежнее расхождение перечитываем тоже: в 1С его могли исправить, а правила сверки — уточнить.
      if (
        !reconcile ||
        !child.refKey ||
        !["outcome_unknown", "executing", "creation_conflict"].includes(child.state)
      ) {
        if (child.state === "creation_conflict") details ??= child.review;
        return;
      }
      const actual = await conn.client.readAssigned(child.entitySet, child.refKey).catch(() => undefined);
      if (!actual) {
        if (child.state === "creation_conflict") details ??= child.review;
        return;
      }
      try {
        await conn.client.checkAssigned(child, actual);
        await conn.client.reconcileOperation(id, actual);
        found = true;
        current.state = "succeeded";
        current.savedRef = actual.Ref_Key;
      } catch (error) {
        if (!(error instanceof WriteReview || error instanceof UncertainWrite)) throw error;
        if (error instanceof WriteReview) details ??= error.report;
        current.state =
          error instanceof WriteReview && error.report.outcome === "creation_conflict"
            ? "creation_conflict"
            : "outcome_unknown";
      }
    });
  }
  if (operationSteps.every((s) => s.state === "prepared")) return { status: "prepared", operationSteps };
  const savedRef = [...operationSteps].reverse().find((s) => s.savedRef)?.savedRef;
  if (operationSteps.every((s) => s.state === "succeeded" && s.savedRef))
    return {
      status: found ? "found_reconciled" : "succeeded",
      ref: savedRef,
      operationSteps,
      ...(found ? { reconciled: true } : {}),
    };
  const conflict = operationSteps.find((s) => s.state === "creation_conflict");
  if (conflict)
    return {
      ...details,
      operationSteps,
      status: "creation_conflict",
      outcome: "creation_conflict",
      incomplete: true,
      savedRef,
      problem:
        details?.problem ??
        "Один из объектов плана не совпадает с согласованной командой. Проверьте записи в 1С.",
    };
  const unknown = operationSteps.find((s) => s.state === "executing" || s.state === "outcome_unknown");
  if (!savedRef && !unknown && operationSteps.some((s) => s.state === "rejected"))
    return { status: "rejected", operationSteps };
  const outcome = unknown ? "outcome_unknown" : "incomplete";
  return {
    status: outcome,
    outcome,
    incomplete: true,
    ...(savedRef ? { savedRef } : {}),
    operationSteps,
    problem: unknown
      ? "Исход шага неизвестен. Проверьте write.operation.status с operationId " + unknown.operationId + "."
      : "Выполнена часть плана. Сверьте сохранённые объекты в 1С.",
  };
}

/** Итоговый документ не может скрыть незавершённый договор или номенклатуру. */
export async function withGroupStatus<
  T extends { operationId?: string; confirm: boolean; batchKey?: string },
>(
  conn: Connection,
  name: string,
  input: T,
  work: (args: T) => Promise<CallToolResult>,
  original: Record<string, unknown> = input,
): Promise<CallToolResult> {
  if (!input.confirm) {
    if (
      input.operationId &&
      input.operationId[14] !== "8" &&
      !(await conn.client.operationEntry(input.operationId))
    )
      throw new UncertainWrite(
        input.operationId,
        "Для старого operationId нужен исходный журнал. Сверьте ранее назначенные ссылки.",
      );
    input.operationId ??= newCreateId();
    const id = input.operationId;
    return withPreviewClock(id, () =>
      reviewPreview(id, false, () =>
        withBatch(conn, id, input.batchKey, () => completePreview(conn, () => work(input))),
      ),
    );
  }
  const { operationId } = input;
  if (!operationId) return work(input);
  const group = await conn.client.operationEntry(operationId);
  if (!group && typeof conn.client.prepareGroup === "function") {
    const legacy = await legacyGroup(conn, operationId);
    if (legacy && legacy.result.status !== "prepared") {
      const step = legacy.step;
      if (
        step &&
        legacySteps.get(step) === name &&
        [input, original].some(
          (args) => legacy.requestHash === subRequestHash(fingerprintWriteInput(name, args), step),
        )
      ) {
        // Старые вызовы без SDK могли не содержать значений по умолчанию.
        // Отдаём квитанцию из журнала без входа в обработчик создания.
        return ok({
          ...legacy.result,
          database: conn.cfg.name,
          operationId,
          created: true,
          replayed: true,
          [step]: { ref: legacy.result.ref },
          note: "Документ найден в прежнем журнале. Повторная запись не выполнялась.",
        });
      }
      throw new WriteReview(
        {
          outcome: "outcome_unknown",
          operationSteps: legacy.result.operationSteps,
          problem: "Проверьте шаги старой операции по исходному operationId. Повторное создание остановлено.",
        },
        { operationId, status: "uncertain" },
      );
    }
  }
  if (!group?.operationSteps?.[0]?.operationId) {
    if (!conn.client.prepareGroup || conn.behavior.readOnly || !conn.cfg.writable)
      return withPreviewClock(operationId, () => work(input));
    throw new InputError(
      "Документ не подготовлен планом с этим operationId. Проверьте журнал и выполните новый предпросмотр.",
    );
  }
  if (group.requestHash !== fingerprintWriteInput(name, input))
    throw new InputError("Параметры отличаются от предпросмотра. Сверьте операцию перед повтором.");
  const prior = await groupStatus(conn, group);
  if (prior.incomplete) throw new WriteReview(prior, { operationId, replayed: true });
  try {
    return await withPreviewClock(operationId, async () => {
      if (prior.status === "prepared") {
        return confirmPreview(operationId, () =>
          withBatch(conn, operationId, input.batchKey, () =>
            completePreview(conn, () => work({ ...input, confirm: false })),
          ),
        );
      }
      return work(input);
    });
  } catch (e) {
    const state = await groupStatus(conn, group, false);
    if (
      state.status === "prepared" &&
      e instanceof InputError &&
      (name === "write.sales.quick_sale" || name === "write.sales.quick_invoice")
    )
      return {
        ...fail(e.message),
        structuredContent: { database: conn.cfg.name, operationId, needsNewCard: true },
      };
    if (!state.incomplete) throw e;
    throw new WriteReview(state, {
      operationId,
      ...(e instanceof WriteReview ? {} : { reason: (e as Error).message }),
    });
  }
}
