import type { Connection } from "../context.js";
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
import { collectDocuments } from "../odata/aggregate.js";
import { and, cmp, odataGuid } from "../odata/query.js";
import { DOCUMENTS, CATALOGS, resolveEntity } from "../config/mapping.js";
import { activeReferences, type ActiveReference } from "../odata/active-reference.js";
import { EMPTY_GUID, guidValue } from "../odata/guid.js";
import { nameKey } from "../odata/name-match.js";
import { loadChart } from "../odata/chart-snapshot.js";
import { accountInfo, subcontoKinds } from "../tools/chart.js";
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

/** Все субсчета префикса и все слоты. В старых публикациях без видов субконто доступен
 * поиск по контрагентам, а переданный напрямую GUID может относиться и к другому типу. */
async function resolveSubconto(
  conn: CoreContext["conn"],
  account: string,
  value: string,
): Promise<ActiveReference> {
  const available = await conn.available();
  const cp = resolveEntity(CATALOGS.counterparties, available);
  const { rows } = await loadChart(conn);
  const kinds = await subcontoKinds(conn);
  const types = new Set<string>();
  const codeByRef = new Map<string, string>();
  for (const row of rows) {
    if (row.DeletionMark === true || !String(row.Code).startsWith(account)) continue;
    for (const slot of accountInfo(row, kinds, codeByRef).subconto) {
      for (const type of slot.types) types.add(type.replace(/^StandardODATA\./, ""));
      // В публикациях без ValueType допустимо точное совпадение имени вида с именем справочника.
      if (!slot.types.length && slot.kind) {
        const key = nameKey("Catalog_" + slot.kind);
        for (const set of available) if (nameKey(set) === key) types.add(set);
      }
    }
  }
  const guid = guidValue(value);
  const sets = new Set<string>();
  if (cp && (!types.size || types.has(cp))) sets.add(cp);
  for (const type of types) {
    if (available.has(type) && (type.startsWith("Catalog_") || (guid && type.startsWith("Document_"))))
      sets.add(type);
  }
  // Прямая ссылка допустима и для неопубликованного типа. Если справочник доступен,
  // отсутствие активной записи нельзя трактовать как разрешение использовать переданный GUID.
  if (guid && guid !== EMPTY_GUID && !sets.size) return { id: guid, name: guid };
  const hits: ActiveReference[] = [];
  for (const set of sets) hits.push(...(await activeReferences(conn, set, value)));
  if (hits.length === 1) return hits[0]!;
  throw new ProblemError({
    status: 422,
    param: "subconto",
    code: hits.length ? "ambiguous_reference" : "not_found",
    what: hits.length
      ? `По запросу «${value}» найдено несколько значений субконто счёта ${account}. Укажите id.`
      : `Субконто «${value}» не найдено среди активных элементов для счёта ${account}.`,
    ...(hits.length
      ? {
          allowedValues: hits.map(({ id, name, bin }) => `${name} (${bin ? `БИН ${bin}, ` : ""}id ${id})`),
        }
      : {}),
  });
}

const NATIVE = new Set(["debtors", "creditors", "publication"]);

/** Урезанный limit — справка, когда отчёт всё равно отдан целиком: строк в нём меньше предела. */
const capped = (warnings: CallWarning[], whole: boolean): CallWarning[] =>
  warnings.map((w) => (whole && w.code === "limit_capped" ? { ...w, level: "info" } : w));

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
    const whole = (native.page as { complete?: boolean } | undefined)?.complete === true;
    return { ...base, ...native, warnings: [...capped(warnings, whole), ...(native.warnings ?? [])] };
  }

  const tool = r.tools?.[0];
  if (!tool)
    throw new ProblemError({
      code: "not_implemented",
      what: `${resourcePath(r)} пока не реализован.`,
      status: 501,
    });
  // ОСВ по нескольким счетам: один запрос — отдельный блок по каждому, без общей суммы разных счетов.
  const accounts = r.name === "trial-balance" ? [...new Set(splitList(params.account))] : [];
  if (accounts.length > 1)
    return { ...base, ...(await severalAccounts(ctx, r, parsed.params, accounts)), warnings };
  const args: Record<string, unknown> = {};
  for (const spec of r.filters) {
    const value = spec.name === "organization" ? organization : params[spec.name];
    if (value === undefined || !spec.arg) continue;
    args[spec.arg] = spec.name === "resource" ? onecNameOf(value) : argValue(spec, value);
  }
  if (params.subconto && (r.name === "trial-balance" || r.name === "account-card")) {
    const subconto = await resolveSubconto(ctx.conn, params.account!, params.subconto);
    args.subconto = subconto.id;
    applied.subconto = subconto;
    if (r.name === "trial-balance") {
      args.byAnalytics = true;
      applied.byAnalytics = true;
    }
  }
  if (r.paged && parsed.offset) args.offset = parsed.offset;
  const { data, warnings: toolWarnings } = await callToolData(ctx.callTool, tool, args);
  const nextOffset = typeof data.nextOffset === "number" ? data.nextOffset : undefined;
  const whole = nextOffset === undefined && (r.paged || data.truncated === false);
  return {
    ...base,
    ...(r.name === "trial-balance" && params.subconto
      ? {
          // Итоги инструмента по всем отобранным проводкам, включая следующие страницы аналитики.
          totals: Object.fromEntries(
            [
              "openingDebit",
              "openingCredit",
              "debitTurnover",
              "creditTurnover",
              "closingDebit",
              "closingCredit",
              "openingNet",
              "closingNet",
            ].map((field) => [field, data[field]]),
          ),
        }
      : {}),
    ...(r.paged
      ? {
          page: {
            ...(params.limit ? { limit: Number(params.limit) } : {}),
            hasMore: nextOffset !== undefined,
            complete: nextOffset === undefined,
            ...(nextOffset !== undefined
              ? { nextCursor: encodeCursor(nextOffset, paramsHash(r, parsed.params)) }
              : {}),
          },
        }
      : {}),
    appliedFilters: applied,
    asOf: new Date().toISOString(),
    warnings: [...capped(warnings, whole), ...toolWarnings],
    source: { tool },
    data,
  };
}

