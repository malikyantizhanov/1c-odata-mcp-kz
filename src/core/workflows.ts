import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import type { CallWarning } from "../tools/call-log.js";
import { QUICK_INVOICE_TOOL, quickInvoiceInput } from "../tools/quick-invoice.js";
import { QUICK_RECONCILIATION_TOOL, quickReconciliationInput } from "../tools/quick-reconciliation.js";
import { QUICK_SALE_TOOL, quickSaleInput } from "../tools/quick-sale.js";
import { SERVICES_RECEIPT_TOOL, servicesReceiptInput } from "../tools/services-receipt.js";
import type { ToolCallPlan, WriteResult, WriteStep } from "./engine.js";
import { getResource, resourcePath } from "./registry/index.js";
import { toolProblem } from "./reports.js";

/**
 * Сценарии `/v1/workflows/*` (PLAN2 PR 3–4): REST не переписывает проверенные MCP-инструменты, а вызывает их. Предпросмотр
 * инструмента (confirm=false) становится операцией REST вида `tool`; confirm токеном бэкенда вызывает тот же инструмент
 * с теми же аргументами, `confirm: true` и его operationId — сверку карточки и payload, групповую запись, квитанцию и
 * повтор без дубля делает журнал инструмента. Здесь — описание сценариев и разбор ответа инструмента в одном месте:
 * поля тела, запрещённые поля, карточка, «нужны уточнения», результат и ссылки на печать.
 *
 * Не хватает данных (варианты покупателя, номенклатуры, договора) — `needs_input` без операции (DECISIONS2 #5).
 * batchKey — 422 (DECISIONS2 #6). Суммы и НДС строк инструмент считает как форма 1С — в карточке пометка (DECISIONS2 #4).
 */

export interface WorkflowDef {
  /** Ресурс реестра (`quick-invoice`). */
  resource: string;
  /** Пишущий MCP-инструмент сценария. */
  tool: string;
  /** Что создаёт сценарий — для заголовка карточки. */
  title: string;
  /** Документ-результат: Location, печать. */
  target: string;
  /** Входная схема инструмента (zod) — она же схема тела REST без запрещённых полей. */
  input: z.ZodRawShape;
  /** Поле организации у инструмента: из X-Organization, если в теле его нет (DECISIONS #7). */
  organizationArg?: string;
  /** Поля, которыми управляет сервер или которые вне объёма REST: 422 unknown_field с причиной. */
  forbidden: Readonly<Record<string, string>>;
  /**
   * Организацию задаёт не тело и не X-Organization, а данные 1С (основание): причина — в пометки карточки, коннектор
   * организацию не разрешает и инструменту не передаёт. undefined — организация как обычно (DECISIONS #7).
   */
  organizationFrom?: (args: Record<string, unknown>) => string | undefined;
  /** Шаг групповой записи инструмента (contract, nomenclature:0, invoice) → ресурс REST. */
  stepResource: (step: string) => string | undefined;
  /**
   * Имя единственного шага у инструмента без групповой записи (общая обёртка server.ts: один документ, ссылка —
   * в записи журнала самой операции).
   */
  singleStep?: string;
  /** Заголовок шага, если инструмент описывает создаваемое не списком (willCreate — строка или имя набора). */
  createTitle?: string;
  /**
   * Ключ документа-результата в ответе инструмента ({ref, number, date, total, posted}); не задан — те же поля
   * в корне ответа (общая обёртка server.ts).
   */
  resultKey?: string;
  /** Печатные формы результата (GET …/{id}/print/{form}); PDF в ответ не встраивается. Пусто — печати нет. */
  printForms: readonly string[];
  /** Формы для конкретного документа (по составу); не задано — все printForms. */
  printFor?: (doc: Record<string, unknown>) => readonly string[];
  /** Что инструмент считает возможным дублем (possibleDuplicates) — для предупреждения карточки. */
  duplicateRule: string;
  /** Пометки карточки (всегда). */
  notes: readonly string[];
}

