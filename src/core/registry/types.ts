/**
 * Типы реестра ресурсов REST `/v1` (план §2, §9; DECISIONS #4, #5, #9, #10). Реестр — единственный источник
 * имён ресурсов, объектов 1С и их алиасов, общих полей, фильтров, сортировок, методов и действий: из него строятся
 * индекс `/v1`, `/v1/schema`, `/v1/resolve`, ядро list/get/запись и алиасы EntitySet старых MCP-инструментов.
 */

/** Группа ресурсов — первый сегмент пути после `/v1` (у регистров — два сегмента). */
export type GroupName =
  | "catalogs"
  | "documents"
  | "registers/accumulation"
  | "registers/information"
  | "accounting"
  | "reports"
  | "e-docs"
  | "payroll"
  | "workflows"
  | "operations"
  | "system";

/**
 * Вид ресурса — как ядро его читает и пишет: catalog/document/… — общий движок поверх EntitySet 1С; report,
 * workflow, system, operation — обёртки над MCP-инструментами и журналом записи (этапы 3–4).
 */
export type ResourceKind =
  | "catalog"
  | "document"
  | "accumulation-register"
  | "information-register"
  | "chart-of-accounts"
  | "accounting-entries"
  | "report"
  | "workflow"
  | "operation"
  | "system";

/** L G C R P D из плана: list, get, create (POST), replace (PUT), patch (PATCH), delete (пометка на удаление). */
export type Method = "list" | "get" | "create" | "replace" | "patch" | "delete";

/**
 * Волна: 1 — опубликована в /v1; 2 — видна в индексе как planned / published:false (DECISIONS #9). С PLAN2 PR 8 все
 * ресурсы реестра — волны 1; значение 2 остаётся для явно отложенных.
 */
export type Wave = 1 | 2;

/** Тип значения поля или фильтра. */
export type ValueType =
  "string" | "text" | "date" | "month" | "boolean" | "number" | "ref" | "enum" | "guid-list" | "list";

/** Общее поле ответа (DECISIONS #5): английское имя ↔ реквизит 1С (первый найденный в $metadata). */
export interface FieldSpec {
  /** Английское имя в ответе и на входе: id, number, date, organization, counterparty, … */
  name: string;
  /** Кандидаты реквизита 1С по убыванию вероятности (у ссылок — с `_Key` или составное поле без него). */
  onec: readonly string[];
  /** Синонимы на входе (русские, 1С-формы, варианты агента). Сравниваются без регистра и «ё». */
  aliases: readonly string[];
  type: ValueType;
  /** Ресурс, на который ведёт ссылка (`counterparties`), — для `{id, type}` в ответе и `_Type` на записи. */
  ref?: string;
  /** Только чтение (id, version, posted, deleted — меняются действиями, а не записью полей). */
  readOnly?: boolean;
  /** New read projection. Keep the existing 1C attribute for older readers. */
  preserveAttribute?: boolean;
  description?: string;
}

/**
 * Как фильтр применяется к 1С:
 *  eq/contains/ge/le/startswith — серверный $filter по первому найденному реквизиту из `onec`;
 *  special — особая логика ядра (period, posted, deleted, folders, number, q, …).
 */
export type FilterOp = "eq" | "contains" | "ge" | "le" | "startswith" | "special";

export interface FilterSpec {
  /** Каноническое имя параметра запроса (camelCase, англ.). */
  name: string;
  /** Синонимы с прода и из плана §4 (`counterpartyRef`, `minAmount`, `контрагент`, `Контрагент_Key`, …). */
  aliases: readonly string[];
  type: ValueType;
  op: FilterOp;
  /** Реквизиты 1С (кандидаты по $metadata). Нет ни одного у объекта — фильтр неприменим: 422, не тихий пропуск. */
  onec?: readonly string[];
  /** Допустимые значения enum (у перечислений 1С — значения как в 1С). */
  values?: readonly string[];
  /** Значение по умолчанию (posted=any, deleted=exclude, folders=exclude). */
  default?: string;
  ref?: string;
  /**
   * Отчёты и системные ресурсы (обёртки над MCP-инструментами): имя аргумента инструмента, в который уходит
   * параметр (`counterparty` → `counterpartyRef`). Значения enum — через `argValues` (`legal-entity` → `ЮрЛицо`).
   */
  arg?: string;
  argValues?: Readonly<Record<string, string>>;
  /** Предел числового параметра (limit отчёта): больше — урезается с предупреждением limit_capped. */
  max?: number;
  /** Обязательный параметр отчёта: без него — 422 до вызова 1С. */
  required?: boolean;
  /**
   * Фильтр по колонке табличной части (PLAN2 PR 6): кандидаты частей, `onec` — колонки строки. Документы отбираются
   * по строкам части (набор `<Объект>_<Часть>`); есть такой реквизит в шапке — отбор по шапке.
   */
  rows?: readonly string[];
  /** Несколько значений через запятую (число — свой предел, иначе MAX_KEYS): «любое из», чтобы не искать по одному. */
  many?: boolean | number;
  /** До ANY_OF значений через «|»: документы с любым из них. Запятая не годится — она есть в суммах и названиях. */
  anyOf?: boolean;
  description: string;
}

