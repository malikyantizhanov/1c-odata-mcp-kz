import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import { REGISTERS } from "../config/mapping.js";
import { ODataError } from "../odata/errors.js";
import { guidValue } from "../odata/guid.js";
import { balanceByAccounts, dimensionFields, resolveAccounts } from "../odata/accounting.js";
import { requireEntity } from "../odata/publication.js";
import { fetchAll } from "../odata/pagination.js";
import { and, buildQuery, cmp, odataGuid, orTree, packTerms } from "../odata/query.js";
import { resolveOrganization } from "../odata/orgs.js";
import type { ODataEntity } from "../types/odata.js";
import { databaseField, dateField, guard, ok, organizationField } from "./_shared.js";

/**
 * Карточка счёта: движения регистра бухгалтерии по счёту (и субсчетам) за период, по документам, новые первыми.
 * Отвечает на «когда была последняя операция по счёту / по банковскому счёту / по сотруднику», в том числе в базах,
 * где сами документы (банковские, кассовые) не опубликованы в OData, а регистр — опубликован.
 */
export const ACCOUNT_CARD_TOOL = "read.accounting.get_account_card";

const GUID_RE = /^\{?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}?$/;
const MAX_RECORDS = 20000;
/** Строк за один запрос: 5 тысяч проводок — 0,9 с, пачками по 500 — в несколько раз дольше. */
const PAGE = 5000;
const EMPTY = "00000000-0000-0000-0000-000000000000";
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const round2 = (n: number): number => Math.round(n * 100) / 100;

export interface AccountCardRow {
  date: string;
  documentRef: string;
  documentType: string;
  /** Оборот по дебету счёта (для 1030 — поступление), тенге. */
  debit: number;
  /** Оборот по кредиту счёта (для 1030 — списание), тенге. */
  credit: number;
  currencyDebit?: number;
  currencyCredit?: number;
  content?: string;
}

export interface AccountCardParams {
  account: string;
  from: string;
  to: string;
  limit: number;
  org?: string | undefined;
  subconto?: string | undefined;
}

/** Остаток: сторона и сумма в тенге; сумма 0 — остатка нет. */
export interface CardBalance {
  side: "debit" | "credit";
  amount: number;
}

/** Последнее движение по одному значению субконто счёта (банковскому счёту, кассе, контрагенту…). */
export interface SubcontoLast {
  subconto: string;
  date: string;
  documentRef: string;
  documentType: string;
  /** debit — поступление на счёт (Дт), credit — списание (Кт). */
  side: "debit" | "credit";
  amount: number;
  currencyAmount?: number;
  content?: string;
  lastDebitDate?: string;
  lastCreditDate?: string;
  /** Остаток по этому значению на конец периода. */
  closing?: CardBalance;
}

export interface AccountCard {
  accounts: string[];
  /** Остаток отбора на начало и конец периода; 1С остаток не отдала — полей нет. */
  opening?: CardBalance;
  closing?: CardBalance;
  rows: AccountCardRow[];
  lastDate: string | null;
  documents: number;
  /** Последнее движение по каждому значению субконто счёта за период — «по какому счёту когда была последняя операция». */
  lastBySubconto: SubcontoLast[];
  truncated: boolean;
}

const LAST_BY_SUBCONTO_MAX = 300;
const balance = (net: number): CardBalance => {
  const amount = round2(net); // хвост вычитания дробных сумм не превращает ноль в «кредит 0»
  return { side: amount < 0 ? "credit" : "debit", amount: Math.abs(amount) };
};

/** 1С отдаёт движения без порядка: при равном времени «последним» оказывался то один документ, то другой. */
const inOrder = (rows: readonly ODataEntity[]): ODataEntity[] =>
  [...rows].sort(
    (a, b) =>
      str(a["Period"]).localeCompare(str(b["Period"])) ||
      str(a["Recorder"]).localeCompare(str(b["Recorder"])) ||
      Number(a["LineNumber"] ?? 0) - Number(b["LineNumber"] ?? 0),
  );

/** Базы, где 1С отказалась отбирать движения: там период читается целиком. */
const unfiltered = new WeakSet<Connection>();

/**
 * Движения за период — только по своим счетам. Весь период средней базы — 20 тысяч проводок и 10–14 секунд, по одному
 * счёту — до секунды (замер на 7 базах 24.12.2026). Отбор по значению субконто остаётся у нас: в $filter нужен вид
 * ссылки, а его в запросе нет. Условия по всем счетам — одним запросом: из двух одна проводка пришла бы дважды.
 */