/** Поля, которыми в REST управляет сервер (у всех сценариев). */
const SERVER_FIELDS: Readonly<Record<string, string>> = {
  confirm:
    "подтверждение — только POST /v1/operations/{operationId}/confirm с токеном бэкенда (X-Confirm-Token), не поле тела",
  operationId: "operationId назначает сервер в предпросмотре",
  database: "база задаётся подключением (X-OneC-Connection), не телом",
  outputDir: "пути на сервере через REST не задаются; PDF — GET …/{id}/print/{form}",
  batchKey:
    "пакеты (batchKey, X-Batch-Key) через REST не поддерживаются (DECISIONS2 #6): каждый документ — отдельный запрос и отдельное согласие",
};

/** НДС строки инструмент считает по ставке (как форма 1С): коннектор его не пересчитывает — пометка (DECISIONS2 #4). */
export const VAT_NOTE = "НДС строки рассчитан по ставке так же, как в форме 1С — проверьте.";

export const WORKFLOWS: readonly WorkflowDef[] = [
  {
    resource: "quick-invoice",
    tool: QUICK_INVOICE_TOOL,
    title: "Счёт на оплату покупателю",
    target: "customer-invoices",
    input: quickInvoiceInput,
    organizationArg: "organization",
    forbidden: SERVER_FIELDS,
    stepResource: (step) =>
      step === "contract"
        ? "contracts"
        : step.startsWith("nomenclature")
          ? "items"
          : step === "invoice"
            ? "customer-invoices"
            : undefined,
    resultKey: "invoice",
    printForms: ["invoice"],
    duplicateRule: "счёт того же покупателя на ту же дату и сумму",
    notes: [VAT_NOTE, "Счёт создаётся без проведения (счёт на оплату проводок не делает)."],
  },
  {
    // PLAN2 PR 4. С basis — «на основании» счёта (как в 1С), без — buyer + lines, как quick-invoice. Счёт-основание
    // инструмент только читает: не проводит и не меняет.
    resource: "quick-sale",
    tool: QUICK_SALE_TOOL,
    title: "Реализация товаров и услуг",
    target: "sales",
    input: quickSaleInput,
    organizationArg: "organization",
    organizationFrom: (args) =>
      typeof args.basis === "string" && args.basis.trim()
        ? "Организация — из счёта-основания (как «на основании» в 1С): поле organization и X-Organization не применяются."
        : undefined,
    forbidden: SERVER_FIELDS,
    stepResource: (step) =>
      step === "contract"
        ? "contracts"
        : step.startsWith("nomenclature")
          ? "items"
          : step === "sale"
            ? "sales"
            : undefined,
    resultKey: "sale",
    printForms: ["service-act", "invoice-waybill"],
    // Р-1 — услуги, З-2 — товары (как print_sale): «ПродажаКомиссия» — обе формы.
    printFor: (doc) =>
      doc.operationKind === "Услуги"
        ? ["service-act"]
        : doc.operationKind === "Товары"
          ? ["invoice-waybill"]
          : ["service-act", "invoice-waybill"],
    duplicateRule:
      "реализация на основании того же счёта или того же покупателя за тот же день на ту же сумму",
    notes: [
      VAT_NOTE,
      "Реализация создаётся без проведения; провести — POST /v1/documents/sales/{id}/actions/post (отдельное согласие).",
    ],
  },
  {
    // PLAN2 PR 4. Сальдо, строки и обороты — из регистра бухгалтерии 1С (как «Заполнить» акта): коннектор ничего
    // не начисляет и не пересчитывает.
    resource: "reconciliation",
    tool: QUICK_RECONCILIATION_TOOL,
    title: "Акт сверки взаиморасчётов",
    target: "reconciliation-acts",
    input: quickReconciliationInput,
    organizationArg: "organization",
    forbidden: SERVER_FIELDS,
    stepResource: (step) => (step === "act" ? "reconciliation-acts" : undefined),
    createTitle: "Акт сверки (без проведения)",
    resultKey: "act",
    printForms: ["reconciliation"],
    duplicateRule: "акт с тем же контрагентом и концом периода",
    notes: [
      "Сальдо, строки и обороты взяты из регистра бухгалтерии 1С на момент предпросмотра (как «Заполнить» в форме акта); коннектор ничего не начисляет.",
      "Акт создаётся без проведения (проведение акта сверки не меняет учёт).",
    ],
  },
  {
    // PLAN2 PR 4. Общая обёртка server.ts: один документ, журнал операции — у обёртки. Суммы, ставку и НДС строк
    // присылает клиент (инструмент их не пересчитывает).
    resource: "services-receipt",
    tool: SERVICES_RECEIPT_TOOL,
    title: "Поступление услуг",
    target: "purchases",
    input: servicesReceiptInput,
    organizationArg: "organization",
    forbidden: SERVER_FIELDS,
    stepResource: (step) => (step === "receipt" ? "purchases" : undefined),
    singleStep: "receipt",
    createTitle: "Поступление товаров и услуг, вид операции «Услуги» (без проведения)",
    printForms: [],
    duplicateRule: "документ с теми же реквизитами",
    notes: [
      "Суммы, ставки и НДС строк — как переданы в теле (amount, vatRateRef, vatAmount): коннектор их не считает.",
      "Поступление создаётся без проведения; провести — POST /v1/documents/purchases/{id}/actions/post (отдельное согласие).",
    ],
  },
];

