import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerNomenclatureRead } from "./nomenclature-read.js";
import { registerCatalogRead } from "./catalog-read.js";
import { registerCapabilities, profileWriteStatus } from "./capabilities.js";
import { hasKzProfile } from "./write-kz.js";
import { versionInfo } from "../version.js";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { ok, fail, guard, databaseField } from "./_shared.js";
import { listOrganizations } from "../odata/orgs.js";
import type { EntityClass } from "../types/odata.js";
import {
  listDatabasesResultSchema,
  healthCheckResultSchema,
  listOrganizationsResultSchema,
  listEntitiesResultSchema,
  describeEntityResultSchema,
} from "../schemas/output.js";

const CLASS_LABEL: Record<EntityClass, string> = {
  catalog: "Справочники",
  document: "Документы",
  documentJournal: "Журналы документов",
  accumulationRegister: "Регистры накопления",
  accountingRegister: "Регистры бухгалтерии",
  informationRegister: "Регистры сведений",
  calculationRegister: "Регистры расчёта",
  enum: "Перечисления",
  chartOfAccounts: "Планы счетов",
  chartOfCharacteristicTypes: "Планы видов характеристик",
  constant: "Константы",
  businessProcess: "Бизнес-процессы",
  task: "Задачи",
  exchangePlan: "Планы обмена",
  other: "Прочее",
};

