import {
  A,
  ACCOUNT_FIELDS,
  ACCOUNT_FILTERS,
  ACCOUNT_SORTS,
  CATALOG_ACTIONS,
  CATALOG_FIELDS,
  CATALOG_FILTERS,
  CATALOG_SORTS,
  DOCUMENT_ACTIONS,
  DOCUMENT_FIELDS,
  DOCUMENT_FILTERS,
  DOCUMENT_SORTS,
  F,
  PAGE_FILTERS,
  REGISTER_FIELDS,
  REGISTER_FILTERS,
  REGISTER_SORTS,
  boolFilter,
  eqFilter,
  rowFilter,
  specialFilter,
  textFilter,
} from "./common.js";
import type { ActionSpec, FieldSpec, FilterSpec, GroupName, Method, ResourceDef } from "./types.js";

/**
 * Ресурсы `/v1` (план §2.1–§2.9 с поправками DECISIONS: #4 — e-docs/service-acts и e-docs/snt; #9 — вторая волна
 * в индексе как planned — уровень A читается с PLAN2 PR 6 и пишется с PR 7, уровень B только читается с PR 8; #10 — vat-receipt-kinds, budget-payment-kinds, commission-sales-reports, fund-transfers
 * остаются и при неопубликованном объекте дают 424; #11 — корректировка долга только чтение и предпросмотр).
 * Цифры `prod` — чтения/записи агента на проде (inventory.md).
 */

const ALL: readonly Method[] = ["list", "get", "create", "replace", "patch", "delete"];
const NO_PUT: readonly Method[] = ["list", "get", "create", "patch", "delete"];
const RO: readonly Method[] = ["list", "get"];
/**
 * Справочник, который ведёт бухгалтер, а создаёт свой инструмент (create_entity, приём на работу): карточку можно
 * поправить и пометить на удаление — иначе ошибочно созданный элемент остаётся в базе.
 */
const EDIT: readonly Method[] = ["list", "get", "patch", "delete"];
const LIST: readonly Method[] = ["list"];

type Opts = Partial<Omit<ResourceDef, "name" | "title" | "group" | "kind">> & {
  /** Доп. фильтры к общим. */
  extraFilters?: readonly FilterSpec[];
  /** Доп. поля к общим. */
  extraFields?: readonly FieldSpec[];
  extraActions?: readonly ActionSpec[];
};

function make(
  base: Pick<ResourceDef, "kind" | "fields" | "filters" | "sorts" | "methods" | "actions"> & {
    defaultSort?: string;
  },
  group: GroupName,
  name: string,
  onec: string | readonly string[],
  title: string,
  opts: Opts,
): ResourceDef {
  const { extraFilters = [], extraFields = [], extraActions = [], ...rest } = opts;
  const methods = rest.methods ?? base.methods;
  const writable = methods.some((m) => m !== "list" && m !== "get");
  return {
    name,
    group,
    title,
    kind: base.kind,
    onecNames: typeof onec === "string" ? [onec] : onec,
    aliases: [],
    wave: 1,
    fields: [...(rest.fields ?? base.fields), ...extraFields],
    filters: [...(rest.filters ?? base.filters), ...extraFilters],
    sorts: rest.sorts ?? base.sorts,
    ...(base.defaultSort ? { defaultSort: base.defaultSort } : {}),
    ...rest,
    methods,
    // Только чтение — без действий записи (кроме явно заданных).
    actions: [...(rest.actions ?? (writable ? base.actions : [])), ...extraActions],
  };
}

const catalog = (
  name: string,
  onec: string | readonly string[],
  title: string,
  opts: Opts = {},
  group: GroupName = "catalogs",
) =>
  make(
    {
      kind: "catalog",
      fields: CATALOG_FIELDS,
      filters: CATALOG_FILTERS,
      sorts: CATALOG_SORTS,
      defaultSort: "name",
      methods: NO_PUT,
      actions: CATALOG_ACTIONS,
    },
    group,
    name,
    onec,
    title,
    opts,
  );

const document = (
  name: string,
  onec: string | readonly string[],
  title: string,
  opts: Opts = {},
  group: GroupName = "documents",
) =>
  make(
    {
      kind: "document",
      fields: DOCUMENT_FIELDS,
      filters: DOCUMENT_FILTERS,
      sorts: DOCUMENT_SORTS,
      defaultSort: "-date,-number",
      methods: ALL,
      actions: DOCUMENT_ACTIONS,
    },
    group,
    name,
    onec,
    title,
    opts,
  );

const register = (
  kind: "accumulation-register" | "information-register",
  name: string,
  onec: string | readonly string[],
  title: string,
  opts: Opts = {},
  group: GroupName = kind === "accumulation-register" ? "registers/accumulation" : "registers/information",
) =>
  make(
    {
      kind,
      fields: REGISTER_FIELDS,
      filters: REGISTER_FILTERS,
      sorts: REGISTER_SORTS,
      defaultSort: "period",
      methods: LIST,
      actions: [],
    },
    group,
    name,
    onec,
    title,
    opts,
  );

/**
 * Любой опубликованный справочник, документ или регистр, которого нет в реестре (эквайринг, страны мира, сертификаты,
 * объекты доработанных конфигураций): читается под именем 1С с общими отборами, сортировкой и полями. Прод 17–23.12.2026:
 * объект опубликован, а агент отвечал «нет доступа к ресурсу». Имя части документа (`Document_X_Товары`) — не объект.
 */
export function publishedObject(entitySet: string): ResourceDef | undefined {
  const [, prefix, name] =
    /^(Catalog|ChartOfCharacteristicTypes|ChartOfCalculationTypes|Document|InformationRegister|AccumulationRegister)_([^_]+)$/.exec(
      entitySet,
    ) ?? [];
  if (!prefix || !name) return undefined;
  const words = name.replace(/([а-яёa-z0-9])([А-ЯЁA-Z])/g, "$1 $2");
  const opts: Opts = { readOnlyNote: "Объект вне справочника API: по имени 1С он только читается." };
  if (prefix === "Document")
    return document(entitySet, entitySet, words, {
      methods: RO,
      readOnlyNote:
        "Своего раздела записи у этого вида нет: черновик готовит инструмент create_document, правку — update_document " +
        `(entitySet ${entitySet}).`,
    });
  if (prefix === "InformationRegister")
    return register("information-register", entitySet, entitySet, words, opts);
  if (prefix === "AccumulationRegister")
    return register("accumulation-register", entitySet, entitySet, words, opts);
  return catalog(entitySet, entitySet, words, { ...opts, methods: RO });
}

/** Отчёт (только GET) или сценарий — обёртка над MCP-инструментом. */
const wrapped = (
  kind: "report" | "workflow" | "system",
  group: GroupName,
  name: string,
  title: string,
  tools: readonly string[],
  opts: Opts = {},
): ResourceDef =>
  make(
    {
      kind,
      fields: [],
      filters: [],
      sorts: [],
      methods: kind === "workflow" ? ["create"] : ["get"],
      actions: [],
    },
    group,
    name,
    [],
    title,
    { tools, ...opts },
  );

/** Подотчётное лицо авансового отчёта и доверенности. Реквизит 1С остаётся и в attributes. */
const ACCOUNTABLE: FieldSpec = {
  name: "individual",
  onec: ["ФизЛицо_Key", "Физлицо_Key"],
  aliases: ["физлицо", "ФизическоеЛицо", "ПодотчетноеЛицо", "подотчетноелицо", "person", "accountable"],
  type: "ref",
  ref: "individuals",
  preserveAttribute: true,
};

/** Фильтры документов с прода (план §2.2). */
const DF = {
  purpose: textFilter("purpose", ["НазначениеПлатежа"], "Подстрока назначения платежа", [
    "purposeContains",
    "назначение",
  ]),
  operationKind: eqFilter("operationKind", ["ВидОперации"], "Вид операции (значение перечисления 1С)", [
    "operationType",
    "operation_kind",
    "видоперации",
  ]),
  warehouse: eqFilter("warehouse", ["Склад_Key"], "Склад: id", ["склад", "warehouseRef"], {
    ref: "warehouses",
  }),
  bankAccount: eqFilter(
    "bankAccount",
    ["СчетОрганизации_Key"],
    "Банковский счёт организации: id",
    ["счеторганизации"],
    {
      ref: "bank-accounts",
    },
  ),
  cashDesk: eqFilter("cashDesk", ["Касса_Key"], "Касса: id", ["касса"], { ref: "cash-desks" }),
  individual: eqFilter(
    "individual",
    ["ФизЛицо_Key", "Физлицо_Key"],
    "Физическое лицо: id",
    ["физлицо", "person", "personRef"],
    {
      ref: "individuals",
    },
  ),
  incomingNumber: textFilter(
    "incomingNumber",
    ["НомерВходящегоДокумента"],
    "Номер входящего документа (подстрока)",
    ["входящийномер"],
  ),
  incomingDate: specialFilter(
    "incomingDate",
    "date",
    "eq",
    "Дата входящего документа",
    ["ДатаВходящегоДокумента"],
    {
      onec: ["ДатаВходящегоДокумента"],
    },
  ),
  /**
   * Точный номер входящего документа банка (НомерВходящегоДокумента, eq): «012» ≠ «12» ≠ «120», префиксы значимы.
   * Только для четырёх банковских ресурсов; у остальных прежний contains-фильтр incomingNumber не меняется.
   */
  bankIncomingNumber: eqFilter(
    "incomingNumber",
    ["НомерВходящегоДокумента"],
    "Номер входящего документа банка (точное совпадение)",
    ["входящийномер", "bankIncomingNumber"],
  ),
  paymentCode: eqFilter("paymentCode", ["КодНазначенияПлатежа"], "КНП (код назначения платежа)", [
    "knp",
    "кнп",
  ]),
  basis: textFilter("basis", ["Основание"], "Подстрока основания", ["основание"]),
  content: textFilter("content", ["Содержание"], "Подстрока содержания операции", ["содержание"]),
  item: eqFilter("item", ["Номенклатура_Key"], "Номенклатура: id", ["nomenclature", "номенклатура"], {
    ref: "items",
  }),
  direction: eqFilter("direction", ["Направление"], "Направление: Входящий | Исходящий", ["направление"], {
    type: "enum",
    values: ["Входящий", "Исходящий"],
  }),
  status: eqFilter("status", ["Статус"], "Статус (значение перечисления 1С, как в карточке документа)", [
    "статус",
  ]),
  registrationNumber: textFilter(
    "registrationNumber",
    ["РегистрационныйНомер"],
    "Регистрационный номер ИС ЭСФ",
    ["регистрационныйномер"],
  ),
} as const;

