import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { ok, fail, guard, databaseField, organizationField, dateField } from "./_shared.js";
import { and, cmp, contains, odataGuid } from "../odata/query.js";
import { CATALOGS, DOC_FIELDS, DOCUMENTS, resolveEntity } from "../config/mapping.js";
import { resolveOrganization } from "../odata/orgs.js";
import { resolveNames, num } from "../odata/accounting.js";
import {
  COUNTERPARTY_KINDS,
  COUNTERPARTY_KIND_HINT,
  counterpartyRefsByKind,
  resolveCashflowItems,
} from "../odata/refilters.js";
import {
  collectDocuments,
  fetchAllForAggregation,
  emptyMeta,
  addMeta,
  type ScanMeta,
} from "../odata/aggregate.js";
import { paymentsBreakdownResultSchema, dealHistoryResultSchema } from "../schemas/output.js";

/** Нормализует GUID-строку для сравнения: без скобок, нижний регистр. */
function normGuid(v: unknown): string {
  return v ? String(v).replace(/[{}]/g, "").trim().toLowerCase() : "";
}

// Деньги копим в ЦЕЛЫХ ТИЫНАХ (float-сложение тысяч сумм даёт дрейф) и делим в конце.
const toCents = (v: unknown): number => Math.round(num(v) * 100);
const fromCents = (c: number): number => Math.round(c) / 100;

/** Множество имён полей сущности из $metadata (для детекта полиморфных полей). */
async function propsOf(conn: Connection, set: string): Promise<Set<string>> {
  const meta = await conn.getMetadata();
  return new Set((meta.entities.get(set)?.properties ?? []).map((p) => p.name));
}

/**
 * Имя поля контрагента в документе: типизированное `Контрагент_Key` (можно
 * фильтровать на сервере) или полиморфное `Контрагент` (Edm.String — фильтруется
 * только на клиенте, серверный eq/substringof по нему в 1С не работает).
 */
function counterpartyField(props: Set<string>): { field: string; serverFilterable: boolean } | undefined {
  if (props.has("Контрагент_Key")) return { field: "Контрагент_Key", serverFilterable: true };
  if (props.has("Контрагент")) return { field: "Контрагент", serverFilterable: false };
  return undefined;
}

/** OR-цепочка серверного фильтра по статьям ДДС (поле Edm.Guid — фильтруется). */
function cashflowItemFilter(refs: string[]): string | undefined {
  if (refs.length === 0) return undefined;
  if (refs.length === 1) return cmp("СтатьяДвиженияДенежныхСредств_Key", "eq", odataGuid(refs[0]!));
  return `(${refs.map((r) => `СтатьяДвиженияДенежныхСредств_Key eq ${odataGuid(r)}`).join(" or ")})`;
}

const GROUP_BY = ["operation", "month", "counterparty", "cashflowItem", "total"] as const;

/** Сумма-копилка по ключу разбивки (суммы — в тиынах). */
interface Bucket {
  key: string;
  count: number;
  cents: number;
  inCents: number;
  outCents: number;
}

