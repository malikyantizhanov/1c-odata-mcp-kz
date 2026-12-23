import type { WriteCheck } from "./readback.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import type { CallWarning } from "../tools/call-log.js";
import { KITTING_EDVS_TOOL, PREPARE_KITTING_TOOL, prepareKittingInput } from "../tools/edvs-kitting.js";
import {
  COPY_IMPORT_ITEM_TOOL,
  IMPORT_RECEIPT_TOOL,
  copyImportItemInput,
  receiptSchema,
} from "../tools/import-receipt.js";
import { PAYROLL_ACCRUAL_TOOL, payrollAccrualInput } from "../tools/payroll-accrual.js";
import { QUICK_INVOICE_TOOL, quickInvoiceInput } from "../tools/quick-invoice.js";
import { QUICK_RECONCILIATION_TOOL, quickReconciliationInput } from "../tools/quick-reconciliation.js";
import { QUICK_SALE_TOOL, quickSaleInput } from "../tools/quick-sale.js";
import { SERVICES_RECEIPT_TOOL, servicesReceiptInput } from "../tools/services-receipt.js";
import {
  normalizeSupplierInvoiceArgs,
  SUPPLIER_INVOICE_TOOL,
  supplierInvoiceInput,
} from "../tools/supplier-invoice.js";
import type { ToolCallPlan, WriteResult, WriteStep } from "./engine.js";
import { humanError } from "./human-errors.js";
import { inputs, targets, itemActions } from "./workflow-inputs.js";
import { normalizeWorkflow } from "./normalize-workflow.js";
import { RESOURCES, getResource, resourcePath } from "./registry/index.js";
import { listOrganizations } from "../odata/orgs.js";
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

/** Ответ подготовки (инструмент чтения) → аргументы пишущего инструмента, needs_input или «уже есть». */
export type PrepareNext =
  { args: Record<string, unknown> } | { needsInput: NeedsInputParts } | { existing: Record<string, unknown> };

/** Части ответа needs_input помимо общих (варианты, вопросы, подсказка). */
export interface NeedsInputParts {
  choices?: unknown[];
  questions?: unknown[];
  fields?: Record<string, unknown>;
  hint?: string;
}

/** Допустимые значения поля тела сценария (x-values в JSON Schema). */
export interface WorkflowFieldValues {
  /** Ресурс API, из которого берётся значение (`catalogs/counterparties`). */
  ref?: string;
  /** Что принимает поле. */
  accepts: string;
  /** Как получить варианты: GET-путь и параметры; {поле} — значение уже выбранного поля тела. */
  lookup?: { method: "GET"; path: string; query?: Readonly<Record<string, string>> };
  /** Поля, которые нужно выбрать раньше (договор — после контрагента и организации). */
  dependsOn?: readonly string[];
  /** Что будет, если поле не передать. */
  default?: string;
  /** Подставить список организаций базы (allowedValues) при подключении. */
  liveOrganizations?: boolean;
}