/** Фильтры по строкам табличных частей (PLAN2 PR 6): документы, в строках которых есть товар, ОС или НМА. */
const RF = {
  item: rowFilter(
    "item",
    ["Товары", "Услуги"],
    ["Номенклатура_Key"],
    "Номенклатура в строках товаров и услуг: id или название",
    ["nomenclature", "номенклатура", "товар"],
    { ref: "items" },
  ),
  fixedAsset: rowFilter(
    "fixedAsset",
    ["ОС", "ОсновныеСредства"],
    ["ОсновноеСредство_Key"],
    "Основное средство (в шапке или строках): id",
    ["основноесредство", "fixedAssetRef", "ос"],
    { ref: "fixed-assets" },
  ),
  intangibleAsset: rowFilter(
    "intangibleAsset",
    ["НематериальныеАктивы", "НМА"],
    ["НематериальныйАктив_Key"],
    "Нематериальный актив (в шапке или строках): id",
    ["нематериальныйактив", "intangibleAssetRef", "нма"],
    { ref: "intangible-assets" },
  ),
} as const;

const print = (...forms: string[]) => ({ printForms: forms });

/** Почему ресурс второй волны уровня B только читается (PLAN2 PR 8): подсказка 405 и `readOnlyNote` схемы. */
const RO_CATALOG =
  "Только чтение: классификатор — его элементы ведёт 1С или портал госорганов, а не бухгалтер.";
/**
 * Документы, которые заполняет бухгалтер, пишутся через REST все: черновик, правка, проведение отдельным согласием.
 * Пока рядом работал MCP, их создавал общий create_document, а раздел REST отвечал 405; без MCP это потеря (24.12.2026:
 * исполнительный лист, приём на работу, требование-накладная и ещё 18 видов). Закрыты только расчёты самой 1С
 * (DECISIONS #1) и ЭДВС — у неё свой сценарий. Полноту проверяет core-registry.test.ts по KZ_FLOW.
 */
const WN_PAYROLL = [
  "Суммы, проценты и сроки — из запроса или документа-основания: API зарплату, налоги и удержания не считает.",
];
const WN_TAX = ["Базу и сумму налога передаёт клиент: API их не считает."];
const RO_CALCULATED =
  "Только чтение: расчёт 1С (DECISIONS #1) — документ заполняет и рассчитывает 1С, API суммы не считает и не записывает.";

// ─── /v1/catalogs ───────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Входящие номер/дата четырёх банковских ресурсов (исходящие и входящие платёжные поручения, ордера
 * поступления/списания): реквизиты 1С `НомерВходящегоДокумента` / `ДатаВходящегоДокумента` опубликованы и
 * пишутся самой 1С на создании и правке (подтверждено записью через форму), проект принимает их и по русским
 * ключам — поэтому английские алиасы тоже записываемые, а не readOnly. Внутренний `Number` остаётся отдельным
 * полем и сюда не маппится; нет реквизита в $metadata — запись отклоняется как unknown_field (строго).
 */
const bankNumberFields: readonly FieldSpec[] = [
  {
    name: "incomingNumber",
    onec: ["НомерВходящегоДокумента"],
    type: "string",
    aliases: ["НомерВходящегоДокумента"],
    description:
      "Номер входящего документа банка — строкой (нули и префиксы значимы: «0123» ≠ «123»). Пишется на создании и правке.",
    preserveAttribute: true,
  },
  {
    name: "incomingDate",
    onec: ["ДатаВходящегоДокумента"],
    type: "date",
    aliases: ["ДатаВходящегоДокумента"],
    description: "Дата входящего документа банка — ISO «YYYY-MM-DD». Пишется на создании и правке.",
    preserveAttribute: true,
  },
];

const CATALOGS: ResourceDef[] = [
  catalog("counterparties", "Catalog_Контрагенты", "Контрагенты", {
    methods: ALL,
    prod: { read: 724, write: 178 },
    aliases: ["Контрагенты", "контрагент"],
    extraFields: [
      {
        name: "bin",
        onec: ["ИдентификационныйКодЛичности"],
        type: "string",
        aliases: ["iin", "бин", "иин", "inn"],
      },
    ],
    extraFilters: [
      eqFilter(
        "bin",
        ["ИдентификационныйКодЛичности"],
        "БИН/ИИН (12 цифр), можно до 20 через запятую",
        ["iin", "inn", "bins", "бин", "иин"],
        { many: true },
      ),
      specialFilter(
        "counterpartyType",
        "enum",
        "special",
        "Категория контрагента",
        ["counterpartyKind", "kind", "ЮрФизЛицо"],
        { values: ["legal-entity", "sole-proprietor", "individual", "non-resident", "government"] },
      ),
    ],
    tools: [
      "read.counterparty.find_counterparty",
      "read.counterparty.get_counterparty",
      "write.counterparty.create_counterparty",
    ],
    subresources: ["contact-info"],
  }),
  catalog("contracts", "Catalog_ДоговорыКонтрагентов", "Договоры контрагентов", {
    methods: ALL,
    prod: { read: 101, write: 18 },
    aliases: [
      "Catalog_Договоры",
      "Catalog_ДоговорКонтрагента",
      "Document_ДоговорКонтрагента",
      "ДоговорыКонтрагентов",
      "Договоры",
    ],
    fields: [
      ...CATALOG_FIELDS,
      { ...F.number, onec: ["НомерДоговора"], aliases: [...F.number.aliases, "Номер"] },
      { ...F.date, onec: ["ДатаДоговора"], aliases: [...F.date.aliases, "Дата"] },
      { ...F.counterparty, onec: ["Owner_Key", "Owner"] },
      { ...F.currency, onec: ["ВалютаВзаиморасчетов_Key"] },
    ].filter((f) => f.name !== "owner"),
    extraFilters: [
      eqFilter("kind", ["ВидДоговора"], "Вид договора (СПокупателем, СПоставщиком, Прочее…)", [
        "видДоговора",
        "contractKind",
      ]),
      eqFilter("organization", ["Организация_Key"], "Организация: id", ["организация"], {
        ref: "organizations",
      }),
    ],
    description: "owner — контрагент (обязателен по смыслу: без него — предупреждение).",
  }),
  catalog("bank-accounts", "Catalog_БанковскиеСчета", "Банковские счета", {
    methods: ALL,
    prod: { read: 39, write: 11 },
    extraFilters: [
      textFilter("accountNumber", ["НомерСчета"], "Номер счёта (IBAN, подстрока)", ["iban", "номерсчета"]),
      eqFilter("bank", ["Банк_Key"], "Банк: id", ["банк"], { ref: "banks" }),
      eqFilter("currency", ["ВалютаДенежныхСредств_Key"], "Валюта счёта: id", ["валюта"], {
        ref: "currencies",
      }),
    ],
    tools: ["write.counterparty.create_bank_account"],
  }),
  catalog("contact-persons", "Catalog_КонтактныеЛица", "Контактные лица", {
    prod: { read: 0, write: 1 },
    tools: ["write.counterparty.create_contact_person"],
  }),
  catalog("items", "Catalog_Номенклатура", "Номенклатура", {
    methods: ALL,
    prod: { read: 119, write: 38 },
    aliases: ["Номенклатура", "nomenclature", "products"],
    extraFilters: [
      textFilter("article", ["Артикул"], "Артикул (подстрока)", ["артикул", "sku"]),
      boolFilter("isService", ["Услуга"], "Услуга (true) или товар (false)", ["service", "услуга"]),
    ],
    extraActions: [
      {
        name: "copy-import-item",
        title: "Создать артикул по образцу импортного",
        via: "tool:write.catalog.copy_import_item",
        // Новая карточка, а не действие над существующей: POST /v1/catalogs/items/actions/copy-import-item (PLAN2 PR 5).
        collection: true,
      },
    ],
    tools: [
      "read.nomenclature.list_nomenclature",
      "write.catalog.create_nomenclature",
      "write.catalog.update_nomenclature",
    ],
  }),
  catalog("item-groups", "Catalog_НоменклатурныеГруппы", "Номенклатурные группы", {
    prod: { read: 0, write: 27 },
  }),
  catalog(
    "units",
    ["Catalog_КлассификаторЕдиницИзмерения", "Catalog_ЕдиницыИзмерения"],
    "Единицы измерения",
    {
      methods: EDIT,
    },
  ),
  catalog("warehouses", "Catalog_Склады", "Склады", {
    prod: { read: 3, write: 28 },
    extraFilters: [eqFilter("kind", ["ВидСклада"], "Вид склада", ["видсклада"])],
  }),
  catalog("cash-desks", "Catalog_Кассы", "Кассы", { prod: { read: 4, write: 22 } }),
  catalog("cost-items", "Catalog_СтатьиЗатрат", "Статьи затрат", { prod: { read: 32, write: 25 } }),
  catalog("income-items", "Catalog_Доходы", "Доходы (статьи доходов)", {
    prod: { read: 18, write: 15 },
    aliases: ["Catalog_ДоходыИРасходы", "Catalog_СтатьиДоходов"],
  }),
  catalog("cash-flow-items", "Catalog_СтатьиДвиженияДенежныхСредств", "Статьи движения денежных средств", {
    prod: { read: 3, write: 12 },
  }),
  catalog("deferred-expenses", "Catalog_РасходыБудущихПериодов", "Расходы будущих периодов", {
    prod: { read: 22, write: 21 },
  }),
  catalog("fixed-assets", "Catalog_ОсновныеСредства", "Основные средства", { prod: { read: 6, write: 26 } }),
  catalog("departments", "Catalog_ПодразделенияОрганизаций", "Подразделения организаций", {
    prod: { read: 7, write: 27 },
  }),
  catalog("price-types", "Catalog_ТипыЦенНоменклатуры", "Типы цен номенклатуры", {
    prod: { read: 0, write: 27 },
    aliases: ["Catalog_ТипыЦен", "Catalog_ТиповЦенНоменклатуры"],
  }),
  catalog("vat-rates", "Catalog_СтавкиНДС", "Ставки НДС", {
    methods: RO,
    prod: { read: 16, write: 0 },
    extraFilters: [eqFilter("rate", ["Ставка"], "Ставка (число)", ["ставка"])],
  }),
  catalog("banks", "Catalog_Банки", "Банки", {
    prod: { read: 6, write: 0 },
    extraFilters: [eqFilter("bik", ["БИК", "Code"], "БИК банка", ["бик", "bic", "swift"])],
    tools: ["write.catalog.create_bank"],
    description: "Создание — только по проверенным БИК и наименованию.",
  }),
  catalog("currencies", "Catalog_Валюты", "Валюты", { methods: RO, prod: { read: 3, write: 0 } }),
  catalog("organizations", "Catalog_Организации", "Организации", {
    methods: RO,
    prod: { read: 3, write: 0 },
    extraFields: [
      { name: "bin", onec: ["ИдентификационныйНомер"], type: "string", aliases: ["бин", "иин", "iin"] },
    ],
    extraFilters: [eqFilter("bin", ["ИдентификационныйНомер"], "БИН/ИИН организации", ["бин", "иин", "iin"])],
    tools: ["read.system.list_organizations", "read.organization.get_organization_card"],
  }),
  catalog("users", "Catalog_Пользователи", "Пользователи", { methods: RO, prod: { read: 6, write: 0 } }),
  catalog("individuals", "Catalog_ФизическиеЛица", "Физические лица", {
    aliases: ["physical-persons", "natural-persons", "persons"],
    prod: { read: 4, write: 23 },
    extraFields: [
      { name: "iin", onec: ["ИдентификационныйКодЛичности"], type: "string", aliases: ["иин", "бин"] },
    ],
    extraFilters: [eqFilter("iin", ["ИдентификационныйКодЛичности"], "ИИН (12 цифр)", ["иин"])],
  }),
  catalog("taxes", "Catalog_НалогиСборыОтчисления", "Налоги, сборы, отчисления", {
    methods: RO,
    prod: { read: 6, write: 0 },
  }),
  catalog("vat-receipt-kinds", "ChartOfCharacteristicTypes_НДСВидыПоступления", "Виды поступления НДС", {
    methods: RO,
    oftenUnpublished: true,
    aliases: ["Catalog_НДСВидыПоступления", "Catalog_ВидыПоступленияНДС"],
    prod: { read: 4, write: 0 },
  }),
  catalog(
    "budget-payment-kinds",
    ["ChartOfCharacteristicTypes_ВидыПлатежейВБюджетИФонды", "Catalog_ВидыПлатежейВБюджетИФонды"],
    "Виды платежей в бюджет и фонды",
    { methods: RO, oftenUnpublished: true, interchangeable: true, prod: { read: 2, write: 0 } },
  ),
  catalog("subconto-kinds", "ChartOfCharacteristicTypes_ВидыСубконтоТиповые", "Виды субконто", {
    methods: RO,
  }),
  // Вторая волна, уровень A (DECISIONS2 #7): чтение (PLAN2 PR 6) и запись (PR 7) как у первой волны.
  catalog("securities", "Catalog_ЦенныеБумаги", "Ценные бумаги", {
    tools: ["write.catalog.create_security"],
    uniqueName: true,
    description:
      "Создание — как write.catalog.create_security: дубль по наименованию или коду — отказ (422 invalid_input).",
  }),
  ...(
    [
      ["countries", "Catalog_КлассификаторСтранМира", "Классификатор стран мира"],
      ["customs-numbers", "Catalog_НомераГТД", "Номера ГТД"],
      [
        "packages",
        ["Catalog_УпаковкиНоменклатуры", "Catalog_УпаковкиЕдиницыИзмерения"],
        "Упаковки номенклатуры",
      ],
      ["item-gsvs", "Catalog_ГСВС", "ГСВС"],
      ["intangible-assets", "Catalog_НематериальныеАктивы", "Нематериальные активы"],
    ] as const
  ).map(([name, onec, title]) => catalog(name, onec, title)),
  // Вторая волна, уровень B (PLAN2 PR 8): карточки, которые ведёт бухгалтер, правятся; классификаторы — только чтение.
  ...(
    [
      ["activity-kinds", "Catalog_ВидыДеятельности", "Виды деятельности"],
      ["biological-assets", "Catalog_БиологическиеАктивы", "Биологические активы"],
      ["construction-objects", "Catalog_ОбъектыСтроительства", "Объекты строительства"],
      ["deferred-income", "Catalog_ДоходыБудущихПериодов", "Доходы будущих периодов"],
      ["storage-places", "Catalog_СкладыМеста", "Места хранения"],
    ] as const
  ).map(([name, onec, title]) => catalog(name, onec, title, { methods: EDIT })),
  ...(
    [
      ["virtual-warehouses", "Catalog_ВиртуальныеСклады", "Виртуальные склады"],
      ["tax-accounting-kinds", "Catalog_ВидыУчетаНУ", "Виды учёта НУ"],
      ["contact-info-kinds", "Catalog_ВидыКонтактнойИнформации", "Виды контактной информации"],
      ["origin-sources", "Catalog_ИсточникиПроисхождения", "Источники происхождения"],
      ["excise-rates", "Catalog_СтавкиАкциза", "Ставки акциза"],
      ["cash-movements", "Catalog_ДвижениеДенежныхСредств", "Движение денежных средств"],
    ] as const
  ).map(([name, onec, title]) => catalog(name, onec, title, { methods: RO, readOnlyNote: RO_CATALOG })),
];

