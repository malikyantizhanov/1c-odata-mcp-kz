import { completePreview } from "./readable-result.js";
import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import {
  currentWriteOperationId,
  checkingPreview,
  wrapExecution,
  reviewPreview,
  afterPreviewSaved,
  currentWriteRequestHash,
  fingerprintWriteInput,
  withWriteOperation,
} from "../odata/write-operation-context.js";
import { normalizeEntity } from "../odata/write-verification.js";
import { ensurePublished } from "../odata/publication.js";
import { createResultSchema } from "../schemas/output.js";
import { databaseField, fail, guard, ok, organizationField } from "./_shared.js";
import { resolveCatalogItem } from "./catalog-lookup.js";
import { resolveAccountCodes, setupFields } from "./kz-flow.js";
import { accountLayout, placeAnalytics, STAGES, type Stage } from "./subconto.js";
import { confirmField, createOrPreview } from "./write.js";
import { documentAhead, prepareDocument, readDocumentAhead } from "./write-documents.js";

const RECEIPT = "Document_ПоступлениеТоваровУслуг";
const ARTICLES = "Catalog_СтатьиЗатрат";
const DEPARTMENTS = "Catalog_ПодразделенияОрганизаций";
const GROUPS = "Catalog_НоменклатурныеГруппы";
const COUNTERPARTIES = "Catalog_Контрагенты";

const analyticsFields = {
  expenseAccount: z
    .string()
    .optional()
    .describe(
      "Счёт затрат БУ: код Типового плана ('7210', '7110', '8110') или Ref_Key. Субконто зависят от счёта",
    ),
  taxExpenseAccount: z
    .string()
    .optional()
    .describe("Счёт затрат НУ: код Налогового плана ('7210Н') или Ref_Key"),
  costArticle: z
    .string()
    .optional()
    .describe(
      "Статья затрат: название (точное или часть) или Ref_Key из read.catalog.list_catalog (Catalog_СтатьиЗатрат)",
    ),
  department: z
    .string()
    .optional()
    .describe("Подразделение: название или Ref_Key (Catalog_ПодразделенияОрганизаций)"),
  subcontoCounterparty: z
    .string()
    .optional()
    .describe(
      "Контрагент для субконто «Контрагенты» (название, код или Ref_Key); по умолчанию — контрагент документа. " +
        "Подставляется в любой слот СубконтоЗатратБУn/НУn, где вид субконто счёта «Контрагенты»",
    ),
  nomenclatureGroup: z
    .string()
    .optional()
    .describe("Номенклатурная группа: название или Ref_Key — только если у счёта есть такое субконто"),
};

const line = z.object({
  nomenclatureRef: z.string().describe("Ref_Key номенклатуры (услуги)"),
  content: z.string().optional().describe("Содержание услуги (печатается в документе)"),
  sampleAccounting: z
    .record(
      z
        .string()
        .regex(
          /^(?:Счет|Субконто|ВидУчетаНУ|НДСВид|АкцизВид|СпособОтраженияРасходов|СтатьяЗатрат)[А-Яа-яЁёA-Za-z0-9_]*$/,
        ),
      z.union([z.string(), z.number(), z.boolean(), z.null()]),
    )
    .optional()
    .describe(
      "Согласованные реквизиты учёта строки образца: счета БУ/НУ, субконто и их типы, вид учёта НУ и настройки НДС",
    ),
  costSample: z
    .object({ ref: z.string(), lineNumber: z.number().int().positive() })
    .optional()
    .describe(
      "Проведённое поступление и номер строки Услуги, из которой взять счета и аналитику этой услуги",
    ),
  quantity: z.number().positive().default(1),
  price: z.number().min(0).describe("Цена за единицу"),
  amount: z.number().min(0).optional().describe("Сумма строки; по умолчанию количество × цена"),
  vatRateRef: z
    .string()
    .optional()
    .describe("Ref_Key ставки НДС (Catalog_СтавкиНДС); без неё СтавкаНДС не задаётся"),
  vatAmount: z.number().min(0).optional().describe("Сумма НДС строки (1С её не пересчитывает)"),
  ...analyticsFields,
});

type Line = z.infer<typeof line>;
type Row = Record<string, unknown>;

// Подключение может обслуживать несколько MCP-сессий. Ключ снимка — UUID операции.
type ReceiptAccounting = {
  documentDate: unknown;
  request: string;
  rows: Row[];
  header: Row;
  expires: number;
  needsPreview?: boolean;
  previewedById?: boolean;
  firstPayload?: boolean;
};
const pendingAccounting = new WeakMap<Connection, Map<string, ReceiptAccounting>>();

