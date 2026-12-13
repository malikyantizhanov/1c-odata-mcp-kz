import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { ok, guard, databaseField } from "./_shared.js";
import { requireEntity } from "../odata/publication.js";
import { CATALOGS } from "../config/mapping.js";
import { fetchAll, fetchByKeys } from "../odata/pagination.js";
import { and, contains, cmp } from "../odata/query.js";
import { catalogFields } from "../odata/catalog-fields.js";

export function registerNomenclatureRead(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "read.nomenclature.list_nomenclature",
    {
      title: "Номенклатура базы 1С",
      description:
        "Читает справочник номенклатуры: название, код, артикул, единицу и признак услуги, если они опубликованы. query — поиск по названию; пустой query — список. Для следующих страниц передавайте nextOffset. Поля подбираются по метаданным выбранной базы, включая Казахстан.",
      inputSchema: {
        database: databaseField,
        query: z.string().max(200).default(""),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).max(1000000).default(0),
      },
      outputSchema: z
        .object({
          database: z.string(),
          rows: z.array(
            z
              .object({
                ref: z.string(),
                name: z.string(),
                code: z.string().optional(),
                article: z.string().optional(),
                unit: z.string().optional(),
                unitRef: z.string().optional(),
                isService: z.boolean().optional(),
              })
              .passthrough(),
          ),
          count: z.number(),
          truncated: z.boolean(),
          nextOffset: z.number().optional(),
          note: z.string().optional(),
        })
        .passthrough(),
    },
    ({ database, query = "", limit = 20, offset = 0 }) =>
      guard("read.nomenclature.list_nomenclature", async () => {
        const conn = ctx.db(database);
        const set = await requireEntity(conn, CATALOGS.nomenclature, "Справочник «Номенклатура»");
        const fields = await catalogFields(conn, set);
        const meta = await conn.getMetadata();
        const properties = meta.entities.get(set)!.properties;
        const choose = (names: string[], type?: string) =>
          names.find((n) => properties.some((p) => p.name === n && (!type || p.type === type))) ?? "";
        const article = choose(["Артикул", "АртикулПроизводителя", "Article"], "Edm.String");
        const deletion = choose(["DeletionMark"], "Edm.Boolean");
        const unitKey = choose([
          "ЕдиницаИзмерения_Key",
          "БазоваяЕдиницаИзмерения_Key",
          "ЕдиницаХраненияОстатков_Key",
        ]);
        const unitText = choose(["ЕдиницаИзмерения", "БазоваяЕдиницаИзмерения"], "Edm.String");
        const service = choose(["Услуга", "ЭтоУслуга"], "Edm.Boolean");
        const filter = and(
          query.trim() ? contains(fields.name, query.trim()) : undefined,
          deletion ? cmp(deletion, "eq", "false") : undefined,
          fields.isFolder ? cmp(fields.isFolder, "eq", "false") : undefined,
        );
        const size = Math.min(limit, conn.behavior.maxRows);
        const page = await fetchAll(
          conn.client,
          set,
          {
            select: [fields.ref, fields.name, fields.code, article, unitKey, unitText, service].filter(
              Boolean,
            ),
            filter,
            orderby: fields.name + "," + fields.ref,
            skip: offset,
          },
          conn.behavior.pageSize,
          size + 1,
        );
        const rows = page.rows.slice(0, size);
        const truncated = page.truncated || page.rows.length > size;
        const unitNames = new Map<string, string>();
        let unitWarning = false;
        const refs = [
          ...new Set(
            rows
              .map((r) => String(r[unitKey] ?? ""))
              .filter((r) => /^[a-f0-9-]{36}$/i.test(r) && r !== "00000000-0000-0000-0000-000000000000"),
          ),
        ];
        const unitSet = [
          "Catalog_ЕдиницыИзмерения",
          "Catalog_КлассификаторЕдиницИзмерения",
          "Catalog_УпаковкиЕдиницыИзмерения",
        ].find((s) => meta.entities.has(s));
        if (refs.length && unitSet) {
          try {
            const uf = await catalogFields(conn, unitSet);
            const { rows: units } = await fetchByKeys(conn.client, unitSet, refs, {
              field: uf.ref,
              select: [uf.ref, uf.name],
            });
            for (const u of units) unitNames.set(String(u[uf.ref]), String(u[uf.name]));
          } catch {
            unitWarning = true;
          }
        }
        const result = rows.map((r) => {
          const unitRef = r[unitKey] ? String(r[unitKey]) : undefined;
          return {
            ref: String(r[fields.ref]),
            name: String(r[fields.name]),
            ...(r[fields.code] ? { code: String(r[fields.code]) } : {}),
            ...(article && r[article] != null ? { article: String(r[article]) } : {}),
            ...(unitRef ? { unitRef } : {}),
            ...(r[unitText]
              ? { unit: String(r[unitText]) }
              : unitRef && unitNames.has(unitRef)
                ? { unit: unitNames.get(unitRef) }
                : {}),
            ...(typeof r[service] === "boolean" ? { isService: r[service] as boolean } : {}),
          };
        });
        return ok({
          database: conn.cfg.name,
          rows: result,
          count: result.length,
          truncated,
          ...(truncated && rows.length ? { nextOffset: offset + rows.length } : {}),
          ...(unitWarning
            ? { note: "Наименования единиц получить не удалось; доступны ссылки unitRef." }
            : {}),
        });
      }),
  );
}