// ─── /v1/documents ──────────────────────────────────────────────────────────────────────────────────────────────
const RO_DOC: Opts = { methods: RO };
const DOCUMENTS: ResourceDef[] = [
  document("sales", "Document_РеализацияТоваровУслуг", "Реализация товаров и услуг", {
    prod: { read: 239, write: 205 },
    aliases: ["Document_РеализацияТоваровИУслуг", "РеализацияТоваровУслуг", "Реализация"],
    tables: ["Товары", "Услуги"],
    extraFilters: [DF.warehouse, DF.operationKind, RF.item],
    extraActions: [A.createBasedOn],
    ...print("invoice-waybill", "service-act"),
    tools: ["write.sales.quick_sale", "read.document.print_sale", "write.sales.tax_invoice_from_sale"],
  }),
  document("purchases", "Document_ПоступлениеТоваровУслуг", "Поступление товаров и услуг", {
    prod: { read: 367, write: 162 },
    aliases: ["Document_ПоступлениеТоваровИУслуг", "ПоступлениеТоваровУслуг", "Поступление"],
    tables: ["Товары", "Услуги"],
    extraFilters: [DF.incomingNumber, DF.warehouse, DF.operationKind, RF.item],
    extraActions: [A.createBasedOn],
  }),
  document("customer-invoices", "Document_СчетНаОплатуПокупателю", "Счёт на оплату покупателю", {
    prod: { read: 278, write: 196 },
    aliases: [
      "Document_СчетНаОплатуПокупателя",
      "Document_СчетПокупателю",
      "СчетНаОплатуПокупателю",
      "СчетНаОплатуПокупателя",
    ],
    tables: ["Товары", "Услуги"],
    extraFilters: [RF.item],
    extraActions: [A.createBasedOn],
    ...print("invoice"),
    tools: ["write.sales.quick_invoice", "write.sales.create_invoice", "read.document.print_invoice"],
  }),
  document("supplier-invoices", "Document_СчетНаОплатуПоставщика", "Счёт на оплату поставщика", {
    prod: { read: 219, write: 208 },
    tables: ["Товары", "Услуги"],
    extraFilters: [DF.incomingNumber, DF.incomingDate, RF.item],
    tools: ["write.purchase.create_supplier_invoice"],
    writeNotes: [
      "Новый счёт поставщика — POST /v1/workflows/supplier-invoice (поля тела и где взять их значения — GET /v1/schema/supplier-invoice, x-values): поставщик, договор, номенклатура, ставки НДС, валюта и счёт организации (СтруктурнаяЕдиница) ищутся по справочникам, строки товаров и услуг — вместе, суммы и НДС считает коннектор; синонимы полей принимаются.",
    ],
  }),
  document("customer-returns", "Document_ВозвратТоваровОтПокупателя", "Возврат товаров от покупателя", {
    aliases: ["sales-returns"],
    prod: { read: 1, write: 0 },
    tables: ["Товары"],
    extraFilters: [RF.item],
  }),
  document(
    "payment-orders-outgoing",
    "Document_ПлатежноеПоручениеИсходящее",
    "Платёжное поручение исходящее",
    {
      prod: { read: 361, write: 289 },
      tables: ["РасшифровкаПлатежа"],
      extraFields: bankNumberFields,
      extraFilters: [
        DF.purpose,
        DF.paymentCode,
        DF.operationKind,
        DF.bankAccount,
        DF.bankIncomingNumber,
        DF.incomingDate,
      ],
    },
  ),
  document("payment-orders-incoming", "Document_ПлатежноеПоручениеВходящее", "Платёжное поручение входящее", {
    prod: { read: 84, write: 69 },
    tables: ["РасшифровкаПлатежа"],
    extraFields: bankNumberFields,
    extraFilters: [DF.purpose, DF.operationKind, DF.bankAccount, DF.bankIncomingNumber, DF.incomingDate],
  }),
  document(
    "bank-receipts",
    "Document_ПлатежныйОрдерПоступлениеДенежныхСредств",
    "Платёжный ордер: поступление денег",
    {
      prod: { read: 94, write: 102 },
      extraFields: bankNumberFields,
      extraFilters: [DF.purpose, DF.bankAccount, DF.operationKind, DF.bankIncomingNumber, DF.incomingDate],
    },
  ),
  document(
    "bank-payments",
    "Document_ПлатежныйОрдерСписаниеДенежныхСредств",
    "Платёжный ордер: списание денег",
    {
      prod: { read: 79, write: 40 },
      extraFields: bankNumberFields,
      extraFilters: [DF.purpose, DF.bankAccount, DF.operationKind, DF.bankIncomingNumber, DF.incomingDate],
    },
  ),
  document("cash-receipts", "Document_ПриходныйКассовыйОрдер", "Приходный кассовый ордер", {
    prod: { read: 54, write: 104 },
    extraFilters: [DF.cashDesk, DF.operationKind],
  }),
  document("cash-payments", "Document_РасходныйКассовыйОрдер", "Расходный кассовый ордер", {
    prod: { read: 31, write: 107 },
    extraFilters: [DF.cashDesk, DF.operationKind, DF.basis],
  }),
  document("manual-entries", "Document_ОперацияБух", "Операция (бухгалтерский и налоговый учёт)", {
    prod: { read: 62, write: 128 },
    aliases: ["ОперацияБух", "Операция", "create_operation"],
    extraFilters: [DF.content],
    tools: ["write.accounting.set_operation_entries"],
    description:
      "Проводки — GET|PUT /{id}/entries. Дт 3510 Кт 1210 (зачёт аванса) — только с явным offsetAdvance:true (план §11 п.2).",
  }),
  document("month-closing", "Document_ЗакрытиеМесяца", "Закрытие месяца", { prod: { read: 57, write: 26 } }),
  document("reconciliation-acts", "Document_АктСверкиВзаиморасчетов", "Акт сверки взаиморасчётов", {
    prod: { read: 12, write: 45 },
    ...print("reconciliation"),
    tools: ["write.counterparty.quick_reconciliation", "read.document.print_reconciliation"],
    writeNotes: [
      "Новый акт — POST /v1/workflows/reconciliation (поля тела и где взять их значения — GET /v1/schema/reconciliation, x-values): сальдо и строки считает 1С-регистр, как «Заполнить». Прямой POST сюда строк не заполняет.",
      "Правка готового акта (PATCH) — реквизиты и колонки с допустимыми значениями — в attributes и tables[].columns этой схемы.",
    ],
  }),
  document("debt-adjustments", "Document_КорректировкаДолга", "Корректировка долга", {
    prod: { read: 7, write: 14 },
    methods: ["list", "get", "create"],
    actions: [],
    createPreviewOnly: true,
    useInstead: "/v1/documents/manual-entries",
    aliases: ["adjust_debt"],
    description:
      "DECISIONS #11: в /v1 — чтение и предпросмотр; создание включится после диагностики ошибок. До этого — " +
      "manual-entries с согласием. Долг 1210 и аванс 3510 раздельно, автозачёта нет.",
  }),
  document("opening-balances", "Document_ВводНачальныхОстатков", "Ввод начальных остатков", {
    prod: { read: 5, write: 7 },
  }),
  document("expense-reports", "Document_АвансовыйОтчет", "Авансовый отчёт", {
    prod: { read: 7, write: 4 },
    aliases: ["advance-reports", "advance-report", "avansovye-otchety", "АвансовыеОтчеты"],
    extraFields: [ACCOUNTABLE],
    extraFilters: [DF.individual],
  }),
  document("powers-of-attorney", "Document_Доверенность", "Доверенность", {
    prod: { read: 4, write: 4 },
    extraFields: [ACCOUNTABLE],
    extraFilters: [DF.individual],
    ...print("power-of-attorney"),
    tools: ["write.document.create_power_of_attorney", "write.document.update_power_of_attorney"],
  }),
  document("write-offs", "Document_СписаниеТоваров", "Списание товаров", {
    prod: { read: 16, write: 31 },
    tables: ["Товары"],
    extraFilters: [DF.warehouse],
  }),
  document("kitting", "Document_КомплектацияНоменклатуры", "Комплектация номенклатуры", {
    prod: { read: 4, write: 2 },
    extraFilters: [DF.item],
    tools: ["write.warehouse.create_kitting", "write.warehouse.update_kitting"],
  }),
  document("material-requisitions", "Document_ТребованиеНакладная", "Требование-накладная", {
    prod: { read: 5, write: 0 },
    extraFilters: [DF.item],
  }),
  document(
    "production-service-acts",
    "Document_АктОбОказанииПроизводственныхУслуг",
    "Акт об оказании производственных услуг",
    {
      prod: { read: 2, write: 2 },
      tables: ["Услуги"],
    },
  ),
  document(
    "import-declarations",
    "Document_ЗаявлениеОВвозеТоваровИУплатеКосвенныхНалогов",
    "Заявление о ввозе товаров и уплате косвенных налогов",
    {
      prod: { read: 13, write: 9 },
      tables: ["Товары"],
      aliases: [
        "import-statements",
        "import-applications",
        "goods-import-applications",
        "Document_ЗаявлениеОВвозе",
        "Document_ЗаявлениеОВвозеТоваров",
        "Document_ЗаявлениеОВвозеТоваровИУплатеНДС",
      ],
    },
  ),
  document("customs-declarations", "Document_ГТДИмпорт", "ГТД по импорту", { prod: { read: 1, write: 1 } }),
  document("retail-sales-reports", "Document_ОтчетОРозничныхПродажах", "Отчёт о розничных продажах", {
    prod: { read: 52, write: 0 },
    tables: ["Товары"],
    extraFilters: [DF.warehouse],
  }),
  document(
    "settlement-documents",
    "Document_ДокументРасчетовСКонтрагентом",
    "Документ расчётов с контрагентом",
    { prod: { read: 4, write: 1 } },
  ),
  document(
    "asset-receipt-tax-calculations",
    "Document_РасчетНалоговПриПоступленииАктивовУслуг",
    "Расчёт налогов при поступлении активов и услуг",
    { prod: { read: 6, write: 2 } },
  ),
  document(
    "other-taxable-income",
    "Document_РегистрацияПрочихДоходовВЦеляхНалогообложения",
    "Регистрация прочих доходов в целях налогообложения",
    { prod: { read: 5, write: 2 } },
  ),
  document(
    "other-vat-purchase-operations",
    "Document_РегистрацияПрочихОперацийПоПриобретеннымТоварамВЦеляхНДС",
    "Прочие операции по приобретённым товарам в целях НДС",
    { prod: { read: 3, write: 2 } },
  ),
  document("vat-invoices-received", "Document_СчетФактураПолученный", "Счёт-фактура полученный", {
    prod: { read: 72, write: 97 },
    tables: ["ДокументыОснования", "Товары", "Услуги"],
    extraFilters: [DF.incomingNumber, RF.item],
  }),
  document("vat-invoices-issued", "Document_СчетФактураВыданный", "Счёт-фактура выданный", {
    prod: { read: 12, write: 22 },
    tables: ["ДокументыОснования"],
    extraFilters: [RF.item],
    ...print("tax-invoice"),
    tools: ["write.sales.tax_invoice_from_sale", "read.document.print_tax_invoice"],
  }),
  document(
    "commission-sales-reports",
    "Document_ОтчетКомиссионераОПродажах",
    "Отчёт комиссионера о продажах",
    { oftenUnpublished: true, prod: { read: 7, write: 0 } },
  ),
  // Вторая волна, уровень A (DECISIONS2 #7): чтение (PLAN2 PR 6) и запись (PR 7) как у первой волны — черновик,
  // проведение отдельным согласием. Что API не считает — writeNotes (в карточке предпросмотра и /v1/schema).
  document("supplier-returns", "Document_ВозвратТоваровПоставщику", "Возврат товаров поставщику", {
    aliases: ["purchase-returns"],
    tables: ["Товары"],
    extraFilters: [DF.warehouse, DF.operationKind, RF.item],
    writeNotes: [
      "Цены, суммы и НДС строк — как их прислал клиент: API их не считает. Себестоимость списания 1С берёт при проведении.",
    ],
  }),
  document("goods-transfers", "Document_ПеремещениеТоваров", "Перемещение товаров", {
    writeNotes: [
      "Сумм себестоимости API не подставляет и не считает: 1С берёт её по средней при проведении. Один склад — перемещение со сменой счёта учёта (НовыйСчетУчетаБУ).",
    ],
    tables: ["Товары"],
    extraFilters: [
      eqFilter("warehouse", ["СкладОтправитель_Key"], "Склад-отправитель: id", ["складотправитель"], {
        ref: "warehouses",
      }),
      eqFilter("targetWarehouse", ["СкладПолучатель_Key"], "Склад-получатель: id", ["складполучатель"], {
        ref: "warehouses",
      }),
      RF.item,
    ],
    description: "Сумм в строках нет: себестоимость 1С берёт при проведении.",
  }),
  document("goods-surplus", "Document_ОприходованиеТоваров", "Оприходование товаров", {
    tables: ["Товары"],
    extraFilters: [DF.warehouse, RF.item],
    writeNotes: [
      "Оценку излишков (цены и суммы строк) задаёт клиент: API суммы не подставляет и не считает.",
    ],
  }),
  document("inventory-counts", "Document_ИнвентаризацияТоваровНаСкладе", "Инвентаризация товаров на складе", {
    tables: ["Товары"],
    extraFilters: [DF.warehouse, DF.operationKind, RF.item],
    writeNotes: [
      "Проводок у инвентаризации нет: это основание для списания (write-offs) и оприходования (goods-surplus). Учётные остатки API не подставляет — их заполняет 1С («Заполнить») или клиент.",
    ],
  }),
  document("additional-costs", "Document_ПоступлениеДопРасходов", "Поступление доп. расходов", {
    tables: ["Товары"],
    // Сумма доп. расходов в шапке — «Сумма» (KZ_FLOW), у части конфигураций — «СуммаДокумента».
    fields: DOCUMENT_FIELDS.map((f) => (f.name === "amount" ? { ...f, onec: ["Сумма", ...f.onec] } : f)),
    extraFilters: [DF.incomingNumber, DF.operationKind, RF.item],
    description:
      "Распределение по строкам коннектор не выполняет (DECISIONS2 #8а): документ создаётся без распределения или с суммами строк клиента.",
    writeNotes: [
      "Сумму и НДС доп. расходов задаёт клиент. Распределение по товарам (СуммаРаспределения, СуммаРаспределенияНДС) коннектор не выполняет (DECISIONS2 #8а).",
    ],
  }),
  document("intangible-receipts", "Document_ПоступлениеНМА", "Поступление НМА", {
    extraFilters: [RF.intangibleAsset],
    writeNotes: ["Суммы и НДС — как их прислал клиент: API их не считает."],
  }),
  document("intangible-acceptance", "Document_ПринятиеКУчетуНМА", "Принятие к учёту НМА", {
    extraFilters: [RF.intangibleAsset],
    writeNotes: ["Амортизацию НМА начисляет 1С закрытием месяца; API её не считает и не записывает."],
  }),
  document("fixed-asset-acceptance", "Document_ПринятиеКУчетуОС", "Принятие к учёту ОС", {
    tables: ["ОС"],
    extraFilters: [DF.warehouse, DF.operationKind, RF.fixedAsset],
    description: "Амортизацию начисляет 1С закрытием месяца; API её не считает.",
    writeNotes: [
      "Амортизацию начисляет 1С закрытием месяца; API её не считает и не записывает. Стоимость — как в 1С (счёт вложений 2930) или от клиента.",
    ],
  }),
  document("fixed-asset-disposal", "Document_СписаниеОС", "Списание ОС", {
    tables: ["ОС"],
    extraFilters: [RF.fixedAsset],
    writeNotes: [
      "Амортизацию за месяц списания и остаточную стоимость считает 1С при проведении; API их не считает.",
    ],
  }),
  document("price-settings", "Document_УстановкаЦенНоменклатуры", "Установка цен номенклатуры", {
    tables: ["Товары"],
    extraFilters: [
      eqFilter("priceType", ["ТипЦен_Key"], "Тип цен: id", ["типцен"], { ref: "price-types" }),
      RF.item,
    ],
    description:
      "Цены пишутся в регистр «Цены номенклатуры» на дату документа (GET /v1/registers/information/item-prices).",
    writeNotes: [
      "Цены записываются только этим документом: регистр «Цены номенклатуры» (/v1/registers/information/item-prices) — только чтение. Цены действуют с даты документа после проведения; API их не считает.",
    ],
  }),
  // Вторая волна, уровень B (PLAN2 PR 8): документы бухгалтера — как все; расчёты 1С — только чтение (DECISIONS #1).
  document(
    "processing-services-sales",
    "Document_РеализацияУслугПоПереработке",
    "Реализация услуг по переработке",
  ),
  document("nonresident-vat", "Document_РегистрацияНДСЗаНерезидента", "Регистрация НДС за нерезидента", {
    writeNotes: WN_TAX,
  }),
  document(
    "tax-reporting-entries",
    "Document_ОтражениеНалоговойОтчетностиВРеглУчете",
    "Отражение налоговой отчётности в регл. учёте",
    { writeNotes: WN_TAX },
  ),
  document("routine-operations", "Document_РегламентнаяОперация", "Регламентная операция", {
    ...RO_DOC,
    readOnlyNote: `${RO_CALCULATED} Регламентные операции закрытия месяца выполняет 1С.`,
  }),
];

