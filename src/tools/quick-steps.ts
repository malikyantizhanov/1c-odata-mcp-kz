import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Connection } from "../context.js";
import type { JournalEntry } from "../odata/write-journal.js";
import { WriteReview, type OperationStep, type WriteReport } from "../odata/write-verification.js";
import {
  fingerprintWriteInput,
  newCreateId,
  withPreviewClock,
  reviewPreview,
} from "../odata/write-operation-context.js";
import { UncertainWrite } from "../odata/errors.js";
import { InputError } from "../errors.js";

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
    const child = step.operationId && (await conn.client.operationEntry(step.operationId));
    if (!child) {
      operationSteps.push({ ...step, state: "outcome_unknown" });
      continue;
    }
    if (child.state === "creation_conflict") details ??= child.review;
    const current: OperationStep = { ...step, state: child.state };
    if (child.state === "succeeded") current.savedRef = child.result?.Ref_Key;
    if (reconcile && child.refKey && (child.state === "outcome_unknown" || child.state === "executing")) {
      const actual = await conn.client.readAssigned(child.entitySet, child.refKey).catch(() => undefined);
      if (actual) {
        try {
          await conn.client.checkAssigned(child, actual);
        } catch (error) {
          if (!(error instanceof WriteReview || error instanceof UncertainWrite)) throw error;
          if (error instanceof WriteReview) details ??= error.report;
          current.state =
            error instanceof WriteReview && error.report.outcome === "creation_conflict"
              ? "creation_conflict"
              : "outcome_unknown";
          operationSteps.push(current);
          continue;
        }
        await conn.client.reconcileOperation(child.operationId, actual);
        found = true;
        current.state = "succeeded";
        current.savedRef = actual.Ref_Key;
      }
    }
    operationSteps.push(current);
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
export async function withGroupStatus<T extends { operationId?: string; confirm: boolean }>(
  conn: Connection,
  name: string,
  input: T,
  work: (args: T) => Promise<CallToolResult>,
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
    return withPreviewClock(id, () => reviewPreview(id, false, () => work(input)));
  }
  const { operationId } = input;
  if (!operationId) return work(input);
  const group = await conn.client.operationEntry(operationId);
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
        const checked = await reviewPreview(operationId, true, () => work({ ...input, confirm: false }));
        if (checked.isError) return checked;
      }
      return work(input);
    });
  } catch (e) {
    const state = await groupStatus(conn, group, false);
    if (!state.incomplete) throw e;
    throw new WriteReview(state, {
      operationId,
      ...(e instanceof WriteReview ? {} : { reason: (e as Error).message }),
    });
  }
}
