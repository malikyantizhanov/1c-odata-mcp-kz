import type { ActionSpec, FieldSpec, FilterSpec, SortSpec } from "./types.js";

/**
 * Общие поля, фильтры, сортировки и действия по видам ресурсов (план §2.1–§2.4, §4; DECISIONS #5). Ресурсы
 * реестра собираются из них и добавляют свои.
 */

const field = (
  name: string,
  onec: readonly string[],
  type: FieldSpec["type"],
  aliases: readonly string[],
  extra: Partial<FieldSpec> = {},
): FieldSpec => ({ name, onec, type, aliases, ...extra });

/** Общие поля (DECISIONS #5): id, number, date, organization, counterparty, contract, amount, currency, vat, posted, deleted. */
export const F = {
  id: field("id", ["Ref_Key"], "string", ["ref", "ref_key", "guid", "key", "ссылка"], { readOnly: true }),
  number: field("number", ["Number"], "string", ["номер", "docNumber", "documentNumber", "no"]),
  date: field("date", ["Date"], "date", ["дата", "docDate", "documentDate"]),
  posted: field("posted", ["Posted"], "boolean", ["проведен", "isPosted", "is_posted"], {
    readOnly: true,
    description: "Проведён. Меняется действиями post/unpost, а не записью поля.",
  }),
  deleted: field("deleted", ["DeletionMark"], "boolean", ["deletionMark", "пометкаудаления", "is_deleted"], {
    readOnly: true,
    description: "Помечен на удаление. Меняется DELETE (пометка) и действием restore.",
  }),
  organization: field(
    "organization",
    ["Организация_Key"],
    "ref",
    ["организация", "organizationRef", "org", "company"],
    { ref: "organizations" },
  ),
  counterparty: field(
    "counterparty",
    ["Контрагент_Key", "Контрагент"],
    "ref",
    ["контрагент", "counterpartyRef", "partner", "customer", "supplier"],
    { ref: "counterparties" },
  ),
  contract: field(
    "contract",
    ["ДоговорКонтрагента_Key"],
    "ref",
    ["договор", "contractRef", "договорконтрагента"],
    {
      ref: "contracts",
    },
  ),
  amount: field("amount", ["СуммаДокумента", "СуммаОперации"], "number", [
    "сумма",
    "sum",
    "total",
    "суммадокумента",
  ]),
  currency: field("currency", ["ВалютаДокумента_Key"], "ref", ["валюта", "currencyRef", "валютадокумента"], {
    ref: "currencies",
  }),
  vat: field("vat", ["СуммаНДСДокумента", "СуммаНДС"], "number", ["ндс", "vatAmount", "суммандс"]),
  comment: field("comment", ["Комментарий"], "string", ["комментарий", "note", "remark"]),
  version: field("version", ["DataVersion"], "string", ["dataVersion", "etag"], { readOnly: true }),
  accrualMonth: field(
    "accrualMonth",
    ["ПериодНачисленияЗарплаты", "ПериодРегистрации"],
    "month",
    ["месяцначисления", "payrollMonth"],
    {
      preserveAttribute: true,
      description:
        "Месяц зарплаты, за который документ, YYYY-MM. Дата документа бывает и позже этого месяца.",
    },
  ),
  people: field("people", ["КраткийСоставДокумента"], "string", [], {
    readOnly: true,
    preserveAttribute: true,
    description: "Сотрудники документа одной строкой, как в списке 1С (длинный список 1С обрывает).",
  }),
  code: field("code", ["Code"], "string", ["код"]),
  name: field("name", ["Description"], "string", ["наименование", "description", "title"]),
  parent: field("parent", ["Parent_Key"], "ref", ["родитель", "folder", "group", "parentRef"]),
  owner: field("owner", ["Owner_Key", "Owner", "Владелец_Key", "Владелец"], "ref", ["владелец", "ownerRef"]),
  isFolder: field("isFolder", ["IsFolder"], "boolean", ["этогруппа", "isGroup"], { readOnly: true }),
  period: field("period", ["Period"], "date", ["период"]),
  recorder: field("recorder", ["Recorder"], "ref", ["регистратор", "document", "documentRef"], {
    readOnly: true,
  }),
} as const;