// ─── /v1/registers ──────────────────────────────────────────────────────────────────────────────────────────────
const REGISTERS: ResourceDef[] = [
  register(
    "information-register",
    "contact-info",
    "InformationRegister_КонтактнаяИнформация",
    "Контактная информация",
    {
      prod: { read: 7, write: 0 },
      filters: [
        ...PAGE_FILTERS.filter((f) => f.name !== "ids"),
        eqFilter("object", ["Объект"], "Объект (контрагент, организация…): id", ["объект", "owner"]),
      ],
      sorts: [],
      defaultSort: undefined,
    },
  ),
  register("information-register", "exchange-rates", "InformationRegister_КурсыВалют", "Курсы валют", {
    extraFilters: [eqFilter("currency", ["Валюта_Key"], "Валюта: id", ["валюта"], { ref: "currencies" })],
    tools: ["read.currency.get_rates"],
  }),
  register(
    "information-register",
    "item-prices",
    "InformationRegister_ЦеныНоменклатуры",
    "Цены номенклатуры",
    {
      extraFilters: [
        eqFilter("item", ["Номенклатура_Key"], "Номенклатура: id", ["номенклатура"], { ref: "items" }),
        eqFilter("priceType", ["ТипЦен_Key"], "Тип цен: id", ["типцен"], { ref: "price-types" }),
      ],
      tools: ["read.nomenclature.get_prices"],
    },
  ),
  register(
    "information-register",
    "responsible-persons",
    ["InformationRegister_ОтветственныеЛицаОрганизаций", "InformationRegister_ОтветственныеЛицаОрганизации"],
    "Ответственные лица организаций",
    { interchangeable: true },
  ),
  // Вторая волна, уровень B (PLAN2 PR 8): только записи регистра (подчинённые регистратору — набор `_RecordType`),
  // режимы balance/turnover не делаются; отбор по измерению — именем 1С, как у регистров первой волны.
  register(
    "information-register",
    "item-accounts",
    "InformationRegister_СчетаУчетаНоменклатуры",
    "Счета учёта номенклатуры",
    { extraFilters: [DF.item] },
  ),
  register(
    "information-register",
    "item-gsvs-details",
    "InformationRegister_СведенияОНоменклатуреГСВС",
    "Сведения о номенклатуре ГСВС",
    { extraFilters: [DF.item] },
  ),
  ...(
    [
      ["stock", "AccumulationRegister_ТоварыНаСкладах", "Товары на складах"],
      ["stock-by-organization", "AccumulationRegister_ТоварыОрганизаций", "Товары организаций"],
      ["virtual-stock", "AccumulationRegister_ТоварыНаВиртуальныхСкладах", "Товары на виртуальных складах"],
    ] as const
  ).map(([name, onec, title]) =>
    register("accumulation-register", name, onec, title, { extraFilters: [DF.item, DF.warehouse] }),
  ),
  ...(
    [
      ["vat", "AccumulationRegister_НДС", "НДС"],
      ["vat-refundable", "AccumulationRegister_НДСКВозмещению", "НДС к возмещению"],
      [
        "employee-settlements",
        "AccumulationRegister_ВзаиморасчетыСРаботникамиОрганизаций",
        "Взаиморасчёты с работниками",
      ],
      ["ipn", "AccumulationRegister_ИПНРасчетыСБюджетом", "ИПН: расчёты с бюджетом"],
      ["opv", "AccumulationRegister_ОПВРасчетыСФондами", "ОПВ: расчёты с фондами"],
      ["opvr", "AccumulationRegister_ОПВРРасчетыСФондами", "ОПВР: расчёты с фондами"],
      ["oppv", "AccumulationRegister_ОППВРасчетыСФондами", "ОППВ: расчёты с фондами"],
      ["so", "AccumulationRegister_СОРасчетыСФондами", "СО: расчёты с фондами"],
      ["vosms", "AccumulationRegister_ВОСМСРасчетыСФондами", "ВОСМС: расчёты с фондами"],
      ["oosms", "AccumulationRegister_ООСМСРасчетыСФондами", "ООСМС: расчёты с фондами"],
      ["ep", "AccumulationRegister_ЕПРасчетыСФондами", "Единый платёж: расчёты с фондами"],
      ["ep-income", "AccumulationRegister_ЕПСведенияОДоходах", "Единый платёж: сведения о доходах"],
    ] as const
  ).map(([name, onec, title]) => register("accumulation-register", name, onec, title)),
];

