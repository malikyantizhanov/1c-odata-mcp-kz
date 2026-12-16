import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { PREPARE_LIMIT, PREPARE_TOOL, prepareDocumentDraft } from "../core/prepare/index.js";
import { documentPreparationSchema } from "../schemas/output.js";
import { databaseField, dateField, guard, ok } from "./_shared.js";

/**
 * read.document.prepare_document — подготовить документ по запросу бухгалтера: обязательные поля, варианты из базы
 * на каждое поле-ссылку и следующий шаг. Только читает (read.*: без журнала операций и operationId; запись внутри
 * вызова запрещена клиентом — odata/read-only-scope.ts). Ядро — src/core/prepare (тот же объект отдаст REST).
 */

const ref = z
  .union([
    z.string(),
    z.number(),
    z
      .object({ guid: z.string().optional(), name: z.string().optional(), code: z.string().optional() })
      .passthrough(),
  ])
  .optional();

export const prepareDocumentInput = {
  database: databaseField,
  organization: z
    .string()
    .optional()
    .describe("Организация: guid, БИН/ИИН или название; не указана — единственная в базе"),
  documentType: z
    .string()
    .min(1)
    .describe(
      "Вид: invoice (счёт на оплату покупателю) | services_sale (акт, реализация услуг) | services_receipt " +
        "(поступление услуг); можно имя 1С (СчетНаОплатуПокупателю, Document_РеализацияТоваровУслуг) или словами " +
        "(«счёт на оплату», «акт», «поступление услуг»)",
    ),
  date: dateField("Дата документа; по умолчанию сегодня (Алматы)").optional(),
  draft: z
    .object({
      counterparty: ref.describe("Покупатель / поставщик: guid, БИН/ИИН, название (как сказал бухгалтер)"),
      contract: ref.describe(
        "Договор: guid, номер или название («б/н»); не указан — единственный подходящий или основной договор, " +
          "иначе вопрос с вариантами; «б/н» при договорах покупателя только другого вида — новый «Договор б/н»",
      ),
      currency: ref.describe("Валюта: 398, KZT, USD; не указана — из договора, иначе тенге"),
      bank_account: ref.describe("Банковский счёт организации (счёт на оплату): номер, название или guid"),
      knp: z.string().optional().describe("КНП (счёт на оплату)"),
      incoming_number: z.string().optional().describe("Входящий номер (поступление)"),
      incoming_date: z.string().optional().describe("Входящая дата YYYY-MM-DD (поступление)"),
      services: z
        .array(
          z
            .object({
              nomenclature: ref.describe("Услуга: guid, код или название (как сказал бухгалтер)"),
              description: z.string().optional().describe("Содержание строки"),
              quantity: z.number().optional().describe("Количество, по умолчанию 1"),
              price: z.number().optional().describe("Цена за единицу"),
              sum: z.number().optional().describe("Сумма строки (если цены нет)"),
              vat_rate: ref.describe("Ставка НДС: «16%», «без НДС» (для плательщика НДС)"),
              cost_article: ref.describe("Статья затрат (поступление): название, код или guid"),
            })
            .passthrough(),
        )
        .max(20)
        .optional()
        .describe("Строки услуг (до 20)"),
    })
    .passthrough()
    .describe(
      "Черновик в понятных полях, как у write.document.create_document: шапка + services[]. Ссылка — guid, {guid}, " +
        "{name}, название; у контрагента — и БИН/ИИН. Можно и реквизитами 1С (Контрагент_Key).",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(PREPARE_LIMIT.max)
    .default(PREPARE_LIMIT.default)
    .describe(
      `Сколько вариантов на поле (по умолчанию ${PREPARE_LIMIT.default}, не больше ${PREPARE_LIMIT.max})`,
    ),
};

export function registerDocumentPrepareTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    PREPARE_TOOL,
    {
      title: "Подготовить документ",
      description:
        "Вызывайте ПЕРЕД созданием счёта на оплату, акта (реализации услуг) или поступления услуг: по виду документа " +
        "и черновику из запроса бухгалтера возвращает обязательные поля, 5–10 вариантов из базы на каждое " +
        "поле-ссылку (контрагент, договор, услуга, статья затрат) и следующий шаг. Ничего не пишет и не создаёт. " +
        "Шапка — fields, строки — таблица lines (статус, guid и название услуги, количество, цена; примечание — " +
        "у не найденных и повторов); варианты строки — candidates['services[i].nomenclature']. " +
        "Статусы полей: found — найдено точно; probable — подставлено ближайшее, но спросите бухгалтера; choose — " +
        "несколько вариантов, спросите (договор: несколько подходящих без основного, под текст несколько договоров " +
        "любого вида или текст не найден — сам не выбирается; договоров «С покупателем» нет, а есть другие — они " +
        "(основной — main) или новый «Договор б/н», ответ «б/н»); not_found — нет в базе; blocked — ждёт другого " +
        "поля; default — по умолчанию; will_create — создаст инструмент записи (договор «б/н»; при других договорах " +
        "покупателя write_with передаёт contract «б/н»); missing — не хватает данных. next_step: ask_user — " +
        "задайте вопросы из questions; create_missing — предложите создать недостающее из actions; write_preview — " +
        "вызовите write_with.tool с write_with.args (confirm=false). Действие из actions — вызов tool с args как есть " +
        "(create_nomenclature, create_counterparty, create_contract); line — строка lines, для которой заводится " +
        "услуга; note — что важно для этого действия. Порядок согласия один на все действия — consent: только через " +
        "предпросмотр и явное «да» бухгалтера; после создания вызовите prepare_document снова. Не найденные услуги — " +
        "один вопрос (field services), их названия — в args.name действий. Суммы и НДС не считает — их покажет " +
        "предпросмотр записи.",
      inputSchema: prepareDocumentInput,
      outputSchema: documentPreparationSchema,
    },
    (a) =>
      guard(PREPARE_TOOL, async () => {
        const conn = ctx.db(a.database);
        return ok(
          await prepareDocumentDraft(conn, {
            documentType: a.documentType,
            draft: a.draft as Record<string, unknown>,
            organization: a.organization,
            date: a.date,
            limit: a.limit,
          }),
        );
      }),
  );
}
