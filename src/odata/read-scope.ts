import { AsyncLocalStorage } from "node:async_hooks";
import type { ODataEntity } from "../types/odata.js";
import { pointOf, RefReads } from "./ref-reads.js";

/**
 * Чтения одного вызова (read.document.prepare_document): одинаковый GET к 1С выполняется один раз — повтор берёт
 * тот же ответ (копию); одновременно к 1С — не больше limit запросов (остальные ждут очереди); requests — сколько
 * запросов ушло в 1С. Подключается в ODataClient.getCollection / getEntity / findEntity; вне scope — как раньше.
 * Карточки справочников по ссылке собираются в один запрос (ref-reads). Кэш живёт только до конца вызова: следующий вызов читает 1С заново.
 */

interface ReadScope {
  client: object;
  limit: number;
  active: number;
  queue: Array<() => void>;
  cache: Map<string, Promise<unknown>>;
  refs: RefReads;
  requests: number;
  peak: number;
}

const scope = new AsyncLocalStorage<ReadScope>();

/** Не больше стольких запросов к 1С одновременно в одном вызове. */
export const READ_SCOPE_LIMIT = 5;
/** То же для проверки записи: у документа до полутора десятков справочников, и список документов читает их вместе. */
export const WRITE_READS = 8;

/** Выполняет fn с кэшем и ограничением чтений клиента client; requests — число запросов к 1С за вызов. */
export async function withReadScope<T>(
  client: object,
  fn: () => Promise<T>,
  limit = READ_SCOPE_LIMIT,
): Promise<{ value: T; requests: number; peak: number }> {
  // Вложенный вызов пользуется областью внешнего: общие чтения и общая очередь.
  const outer = scope.getStore();
  if (outer?.client === client) return { value: await fn(), requests: outer.requests, peak: outer.peak };
  const s = newScope(client, limit);
  const value = await scope.run(s, fn);
  return { value, requests: s.requests, peak: s.peak };
}

function newScope(client: object, limit: number): ReadScope {
  const s: ReadScope = {
    client,
    limit,
    active: 0,
    queue: [],
    cache: new Map(),
    refs: new RefReads((run) => gated(s, run)),
    requests: 0,
    peak: 0,
  };
  return s;
}

/** Столько живут чтения справочников, общие для подтверждений одной пачки документов. */
const SHARED_MS = 30_000;
const shared = new WeakMap<object, { scope: ReadScope; until: number }>();

/**
 * Проверка перед записью с чтениями, общими для соседних подтверждений той же базы. Платежи одной выписки ссылаются
 * на одни и те же организацию, валюту, счета и статьи: без этого каждый документ читает их заново, эти чтения
 * занимают 1С, и сама запись вместо 1,5 с длится 3,3 с (24.12.2026). Отказ по общим чтениям не окончателен:
 * вызывающий повторяет проверку со свежими.
 */
export async function withSharedReads<T>(client: object, fn: () => Promise<T>): Promise<T> {
  let held = shared.get(client);
  if (!held || held.until <= Date.now()) {
    held = { scope: newScope(client, WRITE_READS), until: Date.now() + SHARED_MS };
    shared.set(client, held);
  }
  return scope.run(held.scope, fn);
}

/** Справочник изменён через это подключение: прежние чтения больше не годятся. */
export function forgetSharedReads(client: object): void {
  shared.delete(client);
}

async function gated<T>(s: ReadScope, run: () => Promise<T>): Promise<T> {
  // Место освобождает завершившийся запрос и передаёт его ждущему: active не превышает limit.
  if (s.active >= s.limit) await new Promise<void>((resolve) => s.queue.push(resolve));
  else s.active++;
  s.requests++;
  s.peak = Math.max(s.peak, s.active);
  try {
    return await run();
  } finally {
    const next = s.queue.shift();
    if (next) next();
    else s.active--;
  }
}

/**
 * GET по пути path внутри scope этого клиента: из кэша вызова или через очередь; вне scope — run() как есть.
 * fetch — чтение списка: им карточки, запрошенные вместе, читаются одной пачкой.
 */
export function scopedRead<T>(
  client: object,
  path: string,
  run: () => Promise<T>,
  fetch: (path: string) => Promise<{ value?: ODataEntity[] }>,
): Promise<T> {
  const s = scope.getStore();
  if (!s || s.client !== client) return run();
  let p = s.cache.get(path) as Promise<T> | undefined;
  if (!p) {
    const point = pointOf(path);
    p = point ? s.refs.read(point, run, fetch) : gated(s, run);
    s.cache.set(path, p);
    // Ошибка не кэшируется: повтор того же чтения пойдёт в 1С.
    p.catch(() => s.cache.delete(path));
  }
  // Вызывающий может менять ответ — каждому своя копия.
  return p.then((v) => (v === undefined ? v : structuredClone(v)));
}