// ─── /v1/accounting ─────────────────────────────────────────────────────────────────────────────────────────────
const ACCOUNTING: ResourceDef[] = [
  make(
    {
      kind: "chart-of-accounts",
      fields: ACCOUNT_FIELDS,
      filters: ACCOUNT_FILTERS,
      sorts: ACCOUNT_SORTS,
      defaultSort: "code",
      methods: RO,
      actions: [],
    },
    "accounting",
    "accounts",
    "ChartOfAccounts_Типовой",
    "План счетов «Типовой»",
    {
      prod: { read: 26, write: 0 },
      aliases: ["chart-of-accounts", "ПланСчетов"],
      tools: ["read.accounting.get_chart_of_accounts", "read.accounting.get_account"],
      description: "GET /accounts/{code|id} — по коду или Ref_Key: субсчета и виды субконто.",
    },
  ),
  make(
    {
      kind: "chart-of-accounts",
      fields: ACCOUNT_FIELDS,
      filters: ACCOUNT_FILTERS,
      sorts: ACCOUNT_SORTS,
      defaultSort: "code",
      methods: RO,
      actions: [],
    },
    "accounting",
    "tax-accounts",
    "ChartOfAccounts_Налоговый",
    "План счетов «Налоговый»",
    { prod: { read: 3, write: 0 } },
  ),
  make(
    {
      kind: "accounting-entries",
      fields: [F.period, F.recorder, F.organization],
      filters: [
        ...PAGE_FILTERS.filter((f) => f.name !== "ids"),
        specialFilter(
          "document",
          "ref",
          "special",
          "Документ-регистратор: id (обязателен, если нет account и периода)",
          ["documentRef", "recorder", "регистратор"],
        ),
        specialFilter(
          "documentType",
          "string",
          "special",
          "Вид документа: ресурс API (sales) или имя 1С — если документ не из частых",
          ["documentEntity", "entitySet"],
        ),
        specialFilter("account", "string", "special", "Счёт (код или префикс) в Дт или Кт", [
          "счет",
          "accountCode",
        ]),
        specialFilter("debitAccount", "string", "special", "Счёт Дт (код или префикс)", ["дт", "debit"]),
        specialFilter("creditAccount", "string", "special", "Счёт Кт (код или префикс)", ["кт", "credit"]),
        specialFilter("from", "date", "special", "Период с", ["dateFrom", "с"]),
        specialFilter("to", "date", "special", "Период по", ["dateTo", "по"]),
        specialFilter("organization", "ref", "special", "Организация", ["организация"]),
        specialFilter("counterparty", "ref", "special", "Контрагент (по субконто)", [
          "counterpartyRef",
          "контрагент",
        ]),
      ],
      sorts: REGISTER_SORTS,
      defaultSort: "period",
      methods: LIST,
      actions: [],
    },
    "accounting",
    "entries",
    "AccountingRegister_Типовой",
    "Проводки (регистр бухгалтерии «Типовой»)",
    {
      prod: { read: 56, write: 0 },
      aliases: ["postings", "Проводки"],
      useInstead: "/v1/documents/manual-entries/{id}/entries",
      tools: ["read.accounting.get_document_postings", "read.accounting.get_account_card"],
    },
  ),
];

// ─── /v1/reports (только GET) ───────────────────────────────────────────────────────────────────────────────────
/**
 * Параметр отчёта: каноническое имя REST, тип, аргумент MCP-инструмента, который считает отчёт (`arg`), синонимы.
 * Неизвестный параметр — 422 unknown_filter, как у списков (план §4): тихого пропуска нет и здесь.
 */
const param = (
  name: string,
  type: FilterSpec["type"],
  arg: string | undefined,
  description: string,
  aliases: readonly string[] = [],
  extra: Partial<FilterSpec> = {},
): FilterSpec => ({
  name,
  type,
  op: "special",
  description,
  aliases,
  ...(arg ? { arg } : {}),
  ...extra,
});
const RP = {
  subconto: param(
    "subconto",
    "string",
    "subconto",
    "Субконто счёта (контрагент, сотрудник и др.) — Ref_Key (GUID), БИН/ИИН (12 цифр) или наименование",
    ["counterparty", "контрагент", "субконто"],
  ),
  organization: param(
    "organization",
    "string",
    "organization",
    "Организация: название, БИН/ИИН или id (по умолчанию — заголовок X-Organization)",
    ["организация", "organizationRef", "org", "company"],
  ),
  from: (required = true, description = "Период с (YYYY-MM-DD, включительно)") =>
    param("from", "date", "from", description, ["dateFrom", "startDate", "periodStart", "с"], {
      ...(required ? { required } : {}),
    }),
  to: (required = true, description = "Период по (YYYY-MM-DD, включительно)") =>
    param("to", "date", "to", description, ["dateTo", "endDate", "periodEnd", "по"], {
      ...(required ? { required } : {}),
    }),
  asOf: param("asOf", "date", "asOf", "На конец даты (YYYY-MM-DD); без параметра — текущее", [
    "onDate",
    "balanceDate",
    "date",
    "to",
    "на",
    "дата",
  ]),
  limit: (description = "Сколько строк вернуть", max?: number) =>
    param(
      "limit",
      "number",
      "limit",
      max ? `${description} (не больше ${max})` : description,
      ["per_page", "perPage", "top", "pageSize"],
      max ? { max } : {},
    ),
  cursor: param("cursor", "string", undefined, "Продолжение из page.nextCursor", ["nextCursor", "pageToken"]),
  counterparty: (required = false) =>
    param(
      "counterparty",
      "ref",
      required ? "ref" : "counterpartyRef",
      "Контрагент: id",
      ["counterpartyRef", "контрагент", "Контрагент_Key", "ref"],
      { ref: "counterparties", ...(required ? { required } : {}) },
    ),
  counterpartyType: param(
    "counterpartyType",
    "enum",
    "counterpartyKind",
    "Категория контрагента",
    ["counterpartyKind", "видконтрагента"],
    {
      values: ["legal-entity", "sole-proprietor", "individual", "non-resident", "government"],
      argValues: {
        "legal-entity": "ЮрЛицо",
        "sole-proprietor": "ИП",
        individual: "ФизЛицо",
        "non-resident": "Нерезидент",
        government: "Госорган",
      },
    },
  ),
  contract: param("contract", "ref", "contractRef", "Договор контрагента: id", ["contractRef", "договор"], {
    ref: "contracts",
  }),
  groupBy: (values: readonly string[], fallback: string) =>
    param(
      "groupBy",
      "enum",
      "groupBy",
      `Разбивка: ${values.join(" | ")} (по умолчанию ${fallback})`,
      ["group_by", "разбивка"],
      { values, default: fallback },
    ),
} as const;

