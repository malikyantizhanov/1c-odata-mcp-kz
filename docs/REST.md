# REST API `/v1` над 1c-odata-mcp-kz — контракт и журнал внедрения

Рабочий документ ветки `feat/rest-api-v1`. Источники: план `PLAN.md` (§2–§16), решения владельца `DECISIONS.md`
(обязательны и важнее плана), инвентаризация прода `inventory.md`. Здесь — что реально сделано в коде, переменные
окружения, отклонения от плана и контракт для rag-buh.

Статус: **этапы 0–1** (наблюдаемость и исправления текущего MCP, без REST). REST-сервер (`/v1/*`) ещё не поднят:
это этапы 2–4.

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
/v1/e-docs/{e-invoices|service-acts|snt|…}            DECISIONS #4
/v1/payroll/{resource}
/v1/workflows/{workflow}
```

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

## 8. Что осталось

- Этап 1 (хвост): курсоры и продолжение во всех списках, разбиение периода при таймауте, `ODATA_MAX_RESPONSE_CHARS`,
  дедлайн вызова, лимит параллельности на базу в stdio-режиме, постраничные табличные части, подсказки субсчетов.
- Этап 2: `src/core/*`, registry всех ресурсов В1 (из `resource-names.ts`, `KZ_FLOW`, `$metadata`), OpenAPI 3.1.
- Этапы 3–4: `/v1/*` за `ODATA_REST_ENABLED`, запись с `/v1/operations/{id}/confirm` только по
  `ODATA_REST_CONFIRM_TOKEN`, `postedPolicy=repost`, `onec.request`/`onec.schema` (confirm через шлюз запрещён).