export function registerCashflowTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "read.analytics.get_payments_breakdown",
    {
      title: "Разбивка платежей за период",
      description:
        "Суммирует проведённые банковские и кассовые документы за период с разбивкой по выбранному " +
        "признаку (вид операции / месяц / контрагент / статья ДДС / итог). Фильтры: направление " +
        "(приход/расход), контрагент (Ref_Key), категория контрагента (ИП/ЮрЛицо/ФизЛицо/Нерезидент/" +
        "Госорган), статья ДДС (по коду/имени/Ref), подстрока в назначении платежа (напр. «аренда»), " +
        "вид операции. Отвечает на вопросы вроде «сколько процентов получили за год от такого-то банка», " +
        "«сколько заплатили ИП за год», «куда уходили деньги по статьям ДДС», «приход по месяцам». " +
        "Период — даты YYYY-MM-DD. Контрагент в банковских документах хранится полиморфно — фильтр " +
        "применяется на стороне коннектора; статья ДДС / назначение / период / организация — на сервере 1С.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        from: dateField("Дата начала периода"),
        to: dateField("Дата конца периода"),
        direction: z
          .enum(["in", "out", "both"])
          .default("both")
          .describe("in — приход, out — расход, both — оба (по умолчанию)"),
        counterpartyRef: z.string().optional().describe("Ref_Key контрагента (из find_counterparty)"),
        counterpartyKind: z.enum(COUNTERPARTY_KINDS).optional().describe(COUNTERPARTY_KIND_HINT),
        cashflowItem: z
          .string()
          .optional()
          .describe("Статья ДДС: код (напр. «00-000006»), часть наименования (напр. «Аренда») или Ref_Key"),
        purposeContains: z
          .string()
          .optional()
          .describe("Подстрока в назначении платежа (напр. «процент», «депозит», «аренда»)"),
        operationType: z
          .string()
          .optional()
          .describe("Точный вид операции (ВидОперации), напр. «ПрочееПоступление», «Депозит»"),
        groupBy: z
          .enum(GROUP_BY)
          .default("operation")
          .describe(
            "Разбивка: operation (вид операции), month (месяц), counterparty (контрагент), " +
              "cashflowItem (статья ДДС), total (без разбивки)",
          ),
      },
      outputSchema: paymentsBreakdownResultSchema,
    },
    ({
      database,
      organization,
      from,
      to,
      direction,
      counterpartyRef,
      counterpartyKind,
      cashflowItem,
      purposeContains,
      operationType,
      groupBy,
    }) =>
      guard("read.analytics.get_payments_breakdown", async () => {
        const t0 = Date.now();
        if (from > to) return fail(`Период задан наоборот: from (${from}) позже to (${to}).`);
        const conn = ctx.db(database);
        const org = organization ? await resolveOrganization(conn, organization) : undefined;
        const available = await conn.available();

        const kindSet = counterpartyKind ? await counterpartyRefsByKind(conn, counterpartyKind) : undefined;
        const itemMatches = cashflowItem ? await resolveCashflowItems(conn, cashflowItem) : [];
        if (cashflowItem && itemMatches.length === 0) {
          return fail(`Статья ДДС «${cashflowItem}» не найдена в справочнике.`);
        }
        const itemRefs = itemMatches.map((m) => m.ref);

        const inKeys: string[] = [...DOCUMENTS.bankIn, ...DOCUMENTS.cashIn];
        const outKeys: string[] = [...DOCUMENTS.bankOut, ...DOCUMENTS.cashOut];
        const wantKeys: string[] =
          direction === "in" ? inKeys : direction === "out" ? outKeys : [...inKeys, ...outKeys];
        const inSets = new Set(inKeys);

        const cpRef = counterpartyRef ? normGuid(counterpartyRef) : undefined;
        const opType = operationType?.trim();

        // План по каждому опубликованному виду документа (без даты — её добавит collectDocuments).
        interface Plan {
          set: string;
          isIn: boolean;
          cp: ReturnType<typeof counterpartyField>;
          hasCfi: boolean;
          baseFilter: string | undefined;
          select: string[];
        }
        const plans: Plan[] = [];
        for (const candidate of wantKeys) {
          const set = resolveEntity([candidate], available);
          if (!set) continue;
          const props = await propsOf(conn, set);
          const hasPurpose = props.has("НазначениеПлатежа");
          if (purposeContains && !hasPurpose) continue;
          const hasCfi = props.has("СтатьяДвиженияДенежныхСредств_Key");
          if (cashflowItem && !hasCfi) continue;
          const cp = counterpartyField(props);
          const hasOp = props.has("ВидОперации");

          const baseFilter =
            and(
              org ? cmp(DOC_FIELDS.organization, "eq", odataGuid(org.ref)) : undefined,
              cmp(DOC_FIELDS.posted, "eq", "true"),
              cmp(DOC_FIELDS.deletionMark, "eq", "false"),
              purposeContains && hasPurpose ? contains("НазначениеПлатежа", purposeContains) : undefined,
              cpRef && cp?.serverFilterable ? cmp(cp.field, "eq", odataGuid(cpRef)) : undefined,
              hasCfi ? cashflowItemFilter(itemRefs) : undefined,
            ) || undefined;

          const select: string[] = [DOC_FIELDS.date, DOC_FIELDS.amount];
          if (cp) select.push(cp.field);
          if (hasOp) select.push("ВидОперации");
          if (hasCfi) select.push("СтатьяДвиженияДенежныхСредств_Key");

          plans.push({ set, isIn: inSets.has(candidate), cp, hasCfi, baseFilter, select });
        }
        if (plans.length === 0) {
          return fail("Банковские/кассовые документы не опубликованы в OData. Добавьте их в «Состав OData».");
        }

        // Параллельная выборка по видам документов (авто-чанкинг + громкое переполнение внутри).
        const results = await Promise.all(
          plans.map((p) =>
            collectDocuments(conn, p.set, {
              baseFilter: p.baseFilter,
              dateField: DOC_FIELDS.date,
              from,
              to,
              select: p.select,
            }).then((r) => ({ plan: p, rows: r.rows, meta: r.meta })),
          ),
        );

        const buckets = new Map<string, Bucket>();
        const bump = (key: string, cents: number, isIn: boolean): void => {
          const b = buckets.get(key) ?? { key, count: 0, cents: 0, inCents: 0, outCents: 0 };
          b.count += 1;
          b.cents += cents;
          if (isIn) b.inCents += cents;
          else b.outCents += cents;
          buckets.set(key, b);
        };
        let inflowC = 0,
          outflowC = 0,
          docCount = 0;
        let meta: ScanMeta = emptyMeta();
        const cpKeys = new Set<string>();
        const cfiKeys = new Set<string>();

        for (const { plan, rows, meta: m } of results) {
          meta = addMeta(meta, m);
          for (const r of rows) {
            const cpNorm = plan.cp ? normGuid(r[plan.cp.field]) : "";
            if (cpRef && !(plan.cp?.serverFilterable ?? false) && cpNorm !== cpRef) continue;
            if (kindSet && (!cpNorm || !kindSet.has(cpNorm))) continue;
            if (opType && String(r["ВидОперации"] ?? "") !== opType) continue;

            const cents = toCents(r[DOC_FIELDS.amount]);
            docCount += 1;
            if (plan.isIn) inflowC += cents;
            else outflowC += cents;

            let key: string;
            if (groupBy === "operation") key = String(r["ВидОперации"] ?? "—");
            else if (groupBy === "month") key = String(r[DOC_FIELDS.date] ?? "").slice(0, 7);
            else if (groupBy === "counterparty") {
              key = cpNorm;
              if (key) cpKeys.add(key);
            } else if (groupBy === "cashflowItem") {
              key = String(r["СтатьяДвиженияДенежныхСредств_Key"] ?? "").toLowerCase();
              if (key) cfiKeys.add(key);
            } else key = "ИТОГО";
            bump(key, cents, plan.isIn);
          }
        }

        const names = new Map<string, string>();
        if (groupBy === "counterparty" && cpKeys.size) {
          const cpSet = resolveEntity(CATALOGS.counterparties, available);
          if (cpSet) for (const [k, v] of await resolveNames(conn, cpSet, cpKeys)) names.set(normGuid(k), v);
        }
        if (groupBy === "cashflowItem" && cfiKeys.size) {
          const itemSet = resolveEntity(CATALOGS.cashflowItems, available);
          if (itemSet)
            for (const [k, v] of await resolveNames(conn, itemSet, cfiKeys)) names.set(normGuid(k), v);
        }

        const labelOf = (b: Bucket): string => {
          if (groupBy === "counterparty") return b.key ? (names.get(b.key) ?? b.key) : "Без контрагента";
          if (groupBy === "cashflowItem") return b.key ? (names.get(b.key) ?? b.key) : "Без статьи ДДС";
          return b.key || "—";
        };
        const groups = [...buckets.values()]
          .map((b) => ({
            label: labelOf(b),
            count: b.count,
            sum: fromCents(b.cents),
            ...(direction === "both" ? { inflow: fromCents(b.inCents), outflow: fromCents(b.outCents) } : {}),
          }))
          .sort((a, b) => b.sum - a.sum);

        return ok({
          database: conn.cfg.name,
          organization: org?.name,
          period: { from, to },
          direction,
          filters: {
            ...(counterpartyRef ? { counterpartyRef } : {}),
            ...(counterpartyKind ? { counterpartyKind, counterpartyCount: kindSet?.size ?? 0 } : {}),
            ...(cashflowItem
              ? {
                  cashflowItem,
                  resolvedItems: itemMatches.map((m) => ({ code: m.code, name: m.name, ref: m.ref })),
                }
              : {}),
            ...(purposeContains ? { purposeContains } : {}),
            ...(operationType ? { operationType } : {}),
          },
          groupBy,
          documents: docCount,
          inflow: fromCents(inflowC),
          outflow: fromCents(outflowC),
          net: fromCents(inflowC - outflowC),
          groups,
          scan: { documentsScanned: meta.rowsScanned, windows: meta.chunks, elapsedMs: Date.now() - t0 },
        });
      }),
  );

  // === Класс 5: история по сделке/договору ===
  server.registerTool(
    "read.analytics.get_deal_history",
    {
      title: "Движения по сделке/договору",
      description:
        "Хронология всех проведённых банковских и кассовых движений по конкретной сделке либо договору: " +
        "приход, расход, итоги и сальдо. Сделку можно задать кодом из назначения платежа (dealKey, " +
        "напр. «CB12812240037987» — банковский идентификатор депозита/займа/контракта в назначении) " +
        "или ссылкой на договор (contractRef, Ref_Key из find_counterparty + договор). Обязателен ровно " +
        "один из них. Период — опционально (без него — всё время).",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        dealKey: z
          .string()
          .optional()
          .describe(
            "Код сделки/контракта/документа в назначении платежа (напр. «CB12812240037987»). " +
              "Серверный фильтр substringof по НазначениеПлатежа.",
          ),
        contractRef: z
          .string()
          .optional()
          .describe("Ref_Key договора (для документов с ДоговорКонтрагента_Key)"),
        from: dateField("Дата начала").optional(),
        to: dateField("Дата конца").optional(),
        limit: z.number().int().positive().max(1000).default(200).describe("Сколько событий вернуть"),
      },
      outputSchema: dealHistoryResultSchema,
    },
    ({ database, organization, dealKey, contractRef, from, to, limit = 200 }) =>
      guard("read.analytics.get_deal_history", async () => {
        const t0 = Date.now();
        if (!dealKey && !contractRef) return fail("Укажите dealKey или contractRef.");
        if (dealKey && contractRef) return fail("dealKey и contractRef взаимоисключающие — оставьте один.");
        if (from && to && from > to) return fail(`Период задан наоборот: from (${from}) позже to (${to}).`);
        const conn = ctx.db(database);
        const org = organization ? await resolveOrganization(conn, organization) : undefined;
        const available = await conn.available();

        const allKeys: string[] = [
          ...DOCUMENTS.bankIn,
          ...DOCUMENTS.cashIn,
          ...DOCUMENTS.bankOut,
          ...DOCUMENTS.cashOut,
        ];
        const inSets = new Set<string>([...DOCUMENTS.bankIn, ...DOCUMENTS.cashIn]);

        interface Plan {
          set: string;
          isIn: boolean;
          cp: ReturnType<typeof counterpartyField>;
          filter: string | undefined;
          select: string[];
        }
        const plans: Plan[] = [];
        for (const candidate of allKeys) {
          const set = resolveEntity([candidate], available);
          if (!set) continue;
          const props = await propsOf(conn, set);
          const hasPurpose = props.has("НазначениеПлатежа");
          const hasContract = props.has("ДоговорКонтрагента_Key");
          if (dealKey && !hasPurpose) continue;
          if (contractRef && !hasContract) continue;
          const cp = counterpartyField(props);
          const filter =
            and(
              cmp(DOC_FIELDS.posted, "eq", "true"),
              cmp(DOC_FIELDS.deletionMark, "eq", "false"),
              from ? cmp(DOC_FIELDS.date, "ge", `datetime'${from}T00:00:00'`) : undefined,
              to ? cmp(DOC_FIELDS.date, "le", `datetime'${to}T23:59:59'`) : undefined,
              org ? cmp(DOC_FIELDS.organization, "eq", odataGuid(org.ref)) : undefined,
              dealKey ? contains("НазначениеПлатежа", dealKey) : undefined,
              contractRef ? cmp("ДоговорКонтрагента_Key", "eq", odataGuid(contractRef)) : undefined,
            ) || undefined;
          const select: string[] = [DOC_FIELDS.date, DOC_FIELDS.number, DOC_FIELDS.amount];
          if (props.has("ВидОперации")) select.push("ВидОперации");
          if (hasPurpose) select.push("НазначениеПлатежа");
          if (cp) select.push(cp.field);
          plans.push({ set, isIn: inSets.has(candidate), cp, filter, select });
        }

        // Сделка/договор узкие по своей природе — одиночная выборка с громким переполнением.
        const results = await Promise.all(
          plans.map((p) =>
            fetchAllForAggregation(
              conn,
              p.set,
              { filter: p.filter, select: p.select, orderby: `${DOC_FIELDS.date} asc` },
              p.set,
            ).then((r) => ({ plan: p, rows: r.rows, meta: r.meta })),
          ),
        );

        interface Event {
          date: string;
          entitySet: string;
          number: string;
          cents: number;
          direction: "in" | "out";
          operation?: string;
          counterpartyRef?: string;
          purpose?: string;
        }
        const events: Event[] = [];
        const cpKeys = new Set<string>();
        let meta: ScanMeta = emptyMeta();
        for (const { plan, rows, meta: m } of results) {
          meta = addMeta(meta, m);
          for (const r of rows) {
            const cpVal = plan.cp ? normGuid(r[plan.cp.field]) : "";
            if (cpVal) cpKeys.add(cpVal);
            events.push({
              date: String(r[DOC_FIELDS.date] ?? ""),
              entitySet: plan.set,
              number: String(r[DOC_FIELDS.number] ?? ""),
              cents: toCents(r[DOC_FIELDS.amount]),
              direction: plan.isIn ? "in" : "out",
              operation: r["ВидОперации"] ? String(r["ВидОперации"]) : undefined,
              counterpartyRef: cpVal || undefined,
              purpose: r["НазначениеПлатежа"] ? String(r["НазначениеПлатежа"]) : undefined,
            });
          }
        }

        const cpNames = new Map<string, string>();
        if (cpKeys.size) {
          const cpSet = resolveEntity(CATALOGS.counterparties, available);
          if (cpSet)
            for (const [k, v] of await resolveNames(conn, cpSet, cpKeys)) cpNames.set(k.toLowerCase(), v);
        }

        events.sort((a, b) => a.date.localeCompare(b.date));
        const inflowC = events.filter((e) => e.direction === "in").reduce((s, e) => s + e.cents, 0);
        const outflowC = events.filter((e) => e.direction === "out").reduce((s, e) => s + e.cents, 0);
        const items = events.slice(0, limit).map((e) => ({
          date: e.date.slice(0, 10),
          entitySet: e.entitySet,
          number: e.number,
          direction: e.direction,
          amount: fromCents(e.cents),
          operation: e.operation,
          counterparty: e.counterpartyRef ? (cpNames.get(e.counterpartyRef) ?? e.counterpartyRef) : undefined,
          purpose: e.purpose,
        }));
        return ok({
          database: conn.cfg.name,
          organization: org?.name,
          ...(from || to ? { period: { from, to } } : {}),
          filters: { ...(dealKey ? { dealKey } : {}), ...(contractRef ? { contractRef } : {}) },
          events: events.length,
          inflow: fromCents(inflowC),
          outflow: fromCents(outflowC),
          net: fromCents(inflowC - outflowC),
          items,
          ...(events.length > limit ? { note: `Показаны первые ${limit} событий из ${events.length}.` } : {}),
          scan: { documentsScanned: meta.rowsScanned, windows: meta.chunks, elapsedMs: Date.now() - t0 },
        });
      }),
  );
}