export interface WorkflowDef {
  /** Ресурс реестра (`quick-invoice`; у действия — ресурс коллекции, `items`). */
  resource: string;
  /**
   * Действие на коллекции ресурса (`POST /v1/catalogs/items/actions/copy-import-item`) вместо сценария
   * /v1/workflows/{resource}: тот же механизм, что у сценария (PLAN2 PR 5).
   */
  action?: string;
  /** Пишущий MCP-инструмент сценария. */
  tool: string;
  /**
   * Нормализация тела до проверки (как у инструмента до схемы MCP): синонимы полей → свои, лишние поля —
   * предупреждением, а не 422 unknown_field. Не задана — тело строго по схеме инструмента.
   */
  normalize?: (body: Record<string, unknown>) => { args: Record<string, unknown>; warnings: CallWarning[] };
  /**
   * Подготовка инструментом чтения до предпросмотра записи (ЭДВС: prepare_kitting_edvs отвечает вопросами и планом с
   * basisVersion): тело — аргументы подготовки; пока план не готов — needs_input без операции; готов — `next` даёт
   * аргументы пишущего инструмента (план подготовки как есть).
   */
  prepare?: {
    tool: string;
    next: (args: Record<string, unknown>, sc: Record<string, unknown>) => PrepareNext;
  };
  /**
   * Допустимые значения полей тела для агента (JSON Schema, ключ `x-values`): ссылка на ресурс API, где взять варианты
   * (GET с подстановкой уже известных полей), зависимость от других полей, значение по умолчанию. Организации базы
   * подставляются списком в `GET /v1/schema/{сценарий}` при подключении (workflowBodyWithValues). Поле строки массива —
   * `lines[].nomenclature`.
   */
  fieldValues?: Readonly<Record<string, WorkflowFieldValues>>;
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
  /** Шаги карточки после основного (источник изделия, согласованная правка номенклатуры у ЭДВС). */
  extraSteps?: (sc: Record<string, unknown>) => WriteStep[];
  /** needs_input по ответу инструмента: свои поля и подсказка (новые товары импорта и действие к ним). */
  needsInputParts?: (sc: Record<string, unknown>) => NeedsInputParts | undefined;
  /** Поля ответа инструмента, которые переходят в результат confirm (data). */
  resultFields?: readonly string[];
  /**
   * Инструмент исключён из ветки повтора server.ts (create_kitting_edvs): после неизвестного исхода повтор confirm
   * его не вызывает — только write.operation.status; создано — результат по журналу, ничего не ушло (prepared) —
   * обычный confirm, иначе — 409 operation_conflict без повторной отправки (PLAN2 PR 5).
   */
  noToolReplay?: boolean;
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

/** Организация тела сценария: id, БИН/ИИН или наименование; организации базы — списком в схеме. */
const ORGANIZATION_VALUES: WorkflowFieldValues = {
  ref: "catalogs/organizations",
  accepts: "id, БИН/ИИН или наименование организации",
  lookup: { method: "GET", path: "/v1/catalogs/organizations" },
  default:
    "заголовок X-Organization, затем единственная организация базы; несколько — 422 organization_required",
  liveOrganizations: true,
};

/** НДС строки инструмент считает по ставке (как форма 1С): коннектор его не пересчитывает — пометка (DECISIONS2 #4). */
export const VAT_NOTE = "НДС строки рассчитан по ставке так же, как в форме 1С — проверьте.";

function simpleWorkflow(
  resource: string,
  target: string,
  tool: string,
  title: string,
  action?: string,
): WorkflowDef {
  const input = inputs[tool]!;
  return {
    resource,
    target,
    tool,
    title,
    input,
    ...(action ? { action } : {}),
    ...("organization" in input
      ? { organizationArg: "organization", fieldValues: { organization: ORGANIZATION_VALUES } }
      : {}),
    normalize: (body) => normalizeWorkflow(input, body),
    forbidden: SERVER_FIELDS,
    stepResource: () => target,
    singleStep: target,
    createTitle: title,
    ...(resource === "tax-invoice" ? { resultKey: "taxInvoice" } : {}),
    printForms: [],
    duplicateRule: "совпадают основные реквизиты",
    notes: [],
  };
}

const extraWorkflows = Object.entries(targets).map(([name, target]) => {
  const r = getResource(name)!;
  return simpleWorkflow(name, target, r.tools![0]!, r.title);
});
for (const r of RESOURCES) {
  for (const a of r.actions) {
    if (!a.via.startsWith("tool:") || !inputs[a.via.slice(5)]) continue;
    extraWorkflows.push(
      simpleWorkflow(
        r.name,
        a.name === "link-import-receipt" ? "purchases" : r.name,
        a.via.slice(5),
        a.title,
        a.name,
      ),
    );
  }
  const patch = itemActions["patch:" + r.name];
  if (patch) extraWorkflows.push(simpleWorkflow(r.name, r.name, patch[0], "Изменить " + r.title, "patch"));
}

export const WORKFLOWS: readonly WorkflowDef[] = [
  ...extraWorkflows,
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
    fieldValues: {
      organization: ORGANIZATION_VALUES,
      counterparty: {
        ref: "catalogs/counterparties",
        accepts: "id контрагента, БИН/ИИН (12 цифр) или наименование",
        lookup: { method: "GET", path: "/v1/catalogs/counterparties", query: { q: "<название или БИН>" } },
        default: "обязательно; несколько похожих — 200 needs_input с вариантами (choices.options)",
      },
      contract: {
        ref: "catalogs/contracts",
        accepts: "id, номер или наименование договора этого контрагента с этой организацией",
        lookup: {
          method: "GET",
          path: "/v1/catalogs/contracts",
          query: { owner: "{counterparty}", organization: "{organization}" },
        },
        dependsOn: ["counterparty", "organization"],
        default: "не передан — сверка по всем договорам контрагента",
      },
      date: { accepts: "дата акта YYYY-MM-DD, отдельно от периода сверки", default: "сегодня по Алматы" },
      from: { accepts: "дата YYYY-MM-DD", default: "с начала учёта, сальдо на начало 0" },
      to: { accepts: "дата YYYY-MM-DD, не раньше from", default: "сегодня по Алматы" },
    },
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
  {
    // PLAN2 PR 5. Новые артикулы инструмент не создаёт: предпросмотр перечисляет их (pendingItems) — needs_input
    // с действием copy-import-item на каждый; после создания — новый предпросмотр с тем же телом.
    resource: "import-receipt",
    tool: IMPORT_RECEIPT_TOOL,
    title: "Поступление «Импорт» по ТОРГ-12",
    target: "purchases",
    input: receiptSchema,
    organizationArg: "organizationRef",
    forbidden: SERVER_FIELDS,
    stepResource: (step) => (step === "receipt" ? "purchases" : undefined),
    singleStep: "receipt",
    createTitle: "Поступление товаров и услуг, вид операции «Импорт» (без проведения)",
    printForms: [],
    duplicateRule: "поступление того же поставщика по той же ТОРГ-12 или с теми же товарами и итогом",
    notes: [
      "Строки и итог — как в ТОРГ-12 (quantity × price = amount, сумма строк = total): коннектор их не считает; курс RUB — из курсов валют 1С на дату поступления.",
      "Поступление создаётся без проведения; провести — POST /v1/documents/purchases/{id}/actions/post (отдельное согласие).",
    ],
    needsInputParts: pendingImportItems,
    resultFields: ["currency", "foundArticles"],
  },
  {
    // PLAN2 PR 5. Действие на коллекции номенклатуры: новый артикул импорта по образцу (единица, группа, ТН ВЭД и
    // ставка импорта образца; код нацкаталога не переносится). Его просит import-receipt (pendingItems).
    resource: "items",
    action: "copy-import-item",
    tool: COPY_IMPORT_ITEM_TOOL,
    title: "Номенклатура для импорта по образцу",
    target: "items",
    input: copyImportItemInput,
    forbidden: SERVER_FIELDS,
    stepResource: (step) => (step === "item" ? "items" : undefined),
    singleStep: "item",
    createTitle: "Номенклатура: товар по образцу (единица, группа, ТН ВЭД, ставка импорта образца)",
    printForms: [],
    duplicateRule: "карточка с тем же артикулом или наименованием",
    notes: [
      "Код национального каталога из образца не переносится. После создания повторите POST /v1/workflows/import-receipt с тем же телом.",
    ],
    resultFields: ["code", "description"],
  },
  {
    // PLAN2 PR 5. prepare_kitting_edvs подбирает партии и отвечает вопросами: пока план не готов — needs_input.
    // create_kitting_edvs многошаговый (черновик → источник изделия → согласованные поля номенклатуры) и исключён из
    // ветки повтора server.ts: повтор confirm — только по журналу инструмента (noToolReplay).
    resource: "kitting-edvs",
    tool: KITTING_EDVS_TOOL,
    prepare: { tool: PREPARE_KITTING_TOOL, next: kittingNext },
    title: "ЭДВС по комплектации",
    target: "virtual-warehouse-docs",
    input: prepareKittingInput,
    organizationArg: "organizationRef",
    forbidden: SERVER_FIELDS,
    stepResource: (step) => (step === "edvs" ? "virtual-warehouse-docs" : undefined),
    singleStep: "edvs",
    createTitle: "ЭДВС, детализация «Комплектация» (черновик, без проведения)",
    printForms: [],
    duplicateRule: "действующий ЭДВС по той же комплектации",
    notes: [
      "Партии, количество и стоимость комплектующих — из данных 1С (проводки комплектации и остатки виртуального склада на дату ЭДВС): коннектор ничего не считает.",
      "ЭДВС создаётся черновиком; проводит бухгалтер в 1С.",
    ],
    extraSteps: kittingSteps,
    resultFields: ["productSourceRef", "catalogUpdates"],
    noToolReplay: true,
  },
  {
    // Начисление зарплаты за месяц: строки — плановые начисления сотрудников из кадровых данных 1С, без «Результат».
    // Суммы, налоги и удержания считает 1С («Рассчитать» — onec-calc по ref документа), коннектор их не считает.
    // Блокеры инструмента (никто не работает, период закрыт, начисление месяца уже есть) — 200 needs_input.
    // Общая обёртка server.ts: один документ, результат — в корне ответа ({ref, number, date, posted}), поэтому
    // resultKey не задан; месяц и сотрудники — в resultFields.
    resource: "payroll",
    tool: PAYROLL_ACCRUAL_TOOL,
    fieldValues: {
      organization: ORGANIZATION_VALUES,
      period: {
        accepts: "месяц YYYY-MM (например 2027-01); иной формат — 422 invalid_value",
        default:
          "обязательно; дата документа — последний день месяца 23:59:59, ПериодРегистрации — 1-е число месяца",
      },
      employees: {
        ref: "payroll/employees",
        accepts:
          "массив: ФИО (или часть) или id сотрудника этой организации, работающего в period по датам приёма и увольнения; неизвестный — 422 с допустимыми (allowedValues)",
        lookup: {
          method: "GET",
          path: "/v1/payroll/employees",
          query: { q: "<ФИО>", organization: "{organization}", status: "all" },
        },
        dependsOn: ["organization", "period"],
        default: "все, кто работает в period по кадровым данным 1С",
      },
      accrualKind: {
        ref: "payroll/accrual-types",
        accepts:
          "id или наименование вида начисления зарплаты (не отпуск и не больничный по среднему); неизвестный — 422 с допустимыми",
        lookup: { method: "GET", path: "/v1/payroll/accrual-types", query: { q: "<наименование>" } },
        default:
          "вид, размер и отрезки месяца — из проведённых «Приём на работу» и «Кадровое перемещение» (как «Автозаполнение» 1С); документы не опубликованы — регистр плановых начислений, затем прошлое проведённое начисление",
      },
      department: {
        ref: "catalogs/departments",
        accepts: "id или наименование подразделения этой организации — для шапки и всех строк",
        lookup: { method: "GET", path: "/v1/catalogs/departments", query: { owner: "{organization}" } },
        dependsOn: ["organization"],
        default:
          "строка — подразделение из приёма или перемещения (иначе текущее у сотрудника), шапка — самое частое в строках",
      },
      reflection: {
        ref: "payroll/reflection-methods",
        accepts: "id или наименование способа отражения зарплаты в учёте",
        lookup: { method: "GET", path: "/v1/payroll/reflection-methods", query: { q: "<наименование>" } },
        default: "не заполняется — отражение по настройкам 1С",
      },
      allowDuplicate: {
        accepts: "true | false",
        default:
          "false — если за period уже есть начисление зарплаты организации, 200 needs_input с possibleDuplicates",
      },
    },
    title: "Начисление зарплаты",
    target: "accruals",
    input: payrollAccrualInput,
    organizationArg: "organization",
    forbidden: SERVER_FIELDS,
    stepResource: (step) => (step === "accrual" ? "accruals" : undefined),
    singleStep: "accrual",
    createTitle: "Начисление зарплаты работникам организаций за месяц (без проведения и без расчёта)",
    printForms: [],
    duplicateRule:
      "начисление зарплаты той же организации за тот же месяц (кроме документов только с отпуском)",
    notes: [
      "Документ создаётся без проведения; суммы, налоги и удержания рассчитывает 1С: «Рассчитать» — POST /v1/payroll/accruals/{id}/actions/calculate (onec-calc), затем проведение в 1С.",
      "Строки — плановые начисления из кадровых документов 1С (приём, перемещение, увольнение — как «Автозаполнение»): вид расчёта, размер, подразделение, отрезок месяца; «Результат» и отработанное время коннектор не заполняет.",
    ],
    needsInputParts: payrollBlockers,
    resultFields: ["period", "employees"],
  },
  {
    // Счёт на оплату поставщика (входящий): поставщик, договор, номенклатура, ставки, валюта, счёт организации — по
    // справочникам базы; строки товаров и услуг — вместе, суммы и НДС считает инструмент. Синонимы полей (английские,
    // 1С-имена, fields/tables) — normalize, лишние поля — предупреждение, не 422. Несколько подходящих — 200 needs_input,
    // блокеры (период закрыт, тот же входящий номер) — тоже. Общая обёртка server.ts: результат — в корне ответа.
    resource: "supplier-invoice",
    tool: SUPPLIER_INVOICE_TOOL,
    normalize: normalizeSupplierInvoiceArgs,
    fieldValues: {
      organization: ORGANIZATION_VALUES,
      supplier: {
        ref: "catalogs/counterparties",
        accepts:
          "id контрагента, БИН/ИИН (12 цифр), «Название (код)» или наименование (без учёта регистра, кавычек и ОПФ)",
        lookup: { method: "GET", path: "/v1/catalogs/counterparties", query: { q: "<название или БИН>" } },
        default:
          "обязательно; несколько похожих — 200 needs_input с вариантами (choices), не найден — 422 с похожими (allowedValues)",
      },
      contract: {
        ref: "catalogs/contracts",
        accepts:
          "id, номер (или часть номера), наименование договора поставщика с этой организацией; «Без договора»",
        lookup: {
          method: "GET",
          path: "/v1/catalogs/contracts",
          query: { owner: "{supplier}", organization: "{organization}", kind: "СПоставщиком" },
        },
        dependsOn: ["supplier", "organization"],
        default:
          "единственный договор вида «С поставщиком» (или основной договор поставщика); нет таких — единственный вида «Прочее» с предупреждением; несколько — 200 needs_input; только «С покупателем» — 422 (write.catalog.create_contract). " +
          "Переданный не найден — единственный подходящий с предупреждением contract_substituted, иначе 200 needs_input со списком договоров поставщика",
      },
      date: { accepts: "дата YYYY-MM-DD", default: "сегодня по Алматы" },
      incomingNumber: { accepts: "номер счёта поставщика как в его документе", default: "не заполняется" },
      incomingDate: { accepts: "дата YYYY-MM-DD (или ДД.ММ.ГГГГ)", default: "не заполняется" },
      currency: {
        ref: "catalogs/currencies",
        accepts: "KZT, USD, RUB, EUR, цифровой код (398), «тенге», «доллар США» или id",
        lookup: { method: "GET", path: "/v1/catalogs/currencies" },
        default: "валюта взаиморасчётов договора, иначе тенге; курс — из регистра «Курсы валют» на дату",
      },
      bankAccount: {
        ref: "catalogs/bank-accounts",
        accepts: "IBAN (или его часть), часть названия или id банковского счёта ОРГАНИЗАЦИИ (не поставщика)",
        lookup: { method: "GET", path: "/v1/catalogs/bank-accounts", query: { owner: "{organization}" } },
        dependsOn: ["organization"],
        default:
          "основной счёт организации в валюте счёта; пишется в СтруктурнаяЕдиница с типом Catalog_БанковскиеСчета",
      },
      warehouse: {
        ref: "catalogs/warehouses",
        accepts: "id или наименование склада (только для товаров)",
        lookup: { method: "GET", path: "/v1/catalogs/warehouses", query: { q: "<наименование>" } },
        default: "единственный склад базы; несколько — 1С подставит склад в форме",
      },
      paymentCode: { accepts: "КНП — три цифры (710 — товары, 859 — услуги)", default: "не заполняется" },
      amountIncludesVat: { accepts: "true | false", default: "true — суммы строк включают НДС" },
      applyVat: {
        accepts: "true | false",
        default: "true, если в строках есть ставка или сумма НДС; иначе false (без НДС)",
      },
      allowDuplicate: {
        accepts: "true | false",
        default:
          "false — если у поставщика уже есть счёт с тем же входящим номером, 200 needs_input с possibleDuplicates",
      },
      "lines[].nomenclature": {
        ref: "catalogs/items",
        accepts: "id, код или наименование номенклатуры (точно, затем все слова)",
        lookup: { method: "GET", path: "/v1/catalogs/items", query: { q: "<наименование>" } },
        default:
          "услуга не найдена — строка без номенклатуры с содержанием из названия (предупреждение); товар, id или код не найдены — 200 needs_input с похожими (до 10) и подсказкой write.catalog.create_nomenclature",
      },
      "lines[].vatRate": {
        ref: "catalogs/vat-rates",
        accepts: "«16%», 16, «Без НДС», «0%» или id ставки этой базы",
        lookup: { method: "GET", path: "/v1/catalogs/vat-rates" },
        default:
          "ставка номенклатуры, иначе 16 %; при applyVat=false — «без НДС»; не найдена в справочнике или не сходится с vatAmount — по отношению vatAmount к сумме строки (предупреждение)",
      },
      "lines[].unit": {
        ref: "catalogs/units",
        accepts: "id, код (796) или наименование («шт») единицы измерения",
        lookup: { method: "GET", path: "/v1/catalogs/units", query: { q: "<наименование>" } },
        default: "базовая единица номенклатуры (только товары)",
      },
    },
    title: "Счёт на оплату поставщика",
    target: "supplier-invoices",
    input: supplierInvoiceInput,
    organizationArg: "organization",
    forbidden: SERVER_FIELDS,
    stepResource: (step) => (step === "invoice" ? "supplier-invoices" : undefined),
    singleStep: "invoice",
    createTitle: "Счёт на оплату поставщика (без проведения)",
    printForms: [],
    duplicateRule: "счёт того же поставщика с тем же входящим номером или на ту же сумму и дату",
    notes: [
      "Поставщик, договор, номенклатура, ставки НДС, валюта и счёт организации подобраны по справочникам 1С; суммы и НДС строк посчитаны по ставке и «Сумма включает НДС» — проверьте по счёту поставщика.",
    ],
    needsInputParts: supplierInvoiceBlockers,
    resultFields: ["supplier", "contract", "incomingNumber", "lines", "totals"],
  },
];

/** Сценарий /v1/workflows/{resource} или действие на коллекции ресурса (`action`). */
export function workflowOf(resource: string, action?: string): WorkflowDef | undefined {
  if (resource === "kitting" && !action) resource = "create-kitting";
  return WORKFLOWS.find((w) => w.resource === resource && w.action === action);
}

/** Путь запроса сценария или действия. */
export function workflowPath(def: WorkflowDef): string {
  const base = resourcePath(getResource(def.resource)!);
  return def.action === "patch"
    ? base + "/{id}"
    : def.action
      ? `${base}${itemActions[def.action] ? "/{id}" : ""}/actions/${def.action}`
      : base;
}

/** Новые артикулы импорта: needs_input с действием copy-import-item на каждый (тело — из pendingItems инструмента). */
function pendingImportItems(sc: Record<string, unknown>): NeedsInputParts | undefined {
  const pending = Array.isArray(sc.pendingItems) ? (sc.pendingItems as Array<Record<string, unknown>>) : [];
  if (!pending.length) return undefined;
  const path = `${resourcePath(getResource("items")!)}/actions/copy-import-item`;
  return {
    questions: pending.map((p) => ({
      field: "pendingItems",
      text: `В 1С нет артикула ${String(p.article)} «${String(p.name)}»: создать карточку по образцу ${String(p.sampleRef)}?`,
    })),
    fields: {
      pendingItems: pending,
      actions: pending.map((p) => ({
        method: "POST",
        path,
        body: { name: p.name, article: p.article, sampleRef: p.sampleRef },
      })),
    },
    hint:
      `Поступление не подготовлено: сначала создайте новые артикулы — POST ${path} на каждый (тело — из actions; ` +
      "предпросмотр и confirm, как у любой записи), затем повторите POST /v1/workflows/import-receipt с тем же телом.",
  };
}

/** Блокеры начисления зарплаты (ready:false): needs_input с причинами и подсказкой, что поменять в теле. */
function payrollBlockers(sc: Record<string, unknown>): NeedsInputParts | undefined {
  const blockers = Array.isArray(sc.blockers) ? (sc.blockers as Array<Record<string, unknown>>) : [];
  if (!blockers.length) return undefined;
  const duplicate = blockers.some((b) => b.code === "duplicate_month");
  return {
    fields: { blockers },
    hint:
      "Начисление не подготовлено — ничего не создано и операции нет (причины — blockers). " +
      (duplicate
        ? "Начисление за месяц уже есть (possibleDuplicates): откройте его (GET /v1/payroll/accruals/{id}); нужен ещё один документ — повторите POST /v1/workflows/payroll с allowDuplicate=true."
        : "Исправьте тело (period, employees, accrualKind) и повторите POST /v1/workflows/payroll."),
  };
}

/** Блокеры счёта поставщика (ready:false): needs_input с причинами и подсказкой, что поменять в теле. */
function supplierInvoiceBlockers(sc: Record<string, unknown>): NeedsInputParts | undefined {
  const blockers = Array.isArray(sc.blockers) ? (sc.blockers as Array<Record<string, unknown>>) : [];
  if (!blockers.length) return undefined;
  const duplicate = blockers.some((b) => b.code === "duplicate_incoming_number");
  return {
    fields: { blockers },
    hint:
      "Счёт не подготовлен — ничего не создано и операции нет (причины — blockers). " +
      (duplicate
        ? "Счёт с тем же входящим номером уже есть (possibleDuplicates): откройте его (GET /v1/documents/supplier-invoices/{id}); нужен ещё один — повторите POST /v1/workflows/supplier-invoice с allowDuplicate=true."
        : "Исправьте тело (date) и повторите POST /v1/workflows/supplier-invoice."),
  };
}

const KITTING_WRITE_FIELDS = ["basisRef", "organizationRef", "date", "warehouseRef", "lotChoices", "answers"];

/**
 * Ответ prepare_kitting_edvs: ready — аргументы create_kitting_edvs (план подготовки как есть, с basisVersion);
 * existing — ЭДВС по комплектации уже есть; иначе — вопросы (склад, партии, реквизиты) или пересмотр карточки.
 */
function kittingNext(args: Record<string, unknown>, sc: Record<string, unknown>): PrepareNext {
  if (sc.status === "ready" && isObject(sc.plan))
    return {
      args: {
        ...Object.fromEntries(
          KITTING_WRITE_FIELDS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]),
        ),
        plan: sc.plan,
      },
    };
  if (sc.status === "existing") return { existing: { documents: sc.documents ?? [] } };
  const choices = Array.isArray(sc.choices) ? (sc.choices as Array<Record<string, unknown>>) : [];
  // Варианты партий (origin) — в lotChoices, ответы формы (review) — в answers, по полю вопроса.
  const answerIn = sc.status === "origin" ? "lotChoices" : "answers";
  const questions: Array<Record<string, unknown>> = choices.map((c) => ({
    field: c.field,
    text: c.question,
    answerIn,
    ...(Array.isArray(c.options) ? { options: c.options } : {}),
    ...(c.allow_custom ? { allowCustom: true } : {}),
  }));
  if (sc.status === "warehouse")
    questions.push({
      field: "warehouseRef",
      text: "Какой виртуальный склад указать отправителем ЭДВС?",
      answerIn: "warehouseRef",
      options: (Array.isArray(sc.warehouses) ? (sc.warehouses as Array<Record<string, unknown>>) : []).map(
        (w) => ({ value: w.ref, label: w.name }),
      ),
    });
  if (sc.status === "review" && !choices.length)
    questions.push({
      field: "proposedPlan",
      text: typeof sc.message === "string" ? sc.message : "Пересмотрите карточку ЭДВС.",
      answerIn: "proposedPlan",
    });
  return {
    needsInput: {
      choices,
      questions,
      fields: {
        prepareStatus: sc.status,
        ...(typeof sc.message === "string" ? { message: sc.message } : {}),
        ...(isObject(sc.currentPlan) ? { currentPlan: sc.currentPlan } : {}),
        ...(Array.isArray(sc.warehouses) ? { warehouses: sc.warehouses } : {}),
      },
      hint:
        "ЭДВС не подготовлен — ничего не создано и операции нет. Ответьте на вопросы (поле тела — answerIn: " +
        "answers / lotChoices — {поле вопроса: значение}, warehouseRef — склад) и повторите POST /v1/workflows/kitting-edvs; " +
        "пересмотренную карточку (currentPlan, с её basisVersion) — в proposedPlan.",
    },
  };
}