export function workflowOf(resource: string): WorkflowDef | undefined {
  return WORKFLOWS.find((w) => w.resource === resource);
}

/**
 * Пишущие MCP-инструменты, которые REST вызывает в памяти процесса (src/rest/tool-caller.ts, toolWriteCaller): только
 * инструменты сценариев и статус операции. Всё прочее пишущему вызывающему недоступно; маршруты чтения его не получают.
 */
export const REST_TOOL_WRITES: readonly string[] = [
  ...new Set([...WORKFLOWS.map((w) => w.tool), "write.operation.status"]),
];

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** Поля тела сценария: входная схема инструмента без полей сервера. */
function bodyShape(def: WorkflowDef): z.ZodRawShape {
  return Object.fromEntries(Object.entries(def.input).filter(([k]) => !(k in def.forbidden)));
}

/** JSON Schema тела (OpenAPI 3.1, /v1/schema/{workflow}) — из входной схемы инструмента. */
export function workflowBodySchema(def: WorkflowDef): Record<string, unknown> {
  const schema = z.toJSONSchema(z.object(bodyShape(def)), { io: "input", unrepresentable: "any" }) as Record<
    string,
    unknown
  >;
  delete schema.$schema;
  const org = def.organizationArg
    ? (schema.properties as Record<string, Record<string, unknown>> | undefined)?.[def.organizationArg]
    : undefined;
  if (org)
    org.description =
      "Организация: id, БИН/ИИН или наименование. Нет — заголовок X-Organization, затем единственная организация базы; несколько — 422 organization_required (DECISIONS #7).";
  return {
    ...schema,
    description: `Аргументы ${def.tool} (имена — как у инструмента). Не принимаются: ${Object.keys(def.forbidden).join(", ")}.`,
  };
}

/** Тело запроса → аргументы инструмента: запрещённые и неизвестные поля — 422 unknown_field, неверные значения — 422. */
export function workflowArgs(def: WorkflowDef, body: unknown): Record<string, unknown> {
  if (!isObject(body))
    throw new ProblemError({
      code: "malformed_request",
      what: `Тело запроса — JSON-объект с аргументами ${def.tool}.`,
      hint: `Поля — GET /v1/schema/${def.resource}.`,
      status: 400,
    });
  const shape = bodyShape(def);
  const allowed = Object.keys(shape);
  for (const key of Object.keys(body)) {
    const reason = def.forbidden[key];
    if (reason)
      throw new ProblemError({
        code: "unknown_field",
        what: `Поле «${key}» в REST не принимается: ${reason}.`,
        param: key,
        allowedValues: allowed,
        status: 422,
      });
    if (!(key in shape))
      throw new ProblemError({
        code: "unknown_field",
        what: `Поля «${key}» у сценария ${def.resource} нет.`,
        hint: `Поля — GET /v1/schema/${def.resource} (имена — как у ${def.tool}).`,
        param: key,
        allowedValues: allowed,
        status: 422,
      });
  }
  const parsed = z.object(shape).safeParse(body);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 10).map((i) => ({
      field: i.path.map(String).join("."),
      message: i.message,
    }));
    throw new ProblemError({
      code: "invalid_value",
      what: issues.map((i) => `${i.field || "тело"}: ${i.message}`).join("; "),
      hint: `Поля — GET /v1/schema/${def.resource}.`,
      param: issues[0]?.field || "body",
      details: { issues },
      status: 422,
    });
  }
  // Тело — как прислано (значения по умолчанию подставляет сам инструмент: и в предпросмотре, и в confirm одинаково).
  return { ...body };
}