function accountingFields(row: Row, fields: Set<string>): Row {
  const result: Row = {};
  for (const key of fields) {
    if (key in row) result[key] = row[key];
    if (key + "_Type" in row) result[key + "_Type"] = row[key + "_Type"];
  }
  return result;
}

function replaceAccounting(row: Row, fields: Set<string>, agreed: Row): void {
  for (const key of fields) {
    delete row[key];
    delete row[key + "_Type"];
  }
  Object.assign(row, agreed);
}

export const SERVICES_RECEIPT_TOOL = "write.purchase.create_services_receipt";

/** Входная схема инструмента; она же — схема тела REST-сценария services-receipt (src/core/workflows.ts). */
export const servicesReceiptInput = {
  database: databaseField,
  organization: organizationField,
  counterpartyRef: z.string().describe("Ref_Key контрагента-поставщика"),
  contractRef: z.string().optional().describe("Ref_Key договора (вид «СПоставщиком»)"),
  date: z.string().optional().describe("Дата документа YYYY-MM-DD (по умолчанию сегодня)"),
  comment: z.string().optional().describe("Комментарий (напр. расчёт ставки овернайт)"),
  incomingNumber: z
    .string()
    .optional()
    .describe(
      "Номер входящего документа поставщика (акт/накладная). Не номер ЭСФ: номер ЭСФ пишут во " +
        "входящий номер счёта-фактуры полученного (Document_СчетФактураПолученный)",
    ),
  incomingDate: z.string().optional().describe("Дата входящего документа YYYY-MM-DD"),
  currencyRef: z.string().optional().describe("Ref_Key валюты документа (ВалютаДокумента_Key)"),
  exchangeRate: z.number().positive().optional().describe("Курс взаиморасчётов (КурсВзаиморасчетов)"),
  rateMultiplicity: z.number().int().positive().optional().describe("Кратность (КратностьВзаиморасчетов)"),
  settlementAccount: z.string().optional().describe("Счёт расчётов с контрагентом: код ('3310') или Ref_Key"),
  advanceAccount: z.string().optional().describe("Счёт расчётов по авансам: код ('1610') или Ref_Key"),
  sumIncludesVat: z.boolean().optional().describe("Сумма включает НДС"),
  fields: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .default({})
    .describe("Другие реквизиты шапки по $metadata (как в create_document)"),
  sampleRef: z
    .string()
    .optional()
    .describe("Ref_Key проведённого поступления того же вида — взять недостающие настройки учёта"),
  ...analyticsFields,
  lines: z.array(line).min(1).describe("Строки «Услуги»; аналитика строки перекрывает аналитику документа"),
  confirm: confirmField,
};

