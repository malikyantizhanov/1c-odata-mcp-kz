import { completeFromHistory } from "./complete-from-history.js";
import { isDocumentHistorySet } from "./document-history.js";
import { z } from "zod";
import { tengeRef } from "../../tools/write-kz.js";
import { prepareRates, lineRatePicks } from "./vat-options.js";
import {
  bindingFor,
  contractRequiredForOperation,
  documentFields,
  guideFor,
  pointer,
  type Issue,
} from "./document-fields.js";
import { incomingEsfWithoutReceipt } from "./incoming-esf.js";
import { linkedDocuments } from "./linked-documents.js";
import { combineSections } from "./submitted-lines.js";
import { tradeRequirements } from "./trade-requirements.js";
import { monthLastDay } from "../../tools/payroll-data.js";
import { payrollRequirements } from "./payroll-requirements.js";
import { HR_ROW_SETS, HR_ROW_TABLE, completeHrRowPair, projectHrDraft } from "./hr-projection.js";
import { paymentDraft } from "./payment-draft.js";
import {
  applyBasisBankAccount,
  applyInvoiceBreakdown,
  BREAKDOWN as PAYMENT_BREAKDOWN,
  ROW_CONTRACT as PAYMENT_ROW_CONTRACT,
  expectedPaymentOperation,
  verifyInvoiceBasisRefs,
} from "./payment-basis.js";
import { applyBasisCurrency } from "./basis-currency.js";
import { assessInvoiceVat } from "./invoice-vat-evidence.js";
import { applySettlementAccounts } from "./settlement-accounts.js";
import { minorUnits } from "../../odata/document-totals.js";
import { checkDraft, checkMapped } from "./draft-check.js";
import { normalizeQuickFxDraft } from "./fx-alias.js";
import { decimalAmount, productCents } from "../../odata/decimal-input.js";
import { fieldValuesView } from "./field-values-view.js";
import { collectOptions, comparableDocuments, evidenceOptions, sourceDocument } from "./field-options.js";
import type { Connection } from "../../context.js";
import { ProblemError } from "../../errors.js";
import { withReadOnlyCall } from "../../odata/read-only-scope.js";
import { withReadScope } from "../../odata/read-scope.js";
import { applyStatementDate, kzNow } from "../../odata/kz-time.js";
import { guidValue, EMPTY_GUID } from "../../odata/guid.js";
import { odataGuid } from "../../odata/query.js";
import { TRANSFER_BASIS, TRANSFERS } from "../../tools/payroll-write.js";
import { CATALOG_FIELDS, DOCUMENT_FIELDS } from "../registry/common.js";
import { isPoaText, POA_DOCUMENT, suggestPoaSupplier } from "../../tools/poa-supplier.js";
import { suggestPoaTerm } from "../../tools/poa-term.js";
import { CATALOGS, isBankVoucher } from "../../config/mapping.js";
import { requiresBankSettlement } from "../../odata/bank-document-amounts.js";
import { nomenclatureBatch } from "./candidates.js";
import { findCatalogEntity } from "./resolve.js";
import {
  getResource,
  type ResourceDef,
  resolveCandidates,
  resolveResource,
  resourcePath,
  resourceForEntitySet,
} from "../registry/index.js";
import { getResourceItem, listResource } from "../engine.js";
import { findLinkedPayments } from "../linked-payments.js";
import { isPaymentHistorySet, paymentContext, type PaymentHistory } from "../payment-context.js";
import { describeResource } from "../describe.js";
import { workflowOf, workflowArgs, workflowBodySchema, workflowPath } from "../workflows.js";
import { aliasFor, keyOf, normalizeWorkflow } from "../normalize-workflow.js";
import { humanError, humanLabel } from "../human-errors.js";
import { fillDocumentUnits } from "../document-units.js";
import { toOnec } from "../mapping.js";
import { assertReferenceValues, assertContractExists } from "../../odata/ref-values.js";
import { itemActions } from "../workflow-inputs.js";
import { KZ_FLOW_BY_SET } from "../../tools/kz-flow.js";
import { prepareDocumentDraft, prepareDocSpec } from "./index.js";
import { Lookups, display, fieldKey, refs, textOf } from "./lookups.js";
import { isOrganizationPolicySet, organizationPolicy } from "./organization-policy.js";
import { applyLineAmounts, paymentCopyDraft, sourcePayment } from "../source-payment.js";
import { paymentAllocationPreview, type PaymentAllocationPreview } from "../payment-allocation-preview.js";
import { activeDocument, activeDocuments } from "../../odata/active-documents.js";
import type { FieldPick } from "./candidates.js";

export const prepareRequest = z
  .object({
    target: z.string().trim().min(1).optional(),
    documentType: z.string().trim().min(1).optional(),
    action: z.enum(["create", "patch", "post", "unpost", "delete", "copy"]).default("create"),
    id: z.string().trim().min(1).optional(),
    organization: z.string().trim().optional(),
    date: z.iso.date().optional(),
    draft: z.record(z.string(), z.unknown()).default({}),
    limit: z.number().int().min(1).max(10).default(7),
    owner: z.string().trim().min(1).optional(),
    findEntity: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .optional()
      .describe("Название или ссылка элемента справочника, для контрагента также БИН/ИИН. Только поиск."),
  })
  .strict();
type Row = Record<string, unknown>;
type Spec = {
  name: string;
  onecName?: string;
  type?: string;
  ref?: string;
  refOnec?: string;
  allowedValues?: string[];
  aliases?: readonly string[];
  required?: boolean;
};
const aliases: Record<string, string> = {
  invoice: "quick-invoice",
  services_sale: "quick-sale",
  goods_sale: "quick-sale",
  services_receipt: "services-receipt",
  "счет покупателю": "quick-invoice",
  "счет на оплату покупателю": "quick-invoice",
  "счет от поставщика": "supplier-invoice",
  "платежное поручение исходящее": "payment-orders-outgoing",
  "перечисление в фонды": "fund-transfer",
  "счет на оплату": "quick-invoice",
  "акт выполненных работ": "quick-sale",
  "поступление товаров": "purchases",
  receipt: "purchases",
  "goods-receipt": "purchases",
  "supplier-receipt": "purchases",
  "purchase-receipt": "purchases",
  "платежное поручение": "payment-orders-outgoing",
  командировка: "business-trips",
  "прием на работу": "hirings",
  "кадровое перемещение": "transfers",
  увольнение: "dismissals",
  пко: "cash-receipts",
  рко: "cash-payments",
  "payment-order-outgoing": "payment-orders-outgoing",
  "bank-payment": "bank-payments",
  "bank-receipt": "bank-receipts",
  "cash-payment": "cash-payments",
  "cash-receipt": "cash-receipts",
};
const specialized: Record<string, string> = {
  "customer-invoices": "quick-invoice",
  sales: "quick-sale",
  "supplier-invoices": "supplier-invoice",
  "payout-statements": "payroll-statement",
  accruals: "payroll",
  "pension-transfers": "fund-transfer",
  "social-transfers": "fund-transfer",
  "single-payment-transfers": "fund-transfer",
  "powers-of-attorney": "power-of-attorney",
  kitting: "create-kitting",
  "e-invoices": "esf-draft",
  "service-acts": "avr-draft",
  snt: "snt-draft",
  "vat-offset-notices": "vat-offset-notice",
  counterparties: "create-counterparty",
  contracts: "create-contract",
  items: "create-item",
  "bank-accounts": "create-bank-account",
  banks: "create-bank",
  "contact-persons": "create-contact-person",
  securities: "create-security",
  "reconciliation-acts": "reconciliation",
};
const funds: Record<string, string> = {
  "pension-transfers": "opv",
  "social-transfers": "so",
  "single-payment-transfers": "ep",
};
const row = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const enumLabel = (v: string) =>
  (
    ({
      opv: "Обязательные пенсионные взносы",
      opvr: "Пенсионные взносы работодателя",
      oppv: "Профессиональные пенсионные взносы",
      so: "Социальные отчисления",
      ep: "Единый платёж",
      vosms: "Взносы ОСМС",
      oosms: "Отчисления ОСМС",
      cash: "Наличными",
      bank: "Через банк",
      vacation: "Отпуск",
      compensation: "Компенсация",
      dismissal: "Увольнение",
      service: "Услуга",
      goods: "Товар",
      auto: "Автоматически",
      tenge: "В тенге",
      basis: "По основанию",
      counterparty: "Контрагент",
      organization: "Организация",
    }) as Record<string, string>
  )[v] ?? (/^[0-9%]+$/.test(v) ? v : humanLabel(v));
const invalid = (what: string) => new ProblemError({ code: "invalid_value", what, status: 422 });

function copyPaymentFacts(source: Row, args: Row, date: string): Row | undefined {
  // The copy command's open-ended fields/lines schema does not resolve new references.
  const out: Row = { ...source, Date: date };
  if (Array.isArray(args.lines) && args.lines.length) {
    const adjusted = applyLineAmounts(source, args.lines);
    if (!adjusted) return;
    out.РасшифровкаПлатежа = adjusted;
  }
  const edits = { ...row(args.changes), ...row(args.fields) };
  for (const [key, value] of Object.entries(edits)) {
    if (["Date", "date", "Дата", "Комментарий"].includes(key) || value === source[key]) continue;
    const ref = guidValue(value);
    if (ref && ref === guidValue(source[key])) continue;
    if (
      (key === "НазначениеПлатежа" && typeof value === "string") ||
      (key === "КодНазначенияПлатежа" && typeof value === "string" && /^\d{3}$/.test(value)) ||
      (key === "КодБК" && typeof value === "string" && /^\d{6}$/.test(value)) ||
      (key === "СуммаДокумента" && typeof value === "number" && Number.isFinite(value) && value >= 0)
    )
      out[key] = value;
    else return;
  }
  return out;
}