/** Служебные поля ответа инструмента — не в сводку карточки. */
const SERVICE_KEYS = new Set([
  "dryRun",
  "ready",
  "database",
  "operationId",
  "choices",
  "questions",
  "notes",
  "note",
  "elapsedMs",
  "willCreate",
  "possibleDuplicates",
  "warnings",
  "writeAttempted",
  "writeReport",
]);

const summaryOf = (sc: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(sc).filter(([k]) => !SERVICE_KEYS.has(k)));

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/**
 * Предпросмотр инструмента просит уточнений (ready:false, варианты, вопросы) — тело 200 needs_input без операции:
 * подтверждать нечего (DECISIONS2 #5). undefined — план готов.
 */
export function needsInput(
  def: WorkflowDef,
  sc: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const choices = Array.isArray(sc.choices) ? (sc.choices as Array<Record<string, unknown>>) : [];
  const asked = Array.isArray(sc.questions) ? (sc.questions as unknown[]) : [];
  if (sc.ready !== false && !choices.length && !asked.length) return undefined;
  const questions = asked.length
    ? asked
    : choices.map((c) => ({
        field: c.field,
        text: [c.reason, c.howTo].filter((s) => typeof s === "string" && s).join(" "),
        ...(Array.isArray(c.options) ? { options: c.options } : {}),
      }));
  return {
    status: "needs_input",
    resource: def.resource,
    path: resourcePath(getResource(def.resource)!),
    choices,
    questions,
    ...(Array.isArray(sc.possibleDuplicates) ? { possibleDuplicates: sc.possibleDuplicates } : {}),
    summary: summaryOf(sc),
    notes: strings(sc.notes),
    hint: `Ничего не создано и операции нет: уточните поля тела (варианты — в choices) и повторите POST ${resourcePath(getResource(def.resource)!)}.`,
  };
}

/** Шаг групповой записи инструмента: имя, назначенная ссылка (plannedId). */
export interface ToolStep {
  name?: string | undefined;
  plannedId?: string | undefined;
}

/**
 * Шаги группы из журнала инструмента: имя шага и назначенная ссылка (Ref_Key задаётся в предпросмотре). Инструмент
 * без групповой записи (общая обёртка server.ts) — один шаг `def.singleStep` со ссылкой самой операции. Журнал не
 * читается (запись в базу закрыта — группа не готовится) — пусто.
 */
export async function plannedSteps(
  conn: Connection,
  def: WorkflowDef,
  operationId: string,
): Promise<ToolStep[]> {
  try {
    const group = await conn.client.operationEntry(operationId);
    if (def.singleStep && !group?.operationSteps?.length)
      return group ? [{ name: def.singleStep, ...(group.refKey ? { plannedId: group.refKey } : {}) }] : [];
    const out: ToolStep[] = [];
    for (const s of group?.operationSteps ?? []) {
      const child = s.operationId ? await conn.client.operationEntry(s.operationId) : undefined;
      out.push({ name: s.name, ...(child?.refKey ? { plannedId: child.refKey } : {}) });
    }
    return out;
  } catch {
    return [];
  }
}

export interface ToolCard {
  title: string;
  steps: WriteStep[];
  /** Ссылки шагов по порядку (имя шага журнала инструмента и назначенный Ref_Key). */
  planned: ToolStep[];
  /** Назначенная ссылка документа-результата. */
  plannedId?: string | undefined;
  card: Record<string, unknown>;
  notes: string[];
  warnings: CallWarning[];
}