export function registerMetaTools(server: McpServer, ctx: ServerContext): void {
  registerNomenclatureRead(server, ctx);
  registerCatalogRead(server, ctx);
  registerCapabilities(server, ctx);
  server.registerTool(
    "read.system.list_databases",
    {
      title: "Список баз 1С",
      description:
        "Показывает настроенные базы 1С, к которым подключён сервер, и какая из них основная. " +
        "Имя базы передаётся в параметр database остальных инструментов. " +
        "Вызывайте, если нужно понять, какие базы доступны или сравнить данные нескольких баз.",
      inputSchema: {},
      outputSchema: listDatabasesResultSchema,
    },
    () =>
      guard("read.system.list_databases", async () =>
        ok({ default: ctx.defaultName, databases: ctx.databases() }),
      ),
  );

  server.registerTool(
    "read.system.health_check",
    {
      title: "Проверка соединения",
      description:
        "Проверяет доступность OData-сервиса 1С и корректность авторизации для выбранной базы. " +
        "Возвращает версию OData и число опубликованных объектов, можно ли писать в базу (write: если нет — почему и кто " +
        "включает запись) и версию сервера (server: запущена vX, доступна vY — перезапустите подключение 1С). " +
        "Вызывайте первым, если другие инструменты выдают ошибки. Метаданные базы кешируются на диске " +
        "(ODATA_CACHE_DIR, срок — ODATA_METADATA_CACHE_TTL_HOURS); refreshMetadata=true перечитывает их из 1С " +
        "и обновляет кеш — после изменения состава OData или обновления конфигурации.",
      inputSchema: {
        database: databaseField,
        refreshMetadata: z
          .boolean()
          .optional()
          .describe("Перечитать $metadata из 1С и перезаписать дисковый кеш (только чтение 1С)."),
      },
      outputSchema: healthCheckResultSchema,
    },
    ({ database, refreshMetadata }) =>
      guard("read.system.health_check", async () => {
        const conn = ctx.db(database);
        const started = performance.now();
        // Проверка версии — параллельно с метаданными (≤ 2 с, кеш, ошибки игнорируются).
        const versionP = versionInfo();
        const meta = refreshMetadata ? await conn.refreshMetadata() : await conn.getMetadata();
        const loadMs = Math.round(performance.now() - started);
        const server = await versionP;
        const info = conn.metadataInfo();
        const journal = await conn.client.journalSummary();
        return ok({
          status: "ok",
          database: conn.cfg.name,
          label: conn.cfg.label,
          odataVersion: meta.odataVersion,
          entityCount: meta.entities.size,
          baseUrl: conn.cfg.baseUrl,
          readOnly: conn.behavior.readOnly,
          write: profileWriteStatus(ctx, conn, hasKzProfile(meta)),
          server,
          ...(info
            ? {
                metadata: {
                  source: info.source,
                  ...(info.savedAt ? { savedAt: new Date(info.savedAt).toISOString() } : {}),
                  ...(info.cacheFile ? { cacheFile: info.cacheFile } : {}),
                  ...(info.revalidation ? { revalidation: info.revalidation } : {}),
                  ...(info.cacheError ? { cacheError: info.cacheError } : {}),
                  loadMs,
                },
              }
            : {}),
          ...(journal
            ? {
                writeJournal: {
                  // Общий HTTP-режим (printToDisk=false): путь каталога на диске коннектора не отдаём.
                  ...(conn.behavior.printToDisk === false ? {} : { dir: journal.dir }),
                  writable: journal.writable,
                  snapshotKeyOk: journal.snapshotKeyOk,
                  uncertainOperations: journal.uncertain.length,
                  ...(journal.uncertain.length ? { uncertainIds: journal.uncertain.slice(0, 20) } : {}),
                  ...(journal.error ? { error: journal.error } : {}),
                  note: !journal.writable
                    ? "Каталог журнала недоступен для записи — подтверждение создания и правки строк не пройдёт. Проверьте ODATA_WRITE_JOURNAL_DIR (в Docker — том)."
                    : !journal.snapshotKeyOk
                      ? "Не читается контрольный снимок или сохранённая команда. Проверьте ключ и восстановите журнал целиком из одной резервной копии."
                      : journal.uncertain.length
                        ? "Есть операции с неизвестным исходом. Проверьте их через write.operation.status перед повтором."
                        : "Журнал в порядке.",
                },
              }
            : {}),
        });
      }),
  );

  server.registerTool(
    "read.system.list_organizations",
    {
      title: "Организации базы",
      description:
        "Список организаций (юрлиц) внутри выбранной базы 1С. " +
        "Название организации передаётся в параметр organization аналитических инструментов " +
        "(get_sales, get_debtors, get_cashflow, get_inventory и др.), чтобы получить данные по одному юрлицу.",
      inputSchema: { database: databaseField },
      outputSchema: listOrganizationsResultSchema,
    },
    ({ database }) =>
      guard("read.system.list_organizations", async () => {
        const orgs = await listOrganizations(ctx.db(database));
        return ok({ count: orgs.length, organizations: orgs });
      }),
  );

  server.registerTool(
    "read.schema.list_entities",
    {
      title: "Карта объектов базы",
      description:
        "Возвращает карту бизнес-объектов 1С, сгруппированную по классам: " +
        "справочники, документы, регистры, перечисления и т.д. " +
        "Используйте, чтобы понять, какие данные доступны в базе. " +
        "Можно отфильтровать по классу и/или подстроке имени.",
      inputSchema: {
        database: databaseField,
        class: z
          .enum([
            "catalog",
            "document",
            "accumulationRegister",
            "accountingRegister",
            "informationRegister",
            "enum",
            "chartOfAccounts",
          ])
          .optional()
          .describe("Ограничить одним классом объектов"),
        search: z.string().optional().describe("Подстрока в имени объекта (без учёта регистра)"),
      },
      outputSchema: listEntitiesResultSchema,
    },
    ({ database, class: cls, search }) =>
      guard("read.schema.list_entities", async () => {
        const meta = await ctx.db(database).getMetadata();
        const needle = search?.toLowerCase();
        const grouped: Record<string, Array<{ entitySet: string; name: string }>> = {};

        for (const e of meta.entities.values()) {
          if (cls && e.class !== cls) continue;
          if (needle && !e.entitySet.toLowerCase().includes(needle)) continue;
          const label = CLASS_LABEL[e.class];
          (grouped[label] ??= []).push({ entitySet: e.entitySet, name: e.shortName });
        }

        return ok({ database: ctx.db(database).cfg.name, odataVersion: meta.odataVersion, groups: grouped });
      }),
  );

  server.registerTool(
    "read.schema.describe_entity",
    {
      title: "Описание объекта",
      description:
        "Показывает поля (с типами) и связи конкретного объекта 1С из $metadata. " +
        "Принимает техническое имя EntitySet, напр. 'Catalog_Контрагенты' или " +
        "'Document_РеализацияТоваровУслуг'. Используйте перед поиском, чтобы узнать доступные поля. " +
        "navigations — цели ссылок: [{name, toType, collection}], напр. поле 'ДоговорКонтрагента_Key' " +
        "соответствует навигации {name: 'ДоговорКонтрагента', toType: 'Catalog_ДоговорыКонтрагентов'}.",

      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Техническое имя объекта, напр. Catalog_Контрагенты (без префикса — Document_/Catalog_ подбирается по опубликованным)",
          ),
      },
      outputSchema: describeEntityResultSchema,
    },
    ({ database, entitySet }) =>
      guard("read.schema.describe_entity", async () => {
        const meta = await ctx.db(database).getMetadata();
        const e = meta.entities.get(entitySet);
        if (!e) {
          return fail(
            `Объект '${entitySet}' не найден в базе. ` +
              `Проверьте имя через list_entities и что он включён в «Состав OData».`,
          );
        }
        // Усечённые метаданные (тестовый двойник) — без навигаций; в настоящей базе они есть всегда.
        const navigations = e.navigations ?? [];
        return ok({
          entitySet: e.entitySet,
          class: CLASS_LABEL[e.class],
          keys: e.keys,
          fields: e.properties.map(({ name, type, nullable, maxLength }) => ({
            name,
            type,
            nullable,
            ...(maxLength !== undefined ? { maxLength } : {}),
          })),
          relations: navigations.map((n) => n.name),
          navigations: navigations.map((n) => ({
            name: n.name,
            toType: n.toType,
            collection: n.collection,
          })),
        });
      }),
  );
}
