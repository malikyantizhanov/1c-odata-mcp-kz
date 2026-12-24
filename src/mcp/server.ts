import { trackWrite } from "../odata/write-dispatch.js";
import { trackWritten } from "../odata/written.js";
import { withVerification } from "../core/readback.js";
import { InputError, ProblemError } from "../errors.js";
import { applyAliases, TOOL_GRAMMARS, unknownParamsProblem } from "../odata/arg-grammar.js";
import { noteCallWarning, type CallWarning } from "../tools/call-log.js";
import { confirmedCreation } from "../odata/write-verification.js";
import { canRetryUnsent, importFactFields } from "../odata/write-journal.js";
import { importEntities } from "../tools/import-state.js";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { preflightTool } from "../tools/capabilities.js";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { createDocumentResultSchema, createResultSchema } from "../schemas/output.js";
import {
  currentWriteOperationId,
  fingerprintWriteInput,
  newCreateId,
  withPreviewClock,
  reviewPreview,
  confirmPreview,
  withEditPreview,
  withWriteOperation,
} from "../odata/write-operation-context.js";
import { ANY_ENTITY_PARAMS, DOCUMENT_ENTITY_PARAMS, normalizeToolArgs } from "../odata/entity-name.js";
import { registerMetaTools } from "../tools/meta.js";
import { readDocumentCard } from "../tools/preview-view.js";
import { registerCounterpartyTools } from "../tools/counterparties.js";
import { registerDocumentTools } from "../tools/documents.js";
import { registerServicesReceiptTool } from "../tools/services-receipt.js";
import { registerPoaKittingTools } from "../tools/write-poa-kitting.js";
import { registerRegisterTools } from "../tools/registers.js";
import { registerAccountCardTools } from "../tools/account-card.js";
import { registerCashflowTools } from "../tools/cashflow.js";
import { registerSalesTools } from "../tools/sales.js";
import { registerOrganizationTools } from "../tools/organization.js";
import { registerBankTools } from "../tools/banks.js";
import { registerWriteTools } from "../tools/write.js";
import { registerDocumentWriteTools } from "../tools/write-documents.js";
import { registerAuditTools } from "../tools/audit.js";
import { registerPayrollTools } from "../tools/payroll.js";
import { registerPayrollMonthTools } from "../tools/payroll-month.js";
import { registerPayrollWriteTools } from "../tools/payroll-write.js";
import { registerPayrollVacationTools } from "../tools/payroll-vacation.js";
import { registerPayrollAccrualTool } from "../tools/payroll-accrual.js";
import {
  normalizeSupplierInvoiceArgs,
  registerSupplierInvoiceTool,
  SUPPLIER_INVOICE_TOOL,
} from "../tools/supplier-invoice.js";
import { registerKzRecordTools } from "../tools/kz-records.js";
import { registerRegulatedReportTools } from "../tools/regulated-report.js";
import { registerEsfAvrTools } from "../tools/esf-avr.js";
import { registerVatNoticeTools } from "../tools/vat-notices.js";
import { registerVatNoticeDraftTools } from "../tools/vat-notice-draft.js";
import { registerEsfWriteTools } from "../tools/esf-write.js";
import { registerEsfCreateTools } from "../tools/esf-create.js";
import { registerSntImportTools } from "../tools/snt-import.js";
import { registerImportReceiptTools } from "../tools/import-receipt.js";
import { registerSntCreateTools } from "../tools/snt-create.js";
import { registerEdvsKitting } from "../tools/edvs-kitting.js";
import { registerEsfUpdateTools } from "../tools/esf-update.js";
import { registerChartTools } from "../tools/chart.js";
import { registerInformationRegisterTools } from "../tools/registers-info.js";
import { registerOperationEntriesTools } from "../tools/operation-entries.js";
import { registerPrintTools } from "../tools/print.js";
import { registerSalePrintTools } from "../tools/print-sale.js";
import { registerTaxInvoicePrintTools } from "../tools/print-tax-invoice.js";
import { registerReconciliationPrintTools } from "../tools/print-reconciliation.js";
import { registerPowerOfAttorneyPrintTools } from "../tools/print-power-of-attorney.js";
import { registerQuickReconciliationTool } from "../tools/quick-reconciliation.js";
import { registerQuickInvoiceTool } from "../tools/quick-invoice.js";
import { registerDocumentPrepareTool } from "../tools/document-prepare.js";
import { registerQuickSaleTool } from "../tools/quick-sale.js";
import { registerTaxInvoiceFromSaleTool } from "../tools/tax-invoice-from-sale.js";
import { META_LIST, registerGatewayTools, registerKnownWriteTool } from "../tools/gateway.js";
import { registerRestGatewayTools } from "../tools/rest-gateway.js";
import { serverVersion as readVersion } from "../version.js";
import { completePreview, readableResult } from "../tools/readable-result.js";
import { unwrapRefs } from "../tools/readable-input.js";
import {
  READ_HINTS,
  WRITE_HINTS,
  DESTRUCTIVE_HINTS,
  fail,
  failProblem,
  guard,
  loggedCall,
  ok,
  withCallWarnings,
} from "../tools/_shared.js";
import { withWriteReads } from "../odata/read-scope.js";

