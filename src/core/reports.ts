import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ProblemError, type Problem } from "../errors.js";
import type { CallWarning } from "../tools/call-log.js";
import type { ToolError } from "../tools/problem.js";
import type { CoreContext } from "./engine.js";
import { requireResource } from "./engine.js";
import { requestOrganization } from "./organization.js";
import { encodeCursor, paramsHash, parseParams, type RawQuery } from "./query.js";
import {
  availability,
  resolveResource,
  resourcePath,
  RESOURCES,
  type FilterSpec,
  type ResourceDef,
} from "./registry/index.js";
import { settlementsReport } from "./settlements.js";
import { kzNow } from "../odata/kz-time.js";

/**
 * Отчёты `/v1/reports/{report}` и системные ресурсы `/v1/system/{name}` (план §2.5, §2.9; только GET). Источник
 * данных — существующий MCP-инструмент (`tools[0]` в реестре): параметры REST переводятся в его аргументы (`arg`),
 * ответ инструмента (structuredContent) отдаётся в `data` без изменений, ошибка — в едином формате problem+json.
 * Неизвестный параметр — 422 до вызова 1С. Собственная логика ядра — только там, где правило предметной области
 * требует иного, чем инструмент: дебиторка/кредиторка (долг и авансы раздельно, без автозачёта, план §11 п.2) и
 * публикация реестра в базе.
 */

