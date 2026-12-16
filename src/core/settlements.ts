import type { Connection } from "../context.js";
import { ACCOUNT_PREFIX, CATALOGS, resolveEntity } from "../config/mapping.js";
import { balanceByAccounts, resolveAccounts, resolveNames, type Account } from "../odata/accounting.js";
import { guidValue } from "../odata/guid.js";

/**
 * Дебиторка и кредиторка для `/v1/reports/debtors|creditors` (план §11 п.2 — правило предметной области):
 *  - долг покупателей — сальдо 1210, авансы полученные — 3510; долг поставщикам — 3310, авансы выданные — 1610;
 *  - блоки показываются РАЗДЕЛЬНО: аванс не уменьшает долг ни в итогах, ни по контрагенту, «сальдо после зачёта»
 *    нет. Зачёт делает бухгалтер документом (корректировка долга / ручная операция) с согласием;
 *  - сальдо «не в ту сторону» на счёте долга (кредитовое на 1210) тоже не сворачивается: отдельным списком.
 * Суммы — в валюте регламентированного учёта (ресурс «Сумма» регистра «Типовой»), в тиынах без float-дрейфа.
 */

export type SettlementsKind = "debtors" | "creditors";

/** Префиксы счетов: долг и авансы (KZ, план счетов «Типовой»). */
export const SETTLEMENT_ACCOUNTS: Readonly<
  Record<SettlementsKind, { debts: readonly string[]; advances: readonly string[]; side: "Dr" | "Cr" }>
> = {
  debtors: { debts: ACCOUNT_PREFIX.receivables, advances: ["3510"], side: "Dr" },
  creditors: { debts: ACCOUNT_PREFIX.payables, advances: ["1610"], side: "Cr" },
};

const toCents = (v: unknown): number => Math.round((Number(v) || 0) * 100);
const fromCents = (c: number): number => Math.round(c) / 100;

export interface SettlementRow {
  counterparty: { id: string; name?: string; type: string };
  amount: number;
}

export interface SettlementBlock {
  accounts: string[];
  total: number;
  count: number;
  rows: SettlementRow[];
  /** Сальдо в обратную сторону на тех же счетах (переплата на 1210 и т.п.) — отдельно, не вычитается. */
  oppositeBalances?: SettlementRow[];
  hasMore: boolean;
}

/** Сальдо счетов по контрагентам (ExtDimension1) в нужную сторону: side=Dr — Дт−Кт, side=Cr — Кт−Дт. */
async function balances(
  conn: Connection,
  accounts: Account[],
  side: "Dr" | "Cr",
  orgKey: string | undefined,
  asOf: string | undefined,
): Promise<Map<string, number>> {
  const rows = await balanceByAccounts(
    conn,
    accounts.map((a) => a.key),
    orgKey,
    asOf,
  );
  const byCp = new Map<string, number>();
  for (const r of rows) {
    const cp = String(guidValue(r["ExtDimension1"]) ?? r["ExtDimension1"] ?? "");
    if (!cp) continue;
    const dr = toCents(r["СуммаBalanceDr"]);
    const cr = toCents(r["СуммаBalanceCr"]);
    byCp.set(cp, (byCp.get(cp) ?? 0) + (side === "Dr" ? dr - cr : cr - dr));
  }
  return byCp;
}

function block(
  accounts: Account[],
  byCp: Map<string, number>,
  names: Map<string, string>,
  page: { offset: number; limit: number },
): SettlementBlock {
  const row = ([id, cents]: [string, number]): SettlementRow => ({
    counterparty: {
      id,
      ...(names.get(id) ? { name: names.get(id)! } : {}),
      type: "catalogs/counterparties",
    },
    amount: fromCents(Math.abs(cents)),
  });
  const order = (a: [string, number], b: [string, number]) =>
    Math.abs(b[1]) - Math.abs(a[1]) || a[0].localeCompare(b[0]);
  const positive = [...byCp.entries()].filter(([, c]) => c > 0).sort(order);
  const opposite = [...byCp.entries()].filter(([, c]) => c < 0).sort(order);
  return {
    accounts: accounts.map((a) => `${a.code} ${a.description}`.trim()),
    total: fromCents(positive.reduce((s, [, c]) => s + c, 0)),
    count: positive.length,
    rows: positive.slice(page.offset, page.offset + page.limit).map(row),
    ...(opposite.length ? { oppositeBalances: opposite.map(row) } : {}),
    hasMore: page.offset + page.limit < positive.length,
  };
}

export interface SettlementsReport {
  totals: { debts: number; advances?: number; complete: true };
  kind: SettlementsKind;
  asOf?: string;
  debts: SettlementBlock;
  advances?: SettlementBlock;
  note: string;
}

export async function settlementsReport(
  conn: Connection,
  opts: {
    kind: SettlementsKind;
    asOf?: string | undefined;
    orgKey?: string | undefined;
    includeAdvances: boolean;
    limit: number;
    offset: number;
  },
): Promise<SettlementsReport> {
  const spec = SETTLEMENT_ACCOUNTS[opts.kind];
  const advSide = spec.side === "Dr" ? "Cr" : "Dr";
  const debtAccounts = await resolveAccounts(conn, spec.debts);
  const advanceAccounts = opts.includeAdvances ? await resolveAccounts(conn, spec.advances) : [];
  const debts = await balances(conn, debtAccounts, spec.side, opts.orgKey, opts.asOf);
  const advances = advanceAccounts.length
    ? await balances(conn, advanceAccounts, advSide, opts.orgKey, opts.asOf)
    : new Map<string, number>();
  const cpSet = resolveEntity(CATALOGS.counterparties, await conn.available());
  const names = cpSet
    ? await resolveNames(conn, cpSet, [...debts.keys(), ...advances.keys()])
    : new Map<string, string>();
  const page = { offset: opts.offset, limit: opts.limit };
  const debtBlock = block(debtAccounts, debts, names, page);
  const advanceBlock = opts.includeAdvances ? block(advanceAccounts, advances, names, page) : undefined;
  const [debtCode, advCode] = [spec.debts.join("/"), spec.advances.join("/")];
  return {
    totals: {
      debts: debtBlock.total,
      ...(advanceBlock ? { advances: advanceBlock.total } : {}),
      complete: true,
    },
    kind: opts.kind,
    ...(opts.asOf ? { asOf: opts.asOf } : {}),
    debts: debtBlock,
    ...(advanceBlock ? { advances: advanceBlock } : {}),
    note:
      `Долг — сальдо ${debtCode}, авансы — сальдо ${advCode}: показаны раздельно и не зачитываются друг против ` +
      "друга (автозачёта нет). Зачесть аванс может только бухгалтер документом с согласием.",
  };
}
