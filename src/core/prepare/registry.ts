import { KZ_FLOW_BY_SET } from "../../tools/kz-flow.js";

/**
 * Реестр видов документов для read.document.prepare_document: обязательные поля шапки и строк «Услуги», откуда
 * берётся значение (resolver), зависимости (договор — после контрагента и организации), умолчания и инструмент
 * записи, которому prepare отдаёт готовые аргументы. Название и подсказки вида — в KZ_FLOW (kz-flow.ts).
 * Сверка с базой: test/prepare-registry.test.ts ($metadata из ONEC_METADATA_FILE) и dist/scripts/probe-prepare.js.
 */

export type PrepareKind = "invoice" | "services_sale" | "services_receipt";

export type Resolver =
  | "organization"
  | "counterparty"
  | "contract"
  | "nomenclature"
  | "currency"
  | "orgBankAccount"
  | "vatRate"
  | "catalog"
  /** Значение из черновика как есть (количество, цена, КНП, входящий номер). */
  | "value";

export interface PrepareFieldSpec {
  /** Понятное имя (словарь odata/vocab.ts или параметр инструмента записи). */
  key: string;
  /** Реквизит 1С. */
  onec: string;
  label: string;
  /** Подпись в родительном падеже — для «Покупателя «…» в базе нет» (склеивать окончания нельзя). */
  labelGenitive?: string;
  resolver: Resolver;
  /** Справочник для resolver "catalog". */
  catalog?: string;
  required: boolean | { when: "vatPayer" | "costSubconto" };
  dependsOn?: readonly string[];
  contractKind?: "СПокупателем" | "СПоставщиком";
  /** Номенклатура строки — услуга. */
  service?: boolean;
  default?:
    "singleOrganization" | "tenge" | "orgMainBank" | "today" | "fromSample" | "createContractBn" | "one";
}

/** Разобранный черновик — то, из чего собираются аргументы инструмента записи. */
export interface ResolvedDraft {
  organization: string;
  counterparty: string;
  /** Нет — договор создаст инструмент записи («Договор б/н»). */
  contract?: string | undefined;
  date: string;
  /** Только если валюта указана в черновике. */
  currency?: string | undefined;
  /** Только если счёт указан в черновике. */
  bankAccount?: string | undefined;
  knp?: string | undefined;
  incomingNumber?: string | undefined;
  incomingDate?: string | undefined;
  sampleRef?: string | undefined;
  expenseAccount?: string | undefined;
  costArticle?: string | undefined;
  lines: Array<{
    ref: string;
    quantity: number;
    price: number;
    content?: string | undefined;
    /** Ставка названием («16%») — для quick_invoice/quick_sale. */
    vatRate?: string | undefined;
    /** Проверенная ссылка для поступления услуг или при выборе между ставками одного процента. */
    vatRateRef?: string | undefined;
  }>;
}

export interface PrepareDocSpec {
  kind: PrepareKind;
  entitySet: string;
  /** Как называют вид бухгалтер и агент (в нижнем регистре, ё → е). */
  aliases: readonly string[];
  fixed?: Readonly<Record<string, string>>;
  header: readonly PrepareFieldSpec[];
  rows: { table: "Услуги"; key: "services"; fields: readonly PrepareFieldSpec[]; min: 1 };
  writeWith: { tool: string; toArgs: (p: ResolvedDraft) => Record<string, unknown> };
  checkedOn?: string;
  /** Название вида для ответа (узкое — только услуги); общий вид 1С и подсказки — KZ_FLOW_BY_SET. */
  title: string;
}

const ORGANIZATION: PrepareFieldSpec = {
  key: "organization",
  onec: "Организация_Key",
  label: "Организация",
  resolver: "organization",
  required: true,
  default: "singleOrganization",
};

const counterparty = (label: string, labelGenitive: string): PrepareFieldSpec => ({
  key: "counterparty",
  onec: "Контрагент_Key",
  label,
  labelGenitive,
  resolver: "counterparty",
  required: true,
});

const contract = (kind: "СПокупателем" | "СПоставщиком"): PrepareFieldSpec => ({
  key: "contract",
  onec: "ДоговорКонтрагента_Key",
  label: "Договор",
  resolver: "contract",
  required: true,
  dependsOn: ["counterparty", "organization"],
  contractKind: kind,
  ...(kind === "СПокупателем" ? { default: "createContractBn" as const } : {}),
});

const CURRENCY: PrepareFieldSpec = {
  key: "currency",
  onec: "ВалютаДокумента_Key",
  label: "Валюта",
  resolver: "currency",
  required: true,
  dependsOn: ["contract"],
  default: "tenge",
};

const serviceRows = (extra: readonly PrepareFieldSpec[] = []): PrepareDocSpec["rows"] => ({
  table: "Услуги",
  key: "services",
  min: 1,
  fields: [
    {
      key: "nomenclature",
      onec: "Номенклатура_Key",
      label: "Услуга",
      resolver: "nomenclature",
      required: true,
      service: true,
    },
    {
      key: "quantity",
      onec: "Количество",
      label: "Количество",
      resolver: "value",
      required: true,
      default: "one",
    },
    { key: "price", onec: "Цена", label: "Цена", resolver: "value", required: true },
    {
      key: "vat_rate",
      onec: "СтавкаНДС_Key",
      label: "Ставка НДС",
      resolver: "vatRate",
      required: { when: "vatPayer" },
      dependsOn: ["organization"],
    },
    ...extra,
  ],
});

/** Строки quick_invoice / quick_sale: одинаковые ключи во всех строках (TOON — одной таблицей). */
const quickLines = (p: ResolvedDraft) =>
  p.lines.map((l) => ({
    ref: l.ref,
    kind: "service",
    quantity: l.quantity,
    price: l.price,
    ...(l.vatRate ? { vatRate: l.vatRate } : {}),
    ...(l.vatRateRef ? { vatRateRef: l.vatRateRef } : {}),
  }));