export function registerServicesReceiptTool(server: McpServer, ctx: ServerContext): void {
  // Старые клиенты повторяли последний предпросмотр в той же сессии без UUID.
  const lastPreview = new WeakMap<Connection, { request: string; operation: string }>();
  server.registerTool(
    SERVICES_RECEIPT_TOOL,
    {
      title: "Создать поступление услуг (со статьёй затрат и подразделением)",
      description:
        "Создаёт НЕПРОВЕДЁННЫЙ документ «Поступление товаров и услуг» (ВидОперации=Услуги) с табличной частью «Услуги» " +
        "и аналитикой затрат — для расходов без склада: проценты и вознаграждение по займу, услуги банка, аренда, " +
        "консультации. Статья затрат и подразделение — это субконто счёта затрат (не отдельные реквизиты): " +
        "укажите expenseAccount ('7210', '7310'), costArticle (код '000000104', название или Ref_Key) и department " +
        "(поиск — read.catalog.list_catalog); контрагент в субконто «Контрагенты» (напр. у 7310) берётся из " +
        "counterpartyRef или subcontoCounterparty. Статья, которой нет у счёта БУ, — ошибка; подразделение, группа, " +
        "контрагент и всё по НУ — предупреждение с пропуском; пустые слоты субконто тоже перечисляются в notes; " +
        "сервер сам положит их в нужные слоты СубконтоЗатратБУn и допишет _Type " +
        "(StandardODATA.Catalog_СтатьиЗатрат и т.д.) по субконто счёта. Валюта и курс: currencyRef, exchangeRate, " +
        "rateMultiplicity; счета расчётов: settlementAccount ('3310'), advanceAccount ('1610'). Сумму, ставку и курс " +
        "считаете сами — 1С их не пересчитывает. Предпросмотр (confirm=false) в notes показывает итоговые субконто " +
        "по строкам и предупреждает о незаполненных счетах расчётов и пустой статье затрат; создание — confirm=true " +
        "после согласия пользователя. Проведение — write.document.post_document. counterpartyRef — " +
        "read.counterparty.find_counterparty; contractRef — read.catalog.list_catalog (Catalog_ДоговорыКонтрагентов, " +
        "owner=<контрагент>): без договора 1С поступление не проведёт. Пример: " +
        '{"counterpartyRef":"<GUID>","contractRef":"<GUID>","expenseAccount":"7210","costArticle":"Прочие расходы",' +
        '"department":"Администрация","settlementAccount":"3310","lines":[{"nomenclatureRef":"<GUID услуги>",' +
        '"content":"Вознаграждение по займу за сентябрь","price":125000}]}.',
      inputSchema: servicesReceiptInput,
      outputSchema: createResultSchema,
    },
    (a) =>
      guard(SERVICES_RECEIPT_TOOL, async () => {
        const conn = ctx.db(a.database);
        ensurePublished(await conn.available(), RECEIPT, "Документ «Поступление товаров и услуг»");
        const meta = await conn.getMetadata();
        const em = meta.entities.get(RECEIPT);
        if (!em) throw new InputError(`Документа ${RECEIPT} нет в $metadata базы.`);
        const rowMeta = meta.entities.get(`${RECEIPT}_Услуги`);
        const pick = (l: Line, k: keyof typeof analyticsFields): string | undefined => l[k] ?? a[k];
        const lookups = new Map<string, Promise<string>>();
        const lookup = (entity: string, value: string | undefined, label: string) => {
          if (!value) return Promise.resolve(undefined);
          const key = `${entity}|${value}`;
          if (!lookups.has(key))
            lookups.set(
              key,
              resolveCatalogItem(conn, entity, value, label).then((r) => r.ref),
            );
          return lookups.get(key)!;
        };
        const sampleRef = a.sampleRef ?? a.lines.find((item) => item.costSample)?.costSample?.ref;
        const sampleRead = sampleRef ? documentAhead(conn, RECEIPT, sampleRef) : undefined;
        await readDocumentAhead(
          conn,
          em,
          {
            Контрагент_Key: a.counterpartyRef,
            ...(a.contractRef ? { ДоговорКонтрагента_Key: a.contractRef } : {}),
            ...(a.currencyRef ? { ВалютаДокумента_Key: a.currencyRef } : {}),
            ...a.fields,
            Услуги: a.lines.map((l) => ({
              ...l.sampleAccounting,
              Номенклатура_Key: l.nomenclatureRef,
              СтавкаНДС_Key: l.vatRateRef,
              СчетЗатратБУ_Key: pick(l, "expenseAccount"),
              СчетЗатратНУ_Key: pick(l, "taxExpenseAccount"),
              article: pick(l, "costArticle"),
              article_Type: ARTICLES,
              department: pick(l, "department"),
              department_Type: DEPARTMENTS,
            })),
          },
          true,
          a.organization,
        );
        // Счета затрат строк: коды → Ref_Key одним запросом на план.
        const stubs = a.lines.map((l) => ({
          ...(pick(l, "expenseAccount") ? { СчетЗатратБУ_Key: pick(l, "expenseAccount")! } : {}),
          ...(pick(l, "taxExpenseAccount") ? { СчетЗатратНУ_Key: pick(l, "taxExpenseAccount")! } : {}),
        }));
        const resolvedAccounts = (
          (await resolveAccountCodes(conn, em, { Услуги: stubs })).payload["Услуги"] as Row[]
        ).map((r) => r);
        const notes: string[] = [];
        const layouts = new Map<string, ReturnType<typeof accountLayout>>();
        const layoutOf = (stage: Stage, ref: string) => {
          const chart =
            rowMeta?.navigations
              ?.find((n) => n.name === `СчетЗатрат${stage}`)
              ?.toType.replace(/^StandardODATA\./, "") ??
            (stage === "БУ" ? "ChartOfAccounts_Типовой" : "ChartOfAccounts_Налоговый");
          const key = `${chart}|${ref}`;
          if (!layouts.has(key)) layouts.set(key, accountLayout(conn, chart, ref));
          return layouts.get(key)!;
        };
        const rows: Row[] = [];
        for (const [i, l] of a.lines.entries()) {
          const where = `Услуги, строка ${i + 1}`;
          const qty = l.quantity ?? 1;
          const article = await lookup(ARTICLES, pick(l, "costArticle"), "Статья затрат");
          const department = await lookup(DEPARTMENTS, pick(l, "department"), "Подразделение");
          const group = await lookup(GROUPS, pick(l, "nomenclatureGroup"), "Номенклатурная группа");
          const cpExplicit = await lookup(
            COUNTERPARTIES,
            pick(l, "subcontoCounterparty"),
            "Контрагент (субконто)",
          );
          const want = { article, department, group, counterparty: cpExplicit ?? a.counterpartyRef };
          const explicit = !!(article || department || group || cpExplicit);
          const quiet = cpExplicit ? [] : (["counterparty"] as const);
          const row: Row = {
            Номенклатура_Key: l.nomenclatureRef,
            ...(l.content === undefined ? {} : { Содержание: l.content }),
            Количество: qty,
            Цена: l.price,
            Сумма: l.amount ?? Math.round(qty * l.price * 100) / 100,
            ...(l.vatRateRef ? { СтавкаНДС_Key: l.vatRateRef } : {}),
            ...(l.vatAmount === undefined ? {} : { СуммаНДС: l.vatAmount }),
            ...resolvedAccounts[i],
          };
          for (const stage of STAGES) {
            const acc = row[`СчетЗатрат${stage}_Key`];
            if (typeof acc !== "string") {
              if (explicit && stage === "БУ")
                throw new InputError(
                  `${where}: статья затрат/подразделение — субконто счёта затрат; укажите expenseAccount (напр. '7210').`,
                );
              continue;
            }
            const layout = await layoutOf(stage, acc);
            if (!layout) {
              if (explicit && stage === "БУ")
                throw new InputError(
                  `${where}: счёт затрат ${acc} не прочитан в плане счетов — не удалось определить субконто.`,
                );
              notes.push(
                `${where}: счёт затрат ${stage} не прочитан в плане счетов — субконто не определены.`,
              );
              continue;
            }
            // Статья затрат обязательна для БУ-счёта (ошибка, если у счёта нет такого субконто); остальное и всё по НУ —
            // предупреждение: налоговый счёт часто устроен иначе, и пропуск лучше, чем отказ.
            const placed = placeAnalytics(layout, stage, want, { strict: stage === "БУ", quiet });
            if (placed.error) throw new InputError(`${where}: ${placed.error}`);
            Object.assign(row, placed.fields);
            notes.push(...placed.warnings.map((w) => `${where}: ${w}`));
          }
          rows.push(row);
        }
        const sumIncludesVat = a.fields?.СуммаВключаетНДС ?? a.sumIncludesVat;
        const total =
          rows.reduce(
            (cents, row) =>
              cents +
              Math.round(Number(row.Сумма) * 100) +
              (sumIncludesVat === false ? Math.round(Number(row.СуммаНДС ?? 0) * 100) : 0),
            0,
          ) / 100;
        if (a.fields?.СуммаДокумента !== undefined && Number(a.fields.СуммаДокумента) !== total)
          throw new InputError(
            "Сумма документа расходится с итогом строк с учётом НДС. Проверьте сумму и режим НДС.",
          );
        const date = (d?: string) => (d ? (/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00` : d) : undefined);
        const header: Record<string, string | number | boolean | null> = {
          ВидОперации: "Услуги",
          Контрагент_Key: a.counterpartyRef,
          ...(a.contractRef ? { ДоговорКонтрагента_Key: a.contractRef } : {}),
          ...(a.comment ? { Комментарий: a.comment } : {}),
          ...(a.incomingNumber ? { НомерВходящегоДокумента: a.incomingNumber } : {}),
          ...(a.incomingDate ? { ДатаВходящегоДокумента: date(a.incomingDate)! } : {}),
          ...(a.currencyRef ? { ВалютаДокумента_Key: a.currencyRef } : {}),
          ...(a.exchangeRate === undefined ? {} : { КурсВзаиморасчетов: a.exchangeRate }),
          ...(a.rateMultiplicity === undefined ? {} : { КратностьВзаиморасчетов: a.rateMultiplicity }),
          ...(a.settlementAccount ? { СчетУчетаРасчетовСКонтрагентом_Key: a.settlementAccount } : {}),
          ...(a.advanceAccount ? { СчетУчетаРасчетовПоАвансам_Key: a.advanceAccount } : {}),
          ...(a.sumIncludesVat === undefined ? {} : { СуммаВключаетНДС: a.sumIncludesVat }),
          СуммаДокумента: total,
          ...(a.fields ?? {}),
        };
        const incomingNumber = header.НомерВходящегоДокумента;
        if (typeof incomingNumber === "string") {
          const maxLength = em.properties.find((p) => p.name === "НомерВходящегоДокумента")?.maxLength;
          if (incomingNumber.length > (maxLength ?? 20)) {
            if (maxLength !== undefined) {
              // Граница длины в UTF-16 может попасть внутрь символа.
              header.НомерВходящегоДокумента = incomingNumber
                .slice(0, maxLength)
                .replace(/[\uD800-\uDBFF]$/, "");
              notes.push(
                `Номер входящего документа сокращён до ${maxLength} символов по $metadata. Полный номер сохранён в комментарии.`,
              );
            }
            const comment = String(header.Комментарий ?? "");
            if (!comment.includes(incomingNumber))
              header.Комментарий = [comment, `Вх. док. № ${incomingNumber}`].filter(Boolean).join("\n");
          }
        }
        const prepared = await prepareDocument(conn, {
          organization: a.organization,
          entitySet: RECEIPT,
          date: a.date,
          fields: header,
          tables: { Услуги: rows as Array<Record<string, string | number | boolean | null>> },
          sampleRef,
          sampleRead,
          serviceSamples: a.lines.map((item) => item.costSample),
          serviceAccounting: a.lines.map((item) => item.sampleAccounting),
          requireServiceArticles: a.confirm || checkingPreview(),
        });
        notes.push(...prepared.notes);
        // Доказанное противоречие курса при KZT/KZT: подтверждать нечего — отказ до записи.
        if (prepared.rateMismatch && a.confirm) throw new InputError(prepared.rateMismatch);
        const questions = [
          ...(prepared.currencyMismatch ? [prepared.currencyMismatch] : []),
          ...(prepared.rateMismatch ? [prepared.rateMismatch] : []),
          ...prepared.missingArticles,
        ];
        if (prepared.currencyMismatch) notes.push(prepared.currencyMismatch);
        if (prepared.rateMismatch) notes.push(prepared.rateMismatch);
        if (!a.confirm && questions.length)
          return ok({
            dryRun: true,
            ready: false,
            payload: prepared.payload,
            notes,
            questions,
          });
        if (!a.settlementAccount && !a.sampleRef)
          notes.push(
            "Счёт расчётов с контрагентом не задан: передайте settlementAccount ('3310') и при зачёте аванса advanceAccount ('1610') — иначе проводка уйдёт на пустой счёт.",
          );
        notes.push(`Сумма документа к оплате: ${total}.`);
        const request = currentWriteRequestHash();
        const operation = currentWriteOperationId();
        if (!operation || !request || (!a.sampleRef && !a.lines.some((l) => l.costSample)))
          return createOrPreview(conn, RECEIPT, prepared.payload, a.confirm ?? false, notes);

        const headerFields = setupFields(em);
        const lineFields = setupFields(rowMeta);
        const services = prepared.payload.Услуги as Row[];
        const now = Date.now();
        const pending = pendingAccounting.get(conn) ?? new Map<string, ReceiptAccounting>();
        pendingAccounting.set(conn, pending);
        for (const [key, entry] of pending) if (entry.expires <= now) pending.delete(key);
        const last = lastPreview.get(conn);
        const explicit = "operationId" in a && typeof a.operationId === "string";
        const legacy = a.lines.some((l) => !l.sampleAccounting);
        const continuation = explicit ? operation : last?.request === request ? last.operation : undefined;
        const previous = continuation ? pending.get(continuation) : undefined;
        if (continuation && (!previous || previous.request !== request)) {
          if (
            (a.confirm || checkingPreview()) &&
            last?.request === request &&
            last.operation !== continuation
          ) {
            const fresh = pending.get(last.operation);
            const expired = await conn.client.operationEntry(continuation);
            if (fresh && expired?.state === "prepared" && expired.requestHash === request) {
              // На подтверждение старой карточки отвечаем новым предпросмотром. Журнал
              // проверяет, что заново прочитанные поля совпадают именно с новым UUID.
              const shown = await withWriteOperation(last.operation, request, () =>
                reviewPreview(last.operation, true, () =>
                  completePreview(conn, () =>
                    createOrPreview(
                      conn,
                      RECEIPT,
                      { ...prepared.payload, Date: fresh.documentDate },
                      false,
                      notes,
                    ),
                  ),
                ),
              );
              if (!shown.isError) {
                fresh.previewedById = true;
                const error = fail(
                  `Снимок операции недоступен. Проверьте новый предпросмотр и подтвердите его operationId ${last.operation}.`,
                );
                return {
                  ...error,
                  content: [...error.content, ...shown.content],
                  structuredContent: {
                    ...shown.structuredContent,
                    operationId: last.operation,
                  },
                };
              }
            }
          }
          if (last?.operation === continuation) lastPreview.delete(conn);
          throw new InputError("Снимок операции недоступен. Получите новый предпросмотр и согласуйте его.");
        }
        const agreed = previous ?? {
          request,
          documentDate: prepared.payload.Date,
          header: accountingFields(prepared.payload, headerFields),
          rows: services.map((row) => accountingFields(row, lineFields)),
          expires: now + 30 * 60_000,
        };
        const remember = (key: string, snapshot: ReceiptAccounting) => {
          if (pending.size >= 256 && !pending.has(key)) pending.delete(pending.keys().next().value!);
          pending.set(key, snapshot);
        };
        if (!previous && legacy) {
          // У старого HTTP-клиента повтор без UUID выглядит как новая операция.
          // При разных реквизитах выдаём UUID для отдельного предпросмотра.
          const related = [...pending].filter(([, entry]) => entry.request === request);
          const identity = (entry: ReceiptAccounting) =>
            normalizeEntity(RECEIPT, { ...entry.header, Услуги: entry.rows }, meta);
          const current = identity(agreed);
          const same = (entry: ReceiptAccounting) => isDeepStrictEqual(current, identity(entry));
          if (related.some(([, entry]) => !entry.needsPreview && !same(entry))) {
            const waiting = related.find(([, entry]) => entry.needsPreview && same(entry))?.[0];
            if (!waiting) remember(operation, { ...agreed, needsPreview: true });
            throw new InputError(
              `Реквизиты поступления отличаются от первого предпросмотра. Для прежнего согласования передайте его operationId. Для нового выполните предпросмотр с operationId ${waiting ?? operation} и согласуйте его.`,
            );
          }
        }
        // Между HTTP-запросами нет общей MCP-сессии. Сам по себе новый UUID
        // из анонимного dry-run не доказывает, что клиент продолжил согласованную операцию.
        if ((a.confirm || checkingPreview()) && legacy && !previous?.previewedById && !previous?.firstPayload)
          throw new InputError(
            "Повторите предпросмотр с operationId из согласованной карточки и сверьте реквизиты перед записью.",
          );
        if (previous?.needsPreview && (a.confirm || checkingPreview()))
          throw new InputError(
            "Сначала получите отдельный предпросмотр с этим operationId и согласуйте его.",
          );
        if (previous) {
          replaceAccounting(prepared.payload, headerFields, agreed.header);
          for (const [i, row] of services.entries()) replaceAccounting(row, lineFields, agreed.rows[i]!);
        }
        const result = await createOrPreview(conn, RECEIPT, prepared.payload, a.confirm ?? false, notes);
        wrapExecution(async (execute) => {
          const saved = await execute();
          pending.delete(operation);
          if (last?.operation === operation) lastPreview.delete(conn);
          return saved;
        });
        if (a.confirm || result.isError) {
          pending.delete(operation);
          if (last?.operation === operation) lastPreview.delete(conn);
        } else {
          // Журнал разделён по базам. Явное имя той же базы и значения по умолчанию
          // в повторе не образуют нового согласования.
          const receiptRequest = fingerprintWriteInput("write.purchase.create_services_receipt", {
            ...a,
            database: undefined,
            fields: a.fields ?? {},
            lines: a.lines.map((l) => ({ ...l, quantity: l.quantity ?? 1 })),
          });
          await afterPreviewSaved(async () => {
            const firstPayload =
              legacy && !explicit
                ? await conn.client.matchesFirstReceiptPreview(operation, receiptRequest)
                : agreed.firstPayload;
            remember(operation, {
              ...agreed,
              documentDate: prepared.payload.Date,
              needsPreview: false,
              firstPayload,
              previewedById: explicit || agreed.previewedById,
            });
            lastPreview.set(conn, { request, operation });
          });
        }
        return result;
      }),
  );
}

export type { Connection };