/** Карточка предпросмотра: шаги «договор / номенклатура / документ», сводка, возможные дубли, пометки. */
export function toolCard(def: WorkflowDef, sc: Record<string, unknown>, planned: ToolStep[]): ToolCard {
  // Список шагов инструмента; не список (строка, имя набора) — один шаг с заголовком сценария.
  const titles = Array.isArray(sc.willCreate)
    ? strings(sc.willCreate)
    : sc.willCreate
      ? [def.createTitle ?? String(sc.willCreate)]
      : [];
  const named = planned.length === titles.length ? planned : titles.map(() => ({}) as ToolStep);
  const steps: Array<WriteStep & { plannedId?: string }> = titles.map((title, i) => {
    const step = named[i]!;
    const target = step.name ? def.stepResource(step.name) : undefined;
    const r = target ? getResource(target) : undefined;
    return {
      op: "create",
      method: "POST",
      path: r ? resourcePath(r) : resourcePath(getResource(def.resource)!),
      title,
      ...(step.plannedId ? { plannedId: step.plannedId } : {}),
    };
  });
  const duplicates = Array.isArray(sc.possibleDuplicates) ? (sc.possibleDuplicates as unknown[]) : undefined;
  const warnings: CallWarning[] = [
    ...(Array.isArray(sc.warnings) ? (sc.warnings as CallWarning[]) : []),
    ...(duplicates?.length
      ? [
          {
            code: "possible_duplicate",
            detail: `Похожий документ уже есть (${duplicates.length}: ${def.duplicateRule}) — покажите possibleDuplicates пользователю до подтверждения: «использовать существующий» или «создать ещё».`,
          },
        ]
      : []),
  ];
  const notes = [...def.notes, ...strings(sc.notes)];
  const doc = named.find((s) => s.name && def.stepResource(s.name) === def.target);
  return {
    title: `${def.title}: создать (без проведения)`,
    steps,
    planned: named,
    plannedId: doc?.plannedId,
    card: {
      summary: summaryOf(sc),
      ...(duplicates ? { possibleDuplicates: duplicates } : {}),
    },
    notes,
    warnings,
  };
}

/** Исход confirm инструмента для операции REST. */
export type ToolOutcome =
  | { status: "applied"; result: WriteResult; reconciled: boolean }
  | { status: "failed"; problem: ProblemError }
  | { status: "outcome_unknown"; problem: ProblemError };

/** Карточка, связанные записи или проверки изменились после предпросмотра — 412, в 1С ничего не ушло. */
export function staleProblem(def: WorkflowDef, text: string): ProblemError {
  return new ProblemError({
    code: "version_mismatch",
    what:
      `Данные в 1С изменились после предпросмотра (${text.replace(/\s+$/, "")}) — в 1С ничего не записано.` +
      " Нужен новый предпросмотр.",
    hint: `Повторите POST ${resourcePath(getResource(def.resource)!)} с тем же телом и покажите новую карточку пользователю.`,
    details: { writeAttempted: false },
    status: 412,
  });
}

export const textOf = (result: CallToolResult) =>
  result.content
    .filter((c) => c.type === "text")
    .map((c) => (c as { text: string }).text)
    .join(" ")
    .trim();

const UNCERTAIN = new Set(["outcome_unknown", "creation_conflict", "applied_with_conflict"]);

/** Отказ инструмента «нужен новый предпросмотр» (карточка, снимок или проверки не совпали с согласованными). */
const STALE_TEXT = /нов(?:ый|ого|ым)\s+предпросмотр/i;

/**
 * Отказ confirm, похожий на «карточка изменилась», без флага needsNewCard (его ставят только quick_invoice и
 * quick_sale): акт сверки и общая обёртка server.ts отвечают просто текстом ошибки. Это 412, только если журнал
 * инструмента подтвердит, что ничего не отправлено (write.operation.status → prepared) — проверяет вызывающий.
 */
export function staleCandidate(result: CallToolResult): boolean {
  const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
  return (
    result.isError === true &&
    sc.needsNewCard !== true &&
    !UNCERTAIN.has(String(sc.outcome)) &&
    sc.incomplete !== true &&
    sc.unknown !== true &&
    STALE_TEXT.test(textOf(result))
  );
}