export const PREPARE_DOCUMENTS: readonly PrepareDocSpec[] = [
  {
    kind: "invoice",
    entitySet: "Document_СчетНаОплатуПокупателю",
    title: "Счёт на оплату покупателю",
    aliases: [
      "invoice",
      "customer_invoice",
      "счет",
      "счет на оплату",
      "счет на оплату покупателю",
      "счет покупателю",
      "счетнаоплатупокупателю",
      "document_счетнаоплатупокупателю",
    ],
    header: [
      ORGANIZATION,
      counterparty("Покупатель", "Покупателя"),
      contract("СПокупателем"),
      CURRENCY,
      {
        key: "bank_account",
        onec: "СтруктурнаяЕдиница",
        label: "Банковский счёт",
        resolver: "orgBankAccount",
        catalog: "Catalog_БанковскиеСчета",
        required: false,
        dependsOn: ["organization", "currency"],
        default: "orgMainBank",
      },
      { key: "knp", onec: "КодНазначенияПлатежа", label: "КНП", resolver: "value", required: false },
    ],
    rows: serviceRows(),
    writeWith: {
      tool: "write.sales.quick_invoice",
      toArgs: (p) => ({
        organization: p.organization,
        buyer: p.counterparty,
        ...(p.contract ? { contract: p.contract } : {}),
        date: p.date,
        ...(p.currency ? { currency: p.currency } : {}),
        ...(p.bankAccount ? { bankAccount: p.bankAccount } : {}),
        ...(p.knp ? { paymentCode: p.knp } : {}),
        lines: quickLines(p),
      }),
    },
  },
  {
    kind: "services_sale",
    entitySet: "Document_РеализацияТоваровУслуг",
    title: "Реализация услуг (акт выполненных работ)",
    aliases: [
      "services_sale",
      "sale",
      "акт",
      "акт выполненных работ",
      "акт оказанных услуг",
      "реализация",
      "реализация услуг",
      "реализациятоваровуслуг",
      "document_реализациятоваровуслуг",
    ],
    fixed: { ВидОперации: "Услуги" },
    header: [ORGANIZATION, counterparty("Покупатель", "Покупателя"), contract("СПокупателем"), CURRENCY],
    rows: serviceRows(),
    writeWith: {
      tool: "write.sales.quick_sale",
      toArgs: (p) => ({
        organization: p.organization,
        buyer: p.counterparty,
        ...(p.contract ? { contract: p.contract } : {}),
        date: p.date,
        lines: quickLines(p),
      }),
    },
  },
  {
    kind: "services_receipt",
    entitySet: "Document_ПоступлениеТоваровУслуг",
    title: "Поступление услуг",
    aliases: [
      "services_receipt",
      "receipt",
      "поступление услуг",
      "поступление",
      "акт поставщика",
      "входящий акт",
      "поступлениетоваровуслуг",
      "document_поступлениетоваровуслуг",
    ],
    fixed: { ВидОперации: "Услуги" },
    header: [
      ORGANIZATION,
      counterparty("Поставщик", "Поставщика"),
      contract("СПоставщиком"),
      {
        key: "incoming_number",
        onec: "НомерВходящегоДокумента",
        label: "Входящий номер",
        resolver: "value",
        required: false,
      },
      {
        key: "incoming_date",
        onec: "ДатаВходящегоДокумента",
        label: "Входящая дата",
        resolver: "value",
        required: false,
      },
    ],
    rows: serviceRows([
      {
        key: "cost_article",
        onec: "СубконтоЗатратБУ1",
        label: "Статья затрат",
        resolver: "catalog",
        catalog: "Catalog_СтатьиЗатрат",
        required: { when: "costSubconto" },
        default: "fromSample",
      },
    ]),
    writeWith: {
      tool: "write.purchase.create_services_receipt",
      toArgs: (p) => ({
        organization: p.organization,
        counterpartyRef: p.counterparty,
        ...(p.contract ? { contractRef: p.contract } : {}),
        date: p.date,
        ...(p.incomingNumber ? { incomingNumber: p.incomingNumber } : {}),
        ...(p.incomingDate ? { incomingDate: p.incomingDate } : {}),
        ...(p.sampleRef ? { sampleRef: p.sampleRef } : {}),
        ...(p.expenseAccount ? { expenseAccount: p.expenseAccount } : {}),
        ...(p.costArticle ? { costArticle: p.costArticle } : {}),
        lines: p.lines.map((l) => ({
          nomenclatureRef: l.ref,
          ...(l.content ? { content: l.content } : {}),
          quantity: l.quantity,
          price: l.price,
          ...(p.lines.some((x) => x.vatRateRef) ? { vatRateRef: l.vatRateRef } : {}),
        })),
      }),
    },
  },
];

/** Ключ вида для сравнения: регистр, ё/е, пробелы и «_» не важны. */
const kindKey = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/^standardodata\./, "")
    .replace(/[\s_-]+/g, " ");

/** Вид документа по коду (invoice), имени 1С (Document_СчетНаОплатуПокупателю) или словами («счёт на оплату»). */
export function prepareDocSpec(kindOrSet: string): PrepareDocSpec | undefined {
  const k = kindKey(kindOrSet);
  return PREPARE_DOCUMENTS.find((d) => d.kind === kindOrSet || d.aliases.some((a) => kindKey(a) === k));
}

/** Подсказки вида из справочника документов КЗ (KZ_FLOW): проводки, нормы, советы по заполнению. */
export const prepareFlowDoc = (spec: PrepareDocSpec) => KZ_FLOW_BY_SET.get(spec.entitySet);