async function periodRecords(conn: Connection, path: string, accounts: readonly string[], org: string) {
  const terms = accounts.flatMap((key) =>
    ["Dr", "Cr"].map((side) => cmp(`Account${side}_Key`, "eq", odataGuid(key))),
  );
  const own = org ? cmp("Организация_Key", "eq", odataGuid(org)) : undefined;
  const rest = path + buildQuery({ ...(own ? { filter: own } : {}), top: PAGE, skip: MAX_RECORDS });
  if (!unfiltered.has(conn) && packTerms(terms, rest).length === 1)
    try {
      return await fetchAll(conn.client, path, { filter: and(orTree(terms), own) }, PAGE, MAX_RECORDS);
    } catch (error) {
      // Часть баз на $filter по этой таблице отвечает 500 «Операция не разрешена в предложении ГДЕ» (13.11.2026).
      if (!(error instanceof ODataError) || !["bad_request", "server"].includes(error.kind)) throw error;
      unfiltered.add(conn);
    }
  return fetchAll(conn.client, path, {}, PAGE, MAX_RECORDS);
}

/** Движения по счёту за период, свёрнутые по документам; новые первыми, не больше limit. */
export async function accountCard(conn: Connection, p: AccountCardParams): Promise<AccountCard> {
  if (p.from > p.to) throw new InputError(`Период задан наоборот: from (${p.from}) позже to (${p.to}).`);
  if (p.subconto && !GUID_RE.test(p.subconto))
    throw new InputError("subconto — Ref_Key (GUID) значения субконто.");
  const reg = await requireEntity(conn, REGISTERS.accounting, "Регистр бухгалтерии «Типовой»");
  const accounts = await resolveAccounts(conn, [p.account]);
  if (accounts.length === 0) throw new InputError(`Счёт "${p.account}" не найден в плане счетов базы.`);
  const keys = new Set(accounts.map((a) => a.key));
  const sub = p.subconto ? p.subconto.replace(/[{}]/g, "").toLowerCase() : "";

  const path =
    `${reg}/RecordsWithExtDimensions(StartPeriod=datetime'${p.from}T00:00:00',` +
    `EndPeriod=datetime'${p.to}T23:59:59')`;
  const [{ rows: records, truncated }, balances] = await Promise.all([
    periodRecords(conn, path, [...keys], p.org?.replace(/[{}]/g, "") ?? ""),
    // Остаток — вторым чтением: по одним оборотам не видно, закрыт ли долг. Не прочитался — карточка без остатка.
    balanceByAccounts(conn, [...keys], p.org?.replace(/[{}]/g, ""), p.to).catch(() => undefined),
  ]);
  const org = p.org ? p.org.replace(/[{}]/g, "").toLowerCase() : "";

  const hasSub = (r: ODataEntity, side: "Dr" | "Cr"): boolean =>
    !sub || dimensionFields(r, side).some((f) => guidValue(r[f]) === sub);
  const byDoc = new Map<string, AccountCardRow & { period: string }>();
  // Последний документ по каждому значению субконто: все его проводки по счёту — суммами по Дт и Кт отдельно.
  // У валютного платежа под одним документом и списание, и курсовая разница (прод 13.11.2026, Ю-Агро: ордер на
  // списание 27 000 USD = 12 238 020 ₸ и Дт 60 556,89 ₸ курсовой разницы) — основное движение — большая сторона.
  interface SubAcc {
    period: string;
    documentRef: string;
    documentType: string;
    debit: number;
    credit: number;
    curDebit: number;
    curCredit: number;
    content: string;
    lastDebitDate: string;
    lastCreditDate: string;
  }
  const bySub = new Map<string, SubAcc>();
  const noteSub = (r: ODataEntity, side: "Dr" | "Cr", period: string): void => {
    const amount = Number(r["Сумма"] ?? 0);
    const cur = Number(r[`ВалютнаяСумма${side}`] ?? 0);
    const doc = str(r["Recorder"]);
    for (const f of dimensionFields(r, side)) {
      const v = guidValue(r[f]);
      if (!v || v === EMPTY) continue;
      const a: SubAcc = bySub.get(v) ?? {
        period: "",
        documentRef: "",
        documentType: "",
        debit: 0,
        credit: 0,
        curDebit: 0,
        curCredit: 0,
        content: "",
        lastDebitDate: "",
        lastCreditDate: "",
      };
      const dateKey = side === "Dr" ? "lastDebitDate" : "lastCreditDate";
      if (period.slice(0, 10) > a[dateKey]) a[dateKey] = period.slice(0, 10);
      if (period > a.period) {
        Object.assign(a, {
          period,
          documentRef: doc,
          documentType: str(r["Recorder_Type"]).replace(/^StandardODATA\./, ""),
          debit: 0,
          credit: 0,
          curDebit: 0,
          curCredit: 0,
          content: "",
        });
      }
      if (period === a.period && doc === a.documentRef) {
        if (side === "Dr") {
          a.debit += amount;
          a.curDebit += cur;
        } else {
          a.credit += amount;
          a.curCredit += cur;
        }
        if (!a.content && str(r["Содержание"])) a.content = str(r["Содержание"]);
      }
      bySub.set(v, a);
    }
  };
  const subLast = (v: string, a: SubAcc): SubcontoLast & { period: string } => {
    const side = a.debit >= a.credit ? "debit" : "credit";
    const cur = round2(side === "debit" ? a.curDebit : a.curCredit);
    return {
      subconto: v,
      period: a.period,
      date: a.period.slice(0, 10),
      documentRef: a.documentRef,
      documentType: a.documentType,
      side,
      amount: round2(side === "debit" ? a.debit : a.credit),
      ...(cur ? { currencyAmount: cur } : {}),
      ...(a.content ? { content: a.content } : {}),
      ...(a.lastDebitDate ? { lastDebitDate: a.lastDebitDate } : {}),
      ...(a.lastCreditDate ? { lastCreditDate: a.lastCreditDate } : {}),
      ...(balances ? { closing: balance(closingBySub.get(v) ?? 0) } : {}),
    };
  };
  let closing = 0;
  let turnover = 0;
  const closingBySub = new Map<string, number>();
  for (const r of balances ?? []) {
    const values = new Set(dimensionFields(r).flatMap((f) => guidValue(r[f]) ?? []));
    if (sub && !values.has(sub)) continue;
    const net = Number(r["СуммаBalanceDr"] ?? 0) - Number(r["СуммаBalanceCr"] ?? 0);
    closing += net;
    for (const v of values) closingBySub.set(v, (closingBySub.get(v) ?? 0) + net);
  }
  for (const r of inOrder(records)) {
    if (r["Active"] === false) continue;
    if (org && str(r["Организация_Key"]).toLowerCase() !== org) continue;
    const dr = keys.has(str(r["AccountDr_Key"])) && hasSub(r, "Dr");
    const cr = keys.has(str(r["AccountCr_Key"])) && hasSub(r, "Cr");
    if (!dr && !cr) continue;
    const period = str(r["Period"]);
    if (dr) noteSub(r, "Dr", period);
    if (cr) noteSub(r, "Cr", period);
    const key = `${str(r["Recorder_Type"])}|${str(r["Recorder"])}`;
    const row = byDoc.get(key) ?? {
      date: period.slice(0, 10),
      period,
      documentRef: str(r["Recorder"]),
      documentType: str(r["Recorder_Type"]).replace(/^StandardODATA\./, ""),
      debit: 0,
      credit: 0,
    };
    const amount = Number(r["Сумма"] ?? 0);
    turnover += (dr ? amount : 0) - (cr ? amount : 0);
    if (dr) {
      row.debit = round2(row.debit + amount);
      const cur = Number(r["ВалютнаяСуммаDr"] ?? 0);
      if (cur) row.currencyDebit = round2((row.currencyDebit ?? 0) + cur);
    }
    if (cr) {
      row.credit = round2(row.credit + amount);
      const cur = Number(r["ВалютнаяСуммаCr"] ?? 0);
      if (cur) row.currencyCredit = round2((row.currencyCredit ?? 0) + cur);
    }
    if (!row.content && str(r["Содержание"])) row.content = str(r["Содержание"]);
    if (period > row.period) row.period = period;
    byDoc.set(key, row);
  }
  const all = [...byDoc.values()].sort((a, b) => b.period.localeCompare(a.period));
  const rows = all.slice(0, p.limit).map(({ period: _p, ...r }) => ({ ...r, date: _p.slice(0, 10) }));
  const lastBySubconto: SubcontoLast[] = [...bySub.entries()]
    .map(([v, a]) => subLast(v, a))
    .sort((a, b) => b.period.localeCompare(a.period))
    .slice(0, LAST_BY_SUBCONTO_MAX)
    .map(({ period: _p, ...s }) => s);
  return {
    accounts: accounts.map((a) => a.code),
    ...(balances
      ? { ...(truncated ? {} : { opening: balance(closing - turnover) }), closing: balance(closing) }
      : {}),
    rows,
    lastDate: rows[0]?.date ?? null,
    documents: all.length,
    lastBySubconto,
    truncated,
  };
}