/** Шаги ЭДВС после черновика: источник изделия и согласованные поля номенклатуры (catalogChanges плана). */
function kittingSteps(sc: Record<string, unknown>): WriteStep[] {
  const items = resourcePath(getResource("items")!);
  const changes = Array.isArray(sc.catalogChanges)
    ? (sc.catalogChanges as Array<Record<string, unknown>>)
    : [];
  return [
    {
      op: "create",
      method: "POST",
      path: resourcePath(getResource("origin-sources")!),
      title:
        "Источник изделия (справочник «Источники происхождения»): найти или создать по изделию и этому ЭДВС и указать в черновике",
    },
    ...changes.map((c): WriteStep => ({
      op: "patch",
      method: "PATCH",
      path: `${items}/${String(c.item)}`,
      title: `Номенклатура «${String(c.name)}»: ${String(c.field)} → ${String(c.value)} (согласованное поле, после черновика)`,
    })),
  ];
}

/**
 * Пишущие MCP-инструменты, которые REST вызывает в памяти процесса (src/rest/tool-caller.ts, toolWriteCaller): только
 * инструменты сценариев (и их подготовка — prepare_kitting_edvs, только чтение) и статус операции. Всё прочее
 * пишущему вызывающему недоступно; маршруты чтения его не получают.
 */
