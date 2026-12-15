# REST API `/v1` над 1c-odata-mcp-kz — контракт и журнал внедрения

Рабочий документ ветки `feat/rest-api-v1`. Источники: план `PLAN.md` (§2–§16), решения владельца `DECISIONS.md`
(обязательны и важнее плана), инвентаризация прода `inventory.md`. Здесь — что реально сделано в коде, переменные
окружения, отклонения от плана и контракт для rag-buh.

Статус: **этапы 0–2** — наблюдаемость, исправления текущего MCP, общее ядро и реестр ресурсов (`src/core`).
HTTP-маршруты `/v1/*` ещё не подняты: это этапы 3–4 (ядро уже выполняет list/get/подготовку и выполнение записи).

---

## 1. Контракт (целевой, §3–§8 плана + DECISIONS)

- Только внутренняя сеть, тот же процесс и та же аутентификация, что `/mcp` в HTTP-режиме (`src/http.ts`,
  `MCP_HTTP_TOKEN`). Включается переменной `ODATA_REST_ENABLED=true` (этап 3). Нового публичного доступа нет.
- Версия в пути (`/v1`), OpenAPI 3.1 из registry, ломающие изменения — только в `/v2` (DECISIONS #8).
- Ответ: общие поля на английском (`id, number, date, organization, counterparty, contract, amount, currency, vat,
  posted, deleted`), остальное — реквизиты 1С в `attributes` (DECISIONS #5). На входе — английские имена и
  русские/1С-синонимы; что применено — в `appliedFilters` и `warnings`.
- Ошибки — `application/problem+json` с `code` (см. §5 плана). В MCP тот же формат лежит в
  `structuredContent.error` (этап 1, см. ниже).
- Пустой список — `200` и `[]`. Неизвестный фильтр — `422 unknown_filter`. Правка проведённого — `409 document_posted`,
  если не `postedPolicy=repost` (одна операция, одно согласие, предпросмотр показывает 3 шага — DECISIONS #6).
- DELETE — только пометка на удаление. Физического удаления нет.
- Запись: любой мутирующий запрос даёт предпросмотр (`202`, `operationId`). `POST /v1/operations/{id}/confirm` — только
  с токеном бэкенда `ODATA_REST_CONFIRM_TOKEN` (сравнение в постоянное время, токен не логируется). Токен не задан —
  confirm через REST отдаёт `403`, запись идёт через MCP-инструменты. Агент (MCP-шлюз `onec.request`) подтвердить
  запись не может никогда (DECISIONS #3).
- Организация: заголовок `X-Organization`; нет заголовка и одна организация в базе — она; несколько — `422` с перечнем
  (DECISIONS #7).
- Предметные правила (неизменны): налоги и зарплату считает только 1С (onec-calc «Рассчитать»); дебиторка — долг 1210,
  авансы 3510, автозачёта нет; корректировка долга в `/v1` — чтение и предпросмотр (DECISIONS #11).

## 2. Дерево эндпоинтов (целевое, §2 плана)

```
/v1                                   индекс групп
/v1/resolve?name=…                    имя (рус/1С/алиас) → канонический путь
/v1/schema/{resource}                 поля, фильтры, сортировки, примеры
/v1/system/  health | capabilities | databases | organizations | publication | kz-guide
/v1/operations/{operationId}          статус записи; /confirm (только токен бэкенда), /cancel
/v1/catalogs/{resource}               справочники
/v1/documents/{resource}              документы
/v1/registers/{accumulation|information}/{resource}   только чтение
/v1/accounting/{accounts|tax-accounts|entries}
/v1/reports/{report}                  только GET
/v1/e-docs/{e-invoices|service-acts|snt|vat-offset-notices}   DECISIONS #4
/v1/payroll/{resource}
/v1/workflows/{workflow}
```

Полный перечень ресурсов — реестр `src/core/registry/resources.ts` (источник правды; в рантайме — `GET /v1/{group}`
и `apiIndex()`/`groupIndex()` ядра). Первая волна:

| Группа | Ресурсы В1 |
|---|---|
| catalogs | counterparties, contracts, bank-accounts, contact-persons, items, item-groups, units, warehouses, cash-desks, cost-items, income-items, cash-flow-items, deferred-expenses, fixed-assets, departments, price-types, vat-rates, banks, currencies, organizations, users, individuals, taxes, vat-receipt-kinds¹, budget-payment-kinds¹, subconto-kinds |
| documents | sales, purchases, customer-invoices, supplier-invoices, customer-returns, payment-orders-outgoing, payment-orders-incoming, bank-receipts, bank-payments, cash-receipts, cash-payments, manual-entries, month-closing, reconciliation-acts, debt-adjustments², opening-balances, expense-reports, powers-of-attorney, write-offs, kitting, material-requisitions, production-service-acts, import-declarations, customs-declarations, retail-sales-reports, settlement-documents, asset-receipt-tax-calculations, other-taxable-income, other-vat-purchase-operations, vat-invoices-received, vat-invoices-issued, commission-sales-reports¹ |
| registers/information | contact-info, exchange-rates, item-prices, responsible-persons |
| accounting | accounts, tax-accounts, entries |
| reports | trial-balance, account-card, debtors, creditors, customer-history, supplier-history, inventory, revenue, sales-breakdown, purchases-breakdown, payments-breakdown, cashflow, deal-history, currency-rates, payroll-month-check, payroll-fund-debts, payroll-salary-debts, payroll-accruals, payroll-vacations, vat-unoffset-esf, regulated |
| e-docs | e-invoices, service-acts, snt, vat-offset-notices |
| payroll | employees, positions, accrual-types, deduction-types, planned-accruals, hirings, transfers, dismissals, business-trips, accruals³, deductions³, social-tax-calculations³, payroll-postings³, payout-statements, pension-transfers, social-transfers, single-payment-transfers, fund-transfers¹ |
| workflows | quick-invoice, quick-sale, reconciliation, services-receipt, import-receipt, kitting-edvs |
| operations | `/v1/operations` (+ confirm — только токен бэкенда, cancel) |
| system | health, capabilities, databases, publication, kz-guide |

¹ DECISIONS #10: на проде 100 % ошибок «не опубликовано» — ресурс в API, без публикации — `424 not_published`.
² DECISIONS #11: чтение и предпросмотр создания; подтверждение — `403 write_disabled`, вместо — manual-entries.
³ Расчётные части (Начисления, ИсчисленныйИПН, СН/СО, ОтражениеВУчете): суммы пишет только 1С; `calculate` —
onec-calc в rag-buh (DECISIONS #1), коннектор его не вызывает.

Вторая волна (ОС, НМА, перемещения, инвентаризация…) в индексе — `planned` / `published:false` (DECISIONS #9).
Ресурсы со 100 % ошибок (vat-receipt-kinds, budget-payment-kinds, commission-sales-reports, fund-transfers) при
неопубликованном объекте — `424 not_published` с подсказкой (DECISIONS #10).

## 3. Переменные окружения

| Переменная | По умолчанию | Этап | Смысл |
|---|---|---|---|
| `ODATA_TOOL_LOG` | `on` | 0 | `off` — выключить журнал вызовов инструментов |
| `ODATA_TOOL_LOG_ARGS` | `sanitized` | 0 | Аргументы в журнале: `sanitized` — значения без секретов, обрезанные; `keys` — только имена; `off` — ничего (хеш пишется всегда) |
| `ODATA_REST_ENABLED` | `false` | 3 | Поднять `/v1/*` в HTTP-режиме (только там, где уже работает `/mcp`) |
| `ODATA_REST_CONFIRM_TOKEN` | — | 4 | Токен бэкенда для `POST /v1/operations/{id}/confirm`; не задан — confirm через REST `403` |

## 4. Журнал вызовов (этап 0)

Каждый вызов MCP-инструмента — одна строка лога `msg: "tool call"` (pino, уровень `info`, при ошибке `warn`):

| Поле | Смысл |
|---|---|
| `tool`, `traceId`, `parentTraceId?` | инструмент, идентификатор вызова (вложенный вызов другого инструмента — своя строка) |
| `database`, `organization?` | база вызова (по `ServerContext.db` или аргументу), организация из аргументов |
| `durationMs`, `outcome` | длительность и исход `ok` / `error` |
| `mode?`, `operationId?` | для `write.*`: `preview` / `confirm` и operationId |
| `errorCode`, `errorKind`, `errorMessage` | код из единого формата ошибки (`invalid_input`, `not_published`, `object_not_found`, `document_posted`, `internal_error`, …; этап 1), класс и текст (обрезан до 300) |
| `rows?`, `truncated?` | сколько строк отдано и было ли усечение |
| `warnings?` | коды предупреждений (`autocorrected:entitySet` и т.п.) |
| `argsHash`, `argKeys`, `args` | хеш аргументов (sha256/16, без секретов), имена ключей, санитизированные значения |

Секреты: ключи `password`, `token`, `secret`, `authorization`, `cookie`, `apiKey`/`key`, `x-onec-connection` и т.п.
заменяются на `[redacted]`; значения вида `Bearer …`/`Basic …` и логин/пароль в URL — тоже (`src/redact.ts`).
Реквизиты 1С `…_Key` — ссылки, не секреты, остаются. Плюс страховочный `redact` в `src/logger.ts`.

Реализация: `src/tools/call-log.ts` (AsyncLocalStorage на вызов), `guard()` в `src/tools/_shared.ts`, внешняя
обёртка `loggedCall` в `src/mcp/server.ts`.

## 5. Журнал этапов

### Этап 0 — наблюдаемость
- Журнал каждого вызова инструмента с редактированием секретов (раздел 4).
- Дублирующие строки `logger.warn/info` на каждую ошибку в `guard()` убраны: исход и текст ошибки есть в строке
  `tool call`; сбой самого сервера по-прежнему пишется `logger.error` со стеком и traceId.
- `test/startup.test.ts` изолирован от машины: `HOME`/`USERPROFILE` — временный каталог, `ODATA_CONFIG` пуст
  (раньше подхватывался реальный `~/.1c-odata/databases.json`).

### Этап 1 — исправления текущего MCP (без REST)

**Единый формат ошибки** (`src/errors.ts` `ProblemError`, `src/tools/problem.ts`). У любого `isError`-ответа
`guard()` теперь есть `structuredContent.error`:

```json
{"error": {"code": "unknown_filter", "what": "…", "hint": "…", "useTool": "read.schema.describe_entity",
           "param": "vatRate", "allowedValues": ["…"], "suggestion": "…", "steps": [{"tool": "…", "args": {}}],
           "status": 422, "kind": "input", "retryable": false},
 "warnings": [{"code": "autocorrected", "param": "entitySet", "from": "…", "to": "…", "detail": "…"}]}
```

Текст ответа (`content[0].text`) прежний — старые клиенты не замечают изменений. Коды: `invalid_input`,
`unknown_filter`, `unknown_sort`, `unknown_field`, `conflicting_params`, `resource_unknown`, `not_published` (424),
`document_not_supported`, `document_posted` (409, со `steps`), `deletion_marked` (409), `object_not_found` (404),
`version_mismatch` (412, бывший «412 → bad_request»), `database_read_only` (403), `onec_rejected` (422 —
детерминированный отказ 1С), `onec_forbidden`, `onec_error`, `onec_unavailable`, `onec_timeout`, `onec_bad_response`,
`too_many_requests`, `aggregate_overflow`, `outcome_unknown`, `internal_error`. Те же коды пишет журнал вызовов.

**Автоисправление имён объектов** (`src/odata/resource-names.ts` — зачаток registry). Неопубликованное имя
EntitySet заменяется на опубликованное, в ответе `warnings[]` с `code: "autocorrected"`:
- точный алиас из каталога (`Document_СчетНаОплатуПокупателя`, `Catalog_Договоры`, `Catalog_Сотрудники`,
  `Catalog_ВидыПоступленияНДС`/`Catalog_НДСВидыПоступления` → `ChartOfCharacteristicTypes_НДСВидыПоступления`,
  `Catalog_ДоходыИРасходы`, `Catalog_ТипыЦен`, `Document_ЭАВР`, `…ТоваровИУслуг`, `ВидыПлатежейВБюджетИФонды` в обе
  стороны) и то же имя без учёта регистра/«ё» — на чтении и записи;
- нечёткое совпадение (похожесть ≥ 0,9) — только на чтении; на записи — ошибка `resource_unknown` с `suggestion`.
- Параметр-документ никогда не превращается в справочник.

**Грамматика списков** (`src/odata/arg-grammar.ts`) для `read.document.search_documents` и
`read.catalog.list_catalog`:
- синонимы параметров из прода (`counterparty`, `Контрагент_Key` → `counterpartyRef`; `amount` → точная сумма;
  `date` → `from=to`; `dateFrom/dateTo`, `с/по`; `postedOnly`/`проведен`; `purpose`, `comment`; `per_page`, `top`,
  `skip`; `Owner_Key`, `deleted=include`, `search`/`q`…) применяются с предупреждением; синоним и канонический параметр
  с разными значениями — `conflicting_params`;
- **неизвестный параметр — `unknown_filter`** (`allowedValues` — параметры инструмента), запрос в 1С не уходит;
- сортировка `sort` — whitelist: документы `-date` (по умолчанию), `date`, `±number`, `±amount`; справочники `name`
  (по умолчанию), `±code`; принимаются и 1С-формы (`Date desc`, `СуммаДокумента asc`); тай-брейк `Ref_Key`;
- `search_documents` получил `posted=true|false|any` (раньше только «проведённые»);
- `search_documents` ходит в 1С с `$select` (только нужная шапка: Ref_Key, Number, Date, Posted, DeletionMark,
  СуммаДокумента + поля для отборов и `fields`) — табличные части больше не тянутся (таймауты > 30 с на проде);
- неприменимый к виду документа отбор не применяется, но не молча: `warnings[]` `filter_not_applied` +
  `unsupportedFilters` (см. отклонение 1);
- `get_document` принимает `fields` → `$select` (неизвестное поле — `unknown_field`).

**Запись.**
- `update_document`: проведён ли документ, проверяется до разбора полей и поиска ссылок → `document_posted` (409) со
  шагами `post_document post=false` → `update_document` → `post_document post=true` (каждый шаг — своё согласие).
  Так же `update_document_lines` и общий `prepareDocumentPatch` (доверенность, комплектация).
- Имена полей записи: кроме словаря читаемого вида — camelCase (`vatRate` → `vat_rate`), синонимы (`content` →
  Содержание, `qty`/`count` → Количество, `unitPrice` → Цена, `amount` → Сумма/СуммаДокумента, `item`/`product` →
  Номенклатура…) и регистр/«ё» реквизита 1С; каждое исправление — в `warnings[]`. Синоним применяется, только если у
  объекта есть такой реквизит. Неизвестное поле — `unknown_field` с `allowedValues` и `suggestion` (ближайшее имя).

**Прочее.**
- Детерминированные 500 1С («Неверное значение…», XDTO, «нельзя сравнивать», «не найден реквизит», нарушение прав,
  синтаксис) не повторяются (`odata/errors.ts`, `deterministic`); прочие 5xx чтения — как раньше.
- Логин и пароль в адресе базы запрещены: файл баз/env и заголовок `X-OneC-Connection` с `https://user:pass@…` —
  ошибка конфигурации без значений.
- Пустой регистр контактной информации: запись по ключу читается `client.findEntity` — нет записи = `undefined`,
  404 пишется в лог на уровне debug, не как «odata error» (168 ложных «404» на проде).
- `get_document` при 404 проверяет, не лежит ли Ref_Key в частых справочниках/документах (по 5 запросов `$top=1`,
  только после 404) → `object_not_found` с `suggestion` и `useTool`.

**Не сделано в этапе 1 (перенесено, см. раздел 8):** `nextCursor`/курсор во всех списках, разбиение периода при
таймауте, `ODATA_MAX_RESPONSE_CHARS` и итоги первыми, дедлайн вызова и лимит параллельности на базу вне HTTP-пула,
постраничные табличные части `get_document`, подсказки субсчетов для «счёт не найден», проверка покрытия Posted/
идемпотентности у `copy_document` и сценариев.

### Этап 2 — общее ядро и реестр ресурсов (`src/core`)

**Реестр** (`src/core/registry/`): `types.ts` — модель; `common.ts` — общие поля (DECISIONS #5: `id, number, date,
organization, counterparty, contract, amount, currency, vat, posted, deleted` + `comment, version, code, name, parent,
owner, isFolder`), фильтры с синонимами (план §4 и прод: `counterpartyRef`, `postedOnly`, `minAmount`,
`purposeContains`, `includeDeleted`, `per_page`, `с/по`, `Контрагент_Key`…), сортировки, действия; `resources.ts` —
ресурсы всех групп с объектами 1С (кандидаты), алиасами (ошибки агента с прода), методами, действиями, волной,
`oftenUnpublished` (DECISIONS #10), `createPreviewOnly` (#11), `calculatedTables` (§11), `tools` (какой MCP-инструмент
обслуживает), `prod` (чтения/записи из inventory); `index.ts` — пути, `resolveResource` (имя / путь / имя 1С с
префиксом и без / алиас / русское название / нечёткое ≥ 0,9), `availability` (published / not_published / planned /
service), `legacyEntityAliases`.

**Ядро:**

| Модуль | Что делает |
|---|---|
| `query.ts` | Разбор параметров списка: синоним → канонический фильтр с `warnings[] autocorrected` (значения тоже: `includeDeleted=true` → `deleted=include`, `postedOnly=false` → `posted=any`, `includeDismissed` → `status=all`); неизвестный **или неприменимый** (нет реквизита в $metadata) — `422 unknown_filter` с `allowedValues`; типы (даты YYYY-MM-DD, `from ≤ to`, числа, enum, GUID) — `422 invalid_value`; синоним и канон с разными значениями — `422 conflicting_params`; `limit` 1–500; `offset` — устаревший алиас с предупреждением; сортировка — whitelist + тай-брейк `id`; курсор `c1.<base64url>` привязан к отпечатку фильтров (`422 cursor_mismatch`). У регистров допустим отбор по измерению именем 1С. |
| `mapping.ts` | Ответ: общие поля по-английски, ссылка `{id, type}` (type — путь ресурса; составное поле — ещё `onecType`), пустая ссылка — `null`, прочее — `attributes` (имена 1С), табличные части — `tables`. Вход записи: общие поля и синонимы, `attributes`/`tables`, имена 1С; ссылки — GUID, `{id, type}`, название (поиск, как в create_document — `fromReadable`); `posted/deleted/id/version` — `422 read_only_field`; неизвестное поле — `422 unknown_field` с ближайшим именем. |
| `organization.ts` | DECISIONS #7: параметр → `X-Organization` (id, БИН/ИИН, название) → единственная в базе → `422 organization_required` с перечнем (запись); неизвестная — `422 ref_not_found` / `ambiguous_reference` с кандидатами. |
| `engine.ts` | `listResource` (компактный `$select`, без табличных частей; 200 и `[]`; курсор; `appliedFilters`; отборы по перечислениям 1С и составным полям — на коннекторе), `getResourceItem` (шапка + `tableLinks`; `expand=tables|Имя` — строки, до 100; `fields`; ETag `W/"DataVersion"`; 404 с подсказкой, где найден id; счёт — по коду), `prepareCreate / prepareUpdate (replace|patch) / prepareDelete / prepareAction` → `WritePlan` (предпросмотр: payload 1С, шаги, `basisVersion`, `writable`, заметки), `executePlan` (через `client.create/patch/action` — внутри операции записи работает журнал и идемпотентность), `setDeletionMark`. |
| `describe.ts` | `apiIndex()` (`GET /v1`), `groupIndex()` (`GET /v1/{group}` с published/wave/prodUsage), `resolveName()` (`GET /v1/resolve`), `describeResource()` (`GET /v1/schema/{r}`: общие поля с именами 1С этой базы, `attributes`, табличные части с `calculatedBy1c`, фильтры с `applicable`, сортировки, действия, печатные формы, MCP-инструменты). |
| `problem-details.ts` | Ошибка → `application/problem+json` (RFC 9457): `type, status, code, title, detail, field, allowedValues, suggestion, useTool, retryable, traceId` + REST-детали (`allow`, `useEndpoint`, `restSteps`, `alternative`, `missing`, `candidates`). |

**Правила записи в ядре:** документ создаётся непроведённым (`posted` во входе — 422); PATCH/PUT проведённого —
`409 document_posted` с `restSteps` (unpost → изменение → post) и `alternative: postedPolicy=repost`; с
`postedPolicy=repost` — один план из трёх шагов и заметка «документ временно будет непроведён»; сбой после unpost —
`outcome: incomplete`, `posted: false` и инструкция, повторно не проводим. PUT — `If-Match` обязателен (`428`), все
записываемые поля и табличные части (`422 missing_fields`). Версия фиксируется в предпросмотре и сверяется перед
записью (`412 version_mismatch`). DELETE — только `DeletionMark=true` (PATCH), повтор — `already_applied`,
проведённый — 409, папка с живыми элементами — `409 folder_not_empty`. `restore` снимает пометку, `post`/`unpost` —
через `client.action` с проверкой Posted. Колонки-суммы расчётных частей зарплаты — `422 calculated_by_1c`;
`calculate` — `501 external_action` (onec-calc). Корректировка долга — `403 write_disabled` при выполнении. База
только для чтения — план с `writable: false`, выполнение — `database_read_only`. Метод не из реестра — `405` с `allow`
и `useEndpoint`; неопубликованный объект — `424 not_published`; ресурс второй волны — `501 resource_planned`; отчёты,
сценарии, проводки, система — `501 not_implemented` с `useTool` (их обёртки — этапы 3–4).

**Старые MCP-инструменты на функциях ядра (контракты прежние):** алиасы EntitySet (`ENTITY_ALIASES` в
`resource-names.ts`) строятся из реестра — тест сверяет, что набор совпадает с этапом 1; whitelist сортировок
`search_documents` / `list_catalog` — из `DOCUMENT_SORTS` / `CATALOG_SORTS` реестра; `write.entity.mark_for_deletion`
помечает через `setDeletionMark` ядра; организация ядра — через `odata/orgs.ts`, как у инструментов. Сравнение имён
вынесено в `odata/name-match.ts` (общий модуль без циклических импортов).

**Тесты:** `core-registry.test.ts` (каждый объект 1С с прода из inventory — 87 имён, включая алиасы и имена без
префикса — разрешается в ресурс первой волны; однозначность ключей; группы; пути DECISIONS #4; #9/#10/#11;
только-чтение; общие поля; инструменты прода обслуживают ресурсы и существуют в MCP; алиасы этапа 1; resolve/schema),
`core-query.test.ts` (синонимы фильтров с прода, 422 на неизвестный/неприменимый/неверный, курсор, сортировка,
маппинг ответа и записи), `core-engine.test.ts` (list/get/запись на подставной 1С, организация, 409/412/424/428/405/501,
repost и incomplete, DELETE-пометка, problem+json, mark_for_deletion через ядро).

## 6. Отклонения от плана

1. **Неприменимый фильтр в MCP остаётся мягким.** План (этап 1, п. 2): «неприменимый фильтр → ошибка вместо
   `unsupportedFilters`». В MCP `search_documents` сохранено прежнее поведение (выборка без этого отбора +
   `unsupportedFilters`), но с явным `warnings[]` `filter_not_applied`: этого требует обратная совместимость 103
   инструментов и существующий тест `search-documents-fields.test.ts`. Неизвестный параметр (не известный инструменту
   вообще) — ошибка `unknown_filter`, как в плане. В REST `/v1` неприменимый фильтр будет `422 unknown_filter`.
2. **traceId не возвращается в MCP-ответе об ошибке** (только в журнале вызовов): ответ шлюза `meta.call_tool` должен
   совпадать с прямым вызовом (`gateway.test.ts`). В REST traceId будет в problem+json.
3. **Три существующих теста уточнены, а не ослаблены**: `postings.test.ts` (2) и `turnover.test.ts` (1) проверяли
   `structuredContent === undefined` у ошибки — смысл «никаких данных при ошибке». Теперь у ошибки есть
   `structuredContent.error`; тесты проверяют, что кроме `error` там ничего нет.
4. **`get_document` по умолчанию возвращает документ целиком**, как раньше (на `structuredContent` опираются сценарии и
   rag-buh); компактный вид — по `fields`. Компактность по умолчанию — в REST (`GET /{id}` со сводкой таблиц).
5. **Строгая проверка параметров** включена только для `search_documents` и `list_catalog` (там 7,5 % тихих пропусков);
   остальные инструменты принимают аргументы как раньше (SDK отбрасывает незнакомые ключи).
6. **Имена ресурсов при конфликтах (этап 2).** План §1 п.2 требует уникальных имён во всём API, а §2.5 дало отчётам
   имена, уже занятые ресурсами: отчёт `sales` → **`revenue`** (`documents/sales` — документы), отчёт `exchange-rates` →
   **`currency-rates`** (`registers/information/exchange-rates`); регистр ГСВС → **`item-gsvs-details`**
   (`catalogs/item-gsvs`). `/v1/system/organizations` не заводится: организации — `/v1/catalogs/organizations` (G —
   карточка). ЭАВР и СНТ — `service-acts` и `snt` (DECISIONS #4; старые `e-service-acts`, `goods-transport-notes` —
   алиасы).
7. **commission-sales-reports и fund-transfers — первая волна** (в плане — В2): DECISIONS #10 оставляет их в API с
   `424 not_published` при неопубликованном объекте, как vat-receipt-kinds и budget-payment-kinds.
8. **payroll-payout-table и payroll-compare-months в реестр не входят**: DECISIONS #1 — они остаются в rag-buh.
   Чистые операции 1С из списка #1 покрыты ресурсами: create_entity — POST справочников, create_operation —
   `manual-entries`, adjust_debt — `debt-adjustments` (только предпросмотр, #11), similar documents и counterparty
   lookup — списки документов/контрагентов (подресурс `/similar` — этап 3).
9. **Вызов ресурса второй волны — `501 resource_planned`** (план не задаёт ответ; DECISIONS #9 — «видны в индексе как
   planned»). Индекс показывает их со `status: planned, published: false`.
10. **`calculate` — `501 external_action`**: план §3 описывает нажатие «Рассчитать» через onec-calc, но DECISIONS #1
    запрещает коннектору вызывать rag-backend. Расчёт делает onec-calc в rag-buh; API суммы не считает и не пишет.
11. **Организация на чтении**: без `X-Organization` в многоорганизационной базе списки читаются по всем организациям
    (без отбора); `422 organization_required` — для записи (план §8; DECISIONS #7 применён к записи и к ресурсам, где
    организация обязательна).
12. **`GET /{id}` без `expand`** отдаёт шапку и ссылки на табличные части (`tableLinks`) **без числа строк**: для
    счёта строк пришлось бы читать части целиком — то, от чего уходит компактный режим (таймауты на проде).
13. **Курсор — смещение под отпечатком запроса**, не keyset и не подписанный: подмена меняет только позицию в той же
    выборке. Keyset по `Date`/`Ref_Key` (риск R3) — этап 3 после проверки на Aru Market.
14. **Ссылки в ответе — `{id, type}` без `name`**; разворот наименований пакетами (`resolveNames`) — этап 3. Даты —
    строкой 1С как есть (`2026-11-28T10:00:00`), без обрезки до дня.
15. **Фильтр `counterparty`** принимает id и БИН/ИИН; наименование — `422 invalid_value` с подсказкой искать через
    `/v1/catalogs/counterparties?q=` (неоднозначность имён — частая ошибка на проде).
16. **Перевод старых инструментов на ядро — частичный.** Тела `search_documents`, `get_document`, `list_catalog`,
    create/update/post/copy не переписаны на `engine.ts`: их ответы (структура, тексты, `nextOffset`, полный документ
    по умолчанию) — контракт для rag-buh и снапшот-тестов. Общими стали реестр алиасов, whitelist сортировок, пометка на
    удаление и организация; остальное — постепенно, когда REST станет основным входом (этап 5).
17. **Итоги `totals` в списке ядра пока не считаются** (план §4 «итоги первыми» через `aggregate.ts`) — этап 3 вместе с
    `ODATA_MAX_RESPONSE_CHARS`; выдуманных сумм нет: поля `totals` просто нет.

## 7. Контракт для rag-buh (этап 5, вне репозитория)

- Журнал вызовов: строки `msg = "tool call"` в логе контейнера `rag-onec-connector` (JSON pino) — забирать в
  rag-postgres для метрик §12. Поля — раздел 4; аргументы без секретов, но с бизнес-данными — хранить как логи.
- Ошибки инструментов: читать `structuredContent.error.code` вместо разбора текста; `useTool`/`steps` — что
  предложить агенту; `retryable` — можно ли повторить. `warnings[]` с `autocorrected` — показывать агенту, чтобы он
  запоминал правильные имена.
- Правка проведённого: на `document_posted` бэкенд может предложить пользователю карточку из трёх шагов (`steps`), до
  появления `postedPolicy=repost` в REST (этап 4, DECISIONS #6).
- Этап 5: инструмент агента `onec.request(method, path, query, body)` / `onec.schema(path)` (DECISIONS #2); confirm
  записи — только бэкенд с `ODATA_REST_CONFIRM_TOKEN` (DECISIONS #3).
- Коды ошибок REST (этап 2, `problem+json`, поле `code`): кроме кодов этапа 1 — `invalid_value`, `method_not_allowed`
  (`allow`, `useEndpoint`), `resource_planned`, `not_implemented` (`useTool`), `external_action`, `action_unknown`,
  `read_only_field`, `missing_fields` (`missing`), `precondition_required`, `folder_not_empty`, `calculated_by_1c`,
  `organization_required` / `ref_not_found` / `ambiguous_reference` (`candidates`), `write_disabled`,
  `cursor_mismatch`. `retryable: true` — только 429/502/503/504.
- Ответ записи ядра: `outcome` = `applied` | `already_applied` | `incomplete` (+ `instruction`, `steps[].status`).
  На `incomplete` бэкенд показывает инструкцию пользователю и не повторяет запись сам.
- Имена ресурсов и алиасы — `GET /v1/resolve?name=…`; русские имена и имена 1С агента принимаются с
  `warnings[] autocorrected` — бэкенд может показывать их агенту, чтобы он запоминал канонические пути.

## 8. Что осталось

- Этап 1 (хвост): продолжение (`nextCursor`) во **всех** списках MCP (в ядре курсор есть), разбиение периода при
  таймауте, `ODATA_MAX_RESPONSE_CHARS`, дедлайн вызова, лимит параллельности на базу в stdio-режиме, постраничные
  табличные части (`/lines/{table}?cursor=`), подсказки субсчетов для «счёт не найден».
- Этап 2 (хвост): генерация OpenAPI 3.1 из реестра (`npm run openapi`, `openapi.json` + тест расхождения) — вместе с
  маршрутизатором этапа 3; `totals` в списках (`aggregate.ts`); имена ссылок в ответе; keyset-курсор; описания и
  примеры схемы из `KZ_FLOW`; перевод тел `search_documents` / `get_document` / `list_catalog` / create/update/post/copy
  на ядро без изменения их ответов (отклонение 16).
- Этап 3: `src/rest/` — маршрутизатор `node:http` в `src/http.ts` за `ODATA_REST_ENABLED` и той же аутентификацией,
  что `/mcp`: `/v1`, `/v1/{group}`, `/v1/schema`, `/v1/resolve`, `/v1/system/*`, L/G ресурсов В1 (ядро уже готово),
  обёртки отчётов над MCP-инструментами (`tools` в реестре), подресурсы `entries`, `movements`, `history`, `print`,
  `attachments`, `/similar`.
- Этап 4: запись через `/v1/operations` (preview = `WritePlan` ядра в журнале операций, `202` + `operationId`),
  `POST /v1/operations/{id}/confirm` только по `ODATA_REST_CONFIRM_TOKEN` (иначе `403`), `Idempotency-Key`,
  lines, действия через инструменты (`copy`, `create-based-on`, `link-invoice`, `set-basis`…), сценарии,
  `onec.request`/`onec.schema` (confirm через шлюз запрещён).