export const DOCUMENT_FIELDS: readonly FieldSpec[] = [
  F.id,
  F.number,
  F.date,
  F.posted,
  F.deleted,
  F.organization,
  F.counterparty,
  F.contract,
  F.amount,
  F.currency,
  F.vat,
  F.comment,
  F.version,
];

export const CATALOG_FIELDS: readonly FieldSpec[] = [
  F.id,
  F.code,
  F.name,
  F.parent,
  F.owner,
  F.isFolder,
  F.deleted,
  F.organization,
  F.comment,
  F.version,
];

export const REGISTER_FIELDS: readonly FieldSpec[] = [F.period, F.recorder, F.organization];

export const ACCOUNT_FIELDS: readonly FieldSpec[] = [
  F.id,
  F.code,
  F.name,
  F.parent,
  F.deleted,
  field("type", ["Type"], "enum", ["вид"]),
  field("offBalance", ["OffBalance"], "boolean", ["забалансовый"]),
  field("currencyAccounting", ["Валютный"], "boolean", ["валютный"]),
  field("quantityAccounting", ["Количественный"], "boolean", ["количественный"]),
  field("postingForbidden", ["ЗапретитьИспользоватьВПроводках"], "boolean", [
    "группа",
    "запретитьиспользоватьвпроводках",
  ]),
];

const filter = (
  name: string,
  type: FilterSpec["type"],
  op: FilterSpec["op"],
  description: string,
  aliases: readonly string[] = [],
  extra: Partial<FilterSpec> = {},
): FilterSpec => ({ name, type, op, description, aliases, ...extra });

/** Фильтры, общие для всех списков. */
export const PAGE_FILTERS: readonly FilterSpec[] = [
  filter(
    "limit",
    "number",
    "special",
    "Сколько строк вернуть (1–500, по умолчанию 50; больше — вернётся 500)",
    ["per_page", "perPage", "pageSize", "page_size", "top", "$top", "maxResults"],
  ),
  filter(
    "cursor",
    "string",
    "special",
    "Продолжение списка из page.nextCursor: отборы, сортировка и поля уже внутри, повторять их не нужно",
    ["nextCursor", "pageToken"],
  ),
  filter("offset", "number", "special", "Устаревший алиас продолжения (используйте cursor)", [
    "skip",
    "$skip",
  ]),
  filter("sort", "string", "special", "Сортировка из whitelist ресурса (минус — по убыванию)", [
    "orderby",
    "order_by",
    "$orderby",
    "sortBy",
    "sort_by",
    "order",
    "сортировка",
  ]),
  filter("fields", "string", "special", "Доп. поля (реквизиты 1С через запятую) — в attributes", [
    "select",
    "$select",
    "columns",
    "поля",
    "extraFields",
  ]),
  filter("ids", "guid-list", "special", "Только эти id (через запятую, до 100), одним запросом к 1С", [
    "id",
    "ref",
    "refs",
    "keys",
    "Ref_Key",
  ]),
];

