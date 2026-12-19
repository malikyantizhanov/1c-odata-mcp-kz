import { activeDocument, activeDocuments } from "../odata/active-documents.js";
import { guidOf } from "../odata/guid.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Connection } from "../context.js";
import type { ODataEntity } from "../types/odata.js";
import { keyHash, type BatchPlan } from "../odata/write-journal.js";
import { fetchDuplicateCandidates, IncompleteDuplicateCheck } from "../odata/pagination.js";
import { and, cmp, odataGuid, odataString, or } from "../odata/query.js";
import { checkingPreview, wrapExecution } from "../odata/write-operation-context.js";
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
    const ref = guidOf(String(row.Ref_Key ?? ""));
    if (
      ref &&
      batch.since &&
      !batch.seen.has(ref) &&
      activeDocument(row) &&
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

/** Дубли по сумме и основанию, а также прочие документы дня для предупреждений.
 * Ограничение числа строк применяем после отбора в 1С. В пачке для сверки нужны и строки. */
export async function buyerCandidates(
  conn: Connection,
  set: string,
  q: { buyerRef: string; orgRef: string; date: string; total: number; basisRef?: string | undefined },
  basisType?: string,
) {
  const day = and(
    cmp("Date", "ge", "datetime'" + q.date + "T00:00:00'"),
    cmp("Date", "le", "datetime'" + q.date + "T23:59:59'"),
  );
  const basis =
    basisType && q.basisRef
      ? cmp(
          "ДокументОснование",
          "eq",
          `cast(${odataGuid(q.basisRef)}, ${odataString(basisType.replace(/^StandardODATA\./, ""))})`,
        )
      : undefined;
  // Одно основание остаётся дублем при смене суммы, покупателя или даты.
  // Отбор по сумме в двух последовательных запросах может пропустить изменяемый документ.
  const buyerDay = and(
    cmp("Контрагент_Key", "eq", odataGuid(q.buyerRef)),
    cmp("Организация_Key", "eq", odataGuid(q.orgRef)),
    day,
  );
  const { rows: candidates } = await fetchDuplicateCandidates(
    conn.client,
    set,
    {
      // One snapshot also accounts for batch members removed since approval.
      // Tombstones invalidate the snapshot; they never become match candidates.
      filter: or(buyerDay, basis),
      ...(!batchPlan() && basisType
        ? {
            select: [
              "Ref_Key",
              "Number",
              "Date",
              "Posted",
              "DeletionMark",
              "СуммаДокумента",
              "ДокументОснование",
              "ДокументОснование_Type",
            ],
          }
        : {}),
      orderby: "Date,Ref_Key",
    },
    conn.behavior.pageSize,
    conn.behavior.maxRows,
  ).catch((e: unknown) => {
    if (checkingPreview()) throw new IncompleteDuplicateCheck(set);
    throw e;
  });
  if (candidates.some((row) => typeof row.DeletionMark !== "boolean"))
    throw new IncompleteDuplicateCheck(set);
  const checked = activeDocuments(candidates);
  if (checked.length + candidates.filter((r) => r.DeletionMark === true).length !== candidates.length)
    throw new IncompleteDuplicateCheck(set);
  const visible = await visibleRows(conn, set, candidates);
  const marked = visible.filter(
    (r) =>
      r.DeletionMark === true &&
      ((String(r.Date).slice(0, 10) === q.date &&
        Math.abs(Number(r.СуммаДокумента ?? 0) - q.total) < 0.005) ||
        (q.basisRef &&
          String(r.ДокументОснование_Type) === basisType &&
          guidOf(String(r.ДокументОснование)) === guidOf(q.basisRef))),
  ).length;
  const rows = visible
    .filter((row) => activeDocument(row))
    .sort(
      (a, b) =>
        String(a.Date).localeCompare(String(b.Date)) ||
        String(a.Number).localeCompare(String(b.Number)) ||
        guidOf(String(a.Ref_Key)).localeCompare(guidOf(String(b.Ref_Key))),
    );
  return { rows, marked };
}
