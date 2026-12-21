/** A bank payment marker is separate from posting and from proof of settlement. */
import { isBankVoucher } from "../config/mapping.js";
import { localSecond } from "../odata/kz-time.js";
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

const emptyDate = (v: unknown): boolean =>
  v === null || v === "" || (typeof v === "string" && /^0001-01-01(?:T00:00:00(?:\.0+)?)?$/.test(v));

function requestedStatement(plan: WritePlan): string | undefined {
  const value = plan.payload?.ДатаВыписки;
  return plan.kind === "create" &&
    isBankVoucher(plan.entitySet) &&
    typeof value === "string" &&
    !!value.trim() &&
    !emptyDate(value)
    ? value
    : undefined;
}

export function needsBankReadback(plan: WritePlan): boolean {
  return needsPaidCheck(plan) || requestedStatement(plan) !== undefined;
}

function statementCheck(expected: string, raw: unknown) {
  const wanted = localSecond(expected);
  if (wanted && emptyDate(raw)) return { expected, actual: null, status: "different" };
  const dayOnly = typeof raw === "string" && /^\d{4}-\d\d-\d\d$/.test(raw);
  const seen = localSecond(dayOnly && wanted?.endsWith("T00:00:00") ? raw + "T00:00:00" : raw);
  if (!wanted || !seen) return { expected, status: "unverified" };
  return { expected, actual: raw, status: wanted === seen ? "matched" : "different" };
}

/** Keep the assigned id even on incomplete readback. Never retry a successful POST to fix a field. */
export function bankCreationResult(
  plan: WritePlan,
  result: WriteResult,
  read: ODataEntity | undefined,
): WriteResult {
  if (!needsBankReadback(plan)) return result;
  const expected = needsPaidCheck(plan) ? (plan.payload!.Оплачено as boolean) : undefined;
  const actual =
    read &&
    sameRef(read.Ref_Key, result.id) &&
    sameRef(result.id, plan.payload?.Ref_Key) &&
    read.DeletionMark !== true
      ? read
      : undefined;
  const paid = typeof actual?.Оплачено === "boolean" ? actual.Оплачено : undefined;
  const posted = typeof actual?.Posted === "boolean" ? actual.Posted : undefined;
  const changed = expected !== undefined && paid !== undefined && expected !== paid;
  const postedChanged =
    posted !== undefined && typeof plan.payload?.Posted === "boolean" && posted !== plan.payload.Posted;
  const rawDate = actual?.ДатаВыписки;
  const expectedDate = requestedStatement(plan);
  const dateCheck = expectedDate ? statementCheck(expectedDate, rawDate) : undefined;
  const dateChanged = dateCheck?.status === "different";
  const incomplete = (expected !== undefined && paid === undefined) || dateCheck?.status === "unverified";
  const differences = [
    ...(changed ? ["Оплачено"] : []),
    ...(postedChanged ? ["Posted"] : []),
    ...(dateChanged ? ["ДатаВыписки"] : []),
  ];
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
  if (expected !== undefined)
    data.paidCheck = {
      expected,
      ...(paid !== undefined ? { actual: paid } : {}),
      ...(statementDate !== undefined ? { statementDate } : {}),
      status: changed || postedChanged ? "different" : paid !== undefined ? "matched" : "unverified",
    };
  if (dateCheck) data.statementDateCheck = dateCheck;
  if (incomplete) data.comparisonIncomplete = true;
  if (!differences.length && !incomplete) return { ...result, posted, data };
  if (differences.length) {
    data.differingFields = differences;
    data.actualValues = {
      ...(changed ? { Оплачено: paid } : {}),
      ...(postedChanged ? { Posted: posted } : {}),
      ...(dateChanged ? { ДатаВыписки: rawDate } : {}),
    };
  }
  const reasons = [];
  if (changed)
    reasons.push(`Отметка «Оплачено» изменилась с «${expected ? "да" : "нет"}» на «${paid ? "да" : "нет"}».`);
  if (postedChanged) reasons.push("Изменилось состояние проведения.");
  if (dateChanged) reasons.push("Дата выписки в 1С отличается от согласованной.");
  if (expected !== undefined && paid === undefined) reasons.push("Сверить отметку «Оплачено» не удалось.");
  if (dateCheck?.status === "unverified") reasons.push("Не удалось сверить дату и время выписки.");
  return {
    ...result,
    posted,
    data,
    outcome: differences.length ? "applied_with_conflict" : "incomplete",
    instruction:
      "Документ записан. " + reasons.join(" ") + " Сверьте документ с выпиской. Не создавайте его повторно.",
  };
}
