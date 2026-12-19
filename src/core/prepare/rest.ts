import { z } from "zod";
import type { Connection } from "../../context.js";
import { ProblemError } from "../../errors.js";
import { withReadOnlyCall } from "../../odata/read-only-scope.js";
import { withReadScope } from "../../odata/read-scope.js";
import { kzNow } from "../../odata/kz-time.js";
import { guidValue, EMPTY_GUID } from "../../odata/guid.js";
import { odataGuid } from "../../odata/query.js";
import { TRANSFER_BASIS } from "../../tools/payroll-write.js";
import { CATALOG_FIELDS, DOCUMENT_FIELDS } from "../registry/common.js";
import { nomenclatureBatch } from "./candidates.js";
import { findCatalogEntity } from "./resolve.js";
import {
  getResource,
  type ResourceDef,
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
import { toOnec } from "../mapping.js";
import { assertReferenceValues, assertContractExists } from "../../odata/ref-values.js";
import { itemActions } from "../workflow-inputs.js";
import { KZ_FLOW_BY_SET } from "../../tools/kz-flow.js";
import { prepareDocumentDraft, prepareDocSpec } from "./index.js";
import { Lookups, display, fieldKey, refs, textOf } from "./lookups.js";
import { applyLineAmounts, paymentCopyDraft, sourcePayment } from "../source-payment.js";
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
  "платежное поручение": "payment-orders-outgoing",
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
  const { action, limit, draft } = input;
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
  const name = aliases[raw] ?? raw;
  const available = await conn.available();
  const native = /^(Document|Catalog)_[\p{L}\d_]+$/u.test(requested) && available.has(requested);
  const doc = requested.startsWith("Document_");
  // Пользовательское расширение базы доступно для анализа. Оно не расширяет список разрешённых записей.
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
        methods: ["list", "get"],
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
  if (!first)
    throw invalid(
      "Вид документа или справочник не найден. Уточните ресурс в /v1/schema/documents или /v1/schema/catalogs. " +
        "Для счёта покупателю — quick-invoice, поставщика — supplier-invoice, перечисления в фонды — fund-transfer.",
    );
  const dest = first.kind === "workflow" ? workflowOf(first.name)?.target : first.name;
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
  const def = action === "create" && !folder && wfName ? workflowOf(wfName) : undefined;
  const info = await describeResource(r, conn);
  const set = info.entitySet ?? r.onecNames[0]!;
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
  const date = input.date ?? textOf(draft.date ?? draft.Дата ?? draft.Date ?? kzNow().date);
  if (!z.iso.date().safeParse(date).success) throw invalid("Нужна календарная дата в формате ГГГГ-ММ-ДД.");
  const org =
    input.organization ??
    (textOf(draft.organization ?? draft.organizationRef ?? draft.Организация_Key ?? draft.Организация) ||
      header);
  const lookup = new Lookups(
    conn,
    available,
    limit,
    date,
    /purchases|supplier|payments|orders-outgoing/.test(r.name),
  );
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
      options: (candidates[field] ?? []).map((h) => ({ id: h.guid, label: display(h) })),
    });
  };
  let writeWith: Row | undefined;
  let currentLines: Row | undefined;
  let possibleDuplicates: Row[] = [];
  const bankDocument = isPaymentHistorySet(set);
  let verifiedPaymentSource: Row | undefined;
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
    let linked;
    if (bankDocument && action === "create") {
      const source = { ...row(draft.fields), ...row(draft.attributes), ...draft };
      linked = await findLinkedPayments(conn, set, lookup.org, source, lookup.party).catch(() => ({
        linkedPayments: [],
        linkedPaymentCheck: {
          status: "incomplete" as const,
          complete: false,
          needsChoice: true,
          explanation: "Не удалось завершить проверку связанных платежей. Сверьте оплаты по счёту.",
        },
      }));
      const check = linked?.linkedPaymentCheck;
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
    }
    return {
      ready: !!writeWith,
      nextStep: writeWith ? "write_preview" : missing ? "create_missing" : "ask_user",
      target,
      ...(possibleDuplicates.length
        ? {
            possibleDuplicates,
            duplicateHint:
              "Сверьте комментарий и строки с заявкой. Совпадение даты, суммы и покупателя не доказывает дубль. Уточните выбор до подготовки ещё одного счёта.",
          }
        : {}),
      questions,
      ...(currentLines ? { currentLines } : {}),
      ...(await paymentFacts()),
      ...(verifiedPaymentSource ? { sourcePayment: sourcePayment(set, verifiedPaymentSource) } : {}),
      ...linked,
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
      actions,
      notes: [...new Set(notes)],
      elapsedMs: Math.round(performance.now() - started),
    };
  };
  let organization: Awaited<ReturnType<Lookups["organization"]>> = null;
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
      date,
      draft,
      organization: org,
      limit,
    });
    for (const [key, hits] of Object.entries(old.candidates))
      lookup.remember(key.replace(/^services\[/, "lines["), hits);
    const enrich = async (f: { guid?: string | undefined; name?: string | undefined }, field: string) => {
      if (f.guid && f.name && !known[f.guid]) {
        if (["organization", "counterparty", "contract", "bank_account"].includes(field))
          await lookup.pick(field, f.guid);
        if (!known[f.guid])
          lookup.remember(field, [{ guid: f.guid, name: f.name, score: 1 }, ...(candidates[field] ?? [])]);
      }
    };
    lookup.org = old.organization?.guid;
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
        if (!candidates[field]?.length) await lookup.pick(field, undefined);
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
      const total = old.lines.reduce((sum, line) => sum + Math.round(line.quantity * line.price! * 100), 0);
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
              Math.round(Number(doc.amount) * 100) === total,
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
      const args = workflowArgs(def, {
        ...old.writeWith.args,
        ...(invoiceVatMode === undefined ? {} : { sumIncludesVat: invoiceVatMode }),
      });
      writeWith = { tool: def.tool, args, rest: { method: "POST", path: workflowPath(def), body: args } };
    }
    return finish(old.nextStep === "create_missing");
  }
  const meta = (await conn.getMetadata()).entities.get(set);
  const props = new Map(meta?.properties.map((p) => [p.name, p]));
  const schema = def ? workflowBodySchema(def) : undefined;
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
        .map((f) => ({ ...f, required: props.get(f.onecName)?.nullable === false }));
  // Поля из метаданных без собственного обработчика не дают права создавать объект.
  const needsOrg =
    action === "create" &&
    !def?.organizationFrom?.(draft) &&
    (!!def?.organizationArg || (!def && props.has("Организация_Key")));
  if (needsOrg || org) {
    const pick = await lookup.pick("organization", org);
    organization = await lookup.organization();
    fields.push({ field: "organization", label: "Организация", required: needsOrg, type: "ref", ...pick });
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
    if (showPaymentHistory) {
      verifiedPaymentSource = await readPaymentSource(hit.guid, lookup.org).catch(() => undefined);
      if (!verifiedPaymentSource) {
        ask("id", r.title, "Выберите документ без пометки удаления в подтверждённой организации.");
        return finish();
      }
    }
    lookup.remember("id", [hit]);
    id = hit.guid;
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
      if ("issue" in normalized) {
        ask(normalized.field, normalized.field === "lines" ? "Расшифровка платежа" : "Сумма", normalized.issue);
        return finish();
      }
      const args = workflowArgs(copy, { ...normalized.draft, date, entitySet: set, ref: id });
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
          : (await getResourceItem({ conn, organizationHeader: header }, r.name, id, {
              fields: ["Ref_Key", "DeletionMark"],
              expand: "tables",
            })).data;
        if (!verifiedPaymentSource && (!activeDocument(detail, true) || guidValue(detail.id) !== guidValue(id)))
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
  const resolvedPaymentFields: Row = { Date: date, Организация_Key: lookup.org };
  if (
    showPaymentHistory &&
    action === "create" &&
    lookup.org &&
    !questions.some((q) => q.field === "organization")
  )
    paymentSource = async () => resolvedPaymentFields;
  const source = { ...row(draft.fields), ...row(draft.attributes), ...draft };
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
  const priority = (s: Spec) =>
    ["counterparty", "contract"].indexOf(genericKey(s)) === -1 ? 2 : genericKey(s) === "counterparty" ? 0 : 1;
  let batch = new Map<string, FieldPick>();
  const resolve = async (s: Spec, value: unknown, out: Row, at = "", table?: string) => {
    const field = genericKey(s),
      key = at + field,
      onec = s.onecName ?? s.name;
    if (field === "organization" || s.name === def?.organizationArg) return;
    const label = humanLabel(refs[field] ? field : onec);
    const nav = (
      table ? (await conn.getMetadata()).entities.get(set + "_" + table) : meta
    )?.navigations?.find((n) => n.name === onec.replace(/_Key$/, ""))?.toType;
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
    const ref =
      s.refOnec ??
      s.ref ??
      nav ??
      (field === "owner" && inputFields.ownerKind === "organization" ? "organizations" : refs[field]) ??
      (field === "basis" ? basis[def?.resource ?? ""] : field === "sample" ? set : undefined);
    const values = s.allowedValues ?? (!at ? KZ_FLOW_BY_SET.get(set)?.enums?.[onec] : undefined);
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
        (def?.resource === "fund-transfer" && field === "period" && !inputFields.basisRef) ||
        (def?.resource === "quick-sale" && !draft.basis && ["counterparty", "lines"].includes(field)));
    if (field === "sample" && !at && action === "create" && props.has("Posted")) return;
    const given = value !== undefined && value !== null && value !== "";
    if (!given && (action === "patch" || (!needed && !isRef && !values))) return;
    let pick: FieldPick = { status: given ? "found" : "missing", candidates: [] };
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
    } else if (isRef) {
      pick = await lookup.pick(
        field,
        value,
        ref,
        key,
        field === "nomenclature" ? batch.get(textOf(value)) : undefined,
      );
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
    if (["found", "default"].includes(pick.status) && (given || pick.guid)) {
      out[s.name] = value;
      if (showPaymentHistory && !at && (!isRef || pick.guid)) resolvedPaymentFields[onec] = value;
    } else if (needed || given) ask(key, label);
    if (!at)
      fields.push({
        field: key,
        label,
        required: !!needed,
        type,
        status: pick.status,
        guid: pick.guid,
        name: pick.name,
        candidates: pick.candidates,
        note: pick.note ? humanError(pick.note, "") || undefined : undefined,
        ...(!isRef && given ? { value } : {}),
      });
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
    const texts = nom
      ? (values as unknown[])
          .map((v) => {
            const rec = row(v);
            return textOf(rec[find(nom, rec) ?? "name"] ?? rec.item);
          })
          .filter(Boolean)
      : [];
    batch =
      texts.length &&
      available.has("Catalog_Номенклатура") &&
      (goods || key === "services" || key === "Услуги")
        ? await nomenclatureBatch(conn, [...new Set(texts)], {
            service: key === "services" || key === "Услуги",
            limit,
          })
        : new Map();

    for (const [i, v] of (values as unknown[]).entries()) {
      const src = { ...row(v) },
        out: Row = {},
        at = "lines[" + lines.length + "].";
      if (
        !def &&
        src.quantity !== undefined &&
        src.price !== undefined &&
        src.amount === undefined &&
        Number.isFinite(Number(src.quantity) * Number(src.price))
      )
        src.amount = Math.round(Number(src.quantity) * Number(src.price) * 100) / 100;
      const before = questions.length;
      for (const col of columns) {
        const k = find(col, src);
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

        if (k || !def || col.required || ["employee", "nomenclatureRef"].includes(col.name))
          await resolve(col, k ? src[k] : undefined, out, at, table?.name);
      }
      if (def?.resource.startsWith("quick-") && goods) out.kind = src.kind ?? "goods";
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
    }
    if (def) body[key] = converted;
    else tables[table!.name] = converted;
  }
  if (Object.keys(tables).length) body.tables = tables;
  if (!def && r.name === "purchases" && !body.amount && specs.some((s) => s.name === "amount")) {
    const rows = Object.values(tables).flat().map(row);
    if (rows.length && rows.every((line) => typeof line.Сумма === "number")) {
      body.amount = Math.round(rows.reduce((n, line) => n + Number(line.Сумма), 0) * 100) / 100;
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
    (!bankDocument || (draft.sampleRef && lookup.org)) &&
    (!needsOrg || lookup.org)
  ) {
    const rows = await lookup.rows(set, {
      org: lookup.org,
      posted: true,
      operation: body.ВидОперации,
      id: textOf(draft.sampleRef) || undefined,
    });
    let sample = rows[0];
    if (bankDocument && sample) {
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
        (!resolvedPaymentFields.ВидОперации || verified.ВидОперации === resolvedPaymentFields.ВидОперации) &&
        cp(verified.Контрагент_Key) === cp(resolvedPaymentFields.Контрагент_Key)
          ? verified
          : undefined;
    }
    if (draft.sampleRef && !(bankDocument ? sample : rows.length))
      ask("sample", "Образец", "Выберите проведённый образец этой организации.");
    lookup.remember(
      "sample",
      (bankDocument ? (sample ? [sample] : []) : rows).map((m) => lookup.hit(m)),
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
  if (bankDocument && action === "create" && draft.sampleRef && !lookup.org)
    ask("sample", "Образец", "Сначала уточните организацию образца.");
  if (!def && !info.entitySet) ask("target", r.title, "В этой базе документ или справочник недоступен.");
  if (!def && action === "create" && r.name === "purchases" && !Object.keys(tables).length)
    ask("lines", "Строки", "Какие товары или услуги поступили?");
  if (!def && action === "patch" && !Object.keys(body).length)
    ask("draft", "Реквизиты", "Что изменить в документе?");
  if (!def && !r.methods.includes(action === "patch" ? "patch" : "create"))
    ask("target", r.title, "В этой базе выбранное действие недоступно.");
  if (!def && r.kind === "catalog" && action === "create") {
    notes.push(
      "Создание элементов этого справочника через чат не поддерживается — выберите существующий вариант из списка или создайте его в 1С.",
    );
    return finish();
  }
  if (!questions.length) {
    try {
      if (def) {
        const args = workflowArgs(def, body);
        preview(def.tool, args, args);
      } else {
        const mapped = await toOnec(conn, r, set, body, { editing: action === "patch" });
        await assertReferenceValues(conn, set, { ...mapped.fields, ...mapped.tables }, current);
        await assertContractExists(conn, set, mapped.fields, current);
        if (showPaymentHistory && action === "create" && paymentSource) {
          paymentSource = async () => ({ ...resolvedPaymentFields, ...mapped.fields, ...mapped.tables });
        }
        if (showPaymentHistory && action === "patch")
          paymentSource = async () => {
            const changedOrg = mapped.fields.Организация_Key;
            if (
              verifiedPaymentSource &&
              (!Object.hasOwn(mapped.fields, "Организация_Key") || guidValue(changedOrg) === lookup.org)
            )
              return { ...verifiedPaymentSource, ...mapped.fields, ...mapped.tables };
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
