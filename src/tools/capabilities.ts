import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError, ProblemError } from "../errors.js";
import { FUZZY_THRESHOLD, nameSimilarity } from "../odata/resource-names.js";
import { guard, ok, databaseField } from "./_shared.js";
import { isKazakhstan, KZ_DOCUMENT_TOOLS, KZ_DOCUMENTS, KZ_WRITE_TOOLS } from "./write-kz.js";
import { KZ_FLOW, KZ_RATES_2026, KZ_SOURCES, kzGuide } from "./kz-flow.js";
import { KZ_PAYROLL_GUIDE } from "./payroll-guide.js";
import { KZ_ESF_GUIDE } from "./esf-guide.js";
import { writeStatusBlock } from "../write-status.js";
import { versionInfo } from "../version.js";

const unsupportedProfile =
  "По метаданным не удалось подтвердить конфигурацию 1С:Бухгалтерия для Казахстана. Проверьте подключение и публикацию Типового плана счетов или реквизита БИН/ИИН контрагентов.";
const kzWriteReason =
  "Доступные операции записи перечислены в read.system.capabilities → kazakhstanWrites. Виды документов и реквизиты — read.system.kz_document_guide.";

/** Подсказка о подходящем документе РК при ошибке в названии. */
const KZ_DOCUMENT_ALTERNATIVES: ReadonlyArray<[RegExp, string]> = [
  [
    /Акт(Об)?Оказани|ОказаниеУслуг|АктВыполненныхРабот|РеализацияУслуг|Отгрузк/,
    "Реализация услуг (акт, оказание услуг) в базе РК — write.sales.quick_sale (одним вызовом: план → confirm, " +
      "по счёту на оплату или buyer + lines) или write.document.create_document с Document_РеализацияТоваровУслуг " +
      "(табличная часть «Услуги»). ЭАВР по реализации — write.avr.create_draft.",
  ],
  [
    /СчетНаОплату(Покупателю)?$|СчетПокупателю/,
    "Счёт на оплату покупателю — write.sales.quick_invoice (одним вызовом).",
  ],
  [
    /Поступлени.*(Услуг|Товар)|Покупк|Закупк|АктПоставщика|ПриобретениеУслуг/,
    "Поступление услуг — write.purchase.create_services_receipt; товаров — write.document.create_document с " +
      "Document_ПоступлениеТоваровУслуг.",
  ],
  [
    /ПлатежноеПоручениеИсходящее|ОплатаПоставщику/,
    "Оплата с расчётного счёта — Document_ПлатежноеПоручениеИсходящее (или ПлатежныйОрдерСписаниеДенежныхСредств).",
  ],
  [
    /ПлатежноеПоручениеВходящее|ОплатаОтПокупателя/,
    "Поступление на расчётный счёт — Document_ПлатежноеПоручениеВходящее (или ПлатежныйОрдерПоступлениеДенежныхСредств).",
  ],
  [/АктСверки|Сверк/, "Акт сверки — write.counterparty.quick_reconciliation (одним вызовом, с PDF)."],
  [
    /ЭСФ|ЭлектронныйСчетФактура/,
    "ЭСФ — write.esf.create_draft (черновик по счёту-фактуре выданному или реализации).",
  ],
  [
    /СНТ|Сопроводительн/,
    "СНТ по реализации — write.snt.create_draft. Ввоз из РФ по поступлению «Импорт» — write.snt.create_import_draft (масса брутто по строкам). По ТОРГ-12 — write.purchase.create_import_receipt.",
  ],
  [/Доверенност/, "Доверенность — write.document.create_power_of_attorney."],
  [/Комплектаци/, "Комплектация — write.warehouse.create_kitting."],
];

/** Части имени документа (по заглавным буквам) — для подбора похожих из списка доступных. */
const nameParts = (set: string): string[] =>
  (set.replace(/^Document_/, "").match(/[А-ЯЁA-Z][а-яёa-z]*/g) ?? []).map((w) => w.toLowerCase().slice(0, 5));