export const REST_TOOL_WRITES: readonly string[] = [
  ...new Set([
    ...WORKFLOWS.flatMap((w) => (w.prepare ? [w.prepare.tool, w.tool] : [w.tool])),
    "write.operation.status",
  ]),
];

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Поля тела сценария: входная схема инструмента без полей сервера. Обязательная ссылка на организацию инструмента
 * (organizationRef) в теле необязательна и принимает id, БИН/ИИН или наименование: ссылку подставляет коннектор.
 */
function bodyShape(def: WorkflowDef): z.ZodRawShape {
  const org = def.organizationArg;
  return Object.fromEntries(
    Object.entries(def.input)
      .filter(([k]) => !(k in def.forbidden))
      .map(([k, v]) =>
        k === org && !z.safeParse(v, undefined).success ? [k, z.string().trim().min(1).optional()] : [k, v],
      ),
  );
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
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  // Путь действия уже задаёт тип объекта и его ссылку.
  if (def.action) {
    const id = itemActions[def.action === "patch" ? "patch:" + def.resource : def.action]?.[1];
    delete props.entitySet;
    if (id) delete props[id];
    if (Array.isArray(schema.required))
      schema.required = schema.required.filter((k) => Object.hasOwn(props, k));
  }
  for (const [key, v] of Object.entries(def.fieldValues ?? {})) {
    // «lines[].nomenclature» — свойство элемента массива lines.
    const [list, item] = key.split("[].");
    const prop = item
      ? (
          (props[list!]?.items as Record<string, unknown> | undefined)?.properties as
            Record<string, Record<string, unknown>> | undefined
        )?.[item]
      : props[key];
    if (!prop) continue;
    const { liveOrganizations: _live, ...values } = v;
    prop["x-values"] = values;
  }
  return {
    ...schema,
    description:
      (def.prepare
        ? `Аргументы ${def.prepare.tool} (подготовка; план записи ${def.tool} — из её ответа, как есть).`
        : `Аргументы ${def.tool} (имена — как у инструмента).`) +
      (def.normalize
        ? " Синонимы полей (английские, имена реквизитов 1С, fields/tables) принимаются, лишние поля пропускаются с предупреждением."
        : "") +
      ` Не принимаются: ${Object.keys(def.forbidden).join(", ")}.`,
  };
}

