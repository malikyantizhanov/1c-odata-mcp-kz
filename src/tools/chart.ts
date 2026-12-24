import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import { ODataError } from "../odata/errors.js";
import { checkNewCatalogName } from "../odata/catalog-names.js";
import { currentChart, loadChart } from "../odata/chart-snapshot.js";
import { requireEntity } from "../odata/publication.js";
import { buildQuery, odataGuid } from "../odata/query.js";
import { createResultSchema } from "../schemas/output.js";
import type { ODataEntity } from "../types/odata.js";
import { databaseField, guard, ok } from "./_shared.js";
import { clean, confirmField, createOrPreview } from "./write.js";
import { subcontoKinds, type SubcontoKind } from "../odata/subconto-kinds.js";

export { subcontoKinds, odataTypeOf, type SubcontoKind } from "../odata/subconto-kinds.js";

/**
 * План счетов (ChartOfAccounts_Типовой): счета, субсчета (Parent_Key), признаки валютного,
 * количественного и забалансового учёта, вид счёта (А/П/АП) и виды субконто (ExtDimensionTypes) с типами
 * значений из плана видов характеристик (ValueType.Types). Справочник «Ценные бумаги» — создание элемента.
 */

const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";
const isRef = (v: unknown): v is string => typeof v === "string" && v !== "" && v !== EMPTY_GUID;

export interface AccountSubconto {
  index: number;
  kindRef: string;
  kind: string;
  types: string[];
  turnoversOnly: boolean;
  /** Учёт по субконто: суммовой / валютный / количественный. */
  amount: boolean;
  currency: boolean;
  quantity: boolean;
}

export interface AccountInfo {
  ref: string;
  code: string;
  description: string;
  parentRef?: string | undefined;
  parentCode?: string | undefined;
  /** Active / Passive / ActivePassive (А / П / АП). */
  type: string;
  typeShort: string;
  offBalance: boolean;
  currency: boolean;
  quantity: boolean;
  /** Группа: проводки на счёт запрещены (ЗапретитьИспользоватьВПроводках) — используйте субсчёт. */
  forbiddenInEntries: boolean;
  deleted: boolean;
  subconto: AccountSubconto[];
  subaccounts?: string[] | undefined;
}

const TYPE_SHORT: Record<string, string> = { Active: "А", Passive: "П", ActivePassive: "АП" };

export function accountInfo(
  r: ODataEntity,
  kinds: Map<string, SubcontoKind>,
  codeByRef: Map<string, string>,
): AccountInfo {
  const dims = ((r["ExtDimensionTypes"] as ODataEntity[] | undefined) ?? [])
    .slice()
    .sort((a, b) => Number(a["LineNumber"] ?? 0) - Number(b["LineNumber"] ?? 0));
  const parent = isRef(r["Parent_Key"]) ? String(r["Parent_Key"]) : undefined;
  return {
    ref: String(r["Ref_Key"] ?? ""),
    code: String(r["Code"] ?? ""),
    description: String(r["Description"] ?? ""),
    ...(parent ? { parentRef: parent, parentCode: codeByRef.get(parent.toLowerCase()) } : {}),
    type: String(r["Type"] ?? ""),
    typeShort: TYPE_SHORT[String(r["Type"] ?? "")] ?? String(r["Type"] ?? ""),
    offBalance: r["OffBalance"] === true,
    currency: r["Валютный"] === true,
    quantity: r["Количественный"] === true,
    forbiddenInEntries: r["ЗапретитьИспользоватьВПроводках"] === true,
    deleted: r["DeletionMark"] === true,
    subconto: dims.map((d, i) => {
      const kindRef = String(d["ExtDimensionType_Key"] ?? "");
      const k = kinds.get(kindRef.toLowerCase());
      return {
        index: i + 1,
        kindRef,
        kind: k?.name ?? "",
        types: k?.types ?? [],
        turnoversOnly: d["TurnoversOnly"] === true,
        amount: d["Суммовой"] !== false,
        currency: d["Валютный"] === true,
        quantity: d["Количественный"] === true,
      };
    }),
  };
}

