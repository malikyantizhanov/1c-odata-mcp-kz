import { createHash, randomUUID } from "node:crypto";
import { ProblemError } from "../errors.js";
import { guidOf } from "../odata/guid.js";
import { withPlanned } from "../odata/planned.js";
import {
  confirmOperation,
  findOperation,
  linkOperation,
  plannedParents,
  type OperationsContext,
  type OpResponse,
} from "../core/operations.js";
import { problemDetails } from "../core/problem-details.js";
import type { RestRequest, RestResponse } from "./router.js";

/**
 * Список операций одним запросом: несколько документов сложной задачи (договор → счёт → реализация → счёт-фактура).
 *
 * Предпросмотр — `POST /v1/operations {items: [{key?, method?, path, body?, ifMatch?}]}`. Элемент — обычный запрос
 * записи /v1; каждый становится отдельной операцией со своим operationId и GUID, назначенным ЗАРАНЕЕ (plannedId).
 * Поэтому следующий элемент ссылается на ещё не записанный предыдущий: значение «@ключ» в теле заменяется его GUID.
 * Основание из прежнего списка называется в dependsOn (его operationId), а в теле стоит его plannedId. Карточки
 * справочников, которые создадут основания, проверки читают из этих операций: документ нового контрагента по новому
 * договору готов целиком до первой записи.
 *
 * Запись — `POST /v1/operations/confirm {operations: [operationId…]}` с токеном бэкенда. Порядок — по ссылкам между
 * элементами: зависимый ждёт основание и не отправляется, если оно не записалось; остальные продолжаются. По каждому
 * GUID — свой итог с проверкой. Не уложились во время ответа — status in_progress: повторите тот же запрос, записанное
 * второй раз не отправляется.
 */
const MAX_ITEMS = 100;
/** Предпросмотры ждут общие чтения; сколько запросов уходит в 1С одновременно, ограничивает область чтения списка. */
const PREVIEWS = 100;
const WRITES = 3;
/** Новые записи после этого срока не начинаем: ответ должен успеть до таймаута вызывающего. */
const CONFIRM_BUDGET_MS = 45_000;
const JSON_TYPE = "application/json; charset=utf-8";

type Row = Record<string, unknown>;
type Runner = (req: RestRequest) => Promise<RestResponse>;

interface Item {
  key: string;
  method: string;
  path: string;
  body?: unknown;
  ifMatch?: string;
  dependsOn: string[];
}

const isRow = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);

const invalid = (what: string, param: string, hint?: string) =>
  new ProblemError({ code: "invalid_value", what, param, ...(hint ? { hint } : {}), status: 422 });

function onlyFields(row: Row, allowed: readonly string[], at: string): void {
  const extra = Object.keys(row).filter((k) => !allowed.includes(k));
  if (extra.length)
    throw new ProblemError({
      code: "unknown_field",
      what: `${at}: поля ${extra.join(", ")} не поддерживаются.`,
      param: extra[0]!,
      allowedValues: [...allowed],
      status: 422,
    });
}