const INSTRUCTIONS =
  "Доступ к данным 1С:Предприятие через OData. По умолчанию только чтение " +
  "(аналитика: дебиторка, остатки, продажи, движение денег; справочники и документы). " +
  "Запись включается отдельно и по умолчанию работает в режиме предпросмотра (dry-run): " +
  "сначала показывайте пользователю, что будет создано/изменено, и выполняйте запись " +
  "только после явного согласия (confirm=true). Счёт, акт или поступление услуг: сначала " +
  "read.document.prepare_document (варианты из базы и вопросы), затем вопросы пользователю, предпросмотр записи и " +
  "согласие. Договор сам подставляется только однозначный (единственный подходящий или основной договор " +
  "контрагента подходящего вида, или единственное совпадение текста); иначе — в том числе когда договоров нужного " +
  "вида нет, а есть другие — варианты (choices, вопрос prepare или ошибка с candidates; новый «Договор б/н» — " +
  "ответ «б/н»): спросите пользователя, какой. " +
  "У инструментов есть параметр database " +
  "(см. read.system.list_databases) и organization (см. read.system.list_organizations). " +
  "Сохраните operationId предпросмотра и передайте его без изменений при подтверждении с прежними аргументами. " +
  "При конфликте, неполной записи или неизвестном исходе остановитесь и проверьте write.operation.status " +
  "с прежним operationId. Не создавайте новую операцию вслепую. " +
  "Ответы — в читаемом виде (TOON, первой строкой «# <что это>»): понятные английские поля, у каждой ссылки " +
  "{guid, name}. Такую ссылку можно передать в любой параметр-ссылку как есть — объектом, guid или названием. " +
  "structuredContent — данные 1С как есть (для кода интеграций); raw=true — текст тоже как есть.";

/**
 * Правки документа, которые нельзя слепо повторять: инструмент перечитывает документ, и повтор
 * добавил бы ещё строку или удалил соседнюю. Как и создание, защищены operationId и журналом.
 */
const EDIT_OPERATION_TOOLS = new Set([
  "write.document.update_document",
  "write.document.update_document_lines",
  // Правка черновика ЭСФ: перечитывает документ и пишет табличные части целиком — тоже через operationId.
  "write.esf.update_draft",
  "write.esf.link_invoice",
  "write.avr.set_basis",
]);

/**
 * Нормализация входа до проверки схемы SDK: синонимы полей и значения в привычном модели виде → канонические
 * аргументы; лишнее — предупреждением, а не отказом (SDK иначе молча выбросил бы незнакомые ключи или отверг вызов).
 */
const INPUT_NORMALIZERS: Readonly<
  Record<
    string,
    (args: Record<string, unknown>) => { args: Record<string, unknown>; warnings: CallWarning[] }
  >
> = {
  [SUPPLIER_INVOICE_TOOL]: normalizeSupplierInvoiceArgs,
};

// Протокол C. Только эти правки раньше подтверждались без идентификатора.
const LEGACY_CONFIRM_TOOLS = new Set([
  "write.document.update_document",
  "write.document.update_document_lines",
  "write.esf.link_invoice",
  "write.avr.set_basis",
]);