const report = (name: string, title: string, tools: readonly string[], opts: Opts = {}) =>
  wrapped("report", "reports", name, title, tools, opts);
const REPORTS: ResourceDef[] = [
  report("trial-balance", "Оборотно-сальдовая ведомость", ["read.accounting.get_account_turnover"], {
    prod: { read: 49, write: 0 },
    paged: true,
    filters: [
      param(
        "account",
        "string",
        "account",
        "Код счёта или префикс субсчетов («1210», «31»); несколько — через запятую («1010,1030,6010»): по каждому " +
          "свой блок",
        ["accountCode", "счет", "счёт", "codePrefix"],
        { required: true },
      ),
      // Период не обязателен: без from/to ядро подставит 1 января текущего года…сегодня и предупредит.
      RP.from(false, "Период с (YYYY-MM-DD, включительно); без параметра — 1 января текущего года"),
      RP.to(false, "Период по (YYYY-MM-DD, включительно); без параметра — сегодня"),
      RP.organization,
      RP.subconto,
      param(
        "byAnalytics",
        "boolean",
        "byAnalytics",
        "Разбивка по аналитике (при subconto включается автоматически)",
        ["analytics", "поаналитике"],
      ),
      param("currency", "string", "currency", "Только строки в этой валюте (840 или USD)", ["валюта"]),
      RP.limit("Строк аналитики на страницу при byAnalytics=true", 1000),
      RP.cursor,
    ],
  }),
  report("account-card", "Карточка счёта", ["read.accounting.get_account_card"], {
    filters: [
      param(
        "account",
        "string",
        "account",
        "Код счёта или префикс («1030»)",
        ["accountCode", "счет", "счёт"],
        {
          required: true,
        },
      ),
      RP.from(),
      RP.to(),
      RP.subconto,
      RP.organization,
      RP.limit("Сколько последних документов вернуть", 200),
    ],
  }),
  report(
    "debtors",
    "Дебиторы (1210; авансы 3510 — отдельным блоком, без взаимозачёта)",
    ["read.analytics.get_debtors"],
    {
      prod: { read: 1, write: 0 },
      paged: true,
      filters: [
        RP.asOf,
        RP.organization,
        param(
          "includeAdvances",
          "boolean",
          undefined,
          "Показать авансы полученные (3510) отдельным блоком (по умолчанию true); с долгом не сворачиваются",
          ["advances", "withAdvances", "авансы"],
          { default: "true" },
        ),
        RP.limit("Сколько контрагентов в блоке (по умолчанию 100)", 1000),
        RP.cursor,
      ],
      description:
        "Долг покупателей — сальдо 1210, авансы полученные — 3510, отдельными блоками. Автозачёта нет: аванс не " +
        "уменьшает долг ни в отчёте, ни при записи (план §11 п.2).",
    },
  ),
  report("creditors", "Кредиторы (3310; авансы выданные 1610 — отдельно, без взаимозачёта)", [], {
    paged: true,
    filters: [
      RP.asOf,
      RP.organization,
      param(
        "includeAdvances",
        "boolean",
        undefined,
        "Показать авансы выданные (1610) отдельным блоком (по умолчанию true); с долгом не сворачиваются",
        ["advances", "withAdvances", "авансы"],
        { default: "true" },
      ),
      RP.limit("Сколько контрагентов в блоке (по умолчанию 100)", 1000),
      RP.cursor,
    ],
    description: "Долг поставщикам — 3310, авансы выданные — 1610, отдельными блоками, без взаимозачёта.",
  }),
  report("customer-history", "История покупателя", ["read.counterparty.get_customer_history"], {
    prod: { read: 16, write: 0 },
    filters: [
      RP.counterparty(true),
      RP.from(false),
      RP.to(false),
      RP.organization,
      RP.limit("Сколько документов вернуть", 500),
    ],
  }),
  report("supplier-history", "История поставщика", ["read.counterparty.get_supplier_history"], {
    prod: { read: 21, write: 0 },
    filters: [
      RP.counterparty(true),
      RP.from(false),
      RP.to(false),
      RP.organization,
      RP.limit("Сколько документов вернуть", 500),
    ],
  }),
  report("inventory", "Остатки товаров", ["read.analytics.get_inventory"], {
    prod: { read: 16, write: 0 },
    paged: true,
    filters: [RP.asOf, RP.organization, RP.limit("Сколько позиций вернуть", 1000), RP.cursor],
  }),
  report("revenue", "Выручка за период", ["read.analytics.get_sales"], {
    filters: [RP.from(), RP.to(), RP.organization],
  }),
  report("sales-breakdown", "Продажи в разрезе", ["read.analytics.get_sales_breakdown"], {
    prod: { read: 1, write: 0 },
    filters: [
      RP.from(),
      RP.to(),
      RP.organization,
      RP.counterparty(),
      RP.counterpartyType,
      RP.contract,
      RP.groupBy(["counterparty", "month", "contract", "total"], "counterparty"),
      RP.limit("Сколько групп вернуть", 1000),
    ],
  }),
  report("purchases-breakdown", "Закупки в разрезе", ["read.analytics.get_purchases_breakdown"], {
    prod: { read: 1, write: 0 },
    filters: [
      RP.from(),
      RP.to(),
      RP.organization,
      RP.counterparty(),
      RP.counterpartyType,
      RP.contract,
      RP.groupBy(["counterparty", "month", "contract", "total"], "counterparty"),
      RP.limit("Сколько групп вернуть", 1000),
    ],
  }),
  report("payments-breakdown", "Платежи в разрезе", ["read.analytics.get_payments_breakdown"], {
    prod: { read: 1, write: 0 },
    filters: [
      RP.from(),
      RP.to(),
      RP.organization,
      param("direction", "enum", "direction", "in — приход, out — расход, both — оба", ["направление"], {
        values: ["in", "out", "both"],
        default: "both",
      }),
      RP.counterparty(),
      RP.counterpartyType,
      param("cashflowItem", "string", "cashflowItem", "Статья ДДС: код, часть наименования или id", [
        "статьяддс",
        "cashFlowItem",
      ]),
      param("purpose", "text", "purposeContains", "Подстрока назначения платежа", [
        "purposeContains",
        "назначение",
      ]),
      param("operationKind", "string", "operationType", "Вид операции (значение 1С)", [
        "operationType",
        "видоперации",
      ]),
      RP.groupBy(["operation", "month", "counterparty", "cashflowItem", "total"], "operation"),
    ],
  }),
  report("taxes-paid", "Уплаченные налоги", ["read.analytics.get_taxes_paid"], {
    filters: [RP.from(), RP.to(), RP.organization],
  }),
  report("cashflow", "Движение денег", ["read.analytics.get_cashflow"], {
    filters: [RP.from(), RP.to(), RP.organization],
  }),
  report("deal-history", "История сделки", ["read.analytics.get_deal_history"], {
    filters: [
      param("dealKey", "string", "dealKey", "Код сделки/контракта в назначении платежа", ["deal", "сделка"]),
      RP.contract,
      RP.from(false),
      RP.to(false),
      RP.organization,
      RP.limit("Сколько событий вернуть", 1000),
    ],
  }),
  report("currency-rates", "Курсы валют на дату", ["read.currency.get_rates"], {
    prod: { read: 2, write: 0 },
    filters: [
      param("date", "date", "date", "Дата курса (по умолчанию — сегодня)", ["asOf", "onDate", "дата"]),
      RP.from(false, "Начало периода (вместо date)"),
      RP.to(false, "Конец периода (вместо date)"),
      param("currencies", "list", "currencies", "Валюты через запятую: 840, USD, EUR или id", [
        "currency",
        "валюта",
        "валюты",
      ]),
    ],
  }),
  report("payroll-month-check", "Проверка зарплаты за месяц", ["read.payroll.check_month"], {
    prod: { read: 8, write: 0 },
    filters: [
      param("month", "month", "period", "Месяц YYYY-MM", ["period", "месяц"], { required: true }),
      RP.organization,
      param("movements", "boolean", "movements", "Сверять строки с движениями регистров (дольше)", [
        "checkMovements",
      ]),
    ],
  }),
  report("payroll-fund-debts", "Долги перед фондами", ["read.payroll.get_fund_debts"], {
    prod: { read: 6, write: 0 },
    filters: [
      RP.asOf,
      RP.organization,
      param("month", "month", "period", "Месяц налогового периода YYYY-MM", ["period", "месяц"]),
      param("fund", "enum", "fund", "Фонд: opv, vosms, so, oosms, opvr, oppv, ep, ipn", ["фонд"], {
        values: ["opv", "vosms", "so", "oosms", "opvr", "oppv", "ep", "ipn"],
      }),
      param("byPerson", "boolean", "byPerson", "Показать физлиц", ["perPerson"]),
    ],
  }),
  report("payroll-salary-debts", "Долги по зарплате", ["read.payroll.get_salary_debts"], {
    prod: { read: 2, write: 0 },
    filters: [
      RP.asOf,
      RP.organization,
      param("byMonth", "boolean", "byMonth", "Показать месяцы, за которые числится долг", ["perMonth"]),
    ],
  }),
  report("payroll-accruals", "Начисления зарплаты", ["read.payroll.get_accruals"], {
    prod: { read: 7, write: 0 },
    filters: [
      RP.from(true, "Начало периода (месяц регистрации), YYYY-MM-DD"),
      RP.to(true, "Конец периода (месяц регистрации), YYYY-MM-DD"),
      RP.organization,
    ],
  }),
  report("payroll-vacations", "Отпуска", ["read.payroll.get_vacations"], {
    prod: { read: 11, write: 0 },
    filters: [
      RP.from(),
      RP.to(),
      param("employee", "string", "employee", "Сотрудник: id или часть ФИО", ["сотрудник", "employeeRef"]),
      RP.organization,
    ],
  }),
  report("vat-unoffset-esf", "ЭСФ без извещения о зачёте НДС", ["read.vat.find_unoffset_esf"], {
    filters: [
      param("quarter", "string", "quarter", "Квартал «ГГГГ/К», напр. 2026/1", ["квартал"]),
      RP.from(false, "Начало периода по дате оборота ЭСФ"),
      RP.to(false, "Конец периода по дате оборота ЭСФ"),
      { ...RP.counterparty(), description: "Поставщик: id" },
      param("includeOffset", "boolean", "includeOffset", "Показать и отнесённые ЭСФ", ["withOffset"]),
      RP.organization,
      RP.limit("Максимум строк в каждой группе", 500),
    ],
  }),
  report("regulated", "Регламентированные отчёты (ФНО)", ["read.reports.regulated_report"], {
    filters: [
      param("id", "ref", "ref", "Отчёт: id (без него — список)", ["ref"]),
      param("number", "string", "number", "Номер отчёта", ["номер"]),
      param("form", "string", "nameContains", "Форма или часть названия («200.00»)", [
        "nameContains",
        "форма",
      ]),
      param("section", "string", "section", "Только этот раздел (приложение), «200.01»", ["раздел"]),
      RP.limit("Сколько отчётов в списке", 200),
    ],
  }),
];