export function prepareRest(conn: Connection, body: unknown, header?: string) {
  return withReadOnlyCall("onec.prepare", async () => {
    const parsed = prepareRequest.safeParse(body);
    if (!parsed.success) {
      if (parsed.error.issues.some((issue) => issue.path[0] === "findEntity"))
        throw new ProblemError({
          code: "invalid_value",
          param: "findEntity",
          what: "Значение для поиска должно быть строкой от 1 до 300 символов.",
        });
      throw invalid("Проверьте вид документа, действие, дату и количество вариантов от 1 до 10.");
    }
    const { value } = await withReadScope(conn.client, () => prepare(conn, parsed.data, header));
    return value;
  });
}
async function prepare(conn: Connection, input: z.infer<typeof prepareRequest>, header?: string) {
  const started = performance.now();
  const { action, limit } = input;
  let draft = input.draft;
  const requested = input.target ?? input.documentType;
  if (!requested) throw invalid("Укажите вид документа или справочник.");
  if (input.findEntity !== undefined) {
    const resource = requested.replace(/^\/?v1\/catalogs\//, "");
    if (
      (resource !== "counterparties" && resource !== "items" && resource !== "contracts") ||
      action !== "create" ||
      input.id ||
      Object.keys(draft).length
    )
      throw new ProblemError({
        code: "invalid_value",
        param: "findEntity",
        what: "Для отдельного поиска выберите справочник контрагентов, номенклатуры или договоров.",
      });
    return findCatalogEntity(conn, resource, input.findEntity, limit, input.owner, input.organization);
  }
  if (input.owner !== undefined)
    throw new ProblemError({
      code: "invalid_value",
      param: "owner",
      what: "Отдельный владелец указывается только при поиске договора.",
    });
  const raw = requested
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/^\/?v1\//, "");
  // «purchase», «sales_invoice»: то же имя ресурса в единственном числе или с подчёркиванием.
  const name =
    [raw, raw.replaceAll("_", "-")]
      .flatMap((n) => [n, n + "s", n.replace(/y$/, "ies")])
      .map((n) => aliases[n] ?? n)
      .find((n) => getResource(n)) ?? raw;
  const available = await conn.available();
  const native = /^(Document|Catalog)_[\p{L}\d_]+$/u.test(requested) && available.has(requested);
  const doc = requested.startsWith("Document_");
  // Документ вне реестра (оплата картой, больничный лист) пишет общий инструмент create_document/update_document:
  // своего раздела REST у него нет. Справочник вне реестра только читается.
  const custom: ResourceDef | undefined = native
    ? {
        name: requested,
        title: humanLabel(requested),
        kind: doc ? "document" : "catalog",
        group: doc ? "documents" : "catalogs",
        onecNames: [requested],
        aliases: [],
        wave: 1,
        actions: [],
        methods: doc ? ["list", "get", "create", "patch"] : ["list", "get"],
        fields: doc ? DOCUMENT_FIELDS : CATALOG_FIELDS,
        filters: [],
        sorts: [],
      }
    : undefined;
  const first =
    getResource(name) ??
    resourceForEntitySet(requested) ??
    resolveResource(name, { allowFuzzy: false })?.resource ??
    getResource(aliases[prepareDocSpec(requested)?.kind ?? ""] ?? "") ??
    custom;
  if (!first) {
    const near = resolveCandidates(raw).map((c) => `${c.name} (${c.title})`);
    throw invalid(
      `Вид документа или справочник «${requested}» не найден. ` +
        (near.length ? `Похожие: ${near.join(", ")}. ` : "") +
        "Можно передать название документа из 1С: «Поступление товаров и услуг».",
    );
  }
  const fundEntry =
    first.name === "fund-transfer"
      ? Object.entries(TRANSFERS).find(([fund, entry]) =>
          draft.fund
            ? fund === draft.fund
            : typeof draft.kind === "string" && Object.hasOwn(entry.kinds, draft.kind),
        )
      : undefined;
  const dest = fundEntry
    ? Object.keys(funds).find((k) => funds[k] === fundEntry[0])
    : first.kind === "workflow"
      ? workflowOf(first.name)?.target
      : first.name;
  const r = getResource(dest ?? "") ?? custom;
  if (!r || !["document", "catalog"].includes(r.kind)) throw invalid("Выберите документ или справочник.");
  const wfName =
    r.name === "manual-entries" && draft.entries && draft.documentRef
      ? "operation-entries"
      : first.kind === "workflow"
        ? first.name
        : specialized[r.name];
  const folder =
    r.kind === "catalog" && action === "create" && (draft.isFolder === true || draft.ЭтоГруппа === true);
  const info = await describeResource(r, conn);
  const set = info.entitySet ?? r.onecNames[0]!;
  const supplied = {
    ...row(draft.header),
    ...row(draft.fields),
    ...row(draft.attributes),
    ...draft,
  };
  // Native document inputs may include an explicit operation beyond the shorthand workflow.
  // Keep explicit workflows and fund-specific handlers on their own constrained schemas.
  const nativeOperation =
    first.kind === "document" &&
    r.methods.includes("create") &&
    !!info.entitySet &&
    !!KZ_FLOW_BY_SET.get(set)?.enums?.ВидОперации &&
    !funds[r.name] &&
    (Object.hasOwn(supplied, "ВидОперации") || Object.hasOwn(supplied, "operation")) &&
    (requested.startsWith("Document_") || !!draft.tables || !!draft.fields);
  const def = action === "create" && !folder && !nativeOperation && wfName ? workflowOf(wfName) : undefined;
  const target = {
    kind: r.kind,
    resource: r.name,
    group: r.group,
    path: resourcePath(r),
    ...(def ? { workflow: def.resource } : {}),
    entitySet: set,
    title: r.title,
    action,
  };
  const metadata = await conn.getMetadata();
  const meta = metadata.entities.get(set);
  const schema = def ? workflowBodySchema(def) : undefined;
  const sections = combineSections(draft, def?.resource);
  if (
    def?.resource === "payroll" &&
    typeof draft.ПериодРегистрации === "string" &&
    /^\d{4}-(0[1-9]|1[0-2])-01(?:T00:00:00)?$/.test(draft.ПериодРегистрации)
  ) {
    const period = draft.ПериодРегистрации.slice(0, 7);
    if (draft.period !== undefined && draft.period !== period) {
      sections.issues.push({
        path: "/draft/period",
        code: "conflict",
        message: "Указаны разные месяцы начисления зарплаты.",
      });
    }
    sections.draft = { ...draft, period };
    delete sections.draft.ПериодРегистрации;
  }
  draft = sections.draft;
  // Курс/кратность для quick-sale/quick-invoice: синонимы 1С и legacy — в канонический
  // rate/multiplier до любой валидации и типизации. Дубликаты с разными значениями,
  // нечисловые значения и кратность без курса — блокирующая проблема, а не тихий пропуск.
  const quickFx = normalizeQuickFxDraft(draft, def?.resource);
  draft = quickFx.draft;
  const parameters =
    r.kind === "document" && ["create", "copy", "patch"].includes(action)
      ? documentFields(
          metadata,
          info,
          set,
          action,
          draft,
          def && schema ? { name: def.resource, schema } : undefined,
        )
      : undefined;
  const validationIssues: Issue[] = [...sections.issues, ...quickFx.issues];
  // Кадровые документы: естественные имена (employee/сотрудник, startDate/from, destination/место
  // назначения…) — в точные реквизиты 1С до построения схемы. Только опубликованные колонки этой базы.
  if (!def && action === "create" && HR_ROW_SETS.has(set) && metadata.entities.has(set)) {
    const hrHeader = new Set((metadata.entities.get(set)?.properties ?? []).map((p) => p.name));
    const hrTables = new Map<string, Set<string>>();
    for (const t of info.tables) {
      const cols = metadata.entities.get(`${set}_${t.name}`)?.properties.map((p) => p.name);
      if (cols) hrTables.set(t.name, new Set(cols));
    }
    const projected = projectHrDraft(draft, { header: hrHeader, tables: hrTables }, set);
    draft = projected.draft;
    validationIssues.push(...projected.issues);
  }
  if (
    def?.resource === "reconciliation" &&
    typeof draft.from === "string" &&
    typeof draft.to === "string" &&
    draft.from > draft.to
  )
    validationIssues.push({
      path: "/draft/to",
      code: "invalid_range",
      message: "Начало периода сверки позже окончания. Уточните даты периода.",
    });
  // Явная нулевая ссылка на договор при необязательном договоре — намеренное
  // отсутствие, а не ошибка: resolve ниже отметит её «намеренно» и ничего не подставит.
  let contractExplicitEmpty = false;
  if (parameters) {
    const allocation = paymentDraft(parameters, draft);
    const checked = allocation.issues.length ? allocation : checkDraft(parameters, allocation.draft);
    validationIssues.push(...checked.issues);
    draft = checked.draft;
    if (
      action === "create" &&
      (isPaymentHistorySet(set) || r.name === "cash-payments" || r.name === "cash-receipts") &&
      !!parameters.operation &&
      !contractRequiredForOperation(parameters.operation) &&
      !parameters.header.some((b) => b.key === "contract" && b.param.required)
    ) {
      const scopes: Row[] = [draft];
      for (const container of ["fields", "header", "attributes"]) {
        const nested = draft[container];
        if (nested && typeof nested === "object" && !Array.isArray(nested)) scopes.push(nested as Row);
      }
      const basisIn = (scope: Row) =>
        Object.keys(scope).some((key) => {
          if (scope[key] === undefined || scope[key] === null || scope[key] === "") return false;
          if (key === "basis" || key === "basisRef") return true;
          return bindingFor(parameters.header, key)?.key === "basis";
        });
      if (draft.basis === undefined && !scopes.some(basisIn)) {
        const stripped = new Set<string>();
        const stripScope = (scope: Row, prefix: string) => {
          for (const key of Object.keys(scope)) {
            if (bindingFor(parameters.header, key)?.key !== "contract") continue;
            if (guidValue(scope[key]) !== EMPTY_GUID) continue;
            delete scope[key];
            stripped.add(prefix + "/" + pointer(key));
          }
        };
        stripScope(draft, "/draft");
        for (const container of ["fields", "header", "attributes"]) {
          const nested = draft[container];
          if (nested && typeof nested === "object" && !Array.isArray(nested))
            stripScope(nested as Row, "/draft/" + container);
        }
        if (stripped.size) {
          contractExplicitEmpty = true;
          for (let i = validationIssues.length - 1; i >= 0; i--) {
            const issue = validationIssues[i]!;
            if (issue.code === "invalid_type" && stripped.has(issue.path)) validationIssues.splice(i, 1);
          }
        }
      }
    }
  }
  const sourceHeader = parameters ? supplied : draft;
  const declaredDate = textOf(sourceHeader.date ?? sourceHeader.Дата ?? sourceHeader.Date);
  const payrollDate =
    def?.resource === "payroll" &&
    typeof draft.period === "string" &&
    /^\d{4}-(0[1-9]|1[0-2])$/.test(draft.period)
      ? monthLastDay(draft.period)
      : undefined;
  const requestedDate = input.date || declaredDate;
  if (payrollDate && requestedDate && requestedDate !== payrollDate)
    validationIssues.push({
      path: "/date",
      code: "invalid_period",
      expected: payrollDate,
      message:
        "При начислении зарплаты за этот период документ получит дату " +
        payrollDate +
        ". Уточните месяц или дату начисления.",
    });
  const date = requestedDate || payrollDate || kzNow().date;
  if (!z.iso.date().safeParse(date).success) throw invalid("Нужна календарная дата в формате ГГГГ-ММ-ДД.");
  const orgInDraft = textOf(
    sourceHeader.organization ??
      sourceHeader.organizationRef ??
      sourceHeader.Организация_Key ??
      sourceHeader.Организация,
  );
  const org = input.organization ?? (orgInDraft || header);
  if (parameters && action === "create") {
    if (input.date && declaredDate && declaredDate !== input.date)
      validationIssues.push({
        path: "/date",
        code: "conflict",
        message: "Указаны разные даты документа. Выберите одну дату.",
      });
    if (
      input.organization &&
      orgInDraft &&
      guidValue(input.organization) &&
      guidValue(orgInDraft) &&
      guidValue(input.organization) !== guidValue(orgInDraft)
    )
      validationIssues.push({
        path: "/organization",
        code: "conflict",
        message: "Указаны разные организации. Уточните, в какой из них создать документ.",
      });
  }
  const lookup = new Lookups(
    conn,
    available,
    limit,
    date,
    /Поставщик/iu.test(parameters?.operation ?? "") ||
      (!/Покупател/iu.test(parameters?.operation ?? "") &&
        /purchases|supplier|payments|orders-outgoing/.test(r.name)),
  );
  const vatOptions = parameters ? await prepareRates(conn, parameters, draft, validationIssues) : undefined;
  const { known, candidates } = lookup;
  const fields: Row[] = [],
    lines: Row[] = [],
    questions: Row[] = [],
    actions: Row[] = [],
    notes: string[] = [];
  const ask = (field: string, label: string, text = "Уточните значение поля «" + label + "».") => {
    if (questions.some((q) => q.field === field)) return;
    questions.push({
      field,
      label,
      text,
      options: (candidates[field] ?? []).map((h) => ({
        id: h.guid,
        label: display(h),
      })),
    });
  };
  let writeWith: Row | undefined;
  let pendingPayee: { value: unknown; required: boolean } | undefined;
  let currentLines: Row | undefined;
  let possibleDuplicates: Row[] = [];
  const bankDocument = isPaymentHistorySet(set);
  const cashDocument = r.name === "cash-payments" || r.name === "cash-receipts";
  let verifiedPaymentSource: Row | undefined;
  let allocationPreview: PaymentAllocationPreview | undefined;
  let verifiedSource: Row | undefined;
  const resolvedFields: Row = {};
  const showPaymentHistory = bankDocument && ["create", "patch", "copy"].includes(action);
  let paymentSource: (() => Promise<Row | undefined>) | undefined;
  const paymentFacts = async (): Promise<PaymentHistory | undefined> => {
    if (!showPaymentHistory) return;
    try {
      const source = await paymentSource?.();
      if (source) {
        const history = await paymentContext(conn, set, source);
        if (history) return history;
      }
      return {
        similarPayments: [],
        paymentHistory: {
          status: "insufficient_context",
          needsChoice: true,
          reason: "Недостаточно подтверждённых реквизитов платежа для сравнения.",
        },
      };
    } catch {
      return {
        similarPayments: [],
        paymentHistory: {
          status: "unavailable",
          needsChoice: true,
          reason: "Не удалось прочитать историю платежей.",
        },
      };
    }
  };
  const finish = async (missing = false) => {
    if (validationIssues.length) {
      writeWith = undefined;
      for (const issue of validationIssues) {
        const field = parameters?.header.find((b) => b.param.path === issue.path);
        if (field && issue.code === "required") field.param.required = true;
        ask(issue.path, field?.param.label ?? "Реквизит", issue.message);
      }
    }
    if (set === POA_DOCUMENT && writeWith)
      await suggestPoaSupplier(conn, action, writeWith, fields, notes, verifiedSource);
    if (set === POA_DOCUMENT && action === "create" && writeWith) {
      const term = await suggestPoaTerm(conn, row(writeWith.args), lookup.org, date, fields, notes);
      if (term) {
        writeWith = undefined;
        ask("validUntil", "Действует до", term);
      }
    }
    const payments = await paymentFacts();
    const validInput =
      !validationIssues.length || validationIssues.every((issue) => issue.code === "required");
    const related =
      parameters && validInput
        ? await comparableDocuments(
            conn,
            parameters,
            lookup,
            fields,
            lines,
            date,
            verifiedSource,
            resolvedFields,
            writeWith,
          )
        : undefined;
    // Учётная политика организации на дату — рядом с историей, только для документов
    // с доказанной организацией и датой. Без точного фильтра запросов нет; блок — только
    // справка для решения, в draft/writeWith ничего не добавляет.
    const policy =
      parameters && r.kind === "document" && info.entitySet && isOrganizationPolicySet(set) && lookup.org
        ? await organizationPolicy(conn, {
            organization: lookup.org,
            date,
          }).catch(() => undefined)
        : undefined;
    if (parameters) {
      const requiredNames = new Set(fields.filter((f) => f.required === true).map((f) => f.field));
      for (const b of parameters.header)
        if (requiredNames.has(b.key) || requiredNames.has(b.param.input)) b.param.required = true;
    }
    const extra = parameters
      ? {
          fieldGuide: guideFor(parameters),
          fieldOptions: evidenceOptions(
            parameters,
            lookup,
            collectOptions(parameters, lookup, fields, lines, draft),
            payments?.similarPayments ?? [],
            (related?.similarDocuments ?? []).map((d) => ({ ...d })),
            resolvedFields,
          ),
          fieldValues: !validInput
            ? []
            : fieldValuesView(parameters, lookup, fields, lines, draft, date, !!(input.date || declaredDate)),
          ...(validationIssues.length ? { validationIssues } : {}),
          ...(verifiedSource && !bankDocument ? { sourceDocument: sourceDocument(verifiedSource, set) } : {}),
          ...related,
          ...(policy ? { organizationPolicy: policy } : {}),
        }
      : undefined;
    let linked;
    let verifiedInvoice: { entitySet: string; document: Row } | undefined;
    // Confirmed contracts for the single proven allocation row: the row keeps
    // no invented contract, but the user sees the active variants to pick from.
    // A questionKey also seeds the follow-up question with the same options.
    const suggestRowContracts = async (basisId: string, questionKey?: string): Promise<void> => {
      if (!parameters || !extra) return;
      const key = "lines[0].contract";
      const pick = await lookup.pick("contract", undefined, undefined, key).catch(() => undefined);
      const hits = [...(pick?.candidates ?? [])];
      if (!hits.length && pick && guidValue(pick.guid))
        hits.push({
          guid: guidValue(pick.guid)!,
          name: pick.name ?? lookup.known[guidValue(pick.guid)!] ?? guidValue(pick.guid)!,
          score: 1,
        });
      const live = hits.filter((h) => guidValue(h.guid));
      if (!live.length) return;
      if (questionKey) {
        if (!lookup.candidates[questionKey]?.length) lookup.remember(questionKey, live);
        return;
      }
      const col = parameters.tables
        .get("РасшифровкаПлатежа")
        ?.find((b) => b.param.onec === "ДоговорКонтрагента_Key");
      if (!col) return;
      const table = resolvedFields["РасшифровкаПлатежа"];
      if (!Array.isArray(table) || table.length !== 1) return;
      const line = row(table[0]);
      if (guidValue(line["ДоговорКонтрагента_Key"])) return;
      const linkedId = guidValue(line["СчетНаОплату_Key"]);
      if (linkedId && linkedId !== basisId) return;
      const path = col.param.path.replace("/*/", "/0/");
      for (const h of live) {
        const value = guidValue(h.guid)!;
        if (!extra.fieldOptions.some((o) => o.path === path && o.value === value))
          extra.fieldOptions.push({
            path,
            value,
            label: display(h),
            source: "lookup",
          });
      }
      notes.push("В счёте-основании договор не указан: выберите договор строки из подтверждённых вариантов.");
    };
    if (bankDocument && action === "create" && !validationIssues.length) {
      const source = {
        ...row(draft.header),
        ...row(draft.fields),
        ...row(draft.attributes),
        ...draft,
      };
      linked = await findLinkedPayments(
        conn,
        set,
        lookup.org,
        source,
        lookup.party,
        (entitySet, document) => {
          verifiedInvoice = { entitySet, document };
        },
      ).catch(() => ({
        linkedPayments: [],
        linkedPaymentCheck: {
          status: "incomplete" as const,
          complete: false,
          needsChoice: true,
          explanation: "Не удалось завершить проверку связанных платежей. Сверьте оплаты по счёту.",
        },
      }));
      const check = linked?.linkedPaymentCheck;
      if (!linked && !verifiedInvoice && writeWith && extra && parameters) {
        const settled = await applySettlementAccounts({
          conn,
          schema: parameters,
          operation: resolvedFields.ВидОперации,
          org: lookup.org,
          counterparty: lookup.party,
          docCurrencyRef: guidValue(resolvedFields.ВалютаДокумента_Key) ?? lookup.currencyRef,
          tengeRef: lookup.tengeRef,
          proofRan: false,
          direct: { source, date },
          resolvedFields,
          writeWith: writeWith as { args: Row; rest: { body: Row } },
        });
        extra.fieldOptions.push(...settled.hints);
        notes.push(...settled.notes);
        if (settled.blocked) {
          writeWith = undefined;
          ask(settled.blocked.field, settled.blocked.label, settled.blocked.text);
        }
      }
      const invoiceCurrency = guidValue(verifiedInvoice?.document.ВалютаДокумента_Key);
      if (
        invoiceCurrency &&
        invoiceCurrency !== EMPTY_GUID &&
        lookup.currencyRef &&
        invoiceCurrency !== lookup.currencyRef
      ) {
        writeWith = undefined;
        ask("currency", "Валюта", "У платежа и счёта разные валюты. Уточните сумму и условия пересчёта.");
      }
      // A verified shortcut must survive the hand-off to the actual preview.
      // Do not attach an invoice to the whole document when only a split row was requested.
      if (
        check &&
        "basis" in check &&
        check.basis &&
        writeWith &&
        (source.basis !== undefined || source.basisRef !== undefined)
      ) {
        const basis = check.basis;
        const published = new Set(meta?.properties.map((p) => p.name));
        if (!published.has("ДокументОснование") || !published.has("ДокументОснование_Type")) {
          writeWith = undefined;
          ask(
            "basis",
            "Основание",
            "В этой базе нет подтверждённой пары полей для основания. Уточните табличную часть.",
          );
        } else {
          const linkedFields = {
            ДокументОснование: basis.id,
            ДокументОснование_Type: "StandardODATA." + basis.entitySet,
          };
          const args = row(writeWith.args);
          const rest = row(writeWith.rest);
          args.fields = { ...row(args.fields), ...linkedFields };
          rest.body = { ...row(rest.body), ...linkedFields };
          Object.assign(resolvedFields, linkedFields);
        }
      }
      if (check?.needsChoice) {
        if (draft.prepareAnotherPayment === true && check.status !== "unverified_basis") {
          check.needsChoice = false;
        } else {
          writeWith = undefined;
          const next =
            check.status === "found"
              ? "Нужен ещё один платёж по этому счёту? Подготовьте новый предпросмотр только после явного ответа бухгалтера (draft.prepareAnotherPayment=true)."
              : check.status === "incomplete"
                ? "Сверьте журнал или уточните, нужно ли подготовить новый платёж (draft.prepareAnotherPayment=true)."
                : "Уточните счёт-основание и организацию.";
          questions.unshift({
            field: "linkedPayments",
            label: "Связанные платежи",
            text: `${check.explanation} ${next}`,
            options: [],
          });
        }
      }
      // A header-only link leaves the contract, the allocation link/amounts,
      // the currency and the analytics behind. Fill the single proven
      // allocation row from the verified invoice card; never overwrite the
      // accountant's explicit rows, contract or partial amount.
      if (
        writeWith &&
        check &&
        "basis" in check &&
        check.basis &&
        verifiedInvoice &&
        parameters &&
        (source.basis !== undefined || source.basisRef !== undefined)
      ) {
        // Prove what the invoice card carries before it reaches the payment:
        // the named contract and the structural unit that may hold our bank
        // account. The user's own explicit row contract is verified the same
        // way, never overwritten; when nobody named a contract, one more
        // owner-scoped read may find the single confirmed compatible one.
        const draftBreakdown = row(source.tables)[PAYMENT_BREAKDOWN];
        const draftRows = Array.isArray(draftBreakdown)
          ? draftBreakdown
          : Array.isArray(source[PAYMENT_BREAKDOWN])
            ? (source[PAYMENT_BREAKDOWN] as unknown[])
            : [];
        const explicitRowContract =
          guidValue(row(draftRows[0])[PAYMENT_ROW_CONTRACT]) ?? guidValue(source[PAYMENT_ROW_CONTRACT]);
        const refs = lookup.org
          ? await verifyInvoiceBasisRefs(conn, {
              invoice: verifiedInvoice,
              paymentSet: set,
              org: lookup.org,
              counterparty: lookup.party ?? guidValue(verifiedInvoice.document.Контрагент_Key) ?? undefined,
              currencyRef: guidValue(resolvedFields.ВалютаДокумента_Key) ?? lookup.currencyRef ?? undefined,
              tengeRef: lookup.tengeRef,
              date,
              explicitContract: explicitRowContract ?? undefined,
            }).catch(() => undefined)
          : undefined;
        // Fill the payment header from the same verified invoice as the
        // allocation. Only do so after reading the active catalog card.
        if (
          writeWith &&
          !guidValue(resolvedFields.Контрагент_Key) &&
          !lookup.party &&
          requiresBankSettlement(set, textOf(resolvedFields.ВидОперации))
        ) {
          const cpBinding = parameters.header.find((b) => b.key === "counterparty");
          const cpOnec = cpBinding?.param.onec;
          const invoiceCp = guidValue(verifiedInvoice.document.Контрагент_Key);
          const invoiceOrg = guidValue(verifiedInvoice.document.Организация_Key);
          let provenName: string | undefined;
          let proven = false;
          if (
            cpOnec &&
            invoiceCp &&
            invoiceCp !== EMPTY_GUID &&
            invoiceOrg &&
            invoiceOrg !== EMPTY_GUID &&
            invoiceOrg === lookup.org
          ) {
            const cpSet = CATALOGS.counterparties.find((s) => available.has(s));
            if (cpSet) {
              const card = (await conn.client
                .getEntity(`${cpSet}(${odataGuid(invoiceCp)})`)
                .catch(() => undefined)) as Row | undefined;
              if (
                card &&
                guidValue(card.Ref_Key) === invoiceCp &&
                card.DeletionMark === false &&
                card.IsFolder !== true &&
                card["ЭтоГруппа"] !== true
              ) {
                proven = true;
                provenName = textOf(card.Description) || undefined;
                if (provenName) lookup.known[invoiceCp] = provenName;
              }
            }
          }
          if (proven && cpBinding && cpOnec && invoiceCp) {
            const args = row(writeWith.args);
            const restBody = row(writeWith.rest);
            const argsFields = { ...row(args.fields), [cpOnec]: invoiceCp };
            const restFields = { ...row(restBody.body), [cpOnec]: invoiceCp };
            args.fields = argsFields;
            restBody.body = restFields;
            resolvedFields[cpOnec] = invoiceCp;
            lookup.party = invoiceCp;
            const typeField = cpBinding?.param.compositeType;
            if (typeField) {
              const target = cpBinding?.param.target ?? "Catalog_Контрагенты";
              const type = "StandardODATA." + target.replace(/^StandardODATA\./, "");
              argsFields[typeField] = type;
              restFields[typeField] = type;
              resolvedFields[typeField] = type;
            }
            const entry = fields.find((f) => f.field === "counterparty");
            if (entry && !guidValue(entry.guid)) {
              entry.status = "default";
              entry.guid = invoiceCp;
              if (provenName) entry.name = provenName;
              entry.note =
                "Контрагент из проверенного счёта-основания. Уточните другого контрагента при необходимости.";
            }
            if (extra) {
              extra.fieldOptions.push({
                path: cpBinding.param.path,
                value: invoiceCp,
                label: "Контрагент из проверенного счёта-основания.",
                source: "verified_basis",
              });
              extra.fieldValues = fieldValuesView(
                parameters,
                lookup,
                fields,
                lines,
                draft,
                date,
                !!(input.date || declaredDate),
              );
            }
            notes.push(
              provenName
                ? `Контрагент «${provenName}» взят из проверенного счёта-основания.`
                : "Контрагент взят из проверенного счёта-основания.",
            );
          } else {
            writeWith = undefined;
            const label = fields.find((f) => f.field === "counterparty")?.label ?? "Контрагент";
            ask(
              "counterparty",
              String(label),
              "Для вида операции «" +
                textOf(resolvedFields.ВидОперации) +
                "» контрагент обязателен, а подтвердить его по счёту-основанию не удалось. Уточните контрагента.",
            );
          }
        }
        const applied = writeWith
          ? applyInvoiceBreakdown({
              schema: parameters,
              paymentSet: set,
              basis: check.basis,
              invoice: verifiedInvoice,
              operation: resolvedFields.ВидОперации,
              docAmount: resolvedFields.СуммаДокумента,
              writeWith: writeWith as { args: Row; rest: { body: Row } },
              resolvedFields,
              verified: refs,
            })
          : undefined;
        if (applied?.blocked) {
          writeWith = undefined;
          if (applied.blocked.field === "contract") await suggestRowContracts(check.basis.id, "contract");
          ask(applied.blocked.field, applied.blocked.label, applied.blocked.text);
        } else if (applied) {
          if (extra) extra.fieldOptions.push(...applied.hints);
          // Snapshot the accountant's own org account before the invoice
          // suggestion below may fill the same header field.
          const bankOnec = parameters.header.find((b) => b.key === "bank_account")?.param.onec;
          const explicitBankAccount =
            bankOnec && bankOnec !== "СчетКонтрагента_Key"
              ? (guidValue(resolvedFields[bankOnec]) ?? undefined)
              : undefined;
          // A proven org account from the invoice is the preferred default:
          // changeable, marked with its source, alternatives kept.
          if (writeWith && refs?.bankAccountId && refs?.bankAccountSet && extra) {
            const hint = applyBasisBankAccount({
              schema: parameters,
              paymentSet: set,
              bank: { id: refs.bankAccountId, entitySet: refs.bankAccountSet },
              invoiceNumber:
                typeof check.basis.number === "string" && check.basis.number ? check.basis.number : undefined,
              writeWith: writeWith as { args: Row; rest: { body: Row } },
              resolvedFields,
            });
            if (hint) {
              extra.fieldOptions.push(hint);
              const name = refs.bankAccountName ?? hint.value;
              const entry = fields.find((f) => f.field === "bank_account");
              if (entry && !guidValue(entry.guid)) {
                entry.status = "default";
                entry.guid = hint.value;
                entry.name = name;
                entry.note =
                  "Счёт организации из проверенного счёта-основания. Уточните другой счёт при необходимости.";
                lookup.known[hint.value] = name;
              }
              extra.fieldValues = fieldValuesView(
                parameters,
                lookup,
                fields,
                lines,
                draft,
                date,
                !!(input.date || declaredDate),
              );
              notes.push(
                "Счёт организации «" +
                  name +
                  "» предложен по счёту-основанию. Уточните другой счёт при необходимости.",
              );
            }
          }
          // The draft may name the amount, the operation, the counterparty and
          // the org account but not the currency. The verified invoice proves
          // it in this base: copy it as a changeable value marked with its
          // source, into both preview channels and the resolved fields.
          // A proven mismatch with the named account or contract is asked
          // about instead; anything unproven stays untouched.
          if (writeWith && extra) {
            const currency = await applyBasisCurrency({
              conn,
              schema: parameters,
              paymentSet: set,
              invoice: verifiedInvoice,
              operation: resolvedFields.ВидОперации,
              invoiceNumber:
                typeof check.basis.number === "string" && check.basis.number ? check.basis.number : undefined,
              refs: {
                orgBankAccount: explicitBankAccount,
                rowContract: explicitRowContract ?? undefined,
              },
              knownCurrencyRef: lookup.currencyRef ?? undefined,
              lookup,
              writeWith: writeWith as { args: Row; rest: { body: Row } },
              resolvedFields,
            }).catch(() => ({ status: "skipped" as const }));
            if (currency.status === "mismatch") {
              writeWith = undefined;
              ask("currency", "Валюта", currency.text);
            } else if (currency.status === "applied") {
              extra.fieldOptions.push(currency.hint);
              const entry = fields.find((f) => f.field === "currency");
              if (entry && !guidValue(entry.guid)) {
                entry.status = "default";
                entry.guid = currency.hint.value;
                entry.name = currency.name;
                entry.note =
                  "Валюта из проверенного счёта-основания. Уточните другую валюту при необходимости.";
                lookup.known[currency.hint.value] = currency.name;
              }
              extra.fieldValues = fieldValuesView(
                parameters,
                lookup,
                fields,
                lines,
                draft,
                date,
                !!(input.date || declaredDate),
              );
              notes.push(
                "Валюта «" +
                  currency.name +
                  "» предложена по счёту-основанию. Уточните другую валюту при необходимости.",
              );
            }
          }
          // A supplier (or currency) derived from the invoice was unavailable in the
          // first lookup. Resolve only that missing bank field in the verified scope.
          const payee = parameters.header.find((b) => b.key === "counterparty_bank_account");
          const recipient = fields.find((f) => f.field === "counterparty_bank_account");
          const accountKey = payee?.param.onec;
          if (
            pendingPayee &&
            writeWith &&
            extra &&
            r.name === "payment-orders-outgoing" &&
            resolvedFields.ВидОперации === "ОплатаПоставщику" &&
            payee &&
            accountKey === "СчетКонтрагента_Key" &&
            recipient?.status === "missing" &&
            lookup.party &&
            lookup.currencyRef &&
            !resolvedFields[accountKey]
          ) {
            const pick = await lookup.pick(
              payee.key,
              pendingPayee.value,
              payee.param.target ?? undefined,
              payee.key,
              undefined,
              true,
            );
            Object.assign(recipient, pick, { note: pick.note });
            if (pick.status === "found" && pick.guid) {
              row(row(writeWith.args).fields)[accountKey] = pick.guid;
              row(row(writeWith.rest).body)[accountKey] = pick.guid;
              resolvedFields[accountKey] = pick.guid;
              pendingPayee = undefined;
            }
            extra.fieldOptions.push(
              ...collectOptions(parameters, lookup, fields, lines, draft).filter(
                (o) => o.path === payee.param.path,
              ),
            );
            extra.fieldValues = fieldValuesView(
              parameters,
              lookup,
              fields,
              lines,
              draft,
              date,
              !!(input.date || declaredDate),
            );
          }
          // Settlement (БУ) accounts are never guessed from account codes: they come
          // from the counterparty-settlements register of this base or from this
          // counterparty's own unanimous posted payments, after an explicit basis
          // fixed the allocation. A refusal is a typed question, never a silent ready.
          if (writeWith && extra) {
            const settled = await applySettlementAccounts({
              conn,
              schema: parameters,
              operation: resolvedFields.ВидОперации,
              org: lookup.org,
              counterparty: lookup.party ?? guidValue(verifiedInvoice.document.Контрагент_Key) ?? undefined,
              contractId: refs?.contractId,
              proofRan: refs !== undefined,
              docCurrencyRef:
                guidValue(resolvedFields.ВалютаДокумента_Key) ?? lookup.currencyRef ?? undefined,
              tengeRef: lookup.tengeRef,
              writeWith: writeWith as { args: Row; rest: { body: Row } },
              resolvedFields,
            });
            if (settled.hints.length) extra.fieldOptions.push(...settled.hints);
            if (settled.notes.length) notes.push(...settled.notes);
            if (settled.blocked) {
              writeWith = undefined;
              ask(settled.blocked.field, settled.blocked.label, settled.blocked.text);
            }
          }
          // No contract was invented for the single proven row: show the
          // confirmed contracts of this counterparty instead of staying silent.
          if (writeWith && extra) await suggestRowContracts(check.basis.id);
        }
      }
    }
    let bases;
    if (parameters && !validationIssues.length && lookup.org) {
      const verified = linked?.linkedPaymentCheck;
      const basis = verified && "basis" in verified ? verified.basis : undefined;
      const source =
        action === "create"
          ? {
              ...(basis && verifiedInvoice
                ? {
                    Контрагент_Key: verifiedInvoice.document.Контрагент_Key,
                    ВалютаДокумента_Key: verifiedInvoice.document.ВалютаДокумента_Key,
                  }
                : {}),
              ...resolvedFields,
              Организация_Key: lookup.org,
              ...(basis
                ? {
                    ДокументОснование: basis.id,
                    ДокументОснование_Type: "StandardODATA." + basis.entitySet,
                  }
                : {}),
            }
          : verifiedSource;
      if (source) bases = await linkedDocuments(conn, set, source, verifiedInvoice);
      if (basis && bases?.basisCheck.status === "found" && extra?.fieldOptions) {
        const document = bases.basisDocuments.find(
          (d) => d.id === basis.id && d.entitySet === basis.entitySet,
        );
        if (document) {
          const label = [
            document.title,
            document.number ? "№ " + document.number : "",
            document.date?.slice(0, 10),
          ]
            .filter(Boolean)
            .join(" ");
          const field = parameters.header.find((b) => b.param.onec === "ДокументОснование");
          if (field?.param.kind === "composite")
            extra.fieldOptions.unshift({
              path: "/draft/basis",
              value: document.id,
              label,
              source: "verified_basis",
            });
          if (
            verified?.status === "none" &&
            verified.complete &&
            typeof document.amount === "number" &&
            document.amount > 0 &&
            !resolvedFields.СуммаДокумента
          ) {
            const amount = parameters.header.find(
              (b) => b.param.onec === "СуммаДокумента" && b.param.kind === "decimal",
            );
            const cents = minorUnits(document.amount);
            if (amount && cents !== undefined && decimalAmount(cents) === document.amount)
              extra.fieldOptions.push({
                path: amount.param.path,
                value: document.amount.toFixed(2),
                label: "Сумма документа. Остаток к оплате требует сверки.",
                source: "verified_basis",
              });
          }
          if (
            verified?.status === "none" &&
            verified.complete &&
            action === "create" &&
            (bases?.basisDocuments.length ?? 0) === 1 &&
            typeof document.amount === "number" &&
            document.amount > 0 &&
            typeof resolvedFields.СуммаДокумента === "number" &&
            !resolvedFields.ВидОперации
          ) {
            const expectedOp = expectedPaymentOperation(set);
            if (expectedOp) {
              const amountCents = minorUnits(document.amount);
              const resolvedCents = minorUnits(resolvedFields.СуммаДокумента);
              const amountOk =
                amountCents !== undefined &&
                resolvedCents !== undefined &&
                amountCents === resolvedCents &&
                decimalAmount(amountCents) === document.amount &&
                decimalAmount(resolvedCents) === resolvedFields.СуммаДокумента;
              // The request can contain just the amount and the exact basis.
              // Use the verified invoice's scope, overlaid by all resolved edits.
              // An absent or conflicting reference cannot prove the direction.
              const scope = row(source);
              const orgOk = !!document.organizationRef && lookup.org === document.organizationRef;
              const currencyOk =
                !!document.currencyRef && guidValue(scope.ВалютаДокумента_Key) === document.currencyRef;
              const partyOk =
                !!document.counterpartyRef &&
                guidValue(scope.Контрагент_Key) === document.counterpartyRef &&
                (!lookup.party || lookup.party === document.counterpartyRef);
              const opBinding = parameters.header.find(
                (b) => b.param.onec === "ВидОперации" && b.param.kind === "enum",
              );
              const opQuestion = questions.find((q) => q.field === "operation");
              const opOptions = Array.isArray(opQuestion?.options) ? opQuestion.options : [];
              const opInQuestion =
                !!opQuestion &&
                opOptions.some((o) => row(o).id === expectedOp || row(o).value === expectedOp);
              const opAllowed = opBinding?.param.allowedValues?.includes(expectedOp);
              if (
                amountOk &&
                orgOk &&
                currencyOk &&
                partyOk &&
                opBinding &&
                opInQuestion &&
                opAllowed &&
                questions.length === 1 &&
                !possibleDuplicates.length &&
                bases.basisCheck.complete
              ) {
                const hasOpHint = extra.fieldOptions.some(
                  (o) =>
                    o.path === opBinding.param.path &&
                    o.value === expectedOp &&
                    o.source === "verified_basis",
                );
                if (!hasOpHint)
                  extra.fieldOptions.push({
                    path: opBinding.param.path,
                    value: expectedOp,
                    label: "Вид операции. Направление подтверждено счётом-основанием.",
                    source: "verified_basis",
                  });
                const amountBinding = parameters.header.find(
                  (b) => b.param.onec === "СуммаДокумента" && b.param.kind === "decimal",
                );
                if (amountBinding) {
                  const hasAmountConfirm = extra.fieldOptions.some(
                    (o) =>
                      o.path === amountBinding.param.path &&
                      o.source === "verified_basis" &&
                      minorUnits(o.value) === amountCents,
                  );
                  if (!hasAmountConfirm)
                    extra.fieldOptions.push({
                      path: amountBinding.param.path,
                      value: document.amount.toFixed(2),
                      label: "Сумма документа совпадает со счётом-основанием. Оплат не найдено.",
                      source: "verified_basis",
                    });
                }
              }
            }
          }
          // НДС счёта-основания — только справочные варианты в строку
          // расшифровки: значения не копируются, готовность не меняется.
          // Доказательство ставки из справочника здесь не грузится, поэтому
          // без уже загруженных данных предлагается только сумма.
          if (
            writeWith &&
            bankDocument &&
            action === "create" &&
            verifiedInvoice &&
            Array.isArray(resolvedFields["РасшифровкаПлатежа"]) &&
            resolvedFields["РасшифровкаПлатежа"].length === 1
          ) {
            const breakdown = parameters.tables.get("РасшифровкаПлатежа");
            const columnOf = (onec: string): { path: string; kind: string } | undefined => {
              const col = breakdown?.find((b) => b.param.onec === onec);
              if (!col) return undefined;
              return {
                path: col.param.path.includes("/*/")
                  ? col.param.path.replace("/*/", "/0/")
                  : "/draft/tables/РасшифровкаПлатежа/0/" + onec,
                kind: col.param.kind,
              };
            };
            const allocationRow = row(resolvedFields["РасшифровкаПлатежа"][0]);
            const card = verifiedInvoice.document;
            const cardLines = [
              ...(Array.isArray(card["Товары"]) ? (card["Товары"] as unknown[]) : []),
              ...(Array.isArray(card["Услуги"]) ? (card["Услуги"] as unknown[]) : []),
            ];
            const paymentCurrency = guidValue(resolvedFields.ВалютаДокумента_Key);
            const vatEvidence = assessInvoiceVat({
              document,
              basisCount: bases?.basisDocuments.length ?? 0,
              check: bases?.basisCheck ?? { status: "none", complete: false },
              expectedOperation: expectedPaymentOperation(set),
              operation: resolvedFields.ВидОперации,
              paymentAmount: resolvedFields.СуммаДокумента,
              rowAmount: allocationRow["СуммаПлатежа"],
              currencyMatch: !!paymentCurrency && paymentCurrency === document.currencyRef,
              explicitRateRef: allocationRow["СтавкаНДС_Key"],
              explicitAmount: allocationRow["СуммаНДС"],
              invoiceLines: cardLines.length ? cardLines : undefined,
              publishedRateRefs: undefined,
              rateColumn: columnOf("СтавкаНДС_Key"),
              amountColumn: columnOf("СуммаНДС"),
              invoiceLabel: [document.number ? "№ " + document.number : "", document.date?.slice(0, 10)]
                .filter(Boolean)
                .join(" от "),
            });
            if (vatEvidence.hints.length) extra.fieldOptions.push(...vatEvidence.hints);
            for (const note of vatEvidence.notes) notes.push(note);
          }
        }
      }
    }
    // Поступление без строк: сначала смотрим, не лежит ли в базе ЭСФ поставщика — в ней уже есть строки, НДС и договор.
    const incomingEsf =
      (r.name === "purchases" || def?.resource === "services-receipt") &&
      action === "create" &&
      !writeWith &&
      !draft.basis &&
      lookup.org &&
      lookup.party &&
      ![draft.lines, draft.items, draft.rows, draft.services, draft.goods, draft.Товары, draft.Услуги].some(
        (rows) => Array.isArray(rows) && rows.length,
      )
        ? await incomingEsfWithoutReceipt(conn, {
            party: lookup.party,
            organization: lookup.org,
            date,
          }).catch(() => undefined)
        : undefined;
    if (incomingEsf?.items.length) {
      const options = incomingEsf.items.map((esf) => ({
        id: esf.id,
        label: `ЭСФ № ${esf.number} от ${esf.date}, ${esf.amount}`,
      }));
      const at = questions.findIndex((q) => q.field === "lines" || q.field === "services");
      questions.splice(at < 0 ? 0 : at, at < 0 ? 0 : 1);
      questions.unshift({
        field: "incomingEsf",
        label: "Входящая ЭСФ",
        text:
          options.length === 1
            ? `Оформить поступление по ${options[0]!.label}?`
            : "По какой ЭСФ оформить поступление?",
        options,
      });
    }
    // Never drop an explicit or mandatory account when the basis did not resolve.
    if (writeWith && pendingPayee?.required) {
      writeWith = undefined;
      ask(
        "counterparty_bank_account",
        "Счёт поставщика",
        "Не удалось подтвердить счёт поставщика. Уточните реквизиты получателя.",
      );
    }
    for (const entry of fields) {
      if (entry.candidatesComplete === false && typeof entry.note === "string")
        notes.push(String(entry.label ?? "Банковский счёт") + " — " + entry.note);
    }
    return {
      ready: !!writeWith,
      nextStep: writeWith ? "write_preview" : missing ? "create_missing" : "ask_user",
      target,
      ...(incomingEsf?.items.length
        ? {
            incomingEsf: {
              ...incomingEsf,
              hint: "У поставщика есть входящие ЭСФ без поступления. Строки, НДС, договор и дату бери из ЭСФ, у человека их не спрашивай.",
            },
          }
        : {}),
      ...(possibleDuplicates.length
        ? {
            possibleDuplicates,
            duplicateHint:
              "Сверьте комментарий и строки с заявкой. Совпадение даты, суммы и покупателя не доказывает дубль. Уточните выбор до подготовки ещё одного счёта.",
          }
        : {}),
      questions,
      ...(currentLines ? { currentLines } : {}),
      ...payments,
      ...(verifiedPaymentSource ? { sourcePayment: sourcePayment(set, verifiedPaymentSource) } : {}),
      ...(allocationPreview ? { paymentAllocationPreview: allocationPreview } : {}),
      ...linked,
      ...bases,
      ...(writeWith ? { writeWith } : {}),
      // Put the decision first: clients may truncate long field lists. Use only published filters.
      ...(info.entitySet && r.methods.includes("list")
        ? {
            lookup: {
              path: target.path,
              filters: info.filters.filter((filter) => filter.applicable).map((filter) => filter.name),
            },
          }
        : {}),
      date,
      organization,
      fields,
      lines,
      candidates: Object.fromEntries(Object.entries(candidates).filter(([, hits]) => hits.length)),
      known,
      actions: validationIssues.length ? [] : actions,
      ...extra,
      notes: [...new Set(notes)],
      elapsedMs: Math.round(performance.now() - started),
    };
  };
  let organization: Awaited<ReturnType<Lookups["organization"]>> = null;
  if (validationIssues.length && parameters && action === "create") return finish();
  if (folder) {
    const createFolder = workflowOf(r.name, "create-folder");
    const name = textOf(draft.name ?? draft.Наименование ?? draft.Description ?? draft.description);
    fields.push({
      field: "name",
      label: "Название папки",
      type: "string",
      required: true,
      status: name ? "found" : "missing",
      value: name,
      candidates: [],
    });
    if (!info.entitySet || !createFolder) {
      ask("target", r.title, "В этом справочнике создание папок недоступно. Выберите другой справочник.");
    } else if (!name) {
      ask("name", "Название папки", "Как назвать папку?");
    } else {
      const parent = textOf(draft.parent ?? draft.parentRef ?? draft.Родитель ?? draft.Parent_Key);
      const body = { name, ...(parent ? { parent } : {}) };
      writeWith = {
        tool: createFolder.tool,
        args: workflowArgs(createFolder, { entitySet: set, ...body }),
        rest: { method: "POST", path: workflowPath(createFolder), body },
      };
    }
    return finish();
  }
  const goods =
    !!(draft.goods ?? draft.Товары) ||
    raw === "goods_sale" ||
    [draft.lines, draft.items, draft.rows].some(
      (arr) => Array.isArray(arr) && arr.some((x) => row(x).kind === "goods"),
    );
  const legacy =
    def && !goods && !draft.basis
      ? (
          {
            "quick-invoice": "invoice",
            "quick-sale": "services_sale",
            "services-receipt": "services_receipt",
          } as Record<string, string>
        )[def.resource]
      : undefined;
  if (legacy && def) {
    const old = await prepareDocumentDraft(conn, {
      documentType: legacy,
      verifyContractScope: true,
      vatOptions,
      date,
      draft,
      organization: org,
      limit,
    });
    for (const [key, hits] of Object.entries(old.candidates))
      lookup.remember(
        key.replace(/^services\[/, "lines["),
        key.endsWith(".nomenclature") ? hits.filter((item) => item.kind !== "goods") : hits,
      );
    const enrich = async (f: { guid?: string | undefined; name?: string | undefined }, field: string) => {
      if (f.guid && f.name && !known[f.guid]) {
        if (["organization", "counterparty", "contract", "bank_account"].includes(field))
          await lookup.pick(field, f.guid);
        if (!known[f.guid])
          lookup.remember(field, [{ guid: f.guid, name: f.name, score: 1 }, ...(candidates[field] ?? [])]);
      }
    };
    lookup.org = old.organization?.guid;
    lookup.currencyRef = old.fields.find(
      (f) => f.field === "currency" && ["found", "default"].includes(f.status),
    )?.guid;
    if (lookup.currencyRef) lookup.tengeRef = await tengeRef(conn).catch(() => undefined);
    lookup.party = old.fields.find((f) => f.field === "counterparty" && f.status === "found")?.guid;
    for (const f of old.fields) {
      await enrich(f, f.field);
      if (f.field === "counterparty" && !f.guid && !candidates[f.field]?.length)
        await lookup.pick(f.field, "");
      fields.push({
        ...f,
        label: humanLabel(f.label),
        type: refs[f.field] ? "ref" : typeof f.value === "number" ? "number" : "string",
        note: f.note ? humanError(f.note, "") || undefined : undefined,
        candidates: candidates[f.field] ?? [],
      });
    }
    organization = old.organization
      ? {
          ...old.organization,
          bin: candidates.organization?.find((h) => h.guid === old.organization?.guid)?.bin,
        }
      : null;
    await Promise.all(
      ["unit", "vat_rate", "currency", "bank_account"].map(async (field) => {
        if (field === "vat_rate" && vatOptions) {
          const visible = [...vatOptions.values()].flat().map((c) => ({
            guid: c.guid,
            name: c.name,
            score: 1,
            ...(c.code ? { code: c.code } : {}),
          }));
          lookup.remember(field, visible);
        } else if (!candidates[field]?.length) await lookup.pick(field, undefined);
      }),
    );
    for (const [i, line] of old.lines.entries()) {
      const key = "lines[" + i + "].nomenclature";
      await enrich(line, key);
      lines.push({
        ...line,
        note: line.note ? humanError(line.note, "") || undefined : undefined,
        candidates: candidates[key] ?? [],
      });
    }
    for (const q of old.questions) {
      const field = q.field.replace(/^services\[/, "lines[");
      const label = humanLabel(field.split(".").at(-1)!);
      const note = fields.find((f) => f.field === field)?.note;
      ask(
        field,
        label,
        humanError(q.text, typeof note === "string" ? note : "Уточните поле «" + label + "»."),
      );
    }
    actions.push(
      ...(old.actions ?? []).map((a) => ({
        ...a,
        note: a.note ? humanError(a.note, "") || undefined : undefined,
      })),
    );
    notes.push(...old.notes.map((n) => humanError(n, "")).filter(Boolean));
    // An unresolved contract must not hide an existing invoice for the same job.
    if (
      def.resource === "quick-invoice" &&
      lookup.org &&
      lookup.party &&
      old.lines.length &&
      old.lines.every((line) => typeof line.price === "number" && Number.isFinite(line.price))
    ) {
      const amounts = old.lines.map((line) => productCents(line.quantity, line.price));
      const total = amounts.every((n) => n !== undefined)
        ? amounts.reduce((sum, n) => sum + n, 0n)
        : undefined;
      try {
        const page = await listResource({ conn }, r.name, {
          from: date,
          to: date,
          organization: lookup.org,
          counterparty: lookup.party,
          deleted: "exclude",
          limit: 50,
          totals: false,
        });
        possibleDuplicates = activeDocuments(page.data, true)
          .filter(
            (doc) =>
              doc.deleted === false &&
              doc.id &&
              doc.amount != null &&
              row(doc.organization).id === lookup.org &&
              row(doc.counterparty).id === lookup.party &&
              String(doc.date).slice(0, 10) === date &&
              total !== undefined &&
              minorUnits(doc.amount) === total,
          )
          .slice(0, limit)
          .map(({ id, number, amount, posted, comment, contract, currency }) => ({
            id,
            number,
            amount,
            posted,
            comment: textOf(comment).slice(0, 240),
            contract,
            currency,
          }));
        if (!page.page.complete || page.warnings.length)
          notes.push("Поиск похожих счетов неполный. Проверьте остальные страницы и отбор.");
      } catch {
        notes.push("Не удалось сверить похожие счета за день. Отсутствие дублей не подтверждено.");
      }
    }
    const invoiceVatMode = def.resource === "quick-invoice" ? draft.sumIncludesVat : undefined;
    if (invoiceVatMode !== undefined && typeof invoiceVatMode !== "boolean") {
      ask(
        "sumIncludesVat",
        "НДС включён в цену",
        "Уточните, включён ли НДС в цену или его нужно начислить сверху.",
      );
      return finish();
    }
    if (typeof invoiceVatMode === "boolean")
      fields.push({
        field: "sumIncludesVat",
        label: "НДС включён в цену",
        type: "boolean",
        status: "found",
        required: false,
        value: invoiceVatMode,
        candidates: [],
      });
    if (old.ready && old.writeWith) {
      const legacyRate =
        (draft as Row).rate ?? (draft as Row).КурсВзаиморасчетов ?? (draft as Row).exchangeRate;
      const legacyMult =
        (draft as Row).multiplier ??
        (draft as Row).КратностьВзаиморасчетов ??
        (draft as Row).rateMultiplicity;
      const args = workflowArgs(def, {
        ...old.writeWith.args,
        ...(invoiceVatMode === undefined ? {} : { sumIncludesVat: invoiceVatMode }),
        ...(legacyRate !== undefined ? { rate: legacyRate } : {}),
        ...(legacyMult !== undefined ? { multiplier: legacyMult } : {}),
      });
      writeWith = {
        tool: def.tool,
        args,
        rest: { method: "POST", path: workflowPath(def), body: args },
      };
    }
    return finish(old.nextStep === "create_missing");
  }
  const props = new Map(meta?.properties.map((p) => [p.name, p]));
  const required = new Set((schema?.required as string[]) ?? []);
  const specs: Spec[] = def
    ? Object.entries(schema!.properties as Record<string, { type?: string; enum?: string[] }>).map(
        ([name, v]) => ({
          name,
          type: v.type ?? "string",
          required: required.has(name),
          ...(v.enum ? { allowedValues: v.enum } : {}),
        }),
      )
    : [...info.fields, ...info.attributes]
        .filter(
          (f) =>
            f.writable ||
            (!r.methods.includes("create") &&
              !["Ref_Key", "DataVersion", "Posted", "DeletionMark", "IsFolder"].includes(f.onecName)),
        )
        .map((f) => ({
          ...f,
          required: props.get(f.onecName)?.nullable === false,
        }));
  // Поля из метаданных без собственного обработчика не дают права создавать объект.
  const needsOrg =
    action === "create" &&
    !def?.organizationFrom?.(draft) &&
    (!!def?.organizationArg || (!def && props.has("Организация_Key")));
  if (needsOrg || org) {
    const pick = await lookup.pick("organization", org);
    organization = await lookup.organization();
    fields.push({
      field: "organization",
      label: "Организация",
      required: needsOrg,
      type: "ref",
      ...pick,
    });
    if (!organization) ask("organization", "Организация");
  }
  const base = target.path;
  let id = input.id;
  let current: Row = {};
  const readPaymentSource = async (id: string | undefined, owner: string | undefined) => {
    const ref = guidValue(id);
    if (!ref || !owner) return;
    const source = await conn.client.getEntity(`${set}(${odataGuid(ref)})`);
    if (
      guidValue(source.Ref_Key) === ref &&
      guidValue(source.Организация_Key) === guidValue(owner) &&
      activeDocument(source)
    )
      return source;
  };
  if (action !== "create") {
    const visible =
      id && !(showPaymentHistory && org && !lookup.org)
        ? await lookup.rows(set, { id, org: lookup.org })
        : [];
    const matches = showPaymentHistory
      ? visible.filter(
          (item) =>
            !!guidValue(item.Организация_Key) &&
            (!lookup.org || guidValue(item.Организация_Key) === guidValue(lookup.org)),
        )
      : visible;
    if (matches.length !== 1) {
      lookup.remember(
        "id",
        matches.map((m) => lookup.hit(m)),
      );
      ask("id", r.title, "Укажите номер или выберите объект для изменения.");
      return finish();
    }
    current = matches[0]!;
    if (!lookup.org && guidValue(current.Организация_Key)) {
      await lookup.pick("organization", current.Организация_Key);
      organization = await lookup.organization();
    }
    const hit = lookup.hit(current);
    if (parameters && (showPaymentHistory || props.has("Организация_Key"))) {
      verifiedSource = await readPaymentSource(hit.guid, lookup.org).catch(() => undefined);
      if (bankDocument) verifiedPaymentSource = verifiedSource;
      if (!verifiedSource) {
        ask("id", r.title, "Выберите документ без пометки удаления в подтверждённой организации.");
        return finish();
      }
    }
    lookup.remember("id", [hit]);
    id = hit.guid;
    if (validationIssues.length) return finish();
  }
  const method = action === "patch" ? "PATCH" : action === "delete" ? "DELETE" : "POST";
  const path = def
    ? workflowPath(def)
    : base +
      (action !== "create" ? "/" + id : "") +
      (["post", "unpost", "copy"].includes(action) ? "/actions/" + action : "");
  const preview = (tool: string, args: Row, body: Row) => {
    if (questions.length) return;
    writeWith = { tool, args, rest: { method, path, body } };
  };
  if (action !== "create" && action !== "patch" && id) {
    if (action === "delete" ? !r.methods.includes("delete") : !r.actions.some((a) => a.name === action))
      ask("action", r.title, "Для этого объекта действие недоступно.");
    if (questions.length) return finish();
    if (action === "copy") {
      const copy = workflowOf(r.name, "copy");
      if (!copy) throw invalid("Копирование недоступно для этого документа.");
      const normalized = verifiedPaymentSource ? paymentCopyDraft(verifiedPaymentSource, draft) : { draft };
      if (showPaymentHistory && verifiedPaymentSource)
        allocationPreview =
          paymentAllocationPreview(verifiedPaymentSource, "draft" in normalized ? normalized.draft : draft) ??
          undefined;
      if ("issue" in normalized) {
        ask(
          normalized.field,
          normalized.field === "lines" ? "Расшифровка платежа" : "Сумма",
          normalized.issue,
        );
        return finish();
      }
      const args = workflowArgs(copy, {
        ...normalized.draft,
        date,
        entitySet: set,
        ref: id,
      });
      preview(copy.tool, args, { ...normalized.draft, date });
      if (showPaymentHistory)
        paymentSource = async () => {
          return verifiedPaymentSource && copyPaymentFacts(verifiedPaymentSource, args, date);
        };
    } else if (action === "delete") {
      preview("write.entity.mark_for_deletion", { entitySet: set, ref: id, mark: true }, {});
    } else {
      preview("write.document.post_document", { entitySet: set, ref: id, post: action === "post" }, {});
    }
    return finish();
  }
  if (action === "patch" && r.kind === "document" && id) {
    // A partial change list is not a replacement table. Never guess which section to overwrite.
    const inputTables = { ...row(draft.tables), ...draft };
    const unknown = Object.entries(inputTables).some(
      ([key, value]) =>
        Array.isArray(value) &&
        !info.tables.some(
          (t) =>
            t.name === key ||
            (key === "goods" && t.name === "Товары") ||
            (key === "services" && t.name === "Услуги"),
        ),
    );
    if (unknown) {
      const sections = info.tables.map((t) => t.name);
      ask(
        "tables",
        "Строки документа",
        "Сначала сравните текущие строки. Для замены укажите точный раздел и все строки, включая неизменённые.",
      );
      if (sections.length && r.methods.includes("get") && getResource(r.name)) {
        // The verified bank card already has the full breakdown. A second read
        // could mix revisions and present a row belonging to another snapshot.
        const detail = verifiedPaymentSource
          ? { tables: verifiedPaymentSource, tablesTruncated: {} }
          : (
              await getResourceItem({ conn, organizationHeader: header }, r.name, id, {
                fields: ["Ref_Key", "DeletionMark"],
                expand: "tables",
              })
            ).data;
        if (
          !verifiedPaymentSource &&
          (!activeDocument(detail, true) || guidValue(detail.id) !== guidValue(id))
        )
          return finish();
        currentLines = {};
        for (const section of sections) {
          const items = row(detail.tables)[section];
          if (!Array.isArray(items)) continue;
          const count = row(detail.tablesTruncated)[section] ?? items.length;
          const sample = items.slice(0, limit);
          currentLines[section] = {
            path: base + "/" + id + "/lines/" + section,
            count,
            partial: count !== sample.length,
            rows: sample.map((item) =>
              Object.fromEntries(
                Object.entries(row(item)).filter(([k]) =>
                  [
                    "LineNumber",
                    "Содержание",
                    "Наименование",
                    "Количество",
                    "Цена",
                    "Сумма",
                    "СуммаНДС",
                    "СчетНаОплату_Key",
                    "ДоговорКонтрагента_Key",
                    "СуммаПлатежа",
                    "СуммаВзаиморасчетов",
                  ].includes(k),
                ),
              ),
            ),
          };
        }
      }
      return finish();
    }
  }
  const patch = action === "patch" ? workflowOf(r.name, "patch") : undefined;
  if (patch && Object.keys(draft).some((k) => Object.hasOwn(patch.input, k) && k !== "ref")) {
    const key = itemActions["patch:" + r.name]![1];
    const args = workflowArgs(patch, { ...draft, [key]: id });
    preview(patch.tool, args, draft);
    return finish();
  }
  const body: Row = {};
  const resolvedPaymentFields: Row = {
    Date: date,
    Организация_Key: lookup.org,
  };
  if (
    showPaymentHistory &&
    action === "create" &&
    lookup.org &&
    !questions.some((q) => q.field === "organization")
  )
    paymentSource = async () => resolvedPaymentFields;
  const source = {
    ...row(draft.header),
    ...row(draft.fields),
    ...row(draft.attributes),
    ...draft,
  };
  const inputFields = def ? (def.normalize?.(draft) ?? normalizeWorkflow(def.input, draft)).args : source;
  if (def && funds[r.name]) inputFields.fund = funds[r.name];
  if (def?.resource === "create-bank-account" && inputFields.ownerKind === "organization" && organization)
    inputFields.ownerRef ??= organization.guid;
  if (def?.resource === "fund-transfer" && draft.kind && !TRANSFER_BASIS[String(draft.kind)])
    ask("kind", "Вид взноса");
  if (def?.resource === "quick-sale" && goods && !inputFields.warehouse && available.has("Catalog_Склады"))
    required.add("warehouse");
  if (action === "create" && (def ? "date" in def.input : props.has("Date"))) inputFields.date = date;
  if (organization && needsOrg) body[def?.organizationArg ?? "organization"] = organization.guid;
  const genericKey = (s: Spec) => fieldKey(s.name);
  const priority = (s: Spec) => {
    const index = [
      "counterparty",
      "currency",
      "contract",
      "bank_account",
      "counterparty_bank_account",
      "cash_desk",
    ].indexOf(genericKey(s));
    return index < 0 ? 5 : index;
  };
  /** Договор и валюта из последнего проведённого документа этому же контрагенту — чтобы не спрашивать известное. */
  let practiced: ReturnType<typeof readPractice> | undefined;
  const practice = () => (practiced ??= readPractice().catch(() => undefined));
  const readPractice = async () => {
    if (!meta || !lookup.party || !lookup.org || !isDocumentHistorySet(set)) return undefined;
    const operation = inputFields.ВидОперации ?? row(inputFields.attributes).ВидОперации;
    const [past] = await completeFromHistory(conn, set, meta, lookup.org, [
      {
        fields: {
          Контрагент_Key: lookup.party,
          Date: date,
          ...(typeof operation === "string" ? { ВидОперации: operation } : {}),
        },
        tables: {},
      },
    ]);
    if (!past?.sample) return undefined;
    const currency = guidValue(past.fields.ВалютаДокумента_Key);
    return {
      number: past.sample.number.replace(/^0+(?=\d)/, ""),
      date: past.sample.date.split("-").reverse().join("."),
      contract: past.contract,
      currency: currency ? { id: currency, name: "" } : undefined,
      changed: past.previousContract ? ` До этого был «${past.previousContract.name}».` : "",
    };
  };
  let batch = new Map<string, FieldPick>();
  const resolve = async (
    s: Spec,
    value: unknown,
    out: Row,
    at = "",
    table?: string,
    provided: Row = inputFields,
  ) => {
    const field = genericKey(s),
      key = at + field,
      onec = s.onecName ?? s.name;
    if (field === "organization" || s.name === def?.organizationArg) return;
    const label = field === "cash_desk" ? "Касса" : humanLabel(refs[field] ? field : onec);
    // Navigation targets may carry the StandardODATA prefix. Strip it so the
    // published entity set matches available sets and reference lookups,
    // including allocation-table columns such as СчетНаОплату.
    const nav = (table ? (await conn.getMetadata()).entities.get(set + "_" + table) : meta)?.navigations
      ?.find((n) => n.name === onec.replace(/_Key$/, ""))
      ?.toType?.replace(/^StandardODATA\./, "");
    const basis: Record<string, string | undefined> = {
      "snt-import-draft": "purchases",
      "kitting-edvs": "kitting",
      "quick-sale": "customer-invoices",
      "fund-transfer": TRANSFER_BASIS[String(inputFields.kind ?? inputFields.fund)]?.entitySet,
      "esf-draft": "vat-invoices-issued",
      "snt-draft": "sales",
      "avr-draft": "sales",
      "power-of-attorney": "supplier-invoices",
    };
    const bindings = at ? parameters?.tables.get(table ?? "") : parameters?.header;
    const mapped = bindings?.find((b) => b.param.input === s.name || b.param.onec === onec);
    // A composite field is a single value plus its discriminator. Resolve the published
    // target before replacing an input label with a GUID, then keep both in the preview.
    const typeField = mapped?.param.compositeType;
    const rawType =
      typeField && !def ? (provided[typeField] ?? row(value).onecType ?? row(value).type) : undefined;
    const declared = typeof rawType === "string" ? rawType.replace(/^StandardODATA\./, "") : undefined;
    const targetOfPair =
      declared &&
      /^(Catalog|Document|ChartOfAccounts|ChartOfCalculationTypes|ChartOfCharacteristicTypes)_/.test(declared)
        ? declared
        : undefined;
    if (
      rawType !== undefined &&
      (!targetOfPair ||
        !metadata.entities.has(targetOfPair) ||
        !available.has(targetOfPair) ||
        (nav && nav !== "End" && nav !== targetOfPair))
    ) {
      validationIssues.push({
        path: mapped?.param.path ?? "/draft/" + onec,
        code: "invalid_reference_type",
        message: "Не удалось подтвердить тип ссылки в этой базе. Уточните основание или элемент справочника.",
      });
      return;
    }
    const ref =
      targetOfPair ??
      s.refOnec ??
      s.ref ??
      nav ??
      mapped?.param.target ??
      (field === "owner" && inputFields.ownerKind === "organization" ? "organizations" : refs[field]) ??
      (field === "basis" ? basis[def?.resource ?? ""] : field === "sample" ? set : undefined);
    const values =
      mapped?.param.allowedValues ??
      s.allowedValues ??
      (!at ? KZ_FLOW_BY_SET.get(set)?.enums?.[onec] : undefined);
    const isRef = !!ref || onec.endsWith("_Key") || s.name.endsWith("Ref");
    const type = values
      ? "enum"
      : isRef
        ? "ref"
        : /date/i.test(s.type ?? "") || field === "date"
          ? "date"
          : /number|decimal|int|double/i.test(s.type ?? "")
            ? "number"
            : /bool/i.test(s.type ?? "")
              ? "boolean"
              : "string";
    const needed =
      action === "create" &&
      (s.required ||
        (!at && required.has(s.name)) ||
        (!def && !at && ["name", "amount"].includes(field)) ||
        (cashDocument && !at && ["cash_desk", "currency", "operation"].includes(field)) ||
        (def?.resource === "fund-transfer" && field === "period" && !inputFields.basisRef) ||
        (def?.resource === "quick-sale" && !draft.basis && ["counterparty", "lines"].includes(field)));
    if (field === "sample" && !at && action === "create" && props.has("Posted")) return;
    const given = value !== undefined && value !== null && (value !== "" || (!at && isPoaText(set, onec)));
    // Договор для банковских/кассовых операций без расчётной аналитики необязателен:
    // отсутствие выбора — не вопрос, нулевая ссылка — намеренное отсутствие.
    // Живой элемент «Без договора» и «б/н» — обычные ссылки, идут общим путём ниже.
    const contractScope = field === "contract" && !at && (bankDocument || cashDocument) && !!parameters;
    const contractOperation = contractScope
      ? parameters?.operation || textOf(resolvedFields.ВидОперации)
      : "";
    const contractNeeded = !contractScope || needed || contractRequiredForOperation(contractOperation);
    const explicitNoContract =
      contractScope && (guidValue(value) === EMPTY_GUID || (contractExplicitEmpty && value === undefined));
    if (!given && (action === "patch" || (!needed && !isRef && !values))) return;
    if (
      !given &&
      !needed &&
      parameters &&
      isRef &&
      !["contract", "bank_account", "counterparty_bank_account", "currency", "vat_rate"].includes(field)
    )
      return;
    const invoicePayee =
      field === "counterparty_bank_account" &&
      !at &&
      action === "create" &&
      r.name === "payment-orders-outgoing" &&
      (source.basis !== undefined || source.basisRef !== undefined);
    const deferPayee = invoicePayee && (!lookup.party || !lookup.currencyRef);
    let pick: FieldPick = {
      status: given ? "found" : "missing",
      candidates: [],
    };
    if (values) {
      pick.candidates = lookup.remember(
        key,
        values.map((v) => ({ guid: v, name: enumLabel(v), score: 1 })),
      );
      const match = values.find(
        (v) => keyOf(v) === keyOf(textOf(value)) || keyOf(enumLabel(v)) === keyOf(textOf(value)),
      );
      if (match) value = match;
      else pick.status = given ? "not_found" : "choose";
    } else if (deferPayee) {
      pendingPayee = { value, required: !!needed || given };
      pick.status = "missing";
    } else if (isRef) {
      pick = await lookup.pick(
        targetOfPair === "Catalog_ФизическиеЛица" ? "person" : field,
        value,
        ref,
        key,
        field === "nomenclature" ? batch.get(textOf(value)) : undefined,
        invoicePayee,
      );
      if (
        !at &&
        !given &&
        !def &&
        action === "create" &&
        !pick.guid &&
        ["contract", "currency"].includes(field)
      ) {
        const past = await practice();
        const found = field === "contract" ? past?.contract : past?.currency;
        if (found)
          pick = {
            ...pick,
            status: "found",
            guid: found.id,
            name: found.name || pick.candidates.find((h) => h.guid === found.id)?.name || found.id,
            note: `Как в проведённом № ${past!.number} от ${past!.date}.${field === "contract" ? past!.changed : ""}`,
          };
      }
      if (
        field === "contract" &&
        ["will_create", "not_found"].includes(pick.status) &&
        lookup.party &&
        lookup.org &&
        needed
      ) {
        actions.push({
          tool: "write.catalog.create_contract",
          args: {
            organization: lookup.org,
            counterpartyRef: lookup.party,
            kind: lookup.supplier ? "СПоставщиком" : "СПокупателем",
          },
        });
      }
      if (field === "basis" && def?.resource === "esf-draft" && given && !pick.guid)
        pick = await lookup.pick(field, value, "sales", key);
      if (field === "currency" && pick.guid && ["found", "default"].includes(pick.status)) {
        lookup.currencyRef = pick.guid;
        lookup.tengeRef = await tengeRef(conn).catch(() => undefined);
      }
      if (pick.guid) value = def && s.name === "vatRate" ? pick.name : pick.guid;
      if (
        given &&
        pick.status === "not_found" &&
        ["counterparty", "nomenclature"].includes(field) &&
        !guidValue(value)
      )
        actions.push({
          tool:
            field === "counterparty"
              ? "write.counterparty.create_counterparty"
              : "write.catalog.create_nomenclature",
          args: { name: textOf(value) },
        });
    }
    // Опциональный договор не подставляется сам (даже единственный): явное значение
    // бухгалтера проверяется и сохраняется общим путём, отсутствие — не вопрос.
    const keepContractPick = !contractScope || contractNeeded || (given && !explicitNoContract);
    if (["found", "default"].includes(pick.status) && (given || pick.guid) && keepContractPick) {
      if (targetOfPair && pick.guid) out[s.name] = { guid: pick.guid, type: targetOfPair };
      else out[s.name] = value;
      if (!at && (!isRef || pick.guid)) {
        if (typeField && targetOfPair) resolvedFields[typeField] = "StandardODATA." + targetOfPair;
        if (showPaymentHistory) resolvedPaymentFields[onec] = value;
        if (parameters) resolvedFields[mapped?.param.onec || onec] = value;
      }
    } else if (
      !deferPayee &&
      (needed || given) &&
      !(contractScope && !contractNeeded && (!given || explicitNoContract))
    )
      ask(key, label);
    if (!at) {
      let contractStatus = pick.status;
      let contractGuid = pick.guid;
      let contractCandidates = pick.candidates;
      let contractNote = pick.note ? humanError(pick.note, "") || undefined : undefined;
      if (contractScope && !contractNeeded && (!given || explicitNoContract)) {
        // Найденный одиночный договор остаётся вариантом, а не подстановкой.
        if ((contractStatus === "found" || contractStatus === "default") && contractGuid) {
          contractCandidates = [
            { guid: contractGuid, name: pick.name ?? contractGuid, score: 1 },
            ...contractCandidates.filter((h) => h.guid !== contractGuid),
          ];
          contractGuid = undefined;
          contractStatus = "choose";
        }
        const optionalNote = explicitNoContract
          ? "Договор намеренно не указан (нулевая ссылка) — для этой операции это допустимо, сохранение без ссылки разрешено."
          : "Договор для этой операции необязателен — можно сохранить без ссылки, выбор остаётся за бухгалтером.";
        contractNote = contractNote ? contractNote + " " + optionalNote : optionalNote;
      }
      fields.push({
        field: key,
        label,
        required: !!needed,
        type,
        status: contractStatus,
        guid: contractGuid,
        name: contractStatus === pick.status ? pick.name : undefined,
        candidates: contractCandidates,
        ...(pick.candidatesComplete !== undefined ? { candidatesComplete: pick.candidatesComplete } : {}),
        ...(pick.candidateCount !== undefined ? { candidateCount: pick.candidateCount } : {}),
        note: pick.candidatesComplete === false ? pick.note : contractNote,
        ...(!isRef && given ? { value } : {}),
      });
    }
    return pick;
  };
  const find = (s: Spec, src: Row) =>
    Object.keys(src).find(
      (k) =>
        [s.name, s.onecName ?? s.name, ...(s.aliases ?? [])].some((a) => keyOf(a) === keyOf(k)) ||
        aliasFor(k, [genericKey(s)]) === genericKey(s),
    );
  for (const s of specs.sort((a, b) => priority(a) - priority(b))) {
    const k = def ? s.name : find(s, inputFields);
    const value = k ? inputFields[k] : undefined;
    await resolve(s, value, body);
  }
  const tables: Row = {};
  const groups = def
    ? Object.entries(body).filter(([, v]) => Array.isArray(v))
    : Object.entries({ ...row(draft.tables), ...draft }).filter(([, v]) => Array.isArray(v));
  for (const [key, values] of groups) {
    const table =
      info.tables.find((t) => t.name === key) ??
      info.tables.find((t) => t.name === (key === "services" ? "Услуги" : "Товары")) ??
      (info.tables.length === 1 ? info.tables[0] : undefined);
    if (!def && !table) {
      ask(key, "Строки", "Уточните раздел документа для строк.");
      continue;
    }
    const itemSchema = row(row(row(schema?.properties)[key]).items);
    const columns: Spec[] = def
      ? Object.keys(row(itemSchema.properties)).map((name) => ({
          name,
          required: Array.isArray(itemSchema.required) && itemSchema.required.includes(name),
        }))
      : ((row(table).columns ?? []) as Spec[]).filter((s) => s.name !== "LineNumber");
    if (!columns.length) {
      if (key === "employees" || key === "personRefs") {
        const people: string[] = [];
        for (const [i, v] of (values as unknown[]).entries()) {
          const field = "lines[" + i + "].employee",
            p = await lookup.pick(key === "employees" ? "employee" : "person", v, undefined, field);
          if (!p.guid || p.status !== "found") ask(field, "Сотрудник");
          else people.push(p.guid);
          lines.push({ line: i + 1, ...p });
        }
        body[key] = people;
      } else if (!def) ask(key, "Строки", "В базе нет описания колонок этого раздела.");
      continue;
    }
    const converted: Row[] = [];
    const nom = columns.find(
      (c) => fieldKey(c.name) === "nomenclature" || (c.name === "ref" && def?.resource.startsWith("quick-")),
    );
    const serviceKind = (src: Row) => {
      if (key === "services" || key === "Услуги" || def?.resource === "services-receipt") return true;
      if (key === "goods" || key === "Товары") return false;
      if (src.kind === "goods") return false;
      if (src.kind === "service" || src.kind === "services") return true;
      return def?.resource.startsWith("quick-") ? raw !== "goods_sale" : undefined;
    };
    const batches = new Map<boolean, Map<string, FieldPick>>();
    if (nom && available.has("Catalog_Номенклатура")) {
      const byKind = new Map<boolean, Set<string>>();
      for (const entry of values as unknown[]) {
        const rec = row(entry),
          service = serviceKind(rec);
        const text = textOf(rec[find(nom, rec) ?? "name"] ?? rec.item);
        if (!text || service === undefined) continue;
        const group = byKind.get(service) ?? new Set<string>();
        group.add(text);
        byKind.set(service, group);
      }
      for (const [service, queries] of byKind) {
        batches.set(service, await nomenclatureBatch(conn, [...queries], { service, limit }));
      }
    }
    for (const [i, v] of (values as unknown[]).entries()) {
      const src = { ...row(v) },
        out: Row = {},
        at = "lines[" + lines.length + "].";
      const service = serviceKind(src);
      batch = service === undefined ? new Map() : (batches.get(service) ?? new Map());
      if (!def && table) {
        const lineField = (key: string) => columns.find((c) => fieldKey(c.name) === key);
        const q = lineField("quantity"),
          price = lineField("price"),
          sum = lineField("amount");
        const qName = q && find(q, src),
          pName = price && find(price, src);
        if (qName && pName && sum && !find(sum, src)) {
          const calculated = decimalAmount(productCents(src[qName], src[pName]));
          if (calculated === undefined)
            validationIssues.push({
              path: "/draft/tables/" + table.name + "/" + i + "/" + sum.name,
              code: "range",
              message: "Сумма строки не представима с точностью до сотых.",
            });
          else src[sum.name] = calculated;
        }
      }
      const before = questions.length;
      for (const col of columns) {
        const k = find(col, src);
        if (def?.resource.startsWith("quick-") && ["vatRate", "vatRateRef"].includes(col.name)) continue;
        if (col.name === "name" && def?.resource.startsWith("quick-")) continue;
        if (col.name === "ref" && def?.resource.startsWith("quick-")) {
          const pick = await resolve(
            { name: "nomenclature", required: true },
            src.ref ?? src.name ?? src.item,
            out,
            at,
          );
          if (pick?.guid) {
            out.ref = pick.guid;
            delete out.nomenclature;
          }
          continue;
        }

        if (k || col.required || (def && ["employee", "nomenclatureRef"].includes(col.name)))
          await resolve(col, k ? src[k] : undefined, out, at, table?.name, src);
      }
      if (def?.resource.startsWith("quick-") && goods) out.kind = src.kind ?? (service ? "service" : "goods");
      converted.push(out);
      const hits = candidates[at + "nomenclature"] ?? candidates[at + "employee"] ?? [];
      const selected = hits.find((h) => Object.values(out).includes(h.guid));
      lines.push({
        ...out,
        ...(selected ? { guid: selected.guid, name: selected.name } : {}),
        line: i + 1,
        status: questions.length > before ? "choose" : "found",
        candidates: hits,
      });
      // Кадровые строки: строго согласованная пара физлицо/сотрудник при единственном
      // подтверждённом совпадении (исключая удалённых и чужую организацию). Только чтение.
      if (!def && action === "create" && HR_ROW_SETS.has(set) && table?.name === HR_ROW_TABLE) {
        const employeeSet = getResource("employees")?.onecNames.find((n) => available.has(n));
        const individualSet = getResource("individuals")?.onecNames.find((n) => available.has(n));
        const pair = await completeHrRowPair(conn, lookup, {
          employeeSet,
          individualSet,
          org: lookup.org,
          row: out,
          publishedRowCols: new Set(
            (metadata.entities.get(`${set}_${table.name}`)?.properties ?? []).map((p) => p.name),
          ),
          publishedEmployeeCols: new Set(
            (employeeSet ? (metadata.entities.get(employeeSet)?.properties ?? []) : []).map((p) => p.name),
          ),
        });
        validationIssues.push(...pair.issues);
        if (pair.changed) Object.assign(lines[lines.length - 1]!, out);
      }
    }
    if (key === "lines" && def?.resource.startsWith("quick-") && vatOptions) {
      const proposed = converted.map((line, i) => {
        const item = row((values as unknown[])[i]);
        return {
          rate: textOf(item.vatRate) || undefined,
          selected: guidValue(item.vatRateRef),
          item: guidValue(line.ref),
          kind: line.kind === "goods" ? ("goods" as const) : ("service" as const),
        };
      });
      const picks = await lineRatePicks(
        conn,
        {
          invoice: def?.resource === "quick-invoice",
          organization: lookup.org,
          counterparty: lookup.party,
          currency: lookup.currencyRef,
          date,
        },
        proposed,
        vatOptions,
      );
      for (const [i, pick] of picks.entries()) {
        const wanted = proposed[i]!;
        if (!organization?.vatPayer && !wanted.rate && !wanted.selected) continue;
        const key = "lines[" + i + "].vat_rate";
        lookup.remember(key, pick.candidates);
        if (!pick.guid) {
          ask(key, "Ставка НДС", "Строка " + (i + 1) + ". " + (pick.note ?? "Уточните ставку НДС."));
          if (lines[i]) lines[i]!.status = "choose";
          continue;
        }
        const line = converted[i]!;
        line.vatRate = wanted.rate ?? "16%";
        if (wanted.selected || pick.candidates.length > 1) line.vatRateRef = pick.guid;
        if (lines[i]) Object.assign(lines[i]!, line);
      }
    }
    if (def) body[key] = converted;
    else tables[table!.name] = converted;
  }
  if (Object.keys(tables).length) {
    body.tables = tables;
    Object.assign(resolvedFields, tables);
  }
  if (
    !def &&
    (r.name === "purchases" || (nativeOperation && r.name === "sales")) &&
    body.amount === undefined &&
    specs.some((s) => s.name === "amount")
  ) {
    const rows = Object.values(tables).flat().map(row);
    if (rows.length && rows.every((line) => typeof line.Сумма === "number")) {
      const parts = rows.map((line) => minorUnits(line.Сумма));
      const total = parts.every((n) => n !== undefined)
        ? decimalAmount(parts.reduce((sum, n) => sum + n, 0n))
        : undefined;
      if (total === undefined) {
        validationIssues.push({
          path: "/draft/amount",
          code: "range",
          message: "Сумма строк не представима с точностью до сотых.",
        });
        return finish();
      }
      body.amount = total;
      const index = questions.findIndex((q) => q.field === "amount");
      if (index >= 0) questions.splice(index, 1);
      const amount = fields.find((f) => f.field === "amount");
      if (amount) Object.assign(amount, { status: "default", value: body.amount });
    }
  }
  if (
    action === "create" &&
    r.kind === "document" &&
    props.has("Posted") &&
    draft.sampleRef &&
    lookup.org &&
    (!needsOrg || lookup.org)
  ) {
    const rows = await lookup.rows(set, {
      org: lookup.org,
      posted: true,
      operation: body.ВидОперации,
      id: textOf(draft.sampleRef) || undefined,
    });
    let sample = rows[0];
    if (sample) {
      const verified =
        rows.length === 1
          ? await readPaymentSource(textOf(sample.Ref_Key), lookup.org).catch(() => undefined)
          : undefined;
      const cp = (value: unknown) => {
        const ref = guidValue(value);
        return ref === EMPTY_GUID ? undefined : ref;
      };
      sample =
        verified &&
        verified.Posted === true &&
        typeof verified.Date === "string" &&
        z.iso.date().safeParse(verified.Date.slice(0, 10)).success &&
        verified.Date.slice(0, 10) <= date &&
        (!resolvedFields.ВидОперации || verified.ВидОперации === resolvedFields.ВидОперации) &&
        (!resolvedFields.ВалютаДокумента_Key ||
          cp(verified.ВалютаДокумента_Key) === cp(resolvedFields.ВалютаДокумента_Key)) &&
        (!resolvedFields.ДоговорКонтрагента_Key ||
          cp(verified.ДоговорКонтрагента_Key) === cp(resolvedFields.ДоговорКонтрагента_Key)) &&
        cp(verified.Контрагент_Key) === cp(resolvedFields.Контрагент_Key || lookup.party)
          ? verified
          : undefined;
    }
    if (draft.sampleRef && !sample)
      ask("sample", "Образец", "Выберите проведённый образец этой организации.");
    lookup.remember(
      "sample",
      (sample ? [sample] : []).map((m) => lookup.hit(m)),
    );
    if (sample) {
      fields.push({
        field: "sample",
        label: "Образец",
        type: "ref",
        status: "default",
        required: false,
        ...lookup.hit(sample),
        candidates: candidates.sample,
      });
      if (def && "sampleRef" in def.input) body.sampleRef = sample.Ref_Key;
      if (!def) {
        const accounting = (key: string, v: unknown) =>
          /^СчетУчета.*_Key$/.test(key) && guidValue(v) && v !== EMPTY_GUID;
        for (const [k, v] of Object.entries(sample)) if (accounting(k, v) && props.has(k)) body[k] ??= v;
        for (const [name, rows] of Object.entries(tables)) {
          const examples = sample[name];
          if (!Array.isArray(examples)) continue;
          for (const line of rows as Row[]) {
            const match = examples.find(
              (x) => line.Номенклатура_Key && row(x).Номенклатура_Key === line.Номенклатура_Key,
            );
            for (const [k, v] of Object.entries(row(match))) if (accounting(k, v)) line[k] ??= v;
          }
        }
      }
    }
  }
  if (parameters && action === "create" && draft.sampleRef && !lookup.org)
    ask("sample", "Образец", "Сначала уточните организацию образца.");
  if (!def && action === "create" && parameters && set === "Document_ЗакрытиеМесяца") {
    const flags = parameters.header.filter((b) => b.param.kind === "boolean");
    if (flags.length && !flags.some((b) => resolvedFields[b.param.onec] === true)) {
      ask(
        "operations",
        "Операции закрытия",
        "Какие операции закрытия месяца выполнить? Выберите их из доступных полей документа.",
      );
    }
    const next = new Date(date + "T00:00:00Z");
    next.setUTCDate(next.getUTCDate() + 1);
    if (next.getUTCDate() !== 1)
      ask("date", "Дата закрытия", "Укажите последний календарный день закрываемого месяца.");
  }
  if (!def && !info.entitySet) ask("target", r.title, "В этой базе документ или справочник недоступен.");
  if (!def && action === "create" && r.name === "purchases" && !Object.keys(tables).length)
    ask("lines", "Строки", "Какие товары или услуги поступили?");
  if (!def && action === "patch" && !Object.keys(body).length)
    ask("draft", "Реквизиты", "Что изменить в документе?");
  if (!def && !r.methods.includes(action === "patch" ? "patch" : "create"))
    ask("target", r.title, "В этой базе выбранное действие недоступно.");
  if (!def && r.kind === "catalog" && action === "create") {
    notes.push(
      "REST не создаёт элементы этого справочника: выберите существующий вариант из списка или создайте его в 1С.",
    );
    return finish();
  }
  if (!questions.length) {
    try {
      if (def) {
        const args = workflowArgs(def, body);
        preview(def.tool, args, args);
      } else {
        if (action === "create" && isBankVoucher(set)) applyStatementDate(set, body);
        const mapped = await toOnec(conn, r, set, body, {
          editing: action === "patch",
        });
        if (parameters) {
          validationIssues.push(...checkMapped(parameters, mapped.fields, mapped.tables));
          if (action === "create") {
            validationIssues.push(...payrollRequirements(parameters, mapped.fields, mapped.tables));
            validationIssues.push(...tradeRequirements(parameters, mapped.fields, mapped.tables));
          }
        }
        if (validationIssues.length) return finish();
        await assertReferenceValues(conn, set, { ...mapped.fields, ...mapped.tables }, current);
        await assertContractExists(conn, set, mapped.fields, current);
        if (action === "create") {
          const unitNotes = await fillDocumentUnits(conn, set, mapped, lookup.org);
          notes.push(...unitNotes);
          if (unitNotes.length && body.tables) body.tables = mapped.tables;
        }
        if (showPaymentHistory && action === "create" && paymentSource) {
          paymentSource = async () => ({
            ...resolvedPaymentFields,
            ...mapped.fields,
            ...mapped.tables,
          });
        }
        if (showPaymentHistory && action === "patch")
          paymentSource = async () => {
            const changedOrg = mapped.fields.Организация_Key;
            if (
              verifiedPaymentSource &&
              (!Object.hasOwn(mapped.fields, "Организация_Key") || guidValue(changedOrg) === lookup.org)
            )
              return {
                ...verifiedPaymentSource,
                ...mapped.fields,
                ...mapped.tables,
              };
          };
        const args: Row = {
          entitySet: set,
          ...(id ? { ref: id } : {}),
          fields: Object.fromEntries(
            Object.entries(mapped.fields).filter(
              ([k]) => action === "patch" || (k !== "Date" && k !== "Организация_Key"),
            ),
          ),
        };
        if (action === "create") {
          args.date = date;
          if (lookup.org) args.organization = lookup.org;
          if (candidates.sample?.length) args.sampleRef = candidates.sample[0]!.guid;
        }
        if (Object.keys(mapped.tables).length) args.tables = mapped.tables;
        preview(
          r.kind === "catalog"
            ? "write.entity.update_entity"
            : action === "patch"
              ? "write.document.update_document"
              : "write.document.create_document",
          args,
          body,
        );
      }
    } catch (e) {
      if (!(e instanceof ProblemError)) throw e;
      const key = e.problem.param ?? "draft";
      ask(key, humanLabel(key), humanError(e.problem.what, "Проверьте заполнение документа."));
    }
  }
  return finish(!!actions.length && questions.length === actions.length);
}