export interface SortSpec {
  /** Имя в параметре sort (минус — по убыванию). */
  name: string;
  /** Реквизит 1С (кандидаты). */
  onec: readonly string[];
  aliases: readonly string[];
}

export interface ActionSpec {
  /** Имя в пути `/actions/{name}` (kebab-case). */
  name: string;
  title: string;
  /** Действие на коллекции (create-folder), а не на объекте. */
  collection?: boolean;
  /**
   * Где выполняется. `connector` — ядро коннектора (post/unpost/restore); `tool:<имя>` — существующий MCP-инструмент
   * (этапы 3–4 подключают его как есть); `external:<кто>` — вне коннектора (расчёт зарплаты — onec-calc в rag-buh,
   * DECISIONS #1): API его не выполняет и не считает суммы.
   */
  via: string;
  description?: string;
}

/** Ресурс реестра. */
export interface ResourceDef {
  /** Уникальное во всём API имя (kebab-case, англ., мн. ч.). */
  name: string;
  group: GroupName;
  kind: ResourceKind;
  /** Название по-русски. */
  title: string;
  /** Объекты 1С (EntitySet) — кандидаты по убыванию вероятности; первый опубликованный используется. */
  onecNames: readonly string[];
  /** Алиасы: ошибки агента с прода, имена без префикса, русские названия. Второго пути не дают (план §1 п.3). */
  aliases: readonly string[];
  /** Кандидаты из onecNames взаимозаменяемы (имя одной конфигурации ↔ другой): алиасы друг другу. */
  interchangeable?: boolean;
  methods: readonly Method[];
  actions: readonly ActionSpec[];
  wave: Wave;
  /**
   * На проде объект часто не опубликован (100 % ошибок, DECISIONS #10): ресурс остаётся в API и при
   * неопубликованном объекте отдаёт 424 not_published с подсказкой «добавить объект в состав OData».
   */
  oftenUnpublished?: boolean;
  /** Общие поля ответа (DECISIONS #5); прочие реквизиты — в `attributes` именами 1С. */
  fields: readonly FieldSpec[];
  filters: readonly FilterSpec[];
  sorts: readonly SortSpec[];
  /** Сортировка по умолчанию («-date,-number»); тай-брейк id добавляется всегда. */
  defaultSort?: string;
  /** Табличные части (имена 1С), известные заранее; полный список — из $metadata. */
  tables?: readonly string[];
  /**
   * Расчётные табличные части зарплаты (план §11 п.1): суммы в них считает только 1С («Рассчитать»). Запись
   * колонок-сумм в них — 422 calculated_by_1c.
   */
  calculatedTables?: readonly string[];
  printForms?: readonly string[];
  /** MCP-инструменты, которые сейчас обслуживают ресурс (для отчётов и сценариев — источник данных). */
  tools?: readonly string[];
  /**
   * Отчёт листается через offset/nextOffset инструмента: REST принимает `limit` и `cursor` (page.nextCursor), а не
   * offset (план §4: продолжение — курсором во всех списках).
   */
  paged?: boolean;
  /** Подресурсы объекта, которые отдаёт REST (`GET /{id}/{sub}`): entries, movements, history, lines… */
  subresources?: readonly string[];
  /**
   * Создание только предпросмотром (DECISIONS #11, корректировка долга): подтверждение отключено до диагностики
   * ошибок; альтернатива — `useInstead`.
   */
  createPreviewOnly?: boolean;
  /** Куда идти вместо запрещённого метода (405 / отключённой записи). */
  useInstead?: string;
  /**
   * Почему ресурс только для чтения (PLAN2 PR 8: вторая волна уровня B, расчёты 1С, зарплатные и налоговые документы —
   * DECISIONS #1, DECISIONS2 #7, #13): подсказка 405 на запись и `readOnlyNote` в `/v1/schema`.
   */
  readOnlyNote?: string;
  /**
   * Правила предметной области записи (PLAN2 PR 7): что API не считает и не подставляет. Идут в заметки карточки
   * предпросмотра (создание, правка, проведение) и в `/v1/schema` (`writeNotes`).
   */
  writeNotes?: readonly string[];
  /**
   * Создание с проверкой дубля по наименованию и коду — как у профильного MCP-инструмента создания (найден — отказ
   * 422, похожие — предупреждение).
   */
  uniqueName?: boolean;
  /** Использование на проде (inventory.md, 23.10–15.12.2026): чтения / записи. */
  prod?: { read: number; write: number };
  description?: string;
}
