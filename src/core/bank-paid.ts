/** A bank payment marker is separate from posting and from proof of settlement. */
import { sameRef } from "../odata/guid.js";
import type { ODataEntity } from "../types/odata.js";
import type { WritePlan, WriteResult } from "./engine.js";
import { isPaymentHistorySet } from "./payment-history.js";

export function needsPaidCheck(plan: WritePlan): boolean {
  return (
    plan.kind === "create" &&
    isPaymentHistorySet(plan.entitySet) &&
    typeof plan.payload?.Оплачено === "boolean"
  );
}

/** Keep the assigned id even on incomplete readback. Never retry a successful POST to fix a boolean. */
export function bankCreationResult(
  plan: WritePlan,
  result: WriteResult,
  read: ODataEntity | undefined,
): WriteResult {
  if (!needsPaidCheck(plan)) return result;
  const expected = plan.payload!.Оплачено as boolean;
  const actual =
    read &&
    sameRef(read.Ref_Key, result.id) &&
    sameRef(result.id, plan.payload?.Ref_Key) &&
    read.DeletionMark !== true
      ? read
      : undefined;
  const paid = typeof actual?.Оплачено === "boolean" ? actual.Оплачено : undefined;
  const posted = typeof actual?.Posted === "boolean" ? actual.Posted : undefined;
  const changed = paid !== undefined && expected !== paid;
  const postedChanged =
    posted !== undefined && typeof plan.payload?.Posted === "boolean" && posted !== plan.payload.Posted;
  const differences = [...(changed ? ["Оплачено"] : []), ...(postedChanged ? ["Posted"] : [])];
  const checked = paid !== undefined;
  const rawDate = actual?.ДатаВыписки;
  const statementDate =
    rawDate === null || rawDate === "" || (typeof rawDate === "string" && /^0001-01-01(?:T|$)/.test(rawDate))
      ? null
      : typeof rawDate === "string" && /^\d{4}-\d\d-\d\d(?:T|$)/.test(rawDate)
        ? rawDate
        : undefined;
  const data = { ...result.data };
  // An echoed POST is not independent evidence. Only the freshly read values are authoritative.
  const attrs = { ...(data.attributes as Record<string, unknown> | undefined) };
  delete attrs.Оплачено;
  delete attrs.ДатаВыписки;
  delete data.posted;
  if (paid !== undefined) attrs.Оплачено = paid;
  if (statementDate !== undefined) attrs.ДатаВыписки = rawDate;
  if (posted !== undefined) data.posted = posted;
  data.attributes = attrs;
  data.paidCheck = {
    expected,
    ...(checked ? { actual: paid } : {}),
    ...(statementDate !== undefined ? { statementDate } : {}),
    status: differences.length ? "different" : checked ? "matched" : "unverified",
  };
  if (!checked) data.comparisonIncomplete = true;
  if (!differences.length && checked) return { ...result, posted, data };
  if (differences.length) {
    data.differingFields = differences;
    data.actualValues = {
      ...(changed ? { Оплачено: paid } : {}),
      ...(postedChanged ? { Posted: posted } : {}),
    };
  }
  const reason = changed
    ? `Отметка «Оплачено» изменилась с «${expected ? "да" : "нет"}» на «${paid ? "да" : "нет"}».`
    : !checked
      ? "Сверить отметку «Оплачено» не удалось."
      : "Изменилось состояние проведения.";
  return {
    ...result,
    posted,
    data,
    outcome: differences.length ? "applied_with_conflict" : "incomplete",
    instruction: `Документ записан. ${reason} Сверьте документ с выпиской. Не создавайте его повторно.`,
  };
}
