import type { ODataEntity } from "../types/odata.js";
import type { ODataClient } from "./client.js";
import { ODataError } from "./errors.js";

/**
 * Проведение сняли ради правки, а 1С правку отклонила: в базе ничего не изменилось, поэтому документ проводится
 * обратно и остаётся прежним. Конфликт версий (412), таймаут и сбой сервера сюда не относятся: там содержимое могло
 * измениться, и проводить его без сверки нельзя. Возвращает исходный отказ 1С с пометкой, что проведение восстановлено.
 */
export async function restorePosting(
  client: ODataClient,
  path: string,
  refusal: unknown,
  unposted?: ODataEntity,
): Promise<ODataError | undefined> {
  if (!(refusal instanceof ODataError) || refusal.kind !== "bad_request" || refusal.status !== 400)
    return undefined;
  try {
    const row = await client.action<ODataEntity>(`${path}/Post?$format=json`, unposted);
    if (row?.Posted !== true) return undefined;
  } catch {
    return undefined;
  }
  return new ODataError({
    kind: refusal.kind,
    status: refusal.status,
    ...(refusal.odataCode ? { odataCode: refusal.odataCode } : {}),
    ...(refusal.url ? { url: refusal.url } : {}),
    deterministic: refusal.deterministic,
    message: `${refusal.message.replace(/[.\s]+$/, "")}. Изменение не записано, проведение документа восстановлено.`,
    cause: refusal,
  });
}