/**
 * Схема тела для `GET /v1/schema/{сценарий}` с подключением: к x-values полей с liveOrganizations — организации этой
 * базы (allowedValues — наименования, options — id, наименование, БИН). Не прочитались — схема без списка.
 */
export async function workflowBodyWithValues(
  def: WorkflowDef,
  conn: Connection | undefined,
): Promise<Record<string, unknown>> {
  const schema = workflowBodySchema(def);
  const live = Object.entries(def.fieldValues ?? {}).filter(([, v]) => v.liveOrganizations);
  if (!conn || !live.length) return schema;
  const orgs = await listOrganizations(conn).catch(() => undefined);
  if (!orgs?.length) return schema;
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const [key] of live) {
    const values = props[key]?.["x-values"] as Record<string, unknown> | undefined;
    if (!values) continue;
    values.allowedValues = orgs.slice(0, 50).map((o) => o.name);
    values.options = orgs
      .slice(0, 50)
      .map((o) => ({ id: o.ref, name: o.name, ...(o.inn ? { bin: o.inn } : {}) }));
  }
  return schema;
}

/**
 * Тело запроса → аргументы инструмента: запрещённые и неизвестные поля — 422 unknown_field, неверные значения — 422.
 * У сценария с нормализацией (def.normalize) синонимы приводятся к полям инструмента, лишние поля пропускаются —
 * их предупреждения добавляются в `warnings` (карточка); аргументы — уже канонические.
 */