/** Документы (план §2.2): общие фильтры. */
export const DOCUMENT_FILTERS: readonly FilterSpec[] = [
  ...PAGE_FILTERS,
  filter(
    "expand",
    "string",
    "special",
    "Строки документов сразу в списке: tables — все табличные части, либо их имена через запятую. " +
      "Читать карточки по одной ради строк не нужно",
    ["$expand", "строки"],
  ),
  filter(
    "totals",
    "boolean",
    "special",
    "Итоги по всему отбору: число документов и суммы по валютам (по умолчанию true; false — не считать)",
    ["withTotals", "итоги"],
    { default: "true" },
  ),
  filter("from", "date", "special", "Дата с (YYYY-MM-DD, включительно)", [
    "dateFrom",
    "date_from",
    "fromDate",
    "startDate",
    "periodStart",
    "с",
    "датаначала",
  ]),
  filter("to", "date", "special", "Дата по (YYYY-MM-DD, включительно)", [
    "dateTo",
    "date_to",
    "toDate",
    "endDate",
    "periodEnd",
    "по",
    "датаокончания",
  ]),
  filter(
    "number",
    "string",
    "special",
    "Номер как в 1С: «3», «00000000003» или с префиксом; любой из нескольких (до 20) — через «|»: 144|145|146",
    ["номер", "docNumber", "documentNumber", "Number"],
    { anyOf: true },
  ),
  filter("numbers", "string", "special", "Несколько номеров через запятую (до 20)"),
  filter(
    "numberContains",
    "text",
    "contains",
    "Подстрока номера",
    ["query", "search", "q", "numberSubstring"],
    {
      onec: ["Number"],
    },
  ),
  filter(
    "counterparty",
    "ref",
    "special",
    "Контрагент: id (GUID), БИН/ИИН или название (ровно одно совпадение); любой из нескольких (до 20) — через «|»",
    // «bin» у документа — это БИН контрагента: так его называет справочник, где агент его и взял.
    ["counterpartyRef", "контрагент", "Контрагент_Key", "counterpartyId", "bin", "бин", "iin", "иин"],
    {
      onec: ["Контрагент_Key", "Контрагент"],
      ref: "counterparties",
      anyOf: true,
    },
  ),
  filter(
    "counterpartyType",
    "enum",
    "special",
    "Категория контрагента",
    ["counterpartyKind", "видконтрагента"],
    { values: ["legal-entity", "sole-proprietor", "individual", "non-resident", "government"] },
  ),
  filter(
    "contract",
    "ref",
    "eq",
    "Договор контрагента: id",
    ["contractRef", "договор", "ДоговорКонтрагента_Key"],
    {
      onec: ["ДоговорКонтрагента_Key"],
      ref: "contracts",
    },
  ),
  filter(
    "organization",
    "ref",
    "special",
    "Организация: id, БИН или наименование (по умолчанию — X-Organization)",
    ["organizationRef", "организация", "Организация_Key"],
    { onec: ["Организация_Key"], ref: "organizations" },
  ),
  filter("posted", "enum", "special", "Проведён: true | false | any", ["postedOnly", "проведен", "Posted"], {
    values: ["true", "false", "any"],
    default: "any",
  }),
  filter(
    "deleted",
    "enum",
    "special",
    "Помеченные на удаление: exclude | include | only",
    ["includeDeleted", "DeletionMark"],
    {
      values: ["exclude", "include", "only"],
      default: "exclude",
    },
  ),
  filter(
    "amountMin",
    "number",
    "ge",
    "Сумма документа от",
    ["minAmount", "amount_min", "суммаот", "amountFrom"],
    {
      onec: ["СуммаДокумента", "СуммаОперации"],
    },
  ),
  filter(
    "amountMax",
    "number",
    "le",
    "Сумма документа до",
    ["maxAmount", "amount_max", "суммадо", "amountTo"],
    {
      onec: ["СуммаДокумента", "СуммаОперации"],
    },
  ),
  filter(
    "amount",
    "number",
    "eq",
    "Сумма документа точно; любая из нескольких (до 20) — через «|»: 150000|275500",
    ["sum", "сумма", "СуммаДокумента"],
    { onec: ["СуммаДокумента", "СуммаОперации"], anyOf: true },
  ),
  filter(
    "currency",
    "ref",
    "eq",
    "Валюта документа: код (USD, 840) или id",
    ["валюта", "ВалютаДокумента_Key"],
    {
      onec: ["ВалютаДокумента_Key"],
      ref: "currencies",
    },
  ),
  filter(
    "text",
    "string",
    "special",
    "Слово в строках документа (название номенклатуры, содержание), комментарии и назначении платежа; любое из нескольких (до 10) — через «|»: гостиница|отель|hotel",
    ["fullText", "contains", "содержит", "слово"],
  ),
  filter(
    "comment",
    "text",
    "contains",
    "Подстрока комментария",
    ["commentContains", "комментарий", "Комментарий"],
    {
      onec: ["Комментарий"],
    },
  ),
];

