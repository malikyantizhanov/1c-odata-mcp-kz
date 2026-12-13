import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Connection } from "../context.js";
import type { ODataEntity } from "../types/odata.js";
import { keyHash, type BatchPlan } from "../odata/write-journal.js";
import { wrapExecution } from "../odata/write-operation-context.js";
import { InputError } from "../errors.js";

export const batchKeyField = z
  .string()
  .min(1)
  .max(256)
  .optional()
  .describe(
    "Непрозрачный ключ одной пачки. Передавайте при предпросмотре и подтверждении каждого документа вместе с его отдельным operationId.",
  );
export const batchDocumentsField = z
  .array(
    z.object({
      ref: z.string(),
      number: z.string(),
      date: z.string(),
      total: z.number(),
      posted: z.boolean(),
    }),
  )
  .optional();

interface Batch {
  plan: BatchPlan;
  since?: string;
  seen: Set<string>;
  documents: NonNullable<z.infer<typeof batchDocumentsField>>;
}
const scope = new AsyncLocalStorage<Batch>();

export function batchPlan() {
  return scope.getStore()?.plan;
}

export async function withBatch(
  conn: Connection,
  id: string,
  key: string | undefined,
  build: () => Promise<CallToolResult>,
) {
  if (!key) return build();
  const hash = keyHash(["quick", key]);
  const group = await conn.client.operationEntry(id);
  const saved = group && ((await conn.client.preparedCommand(group)).batch as BatchPlan | undefined);
  if (group && (saved?.hash !== hash || !Array.isArray(saved.visible)))
    throw new InputError("Пачка отличается от предпросмотра. Проверьте исходный operationId.");
  const batch: Batch = {
    plan: { hash, visible: [] },
    since: group?.createdAt,
    seen: new Set(saved?.visible),
    documents: [],
  };
  const result = await scope.run(batch, build);
  if (batch.documents.length)
    wrapExecution(async (execute) => {
      const receipt = await execute();
      if (receipt.isError) return receipt;
      const structuredContent = { ...receipt.structuredContent, batchDocuments: batch.documents };
      return {
        ...receipt,
        structuredContent,
        content: receipt.content.map((item) =>
          item.type === "text" ? { ...item, text: JSON.stringify(structuredContent) } : item,
        ),
      };
    });
  return result;
}

/** Существовавшие на момент показа документы остаются в карточке, даже если
 * подтверждения попали в одну миллисекунду или часы сервиса не сдвинулись. */
async function visibleRows(conn: Connection, set: string, candidates: ODataEntity[]) {
  const batch = scope.getStore();
  if (!batch) return candidates;
  const visible: ODataEntity[] = [];
  for (const row of candidates) {
    const ref = String(row.Ref_Key ?? "").toLowerCase();
    if (
      ref &&
      batch.since &&
      !batch.seen.has(ref) &&
      row.DeletionMark !== true &&
      (await conn.client.batchMember(batch.plan.hash, set, ref, batch.since, row))
    ) {
      batch.documents.push({
        ref,
        number: String(row.Number ?? ""),
        date: String(row.Date ?? "").slice(0, 10),
        total: Number(row.СуммаДокумента ?? 0),
        posted: row.Posted === true,
      });
    } else {
      visible.push(row);
      batch.plan.visible.push(ref);
    }
  }
  batch.plan.visible.sort();
  return visible;
}

/** Дата без дополнительных ключей не задаёт порядок нескольких документов за день. */
export async function orderedCandidates(conn: Connection, set: string, candidates: ODataEntity[]) {
  const rows = await visibleRows(conn, set, candidates);
  return [...rows].sort(
    (a, b) =>
      String(a.Date).localeCompare(String(b.Date)) ||
      String(a.Number).localeCompare(String(b.Number)) ||
      String(a.Ref_Key).localeCompare(String(b.Ref_Key)),
  );
}