const splitList = (value: string | undefined): string[] =>
  (value ?? "")
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);

const MAX_ACCOUNTS = 20;

async function severalAccounts(
  ctx: ReportContext,
  r: ResourceDef,
  params: Record<string, string>,
  accounts: string[],
): Promise<Omit<ReportResult, "resource" | "path" | "title" | "warnings">> {
  if (accounts.length > MAX_ACCOUNTS)
    throw new ProblemError({
      code: "invalid_value",
      what: `account: не больше ${MAX_ACCOUNTS} счетов за запрос, получено ${accounts.length}.`,
      hint: "Общий префикс читает все субсчета сразу: «12» — 1210, 1250, 1280…",
      param: "account",
      status: 422,
    });
  const blocks = await Promise.all(accounts.map((account) => runReport(ctx, r.name, { ...params, account })));
  const { account: _one, ...common } = blocks[0]!.appliedFilters as Record<string, unknown>;
  return {
    appliedFilters: { ...common, account: accounts },
    asOf: blocks[0]!.asOf,
    source: blocks[0]!.source,
    data: {
      accounts: blocks.map((block, i) => ({
        account: accounts[i],
        ...(block.page?.hasMore ? { page: block.page } : {}),
        ...(block.warnings.length ? { warnings: block.warnings } : {}),
        ...(block.data as Record<string, unknown>),
      })),
    },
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

/** Внутренний метод REST. В публичном каталоге MCP старый инструмент отсутствует. */
export function withTaxReport(conn: Connection, call: ToolCaller): ToolCaller {
  return async (name, args) => {
    if (name !== "read.analytics.get_taxes_paid") return call(name, args);
    const from = String(args.from),
      to = String(args.to);
    if (from > to)
      throw new ProblemError({
        code: "invalid_value",
        what: "Дата начала позже даты окончания.",
        status: 422,
      });
    const org = args.organization
      ? await requestOrganization(conn, { explicit: String(args.organization), required: true })
      : undefined;
    const meta = await conn.getMetadata();
    const totals = new Map<string, number>();
    let sources = 0;
    for (const set of [...DOCUMENTS.bankOut, ...DOCUMENTS.cashOut]) {
      const props = new Set(meta.entities.get(set)?.properties.map((p) => p.name));
      if (!props.has("ВидОперации") || !props.has("СуммаДокумента")) continue;
      sources++;
      const fields = ["ВидНалога_Key", "КодБК", "Оплачено", "ВидОперации", "СуммаДокумента", "Date"].filter(
        (k) => props.has(k),
      );
      const { rows } = await collectDocuments(conn, set, {
        dateField: "Date",
        from,
        to,
        select: fields,
        baseFilter: and(
          "Posted eq true",
          "DeletionMark eq false",
          org?.organization ? cmp("Организация_Key", "eq", odataGuid(org.organization.ref)) : undefined,
        ),
      });
      for (const row of rows) {
        if (row.Оплачено === false || row.ВидОперации !== "ПеречислениеНалога") continue;
        const key = String(row.КодБК || row.ВидНалога_Key || "Без разбивки");
        totals.set(key, (totals.get(key) ?? 0) + Math.round(Number(row.СуммаДокумента) * 100));
      }
    }
    if (!sources)
      throw new ProblemError({
        code: "not_published",
        what: "В базе недоступны данные о налоговых платежах.",
        status: 424,
      });
    const byTax = Object.fromEntries([...totals].map(([k, v]) => [k, v / 100]));
    return {
      content: [],
      structuredContent: { from, to, total: [...totals.values()].reduce((a, b) => a + b, 0) / 100, byTax },
    };
  };
}