/** Исход неизвестен (или объект не совпал с согласованной командой): повтор confirm досверит, второй записи нет. */
export function uncertainProblem(what: string, details: Record<string, unknown> = {}): ProblemError {
  return new ProblemError({
    code: "outcome_unknown",
    what,
    hint: "Не создавайте заново: повторите POST …/confirm (сначала досверка по журналу инструмента) или проверьте объекты шагов.",
    details,
    status: 409,
  });
}

/** Шаги групповой записи из ответа инструмента — без внутренних id журнала (имя, состояние, ссылка). */
const stepsView = (v: unknown) =>
  Array.isArray(v)
    ? (v as Array<Record<string, unknown>>).map((s) => ({
        name: s.name,
        state: s.state,
        ...(s.savedRef ? { ref: s.savedRef } : {}),
      }))
    : undefined;

/** Ответ инструмента на confirm → исход операции REST. */
export function toolOutcome(def: WorkflowDef, plan: ToolCallPlan, result: CallToolResult): ToolOutcome {
  const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
  const steps = stepsView(sc.operationSteps);
  if (result.isError || sc.created !== true) {
    if (sc.needsNewCard === true) return { status: "failed", problem: staleProblem(def, textOf(result)) };
    if (UNCERTAIN.has(String(sc.outcome)) || sc.incomplete === true || sc.unknown === true)
      return {
        status: "outcome_unknown",
        problem: uncertainProblem(
          (typeof sc.problem === "string" && sc.problem) || textOf(result) || "Исход записи неизвестен.",
          {
            ...(sc.outcome ? { toolOutcome: sc.outcome } : {}),
            ...(steps ? { operationSteps: steps } : {}),
          },
        ),
      };
    if (!result.isError)
      return {
        status: "outcome_unknown",
        problem: uncertainProblem("Инструмент не подтвердил создание — сверьте объекты шагов.", {
          ...(steps ? { operationSteps: steps } : {}),
        }),
      };
    return { status: "failed", problem: toolProblem(result) };
  }
  const doc = def.resultKey
    ? isObject(sc[def.resultKey])
      ? (sc[def.resultKey] as Record<string, unknown>)
      : {}
    : Object.fromEntries(
        ["ref", "number", "date", "total", "posted"]
          .filter((k) => sc[k] !== undefined)
          .map((k) => [k, sc[k]]),
      );
  const id = typeof doc.ref === "string" ? doc.ref : undefined;
  if (!id)
    return {
      status: "outcome_unknown",
      problem: uncertainProblem("Инструмент не вернул ссылку созданного документа — сверьте объекты шагов."),
    };
  const target = getResource(def.target)!;
  const created = Array.isArray(sc.createdObjects)
    ? (sc.createdObjects as Array<Record<string, unknown>>)
    : [];
  // Ссылки шагов: назначенные в предпросмотре (журнал инструмента), документ — фактическая из ответа.
  const ids = plan.steps.map((s) => {
    const r = s.name ? getResource(def.stepResource(s.name) ?? "") : undefined;
    const ref = r?.name === def.target ? id : s.plannedId;
    return {
      ...(s.name ? { step: s.name } : {}),
      ...(r ? { resource: r.name } : {}),
      ...(ref ? { id: ref, ...(r ? { location: `${resourcePath(r)}/${ref}` } : {}) } : {}),
    };
  });
  return {
    status: "applied",
    reconciled: sc.reconciled === true || sc.replayed === true,
    result: {
      outcome: "applied",
      resource: def.target,
      id,
      posted: doc.posted === true,
      steps: (plan.steps.length ? plan.steps : [{}]).map(() => ({
        op: "create" as const,
        status: "done" as const,
      })),
      data: {
        [def.resultKey ?? "document"]: doc,
        ids,
        ...(created.length ? { createdObjects: created } : {}),
        ...(Array.isArray(sc.possibleDuplicates) ? { possibleDuplicates: sc.possibleDuplicates } : {}),
        print: (def.printFor ? def.printFor(doc) : def.printForms).map((form) => ({
          form,
          path: `${resourcePath(target)}/${id}/print/${form}`,
        })),
        ...(strings(sc.notes).length ? { notes: strings(sc.notes) } : {}),
        ...(sc.replayed === true ? { toolReplayed: true } : {}),
      },
    },
  };
}