function parseItems(body: unknown): Item[] {
  if (!isRow(body) || !Array.isArray(body.items) || !body.items.length)
    throw invalid("Нужен список items: [{key, path, body}].", "items");
  onlyFields(body, ["items"], "Список операций");
  if (body.items.length > MAX_ITEMS)
    throw invalid(`В одном списке до ${MAX_ITEMS} операций, передано ${body.items.length}.`, "items");
  const seen = new Set<string>();
  return body.items.map((raw: unknown, i) => {
    const at = `items[${i}]`;
    if (!isRow(raw)) throw invalid(`${at} — объект {key, path, body}.`, at);
    onlyFields(raw, ["key", "method", "path", "body", "ifMatch", "dependsOn"], at);
    const key = raw.key === undefined ? String(i + 1) : String(raw.key).trim();
    if (!/^[\p{L}\p{N}_.-]{1,64}$/u.test(key))
      throw invalid(`${at}.key — до 64 букв, цифр и знаков «_ . -».`, `${at}.key`);
    if (seen.has(key)) throw invalid(`Ключ «${key}» в списке повторяется.`, `${at}.key`);
    seen.add(key);
    const method = String(raw.method ?? "POST").toUpperCase();
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(method))
      throw invalid(`${at}.method — POST, PUT, PATCH или DELETE.`, `${at}.method`);
    const path = typeof raw.path === "string" ? raw.path.trim() : "";
    if (!path.startsWith("/v1/") || /^\/v1\/(?:operations|prepare)(?:\/|$)/.test(path) || /[?#]/.test(path))
      throw invalid(`${at}.path — путь записи, напр. /v1/documents/invoices.`, `${at}.path`);
    const basis = raw.dependsOn ?? [];
    if (
      !Array.isArray(basis) ||
      basis.length > MAX_ITEMS ||
      !basis.every((id) => typeof id === "string" && id)
    )
      throw invalid(`${at}.dependsOn — список operationId оснований.`, `${at}.dependsOn`);
    return {
      key,
      method,
      path,
      dependsOn: basis as string[],
      ...(raw.body !== undefined ? { body: raw.body } : {}),
      ...(typeof raw.ifMatch === "string" ? { ifMatch: raw.ifMatch } : {}),
    };
  });
}

/** Ссылки «@ключ» на предыдущие элементы. Ссылка вперёд или на себя — ошибка: порядок записи был бы невозможен. */
function linksOf(
  value: unknown,
  position: ReadonlyMap<string, number>,
  found = new Set<string>(),
): Set<string> {
  if (typeof value === "string") {
    if (value.startsWith("@") && position.has(value.slice(1))) found.add(value.slice(1));
  } else if (Array.isArray(value)) for (const v of value) linksOf(v, position, found);
  else if (isRow(value)) for (const v of Object.values(value)) linksOf(v, position, found);
  return found;
}

function withLinks(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return (value.startsWith("@") && ids.get(value.slice(1))) || value;
  if (Array.isArray(value)) return value.map((v) => withLinks(v, ids));
  if (isRow(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withLinks(v, ids)]));
  return value;
}