export function workflowArgs(
  def: WorkflowDef,
  body: unknown,
  warnings?: CallWarning[],
): Record<string, unknown> {
  if (!isObject(body))
    throw new ProblemError({
      code: "malformed_request",
      what: `Тело запроса — JSON-объект с аргументами ${def.tool}.`,
      hint: `Поля — GET /v1/schema/${def.resource}.`,
      status: 400,
    });
  const shape = bodyShape(def);
  const allowed = Object.keys(shape);
  const forbidden = (key: string) => {
    const reason = def.forbidden[key];
    if (reason)
      throw new ProblemError({
        code: "unknown_field",
        what: `Поле «${key}» в REST не принимается: ${reason}.`,
        param: key,
        allowedValues: allowed,
        status: 422,
      });
  };
  // Поля сервера (batchKey, outputDir…) — 422 и у сценария с нормализацией: она бы их только пропустила.
  if (def.normalize) Object.keys(body).forEach(forbidden);
  const normalized = def.normalize?.(body);
  if (normalized) warnings?.push(...normalized.warnings);
  const input = normalized?.args ?? body;
  for (const key of Object.keys(input)) {
    forbidden(key);
    if (!(key in shape))
      throw new ProblemError({
        code: "unknown_field",
        what: `Поля «${key}» у ${def.action ? `действия ${def.action}` : `сценария ${def.resource}`} нет.`,
        hint: `Поля — GET /v1/schema/${def.resource} (имена — как у ${def.tool}).`,
        param: key,
        allowedValues: allowed,
        status: 422,
      });
  }
  const parsed = z.object(shape).safeParse(input);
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
  // Тело — как прислано (у сценария с нормализацией — после неё); значения по умолчанию подставляет сам инструмент:
  // и в предпросмотре, и в confirm одинаково.
  return { ...input };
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
  "pendingItems",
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
  const parts = def.needsInputParts?.(sc);
  const choices = Array.isArray(sc.choices) ? (sc.choices as Array<Record<string, unknown>>) : [];
  const asked = Array.isArray(sc.questions) ? (sc.questions as unknown[]) : [];
  if (!parts && sc.ready !== false && !choices.length && !asked.length) return undefined;
  const questions = asked.length
    ? asked
    : (parts?.questions ??
      choices.map((c) => ({
        field: c.field,
        text: [c.reason, c.howTo].filter((s) => typeof s === "string" && s).join(" "),
        ...(Array.isArray(c.options) ? { options: c.options } : {}),
      })));
  return needsInputBody(
    def,
    {
      choices,
      questions,
      fields: {
        ...(Array.isArray(sc.possibleDuplicates) ? { possibleDuplicates: sc.possibleDuplicates } : {}),
        ...parts?.fields,
      },
      ...(parts?.hint ? { hint: parts.hint } : {}),
    },
    sc,
  );
}