// При переходе на схемы РК устаревший аргумент нельзя молча удалить
// перед согласованием. Например, в правке аналитики могли прислать также
// замену состава строк. В таком случае весь запрос требует нового плана.
const EXACT_INPUT = new Set([
  "write.counterparty.create_counterparty",
  "write.counterparty.update_counterparty",
  "write.catalog.create_contract",
  "write.document.update_document_lines",
]);

/** Подсказки клиенту о характере инструмента — по имени (одна точка вместо правок 55 конфигов). */
function annotationsFor(name: string) {
  if (name === "write.document.post_document" || name === "write.entity.mark_for_deletion")
    return DESTRUCTIVE_HINTS;
  if (name.startsWith("read.")) return READ_HINTS;
  return WRITE_HINTS;
}

export interface ServerOptions {
  /**
   * Какие инструменты регистрировать (по умолчанию — все). Незарегистрированный инструмент недоступен и через
   * шлюз meta.call_tool: тот вызывает tools/call того же реестра.
   */
  toolFilter?: ((name: string) => boolean) | undefined;
  restWorkflow?: boolean;
}

/** Создаёт MCP-сервер и регистрирует все инструменты (чтение + гейтованная запись). */
export function createServer(ctx: ServerContext, opts: ServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: "1c-odata-mcp", version: readVersion() },
    { instructions: INSTRUCTIONS },
  );

  // Оборачиваем registerTool, чтобы каждому инструменту проставить аннотации по имени.
  const original = server.registerTool.bind(server) as unknown as (
    name: string,
    config: Record<string, unknown>,
    cb: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>,
  ) => unknown;
  const invalidWrite = new WeakMap<object, string>();
  // Разобранные аргументы → применённые синонимы параметров, отказ unknown_filter и исходные аргументы (для журнала).
  const inputNotes = new WeakMap<
    object,
    { warnings: CallWarning[]; problem?: ProblemError; original?: Record<string, unknown> }
  >();
  const registerTool = (
    name: string,
    config: Record<string, unknown>,
    cb: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>,
  ) => {
    // Имя запоминаем до фильтра: шлюз в командном режиме отличает «не опубликован» от «нет такого инструмента».
    registerKnownWriteTool(name);
    if (opts.toolFilter && !opts.toolFilter(name)) return undefined;
    const execute = cb;
    cb = (args, extra) =>
      guard(name, async () => {
        const run = async () => {
          await preflightTool(ctx, name, args);
          return execute(args, extra);
        };
        if (!name.startsWith("write.")) return run();
        const conn = ctx.db(typeof args.database === "string" && args.database ? args.database : undefined);
        return withWriteReads(conn.client, run);
      });
    const annotatedConfig = {
      ...config,
      annotations: {
        ...annotationsFor(name),
        ...(config.annotations as Record<string, unknown> | undefined),
      },
    };
    // Имя объекта в аргументах («СчетНаОплатуПокупателю», «Документ.Х») — к техническому имени EntitySet до
    // всего остального: префлайта, отпечатка операции записи и самого инструмента.
    const normalized =
      (handler: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>) =>
      async (args: Record<string, unknown>, extra: unknown): Promise<CallToolResult> => {
        if (!DOCUMENT_ENTITY_PARAMS[name] && !ANY_ENTITY_PARAMS[name]) return handler(args, extra);
        let next = args;
        const checked = await guard(name, async () => {
          next = await normalizeToolArgs(name, args, () =>
            ctx.db(typeof args.database === "string" && args.database ? args.database : undefined),
          );
          return ok({});
        });
        return checked.isError ? checked : handler(next, extra);
      };
    // Ответ модели — читаемый вид (TOON, понятные поля, ссылки с названиями); structuredContent — как был.
    const title = typeof config.title === "string" && config.title ? config.title : name;
    const readable =
      (handler: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>) =>
      async (args: Record<string, unknown>, extra: unknown): Promise<CallToolResult> => {
        const invalid = args && invalidWrite.get(args);
        if (invalid) return { ...fail(invalid), structuredContent: { writeAttempted: false } };
        const rejected = args && inputNotes.get(args)?.problem;
        if (rejected) return failProblem(rejected);
        // Запись сама перечитывает всё, что записала, и отдаёт итог в том же ответе.
        if (name.startsWith("write.") && args?.confirm === true)
          return trackWritten(async () =>
            withVerification(
              () => ctx.db(typeof args.database === "string" && args.database ? args.database : undefined),
              await answer(args, await trackWrite(() => handler(args, extra))),
            ),
          );
        return answer(args, await handler(args, extra));
      };
    const answer = async (
      args: Record<string, unknown>,
      handled: CallToolResult,
    ): Promise<CallToolResult> => {
      const result = withCallWarnings(handled);
      const issue = result?.structuredContent?.problem;
      if (!result.isError && name in importEntities && args?.confirm === true && typeof issue === "string")
        return {
          ...result,
          content: [{ type: "text", text: issue }, ...result.content.filter((item) => item.type !== "text")],
        };
      return asReadable(ctx, title, args, result);
    };
    // Журнал вызовов: одна строка на вызов с аргументами, исходом и длительностью (tools/call-log.ts).
    const logged =
      (handler: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>) =>
      (args: Record<string, unknown>, extra: unknown): Promise<CallToolResult> => {
        // Синонимы параметров (validateToolInput) — предупреждениями этого вызова; в журнал — исходные аргументы.
        const note = args ? inputNotes.get(args) : undefined;
        return loggedCall(name, note?.original ?? args, () => {
          for (const w of note?.warnings ?? []) noteCallWarning(w);
          return handler(args, extra);
        });
      };
    const isCreateTool =
      name.startsWith("write.") &&
      (config.outputSchema === createResultSchema || config.outputSchema === createDocumentResultSchema);
    if (!isCreateTool && !EDIT_OPERATION_TOOLS.has(name))
      return original(name, annotatedConfig, logged(readable(normalized(cb))));

    const inputSchema = {
      ...(config.inputSchema as Record<string, unknown>),
      operationId: z
        .string()
        .uuid()
        .optional()
        .describe("UUID из предпросмотра. Передайте его при confirm=true с теми же параметрами."),
    };
    const wrapped = async (args: Record<string, unknown>, extra: unknown): Promise<CallToolResult> => {
      // Протокол C ищет последнюю карточку по аргументам в журнале выбранной базы.
      if (LEGACY_CONFIRM_TOOLS.has(name) && !args.database) args = { ...args, database: ctx.defaultName };
      const operationId = typeof args.operationId === "string" ? args.operationId : undefined;
      if (args.confirm === true && !operationId) {
        if (LEGACY_CONFIRM_TOOLS.has(name)) {
          return guard(name, async () => {
            const conn = ctx.db(typeof args.database === "string" ? args.database : undefined);
            if (conn.behavior.legacyEditConfirm === false)
              return fail("Передайте operationId согласованного предпросмотра.");
            const id = await conn.client.legacyEditId(fingerprintWriteInput(name, args), async () => {
              const preview = await wrapped({ ...args, confirm: false }, extra);
              const token = preview.structuredContent?.operationId;
              if (preview.isError || typeof token !== "string") {
                const detail = preview.content.find((item) => item.type === "text");
                throw new InputError(
                  (detail?.type === "text" ? detail.text + " " : "") +
                    "Получите новый предпросмотр и передайте operationId.",
                );
              }
              return token;
            });
            return wrapped({ ...args, operationId: id }, extra);
          });
        }
        return fail("Сначала выполните dry-run. При confirm=true передайте operationId из его результата.");
      }
      const token = operationId ?? (isCreateTool ? newCreateId() : randomUUID());
      if (isCreateTool && operationId && !args.confirm && operationId[14] !== "8") {
        const known = await guard(name, async () => {
          const conn = ctx.db(typeof args.database === "string" ? args.database : undefined);
          return (await conn.client.operationEntry(operationId))
            ? ok({})
            : ok({
                operationId,
                outcome: "outcome_unknown",
                problem:
                  "Для старого operationId нужен исходный журнал. Сверьте ранее назначенную ссылку до новой записи.",
              });
        });
        if (known.isError) return known;
      }
      const requestHash = fingerprintWriteInput(name, args as Record<string, unknown>);
      // Повтор уже подтверждённой операции: ответ из журнала — до того, как инструмент заново
      // прочитает 1С (иначе правка строк применилась бы к уже изменённому документу).
      // При повторе ЭДВС сам читает документы по основанию и завершает заполнение источника изделия.
      if (args.confirm === true && operationId && name !== "write.warehouse.create_kitting_edvs") {
        let replay: CallToolResult | undefined;
        const checked = await guard(name, async () => {
          const conn = ctx.db(typeof args.database === "string" ? args.database : undefined);
          const settled = await conn.client.operationSettled(
            operationId,
            requestHash,
            name in importEntities,
          );
          if (settled) {
            // Повтор создания документа: та же карточка, что у записи, — если документ читается.
            let card: Record<string, unknown> = {};
            const original = settled.result;
            const importDraft = name === "write.snt.create_import_draft" || name === "write.snt.create_draft";
            if (importDraft && original.НомерСНТ && original.Date && original.СуммаДокумента) {
              card = {
                sntNumber: original.НомерСНТ,
                ...(original.ВалютаКод ? { currency: original.ВалютаКод } : {}),
                date: original.Date,
                total: Number(original.СуммаДокумента),
                ...(original.Posted ? { posted: original.Posted === "true" } : {}),
              };
            } else if (isCreateTool && settled.entitySet.startsWith("Document_")) {
              const ref = String(settled.result["Ref_Key"] ?? "").replace(/[{}]/g, "");
              if (ref) {
                // та же карточка, что после записи: поля — по составу документа (у ЭАВР нет Posted/СуммаДокумента)
                const read = await readDocumentCard(
                  conn,
                  settled.entitySet,
                  ref,
                  name === "write.snt.create_import_draft",
                );
                card = Object.fromEntries(Object.entries(read).filter(([, v]) => v !== undefined));
                if (name === "write.document.create_document") {
                  const entry = await conn.client.operationEntry(operationId);
                  if (
                    entry?.state === "succeeded" &&
                    entry.version === 2 &&
                    entry.derivedRef &&
                    !entry.importKey
                  ) {
                    const command = await conn.client.preparedCommand(entry).catch(() => undefined);
                    if (command) card.verified = confirmedCreation(command);
                  }
                }
              }
            }
            replay = ok({
              ...(isCreateTool
                ? settled.problem
                  ? { created: false, existing: true }
                  : { created: true }
                : { updated: true }),
              replayed: true,
              ...(settled.reconciled ? { reconciled: true, existing: true } : {}),
              note: "Операция с этим operationId уже выполнена; повторный запрос в 1С не отправлялся.",
              database: conn.cfg.name,
              entitySet: settled.entitySet,
              ref: settled.result["Ref_Key"],
              ...(settled.result["Code"] ? { code: settled.result["Code"] } : {}),
              ...(name === "write.snt.create_import_draft" || name === "write.purchase.create_import_receipt"
                ? { currency: "RUB" }
                : {}),
              ...card,
              ...(settled.problem ? { problem: settled.problem, note: settled.problem } : {}),
              ...(settled.recorded ? { recorded: importFactFields(settled.recorded) } : {}),
              ...(importDraft && settled.result.НомерСНТ ? { sntNumber: settled.result.НомерСНТ } : {}),
              operationId,
            });
          }
          return ok({});
        });
        if (checked.isError || checked.structuredContent?.outcome) return checked;
        if (replay) return replay;
      }
      return withWriteOperation(token, requestHash, async () => {
        const invoke = () =>
          guard(name, async () => {
            const conn = ctx.db(typeof args.database === "string" ? args.database : undefined);
            const build = () => completePreview(conn, () => cb({ ...args, confirm: false }, extra));
            if (!args.confirm) return reviewPreview(token, false, build);
            const entry = await conn.client.operationEntry?.(token);
            // После обрыва сначала работает сверка выше. Если объект ещё не найден,
            // перед повторным POST с прежней ссылкой снова проверяем согласие.
            const retry =
              entry?.state === "outcome_unknown" &&
              entry.refKey &&
              !entry.importKey &&
              !entry.review &&
              name !== "write.warehouse.create_kitting_edvs";
            if (entry && (entry.state === "prepared" || canRetryUnsent(entry) || retry)) {
              return confirmPreview(token, build, Boolean(retry));
            }
            return cb(args, extra);
          });
        const result = await (isCreateTool
          ? withPreviewClock(token, invoke)
          : args.confirm
            ? invoke()
            : withEditPreview(!!operationId, invoke));
        if (!result?.structuredContent || typeof result.structuredContent !== "object") return result;
        if (result.structuredContent.ready === false && Array.isArray(result.structuredContent.questions))
          return result;
        const structuredContent = {
          ...result.structuredContent,
          operationId: result.structuredContent.operationId ?? currentWriteOperationId() ?? token,
        };
        if (result.isError) return { ...result, structuredContent };
        const content = result.content.map((item) =>
          item.type === "text" ? { ...item, text: JSON.stringify(structuredContent) } : item,
        );
        return { ...result, content, structuredContent };
      });
    };
    return original(name, { ...annotatedConfig, inputSchema }, logged(readable(normalized(wrapped))));
  };
  // Ссылка из читаемого ответа ({guid, name}) — в любой параметр-ссылку как есть: до проверки по схеме → guid.
  const validate = Reflect.get(server, "validateToolInput") as (
    tool: unknown,
    args: unknown,
    toolName: string,
  ) => Promise<unknown>;
  Reflect.set(server, "validateToolInput", async (tool: unknown, args: unknown, toolName: string) => {
    // Грамматика списков (odata/arg-grammar.ts): синонимы параметров → канонические, неизвестный — unknown_filter.
    const grammar = TOOL_GRAMMARS[toolName] && args && typeof args === "object" && !Array.isArray(args);
    let warnings: CallWarning[] = [];
    const original = args as Record<string, unknown>;
    const prepare =
      args && typeof args === "object" && !Array.isArray(args) ? INPUT_NORMALIZERS[toolName] : undefined;
    if (grammar || prepare) {
      try {
        if (grammar) ({ args, warnings } = applyAliases(toolName, original, schemaKeys(tool)));
        else ({ args, warnings } = prepare!(original));
      } catch (error) {
        if (!(error instanceof ProblemError)) throw error;
        const rejected = {};
        inputNotes.set(rejected, { warnings: [], problem: error, original });
        return rejected;
      }
    }
    try {
      const parsed = await validate.call(server, tool, unwrapRefs(toolName, args), toolName);
      if (prepare && parsed && typeof parsed === "object") inputNotes.set(parsed, { warnings, original });
      if (grammar && parsed && typeof parsed === "object") {
        const problem = unknownParamsProblem(
          toolName,
          args as Record<string, unknown>,
          parsed as Record<string, unknown>,
          schemaKeys(tool),
        );
        inputNotes.set(parsed, { warnings, original, ...(problem ? { problem } : {}) });
      }
      if (
        EXACT_INPUT.has(toolName) &&
        args &&
        typeof args === "object" &&
        parsed &&
        typeof parsed === "object"
      ) {
        // SDK удаляет неизвестные ключи. Служебный флаг формата ответа
        // не относится к реквизитам карточки и не включается в её схему.
        const unknown = Object.keys(args).filter((key) => key !== "raw" && !Object.hasOwn(parsed, key));
        if (unknown.length)
          throw new InputError(
            "Неизвестные параметры " +
              toolName +
              ": " +
              unknown.join(", ") +
              ". Проверьте схему в meta.list_tools. Получите новый предпросмотр.",
          );
      }
      return parsed;
    } catch (error) {
      if (!toolName.startsWith("write.") || (args as { confirm?: unknown } | null)?.confirm !== true)
        throw error;
      // SDK иначе сворачивает ошибку схемы в один текст. Закрытый маркер
      // обрабатывается до нормализации, тело инструмента не вызывается.
      const rejected = {};
      invalidWrite.set(rejected, (error instanceof Error && error.message) || "Неверные параметры записи.");
      return rejected;
    }
  });
  Reflect.set(server, "registerTool", (name: string, config: unknown, cb: unknown) =>
    registerTool(
      name,
      config as Record<string, unknown>,
      cb as (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>,
    ),
  );

  registerMetaTools(server, ctx);
  registerCounterpartyTools(server, ctx);
  registerDocumentTools(server, ctx);
  registerRegisterTools(server, ctx);
  registerAccountCardTools(server, ctx);
  registerCashflowTools(server, ctx);
  registerSalesTools(server, ctx);
  registerOrganizationTools(server, ctx);
  registerAuditTools(server, ctx);
  registerPayrollTools(server, ctx);
  registerPayrollMonthTools(server, ctx);
  registerPayrollWriteTools(server, ctx);
  registerPayrollVacationTools(server, ctx);
  registerPayrollAccrualTool(server, ctx);
  registerSupplierInvoiceTool(server, ctx);
  registerKzRecordTools(server, ctx);
  registerRegulatedReportTools(server, ctx);
  registerEsfAvrTools(server, ctx);
  registerVatNoticeTools(server, ctx);
  registerEsfWriteTools(server, ctx);
  registerEsfCreateTools(server, ctx);
  registerSntCreateTools(server, ctx);
  registerSntImportTools(server, ctx);
  registerImportReceiptTools(server, ctx);
  registerEdvsKitting(server, ctx);
  registerVatNoticeDraftTools(server, ctx);
  registerEsfUpdateTools(server, ctx);
  registerChartTools(server, ctx);
  registerInformationRegisterTools(server, ctx);
  registerOperationEntriesTools(server, ctx);
  registerPrintTools(server, ctx);
  registerSalePrintTools(server, ctx);
  registerTaxInvoicePrintTools(server, ctx);
  registerReconciliationPrintTools(server, ctx);
  registerPowerOfAttorneyPrintTools(server, ctx);
  registerQuickReconciliationTool(server, ctx);
  registerWriteTools(server, ctx);
  registerBankTools(server, ctx);
  registerDocumentWriteTools(server, ctx);
  registerDocumentPrepareTool(server, ctx);
  registerQuickInvoiceTool(server, ctx, opts.restWorkflow);
  registerQuickSaleTool(server, ctx);
  registerTaxInvoiceFromSaleTool(server, ctx);
  registerServicesReceiptTool(server, ctx);
  registerPoaKittingTools(server, ctx);
  // Шлюз REST /v1 (DECISIONS #2): onec.request / onec.schema — через общую обёртку (журнал, единый формат ошибки).
  registerRestGatewayTools(server, ctx, (name, config, cb) => registerTool(name, config, cb));
  // Шлюз — последним и в обход обёртки (без префлайта базы): целевой вызов идёт через tools/call целиком.
  if (!opts.toolFilter || opts.toolFilter(META_LIST))
    registerGatewayTools(server, original, readVersion(), ctx.shared);

  return server;
}