/** Справочники (план §2.1): общие фильтры. */
export const CATALOG_FILTERS: readonly FilterSpec[] = [
  ...PAGE_FILTERS,
  filter("q", "text", "special", "Поиск по наименованию (цифры — ещё и по коду, 12 цифр — по БИН/ИИН)", [
    "query",
    "search",
    "text",
    "поиск",
    "наименование",
    "Description",
  ]),
  filter("code", "string", "special", "Код точно (с учётом ведущих нулей)", ["код", "Code"]),
  filter(
    "owner",
    "ref",
    "special",
    "Владелец: id, можно до 40 через запятую",
    ["ownerRef", "owner_key", "owners", "владелец", "Owner_Key", "Владелец_Key"],
    { many: 40 },
  ),
  filter("parent", "ref", "eq", "Родитель (папка): id", ["folder", "родитель", "Parent_Key", "parentRef"], {
    onec: ["Parent_Key"],
  }),
  filter(
    "folders",
    "enum",
    "special",
    "Группы: exclude | include | only",
    ["includeFolders", "includeGroups", "IsFolder"],
    {
      values: ["exclude", "include", "only"],
      default: "exclude",
    },
  ),
  filter(
    "deleted",
    "enum",
    "special",
    "Помеченные на удаление: exclude | include | only",
    ["includeDeleted", "DeletionMark"],
    {
      values: ["exclude", "include", "only"],
      default: "exclude",
    },
  ),
];

export const REGISTER_FILTERS: readonly FilterSpec[] = [
  ...PAGE_FILTERS.filter((f) => f.name !== "ids"),
  filter("from", "date", "special", "Период с (YYYY-MM-DD)", ["dateFrom", "periodStart", "с"]),
  filter("to", "date", "special", "Период по (YYYY-MM-DD)", ["dateTo", "periodEnd", "по"]),
  filter("recorder", "ref", "special", "Регистратор (документ): id", [
    "document",
    "documentRef",
    "регистратор",
  ]),
  filter(
    "organization",
    "ref",
    "special",
    "Организация: id, БИН или наименование",
    ["организация", "Организация_Key"],
    {
      onec: ["Организация_Key"],
      ref: "organizations",
    },
  ),
];

export const ACCOUNT_FILTERS: readonly FilterSpec[] = [
  ...PAGE_FILTERS,
  filter("q", "text", "special", "Поиск по наименованию или коду", ["query", "search", "поиск"]),
  filter(
    "codePrefix",
    "string",
    "startswith",
    "Код начинается с (субсчета: «1210»)",
    ["code", "prefix", "код"],
    {
      onec: ["Code"],
    },
  ),
  filter("type", "enum", "eq", "Вид счёта", ["вид", "Type"], {
    onec: ["Type"],
    values: ["Active", "Passive", "ActivePassive"],
  }),
  filter("offBalance", "boolean", "eq", "Забалансовый", ["забалансовый", "OffBalance"], {
    onec: ["OffBalance"],
  }),
  filter("currencyAccounting", "boolean", "eq", "Валютный учёт", ["валютный", "currency"], {
    onec: ["Валютный"],
  }),
  filter("quantityAccounting", "boolean", "eq", "Количественный учёт", ["количественный", "quantity"], {
    onec: ["Количественный"],
  }),
  filter(
    "deleted",
    "enum",
    "special",
    "Помеченные на удаление: exclude | include | only",
    ["includeDeleted"],
    {
      values: ["exclude", "include", "only"],
      default: "exclude",
    },
  ),
];

