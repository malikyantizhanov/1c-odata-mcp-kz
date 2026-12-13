import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";

import { UncertainWrite } from "./errors.js";
import { InputError } from "../errors.js";
import type { ODataEntity } from "../types/odata.js";

interface WriteOperationContext {
  checkedView?: Record<string, unknown>;
  beforeCreate?: () => Promise<ODataEntity | undefined>;
  operationId: string;
  requestHash: string;
}

// У нового ID создания первые 32 бита — время предпросмотра с точностью OData до секунды.
// Остальные 90 случайных бит отличают две команды даже для одинаковых аргументов.
export function newCreateId() {
  const seconds = Math.floor(new Date().getTime() / 1000)
    .toString(16)
    .padStart(8, "0");
  const uuid = randomUUID();
  return seconds + uuid.slice(8, 14) + "8" + uuid.slice(15);
}

const clock = new AsyncLocalStorage<number>();

export function withPreviewClock<T>(operationId: string, work: () => Promise<T>) {
  if (operationId[14] !== "8") return work();
  return clock.run(parseInt(operationId.slice(0, 8), 16) * 1000, work);
}

export function previewDate(): Date {
  const value = clock.getStore();
  return value === undefined ? new Date() : new Date(value);
}

const editPreview = new AsyncLocalStorage<{ supplied: boolean }>();

export function withEditPreview<T>(supplied: boolean, work: () => Promise<T>) {
  return editPreview.run({ supplied }, work);
}

/** В UUID правки — 48 случайных бит и 74 бита отпечатка. Это привязка к снимку, не авторизация. */
export function bindEditPreview(baseUrl: string, entitySet: string, key: object) {
  const edit = editPreview.getStore();
  const context = operationContext.getStore();
  if (!edit || !context) return;
  const nonce = context.operationId.slice(0, 13).toLowerCase();
  const hash = createHash("sha256")
    .update(JSON.stringify([nonce, baseUrl.replace(/\/+$/, ""), entitySet, context.requestHash, key]))
    .digest("hex");
  const variant = (8 | (parseInt(hash[3]!, 16) & 3)).toString(16);
  const id = nonce + "-8" + hash.slice(0, 3) + "-" + variant + hash.slice(4, 7) + "-" + hash.slice(7, 19);
  if (edit.supplied && context.operationId.toLowerCase() !== id)
    throw new InputError("Снимок правки не совпадает с operationId. Выполните новый предпросмотр.");
  context.operationId = id;
}

const operationContext = new AsyncLocalStorage<WriteOperationContext>();

/** Runs one MCP write-tool invocation with its preview/confirmation operation id. */
export function withWriteOperation<T>(
  operationId: string,
  requestHash: string,
  fn: () => Promise<T>,
  beforeCreate?: WriteOperationContext["beforeCreate"],
): Promise<T> {
  return operationContext.run({ operationId, requestHash, beforeCreate }, fn);
}

export function checkedView() {
  return operationContext.getStore()?.checkedView;
}

export function currentCreateGuard() {
  return operationContext.getStore()?.beforeCreate;
}

export function currentWriteOperationId(): string | undefined {
  return operationContext.getStore()?.operationId;
}

export function currentWriteRequestHash(): string | undefined {
  return operationContext.getStore()?.requestHash;
}

/** Hashes stable caller arguments, excluding the confirmation toggle and idempotency token. */
export function fingerprintWriteInput(toolName: string, input: Record<string, unknown>): string {
  const stableInput = Object.fromEntries(
    Object.entries(input).filter(([key]) => key !== "confirm" && key !== "operationId"),
  );
  return createHash("sha256")
    .update(toolName)
    .update("\n")
    .update(JSON.stringify(canonicalize(stableInput)))
    .digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, nested]) => [key, canonicalize(nested)]),
    );
  }
  return value;
}

type Execution = () => Promise<CallToolResult>;

interface Preview {
  execute?: Execution;
  id: string;
  checking: boolean;
  finish?: (viewHash: string) => Promise<void>;
  afterSave?: () => Promise<void>;
}

const preview = new AsyncLocalStorage<Preview>();

export function checkingPreview() {
  return preview.getStore()?.checking === true;
}

/** Корневую запись сохраняем целиком, когда готовы в том числе проверки, подсказки и предупреждения.
 * Дочерние команды плана готовятся сразу, чтобы их ссылки попали в последующие шаги. */
export function stagePreview(id: string, finish: NonNullable<Preview["finish"]>) {
  const current = preview.getStore();
  if (!current || id !== current.id) return false;
  if (current.finish) throw new InputError("В предпросмотре более одной основной команды.");
  current.finish = AsyncLocalStorage.bind(finish);
  return true;
}

export async function afterPreviewSaved(work: () => Promise<void>) {
  const current = preview.getStore();
  if (!current) return work();
  if (!current.checking) current.afterSave = work;
}

/** Исполнение замыкает только что проверенные данные. Внутри построения карточки писать нельзя. */
export function stageExecution(execute: Execution) {
  const current = preview.getStore();
  if (!current?.checking) return;
  if (current.execute) throw new InputError("Для карточки уже подготовлен план записи.");
  current.execute = execute;
}

/** Внешний шаг может дополнить квитанцию или установить резерв вокруг уже подготовленной записи. */
export function wrapExecution(wrap: (execute: Execution) => Promise<CallToolResult>) {
  const current = preview.getStore();
  const execute = current?.execute;
  if (current && execute) current.execute = () => wrap(execute);
}

export function reviewPreview(id: string, checking: boolean, build: Execution) {
  return buildPreview({ id, checking }, build);
}

export async function confirmPreview(id: string, build: Execution, retry = false) {
  const capture: Preview = { id, checking: true };
  const checked = await buildPreview(capture, build).catch((error) => {
    if (retry)
      throw new UncertainWrite(
        id,
        "Не удалось проверить прежний снимок. Сверьте предыдущую попытку в 1С.",
        error,
      );
    throw error;
  });
  if (checked.isError || !capture.execute) {
    if (retry)
      throw new UncertainWrite(
        id,
        "Не удалось повторно подтвердить исходный снимок. Сверьте предыдущую попытку в 1С.",
      );
    if (checked.isError) return checked;
    throw new InputError("Нет проверенного плана записи. Выполните новый предпросмотр.");
  }
  return capture.execute();
}

async function buildPreview(capture: Preview, build: Execution) {
  const { checking } = capture;
  return preview.run(capture, async () => {
    const result = await build();
    if (result.isError) return result;
    if (!capture.finish || !result.structuredContent) {
      if (checking)
        throw new InputError("Состав или результат проверок изменился. Нужен новый предпросмотр.");
      return result;
    }
    // operationId назначается обёрткой после построения карточки. Время измерения не часть согласия.
    const viewHash = fingerprintWriteInput("preview", { ...result.structuredContent, elapsedMs: undefined });
    await capture.finish(viewHash);
    const operation = operationContext.getStore();
    if (checking && operation) operation.checkedView = result.structuredContent;
    await capture.afterSave?.();
    return result;
  });
}
