import { AsyncLocalStorage } from "node:async_hooks";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

// Один вызов MCP может несколько раз войти в guard (проверка, журнал, шаги записи).
// Область отправки охватывает их все, включая выполненные до ошибки шаги.
const dispatch = new AsyncLocalStorage<{ attempted: boolean }>();

export function noteWriteAttempt(): void {
  const call = dispatch.getStore();
  if (call) call.attempted = true;
}

export async function trackWrite(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  const call = { attempted: false };
  return dispatch.run(call, async () => {
    const result = await fn();
    if (!result.isError) return result;
    // Этот признак относится только к текущему вызову. Квитанция о прошлой
    // попытке (например, outcome_unknown) остаётся в ответе без изменений.
    return {
      ...result,
      structuredContent: { ...result.structuredContent, writeAttempted: call.attempted },
    };
  });
}