/** Конструктор фильтров ресурса (eq/contains по реквизиту 1С). */
export const eqFilter = (
  name: string,
  onec: readonly string[],
  description: string,
  aliases: readonly string[] = [],
  extra: Partial<FilterSpec> = {},
): FilterSpec =>
  filter(name, extra.ref ? "ref" : "string", "eq", description, [...aliases, ...onec], { onec, ...extra });

export const textFilter = (
  name: string,
  onec: readonly string[],
  description: string,
  aliases: readonly string[] = [],
): FilterSpec => filter(name, "text", "contains", description, [...aliases, ...onec], { onec });

export const boolFilter = (
  name: string,
  onec: readonly string[],
  description: string,
  aliases: readonly string[] = [],
): FilterSpec => filter(name, "boolean", "eq", description, [...aliases, ...onec], { onec });

/**
 * Фильтр по колонке табличной части (PLAN2 PR 6): документы, в строках которых есть это значение (`rows` — кандидаты
 * частей, `onec` — колонки); реквизит есть и в шапке — отбор по шапке.
 */
export const rowFilter = (
  name: string,
  rows: readonly string[],
  onec: readonly string[],
  description: string,
  aliases: readonly string[] = [],
  extra: Partial<FilterSpec> = {},
): FilterSpec => filter(name, "ref", "eq", description, aliases, { onec, rows, ...extra });

export const specialFilter = filter;

export const DOCUMENT_SORTS: readonly SortSpec[] = [
  { name: "date", onec: ["Date"], aliases: ["дата"] },
  { name: "number", onec: ["Number"], aliases: ["номер"] },
  { name: "amount", onec: ["СуммаДокумента", "СуммаОперации"], aliases: ["сумма", "sum"] },
];
export const CATALOG_SORTS: readonly SortSpec[] = [
  { name: "name", onec: ["Description"], aliases: ["наименование"] },
  { name: "code", onec: ["Code"], aliases: ["код"] },
];
export const ACCOUNT_SORTS: readonly SortSpec[] = [
  { name: "code", onec: ["Code"], aliases: ["код"] },
  { name: "name", onec: ["Description"], aliases: ["наименование"] },
];
export const REGISTER_SORTS: readonly SortSpec[] = [
  { name: "period", onec: ["Period"], aliases: ["период", "date"] },
];

const action = (name: string, title: string, via: string, extra: Partial<ActionSpec> = {}): ActionSpec => ({
  name,
  title,
  via,
  ...extra,
});

export const A = {
  post: action("post", "Провести", "connector"),
  unpost: action("unpost", "Отменить проведение", "connector"),
  restore: action("restore", "Снять пометку на удаление", "connector"),
  copy: action("copy", "Скопировать (новый черновик по образцу)", "tool:write.document.copy_document"),
  createBasedOn: action("create-based-on", "Ввести на основании", "tool"),
  move: action("move", "Переместить в папку", "tool:write.entity.move_to_folder"),
  createFolder: action("create-folder", "Создать папку", "tool:write.entity.create_folder", {
    collection: true,
  }),
  calculate: action("calculate", "Рассчитать в 1С", "external:onec-calc", {
    description:
      "Нажатие «Рассчитать» в 1С выполняет onec-calc (rag-buh), а не коннектор: API суммы не считает (план §11, DECISIONS #1).",
  }),
} as const;

/** Действия всех документов (план §2.2). */
export const DOCUMENT_ACTIONS: readonly ActionSpec[] = [A.post, A.unpost, A.copy, A.restore];
/** Действия справочников (план §2.1). */
export const CATALOG_ACTIONS: readonly ActionSpec[] = [A.restore, A.move, A.createFolder];