/** Доступные документы, похожие по имени (общие части названия), — вместо полного списка из 70 строк. */
export function similarKzDocuments(entitySet: string, limit = 5): string[] {
  const want = new Set(nameParts(entitySet).filter((w) => w.length >= 4));
  return KZ_DOCUMENTS.map((d) => ({ d, n: nameParts(d).filter((w) => want.has(w)).length }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, limit)
    .map((x) => x.d);
}

export const kzDocumentReason = (entitySet: unknown): string => {
  const set = String(entitySet);
  const alt = KZ_DOCUMENT_ALTERNATIVES.find(([re]) => re.test(set.replace(/^Document_/, "")))?.[1];
  const similar = similarKzDocuments(set);
  return (
    `Документ ${set} в казахстанской базе этим инструментом не пишется.` +
    (alt ? ` ${alt}` : "") +
    (similar.length ? ` Похожие доступные документы: ${similar.join(", ")}.` : "") +
    // Подсказать нечего — тогда полный список: агенту надо из чего-то выбрать.
    (alt || similar.length
      ? ` Полный список (${KZ_DOCUMENTS.length}) — read.system.capabilities → kazakhstanDocuments, схемы проводок — read.system.kz_document_guide.`
      : ` Доступны: ${KZ_DOCUMENTS.join(", ")}.`)
  );
};
const kzDocumentsUsage = [
  "Счёт на оплату, акт (реализация услуг) и поступление услуг — сначала read.document.prepare_document: по черновику из запроса он вернёт обязательные поля, варианты из базы, вопросы бухгалтеру и готовые аргументы инструмента записи (write_with); ничего не пишет. Порядок: prepare → вопросы бухгалтеру → предпросмотр записи → согласие → confirm=true.",
  "Акт сверки с контрагентом — write.counterparty.quick_reconciliation одним вызовом: сам считает сальдо, документы и обороты по регистру (как «Заполнить» в 1С), план → confirm=true → акт без проведения и PDF. Не собирайте акт вручную через create_document.",
  "Счёт на оплату поставщика (входящий) — write.purchase.create_supplier_invoice одним вызовом: поставщик, договор, номенклатура, ставки НДС, валюта и счёт организации ищутся в базе сами, строки товаров и услуг — вместе (lines), суммы и НДС считаются; предпросмотр → confirm=true → документ без проведения. Не пишите его через create_document.",
  "Документы флоу пишутся write.document.create_document / update_document и проводятся write.document.post_document; схема проводок, нормы НК и особенности каждого — read.system.kz_document_guide. Суммы, ставки и вычеты задаёте сами — 1С при записи через OData их не пересчитывает и счета учёта по умолчанию не подставляет: передавайте sampleRef — проведённый документ того же вида, сделанный в 1С; из него берутся только счета, субконто и виды операций НДС.",
  "ЭДВС по комплектации создаётся черновиком через write.warehouse.create_kitting_edvs. Проведение выполняет бухгалтер в 1С.",
  "Порядок для документов с проведением через MCP: create_document без confirm (dry-run) → прочитать notes → confirm=true с operationId → post_document → проверить posted, проводки и warnings в ответе → при необходимости read.accounting.get_account_turnover по счетам.",
  "Поля: read.schema.describe_entity по документу и по '<Документ>_<ТабличнаяЧасть>'. Образец — документ того же вида, рассчитанный самой 1С по тому же сотруднику (read.document.get_document); сверяйте с ним суммы и строки, а не только с похожими документами.",
  "Перед начислением проверьте месяц (read.payroll.get_accruals): если начисление уже есть, оклад повторно не начисляйте. Документы, помеченные на удаление, не используйте и пометку с них не снимайте — создавайте новые.",
  "Сначала определите режим сотрудника за месяц. Есть проведённый Document_РасчетЕдиногоПлатежа (единый платёж, ЕП) — ИПН, ОПВ, ВОСМС, СО, ООСМС и ОПВР уже в нём (таблица ИсчисленныйЕП): РасчетУдержаний и РасчетСНиСО не делайте, к выплате = начислено − часть ЕП работника (ОПВ+ВОСМС+ИПН из ИсчисленныйЕП). Иначе — классический расчёт.",
  "ИПН в классическом расчёте: базовый вычет — только если у сотрудника есть заявление на вычет; иначе базу уменьшают лишь ОПВ и ВОСМС. Как считала 1С раньше — видно в прошлых РасчетУдержанийРаботниковОрганизаций (ИсчисленныйИПН, ВычетыИПН).",
  "Начисление, расчёт удержаний и расчёт СН и СО проводок по счетам не делают — «0 проводок» после их проведения норма. Проводки делает ОтражениеЗарплатыВРеглУчете, и в нём должно быть всё: начисление Дт <счёт затрат> Кт 3350; удержания Дт 3350 Кт 3120 (ИПН), 3220 (ОПВ), 3212 (ВОСМС); взносы работодателя Дт <счёт затрат> Кт 3211 (СО), 3250 (ОПВР), 3213 (ООСМС). При ЕП вместо них: Дт 3350 Кт 3231 — часть работника, Дт <счёт затрат> Кт 3231 — часть работодателя (СО+ООСМС+ОПВР), статья затрат «Единый платеж (за счет работодателя)», вид расчёта и субконто Кт1 — «Единый платеж» из НалогиСборыОтчисления. Строки (субконто, ВидРасчета) копируйте с отражения, собранного 1С.",
  "Платёжные поручения (входящее и исходящее) 1С проводит только при Оплачено=true и ДатаВыписки — это факт движения по выписке банка; ставьте только по факту и с согласия пользователя. Post с Оплачено=false отвечает 200, но не проводит. КНП/КБК налогов и взносов проверяются в notes.",
  "После выплаты сальдо 3350 по сотруднику за месяц должно быть 0 (read.accounting.get_account_turnover account=3350 byAnalytics=true). Способ выплаты — как просил пользователь: просили платёжку — Document_ПлатежноеПоручениеИсходящее, наличные (РКО) — только с его согласия.",
].join(" ");

export function profileWriteStatus(ctx: ServerContext, conn: Connection, kz: boolean) {
  const status = writeStatusBlock(conn.behavior ?? ctx.behavior, conn.cfg, ctx.shared);
  if (kz) return status;
  return {
    ...status,
    writeStatus: "disabled" as const,
    reason: "unsupported_profile",
    message: unsupportedProfile,
    ...(ctx.shared ? { sharedWriteTools: [] } : {}),
  };
}

export async function capabilities(ctx: ServerContext, database?: string) {
  const conn = ctx.db(database);
  const kz = await isKazakhstan(conn);
  const write = profileWriteStatus(ctx, conn, kz);
  return {
    database: conn.cfg.name,
    profile: kz ? "kazakhstan" : "unsupported",
    write,
    blockedReads: [] as string[],
    writePolicy: kz ? "kazakhstan-limited" : "disabled",
    ...(kz
      ? {
          kazakhstanWrites: [...KZ_WRITE_TOOLS],
          kazakhstanDocuments: [...KZ_DOCUMENTS],
          kazakhstanDocumentsUsage: kzDocumentsUsage,
        }
      : {}),
    reasons: kz ? { write: kzWriteReason } : { accounting: unsupportedProfile, write: unsupportedProfile },
    usage: {
      organization:
        "database выбирает подключение; organization — юридическое лицо внутри выбранной базы. Не подменяйте одно другим.",
      period:
        "Периоды задавайте явными датами. Нулевой результат относится только к выбранному периоду/фильтру.",
      pages:
        "Если truncated=true, результат неполный; используйте nextOffset при наличии либо уточняйте фильтр.",
      references:
        "Ref_Key берите из результата чтения; не придумывайте GUID. Нет примера документа — не означает отсутствие инструмента.",
    },
    ...(kz
      ? {
          kazakhstanAccounts:
            "Задолженность — по Типовому плану счетов: get_debtors (1210 покупатели), get_account_turnover account=3310 (поставщики), 31 (налоги), 32 (соцплатежи). Кредитовое сальдо на конец по 31/32/3310 — наш долг, дебетовое — переплата или аванс. Указывайте дату или период, на который получено сальдо. Для ответа по конкретным сотрудникам, контрагентам или налогам и при «красном» сальдо передавайте byAnalytics=true: итог может скрывать долг одному и переплату другому.",
        }
      : {}),
  };
}

/**
 * Отказ «этот документ инструментом не пишется» в едином формате: текст прежний (kzDocumentReason); если имя — опечатка
 * доступного документа (похожесть ≥ 0,9), code resource_unknown и suggestion — на записи сами не исправляем (§5 плана).
 */
export function kzDocumentProblem(entitySet: unknown): ProblemError {
  const set = String(entitySet);
  const near = KZ_DOCUMENTS.map((d) => ({ d, s: nameSimilarity(set, d) }))
    .filter((x) => x.s >= FUZZY_THRESHOLD)
    .sort((a, b) => b.s - a.s)[0]?.d;
  const similar = similarKzDocuments(set);
  return new ProblemError({
    code: near ? "resource_unknown" : "document_not_supported",
    what: kzDocumentReason(set),
    param: "entitySet",
    ...(near ? { suggestion: near } : {}),
    ...(similar.length ? { allowedValues: similar } : {}),
    useTool: "read.system.capabilities",
    status: near ? 404 : 422,
  });
}

/** Без подтверждённого профиля доступны диагностика и сверка прежней операции. */
export async function preflightTool(ctx: ServerContext, name: string, args: Record<string, unknown>) {
  if (
    name === "read.system.list_databases" ||
    name === "read.system.kz_document_guide" ||
    name.startsWith("read.schema.") ||
    name === "read.system.health_check" ||
    name === "read.system.capabilities" ||
    name === "write.operation.status" ||
    // Шлюз REST: маршрутизатор сам отвечает 424/404 по реестру; инструменты, которые он вызывает, проходят префлайт.
    name.startsWith("onec.")
  )
    return;
  if (
    args.entitySet === "Document_ЭлектронныйДокументВС" &&
    (name === "write.document.create_document" || name === "write.document.copy_document")
  )
    throw new InputError(
      "Для ЭДВС используйте read.warehouse.prepare_kitting_edvs и write.warehouse.create_kitting_edvs. Они проверяют основание и заполняют источник изделия.",
    );
  const conn = ctx.db(typeof args.database === "string" && args.database ? args.database : undefined);
  if (!(await isKazakhstan(conn))) throw new InputError(unsupportedProfile);
  if (name.startsWith("write.") && !(KZ_WRITE_TOOLS as readonly string[]).includes(name))
    throw new InputError(kzWriteReason);
  if (
    (KZ_DOCUMENT_TOOLS as readonly string[]).includes(name) &&
    !KZ_DOCUMENTS.includes(String(args.entitySet))
  )
    throw kzDocumentProblem(args.entitySet);
  if (name === "write.entity.update_entity") kzUpdateEntityCheck(args);
}

/** update_entity в казахстанской базе: справочники и документы флоу; Posted и DeletionMark — только своими инструментами. */
export function kzUpdateEntityCheck(args: Record<string, unknown>) {
  const set = String(args.entitySet ?? "");
  const fields = args.fields && typeof args.fields === "object" ? Object.keys(args.fields as object) : [];
  if (fields.includes("Posted"))
    throw new InputError(
      "Posted не меняют правкой полей: проведение — write.document.post_document (1С сама проверит документ).",
    );
  if (fields.includes("DeletionMark"))
    throw new InputError("Пометка на удаление — write.entity.mark_for_deletion.");
  if (set.startsWith("Document_") && !KZ_DOCUMENTS.includes(set)) throw kzDocumentProblem(set);
  if (!set.startsWith("Document_") && !set.startsWith("Catalog_"))
    throw new InputError(
      "В казахстанской базе update_entity меняет только справочники (Catalog_*) и документы флоу (Document_*).",
    );
}

export const writeStatusSchema = z
  .object({
    writeStatus: z.enum(["enabled", "disabled"]),
    reason: z.string().optional(),
    message: z.string(),
    mode: z.enum(["local", "shared"]),
    sharedWriteTools: z.array(z.string()).optional(),
  })
  .passthrough();

export const serverVersionSchema = z
  .object({
    running: z.string(),
    latest: z.string().optional(),
    updateAvailable: z.boolean().optional(),
    hint: z.string(),
  })
  .passthrough();

export function registerCapabilities(server: McpServer, ctx: ServerContext) {
  server.registerTool(
    "read.system.capabilities",
    {
      title: "Доступные возможности и ограничения 1С",
      description:
        "Проверяет поддержку 1С:Бухгалтерии для Казахстана. При profile=unsupported проверьте публикацию. При profile=kazakhstan используйте разрешённые операции из kazakhstanWrites. Блок write — можно ли писать в эту базу и, если нет, почему и кто включает запись (READ_ONLY, writable в файле баз или env, командное подключение); передайте его message бухгалтеру как есть. Блок server — запущенная версия и подсказка, если вышла новая (перезапустить подключение 1С).",
      inputSchema: { database: databaseField },
      outputSchema: z
        .object({
          database: z.string(),
          profile: z.string(),
          blockedReads: z.array(z.string()),
          writePolicy: z.string(),
          write: writeStatusSchema,
          server: serverVersionSchema,
        })
        .passthrough(),
    },
    ({ database }) =>
      guard("read.system.capabilities", async () => {
        const [cap, server] = await Promise.all([capabilities(ctx, database), versionInfo()]);
        return ok({ ...cap, server });
      }),
  );

  server.registerTool(
    "read.system.kz_document_guide",
    {
      title: "Справочник флоу бухгалтера (Казахстан): документы, проводки, нормы НК",
      description:
        "Для казахстанской базы: какие документы пишет MCP (create_document/update_document/post_document), типовая схема проводок по Типовому плану счетов, нормы Налогового кодекса РК 2026 со ссылками, особенности заполнения через OData, сценарий ЭСФ (esf: номер, реквизиты сторон, правка черновика), сценарий зарплаты за месяц (payroll: 1С считает, MCP проверяет месяц, ведомость и перечисления в фонды) и ставки 2026 (МРП, МЗП, НДС, ИПН, ОПВ, ОПВР, СО, ОСМС, СН, ЕП, КПН, 910), КНП и КБК. Фильтр — entitySet или block (продажи, закупки, деньги, зарплата, кадры, склад, ОС и НМА, подотчёт, расчёты, закрытие месяца, налоги, импорт). Ничего не читает из 1С.",
      inputSchema: {
        entitySet: z
          .string()
          .optional()
          .describe("Документ, напр. Document_РеализацияТоваровУслуг (префикс Document_ можно опустить)"),
        block: z.string().optional().describe("Блок флоу, напр. «деньги»"),
        withRates: z.boolean().default(true).describe("Добавить ставки 2026, КНП и КБК"),
      },
    },
    ({ entitySet, block, withRates }) =>
      guard("read.system.kz_document_guide", async () => {
        const esfOnly = !!entitySet && /^(Document_)?ЭСФ$/.test(entitySet);
        const withEsf = esfOnly || (!entitySet && (!block || block === KZ_ESF_GUIDE.block));
        const withPayroll = !esfOnly && !entitySet && (!block || block === KZ_PAYROLL_GUIDE.block);
        return ok({
          documents: esfOnly
            ? []
            : kzGuide({ ...(entitySet ? { entitySet } : {}), ...(block ? { block } : {}) }),
          ...(withEsf ? { esf: KZ_ESF_GUIDE } : {}),
          ...(withPayroll ? { payroll: KZ_PAYROLL_GUIDE } : {}),
          ...(withRates !== false ? { rates2026: KZ_RATES_2026, sources: KZ_SOURCES } : {}),
          blocks: [...new Set(KZ_FLOW.map((d) => d.block))],
          note: "Схемы — типовые для 1С:Бухгалтерии для Казахстана (Типовой план счетов). Фактические проводки смотрите в ответе post_document и read.accounting.get_document_postings: post_document сам сверяет их с ожидаемыми и пишет warnings.",
        });
      }),
  );
}