/** Не больше limit одновременно; порядок запуска — порядок списка. */
function gate(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await work();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

export async function previewList(
  ctx: OperationsContext,
  body: unknown,
  idempotencyKey: string | undefined,
  run: Runner,
): Promise<OpResponse> {
  const items = parseItems(body);
  const position = new Map(items.map((item, i) => [item.key, i]));
  const links = items.map((item, i) => {
    const found = linksOf(item.body, position);
    for (const key of found)
      if (position.get(key)! >= i)
        throw invalid(
          `items[${i}] ссылается на «@${key}», который стоит не раньше него.`,
          `items[${i}].body`,
          "Сначала перечислите основание, затем зависимый документ.",
        );
    return [...found];
  });
  // У каждого элемента свой ключ: два одинаковых документа в списке — два документа, а не один предпросмотр.
  const listKey = createHash("sha256")
    .update(idempotencyKey ?? randomUUID())
    .digest("hex");
  const limited = gate(PREVIEWS);
  const done: Promise<Row>[] = [];
  items.forEach((item, i) => {
    done.push(
      (async () => {
        const parents = await Promise.all(links[i]!.map(async (key) => done[position.get(key)!]!));
        const failed = parents.find((p) => p.status !== "preview" || !p.plannedId);
        if (failed)
          return {
            key: item.key,
            status: "skipped",
            dependsOn: links[i],
            problem: {
              code: "dependency_failed",
              title: `Не подготовлено: основание «${String(failed.key)}» не готово.`,
            },
          };
        const ids = new Map(parents.map((p) => [String(p.key), String(p.plannedId)]));
        const basis = await plannedParents(ctx, [
          ...parents.map((p) => String(p.operationId)),
          ...item.dependsOn,
        ]);
        const res = await limited(() =>
          withPlanned(basis.cards, () =>
            run({
              method: item.method,
              path: item.path,
              ...(item.body !== undefined ? { body: withLinks(item.body, ids) } : {}),
              headers: { ifMatch: item.ifMatch, idempotencyKey: `${listKey}:${i + 1}` },
            }),
          ),
        );
        const answer = (isRow(res.body) ? res.body : {}) as Row;
        if (res.status !== 202)
          return {
            key: item.key,
            ...(res.status < 300 ? answer : { status: "failed", problem: answer }),
          };
        if (basis.parents.length) await linkOperation(ctx, String(answer.operationId), basis.parents);
        return { key: item.key, ...answer, ...(links[i]!.length ? { dependsOn: links[i] } : {}) };
      })().catch((e: unknown) => ({
        key: item.key,
        status: "failed",
        problem: problemDetails(e, ctx.traceId),
      })),
    );
  });
  const rows = await Promise.all(done);
  const ready = rows.filter((r) => r.status === "preview").length;
  return {
    status: 200,
    headers: { "Content-Type": JSON_TYPE },
    body: {
      status: ready === rows.length ? "preview" : ready ? "partial" : "failed",
      total: rows.length,
      ready,
      operations: rows.filter((r) => r.status === "preview").map((r) => r.operationId),
      items: rows,
      confirm: { method: "POST", path: "/v1/operations/confirm", header: "X-Confirm-Token", by: "backend" },
    },
  };
}

const WRITTEN = new Set(["applied", "already_applied", "applied_with_conflict"]);

export async function confirmList(
  ctx: OperationsContext,
  body: unknown,
  budgetMs = CONFIRM_BUDGET_MS,
): Promise<OpResponse> {
  if (!isRow(body) || !Array.isArray(body.operations) || !body.operations.length)
    throw invalid("Нужен список operations: [operationId…] из предпросмотра.", "operations");
  onlyFields(body, ["operations"], "Подтверждение списка");
  const ids = body.operations.map(String);
  if (ids.length > MAX_ITEMS)
    throw invalid(`За один раз до ${MAX_ITEMS} операций, передано ${ids.length}.`, "operations");
  if (new Set(ids).size !== ids.length) throw invalid("operationId в списке повторяется.", "operations");
  const deadline = Date.now() + budgetMs;
  const loaded = await Promise.all(ids.map((id) => findOperation(ctx, id)));
  const place = new Map(ids.map((id, i) => [id, i]));
  const limited = gate(WRITES);
  const done: Promise<Row>[] = [];
  // Основание может стоять в списке и позже зависимого: ждём его, а не порядок в запросе. Цикла нет — ссылки
  // предпросмотра всегда ведут назад.
  const start = (i: number): Promise<Row> =>
    (done[i] ??= (async (): Promise<Row> => {
      const id = ids[i]!;
      const op = loaded[i];
      const facts = { operationId: id, ...(op?.plannedId ? { plannedId: op.plannedId } : {}) };
      const parents = (op?.dependsOn ?? []).filter((p) => place.has(p.operationId));
      const before = await Promise.all(parents.map((p) => start(place.get(p.operationId)!)));
      const waiting = before.find((p) => p.status === "pending");
      const blocked = before.find((p) => !WRITTEN.has(String(p.status)));
      if (waiting) return { ...facts, status: "pending" };
      if (blocked)
        return {
          ...facts,
          status: "skipped",
          problem: {
            code: "dependency_failed",
            title: "Не отправлено в 1С: документ-основание не записан.",
            basis: blocked.plannedId ?? blocked.operationId,
          },
        };
      return limited(async () => {
        if (Date.now() >= deadline) return { ...facts, status: "pending" };
        try {
          const res = await confirmOperation(ctx, id);
          const answer = res.body as Row;
          return {
            ...facts,
            ...answer,
            status: String(answer.operationStatus ?? answer.status),
            httpStatus: res.status,
          };
        } catch (e) {
          const problem = problemDetails(e, ctx.traceId);
          return { ...facts, status: "failed", httpStatus: problem.status, problem };
        }
      });
    })());
  const rows = await Promise.all(ids.map((_, i) => start(i)));
  const count = (...states: string[]) => rows.filter((r) => states.includes(String(r.status))).length;
  const applied = count(...WRITTEN);
  const pending = count("pending");
  const unknown = count("outcome_unknown");
  return {
    status: 200,
    headers: { "Content-Type": JSON_TYPE },
    body: {
      status: pending
        ? "in_progress"
        : applied === rows.length
          ? "applied"
          : applied
            ? "partial"
            : unknown
              ? "outcome_unknown"
              : "failed",
      total: rows.length,
      applied,
      failed: count("failed", "incomplete"),
      skipped: count("skipped"),
      unknown,
      pending,
      created: rows
        .filter((r) => WRITTEN.has(String(r.status)))
        .map((r) => guidOf(String(r.id ?? r.plannedId ?? "")))
        .filter(Boolean),
      items: rows,
      ...(pending
        ? {
            instruction:
              "Часть списка ещё не отправлена. Повторите этот же запрос: записанное не создаётся заново.",
          }
        : {}),
    },
  };
}
