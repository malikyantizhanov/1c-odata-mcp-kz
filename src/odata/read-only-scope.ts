import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Вызов «только для чтения» (read.document.prepare_document и тот же разбор из REST): на всё время вызова клиент
 * 1С и журнал операций отказывают в любой записи — POST/PATCH/DELETE, подготовке операции, шагах и заявках
 * импорта. Это страховка от ошибки в коде, а не проверка прав: у checkingPreview свой смысл (сверка предпросмотра
 * в инструментах записи), здесь его не используем.
 */

const scope = new AsyncLocalStorage<string>();

/** Выполняет fn как вызов только для чтения (name — имя инструмента для текста ошибки). */
export function withReadOnlyCall<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return scope.run(name, fn);
}

/** Имя текущего вызова только для чтения или undefined. */
export function inReadOnlyCall(): string | undefined {
  return scope.getStore();
}

/** Внутренняя ошибка (не InputError): попытка записи внутри вызова только для чтения — ошибка кода. */
export function assertNotReadOnlyCall(what: string): void {
  const name = scope.getStore();
  if (name) throw new Error(`${name}: вызов только для чтения — запись запрещена (${what}).`);
}