/** Параметры инструмента — ключи его входной схемы (zod-объект, зарегистрированный в SDK). */
function schemaKeys(tool: unknown): ReadonlySet<string> {
  const schema = (tool as { inputSchema?: unknown } | undefined)?.inputSchema as
    { shape?: Record<string, unknown>; _zod?: { def?: { shape?: Record<string, unknown> } } } | undefined;
  const shape = schema?.shape ?? schema?._zod?.def?.shape ?? {};
  return new Set(Object.keys(shape));
}

/**
 * Текст ответа — читаемый вид, если инструмент отдал данные JSON-ом (текст = structuredContent). Свой текст
 * (get_document — уже читаемый, печать, справки) и ошибки — как есть. Сбой оформления — исходный ответ.
 */
async function asReadable(
  ctx: ServerContext,
  title: string,
  args: Record<string, unknown>,
  result: CallToolResult,
): Promise<CallToolResult> {
  const data = result?.structuredContent;
  if (result?.isError || !data || typeof data !== "object" || args.raw === true) return result;
  const idx = result.content.findIndex((c) => c.type === "text");
  const item = result.content[idx];
  if (!item || item.type !== "text" || item.text !== JSON.stringify(data)) return result;
  try {
    let conn;
    try {
      conn = ctx.db(typeof args.database === "string" && args.database ? args.database : undefined);
    } catch {
      conn = undefined;
    }
    const { text } = await readableResult(conn, title, data);
    const content = [...result.content];
    content[idx] = { ...item, text };
    return { ...result, content };
  } catch {
    return result;
  }
}