const balanceSchema = z.object({ side: z.enum(["debit", "credit"]), amount: z.number() });

export function registerAccountCardTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    ACCOUNT_CARD_TOOL,
    {
      title: "Карточка счёта",
      description:
        "Движения регистра бухгалтерии по счёту (код или префикс субсчетов: «1030», «1010», «3350») за период — " +
        "по документам, новые первыми: дата, вид и ссылка документа, оборот Дт и Кт (тенге и валюта), содержание. " +
        "Отбор по значению субконто: subconto — Ref_Key (банковский счёт организации из Catalog_БанковскиеСчета с " +
        "владельцем-организацией, контрагент, сотрудник…). lastDate — дата последней операции; lastBySubconto — последняя " +
        "операция по каждому значению субконто (по всем банковским счетам сразу). Отвечает на «когда была " +
        "последняя операция по счёту Kaspi / по долларовому счёту». opening и closing — остаток отбора на начало и конец периода; остатки по " +
        "всем значениям аналитики — read.accounting.get_account_turnover.",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        account: z.string().trim().min(1).max(20).describe("Код счёта или префикс субсчетов, напр. 1030"),
        from: dateField("Дата начала периода"),
        to: dateField("Дата конца периода"),
        subconto: z.string().trim().max(40).optional().describe("Ref_Key значения субконто для отбора"),
        limit: z
          .number()
          .int()
          .positive()
          .max(200)
          .default(20)
          .describe("Сколько последних документов вернуть"),
      },
      outputSchema: {
        account: z.string(),
        organization: z.string().optional(),
        period: z.object({ from: z.string(), to: z.string() }),
        accounts: z.array(z.string()).describe("Коды счетов, вошедших в отбор (счёт и субсчета)"),
        opening: balanceSchema.optional().describe("Остаток отбора на начало периода"),
        closing: balanceSchema
          .optional()
          .describe(
            "Остаток отбора на конец периода: credit у 3350/3310 — ещё не выплачено, debit у 1210 — должны нам",
          ),
        rows: z.array(
          z.object({
            date: z.string(),
            documentRef: z.string(),
            documentType: z.string(),
            debit: z.number(),
            credit: z.number(),
            currencyDebit: z.number().optional(),
            currencyCredit: z.number().optional(),
            content: z.string().optional(),
          }),
        ),
        lastDate: z.string().nullable().describe("Дата последней операции за период или null"),
        documents: z.number().describe("Всего документов с движениями за период"),
        lastBySubconto: z
          .array(
            z.object({
              subconto: z.string(),
              date: z.string(),
              documentRef: z.string(),
              documentType: z.string(),
              side: z.enum(["debit", "credit"]),
              amount: z.number(),
              currencyAmount: z.number().optional(),
              content: z.string().optional(),
              lastDebitDate: z.string().optional(),
              lastCreditDate: z.string().optional(),
              closing: balanceSchema.optional().describe("Остаток по этому значению на конец периода"),
            }),
          )
          .describe(
            "Последнее движение по каждому значению субконто счёта (Ref_Key банковского счёта, кассы…)",
          ),
        truncated: z.boolean(),
        note: z.string().optional(),
      },
    },
    ({ database, organization, account, from, to, subconto, limit = 20 }) =>
      guard(ACCOUNT_CARD_TOOL, async () => {
        const conn = ctx.db(database);
        const org = organization ? await resolveOrganization(conn, organization) : undefined;
        const card = await accountCard(conn, {
          account,
          from,
          to,
          limit,
          org: org?.ref,
          subconto,
        });
        const note = card.truncated
          ? "Записей за период больше предела — сузьте период: последние операции могли не попасть в выборку."
          : undefined;
        return ok({
          account,
          ...(org ? { organization: org.name } : {}),
          period: { from, to },
          ...card,
          ...(note ? { note } : {}),
        });
      }),
  );
}