// ─── /v1/e-docs (DECISIONS #4) ──────────────────────────────────────────────────────────────────────────────────
const EDOC_FILTERS = [DF.direction, DF.status, DF.registrationNumber];
const EDOCS: ResourceDef[] = [
  document(
    "e-invoices",
    "Document_ЭСФ",
    "Электронные счета-фактуры (ЭСФ)",
    {
      methods: NO_PUT,
      prod: { read: 107, write: 19 },
      aliases: ["ЭСФ", "esf"],
      extraFilters: EDOC_FILTERS,
      actions: [
        A.restore,
        { name: "link-invoice", title: "Привязать счёт-фактуру", via: "tool:write.esf.link_invoice" },
      ],
      tools: [
        "read.esf.list_esf",
        "write.esf.create_draft",
        "write.esf.update_draft",
        "read.esf.find_esf_invoice",
      ],
      description: "Отправка в ИС ЭСФ через API не делается — это действие бухгалтера в 1С.",
    },
    "e-docs",
  ),
  document(
    "service-acts",
    "Document_ЭлектронныйАктВыполненныхРабот",
    "Электронные акты выполненных работ (ЭАВР)",
    {
      methods: ["list", "get", "create", "delete"],
      prod: { read: 9, write: 7 },
      aliases: ["Document_ЭАВР", "ЭАВР", "e-service-acts", "avr"],
      extraFilters: EDOC_FILTERS,
      actions: [
        A.restore,
        { name: "set-basis", title: "Указать документ-основание", via: "tool:write.avr.set_basis" },
      ],
      tools: ["read.esf.list_avr", "write.avr.create_draft", "read.esf.find_avr_basis"],
    },
    "e-docs",
  ),
  document(
    "snt",
    "Document_СНТ",
    "Сопроводительные накладные на товары (СНТ)",
    {
      methods: ["list", "get", "create"],
      prod: { read: 2, write: 0 },
      aliases: ["СНТ", "goods-transport-notes"],
      extraFilters: EDOC_FILTERS,
      actions: [
        {
          name: "create-import",
          title: "СНТ на ввоз из РФ",
          via: "tool:write.snt.create_import_draft",
          collection: true,
        },
        {
          name: "link-import-receipt",
          title: "Связать с поступлением",
          via: "tool:write.snt.link_import_receipt",
        },
      ],
      tools: ["write.snt.create_draft"],
    },
    "e-docs",
  ),
  document(
    "vat-offset-notices",
    "Document_ИзвещениеОбОтнесенииВЗачетНДС",
    "Извещения об отнесении в зачёт НДС",
    {
      methods: ["list", "get", "create"],
      actions: [],
      tools: [
        "read.vat.list_offset_notices",
        "read.vat.get_offset_notice",
        "write.vat.create_offset_notice_draft",
      ],
    },
    "e-docs",
  ),
  document(
    "virtual-warehouse-docs",
    "Document_ЭлектронныйДокументВС",
    "Электронные документы виртуального склада",
    {
      ...RO_DOC,
      // Запись ЭДВС через OData запрещена (capabilities.ts); ЭДВС комплектации создаёт сценарий (PLAN2 PR 5).
      useInstead: "/v1/workflows/kitting-edvs",
      readOnlyNote:
        "ЭДВС через REST — только чтение (PLAN2 PR 8): ЭДВС по комплектации создаёт сценарий /v1/workflows/kitting-edvs, прочие — в 1С.",
    },
    "e-docs",
  ),
];

// ─── /v1/payroll ────────────────────────────────────────────────────────────────────────────────────────────────
/** Сотрудник стоит в строках: у расчётов и ведомостей — физлицом, у начислений и кадровых — карточкой сотрудника. */
const byEmployee = rowFilter(
  "employee",
  [
    "РаботникиОрганизации",
    "Начисления",
    "ИсчисленныйИПН",
    "ИсчисленныйОПВ",
    "ИсчисленныйСН",
    "ИсчисленныеСО",
    "ИсчисленныйЕП",
    "УдержанныйИПН",
    "УдержанныйОПВ",
    "Зарплата",
    "ПенсионныеВзносы",
    "СоциальныеОтчисления",
    "ЕдиныеПлатежи",
    "ИсчислениеПени",
  ],
  ["Сотрудник_Key", "Физлицо_Key", "ФизЛицо_Key", "ФизЛицо"],
  "Сотрудник в строках: id сотрудника или физлица, ФИО",
  ["сотрудник", "физлицо", "person"],
  { ref: "employees" },
);
const byAccrualMonth = specialFilter(
  "accrualMonth",
  "month",
  "eq",
  "Месяц зарплаты, за который документ, YYYY-MM — независимо от даты документа",
  ["ПериодНачисленияЗарплаты", "ПериодРегистрации", "месяцначисления", "payrollMonth"],
  { onec: F.accrualMonth.onec },
);
const payrollDoc = (name: string, onec: string, title: string, opts: Opts = {}) =>
  document(name, onec, title, { methods: NO_PUT, extraFilters: [byEmployee], ...opts }, "payroll");
/** Документы зарплатного месяца: кроме даты у них есть месяц, за который они сделаны. */
const monthDoc = (name: string, onec: string, title: string, opts: Opts = {}) =>
  payrollDoc(name, onec, title, {
    extraFields: [F.accrualMonth, F.people],
    extraFilters: [byEmployee, byAccrualMonth],
    ...opts,
  });
const CALC = { extraActions: [A.calculate] };
const PAYROLL: ResourceDef[] = [
  catalog(
    "employees",
    "Catalog_СотрудникиОрганизаций",
    "Сотрудники организаций",
    {
      methods: EDIT,
      prod: { read: 42, write: 0 },
      aliases: ["Catalog_Сотрудники", "Catalog_СотрудникиОрганизации", "Сотрудники"],
      extraFilters: [
        specialFilter(
          "status",
          "enum",
          "special",
          "active (по умолчанию; при поиске q — all) | dismissed | all",
          ["includeDismissed"],
          {
            values: ["active", "dismissed", "all"],
            default: "active",
          },
        ),
        eqFilter("organization", ["Организация_Key"], "Организация: id", ["организация"], {
          ref: "organizations",
        }),
      ],
      useInstead: "/v1/payroll/hirings",
      tools: ["read.payroll.list_employees"],
    },
    "payroll",
  ),
  catalog(
    "positions",
    "Catalog_ДолжностиОрганизаций",
    "Должности организаций",
    { methods: EDIT, prod: { read: 1, write: 0 } },
    "payroll",
  ),
  catalog(
    "accrual-types",
    "ChartOfCalculationTypes_ОсновныеНачисленияОрганизаций",
    "Виды начислений",
    { methods: RO, prod: { read: 1, write: 0 } },
    "payroll",
  ),
  catalog(
    "deduction-types",
    "ChartOfCalculationTypes_УдержанияОрганизаций",
    "Виды удержаний",
    { methods: RO },
    "payroll",
  ),
  catalog(
    "reflection-methods",
    "Catalog_СпособыОтраженияЗарплатыВРеглУчете",
    "Способы отражения зарплаты в учёте",
    { methods: EDIT },
    "payroll",
  ),
  register(
    "information-register",
    "planned-accruals",
    "InformationRegister_ПлановыеНачисленияРаботниковОрганизаций",
    "Плановые начисления работников",
    { prod: { read: 1, write: 0 } },
    "payroll",
  ),
  payrollDoc("hirings", "Document_ПриемНаРаботуВОрганизацию", "Приём на работу", {
    prod: { read: 38, write: 0 },
  }),
  payrollDoc("transfers", "Document_КадровоеПеремещениеОрганизаций", "Кадровое перемещение", {
    prod: { read: 27, write: 2 },
  }),
  payrollDoc("dismissals", "Document_УвольнениеИзОрганизаций", "Увольнение", { prod: { read: 3, write: 2 } }),
  payrollDoc("business-trips", "Document_КомандировкиОрганизаций", "Командировки", {
    aliases: ["Командировка", "КомандировкаОрганизации", "КомандировкаОрганизаций"],
    prod: { read: 2, write: 3 },
  }),
  monthDoc("accruals", "Document_НачислениеЗарплатыРаботникамОрганизаций", "Начисление зарплаты", {
    ...CALC,
    prod: { read: 41, write: 44 },
    tables: ["Начисления"],
    calculatedTables: ["Начисления"],
    tools: ["write.payroll.create_vacation_accrual", "write.payroll.create_payroll_accrual"],
    writeNotes: [
      "Начисление зарплаты за месяц — POST /v1/workflows/payroll (поля тела и где взять их значения — GET /v1/schema/payroll, x-values): строки по плановым начислениям сотрудников из кадровых данных 1С, без «Результат». Суммы, налоги и удержания считает 1С («Рассчитать» — actions/calculate, onec-calc), коннектор их не считает.",
    ],
  }),
  monthDoc("deductions", "Document_РасчетУдержанийРаботниковОрганизаций", "Расчёт удержаний (ИПН, ОПВ…)", {
    aliases: ["withholdings"],
    ...CALC,
    prod: { read: 11, write: 5 },
    tables: ["ИсчисленныйИПН"],
    calculatedTables: ["ИсчисленныйИПН", "ИсчисленныеОПВ", "ИсчисленныеВОСМС"],
  }),
  monthDoc("social-tax-calculations", "Document_РасчетСНиСО", "Расчёт СН и СО", {
    ...CALC,
    prod: { read: 11, write: 6 },
    calculatedTables: ["СН", "СО", "СоциальныйНалог", "СоциальныеОтчисления", "ОПВР", "ООСМС"],
  }),
  monthDoc("payroll-postings", "Document_ОтражениеЗарплатыВРеглУчете", "Отражение зарплаты в регл. учёте", {
    ...CALC,
    prod: { read: 13, write: 6 },
    tables: ["ОтражениеВУчете"],
    calculatedTables: ["ОтражениеВУчете"],
  }),
  monthDoc("payout-statements", "Document_ЗарплатаКВыплатеОрганизаций", "Зарплата к выплате", {
    tools: ["write.payroll.create_payroll_statement"],
    description: "Строки заполняет 1С или MCP по остаткам; API суммы не считает.",
  }),
  monthDoc("pension-transfers", "Document_ОПВПеречислениеВФонды", "ОПВ: перечисление в фонды", {
    prod: { read: 5, write: 2 },
    tools: ["write.payroll.create_fund_transfer"],
  }),
  monthDoc("social-transfers", "Document_СОПеречислениеВФонды", "СО: перечисление в фонды", {
    prod: { read: 7, write: 4 },
    tools: ["write.payroll.create_fund_transfer"],
  }),
  monthDoc("single-payment-transfers", "Document_ЕППеречислениеВФонды", "Единый платёж: перечисление", {
    tools: ["write.payroll.create_fund_transfer"],
  }),
  payrollDoc("fund-transfers", "Document_ПеречислениеВФонды", "Перечисление в фонды", {
    writeNotes: WN_PAYROLL,
    oftenUnpublished: true,
    prod: { read: 1, write: 0 },
  }),
  ...(
    [
      [
        "payroll-opening-balances",
        "Document_ВводНачальныхОстатковПоЗарплате",
        "Ввод начальных остатков по зарплате",
      ],
      [
        "planned-deductions-input",
        "Document_ВводСведенийОПлановыхУдержанияхРаботниковОрганизаций",
        "Ввод плановых удержаний",
      ],
      [
        "planned-accruals-input",
        "Document_ВводСведенийОРеглУчетеПлановыхНачисленийРаботниковОрганизаций",
        "Ввод сведений о плановых начислениях",
      ],
      ["salary-returns", "Document_ВозвратЗарплатыРаботниковОрганизаций", "Возврат зарплаты"],
      [
        "one-time-deductions",
        "Document_РегистрацияРазовыхУдержанийРаботниковОрганизаций",
        "Разовые удержания",
      ],
      ["salary-deposits", "Document_ДепонированиеЗаработнойПлаты", "Депонирование зарплаты"],
      ["writs", "Document_ИсполнительныйЛист", "Исполнительный лист"],
      ["writ-transfers", "Document_ИЛПеречислениеПолучателям", "Перечисление по исполнительным листам"],
      [
        "ipn-deduction-applications",
        "Document_ЗаявлениеНаПредоставлениеВычетовИПН",
        "Заявление на вычеты ИПН",
      ],
      ["ipn-deduction-requests", "Document_ИПНЗаявлениеНаПредоставлениеВычета", "Заявление на вычет ИПН"],
      [
        "ipn-deduction-terminations",
        "Document_ПрекращениеПредоставленияВычетовИПН",
        "Прекращение вычетов ИПН",
      ],
      ["other-payment-statements", "Document_ВедомостьНаПеречислениеПрочихВыплат", "Ведомость прочих выплат"],
      ["other-payment-returns", "Document_ВедомостьНаВозвратПрочихВыплат", "Возврат прочих выплат"],
      ["other-payments", "Document_РегистрацияПрочихВыплат", "Регистрация прочих выплат"],
      ["single-payment-refunds", "Document_ЕПВозвратПлатежа", "Возврат единого платежа"],
      ["pension-refunds", "Document_ОПВВозвратВзносов", "Возврат взносов ОПВ"],
      ["social-refunds", "Document_СОВозвратОтчислений", "Возврат отчислений СО"],
    ] as const
  ).map(([name, onec, title]) => payrollDoc(name, onec, title, { writeNotes: WN_PAYROLL })),
  // Расчёты 1С второй волны — только чтение навсегда (DECISIONS #1, PLAN2 §1.4): части с суммами — как в
  // src/tools/payroll-sums.ts и KZ_FLOW.
  monthDoc("single-payment-calculations", "Document_РасчетЕдиногоПлатежа", "Расчёт единого платежа", {
    methods: RO,
    tables: ["ИсчисленныйЕП", "Удержания"],
    calculatedTables: ["ИсчисленныйЕП", "Удержания"],
    readOnlyNote: RO_CALCULATED,
  }),
  monthDoc("penalty-calculations", "Document_РасчетПениОПВиСО", "Расчёт пени ОПВ и СО", {
    methods: RO,
    tables: ["ИсчислениеПени"],
    calculatedTables: ["ИсчислениеПени"],
    readOnlyNote: RO_CALCULATED,
  }),
  monthDoc("ipn-opv-tax-deductions", "Document_УдержаниеИПНиОПВНУ", "Удержание ИПН и ОПВ (НУ)", {
    methods: RO,
    readOnlyNote: RO_CALCULATED,
  }),
  catalog(
    "other-payment-kinds",
    "Catalog_ВидыПрочихВыплат",
    "Виды прочих выплат",
    { methods: EDIT },
    "payroll",
  ),
  catalog("ipn-deductions", "Catalog_ВычетыИПН", "Вычеты ИПН", { methods: EDIT }, "payroll"),
];