/** Exact code/ref lookup; a miss gets one fresh snapshot, never an endless retry loop. */
export async function getAccount(conn: Connection, codeOrRef: string, refresh = false): Promise<AccountInfo> {
  let snapshot = await loadChart(conn, refresh);
  const q = codeOrRef.trim().replace(/[{}']/g, "");
  const find = (rows: ODataEntity[]) =>
    rows.find((r) => String(r["Code"] ?? "") === q) ??
    rows.find((r) => String(r["Ref_Key"]).toLowerCase() === q.toLowerCase());
  let row = find(snapshot.rows);
  if (!row && !refresh) {
    // Another miss may already have started/completed the refresh while this call awaited its snapshot.
    const latest = await currentChart(conn);
    snapshot = latest && latest !== snapshot ? latest : await loadChart(conn, true);
    row = find(snapshot.rows);
  }
  if (!row)
    throw new InputError(
      `Счёт «${codeOrRef}» не найден в плане счетов. План перечитан из 1С: ${snapshot.loadedAt} (UTC). ` +
        "Проверьте точный код и выбранную базу. Если счёт добавлен после этого времени, повторите с refresh=true; " +
        "повторять тот же поиск и обходить его через другие справочники без изменения данных не нужно.",
    );
  const { rows } = snapshot;
  const kinds = await subcontoKinds(conn);
  const codeByRef = new Map(rows.map((r) => [String(r["Ref_Key"]).toLowerCase(), String(r["Code"] ?? "")]));
  const info = accountInfo(row, kinds, codeByRef);
  const subs = rows
    .filter((r) => String(r["Parent_Key"] ?? "").toLowerCase() === info.ref.toLowerCase())
    .map((r) => String(r["Code"] ?? ""));
  return { ...info, ...(subs.length ? { subaccounts: subs } : {}) };
}

const accountSchema = z
  .object({ code: z.string(), description: z.string(), subconto: z.array(z.object({}).passthrough()) })
  .passthrough();

export function registerChartTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "read.accounting.get_chart_of_accounts",
    {
      title: "План счетов",
      description:
        "План счетов базы («Типовой»): код, наименование, родитель (субсчета), " +
        "вид А/П/АП, признаки валютного, количественного и забалансового учёта, запрет проводок на группу и виды " +
        "субконто (до 3) с допустимыми типами значений и признаками «только обороты», валютный/количественный учёт " +
        "по субконто. Фильтры: codePrefix (напр. 10, 12, 33), currencyOnly, quantityOnly. Только чтение.",
      inputSchema: {
        database: databaseField,
        refresh: z.boolean().default(false).describe("Перечитать план из 1С, не используя готовый кеш"),
        codePrefix: z.string().trim().max(20).optional().describe("Префикс кода счёта, напр. 10 или 1210"),
        search: z.string().trim().max(100).optional().describe("Часть наименования счёта"),
        currencyOnly: z.boolean().default(false).describe("Только счета с валютным учётом"),
        quantityOnly: z.boolean().default(false).describe("Только счета с количественным учётом"),
        includeDeleted: z.boolean().default(false).describe("Показывать помеченные на удаление"),
        limit: z.number().int().min(1).max(1000).default(500).describe("Максимум счетов в ответе"),
      },
      outputSchema: z
        .object({
          database: z.string(),
          chart: z.string(),
          count: z.number(),
          accounts: z.array(accountSchema),
        })
        .passthrough(),
    },
    ({ database, codePrefix, search, currencyOnly, quantityOnly, includeDeleted, refresh, limit = 500 }) =>
      guard("read.accounting.get_chart_of_accounts", async () => {
        const conn = ctx.db(database);
        const { chart, rows } = await loadChart(conn, refresh);
        const kinds = await subcontoKinds(conn);
        const codeByRef = new Map(
          rows.map((r) => [String(r["Ref_Key"]).toLowerCase(), String(r["Code"] ?? "")]),
        );
        const s = search?.toLowerCase();
        const list = rows
          .map((r) => accountInfo(r, kinds, codeByRef))
          .filter(
            (a) =>
              (includeDeleted || !a.deleted) &&
              (!codePrefix || a.code.startsWith(codePrefix)) &&
              (!s || a.description.toLowerCase().includes(s)) &&
              (!currencyOnly || a.currency) &&
              (!quantityOnly || a.quantity),
          );
        const parents = new Set(list.map((a) => a.parentRef?.toLowerCase()).filter(Boolean));
        const accounts = list.slice(0, limit).map((a) => ({
          ...a,
          hasSubaccounts:
            parents.has(a.ref.toLowerCase()) ||
            rows.some((r) => String(r["Parent_Key"] ?? "").toLowerCase() === a.ref.toLowerCase()),
        }));
        return ok({
          database: conn.cfg.name,
          chart,
          count: list.length,
          ...(list.length > limit
            ? { truncated: true, note: `Показано ${limit} из ${list.length} — уточните codePrefix.` }
            : {}),
          accounts,
        });
      }),
  );

  server.registerTool(
    "read.accounting.get_account",
    {
      title: "Счёт плана счетов",
      description:
        "Карточка счёта по коду (или Ref_Key): вид А/П/АП, валютный/количественный/забалансовый учёт, запрет проводок " +
        "(группа), родитель и субсчета, виды субконто 1–3 с допустимыми типами значений (Catalog_…/Document_…/" +
        "перечисление) и признаками учёта по субконто. Нужна перед составлением проводок ручной операции " +
        "(write.accounting.set_operation_entries). Только чтение.",
      inputSchema: {
        database: databaseField,
        account: z.string().trim().min(1).max(40).describe("Код счёта (напр. 1030) или Ref_Key"),
        refresh: z.boolean().default(false).describe("Перечитать карточку счёта из 1С после изменений"),
      },
      outputSchema: z.object({ database: z.string(), account: accountSchema }).passthrough(),
    },
    ({ database, account, refresh }) =>
      guard("read.accounting.get_account", async () => {
        const conn = ctx.db(database);
        return ok({ database: conn.cfg.name, account: await getAccount(conn, account, refresh) });
      }),
  );

  server.registerTool(
    "write.catalog.create_security",
    {
      title: "Создать ценную бумагу",
      description:
        "Создаёт элемент справочника «Ценные бумаги» (Catalog_ЦенныеБумаги) — наименование и (опц.) код. Перед " +
        "созданием ищет дубль по наименованию (без учёта регистра) и коду; найден — отказ с Ref_Key существующего. " +
        "Ценная бумага — вид субконто счетов финансовых инвестиций (1110, 1150, 2010, 2050 и т.п.). " +
        "По умолчанию предпросмотр (dry-run); создание — при confirm=true после согласия бухгалтера.",
      inputSchema: catalogCreateSecurityInput,
      outputSchema: createResultSchema,
    },
    ({ database, name, code, confirm }) =>
      guard("write.catalog.create_security", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, ["Catalog_ЦенныеБумаги"], "Справочник «Ценные бумаги»");
        const props = (await conn.getMetadata()).entities.get(set)?.properties;
        const similar = await checkNewCatalogName(conn, set, [name], {
          fullName: !!props?.some((p) => p.name === "НаименованиеПолное"),
          code,
          select: ["Code", "DeletionMark"],
        });
        const notes = similar.length
          ? [
              "Похожие элементы — " +
                similar
                  .slice(0, 10)
                  .map((r) => String(r.Description))
                  .join(", ") +
                ".",
            ]
          : [];
        return createOrPreview(conn, set, clean({ Description: name, Code: code }), confirm, notes);
      }),
  );
}

/** Значение субконто существует в справочнике/документе (GET по ключу). Перечисления не проверяются. */
export async function refExists(conn: Connection, entity: string, ref: string): Promise<boolean | undefined> {
  if (!(await conn.available()).has(entity)) return undefined;
  try {
    await conn.client.getEntity(`${entity}(${odataGuid(ref)})${buildQuery({ select: ["Ref_Key"] })}`);
    return true;
  } catch (e) {
    if (e instanceof ODataError && e.kind === "not_found") return false;
    throw e;
  }
}

export const catalogCreateSecurityInput = {
  database: databaseField,
  name: z.string().trim().min(1).max(150).describe("Наименование ценной бумаги"),
  code: z.string().trim().max(20).optional().describe("Код (по умолчанию присвоит 1С)"),
  confirm: confirmField,
};