/** Вызов MCP-инструмента тем же путём, что tools/call (валидация, журнал вызовов, единый формат ошибки). */
export type ToolCaller = (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;

export interface ReportContext extends CoreContext {
  callTool: ToolCaller;
}

export interface ReportResult {
  resource: string;
  path: string;
  title: string;
  /** Итоги — первыми (план §4), если отчёт их считает сам. */
  totals?: Record<string, unknown>;
  page?: { limit?: number; hasMore: boolean; complete: boolean; nextCursor?: string };
  appliedFilters: Record<string, unknown>;
  asOf: string;
  warnings: CallWarning[];
  /** Откуда данные: MCP-инструмент (тот же, что у агента в MCP) или расчёт ядра коннектора по данным 1С. */
  source: { tool?: string; native?: string };
  data: unknown;
}

/** REST-статус по коду ошибки 1С (а не сырой статус ответа 1С): 502/503/504 — по плану §5. */
const ONEC_STATUS: Readonly<Record<string, number>> = {
  onec_error: 502,
  onec_bad_response: 502,
  onec_unavailable: 503,
  onec_timeout: 504,
  too_many_requests: 429,
};

/** Ошибка из ответа инструмента (structuredContent.error) → ProblemError с тем же кодом. */
export function toolProblem(result: CallToolResult): ProblemError {
  const err = (result.structuredContent as { error?: ToolError } | undefined)?.error;
  const text = result.content
    .filter((c) => c.type === "text")
    .map((c) => (c as { text: string }).text)
    .join(" ")
    .trim();
  if (!err)
    return new ProblemError({ code: "invalid_input", what: text || "Ошибка инструмента.", status: 422 });
  const problem: Problem = {
    code: err.code,
    what: err.what || text,
    ...(err.hint ? { hint: err.hint } : {}),
    ...(err.useTool ? { useTool: err.useTool } : {}),
    ...(err.param ? { param: err.param } : {}),
    ...(err.allowedValues ? { allowedValues: err.allowedValues } : {}),
    ...(err.suggestion !== undefined ? { suggestion: err.suggestion } : {}),
    ...(err.steps ? { steps: err.steps } : {}),
    ...(err.details ? { details: err.details } : {}),
    status: ONEC_STATUS[err.code] ?? (err.status && err.status >= 400 ? err.status : 500),
  };
  const e = new ProblemError(problem);
  (e as ProblemError & { retryable?: boolean }).retryable = err.retryable;
  return e;
}

/** Вызов инструмента: успех — structuredContent (без warnings) и предупреждения инструмента; ошибка — throw. */
export async function callToolData(
  callTool: ToolCaller,
  name: string,
  args: Record<string, unknown>,
): Promise<{ data: Record<string, unknown>; warnings: CallWarning[]; result: CallToolResult }> {
  const result = await callTool(name, args);
  if (result.isError) throw toolProblem(result);
  const { warnings, ...data } = (result.structuredContent ?? {}) as Record<string, unknown>;
  return { data, warnings: Array.isArray(warnings) ? (warnings as CallWarning[]) : [], result };
}

/** Значение параметра → аргумент инструмента по типу спецификации. */
function argValue(spec: FilterSpec, value: string): unknown {
  if (spec.argValues?.[value] !== undefined) return spec.argValues[value];
  switch (spec.type) {
    case "boolean":
      return value === "true";
    case "number":
      return Number(value);
    case "list":
    case "guid-list":
      return value.split(",").filter(Boolean);
    default:
      return value;
  }
}

const NATIVE = new Set(["debtors", "creditors", "publication"]);

/** Отчёт или системный ресурс по имени (каноническому или алиасу) — только GET. */
export async function runReport(ctx: ReportContext, name: string, raw: RawQuery): Promise<ReportResult> {
  const { r, warnings: nameWarnings } = requireResource(name, { write: false });
  if (r.kind !== "report" && r.kind !== "system")
    throw new ProblemError({
      code: "resource_unknown",
      what: `${resourcePath(r)} — не отчёт.`,
      details: { useEndpoint: resourcePath(r) },
      status: 404,
    });
  const parsed = parseParams(r, raw);
  const warnings = [...nameWarnings, ...parsed.warnings];
  const params = { ...parsed.params };
  // ОСВ: без периода — с 1 января текущего года по сегодня (агент бухгалтера часто не указывает даты).
  if (r.name === "trial-balance") {
    // «Сегодня» — по Алматы (UTC+5): с 00:00 до 05:00 по Алматы дата в UTC ещё вчерашняя.
    const today = kzNow(new Date()).date;
    const yearStart = `${today.slice(0, 4)}-01-01`;
    const missingFrom = !params.from;
    const missingTo = !params.to;
    if (missingFrom) params.from = yearStart;
    if (missingTo) params.to = today;
    if (missingFrom || missingTo) {
      warnings.push({
        code: "default_period",
        detail:
          `Период ОСВ не задан полностью — взят ${params.from}…${params.to}` +
          (missingFrom && missingTo
            ? " (с начала года по сегодня)."
            : missingFrom
              ? " (from — с начала года)."
              : " (to — сегодня)."),
        ...(missingFrom ? { param: "from" } : { param: "to" }),
      });
    }
    if (params.from && params.to && params.from > params.to)
      throw new ProblemError({
        code: "invalid_value",
        what: `Период задан наоборот: from=${params.from} позже to=${params.to}.`,
        param: "from",
        status: 422,
      });
  }
  const applied: Record<string, unknown> = { ...params };
  const base = { resource: r.name, path: resourcePath(r), title: r.title };

  // Организация по умолчанию — из X-Organization (DECISIONS #7); явный параметр важнее.
  const orgSpec = r.filters.find((f) => f.name === "organization");
  let organization = params.organization;
  if (orgSpec && !organization && ctx.organizationHeader) {
    organization = ctx.organizationHeader;
    applied.organization = { value: organization, source: "X-Organization" };
  }

  if (NATIVE.has(r.name)) {
    const native = await runNative(ctx, r, params, organization, parsed.offset, applied);
    return { ...base, ...native, warnings: [...warnings, ...(native.warnings ?? [])] };
  }

  const tool = r.tools?.[0];
  if (!tool)
    throw new ProblemError({
      code: "not_implemented",
      what: `${resourcePath(r)} пока не реализован.`,
      status: 501,
    });
  const args: Record<string, unknown> = {};
  for (const spec of r.filters) {
    const value = spec.name === "organization" ? organization : params[spec.name];
    if (value === undefined || !spec.arg) continue;
    args[spec.arg] = spec.name === "resource" ? onecNameOf(value) : argValue(spec, value);
  }
  if (r.paged && parsed.offset) args.offset = parsed.offset;
  const { data, warnings: toolWarnings } = await callToolData(ctx.callTool, tool, args);
  const nextOffset = typeof data.nextOffset === "number" ? data.nextOffset : undefined;
  return {
    ...base,
    ...(r.paged
      ? {
          page: {
            ...(params.limit ? { limit: Number(params.limit) } : {}),
            hasMore: nextOffset !== undefined,
            complete: nextOffset === undefined,
            ...(nextOffset !== undefined
              ? { nextCursor: encodeCursor(nextOffset, paramsHash(r, params)) }
              : {}),
          },
        }
      : {}),
    appliedFilters: applied,
    asOf: new Date().toISOString(),
    warnings: [...warnings, ...toolWarnings],
    source: { tool },
    data,
  };
}

/** kz-guide: ресурс API или алиас → имя объекта 1С для инструмента. */
function onecNameOf(value: string): string {
  const hit = resolveResource(value, { allowFuzzy: false });
  return hit?.resource.onecNames[0] ?? value;
}

async function runNative(
  ctx: ReportContext,
  r: ResourceDef,
  params: Record<string, string>,
  organization: string | undefined,
  offset: number,
  applied: Record<string, unknown>,
): Promise<Omit<ReportResult, "resource" | "path" | "title">> {
  const asOf = new Date().toISOString();
  if (r.name === "publication") {
    const available = await ctx.conn.available();
    const objects = RESOURCES.filter((x) => x.onecNames.length && x.wave === 1);
    const missing = objects.filter((x) => availability(x, available) === "not_published");
    return {
      totals: {
        resources: objects.length,
        published: objects.length - missing.length,
        notPublished: missing.length,
      },
      appliedFilters: applied,
      asOf,
      warnings: [],
      source: { native: "publication" },
      data: {
        notPublished: missing.map((x) => ({
          resource: x.name,
          path: resourcePath(x),
          title: x.title,
          onecNames: x.onecNames,
          ...(x.oftenUnpublished ? { oftenUnpublished: true } : {}),
        })),
        planned: RESOURCES.filter((x) => x.wave === 2).map((x) => resourcePath(x)),
        hint: "Неопубликованный объект отдаёт 424 not_published; добавить его в «Состав OData» может администратор 1С.",
      },
    };
  }
  // debtors / creditors: долг и авансы раздельно, без взаимозачёта (план §11 п.2).
  const org = organization
    ? await requestOrganization(ctx.conn, { explicit: organization, required: false })
    : undefined;
  if (org?.organization)
    applied.organization = {
      id: org.organization.ref,
      name: org.organization.name,
      source: params.organization ? "param" : "X-Organization",
    };
  const includeAdvances = params.includeAdvances !== "false";
  applied.includeAdvances = includeAdvances;
  const limit = params.limit ? Number(params.limit) : 100;
  const report = await settlementsReport(ctx.conn, {
    kind: r.name as "debtors" | "creditors",
    asOf: params.asOf,
    orgKey: org?.organization?.ref,
    includeAdvances,
    limit,
    offset,
  });
  const hasMore = report.debts.hasMore || !!report.advances?.hasMore;
  const { totals, ...data } = report;
  return {
    totals,
    page: {
      limit,
      hasMore,
      complete: !hasMore,
      ...(hasMore ? { nextCursor: encodeCursor(offset + limit, paramsHash(r, params)) } : {}),
    },
    appliedFilters: applied,
    asOf: params.asOf ?? asOf,
    warnings: [],
    source: { native: "settlements" },
    data,
  };
}