// ─── /v1/workflows, /v1/operations, /v1/system ─────────────────────────────────────────────────────────────────
const workflow = (name: string, title: string, tools: readonly string[], opts: Opts = {}) =>
  wrapped("workflow", "workflows", name, title, tools, opts);
const WORKFLOWS: ResourceDef[] = [
  workflow("create-bank", "Создать банк в справочнике", ["write.catalog.create_bank"]),
  workflow("create-security", "Создать ценную бумагу", ["write.catalog.create_security"]),
  workflow("esf-draft", "Черновик исходящего ЭСФ по счёту-фактуре / реализации", ["write.esf.create_draft"]),
  workflow("avr-draft", "Черновик исходящего ЭАВР по реализации услуг", ["write.avr.create_draft"]),
  workflow("operation-entries", "Записать проводки ручной операции", [
    "write.accounting.set_operation_entries",
  ]),
  workflow("vacation-accrual", "Начисление отпускных (документ без расчёта)", [
    "write.payroll.create_vacation_accrual",
  ]),
  workflow("payroll-statement", "Ведомость «Зарплата к выплате» из остатка 1С", [
    "write.payroll.create_payroll_statement",
  ]),
  workflow("fund-transfer", "Перечисление в фонды (ОПВ / СО / ЕП) из остатка или расчёта 1С", [
    "write.payroll.create_fund_transfer",
  ]),
  workflow("snt-draft", "Черновик исходящей СНТ по реализации", ["write.snt.create_draft"]),
  workflow("snt-import-draft", "Черновик СНТ на ввоз по поступлению «Импорт»", [
    "write.snt.create_import_draft",
  ]),
  workflow("tax-invoice", "Счёт-фактура выданный на основании реализации (Казахстан)", [
    "write.sales.tax_invoice_from_sale",
  ]),
  workflow("vat-offset-notice", "Черновик извещения об отнесении в зачёт НДС по входящим ЭСФ квартала", [
    "write.vat.create_offset_notice_draft",
  ]),
  workflow("power-of-attorney", "Создать доверенность на получение ТМЦ", [
    "write.document.create_power_of_attorney",
  ]),
  workflow("create-kitting", "Создать комплектацию / разукомплектацию номенклатуры", [
    "write.warehouse.create_kitting",
  ]),
  workflow("create-counterparty", "Создать контрагента", ["write.counterparty.create_counterparty"]),
  workflow("create-item", "Создать номенклатуру", ["write.catalog.create_nomenclature"]),
  workflow("create-contract", "Создать договор", ["write.catalog.create_contract"]),
  workflow("invoice-by-reference", "Создать счёт покупателю", ["write.sales.create_invoice"]),
  workflow("create-bank-account", "Создать банковский счёт (контрагент или организация)", [
    "write.counterparty.create_bank_account",
  ]),
  workflow("create-contact-person", "Создать контактное лицо (директор и т.п.)", [
    "write.counterparty.create_contact_person",
  ]),

  workflow("quick-invoice", "Счёт на оплату за один вызов", ["write.sales.quick_invoice"], {
    prod: { read: 0, write: 104 },
  }),
  workflow("quick-sale", "Реализация за один вызов", ["write.sales.quick_sale"], {
    prod: { read: 0, write: 65 },
  }),
  workflow("reconciliation", "Акт сверки за один вызов", ["write.counterparty.quick_reconciliation"], {
    prod: { read: 0, write: 41 },
  }),
  workflow("services-receipt", "Поступление услуг", ["write.purchase.create_services_receipt"], {
    prod: { read: 0, write: 47 },
  }),
  workflow("import-receipt", "Поступление по импорту", [
    "write.purchase.create_import_receipt",
    "write.catalog.copy_import_item",
  ]),
  workflow("kitting-edvs", "Комплектация ЭДВС", [
    "read.warehouse.prepare_kitting_edvs",
    "write.warehouse.create_kitting_edvs",
  ]),
  workflow("payroll", "Начисление зарплаты за месяц", ["write.payroll.create_payroll_accrual"]),
  workflow("supplier-invoice", "Счёт поставщика за один вызов", ["write.purchase.create_supplier_invoice"], {
    prod: { read: 0, write: 208 },
  }),
];

const OPERATIONS: ResourceDef[] = [
  {
    ...wrapped("system", "operations", "operations", "Операции записи (предпросмотр → подтверждение)", [
      "write.operation.status",
    ]),
    kind: "operation",
    methods: ["list", "get"],
    actions: [
      {
        name: "confirm",
        title: "Подтвердить запись",
        via: "connector",
        description:
          "Только токен бэкенда ODATA_REST_CONFIRM_TOKEN (DECISIONS #3). Не задан — 403; MCP-шлюз onec.request подтвердить не может.",
      },
      { name: "cancel", title: "Отменить предпросмотр", via: "connector" },
    ],
  },
];

const system = (name: string, title: string, tools: readonly string[], opts: Opts = {}) =>
  wrapped("system", "system", name, title, tools, opts);
const SYSTEM: ResourceDef[] = [
  system("health", "Доступность 1С", ["read.system.health_check"]),
  system("capabilities", "Профиль KZ и режим записи", ["read.system.capabilities"]),
  system("databases", "Настроенные базы", ["read.system.list_databases"]),
  system("publication", "Что из реестра опубликовано в этой базе", []),
  system("kz-guide", "Руководство по документам KZ", ["read.system.kz_document_guide"], {
    filters: [
      param(
        "resource",
        "string",
        "entitySet",
        "Документ: ресурс API, имя 1С или алиас (sales, Реализация…)",
        ["entitySet", "document", "документ"],
      ),
      param("block", "string", "block", "Блок флоу, напр. «деньги»", ["блок"]),
      param("withRates", "boolean", "withRates", "Добавить ставки 2026, КНП и КБК", ["rates"]),
    ],
  }),
];

export const RESOURCES: readonly ResourceDef[] = [
  ...CATALOGS,
  ...DOCUMENTS,
  ...REGISTERS,
  ...ACCOUNTING,
  ...REPORTS,
  ...EDOCS,
  ...PAYROLL,
  ...WORKFLOWS,
  ...OPERATIONS,
  ...SYSTEM,
];