/** Тело 200 needs_input: операции нет, подтверждать нечего (DECISIONS2 #5). */
export function needsInputBody(
  def: WorkflowDef,
  parts: NeedsInputParts,
  sc: Record<string, unknown>,
): Record<string, unknown> {
  const path = workflowPath(def);
  return {
    status: "needs_input",
    resource: def.resource,
    ...(def.action ? { action: def.action } : {}),
    path,
    choices: parts.choices ?? [],
    questions: parts.questions ?? [],
    ...parts.fields,
    summary: summaryOf(sc),
    notes: strings(sc.notes),
    hint:
      parts.hint ??
      `Ничего не создано и операции нет: уточните поля тела (варианты — в choices) и повторите POST ${path}.`,
  };
}

/**
 * Предпросмотр нашёл уже созданный объект (поступление по той же ТОРГ-12, карточку того же артикула, ЭДВС по той же
 * комплектации) — 200 already_applied без операции: второй объект не создаётся. Расхождения с запросом — warnings.
 */
export function alreadyExists(
  def: WorkflowDef,
  sc: Record<string, unknown>,
): Record<string, unknown> | undefined {
  // Перечень документов — ответ подготовки («ЭДВС по комплектации уже есть»).
  const documents =
    def.prepare && Array.isArray(sc.documents) ? (sc.documents as Array<Record<string, unknown>>) : undefined;
  const id =
    typeof sc.ref === "string"
      ? sc.ref
      : documents?.length === 1 && typeof documents[0]!.Ref_Key === "string"
        ? documents[0]!.Ref_Key
        : undefined;
  if (!documents && (sc.existing !== true || sc.created !== false || !id)) return undefined;
  const target = getResource(def.target)!;
  const problem = typeof sc.problem === "string" && sc.problem ? sc.problem : undefined;
  const differs = documents?.filter((d) => d.incomplete === true) ?? [];
  return {
    status: "already_applied",
    outcome: "already_applied",
    resource: target.name,
    ...(id ? { id, path: `${resourcePath(target)}/${id}` } : { path: resourcePath(target) }),
    existing: documents
      ? { documents }
      : isObject(sc.existingReceipt)
        ? sc.existingReceipt
        : Object.fromEntries(
            ["ref", "number", "date", "code", "description", "posted"]
              .filter((k) => sc[k] !== undefined)
              .map((k) => [k, sc[k]]),
          ),
    notes: [
      typeof sc.note === "string" && sc.note
        ? sc.note
        : `${def.title}: такой объект в 1С уже есть — новый не создаётся.`,
    ],
    warnings: [
      ...(problem ? [{ code: "existing_differs", detail: problem }] : []),
      ...differs.map((d) => ({ code: "existing_differs", detail: String(d.warning ?? "") })),
    ],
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
export function isEditing(def: Pick<WorkflowDef, "resource" | "action">) {
  return (
    def.resource === "operation-entries" ||
    !!(def.action && itemActions[def.action] && def.action !== "copy") ||
    def.action === "patch"
  );
}
export function toolCard(def: WorkflowDef, sc: Record<string, unknown>, planned: ToolStep[]): ToolCard {
  // Список шагов инструмента; не список (строка, имя набора) — один шаг с заголовком сценария.
  const editing = isEditing(def);
  const titles = editing
    ? [def.title]
    : Array.isArray(sc.willCreate)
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
      op: editing ? "patch" : "create",
      method: editing ? "PATCH" : "POST",
      path: r ? resourcePath(r) : resourcePath(getResource(def.resource)!),
      title,
      ...(step.plannedId ? { plannedId: step.plannedId } : {}),
    };
  });
  if (titles.length && def.extraSteps) steps.push(...def.extraSteps(sc));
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
  const notes = [...def.notes, ...strings(sc.notes)].map((n) =>
    inputs[def.tool] ? humanError(n, "Проверьте реквизиты перед подтверждением.") : n,
  );
  const doc = named.find((s) => s.name && def.stepResource(s.name) === def.target);
  return {
    title: editing
      ? def.title
      : `${def.title}: создать${getResource(def.target)!.kind === "document" ? " (без проведения)" : ""}`,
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
    hint: `Повторите POST ${workflowPath(def)} с тем же телом и покажите новую карточку пользователю.`,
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

/**
 * Повтор confirm инструмента без ветки повтора server.ts (noToolReplay, create_kitting_edvs) — исход по журналу
 * (write.operation.status), запись не вызывается: создано и подтверждено чтением (succeeded, found_reconciled) —
 * результат по ссылке журнала; ничего не ушло (prepared) — undefined, обычный confirm; иначе — 409 operation_conflict
 * без повторной отправки (операция остаётся outcome_unknown).
 */
export function journalOutcome(
  def: WorkflowDef,
  plan: ToolCallPlan,
  status: Record<string, unknown>,
): ToolOutcome | undefined {
  const state = String(status.status ?? "");
  if (state === "prepared") return undefined;
  if ((state === "succeeded" || state === "found_reconciled") && typeof status.ref === "string")
    return toolOutcome(def, plan, {
      content: [],
      structuredContent: {
        created: true,
        reconciled: true,
        ...Object.fromEntries(
          ["ref", "number", "posted", "catalogUpdates"]
            .filter((k) => status[k] !== undefined)
            .map((k) => [k, status[k]]),
        ),
      },
    });
  const saved = typeof status.savedRef === "string" ? status.savedRef : undefined;
  const problem = typeof status.problem === "string" && status.problem ? status.problem : undefined;
  return {
    status: "outcome_unknown",
    problem: new ProblemError({
      code: "operation_conflict",
      what:
        `Исход записи не подтверждён журналом ${def.tool} (${state || "состояние неизвестно"}${problem ? `: ${problem}` : ""}).` +
        " Повторно не отправляем: этот инструмент повтор сам не досверяет.",
      hint:
        `Сверьте документ в 1С${saved ? ` (${resourcePath(getResource(def.target)!)}/${saved})` : ""} и при необходимости ` +
        "исправьте его там; нужна новая запись — новый предпросмотр.",
      details: {
        toolStatus: state,
        resend: false,
        ...(saved ? { savedRef: saved } : {}),
        ...(Array.isArray(status.catalogUpdates) ? { catalogUpdates: status.catalogUpdates } : {}),
      },
      status: 409,
    }),
  };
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
  // Назначенная в предпросмотре ссылка документа-результата (журнал инструмента).
  const plannedDoc = plan.steps.find((s) => s.name && def.stepResource(s.name) === def.target)?.plannedId;
  // Уже есть объект по той же накладной / артикулу / комплектации: наш (назначенная ссылка) — запись дошла раньше.
  const existingOwn =
    !result.isError &&
    sc.created === false &&
    sc.existing === true &&
    !sc.problem &&
    sc.incomplete !== true &&
    typeof sc.ref === "string" &&
    !!plannedDoc &&
    sc.ref.toLowerCase() === plannedDoc.toLowerCase();
  const updated = isEditing(def) && sc.updated === true;
  if (result.isError || (sc.created !== true && !existingOwn && !updated)) {
    // Сначала — «запись могла дойти»: черновик ЭДВС уже записан, а карточка изменилась (needsNewCard + incomplete),
    // ручная сверка (manualReview) — это не «в 1С ничего не ушло».
    if (
      UNCERTAIN.has(String(sc.outcome)) ||
      sc.incomplete === true ||
      sc.unknown === true ||
      sc.manualReview === true
    )
      return {
        status: "outcome_unknown",
        problem: uncertainProblem(
          (typeof sc.problem === "string" && sc.problem) || textOf(result) || "Исход записи неизвестен.",
          {
            ...(sc.outcome ? { toolOutcome: sc.outcome } : {}),
            ...(typeof sc.savedRef === "string" ? { savedRef: sc.savedRef } : {}),
            ...(steps ? { operationSteps: steps } : {}),
          },
        ),
      };
    if (sc.needsNewCard === true) return { status: "failed", problem: staleProblem(def, textOf(result)) };
    if (!result.isError && sc.existing === true && typeof sc.ref === "string")
      // Объект уже был в 1С (другая запись): новый не создан, повторять нечего.
      return {
        status: "failed",
        problem: new ProblemError({
          code: "operation_conflict",
          what:
            ((typeof sc.problem === "string" && sc.problem) ||
              (typeof sc.note === "string" && sc.note) ||
              "Такой объект в 1С уже есть.") + " Новый объект не создан.",
          hint: `Откройте существующий: GET ${resourcePath(getResource(def.target)!)}/${sc.ref}.`,
          details: { existing: { ref: sc.ref, ...(sc.number ? { number: sc.number } : {}) } },
          status: 409,
        }),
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
        ["ref", "number", "date", "total", "posted", "code", "description"]
          .filter((k) => sc[k] !== undefined)
          .map((k) => [k, sc[k]]),
      );
  const ref =
    doc.ref ??
    (updated
      ? plan.args.basisRef && def.action === "link-import-receipt"
        ? plan.args.basisRef
        : plan.args[
            itemActions[def.action === "patch" ? "patch:" + def.resource : (def.action ?? "")]?.[1] ??
              "documentRef"
          ]
      : undefined);
  const id = typeof ref === "string" ? ref : undefined;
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
    reconciled: sc.reconciled === true || sc.replayed === true || existingOwn,
    result: {
      outcome: "applied",
      resource: def.target,
      id,
      posted: doc.posted === true,
      steps: (plan.steps.length ? plan.steps : [{}]).map(() => ({
        op: updated ? ("patch" as const) : ("create" as const),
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
        ...Object.fromEntries(
          (def.resultFields ?? []).filter((k) => sc[k] !== undefined).map((k) => [k, sc[k]]),
        ),
        ...(strings(sc.notes).length ? { notes: strings(sc.notes) } : {}),
        ...(existingOwn ? { existing: true } : {}),
        ...(sc.replayed === true ? { toolReplayed: true } : {}),
      },
      ...(isObject(sc.verification) ? { verification: sc.verification as unknown as WriteCheck } : {}),
    },
  };
}
