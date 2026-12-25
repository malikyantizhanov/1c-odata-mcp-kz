# REST API `/v1` над 1c-odata-mcp-kz — контракт и журнал внедрения

Рабочий документ ветки `feat/rest-api-v1`. Источники: план `PLAN.md` (§2–§16), решения владельца `DECISIONS.md`
(обязательны и важнее плана), инвентаризация прода `inventory.md`. Здесь — что реально сделано в коде, переменные
окружения, отклонения от плана и контракт для rag-buh.

Статус: **этапы 0–4** — наблюдаемость, исправления текущего MCP, общее ядро и реестр ресурсов (`src/core`),
REST `/v1` (`src/rest`) в HTTP-режиме за `ODATA_REST_ENABLED` и MCP-шлюз `onec.request` / `onec.schema`; запись
через REST — предпросмотр (`202`, `operationId`) и `POST /v1/operations/{id}/confirm` только токеном бэкенда
(`src/core/operations.ts`). Этап 5 — вне репозитория (rag-buh, контракт — раздел 7). Этап 6 — ресурсы второй волны
были в индексе как `planned` / `published:false` (с этапа 2); с волны 2 (PR 6–8) читаются все, уровень A и пишется.

**Волна 2** (план `PLAN2.md`, решения `DECISIONS2.md`; ветка `feat/rest-api-v1-wave2`) — **сделана (PR 1–9)**: журнал
операций REST на диске, якоря кодов ошибок (раздел 9) и стенд живых проверок `src/scripts/live-rest.ts` (PR 1),
построчная правка `/lines` (PR 2), сценарии `/v1/workflows/*` через проверенные MCP-инструменты (PR 3–5), вторая волна
ресурсов — чтение всех 71, запись уровня A (PR 6–8), вложения `POST …/attachments` (PR 9); итог — раздел 5, «Итог
волны 2». PR 10 и PR 11 плана не делаются (DECISIONS2 #12).

---

## Подготовка перед записью

Вызовите `POST /v1/prepare` или `onec.prepare` с тем же телом. Подготовка только читает базу, не создаёт операцию и не выдаёт разрешение на запись.

```json
{
  "target": "invoice",
  "action": "create",
  "date": "2026-12-18",
  "draft": {
    "buyer": "ТОО Пример",
    "lines": [{ "name": "Аудит", "quantity": 1, "price": 250000 }]
  },
  "limit": 7
}
```

- В `target` принимаются имя ресурса, сценарий, русское название или имя объекта базы. Старое имя параметра — `documentType`. Для `patch`, `post`, `unpost`, `delete`, `copy` передайте `id` или номер документа. Приоритет организации — параметр запроса, черновик, затем `X-Organization`.
- При `ask_user` показывайте `questions[].text` и `options`. В `candidates` возвращается до `limit` вариантов на поле (1–10). Словарь `known` позволяет заменить ссылки названиями в карточке. Для `create_missing` согласуйте создание недостающих объектов и повторите подготовку.
- При `write_preview` передайте `writeWith.rest` в `onec.request`. Валидация при предпросмотре остаётся обязательной. Подтверждение операции доступно бэкенду после согласия пользователя. Для расширений базы вне реестра доступны подсказки по метаданным без выдачи прав записи.
- Для сообщений бухгалтеру используйте `userMessage` из ответа `application/problem+json`. Машинные поля `code`, `detail`, `field` и `type` остаются для диагностики.

Для отчёта об уплаченных налогах используйте `GET /v1/reports/taxes-paid?from=2026-01-01&to=2026-12-31`. Организацию можно указать в `organization`. Отчёт суммирует проведённые исходящие платежи вида «Перечисление налога» за включительный период по дате документа. Платежи с пометкой удаления и явным признаком отсутствия оплаты исключены. Разбивка — по КБК или виду налога.

Актуальные сценарии и действия перечислены в `GET /v1/openapi.json`. В путях действий ссылка на объект и вид документа определяются адресом запроса. Например, для копирования передайте `POST /v1/documents/sales/{id}/actions/copy` с датой копии. Схемы комплектации доступны отдельно по `GET /v1/schema/documents/kitting` и `GET /v1/schema/workflows/kitting`.

### Реквизиты документа, варианты и TOON

Отправьте известные значения в первом запросе. Подходят точные ссылки, БИН и названия. В ответе коннектор указывает путь каждого поля в запросе подготовки и отдельно возвращает команду для предпросмотра. В OData уходят только разрешённые чтения. Ответ зависит от конфигурации выбранного подключения.

```http
POST /v1/prepare
Content-Type: application/json
Accept: text/toon, application/json;q=0.9

{
  "target": "purchases",
  "action": "create",
  "organization": "ТОО Пример",
  "date": "2026-11-30",
  "draft": {
    "supplier": "ТОО Поставщик",
    "currency": "KZT",
    "ВидОперации": "Услуги",
    "services": [
      {"name": "Обслуживание оборудования", "quantity": "1,25", "price": "10500,50"}
    ]
  }
}
```

| Поле ответа | Как использовать |
|---|---|
| `fieldGuide.header` и `fieldGuide.tables[].columns` | Выберите доступный путь `path`. Вместо `*` передайте индекс строки с нуля. В `kind` указан тип ввода, в `edm` тип 1С, если он применим. Проверяйте `target`, `dependsOn`, `required` и `allowedValues`. |
| `fieldValues` | Сверьте значения и подписи. `display` предназначен для чтения. Для записи берите аргументы из проверенной команды. |
| `fieldOptions` | Предлагайте варианты только для указанного пути. Источники включают схему, проверенный справочник и историю. При нескольких подходящих вариантах уточните выбор. |
| `validationIssues` | Исправьте поля по их путям, сохраните остальные значения и повторите подготовку. При ошибке команда не возвращается. |
| `similarPayments`, `similarDocuments` | Сравните ранее оформленные документы. Учитывайте статус, ограничения и полноту поиска в `paymentHistory` или `documentHistory`. |
| `relatedDrafts` | Непроведённые счета для сверки, когда проведённых совпадений нет. Автоперенос реквизитов исключён. |
| `basisDocuments`, `basisCheck` | Сведения по подтверждённым ссылкам на основание. За вызов проверяется до трёх ссылок. Сумма НДС подтверждена только при `vatComplete=true`. Факт оплаты проверяется отдельно. |
| `linkedPayments`, `linkedPaymentCheck` | Существующие платёжные документы с точной связью со счётом. Проверьте статус и распределение. При `needsChoice=true` сначала уточните, нужен ли ещё один документ. |

Один и тот же параметр может находиться в шапке, строках или в обоих местах. Например, если договор доступен только в расшифровке платежа, поле `draft.contract` можно использовать для единственной строки на полную сумму. При распределении укажите договор и сумму в каждой строке `draft.tables.РасшифровкаПлатежа`. Для счёта-основания используйте `draft.basis` с проверенным идентификатором.

Для продажи с явно выбранным видом операции используйте ресурс `sales`, поля `draft.fields.ВидОперации` и `draft.tables`. Для смешанного счёта передайте `goods` и `services` либо единый список `lines` с типом каждой позиции. В счёте поставщика услугу без позиции справочника можно указать через `content` и `kind=services`.

В 1С целая по значению сумма может иметь тип `Edm.Double`. Сохраняйте дробную часть при расчёте. Поле кратности типа `Edm.Int64` требует целого значения. Передавайте коды вида `"015"` как текст. При наличии в публикации ограничений точности, масштаба и длины коннектор проверит их для соответствующего реквизита.

При полном чтении одного документа по ссылке или единственному точному номеру доступны `editableFields` и `editRules`, если разрешена правка. Для замены таблицы сначала прочитайте все её строки. Внешний ответ `GET` и `POST /v1/prepare` допускает выбор `text/toon`. По умолчанию возвращается JSON. Если коннектор не может восстановить данные из TOON без потерь, он возвращает JSON даже при запросе TOON. У ответа подготовки в TOON заголовок `X-OneC-Json-Sha256` содержит контрольную сумму исходного JSON в UTF-8. Ошибки HTTP сохраняют тип `application/problem+json`.

У быстрых сценариев счёта и реализации в каждой строке можно передать `vatRate` и `vatRateRef`. Если две записи имеют одинаковый процент, список предложит проверенные ссылки с кодами. При полном ответе за предшествующие 370 дней нужны минимум две разные проведённые реализации той же позиции в той же организации, у того же контрагента и в той же валюте. Только согласованный результат позволяет предложить одну запись автоматически. Расхождение, пропуск ставки или усечение выборки требуют уточнения. При подтверждении проверяется связь между самой ставкой и процентом.

У акта сверки `date` задаёт дату акта. Период сверки остаётся в `from` и `to`. При начислении зарплаты `period` задаёт месяц расчёта, а документ получит дату последнего дня этого месяца. При конфликте календарных параметров повторите подготовку с согласованными значениями.

### Повторная проверка схемы без доступа к базе

После сборки передайте локальные XML-файлы с ответом 1С на запрос `$metadata`. В `resources.txt` перечислите по одному имени ресурса в строке, например `sales` или `purchases`. Без списка проверяются известные опубликованные ресурсы документов. Утилита выводит отчёт JSON в стандартный поток вывода и завершается с ненулевым кодом при ошибке.

```sh
npm run build
node scripts/check-prepare.mjs --resources=resources.txt base-1.xml base-2.xml > report.json
```

Утилита намеренно передаёт защищённое системное поле для остановки подготовки до запросов к данным. Она проверяет типы полей, вид операции, состав таблиц и отсутствие команды при запрещённом вводе. Для оценки правильности бухгалтерского решения отдельно проверьте подготовленный документ по первичке и учётным данным.

### Похожие банковские платежи

Похожие прошлые документы — отдельный запрос `GET /v1/documents/{resource}/{id}/similar-docs`. Обычное чтение документа их не ищет и отвечает сразу. Для платежей поддерживаются `payment-orders-incoming`, `payment-orders-outgoing`, `bank-receipts` и `bank-payments`.

- Для нескольких документов отправьте массив: `POST /v1/documents/{resource}/similar-docs` с телом `{"ids":["…","…"]}` (до 100) или `GET …/similar-docs?ids=a,b`. В `data` — ответ по каждому id в том же порядке: ссылки на образцы и причины сходства. Сами образцы — в `examples`, каждый один раз. Общие оговорки — в `notes`. Нет документа — `error` у этого элемента, остальные отвечают.
- Запросы к 1С общие для всего массива: источники, прошлые документы, строки каждой таблицы и названия читаются одним запросом на пачку. Условия соединены через `or` деревом: плоскую цепочку длиннее ~75 условий 1С отклоняет, `$batch` и `in (…)` она не поддерживает.
- Запрашивайте `similar-docs`, только когда нужен образец заполнения. Параметров нет. Для вида без правил сравнения ответ — `404 not_supported`.
- При `POST /v1/prepare` для создания поступления, если строки и основание не переданы, ответ содержит `incomingEsf`: входящие ЭСФ этого поставщика за 92 дня, по которым поступления ещё нет (`items` — ссылка, номер, дата, дата оборота, сумма, статус). `complete=false` означает, что ЭСФ больше 50. Помеченные на удаление не включаются.
- При `POST /v1/prepare` для создания, правки и копирования платёжных документов поиск использует уже известные проверенные реквизиты. Для создания нужны организация, свой банковский счёт, валюта, дата и признаки сходства. Если их недостаточно, ответ поясняет, чего не хватает.
- Формат GET и подготовки можно выбрать заголовком `Accept: text/toon`. В агенте представление для модели строится отдельно от структурированного результата. Вложенные данные и типы проверяются обратным декодированием.

| Поле ответа | Как использовать |
|---|---|
| `sourcePayment` | Текущий проверенный платёж до изменений. В шапке хранятся отдельные значения назначения, комментария и КНП. Доступно до 12 строк расшифровки с номерами, суммами и ссылками. `lineCount` и `partial` показывают, нужно ли дочитать таблицу. У нового документа источника нет |
| `similarPayments` | До десяти самых похожих документов по убыванию сходства, со ссылками, датами, суммами, назначением, КНП, КБК, счетами БУ и НУ, договором, статьёй ДДС и доступными субконто |
| `similarity` в примере | Сходство в процентах: 100 — совпало всё, что совпало бы у точного двойника. Показываются образцы не ниже 60 % и не дальше 20 пунктов от лучшего. Близких нет — `none`, в `reason` сходство ближайшего |
| `matchReasons`, `differences` в примере | Почему документы сопоставимы и что у них различается |
| `ledgerSources`, `ledgerExplanation` в примере | Положение каждого счёта, если в документе несколько счетов. В таком случае единственный `ledgerCode` может быть пустым |
| `unverifiedFields` в примере | Ссылки, для которых не подтверждено отображаемое значение. Не подставляйте их автоматически |
| `paymentHistory.status` | `found` — найдены примеры, `none` — в проверенной выборке совпадений нет, `insufficient_context` — недостаточно доказательств, `unavailable` — чтение не удалось |
| `paymentHistory.scope` | Период, виды документов и число проверенных кандидатов. `limited` означает, что выборка ограничена. `rejectedInconsistentAmounts` показывает число отброшенных примеров с несогласованной суммой |
| `paymentHistory.needsChoice` | Перед применением способа учёта нужно разобраться с указанной неопределённостью. Покажите варианты бухгалтеру, если он ещё не указал решение |

При чтении `GET /v1/documents/{resource}/{id}/lines/{table}` данные строки лежат в `data`. Состояние документа возвращается отдельно в `parentDocument` из того же запроса. Для сверки строк требуются совпадающие ссылки на документ и `deleted=false`. Если статус неизвестен, `deleted` равен `null`. Без подтверждённой ссылки блок отсутствует. Прямое чтение для проверки пометки остаётся доступным.

`linkedPaymentCheck.settlementVerified=false` означает, что проверены только ссылки на счёт. Для утверждения о движении денег или полном погашении нужны отдельные подтверждения.

В подготовке банковской копии `action=copy` сумма из `draft.amount` соответствует `draft.fields.СуммаДокумента`. Для правки строки `draft.lines[].amount` соответствует `fields.СуммаПлатежа`. Используется номер строки исходного документа, даже если он отличается от позиции в массиве. Номер можно опустить только для одной правки суммы в единственной строке. Неоднозначная разбивка и конфликтующие значения возвращают вопрос без `writeWith`. Проверка окончательных сумм, НДС, курса и распределения выполняется при предпросмотре. Предыдущие платежи и снимок источника не входят в команду записи.

Коннектор проверяет организацию, свой банковский счёт, валюту, направление, дату, проведение и пометку удаления. Окно поиска — 370 дней, до 100 последних кандидатов за один запрос. Если основной вид не дал результата и есть достаточно сильные признаки, возможен один дополнительный запрос по парному виду документа того же направления. Имена и коды ссылок читаются группами по справочникам и планам счетов. Из недоступной или ограниченной истории нельзя делать вывод, что таких платежей в базе никогда не было.

Все суммы в `similarPayments` относятся к прошлым операциям. Не суммируйте их с исходной выдачей. Сведения о счетах взяты из документов. Проводки проверяются по регистру отдельно. История не является командой записи, не входит в `writeWith` и не даёт нового согласия на исполнение. Первый попавшийся платёж не используется как образец автоматически.

### Отбор действующих документов

Обычный поиск подходящих платежей использует условие `DeletionMark eq false` в 1С и повторно сверяет состояние полученных документов. Похожие операции должны быть также проведены. Для проверки возможного дубля важен и действующий черновик. Удаление не отменяет историю ранее отправленной команды, поэтому при сверке пакета состояние удалённой записи учитывается отдельно, без подстановки её реквизитов.

Если статус неизвестен или один идентификатор пришёл одновременно как действующий и помеченный, не используйте этот документ в качестве образца. При прямом чтении по известной ссылке статус удаления виден для диагностики. Отдельные запросы `deleted=only` и `deleted=include` оставлены для явной проверки. Они не разрешают брать помеченный документ для копии.

### Связанные оплаты по счёту

При создании платежа с проверенной ссылкой на счёт `POST /v1/prepare` возвращает `linkedPayments` и `linkedPaymentCheck`. Эти данные отображаются отдельно от похожих примеров. Поиск идёт по организации и контрагенту в платёжных поручениях и ордерах соответствующего направления. Для каждого вида проверяются до 120 последних документов. При неполном охвате смотрите `linkedPaymentCheck.complete`.

Связь подтверждается типом и ссылкой в шапке или точным идентификатором счёта в расшифровке. Совпадения сумм недостаточно. Одна ссылка может относиться к частичной оплате. В выдаче есть номер, дата, сумма, признак проведения, причина сопоставления и доступная сумма связанных строк. Проверка также работает, когда собственный банковский счёт нового платежа ещё не выбран.

Если найдена оплата, сначала покажите её бухгалтеру и уточните, нужна ли ещё одна. Только после его явного решения повторите подготовку с `draft.prepareAnotherPayment=true`. Это даёт доступ к обычному предпросмотру. Отдельное согласование записи сохраняется. При `unverified_basis` нужно уточнить само основание.

## 1. Контракт (целевой, §3–§8 плана + DECISIONS)

- Только внутренняя сеть, тот же процесс и та же аутентификация, что `/mcp` в HTTP-режиме (`src/http.ts`,
  `MCP_HTTP_TOKEN`). Включается переменной `ODATA_REST_ENABLED=true` (этап 3). Нового публичного доступа нет.
- Версия в пути (`/v1`), OpenAPI 3.1 из registry, ломающие изменения — только в `/v2` (DECISIONS #8).
- Ответ: общие поля на английском (`id, number, date, organization, counterparty, contract, amount, currency, vat,
  posted, deleted`), остальное — реквизиты 1С в `attributes` (DECISIONS #5). На входе — английские имена и
  русские/1С-синонимы; что применено — в `appliedFilters` и `warnings`.
- HTTP по умолчанию возвращает JSON. Для успешного чтения `GET /v1/...` выберите `Accept: text/toon`. Приоритеты
  из `Accept` и `q=0` учитываются. Если точное обратное декодирование не удалось, возвращается полный JSON.
  Выбирайте декодер по `Content-Type`. Формат зависит от `Accept` (`Vary: Accept`). Запросы записи и их журнал,
  ошибки, загрузка файлов и `/v1/openapi.json` сохраняют свои форматы.
- Ошибки — `application/problem+json` с `code` (см. §5 плана). В MCP тот же формат лежит в
  `structuredContent.error` (этап 1, см. ниже).
- Пустой список — `200` и `[]`. Неизвестный фильтр — `422 unknown_filter`. Правка проведённого — `409 document_posted`,
  если не `postedPolicy=repost` (одна операция, одно согласие, предпросмотр показывает 3 шага — DECISIONS #6).
- DELETE — только пометка на удаление. Физического удаления нет.
- Запись (этап 4): любой мутирующий запрос даёт предпросмотр (`202`, `operationId`), в 1С ничего не пишет.
  `POST /v1/operations/{id}/confirm` (без тела) — только с токеном бэкенда `ODATA_REST_CONFIRM_TOKEN` (заголовок
  `X-Confirm-Token`, сравнение в постоянное время, токен не логируется). Токен не задан — confirm через REST отдаёт
  `403 confirm_disabled`, запись идёт через MCP-инструменты. Агент (MCP-шлюз `onec.request`) подтвердить запись не
  может никогда (DECISIONS #3). Права записи — как у MCP-инструментов: `READ_ONLY`, `writable` базы, белый список
  `ODATA_HTTP_WRITE_TOOLS` в командном режиме.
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
| payroll | employees, positions, accrual-types, deduction-types, reflection-methods, planned-accruals, hirings, transfers, dismissals, business-trips, accruals³, deductions³, social-tax-calculations³, payroll-postings³, payout-statements, pension-transfers, social-transfers, single-payment-transfers, fund-transfers¹ |
| workflows | quick-invoice, quick-sale, reconciliation, services-receipt, import-receipt, kitting-edvs, payroll, supplier-invoice |
| operations | `/v1/operations` (+ confirm — только токен бэкенда, cancel) |
| system | health, capabilities, databases, publication, kz-guide |

¹ DECISIONS #10: на проде 100 % ошибок «не опубликовано» — ресурс в API, без публикации — `424 not_published`.
² DECISIONS #11: чтение и предпросмотр создания; подтверждение — `403 write_disabled`, вместо — manual-entries.
³ Расчётные части (Начисления, ИсчисленныйИПН, СН/СО, ОтражениеВУчете): суммы пишет только 1С; `calculate` —
onec-calc в rag-buh (DECISIONS #1), коннектор его не вызывает.

Вторая волна, уровень A (PLAN2 PR 6–7, DECISIONS2 #7) — читается и пишется как первая волна (`wave: 1`):

| Группа | Ресурсы уровня A |
|---|---|
| catalogs | securities, countries, customs-numbers, packages, item-gsvs, intangible-assets |
| documents | goods-transfers, goods-surplus, inventory-counts, supplier-returns, additional-costs, fixed-asset-acceptance, fixed-asset-disposal, intangible-receipts, intangible-acceptance, price-settings |

Вторая волна, уровень B (PLAN2 PR 8). Документы, которые заполняет бухгалтер (строки `documents` и `payroll` без
пометки ⁵), пишутся как все остальные: черновик, правка, проведение отдельным согласием, пометка на удаление.
Карточки, которые ведёт бухгалтер (activity-kinds, biological-assets, construction-objects, deferred-income,
storage-places, other-payment-kinds, ipn-deductions, а из первой волны — employees, positions, reflection-methods,
units), — `PATCH` и `DELETE`; создаёт их свой инструмент. Классификаторы, расчёты 1С⁵, ЭДВС и регистры — только чтение
(`405` с причиной). Правило проверяет `test/core-registry.test.ts`: всё, что умеет `write.document.create_document`
(`KZ_FLOW`), пишется и через REST.

| Группа | Ресурсы уровня B |
|---|---|
| catalogs | activity-kinds, biological-assets, construction-objects, virtual-warehouses, tax-accounting-kinds, contact-info-kinds, origin-sources, excise-rates, deferred-income, cash-movements, storage-places |
| documents | processing-services-sales, nonresident-vat, routine-operations⁵, tax-reporting-entries |
| e-docs | virtual-warehouse-docs (создание ЭДВС комплектации — `/v1/workflows/kitting-edvs`) |
| registers/information | item-accounts, item-gsvs-details |
| registers/accumulation | stock, stock-by-organization, virtual-stock, vat, vat-refundable, employee-settlements, ipn, opv, opvr, oppv, so, vosms, oosms, ep, ep-income |
| payroll | payroll-opening-balances, planned-deductions-input, planned-accruals-input, salary-returns, one-time-deductions, ipn-opv-tax-deductions⁵, salary-deposits, writs, writ-transfers, ipn-deduction-applications, ipn-deduction-requests, ipn-deduction-terminations, other-payment-statements, other-payment-returns, other-payments, single-payment-calculations⁵, penalty-calculations⁵, single-payment-refunds, pension-refunds, social-refunds, other-payment-kinds, ipn-deductions |

⁵ Расчёты 1С — только чтение навсегда (DECISIONS #1): «Только чтение: расчёт 1С».

В индексе `planned` больше нет. Ресурсы со 100 % ошибок (vat-receipt-kinds, budget-payment-kinds,
commission-sales-reports, fund-transfers) и любой неопубликованный объект — `424 not_published` с подсказкой
(DECISIONS #10).

## 3. Переменные окружения

| Переменная | По умолчанию | Этап | Смысл |
|---|---|---|---|
| `ODATA_TOOL_LOG` | `on` | 0 | `off` — выключить журнал вызовов инструментов |
| `ODATA_TOOL_LOG_ARGS` | `sanitized` | 0 | Аргументы в журнале: `sanitized` — значения без секретов, обрезанные; `keys` — только имена; `off` — ничего (хеш пишется всегда) |
| `ODATA_REST_ENABLED` | `false` | 3 | `true`/`1`/`yes`/`on` — поднять `/v1/*` в HTTP-режиме (`src/http.ts`, только там, где уже работает `/mcp`, за тем же `MCP_HTTP_TOKEN`). Выключен — `/v1` отдаёт 404, как любой неизвестный путь. В stdio-режиме REST по HTTP нет — только шлюз `onec.request` |
| `ODATA_REST_CONFIRM_TOKEN` | — | 3 (правило), 4 (операции) | Токен бэкенда для `POST /v1/operations/{id}/confirm` в заголовке `X-Confirm-Token` (сравнение в постоянное время, не логируется). Не короче 24 символов и не равен `MCP_HTTP_TOKEN` — иначе коннектор не стартует. Не задан — confirm `403 confirm_disabled`; через шлюз `onec.request` — `403` всегда |
| `ODATA_REST_PREVIEW_TTL_MINUTES` | `30` | 4 | Срок жизни предпросмотра записи REST (1–10080 мин; иное значение — 30). Истёк — confirm `410 operation_expired` |
| `ODATA_REST_OPERATIONS_STORE` | `file` (HTTP) | В2 PR 1 | Журнал операций записи REST: `file` — на диске (переживает перезапуск), `memory` — в памяти процесса (откат). Иное значение — ошибка старта. В stdio — всегда память (confirm там невозможен) |
| `ODATA_REST_OPERATIONS_DIR` | `<родитель ODATA_WRITE_JOURNAL_DIR>/rest-operations` (Docker: `/data/rest-operations`) | В2 PR 1 | Каталог журнала (0700, файлы 0600). Недоступен на запись: при `ODATA_REST_CONFIRM_TOKEN` или явном `file` — коннектор не стартует; иначе — предупреждение в лог и память (DECISIONS2 #9) |
| `ODATA_REST_OPERATIONS_RETAIN_HOURS` | `168` | В2 PR 1 | Сколько хранится завершённая операция (1–8760 ч; иное — ошибка старта). Повторный confirm в этот срок отдаёт сохранённый ответ. Неопределённый исход — год, нечитаемые записи — не удаляются (DECISIONS2 #2) |
| `ODATA_REST_MAX_UPLOAD_BYTES` | `10000000` | В2 PR 9 | Потолок файла вложения `POST …/{id}/attachments`, байт (1–10 000 000: 10 МБ — DECISIONS2 #3, можно только уменьшить; иное — ошибка старта). Тело этого маршрута — до потолка в base64 + 64 КБ, остальных — 1 МБ. Больше — `413 payload_too_large` |
| `ODATA_HTTP_WRITE_TOOLS` | — (пусто) | (было) / 4 | Белый список пишущих MCP-инструментов командного режима; с этапа 4 действует и на REST-запись: операция разрешена, если в списке есть хоть один равнозначный ей инструмент (таблица в разделе 5, этап 4). Пусто — запись через REST невозможна (`write_not_allowed`), предпросмотр показывает причину |
| `ODATA_MAX_RESPONSE_CHARS` | `200000` | 3 | Потолок данных одного ответа списка REST (символов JSON): страница режется по размеру, остаток — `page.nextCursor`, предупреждение `response_truncated` |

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
- объекта нет в реестре, но он опубликован (`Document_ОплатаОтПокупателяПлатежнойКартой`, `Catalog_СтраныМира`, объекты
  доработанных конфигураций) — читается по имени 1С: `/v1/documents/Document_…`, `/v1/catalogs/Catalog_…`,
  `/v1/registers/information/InformationRegister_…`, `/v1/registers/accumulation/AccumulationRegister_…`; отборы,
  сортировка и поля — общие для своего вида; записи нет. Не опубликован — `404 resource_unknown` с похожими.
- раздел узнан точно, но лежит в другой группе (`/v1/documents/snt`, `/v1/catalogs/Catalog_СотрудникиОрганизаций`,
  `/v1/sales`) — чтение исполняется по правильному пути с `autocorrected`; на записи и для отчётов — `404 resource_unknown` с
  `suggestion`.
- Параметр-документ никогда не превращается в справочник.

**Ссылки в `attributes`.** Реквизиты именем 1С остаются как в базе (`ФизЛицо_Key: "<id>"`), рядом — `attributeRefs`:
`{"ФизЛицо_Key": {"id": "…", "name": "…", "type": "catalogs/individuals", "onecType": "Catalog_ФизическиеЛица"}}`. По `type`
видно, в каком разделе открывать карточку.

**Контрагент, которого нет в базе.** Отбор по БИН/ИИН без карточки — `200`, пустой список, предупреждение
`counterparty_not_found`: документов с ним быть не может. Отбор по названию без совпадений — `422 ref_not_found` с похожими
карточками в `candidates`: написание могло отличаться.

**Длинный адрес.** Площадки ограничивают длину адреса по-разному (от 4 КБ) и отвечают `414` или `420`. Коннектор делит список
ссылок, а широкий набор полей читает целиком и сокращает сам; предел запоминается для подключения. Если поделить нечего —
`422 onec_rejected` с просьбой сократить поля или список значений.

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
| `engine.ts` | `listResource` (компактный `$select`, табличные части — только по `expand=tables|Имя`, строки целиком и с `rowNames`; 200 и `[]`; курсор; `appliedFilters`; отборы по перечислениям 1С и составным полям — на коннекторе), `getResourceItem` (шапка + `tableLinks`; `expand=tables|Имя` — строки, до 100; `fields`; ETag `W/"DataVersion"`; 404 с подсказкой, где найден id; счёт — по коду), `prepareCreate / prepareUpdate (replace|patch) / prepareDelete / prepareAction` → `WritePlan` (предпросмотр: payload 1С, шаги, `basisVersion`, `writable`, заметки), `executePlan` (через `client.create/patch/action` — внутри операции записи работает журнал и идемпотентность), `setDeletionMark`. |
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

### Этап 3 — REST только чтение (`src/rest`) и MCP-шлюз

**Где и как включается.** `src/http.ts`: при `ODATA_REST_ENABLED=true` запросы `/v1` и `/v1/*` идут в
`src/rest/http.ts` — после той же проверки `Authorization: Bearer <MCP_HTTP_TOKEN>`, что у `/mcp` (без ключа — `401`
problem+json и `WWW-Authenticate: Bearer`). База — `X-OneC-Connection` (тот же разбор и пул `src/http/pool.ts`: лимит
параллельности на подключение и общий — как у `/mcp`); без заголовка доступны только `/v1`, `/v1/{group}`,
`/v1/schema/*`, `/v1/resolve`, `/v1/openapi.json`, данные — `400`. Организация — `X-Organization` (или
`X-OneC-Organization`). Лог — строка `rest request` (метод, путь, статус, мс, имя базы, traceId); заголовки и query
не логируются. Тело запроса на этапе 3 не читается.

**Маршрутизатор** (`src/rest/router.ts`, `dispatch()`): не зависит от транспорта — его зовут HTTP и шлюз MCP.

| Запрос | Ответ |
|---|---|
| `GET /v1` | индекс групп (`apiIndex`) |
| `GET /v1/{group}`, `GET /v1/registers` | ресурсы группы: `published`/`status` (`published`, `not_published`, `planned`, `service`) для этой базы, `wave`, `prodUsage` |
| `GET /v1/documents?…` | поиск сразу по всем видам документов (`src/core/document-search.ts`, ниже) |
| `GET /v1/schema/{resource}` | поля этой базы (`$metadata`), фильтры с `applicable`, сортировки, действия, печатные формы; ресурс — имя, путь, имя 1С, алиас, русское название |
| `GET /v1/resolve?name=` | `{resource, path, onecName, match}`; не найдено — `404` с кандидатами |
| `GET /v1/openapi.json` | OpenAPI 3.1 из реестра (`src/rest/openapi.ts`; снимок — `docs/openapi.json`, `npm run openapi`) |
| `GET /v1/{group}/{resource}` | список ресурса В1 (справочники, документы, регистры сведений, план счетов, e-docs, кадры) — конверт ниже |
| `GET /v1/{group}/{resource}/{id}` | объект: шапка, ссылки `tableLinks`, `fields`, `expand`; `ETag: W/"DataVersion"`; план счетов — и по коду (`/accounts/1210`) |
| `GET …/{id}/lines[/{table}]` | табличные части; строки постранично (`limit` ≤ 500, `cursor`) |
| `GET …/{id}/entries` · `/movements` · `/history` | проводки, движения, история документа — MCP-инструменты `read.accounting.get_document_postings`, `read.document.get_document_movements`, `read.audit.get_document_history` с EntitySet ресурса |
| `POST …/{resource}/similar-docs` | то же для массива `ids` (до 100) одним набором запросов к 1С; только чтение |
| `GET …/{id}/similar-docs` | похожие прошлые документы (`similarPayments`/`similarDocuments` и охват поиска); обычное чтение их не возвращает |
| `GET …/{id}/attachments[/{fileId}]` | вложения (`read.files.*`); файл — двоичный ответ (прикрепить — `POST …/attachments`, волна 2 PR 9) |
| `GET …/{id}/print/{form}` | PDF печатной формы (`invoice`, `invoice-waybill`, `service-act`, `tax-invoice`, `reconciliation`, `power-of-attorney`) |
| `GET /v1/catalogs/counterparties/{id}/contact-info` | контактная информация (регистр, пусто — `[]`) |
| `GET /v1/accounting/entries?document=…` / `?account=&from=&to=` | проводки документа (вид — по GUID среди частых документов или `documentType`; `account`/`debitAccount`/`creditAccount` — отбор внутри проводок, явно в `filtered`) / карточка счёта |
| `GET /v1/reports/{report}`, `GET /v1/system/{name}` | отчёт или системный ресурс: параметры → аргументы MCP-инструмента (`arg` в реестре), ответ инструмента — в `data` |
| `POST /v1/operations/{id}/confirm` | шлюз — `403 forbidden_scope`; токен не задан — `403 confirm_disabled`; неверный `X-Confirm-Token` — `403 forbidden_scope`; верный — `501` (операции — этап 4) |
| прочие `POST/PUT/PATCH/DELETE` | ресурс «только чтение» (отчёты, регистры, проводки, план счетов, справочники-классификаторы) — `405` + `Allow` (+ `useEndpoint`); записываемый — `501 not_implemented` с `useTool` (MCP-инструмент записи); `calculate` — `501 external_action` |

**Конверт списка** (план §4; итоги — первыми):

```json
{"totals": {"count": 2, "byCurrency": [{"currency": {"id": "…", "name": "KZT"}, "amount": 3000, "count": 2}], "complete": true},
 "page": {"limit": 50, "hasMore": false, "complete": true},
 "resource": "sales", "path": "/v1/documents/sales",
 "appliedFilters": {"posted": "any", "deleted": "exclude", "organization": {"id": "…", "name": "…", "source": "header"}},
 "sort": "-date,-number,id", "asOf": "2026-12-16T…Z",
 "warnings": [{"code": "autocorrected", "param": "counterpartyRef", "from": "counterpartyRef", "to": "counterparty"}],
 "traceId": "…",
 "data": [{"id": "…", "number": "…", "date": "…", "posted": true, "amount": 1000,
           "counterparty": {"id": "…", "name": "ТОО …", "type": "catalogs/counterparties"}, "attributes": {…}}]}
```

- `totals` — у документов по всему отбору (`count`, `posted` и `drafts` — сколько проведено и сколько черновиков, суммы по валютам в тиынах без float-дрейфа). Отбор уместился в
  страницу — считается по ней без второго запроса; иначе отдельный проход только с полями суммы и валюты до 5 000
  строк; больше — `totals: {complete: false}` и `totals_incomplete`, выдуманных сумм нет. `totals=false` — не считать.
- `page.complete=false` и `nextCursor` — при продолжении; пусто — `data: []` и `complete: true` (200, не 404).
- Размер — по `ODATA_MAX_RESPONSE_CHARS`: лишние строки не теряются, продолжение начинается с первой неотданной
  (позиции строк в выборке 1С запоминаются, поэтому и при отборах на коннекторе ничего не пропадает).
- Ссылки — `{id, name, type}`: наименования пачками по объекту 1С с кешем на подключение (10 мин).
- Ошибки — `application/problem+json`: `type, status, code, title, detail, field, allowedValues, suggestion,
  useEndpoint, useTool, allow, retryable, traceId`, у ошибок 1С — `onec: {status, message}`; статус по коду (сбой 1С —
  502, недоступна — 503 с `Retry-After`, таймаут — 504, лимит — 429), а не сырой статус ответа 1С. `X-Trace-Id` — в
  каждом ответе.

**Поиск по всем видам документов.** `GET /v1/documents` с отбором читает все опубликованные виды групп `documents`,
`e-docs` и `payroll` одним запросом: `?amount=150000`, `?text=скамья`, `?counterparty=<БИН>&from=2026-12-01`,
`?numberContains=0764`. Без отборов это по-прежнему перечень разделов.

- Отборы — общие для документов и свои отборы видов (`warehouse`, `employee`…), а также `kinds=sales,purchases` и
  `limit` (до 200, по умолчанию 50). Одних `to`, `posted`, `deleted`, `organization`, `currency` мало — `422 missing_fields`.
- `expand=tables` — строки сразу, только у документов из `data` (по запросу к 1С на вид); `sort` — `date` (по умолчанию
  `-date`), `number`, `amount`; `fields` — реквизиты шапки, у кого они есть, в `attributes`.
- `number`, `amount`, `counterparty` и `text` принимают несколько значений через «|» (до 20, слов — до 10): документы с
  любым из них. Так же и в списке одного вида. Поиск читает каждый вид один раз; виды, где в этой базе нет ни одного
  документа, повторный поиск 10 минут не читает (`src/odata/empty-sets.ts`), своя запись в такой вид видна сразу.
- `data` — строки всех видов, новые первыми: `resource`, `id`, `number`, `date`, `amount`, `counterparty`, `comment`,
  `purpose`… `kinds` — где нашлось, с числом и суммой по каждому виду. Общей суммы нет: поступления и списания не
  складываются.
- `checked` — сколько видов проверено. `skipped` — виды, у которых такого отбора нет (суммы у кадрового приказа), они
  **не** проверены. `failed` — виды, которые не прочитались: `page.complete=false`.
- Нашлось больше `limit` или строки не поместились в размер ответа — `page.hasMore=true` и `page.nextCursor`: тот же путь
  с `cursor` отдаёт следующие документы в том же порядке. Место хранится отдельно для каждого вида, поэтому
  дочитываются только виды, где документы ещё остались; `totals` и `failed` переходят с первой страницы.

**Отбор `text`** (`src/core/text-filter.ts`) есть и в списке одного вида. Слово (от трёх букв) ищется в комментарии,
назначении платежа, содержании, наименованиях в строках и в названиях номенклатуры этих строк, как в полном
наименовании карточки. Любое из нескольких слов (до 10) — через «|»: `text=гостиница|отель|hotel` стоит столько же
запросов к 1С, сколько одно слово. `q` без единой цифры понимается так же: в номере документа цифра есть всегда.

**Отчёты** (`src/core/reports.ts`): параметры отчёта — в реестре (`filters` с `arg`: `counterparty` →
`counterpartyRef`, `counterpartyType=sole-proprietor` → `counterpartyKind=ИП`, `month` → `period`, `form` →
`nameContains`…); синоним — с предупреждением, неизвестный — `422 unknown_filter`, обязательный без значения —
`422 invalid_value` (`missing`), всё — до вызова 1С. Организация по умолчанию — `X-Organization`. Отчёты с
продолжением (`trial-balance`, `inventory`, `debtors`, `creditors`) листаются `cursor` поверх `nextOffset`
инструмента. Ошибка инструмента — тот же `code` в problem+json. Инструменты зовутся тем же MCP-сервером в памяти
процесса (`src/rest/tool-caller.ts`: только `read.*`, своя строка журнала вызовов на каждый).

**ОСВ по нескольким счетам.** `account=1010,1030,6010` (до 20) возвращает `data.accounts[]` — блок на каждый счёт.

**Отбор по субконто.** В `trial-balance` и `account-card` параметр `subconto` (также `counterparty`,
`контрагент`, `субконто`) принимает GUID, БИН/ИИН из 12 цифр или название. Например,
`GET /v1/reports/trial-balance?account=1210&counterparty=123456789012`. Справочники определяются по видам
субконто счёта и субсчетов. При нескольких совпадениях ответ `422 ambiguous_reference` содержит варианты
в `allowedValues`, при отсутствии совпадений возвращается `422 not_found`. Выбранная запись видна в
`appliedFilters.subconto` (id, name и доступный bin). Такой отбор автоматически включает `byAnalytics` в ОСВ.
Итоги `totals` охватывают все отобранные строки, независимо от страницы.

**Остаток в карточке счёта.** `account-card` отдаёт `opening` и `closing` — `{side, amount}` по всему отбору на начало и
конец периода, и `closing` у каждого значения в `lastBySubconto`. Остаток читается вторым запросом к 1С; не прочитался —
этих полей нет.

**Месяц зарплаты.** У документов зарплатного месяца (`accruals`, `deductions`, `payout-statements`, перечисления в фонды…)
в списке есть `accrualMonth` (YYYY-MM) и `people` — сотрудники одной строкой. Дата документа бывает позже месяца: отбор
`accrualMonth=2026-08` находит их независимо от даты, а список за `from`/`to` называет документы тех же месяцев с датой
вне отбора в `sameMonths` (`count` и до 20 строк). `employee` отбирает по строкам: id сотрудника или физлица, ФИО.

**Дебиторка и кредиторка** (`src/core/settlements.ts`, правило §11 п.2): `/v1/reports/debtors` — долг 1210 и
авансы полученные 3510 **отдельными блоками** (`includeAdvances`, по умолчанию `true`), `/v1/reports/creditors` —
3310 и авансы выданные 1610. Аванс не уменьшает долг ни в итогах (`totals: {debts, advances}` — без «сальдо после
зачёта»), ни по контрагенту (контрагент с долгом и авансом — в обоих блоках с обеими суммами); сальдо «не в ту
сторону» на счёте долга (кредитовое на 1210) — отдельный список `oppositeBalances`, тоже без сворачивания.

**MCP-шлюз** (`src/tools/rest-gateway.ts`, DECISIONS #2): `onec.request(method, path, query, body, database,
organization)` — тот же `dispatch()`; ответ — `HTTP <статус>` и JSON тела текстом, `structuredContent: {status,
body}`; ошибка — `isError` и `structuredContent.error` (единый формат этапа 1); PDF/файл — ресурсом MCP.
`onec.schema(path)` — индекс, группа или схема ресурса. Канал шлюза — `gateway`: confirm `403` всегда. Имена с точкой
допустимы (как у всех инструментов сервера) — отклонения нет. Инструменты опубликованы и в общем HTTP-режиме (не
`write.*`), аннотация `readOnlyHint: true`; префлайт профиля KZ для них пропускается (маршрутизатор сам отвечает
`424`/`404`; вызываемые им инструменты проходят префлайт). Инструментов стало **105** (56 + 45 + 2 `meta.*` +
2 `onec.*`; с `read.document.prepare_document` — **106**, 57 чтения); README, `package.json`, `manifest.json` и тест `docs-consistency` обновлены, `KZ_WRITE_TOOLS` прежний
(45). `npm run manifest` больше не читает файл баз разработчика (HOME — временный каталог).

**Тесты** (фейковая 1С, без сети): `rest-router.test.ts` (самоописание, конверт и итоги, 422/404/405/424/501,
алиасы в пути, X-Organization, курсор строк, обрезка по размеру без потерь, отчёты → аргументы инструментов,
дебиторка 1210/3510, подресурсы и PDF, confirm), `rest-http.test.ts` (включение, 401, 400, учётка из заголовка,
секреты не в ответе и не в логе, отчёт через инструмент в памяти, confirm-токен, `restOptionsFrom`),
`rest-openapi.test.ts` (файл = реестр, `$ref`, параметры пути, уникальные `operationId`, JSON Schema 2020-12 через
Ajv, покрытие всех ресурсов В1 и их фильтров), `rest-gateway.test.ts` (`onec.request`/`onec.schema`, confirm `403`).

### Этап 4 — REST запись: предпросмотр, операции, подтверждение бэкендом

**Эндпоинты записи** (маршрутизатор `src/rest/router.ts` → операции `src/core/operations.ts` → ядро `prepare*` /
`executePlan` из `src/core/engine.ts`). Любой из них только готовит запись: `202`, тело — операция в статусе
`preview`, заголовок `Location: /v1/operations/{operationId}`. В 1С ничего не пишется.

| Запрос | Что готовит | Ограничения |
|---|---|---|
| `POST /v1/{group}/{resource}` | создание; документ — всегда непроведённый черновик | ресурс с методом `create` в реестре; иначе `405` |
| `PUT /v1/{group}/{resource}/{id}` | замена всех записываемых полей и табличных частей | `If-Match` обязателен (`428`), не хватает полей — `422 missing_fields` |
| `PATCH /v1/{group}/{resource}/{id}` | merge-patch шапки; указанная табличная часть — новый список строк, у документа колонки, не названные в строке, остаются прежними (строка с тем же `LineNumber`, без него — по порядку; очистить — `null`) | `If-Match` необязателен — версия фиксируется в предпросмотре |
| `DELETE /v1/{group}/{resource}/{id}` | только пометка на удаление (`DeletionMark=true`) | уже помечен — `200 already_applied, alreadyMarked:true` без операции; проведённый — `409 document_posted`; папка с живыми элементами — `409 folder_not_empty` |
| `POST …/{id}/actions/post` · `unpost` · `restore` | проведение, отмена проведения, снятие пометки | уже в нужном состоянии — `200 already_applied`; помеченный на удаление не проводится — `409 deletion_marked`; у реализации и поступления 1С вместе с документом проводит (снимает) его счёт-фактуру — `card.notes` и `card.postedTogether` |
| `?postedPolicy=repost` на `PUT`/`PATCH` | одна операция из трёх шагов: unpost → изменение → post (DECISIONS #6) | по умолчанию `reject` — `409 document_posted` с `restSteps` и `alternative` |

Параметры запроса у записи — только `postedPolicy` (у `PUT`/`PATCH`); прочие — `422 unknown_filter`. Тело — JSON-объект
(общие поля по-английски, реквизиты 1С, `tables`); неизвестное поле — `422 unknown_field`; у `DELETE` и действий тело
пустое. Заголовки: `If-Match` (ETag из `GET /{id}`, не совпал — `412 version_mismatch`), `Idempotency-Key`.

**Операции:**

| Запрос | Ответ |
|---|---|
| `GET /v1/operations?status=&limit=` | недавние операции этого подключения, новые первыми (без `payload`) |
| `POST /v1/operations` | предпросмотр списка `{items: [{key?, method?, path, body?, ifMatch?, dependsOn?}]}`, до 100. «@ключ» в теле — GUID элемента выше; `dependsOn` — `operationId` оснований из прежних списков (в теле — их `plannedId`) |
| `POST /v1/operations/confirm` | запись списка `{operations: [operationId…]}`: основания раньше зависимых, по каждому — свой итог |
| `GET /v1/operations/{id}` | операция: карточка, изменения, payload, статус, результат или ошибка |
| `POST /v1/operations/{id}/confirm` | запись (только `X-Confirm-Token` = `ODATA_REST_CONFIRM_TOKEN`; шлюз — `403` всегда; тело — `400`) |
| `POST /v1/operations/{id}/cancel` | отмена предпросмотра (`cancelled`); повтор — `200`; выполненная или `outcome_unknown` — `409 operation_conflict` |

Предпросмотр (`202`):

```json
{"operationId": "op_…", "status": "preview", "createdAt": "…", "expiresAt": "…+30m",
 "method": "PATCH", "path": "/v1/documents/sales/…", "resource": "sales", "kind": "patch", "id": "…",
 "card": {"title": "Реализация товаров и услуг: изменить",
          "steps": [{"n": 1, "op": "unpost", "method": "POST", "path": "…/actions/unpost", "title": "Отменить проведение"},
                    {"n": 2, "op": "patch", …}, {"n": 3, "op": "post", …}],
          "notes": ["Документ проведён: одна операция из трёх шагов … Документ временно будет непроведён."],
          "warnings": [], "repost": true, "temporarilyUnposted": true},
 "changes": [{"field": "Комментарий", "from": "…", "to": "…"}],
 "payload": {"Комментарий": "…"}, "basisVersion": "W/\"…\"", "postedPolicy": "repost",
 "writable": true, "equivalentTools": ["write.document.update_document"],
 "confirm": {"method": "POST", "path": "/v1/operations/op_…/confirm", "header": "X-Confirm-Token", "by": "backend"},
 "cancel": {"method": "POST", "path": "/v1/operations/op_…/cancel"}, "ttlSeconds": 1800}
```

У правки со строками `changes` перечисляет и ячейки: `{table: "Услуги", line: 2, field, from, to, text}`, новые
(`added`) и лишние (`deleted`) строки; у самой части — `{field: "Услуги", table: true, from, to, listed}`, где `listed` —
сколько отличий выписано (нет — их больше 300). `card.summary.known` — названия ссылок `{guid: "имя"}`: при создании —
всех, при правке — прежних и новых значений.
У создания — ещё `plannedId` (Ref_Key, назначенный будущему объекту) и `location`; `payload.Ref_Key = plannedId`.
Документ нового контрагента проверяется до записи контрагента и договора: пока основания из «@ключ» и `dependsOn` не
записаны, чтение их карточек по ссылке отвечает данными этих операций. Подтверждается такой документ только после
оснований и только если они записаны со своим `plannedId`, иначе — `409 precondition_failed` без отправки в 1С.
Запись невозможна (база только для чтения, нет инструмента в белом списке, корректировка долга) — предпросмотр всё
равно есть: `writable: false`, `writeBlocked: {code, reason}` (текст — как у MCP: кто и где включает запись).

**Статусы операции:** `preview` → (`confirm`) `executing` → `applied` | `already_applied` | `applied_with_conflict` |
`incomplete` | `outcome_unknown` | `failed`; `preview` → `cancelled` | `expired`.

**Ответ confirm:** создано — `201` + `Location` объекта, `{operationId, status, outcome: "applied", id, posted:
false, steps, data}`; изменено / действие — `200` (`posted`, `deleted`); `incomplete` — `200`, `posted: false`,
`steps[].status` и `instruction` (повторно не проводим); `applied_with_conflict` — `200` с инструкцией проверить поля;
`outcome_unknown` — `200`, `retryable: true`, инструкция «не создавайте заново, повторите confirm»; отказ (1С
отклонила, `412`, `post_not_applied`) — problem+json со статусом ошибки и `operationId`, `operationStatus: "failed"`.
Повтор confirm завершённой операции ничего не пишет и отдаёт тот же ответ с `replayed: true`; параллельный confirm
ждёт ту же запись.

**Идемпотентность и потерянный ответ (план §6):**
- Создание: `Ref_Key` назначается в предпросмотре (`plannedId`) и уходит в POST. Ответ 1С потерян — клиент OData
  сразу читает объект по этой ссылке (и сверяет реквизиты с командой); не найден — операция `outcome_unknown`.
  Повторный confirm сначала читает объект по `plannedId`: есть — `applied` (`reconciled: true`) без второго POST;
  нет — отправка с той же ссылкой (второй объект с ней 1С не создаст).
- Чтение статуса (`GET /v1/operations/{id}`) у операции `outcome_unknown` само спрашивает 1С: объект по `plannedId`
  (правка — по версии и полям, сценарий — `write.operation.status`) найден — `applied`, `reconciled: true`; через 15 минут
  после записи его нет — `failed`, `not_written` (поздний confirm ничего не отправит); 1С не ответила — исход прежний.
- Правка, пометка, действия: повторный confirm после `outcome_unknown` читает объект: версия не сдвинулась — в 1С
  ничего не дошло, отправка; сдвинулась и поля / `Posted` / `DeletionMark` как в плане — `applied` без повторной
  записи; repost с непроведённым документом — `incomplete` с инструкцией; иначе — `409 operation_conflict`, повторно
  не отправляем.
- `Idempotency-Key`: тот же ключ и тот же запрос — та же операция (`replayed: true`; после confirm — с результатом);
  другой запрос — `422 idempotency_key_reused`. Без ключа тот же запрос (метод, ресурс, id, тело, `If-Match`,
  `postedPolicy`, `X-Organization`, подключение) в течение 10 минут возвращает прежний предпросмотр.
- Версия: `basisVersion` фиксируется в предпросмотре; изменилась к confirm — `412 version_mismatch`, операция `failed`
  (нужен новый предпросмотр).

**Права записи — те же, что у MCP-инструментов** (проверяются в предпросмотре для карточки и заново при каждом
confirm по подключению запроса confirm): `READ_ONLY=true` или `writable: false` у базы — `403 database_read_only`;
профиль не «Бухгалтерия для Казахстана» — `422 unsupported_profile`; в командном режиме — белый список
`ODATA_HTTP_WRITE_TOOLS` (`403 write_not_allowed`). Равнозначные инструменты:

| Операция REST | Достаточно одного из инструментов в `ODATA_HTTP_WRITE_TOOLS` |
|---|---|
| POST документа | `write.document.create_document` или профильный `write.*create*`/`quick*` ресурса |
| POST справочника | профильный `write.*create*` ресурса (`create_counterparty`, `create_nomenclature`, `create_contract`, `create_bank_account`, …); если его нет — `write.entity.update_entity` |
| PUT / PATCH документа | `write.document.update_document` или профильный `update_*`/`set_*` ресурса |
| PUT / PATCH справочника | профильный `update_*` ресурса или `write.entity.update_entity` |
| DELETE, `actions/restore` | `write.entity.mark_for_deletion` |
| `actions/post`, `actions/unpost` | `write.document.post_document` |
| `POST …/{id}/attachments` (волна 2, PR 9) | `write.entity.update_entity` |

Операция привязана к подключению (хеш имени базы, адреса и логина; пароль в операции не хранится): из другого
подключения она не видна (`404 operation_not_found`). Журнал: строка `rest operation` (operationId, ресурс, вид,
статус, попытка, код ошибки, база, traceId) — без тела записи и заголовков.

**Хранилище на этапе 4 — в памяти процесса** (`OperationStore`): предпросмотр живёт `ODATA_REST_PREVIEW_TTL_MINUTES`
(30 мин), завершённая операция — 24 ч, не больше 5 000 операций. Перезапуск коннектора операции стирал (`404
operation_not_found`). **С волны 2 (PR 1) — журнал на диске**, см. раздел 5 «Волна 2, PR 1»: предпросмотр, идущая и
завершённая операция переживают перезапуск.

**Правила предметной области в записи:**
- Документ создаётся непроведённым (`posted` во входе — `422 read_only_field`); проведение — отдельная операция и
  отдельное согласие. Проверка `Posted` после post/unpost (клиент перечитывает документ); 1С ответила 2xx, а `Posted`
  не изменился — `409 post_not_applied`.
- Зарплата: колонки-суммы расчётных частей (Начисления, ИсчисленныйИПН, СН/СО, ОтражениеВУчете) — `422
  calculated_by_1c`; `actions/calculate` — `501 external_action` (onec-calc в rag-buh). API суммы не считает.
- Корректировка долга (DECISIONS #11): `POST /v1/documents/debt-adjustments` — предпросмотр с `writeBlocked:
  write_disabled`, confirm — `403 write_disabled`; PUT/PATCH/DELETE — `405`. Корректировки — через `manual-entries`.
- Зачёт аванса (план §11 п.2): тело `debt-adjustments` / `manual-entries`, похожее на зачёт (вид операции «Зачёт
  аванса…» или строка `СчетДт 3510` / `СчетКт 1210` кодами счетов), без `offsetAdvance: true` — `422
  offset_requires_consent`; с ним — предупреждение `advance_offset` в карточке. Сам API зачёт не делает никогда.
- DELETE — только пометка на удаление; физического удаления в API нет ни в каком виде.

**Не выполняется через REST на этом этапе** (`501 not_implemented` с `useTool` — MCP-инструментом): сценарии
`/v1/workflows/*`, действия-инструменты (`copy`, `create-based-on`, `move`, `create-folder`, `link-invoice`,
`set-basis`, `copy-import-item`, `create-import`, `link-import-receipt`), построчная правка `/lines/{table}[/{n}]`
(сделана в волне 2, PR 2), прикрепление файлов `POST …/attachments` (сделано в волне 2, PR 9), запись проводок `PUT
/manual-entries/{id}/entries` (раздел 8).

**HTTP** (`src/rest/http.ts`): тело читается до места в пуле подключений, до 1 МБ (`413 payload_too_large`), не JSON —
`400`; в лог не пишутся ни тело, ни `If-Match`/`Idempotency-Key`/`X-Confirm-Token`. **Шлюз** `onec.request`:
`body`, `ifMatch`, `idempotencyKey`; запись — только предпросмотр, белый список командного режима тот же. OpenAPI:
операции записи на каждом ресурсе (`202 Operation`), действия — на группу, `/v1/operations/*`; компоненты `Operation`,
`OperationResult`, `WriteBody`, параметры `If-Match`, `Idempotency-Key`, `postedPolicy` (`docs/openapi.json`, 244 пути).

**Тесты** (подставная 1С, без сети): `rest-write.test.ts` — сценарий create → preview → confirm (`201`, назначенная
ссылка) → повторный confirm без дубля → post → PATCH проведённого `409` → `postedPolicy=repost` (три шага, одно
согласие) → DELETE проведённого `409` → unpost → DELETE-пометка → повторный DELETE `alreadyMarked`; repost со сбоем
проведения → `incomplete`; `post_not_applied`; потерянный ответ 1С (создано / не создано / создано позже, правка) и
параллельные confirm — без второй записи; confirm только токеном бэкенда (шлюз, нет токена, чужой токен — `403`, тело
confirm — `400`); cancel, срок (`410`), `Idempotency-Key`, окно 10 минут, видимость только своему подключению;
`writable:false` / `READ_ONLY` / белый список; корректировка долга; зачёт аванса; зарплата; ETag/`412`/`428`;
алиас в пути записи; журнал без тела. Обновлены `rest-router`, `rest-http` (тело: `400`/`413`, confirm `404`/`400`),
`rest-gateway` (предпросмотр через шлюз, confirm `403`).

**Живой прогон на Aru Market (16.12.2026, оркестратор) и исправления:**
- `POST /v1/documents/sales` с `tables.Услуги` (строка без `LineNumber`) → confirm → 1С `500 «внутренняя ошибка
  OData»`. Прямой OData: без строк — 201, строка без `LineNumber` — 500, с `"1"` — 201. Исправлено в ядре
  (`numberLines` в `engine.ts`): во всех путях записи с табличными частями — POST, PUT, PATCH с заменой части —
  строки получают `LineNumber` `"1"`, `"2"`, … по порядку массива (как `normalizeTables` у `create_document`);
  присланные клиентом номера, не совпадающие с порядком, перенумеровываются с предупреждением `lines_renumbered`.
  Других путей записи строк в REST тогда не было (`/lines` — `501` до волны 2, PR 2).
- `plannedId` теперь UUID v1 (`uuidV1()` из `src/odata/uuid-v1.ts`), как ссылки самой 1С и Ref_Key, которые задаёт MCP
  (было `randomUUID()` v4).
- `type` в problem+json вёл на апстрим (`evilbruce666/1c-odata-mcp`); теперь
  `https://github.com/malikyantizhanov/1c-odata-mcp-kz/blob/main/docs/REST.md#<code>` — константа
  `PROBLEM_TYPE_BASE` в `src/core/problem-details.ts` (единственное место; в OpenAPI URL не встречается).
- Тесты (`rest-write.test.ts`): подставная 1С, отвергающая строки без `LineNumber` (500, как Aru), — POST, PATCH
  (перенумерация + предупреждение) и PUT проходят; `plannedId` — v1; `type` — URL этого репозитория.

### Волна 2, PR 1 — журнал операций на диске, якоря кодов ошибок, стенд живых проверок

**Хранилище операций** (`src/core/operation-store.ts`): интерфейс `OperationStore` и две реализации —
`MemoryOperationStore` (stdio, тесты, откат) и `FileOperationStore` (HTTP-режим по умолчанию). `operations.ts` работает
только через интерфейс: переходы состояния — `store.update(id, fn)` под замком с перечитыванием файла; идущий confirm
этого процесса — `store.running` (параллельный confirm ждёт ту же запись); замок выполнения — `store.acquire(id)`.
Хранилище создаётся при старте HTTP-режима (`startRestOperations` в `src/http.ts`, только при `ODATA_REST_ENABLED`)
и становится общим для процесса — предпросмотр через шлюз `onec.request` подтверждается по HTTP.

**Формат на диске** (`ODATA_REST_OPERATIONS_DIR`, в Docker `/data/rest-operations`; каталог 0700, файлы 0600):
- `op_<uuid>.json` — открытые поля для индекса и уборки `{v:1, id, connKey, database, channel, status, kind, resource,
  objectId, createdAt, updatedAt, expiresAt, confirmedAt, attempts, fingerprint, idemKeyHash, plannedId}` и `sealed` —
  AES-256-GCM (`WriteSnapshots` журнала MCP, ключ `.snapshot-key` в каталоге) от `{method, path, plan, tools, preview,
  result, problem, reconciled}`. AAD — все открытые поля: файл нельзя переставить, а статус — подменить (подмена =
  «повреждена»). Payload, тела, комментарии, адрес базы и учётка на диске открытым текстом не лежат (тест ищет значение
  комментария, ключ идемпотентности, адрес базы).
- `idem-<sha256(connKey + Idempotency-Key)>` — индекс ключа (создаётся `wx`: два процесса с одним ключом получают одну
  операцию); сам ключ не хранится.
- запись атомарная: tmp (`wx`, 0600) → `fsync` → rename → `fsync` каталога; переход — под `<id>.update.lock`;
  confirm — под `<id>.lock` (`{pid, host, run, at}`).
- индекс открытых полей — в памяти, строится при старте; расшифровка — при `GET`/confirm/списке (страница).

**Что после перезапуска:**

| Было до перезапуска | После |
|---|---|
| `preview` | подтверждается как обычно до `expiresAt` (права и версия объекта проверяются заново при confirm); истёк — `410` |
| `executing` (процесс упал посреди записи) | при загрузке → `outcome_unknown` (если замок брошен); повторный confirm сначала досверяет (`reconcile`: создание — по `plannedId`, правка — по версии и полям), второй записи нет |
| `outcome_unknown` / `incomplete` | как раньше: инструкция в ответе, повтор confirm безопасен |
| завершённые | повторный confirm — `replayed: true` с сохранённым ответом |
| файл не читается / не расшифровывается / неизвестная версия | confirm и cancel — `409 operation_conflict` с `damaged: true` и `plannedId`; `GET` — `outcome_unknown`, `damaged: true`, `instruction`; файл не удаляется никогда |

**Два процесса на одном томе** (перекрытие при перезапуске): confirm берёт `<id>.lock` (`open wx`) и под ним
перечитывает файл; замок занят живым исполнителем — `409 operation_conflict` «операция выполняется, проверьте `GET
/v1/operations/{id}`». Брошенный замок (старше 15 мин; или на этом хосте его процесса уже нет — pid мёртв либо тот же
pid после перезапуска контейнера) перехватывается: операция досверяется как «исход неизвестен».

**Сроки** (DECISIONS2 #2): предпросмотр — `ODATA_REST_PREVIEW_TTL_MINUTES` по `expiresAt`; завершённые (`applied`,
`already_applied`, `failed`, `cancelled`, `expired`) — `ODATA_REST_OPERATIONS_RETAIN_HOURS` (7 дней); неопределённые
(`executing`, `outcome_unknown`, `incomplete`, `applied_with_conflict`) — год; потолок 5 000 — только для завершённых.
Уборка — при старте, раз в час (таймер `unref`) и при добавлении; заодно — брошенные `.tmp` старше суток. Те же сроки —
у хранилища в памяти.

**Наблюдаемость** (DECISIONS2 #10): при старте — строка `rest operations restored` (`dir`, `loaded`, `recovered` —
сколько `executing` стало `outcome_unknown`, `unreadable`, `outcomeUnknown`, `store`, `retainHours`,
`previewTtlMinutes`); при наличии — `warn` со списком нечитаемых id и `warn` «rest operations outcome unknown» с
`operationId`/`plannedId`/ресурсом/базой (без тел). Каждый переход в `outcome_unknown` — строка `warn` «rest operation
outcome unknown». `GET /v1/operations?status=outcome_unknown` — что сверить (в строке списка — `plannedId`, у
повреждённых — `damaged: true`). `GET /v1/system/capabilities` — поле `operations: {store, retainHours,
previewTtlMinutes}`.

**Старт** (DECISIONS2 #9): каталог создаётся и проверяется записью пробного файла. Недоступен — при
`ODATA_REST_CONFIRM_TOKEN` или `ODATA_REST_OPERATIONS_STORE=file` коннектор не стартует (ошибка с путём и причиной),
иначе — `warn` и хранилище в памяти. Откат — `ODATA_REST_OPERATIONS_STORE=memory` или revert PR: старый код каталог не
читает, защита от дубля создания по `plannedId` остаётся.

**Якоря кодов ошибок** — раздел 9: у каждого кода `PROBLEM_CODES` (`src/core/problem-details.ts`) строка с
`<a id="код">`, статусом, смыслом и что делать. В `TITLES` добавлен недостающий `document_not_supported`.

**Метаданные пакета** (DECISIONS2 #1): `package.json` (`repository`, `homepage`, `bugs`, `author`) и `manifest.json`
(`author`, `repository`, `homepage`, `documentation`, `support`) → `malikyantizhanov/1c-odata-mcp-kz`; имя пакета
`1c-odata-mcp` прежнее. Ссылки «этого проекта» в README, CONTRIBUTING, CODE_OF_CONDUCT и комментарии `publish.yml` —
тоже. `evilbruce666` намеренно остаётся: `LICENSE` (copyright MIT нельзя убирать), строка 3 README (атрибуция
апстрима), ссылки релизов в `CHANGELOG.md` (релизные записи не трогаем) и историческая заметка этапа 4 выше.

**Стенд живых проверок** `src/scripts/live-rest.ts`, `npm run test:live:rest -- --db <имя> --yes [--organization
<id|БИН>] [--counterparty <id>] [--keep]` — настоящий процесс коннектора (`dist/http.js`, HTTP-режим, REST и confirm
включены, токены случайные, журнал записи и операций — во временном каталоге), запросы — как у бэкенда; «перезапуск»
— перезапуск процесса. Защиты в коде (юнит-тест `test/live-rest.test.ts`): адрес базы обязан содержать
`/a/ea20/267624`, иначе выход без запросов; создаются только объекты с `ZZ-TEST` в комментарии/наименовании; перед
правкой, действием и пометкой объект перечитывается — без `ZZ-TEST` или с номером, оканчивающимся на `16`, — отказ; в
конце всё созданное непроводится и помечается на удаление; документы № 16 (реализации и счета) читаются до и после —
ETag должен совпасть. Сценарии — список `SCENARIOS` по PR плана (следующие PR дописывают свои). Сценарий PR 1:
`capabilities` → `POST /v1/documents/sales` (ZZ-TEST) → перезапуск → `GET` операции (`preview`) → confirm `201` →
перезапуск → повтор confirm `replayed: true` и ровно один документ с этим комментарием → строка лога `rest operations
restored` → `GET /v1/operations?status=outcome_unknown`. Контрагент — `--counterparty`, иначе первый с `ZZ-TEST` в
наименовании, иначе создаётся `ZZ-TEST … контрагент` (тоже помечается). Живой прогон делает оркестратор (нужны доступ к
1С и локальная правка safe-fetch на боксе — раздел 2 плана волны 2).

**Тесты:** `rest-write.test.ts` — все 27 сценариев записи на обеих реализациях (`describe.each`);
`rest-operations-store.test.ts` — перезапуск между предпросмотром и confirm и после confirm (`replayed`, одна запись),
`executing` при загрузке → `outcome_unknown` (замок прежнего запуска брошен; в 1С есть — досверка без POST, нет — один
POST с той же ссылкой), истёкший предпросмотр после перезапуска (`410`), отмена переживает перезапуск, параллельный
confirm из двух экземпляров (одна запись), живой и брошенный (> 15 мин) замок, повреждённый файл / чужой ключ /
неизвестная версия / подменённый статус (confirm заблокирован, файл цел через два года), `Idempotency-Key` между
экземплярами, нет открытых бизнес-данных на диске, права 0700/0600, сроки и потолок (обе реализации), разбор переменных,
недоступный каталог (с токеном — ошибка, без — память), строка лога старта, `capabilities.operations`;
`docs-anchors.test.ts` — якоря и метаданные пакета; `live-rest.test.ts` — защиты стенда.

### Волна 2, PR 2 — построчная правка `/lines`

Вместо `501` у `…/{id}/lines/{table}[/{n}]` — предпросмотр (`202`, `operationId`), записывает, как всё остальное,
только confirm с токеном бэкенда; через шлюз `onec.request` — предпросмотр, confirm — `403`.

| Запрос | Что делает |
|---|---|
| `POST /v1/{group}/{r}/{id}/lines/{table}` | строка в конец; тело — строка (колонки 1С или синонимы: `nomenclature`, `quantity`, `price`, `sum`, `vat_amount`…) |
| `PATCH …/lines/{table}/{n}` | merge-patch строки: присланные колонки поверх прежних, остальные колонки сохраняются |
| `DELETE …/lines/{table}/{n}` | удалить строку (тело пустое); остальные перенумеровываются; последнюю удалить можно |
| `PUT …/lines/{table}` | новый список строк: `{"rows": [...]}` (то же, что `PATCH /{id}` с `tables.{table}`: не названные в строке колонки — прежние) |

Заголовки `If-Match`, `Idempotency-Key`; параметр — только `?postedPolicy=repost`. Ресурсы — те, у кого есть PATCH
(документы и справочники первой волны); у остальных (корректировка долга — DECISIONS #11, ресурсы только для чтения) —
`405`. `GET …/lines/{table}/{n}` — `404` (строки читаются страницей `GET …/lines/{table}`).

**Как устроено** (`prepareLines` в `src/core/engine.ts`): документ читается целиком одним запросом (часть, шапка, версия,
`Posted`, `DeletionMark`); строки сортируются по `LineNumber`; клиентская строка проходит входной маппинг
(`toOnec`: синонимы, ссылки по названию, `_Type`) и проверку колонок по `$metadata` типа строки (`…_RowType`);
затем часть меняется, служебные `Ref_Key`/`LineNumber`/аннотации из ответа 1С убираются, номера проставляются
заново 1…n (`numberLines`), и получается обычный `WritePlan` вида `patch` с этой частью — confirm, журнал на диске
(PR 1), досверка, `409`/`412`/repost исполняются прежним кодом. В плане — поле `lines {table, op, lineNumber, changes}`;
в предпросмотре — `lines {table, op, lineNumber}`, заголовок карточки («Изменить строку 2 в «Услуги»») и `changes`
построчно: `{table, line, field, from, to, text: "Услуги, строка 2: Количество 2 → 3"}`, добавленная/удалённая
строка (`added`/`deleted` + `row`; у удаления — «строки 3…5 станут 2…4»), у `PUT` — «строк N → M» и разница по позициям.
Отпечаток запроса (дедупликация 10 мин) включает часть, операцию и номер строки.

**Суммы строки (DECISIONS2 #4 — коннектор ничего не считает):** если в строке меняются (`PATCH`) или задаются (`POST`,
строки `PUT`) цена, количество, ставка НДС, скидка/наценка, коэффициент, номенклатура или сама сумма, клиент обязан
прислать в той же строке `Сумма` и `СуммаНДС` (и `СуммаСНДС`, если такая колонка у части есть), иначе `422
missing_fields` с `missing: [...]` и подсказкой «рассчитайте как в форме 1С». Прежние суммы при этом не переносятся
(их просто нет — запрос отклонён), новые не вычисляются. Значение, равное прежнему, изменением не считается. В карточке —
пометка «суммы — как прислал клиент… НДС строки должен быть рассчитан по ставке так же, как в форме 1С — проверьте».
`quick_invoice`/`quick_sale` не менялись (DECISIONS2 #4).

**Итог документа:** у частей `Товары`/`Услуги`/`ОсновныеСредства`/`НематериальныеАктивы` при известном
`СуммаВключаетНДС` в план добавляется `СуммаДокумента` = сумма присланных `Сумма` строк всех этих частей (+ их
`СуммаНДС`, если НДС не включён) — сложение чисел клиента, как `odata/document-totals.ts`; в `changes` — «СуммаДокумента
300 → 400» и заметка. Режим НДС неизвестен или сумма строки не число — итог не трогаем, заметка «проверьте итог».

**Прочие правила:** проведённый документ — `409 document_posted` (`restSteps` с путём строки, `alternative:
postedPolicy=repost` — и у `DELETE` строки) или `?postedPolicy=repost` — три шага, одно согласие; помеченный на удаление
— `409 deletion_marked`; номер строки не число — `422 invalid_value` (`lineNumber`), нет строки — `404
object_not_found` (`lineNumber`); нет части — `404 resource_unknown` (`table`, `allowedValues`), английское имя части
(`services`, `goods`) и регистр — с `autocorrected`; неизвестная колонка — `422 unknown_field` (с ближайшим именем);
`LineNumber` в теле — только совпадающий с путём, иначе `422`; расчётная часть зарплаты — колонки сумм `422
calculated_by_1c`, правка прочих колонок сохраняет расчётные из прежней строки (суммы не требуются); `manual-entries` —
та же проверка зачёта аванса (`offsetAdvance`), что у PATCH. Номенклатура строки сменилась — прочие колонки (счета,
единица) перенесены из прежней строки с заметкой «проверьте»; субконто сменённого счёта и тип заменённого составного
поля не переносятся (`changedSlotAccount`, как `keepRowColumns`). Досверка после `outcome_unknown` у построчной правки
сравнивает часть построчно (число строк и присланные колонки): не совпало — конфликт, повторно не отправляем.

**Исправление по ходу:** `CALCULATED_COLUMN` (колонки сумм расчётных частей зарплаты) стал чувствителен к регистру —
раньше «СО» ловил `Сотрудник_Key`, и строку `Начисления` нельзя было поправить даже без сумм (и через `PATCH /{id}`).

**OpenAPI:** на группу — `POST`/`PUT /v1/{group}/{resource}/{id}/lines/{table}` и `PATCH`/`DELETE …/{lineNumber}`
(перечень ресурсов с PATCH), компонент `LineBody`, у `Operation` — поле `lines` (`docs/openapi.json`, 248 путей).

**Стенд** (`src/scripts/live-rest.ts`, сценарий «PR 2»): образец — проведённая реализация базы с услугами (только
чтение: шапка и строка со счетами, чтобы документ проводился) → реализация ZZ-TEST с двумя строками услуг (`201`) →
`PATCH lines/Услуги/2` без сумм — `422 missing_fields` → `PATCH lines/Услуги/2` (количество + суммы, «строка 2:
Количество 1 → 3») → confirm → `POST lines/Услуги` → confirm → `DELETE lines/Услуги/1` → confirm → `GET lines/Услуги`
(2 строки, номера 1, 2, суммы как присланы) и `СуммаДокумента` = сумма строк → провести → `PATCH` строки — `409
document_posted` → `?postedPolicy=repost` → confirm (три шага, снова проведён) → уборка (unpost + пометка). Защиты
стенда теперь перечитывают сам объект и для путей `…/lines/…` (`guardedObjectPath`).

**Тесты:** `rest-lines.test.ts` (обе реализации хранилища) — PATCH (merge, `changes`, итог, payload всей части с
номерами, confirm, `replayed`); правило сумм (количество/номенклатура/новая строка без сумм — `422`, та же цена — не
изменение); POST с синонимами; DELETE с перенумерацией и удаление последней строки; PUT `{rows}`; ошибки (`404`
строки/части, `422` номера/колонки/`LineNumber`, `405` + `Allow`, `deletion_marked`, корректировка долга, лишний
параметр); проведённый — `409` со шагами и repost; `412` (чужой If-Match, гонка правок разных строк); шлюз `403`, белый
список; дедупликация по номеру строки; потерянный ответ (досверка без второго PATCH; чужая правка — конфликт);
зарплата; зачёт аванса; перезапуск на журнале на диске. `live-rest.test.ts` — защиты путей строк, образец шапки/строки.

### Волна 2, PR 3 — операция через MCP-инструмент и сценарий `quick-invoice`

Сценарии REST **не переписывают** проверенные MCP-инструменты, а вызывают их. `POST /v1/workflows/quick-invoice` вместо
`501`: тело — аргументы `write.sales.quick_invoice` (имена — как у инструмента: `buyer`, `lines[]` с `name`/`ref`,
`quantity`, `price`, `kind`, `content`, `vatRate`, `createNew`; `contract`, `date`, `paymentCode`, `bankAccount`,
`currency`, `rate`, `sumIncludesVat`, `buyerName`, `organization`). `quick-sale`, `reconciliation`, `services-receipt`
подключены в PR 4 (ниже); `import-receipt`, `kitting-edvs` — пока `501` с `useTool` (PR 5).

| Ответ инструмента на предпросмотр (`confirm=false`, в 1С ничего не пишется) | Ответ REST |
|---|---|
| `ready: false`, варианты (`choices`) или вопросы | `200 {status: "needs_input", choices, questions, possibleDuplicates?, summary, notes, hint}` — **без операции** (DECISIONS2 #5) |
| план готов | `202` операция вида `tool` (`kind: "tool"`), как у остальных записей |
| ошибка (покупатель не найден и т.п.) | problem+json с кодом инструмента (`422 invalid_input`, `424`, …) |

**Карточка операции:** `card.title` («Счёт на оплату покупателю: создать (без проведения)»), `card.steps` — шаги
групповой записи инструмента «договор / номенклатура / счёт» (`path` ресурса и `plannedId` — Ref_Key, назначенный
журналом инструмента в предпросмотре), `card.summary` — сводка инструмента (организация с признаком НДС, покупатель,
договор — найден / создать / подставлен, валюта и курс, банковский счёт, строки с суммой и НДС, итоги), `card.organization`
(`{id, name, source: param | header | single}`), `card.possibleDuplicates` (счета того же покупателя на ту же дату и
сумму; не пуст — предупреждение `possible_duplicate` в `card.warnings`), `card.notes` — всегда «НДС строки рассчитан по
ставке так же, как в форме 1С — проверьте» (DECISIONS2 #4: `quick_invoice` не менялся) и «Счёт создаётся без
проведения», плюс пометки инструмента. `plannedId`/`location` операции — будущий счёт
`/v1/documents/customer-invoices/{plannedId}`; `changes` — «Создать: …» по шагам; `writable`/`writeBlocked`,
`equivalentTools: ["write.sales.quick_invoice"]`.

**Тело — только аргументы инструмента:** `confirm`, `operationId`, `database`, `outputDir`, **`batchKey`** (DECISIONS2
#6 — пакеты через REST запрещены) и любое поле вне схемы — `422 unknown_field` (с причиной и `allowedValues`);
неверное значение — `422 invalid_value` (`field` — путь, `lines.0.price`); параметры запроса — `422 unknown_filter`.
Инструмент при этом не вызывается. Организация (DECISIONS #7) разрешается коннектором до вызова: поле `organization`
→ `X-Organization` → единственная организация базы; несколько и ничего не задано — `422 organization_required`
с `candidates`; в аргументы инструмента уходит её Ref_Key.

**Confirm** (как у всех операций — только `X-Confirm-Token` бэкенда; шлюз `onec.request` — `403`): право — `writeBlock`
по самому инструменту (`READ_ONLY`, `writable`, в `ODATA_HTTP_WRITE_TOOLS` должен быть `write.sales.quick_invoice`),
затем вызов инструмента с **теми же** аргументами + `confirm: true` + operationId его предпросмотра. Дальше всё делает
журнал инструмента: сверка карточки и payload (`withGroupStatus`, `confirmPreview`), групповая запись с назначенными
Ref_Key, квитанция, повтор без дубля.

| Результат инструмента | Ответ confirm |
|---|---|
| создано (`created: true`) | `201`, `Location: /v1/documents/customer-invoices/{id}` (`id` = `plannedId`), `posted: false`, `data`: `invoice` (номер, дата, сумма), `ids` шагов (`[{step, resource, id, location}]` — договор, номенклатура, счёт), `createdObjects`, `possibleDuplicates`, `print: [{form: "invoice", path: …/print/invoice}]` (PDF не встраивается) |
| «карточка изменилась» (`needsNewCard`: покупатель, договор, номенклатура, банковский счёт, дубли) | операция `failed`, **`412 version_mismatch`** «нужен новый предпросмотр», `writeAttempted: false` — в 1С ничего не ушло |
| неопределённый исход (`outcome_unknown`, `creation_conflict`, `incomplete`) или вызов оборвался | `200 outcome_unknown` (`problem.code = outcome_unknown`, шаги — имя/состояние/ссылка); повтор confirm сначала `write.operation.status`: всё создано — инструмент отдаёт квитанцию из журнала (без записи, `reconciled: true`), ничего не ушло (`prepared`) — обычный confirm, иначе — снова `outcome_unknown` без вызова записи; `rejected` — `422 onec_rejected` |
| прочая ошибка | операция `failed`, problem+json с кодом инструмента |

**Пишущий вызывающий** (`toolWriteCaller` в `src/rest/tool-caller.ts`): отдельный MCP-сервер в памяти процесса на
подключение с `toolFilter` = `REST_TOOL_WRITES` (`src/core/workflows.ts`: инструменты сценариев и
`write.operation.status`); имя вне списка отклоняется ещё до вызова. Его получают только сценарии и confirm их операций
(`RestContext.callWriteTool`); маршруты чтения и отчёты — по-прежнему только `read.*` (`connectionToolCaller`). В
HTTP-режиме — на каждый запрос с подключением; в шлюзе `onec.request` — тоже отдельный (предпросмотр не зависит от
белого списка командного режима; confirm шлюзу запрещён маршрутизатором). Каждый вызов инструмента — строка журнала
вызовов (как у `/mcp`), каждая операция — строка `rest operation` с `tool`.

**Журнал (PR 1):** операция `tool` хранит `plan.tool = {name, args, operationId, steps}` — в зашифрованной части файла;
открыто — только `kind: "tool"`, ресурс и `plannedId` счёта. operationId инструмента и аргументы в ответах REST не
выдаются (подтвердить запись в обход REST-confirm по ним нельзя). Перезапуск между предпросмотром и confirm: журнал
инструмента тоже на диске — confirm работает, повтор — `replayed`.

**Описание:** `GET /v1/schema/quick-invoice` — `tool`, `body` (JSON Schema из входной схемы инструмента, `z.toJSONSchema`,
без полей сервера), `forbiddenFields` (поле → причина), `result` (ресурс, печатные формы). OpenAPI — путь `POST
/v1/workflows/quick-invoice` с той же схемой тела, ответы `200 NeedsInput`, `202 Operation`, ошибки записи; у
`Operation.kind` — `tool` (`docs/openapi.json`, 249 путей). Описание `onec.request` упоминает сценарий.

**Стенд** (`src/scripts/live-rest.ts`, сценарий «PR 3»; в `ODATA_HTTP_WRITE_TOOLS` стенда добавлен
`write.sales.quick_invoice`): покупатель — контрагент ZZ-TEST стенда, строка — новая услуга «ZZ-TEST … PR3 услуга»
(`createNew`), у инструмента нет комментария — метка в наименовании и содержании строки. `batchKey` — `422` →
предпросмотр (`202`, `kind: tool`, шаги с `plannedId`, пометка про НДС) → confirm (`201`, `Location` счёта, `ids` шагов)
→ `GET` счёта (непроведён, 1000) → печать по ссылке (`application/pdf`) → повтор confirm (`replayed`, второго счёта нет)
→ уборка: счёт, номенклатура и (если создан) договор «б/н» помечаются на удаление. Защиты стенда: тело сценария — «ZZ-TEST» в
каждой строке; счёт без комментария трогаем, только если «ZZ-TEST» во **всех** строках услуг; договор без «ZZ-TEST» в
имени — только если его владелец — контрагент ZZ-TEST.

**Тесты:** `rest-workflows.test.ts` (обе реализации хранилища, подставная 1С + настоящий `toolWriteCaller`) — предпросмотр
→ confirm → `201`, `replayed` без второй записи; payload счёта совпадает с прямым MCP-вызовом `quick_invoice`; договор
и номенклатура шагами с `plannedId` и `ids`; смена БИН / номера договора между предпросмотром и confirm — `412`, в 1С
ничего; потерянный ответ инструмента — `outcome_unknown` → повтор (статус → квитанция) без второй записи; обрыв до вызова —
повтор пишет один раз; `needs_input` без операции; поля `batchKey`/`confirm`/`operationId`/`database`/`outputDir`/лишнее —
`422`, неверные значения, без тела, параметры; шлюз (предпросмотр — да, confirm — `403`); белый список (writeBlocked и
`403`, с инструментом — запись); read-only база; `X-Organization`; Idempotency-Key; отмена и истечение; прочие сценарии —
`501`; перезапуск на журнале на диске; в файле операции нет открытых аргументов. Безопасность: пишущий вызывающий
отказывает всему вне `REST_TOOL_WRITES` (запись и чтение), отчёт без вызывающего чтения — `500`, пишущий не вызван;
схема и OpenAPI. `live-rest.test.ts` — защиты сценария (строки, счёт, договор).

### Волна 2, PR 4 — сценарии `quick-sale`, `reconciliation`, `services-receipt`

Тот же механизм PR 3 без нового кода исполнения: по описанию в `WORKFLOWS` (`src/core/workflows.ts`) и инструменту в
`REST_TOOL_WRITES`. Сами MCP-инструменты не менялись (DECISIONS2 #4: `quick_sale` не трогаем); у
`create_services_receipt` входная схема только вынесена в экспортируемую константу `servicesReceiptInput`.

| Сценарий | Инструмент | Тело (имена — как у инструмента) | Документ-результат | Печать (`data.print`) |
|---|---|---|---|---|
| `POST /v1/workflows/quick-sale` | `write.sales.quick_sale` | `basis` (счёт — Ref_Key или номер; `basisDate`, `basisYear`) **или** `buyer` + `lines` (как quick-invoice); `date`, `periodStart`/`periodEnd`, `contract`, `bankAccount`, `warehouse`, `sumIncludesVat`, `print`, `organization` | `sales` (`data.sale`: номер, дата, сумма, вид операции, `posted: false`) | по виду операции: «Услуги» — `service-act`, «Товары» — `invoice-waybill`, «ПродажаКомиссия» — обе |
| `POST /v1/workflows/reconciliation` | `write.counterparty.quick_reconciliation` | `counterparty` (Ref_Key, БИН/ИИН, наименование), `contract`, `from`, `to`, `organization` | `reconciliation-acts` (`data.act`) | `reconciliation` |
| `POST /v1/workflows/services-receipt` | `write.purchase.create_services_receipt` | `counterpartyRef`, `contractRef`, `date`, `comment`, `lines[]` (`nomenclatureRef`, `price`, `amount`, `vatRateRef`, `vatAmount`, аналитика), `expenseAccount`, `costArticle`, `department`, `settlementAccount`, `advanceAccount`, `sampleRef`, `fields`, `organization` | `purchases` (`data.document`) | нет (`[]`) |

У всех — `confirm`, `operationId`, `database`, `outputDir`, `batchKey` и поля вне схемы инструмента — `422
unknown_field` (как PR 3). Ни один сценарий документ не проводит: создаётся черновик, проведение — отдельной операцией
`POST …/{id}/actions/post` с отдельным согласием (в карточке — пометка). **Риск плана «quick_sale проводит
счёт-основание?» проверен:** нет — инструмент счёт только читает (тест: ни PATCH, ни Post по счёту, `Posted` счёта не
меняется).

**quick-sale.** Карточка: «Реализация товаров и услуг: создать (без проведения)», шаги договор / номенклатура (только в
режиме `buyer + lines`, когда их нет) / реализация с `plannedId`, `card.summary` — сводка инструмента (основание,
покупатель, договор, валюта и курс, строки, итоги, образец счетов учёта), `card.possibleDuplicates` (на основании того же
счёта или тот же покупатель, день и сумма), пометки — «НДС строки рассчитан по ставке так же, как в форме 1С — проверьте»
(DECISIONS2 #4) и «создаётся без проведения». С `basis` организацию берёт инструмент из счёта (как «на основании» в 1С):
коннектор её не разрешает и не передаёт, `X-Organization` не применяется — пометка в `card.notes`, `card.organization`
нет. Без `basis` — организация как у quick-invoice (поле → `X-Organization` → единственная). «Карточка изменилась»
(договор, покупатель, дубли — `needsNewCard` инструмента) — `412`.

**reconciliation.** Шаг один — «Акт сверки (без проведения)». `card.summary` — организация, контрагент (и
`counterpartyMatch`, если найден по похожему имени), договор, период, `opening`, `rows` (дата, документ, дебет, кредит),
`turnovers`, `closing`, `debt`; всё это инструмент читает из регистра бухгалтерии 1С (как «Заполнить» в форме акта) —
коннектор ничего не начисляет, пометка в карточке. Несколько подходящих контрагентов/договоров — `200 needs_input`.
Дубль — акт с тем же контрагентом и концом периода.

**services-receipt.** Инструмент — общая обёртка согласия `server.ts` (не групповая запись): один шаг `receipt`,
`plannedId` — назначенный журналом обёртки Ref_Key поступления. `card.summary` — `payload` документа (шапка, строки
«Услуги» с субконто затрат и `_Type`), `view`, `notes` инструмента (итоговые субконто, незаполненные слоты, счёт
расчётов). Пометка: суммы, ставки и НДС строк — как переданы в теле, коннектор их не считает. Нет статьи затрат в
образце (`sampleRef`/`costSample`) — инструмент отвечает `ready: false` с `questions` → `200 needs_input`. Результат —
`data.document` (`ref`, `number`, `date`, `total`, `posted`), `ids: [{step: "receipt", resource: "purchases", …}]`.

**«Карточка изменилась» у инструментов без `needsNewCard`.** Флаг ставят только `quick_invoice` и `quick_sale`; акт
сверки и общая обёртка отвечают на confirm просто текстом ошибки («… Выполните новый предпросмотр»). REST такой отказ
считает `412 version_mismatch` (операция `failed`, `writeAttempted: false`), только если журнал инструмента подтверждает,
что ничего не отправлено: `write.operation.status` → `prepared`. Иначе — обычный разбор ответа (ошибка инструмента,
`outcome_unknown`). Так покрыты: изменились движения регистра (акт), изменился план счетов/субконто (поступление),
снимок учёта образца потерян.

**`pendingAccounting` поступления услуг** (снимок согласованных счетов и субконто образца, память процесса, 30 мин)
есть только при `sampleRef`/`costSample`: после перезапуска коннектора confirm такой операции получает от инструмента
«Снимок операции недоступен. Получите новый предпросмотр» → `412` (журнал — `prepared`), в 1С ничего не уходит; нужен
новый предпросмотр. Без образца снимка нет — confirm после перезапуска работает, повтор — `replayed` (тест на журнале
на диске). Инструмент не переписывался (план PR 4).

**Описание:** `GET /v1/schema/{quick-sale|reconciliation|services-receipt}` — `tool`, `body`, `forbiddenFields`,
`result` (ресурс, печатные формы); OpenAPI — три новых пути `POST /v1/workflows/*` (`docs/openapi.json`, 252 пути).
Описание `onec.request` перечисляет четыре сценария.

**Стенд** (`src/scripts/live-rest.ts`, сценарий «PR 4»; в `ODATA_HTTP_WRITE_TOOLS` стенда добавлены три инструмента):
1. `quick-sale` по счёту PR 3 (`basis` — его Ref_Key, `print: "none"`) → `202` → confirm `201` (`Location` реализации,
   непроведена) → `GET` реализации: `ДокументОснование` — счёт PR 3, счёт не проведён → печать `service-act` по ссылке
   (PDF) → повтор confirm — `replayed`;
2. `reconciliation` за прошлый месяц для того же контрагента ZZ-TEST → confirm → `GET` акта (непроведён) → печать
   `reconciliation` (PDF) → повтор — `replayed`;
3. `services-receipt` от контрагента ZZ-TEST стенда, комментарий ZZ-TEST, услуга — номенклатура ZZ-TEST из PR 3, счёт
   затрат 7210, счёт расчётов 3310 → confirm → `GET` (непроведено) → повтор — `replayed`;
4. уборка — всё созданное помечается на удаление (как у PR 1–3).

Защиты: тело quick-sale с `basis` метки не несёт — основание принимается только Ref_Key, и стенд до предпросмотра
перечитывает счёт («ZZ-TEST» во всех строках); акт сверки — только для контрагента по Ref_Key, который сам ZZ-TEST;
при уборке реализация без комментария — «ZZ-TEST» во всех строках услуг (копия строк счёта), акт сверки — его
контрагент ZZ-TEST (`workflowGuard`, `guardPath`).

**Тесты:** `rest-workflows-more.test.ts` (обе реализации хранилища, подставная 1С + настоящий `toolWriteCaller`) —
quick-sale: по счёту (организация из основания, `X-Organization` не применяется, `201` + печать `service-act`, счёт не
тронут, повтор `replayed`), payload совпадает с прямым MCP-вызовом, напрямую (`X-Organization`) и `needs_input`, смена
договора — `412`, потерянный ответ — `outcome_unknown` → досверка без второй записи, шлюз `403`, `outputDir`/`batchKey`
`422`; reconciliation: предпросмотр (сальдо, обороты из регистра) → `201` → `replayed`, новое движение регистра — `412`
после `write.operation.status`, `needs_input`, шлюз и белый список; services-receipt: один шаг с `plannedId` → `201`
(`Location`, строки = карточке) → `replayed`, смена субконто счёта — `412`, `needs_input` по образцу без статьи, по
образцу — `201`, снимок потерян — `412`, «новый предпросмотр» при записанном документе — не `412`, шлюз и токен,
перезапуск на журнале на диске; схема и OpenAPI трёх сценариев. `rest-workflows.test.ts` — `REST_TOOL_WRITES` (пять
инструментов), `501` — у `import-receipt`. `live-rest.test.ts` — `workflowGuard`, `previousMonth`.

### Волна 2, PR 5 — `import-receipt` (+ `copy-import-item`) и `kitting-edvs`

Тот же механизм PR 3–4 (описание в `WORKFLOWS`, инструмент в `REST_TOOL_WRITES`); MCP-инструменты не менялись — у
`create_import_receipt`, `copy_import_item` и `prepare_kitting_edvs` входные схемы вынесены в экспортируемые константы
(`receiptSchema`, `copyImportItemInput`, `prepareKittingInput`). Новое в `WorkflowDef`: `action` (действие на коллекции
вместо сценария), `prepare` (инструмент чтения до предпросмотра записи), `extraSteps` (шаги карточки после основного),
`needsInputParts` (свои поля `needs_input`), `resultFields` (поля ответа инструмента → `data` результата),
`noToolReplay` (инструмент вне ветки повтора `server.ts`).

| Запрос | Инструмент | Тело | Результат |
|---|---|---|---|
| `POST /v1/workflows/import-receipt` | `write.purchase.create_import_receipt` | аргументы инструмента: `supplierRef`, `contractNumber`, `invoiceNumber`, `invoiceDate`, `date`, `lines[]` (`name` с артикулом в скобках, `article`, `quantity`, `price`, `amount`, `grossKg`, `itemRef`, `sampleRef`), `total`, `answers`, `lineDecisions`, `checkSnt`, `inspectExisting`, `separateFrom`, `warehouseSampleRef`, `supplierName`/`supplierInn`, `organizationRef` | `purchases` (`data.document`, `currency`, `foundArticles`), печати нет |
| `POST /v1/catalogs/items/actions/copy-import-item` | `write.catalog.copy_import_item` | `name`, `article`, `sampleRef` | `items` (`data.document`: `ref`, `code`, `description`) |
| `POST /v1/workflows/kitting-edvs` | `read.warehouse.prepare_kitting_edvs` → `write.warehouse.create_kitting_edvs` | аргументы подготовки: `basisRef`, `date` (`YYYY-MM-DDTHH:MM:SS`), `warehouseRef`/`warehouse`, `lotChoices`, `answers`, `proposedPlan`, `organizationRef` | `virtual-warehouse-docs` (`data.document`, `productSourceRef`, `catalogUpdates`), печати нет |

`organizationRef` (у инструментов — обязательная ссылка) в теле REST необязателен и принимает id, БИН/ИИН или
наименование: ссылку подставляет коннектор (поле → `X-Organization` → единственная организация, DECISIONS #7).

**import-receipt.** Новые артикулы инструмент сам не создаёт: предпросмотр с `pendingItems` → `200 needs_input` без
операции, с `pendingItems`, вопросом на каждый товар и готовыми запросами `actions: [{method: "POST", path:
"/v1/catalogs/items/actions/copy-import-item", body: {name, article, sampleRef}}]`. Каждое действие — обычная операция
(предпросмотр `202` → confirm `201`, `Location: /v1/catalogs/items/{id}`, повтор — `replayed`); после создания —
новый предпросмотр `import-receipt` с тем же телом → `202`: шаг «Поступление товаров и услуг, вид операции «Импорт»
(без проведения)» с `plannedId`, `card.summary` — `payload` документа (строки, курс RUB из 1С), `view`, `foundArticles`,
`sntPreview` (при `checkSnt`). Вопросы формы (`answers`: договор, склад, валюта, счета — у поставщика без прошлого
импорта; ТН ВЭД, раздел, происхождение — при `checkSnt`) — `200 needs_input` с `questions` инструмента. Пометки:
строки и итог — как в ТОРГ-12 (коннектор не считает), документ — без проведения.

**Уже есть.** Предпросмотр нашёл объект — поступление по той же ТОРГ-12, карточку того же артикула, ЭДВС по той же
комплектации — `200 already_applied` без операции (`id`, `path`, `existing`; расхождения с запросом — `warnings[]
existing_differs`): второй объект не создаётся. На confirm инструмент ответил «уже есть»: тот же Ref_Key, что назначен в
предпросмотре, — запись дошла раньше (`applied`, `reconciled`, `data.existing`); другой объект — `409
operation_conflict` («новый объект не создан», `details.existing`).

**kitting-edvs.** `POST` вызывает `prepare_kitting_edvs` с телом. Не `ready` — `200 needs_input` без операции:
`prepareStatus` (`warehouse`, `origin`, `review`), `questions` (`field`, `text`, `options`, `answerIn` — куда положить
ответ: `answers`, `lotChoices`, `warehouseRef` или `proposedPlan`), `currentPlan` (пересмотренная карточка с
`basisVersion`), `warehouses`, `message`. ЭДВС по комплектации уже есть (`existing`) — `200 already_applied` с
`existing.documents`. `ready` (с `proposedPlan` или без) — предпросмотр `create_kitting_edvs` с планом подготовки как
есть → `202`. Шаги карточки — в порядке инструмента: 1) ЭДВС, детализация «Комплектация» (черновик, `plannedId`);
2) источник изделия (справочник «Источники происхождения»: найти или создать по изделию и этому ЭДВС, указать в
черновике); 3…) согласованные поля номенклатуры (`catalogChanges` плана — `PATCH /v1/catalogs/items/{id}`: `КодТНВЭД`,
`ГСВС_Key`, `ПризнакУчетаНаВиртуальномСкладе`). Пометки: партии и стоимость — из данных 1С (коннектор не считает),
проводит бухгалтер в 1С. Остатки или стоимость изменились до confirm — инструмент отвечает `needsNewCard` → `412`, ЭДВС
не записан.

**Повтор ЭДВС без инструмента.** `create_kitting_edvs` исключён из ветки повтора `server.ts` (сам перечитывает 1С и
дозаполняет). Поэтому `noToolReplay`: повтор завершённой операции — сохранённый результат REST (`replayed`), без
вызова; после `outcome_unknown` повтор confirm зовёт только `write.operation.status`: `succeeded` / `found_reconciled` —
результат по журналу (`201`, `reconciled`), `prepared` (ничего не ушло) — обычный confirm, всё прочее (`unverifiable`,
`incomplete`, `not_found`, ошибка статуса) — `409 operation_conflict` (`resend: false`, `savedRef`), операция остаётся
`outcome_unknown` (видна в `?status=outcome_unknown`), повторной отправки нет. Ответ инструмента «черновик записан,
карточка изменилась» (`needsNewCard` + `incomplete`) и `manualReview` — `outcome_unknown`, а не `412`.

**Описание:** `GET /v1/schema/{import-receipt|kitting-edvs}` (у ЭДВС — `prepareTool`), у `GET /v1/schema/items` в
`actions[]` действия `copy-import-item` — `path`, `body`, `forbiddenFields`; OpenAPI — три новых пути
(`docs/openapi.json`, 255 путей), `200` сценариев — `NeedsInput` или `AlreadyApplied`. Описание `onec.request`
перечисляет все сценарии и действие. В реестре `copy-import-item` — действие на коллекции (`collection: true`).

**Стенд** (`src/scripts/live-rest.ts`, сценарий «PR 5»; в `ODATA_HTTP_WRITE_TOOLS` стенда — `create_import_receipt` и
`copy_import_item`, `create_kitting_edvs` — нет):
1. Образец импорта — только чтение: первое проведённое поступление «Импорт» (не № 16) — организация, поставщик, номер
   договора, товар с 10-значным ТН ВЭД из его строк.
2. Есть образец — ТОРГ-12 `ZZ-TEST-<метка>` на 1 RUB с новым артикулом `ZZT<метка>` «ZZ-TEST … PR5 товар» (`sampleRef` —
   товар образца) → `200 needs_input` с действием → `copy-import-item` → confirm `201` (карточка «ZZ-TEST …») → повтор
   `replayed` → тот же `import-receipt` → `202` → confirm `201` (непроведено, «Импорт», строка — новый товар, комментарий
   с ТОРГ-12 ZZ-TEST) → повтор `replayed` → ещё раз та же ТОРГ-12 — `200 already_applied`. Уборка помечает поступление и
   карточку.
3. Нет образца — только предпросмотр (`answers: {}` → `needs_input` или `422`), операции и записи нет.
4. ЭДВС — только предпросмотр по первой проведённой комплектации базы (`needs_input` / `already_applied` / `202` с шагами
   ЭДВС и источника изделия; `202` стенд отменяет); confirm стенд не отправит (`workflowGuard` → `previewOnly`).
   Комплектации нет — предпросмотр по несуществующему основанию → ошибка без операции.

**Тесты:** `rest-workflows-import.test.ts` (обе реализации хранилища, подставная 1С + настоящий `toolWriteCaller` и
инструменты): import-receipt — `202` → `201` (`Location`, «Импорт», без проведения) → `replayed`, та же ТОРГ-12 —
`already_applied`; новый артикул — `needs_input` с `actions` → `copy-import-item` `202` → `201` → `replayed`, повтор
артикула — `already_applied` → новый предпросмотр → поступление с новым товаром; курс изменился — `412`, ничего не
записано; потерянный ответ — `outcome_unknown` → досверка без второй записи (и после перезапуска); запрещённые и
лишние поля — `422`, шлюз `403`, белый список `write_not_allowed`; в файле операции нет открытых аргументов.
kitting-edvs — `202` (шаги, план подготовки с `basisVersion`, организация подставлена) → `201` (`productSourceRef`,
POST ЭДВС и источника) → повтор без вызова инструмента → `already_applied`; склад не определён — `needs_input`
(`warehouseRef`) → ответ → `202`; остатки изменились — `412`; потерянный ответ → повтор по журналу без вызова записи;
черновик записан без источника → повтор — `409 operation_conflict` без отправки, операция `outcome_unknown`; шлюз и
read-only база. Схема и OpenAPI. `rest-workflows.test.ts` — `REST_TOOL_WRITES` (девять инструментов), `501` — у
действий вне объёма (`copy`). `live-rest.test.ts` — `previewOnly`, `isCreatePath`, `importReceiptBody`, `kzLocalNow`.

### Волна 2, PR 6 — чтение уровня A второй волны

Ресурсы уровня A (DECISIONS2 #7) больше не отдают `501 resource_planned`: в реестре — `wave: 1`, методы `list`/`get`
(запись — PR 7: на момент PR 6 `POST`/`PATCH`/`DELETE` — `405 method_not_allowed`, действий нет — `404 action_unknown`,
как у ресурсов первой волны только для чтения; с PR 7 — запись, см. ниже).

| Ресурс | Объект 1С | Фильтры сверх общих |
|---|---|---|
| `documents/goods-transfers` | `Document_ПеремещениеТоваров` | `warehouse` (`СкладОтправитель_Key`), `targetWarehouse` (`СкладПолучатель_Key`), `item` |
| `documents/goods-surplus` | `Document_ОприходованиеТоваров` | `warehouse`, `item` |
| `documents/inventory-counts` | `Document_ИнвентаризацияТоваровНаСкладе` | `warehouse`, `operationKind`, `item` |
| `documents/supplier-returns` | `Document_ВозвратТоваровПоставщику` | `warehouse`, `operationKind`, `item` |
| `documents/additional-costs` | `Document_ПоступлениеДопРасходов` | `incomingNumber`, `operationKind`, `item` |
| `documents/fixed-asset-acceptance` | `Document_ПринятиеКУчетуОС` | `warehouse`, `operationKind`, `fixedAsset` |
| `documents/fixed-asset-disposal` | `Document_СписаниеОС` | `fixedAsset` |
| `documents/intangible-receipts` | `Document_ПоступлениеНМА` | `intangibleAsset` |
| `documents/intangible-acceptance` | `Document_ПринятиеКУчетуНМА` | `intangibleAsset` |
| `documents/price-settings` | `Document_УстановкаЦенНоменклатуры` | `priceType` (`ТипЦен_Key`), `item` |
| `catalogs/securities`, `countries`, `customs-numbers`, `packages`, `item-gsvs`, `intangible-assets` | `Catalog_ЦенныеБумаги`, `…КлассификаторСтранМира`, `…НомераГТД`, `…УпаковкиНоменклатуры` / `…УпаковкиЕдиницыИзмерения`, `…ГСВС`, `…НематериальныеАктивы` | общие справочников (`q`, `code`, `owner`, `parent`…) |

**Чтение — как у первой волны:** `GET` списка (итоги, курсор, `appliedFilters`, `X-Organization`) и объекта, подресурсы
документов `/lines` (части; известные заранее — `Товары`, у ОС — `ОС`; полный список — из `$metadata`), `/entries`,
`/movements`, `/history`, `/attachments`. Объект не опубликован в базе — `424 not_published` с подсказкой «добавить в
Состав OData» (`/v1/system/publication` перечисляет их в `notPublished`); публикацию коннектор не делает (DECISIONS2
#8б). Неприменимый к объекту этой базы фильтр — `422 unknown_filter`, как везде.

**Фильтр по строкам табличной части** (новое в `FilterSpec` — `rows`): `item` (`Номенклатура_Key` в «Товары»),
`fixedAsset` (`ОсновноеСредство_Key` в «ОС» / «ОсновныеСредства»), `intangibleAsset` (`НематериальныйАктив_Key` в
«НематериальныеАктивы» / «НМА»). Есть реквизит в шапке объекта этой базы — отбор по шапке. Иначе ядро читает набор
строк части `<Объект>_<Часть>` (`$filter` по колонке, `$select=Ref_Key`, до 5 000 строк) и отбирает документы: до 20 —
`Ref_Key eq …` в `$filter` 1С, больше — на коннекторе (как перечисления), итоги и курсор — по отбору. Значения нет ни в
одной строке — `200` и `[]`; строк больше 5 000 — `422 invalid_value` (неполный список не отдаётся); нет ни реквизита в
шапке, ни части с колонкой — `422 unknown_filter`. В `/v1/schema` у такого фильтра — `table` и `applicable` по
`$metadata` базы.

**Подсказки проводок.** `GET /v1/schema/{документ}` отдаёт `postingHints` из справочника KZ (`KZ_FLOW`): типовая схема,
блок, ожидаемые счета, особенности заполнения, значения перечислений шапки, нормы — с пометкой «проводки делает 1С при
проведении, API их не считает». Есть у всех десяти документов уровня A и у документов первой волны с описанием в
`KZ_FLOW`; фактические проводки — `GET /{id}/entries`.

**OpenAPI** — 32 новых пути (`docs/openapi.json`, 287 путей), фильтры — параметрами запроса из реестра.

**Стенд** (`src/scripts/live-rest.ts`, сценарий «PR 6»; только чтение, ни одного предпросмотра): для каждого из 16
ресурсов `GET` списка — `200` или `424 not_published` (иное, в т.ч. `501`, — провал); у документов — `postingHints` в
`/v1/schema`; у опубликованного — первый объект (не № 16): `GET /{id}`, у документа `/lines` и `/entries`, и при части
«Товары» — `?item=<товар первой строки>` находит этот документ (проверка набора строк части на настоящей 1С);
`/v1/system/publication` — уровня A нет в `planned`. Последняя строка отчёта — таблица «ресурс = да (N) /
not_published» для описания PR.

**Тесты:** `rest-wave2-read.test.ts` (подставная 1С): все 16 ресурсов — `200` или `424` (список и объект), индекс и
`publication`; список, объект, строки, `/entries`, `/movements` перемещения; склады шапки и синоним; `item` — по набору
строк (документы с товаром, итоги, пусто — `[]`, не GUID — `422`), больше 20 документов — отбор на коннекторе
постранично без длинного `$filter`, больше 5 000 строк — `422`; `intangibleAsset` по шапке без чтения строк,
`fixedAsset` без части — `422 unknown_filter`; запись — `405`, действие — `404`; справочник стран; `/v1/schema` —
`table`/`applicable` фильтра и `postingHints` у всех десяти документов. `core-registry.test.ts` — волна, методы,
фильтры, группы, resolve; `core-engine.test.ts`, `rest-router.test.ts` — `501` теперь у ресурса уровня B, у уровня A —
`424`; `live-rest.test.ts` — `LEVEL_A_READS`, `levelAVerdict`.

### Волна 2, PR 7 — запись уровня A второй волны

Ресурсы уровня A (DECISIONS2 #7) пишутся так же, как первая волна, через существующий движок и журнал операций (PR 1):
любой мутирующий запрос — предпросмотр `202` с `operationId`, записывает только confirm с `X-Confirm-Token` бэкенда,
через шлюз `onec.request` — только предпросмотр (confirm `403`). Зарплатные и налоговые документы второй волны записи не
получили (DECISIONS2 #7, #13): запись — `405 method_not_allowed`, чтение — `501 resource_planned` до PR 8.

| Ресурсы | Методы | Действия | Права (`ODATA_HTTP_WRITE_TOOLS`) |
|---|---|---|---|
| 10 документов: `goods-transfers`, `goods-surplus`, `inventory-counts`, `supplier-returns`, `additional-costs`, `fixed-asset-acceptance`, `fixed-asset-disposal`, `intangible-receipts`, `intangible-acceptance`, `price-settings` | `POST` (черновик), `PUT`, `PATCH` (`postedPolicy=repost`), `DELETE` (пометка), `/lines` (PR 2) | `post`, `unpost`, `restore`; `copy` — `501` с `useTool` | `create_document` / `update_document` / `post_document` / `mark_for_deletion` |
| `catalogs/securities` | `POST`, `PATCH`, `DELETE` | `restore` | создание — `write.catalog.create_security`; правка — `write.entity.update_entity` |
| `catalogs/countries`, `customs-numbers`, `packages`, `item-gsvs`, `intangible-assets` | `POST`, `PATCH`, `DELETE` | `restore` | `write.entity.update_entity` (своего инструмента создания нет) |

**Правила предметной области.** Коннектор ничего не считает и не подставляет; что именно — новое поле реестра
`writeNotes`: заметки карточки предпросмотра (создание, правка, `/lines`, проведение), `writeNotes` в
`/v1/schema/{ресурс}` и описание `POST` в OpenAPI.
- `goods-transfers`, `goods-surplus`, `supplier-returns`: себестоимость 1С берёт при проведении, оценку излишков и суммы
  возврата задаёт клиент — API суммы не подставляет.
- `fixed-asset-acceptance`, `fixed-asset-disposal`, `intangible-acceptance`: амортизацию и остаточную стоимость считает 1С
  (закрытие месяца, проведение) — API не считает.
- `inventory-counts`: проводок нет; создание и правка без ограничений; учётные остатки API не подставляет.
- `price-settings`: цены пишутся только этим документом — регистр `item-prices` остаётся только для чтения.
- **`additional-costs` (DECISIONS2 #8а — коннектор не распределяет):** сумму доп. расходов (`Сумма` шапки; `amount`
  ведёт на неё) задаёт клиент — без неё создание `422 missing_fields`, ноль или не число — `422 invalid_value`.
  Строки без `СуммаРаспределения`/`СуммаРаспределенияНДС` — документ **без распределения**, в карточке заметка
  «распределите в 1С („Распределить“) до проведения». Распределение, присланное клиентом, сверяется с шапкой (сумма
  строк = `Сумма`, НДС строк = `СуммаНДС`): не сошлось — `422 invalid_value` (`header`, `distributed`), в 1С ничего не
  уходит. Сверка — та же при `PUT`/`PATCH` (шапка или строки; документ перечитывается целиком) и при `/lines/Товары`;
  итог документа из `Сумма` строк при построчной правке не собирается (это база распределения, а не расход).
- `securities`: дубль по наименованию (без регистра) или коду — `422 invalid_input` с `Ref_Key` существующего, похожие —
  предупреждение `similar_names` (та же проверка, что у `write.catalog.create_security`); без наименования — `422
  missing_fields`.

**Карточка предпросмотра.** У документов с описанием в `KZ_FLOW` (все десять уровня A и документы первой волны) —
`card.postingHints` при создании, правке и проведении: `postings` (типовая схема), `expectAccounts`, `noPostings`,
`note` «проводки делает 1С при проведении, API их не считает» — подсказка, не расчёт; фактические — `GET /{id}/entries`.
У пометки, отмены проведения и снятия пометки подсказок и правил нет.

**OpenAPI** (`docs/openapi.json`, 287 путей): у 16 ресурсов — операции записи (`202 Operation`), в описании `POST` —
правила ресурса.

**Стенд** (`src/scripts/live-rest.ts`, сценарий «PR 7»; DECISIONS2 #11 — только ZZ-TEST, № 16 не трогаем):
неопубликованный на Aru ресурс — отметка «только юнит-тесты» (публикацию не делаем, #8б);
- `goods-transfers` ZZ-TEST: строка — копия строки проведённого перемещения базы (образец только читается), количество 1
  → confirm `201` → повтор `replayed` → при двух складах провести → `PATCH` `409` → `repost` (три шага) → отменить
  проведение. Если 1С не проводит по данным базы (остатки) — отметка без провала (`postRefusedByData`), repost пропущен;
- `inventory-counts` ZZ-TEST (склад базы, без строк) — тот же путь с проведением;
- `price-settings` ZZ-TEST — цена 1 ₸ только для услуги ZZ-TEST из PR 3 — с проведением;
- `additional-costs`: без суммы — `422`; с суммой 1 — `202` с заметкой «без распределения» → confirm, черновик;
- `fixed-asset-acceptance` — только если в базе есть ОС «ZZ-TEST» (вопрос 11): черновик без проведения;
- `securities`: «ZZ-TEST … ценная бумага» → `201` → то же имя — `422` → `PATCH` наименования;
- уборка: всё созданное — непроведено и помечено на удаление. Белый список стенда (`STAND_WRITE_TOOLS`) дополнен
  `write.catalog.create_security` и `write.entity.update_entity`.

**Тесты** (подставная 1С): `rest-wave2-write.test.ts` — для `goods-transfers`, `fixed-asset-acceptance`,
`price-settings` весь путь: предпросмотр (правила, `postingHints`, `equivalentTools`, в 1С ничего) → confirm `201`
(черновик, строки пронумерованы) → повтор без дубля → post (подсказки в карточке) → `PATCH` проведённого `409` →
`repost` → unpost → пометка; права (`writeToolsFor`, белый список — `write_not_allowed`, confirm `403`); `copy` — `501`;
ценные бумаги — дубль по имени и по коду `422`, похожие — `similar_names`, без имени — `422`, правка и пометка; страны —
`update_entity`; доп. расходы — без суммы `422`, без распределения (заметка, в 1С без `СуммаРаспределения`),
распределение клиента сошлось / не сошлось, правка шапки при распределённых строках, `/lines/Товары` — та же сверка и
без `СуммаДокумента`. Обновлены `core-registry` (методы, действия, `writeNotes`, зарплатные и налоговые — только
чтение), `rest-wave2-read` (запись уровня B — `405`, только чтение), `live-rest` (`STAND_WRITE_TOOLS`, `postRefusedByData`, «PR 7»).

### Волна 2, PR 8 — только чтение уровня B второй волны

> С 24.12.2026 документы уровня B, которые заполняет бухгалтер, пишутся через REST: без MCP создать их было нечем
> (DECISIONS2 #7 и #13 в этой части отменены); карточки, которые ведёт бухгалтер, правятся и помечаются на удаление.
> Только чтение осталось у расчётов 1С, ЭДВС, классификаторов и регистров.

В индексе не осталось `planned`: 55 ресурсов уровня B (11 справочников, 4 документа, ЭДВС, 17 регистров, 20 зарплатных
документов и 2 зарплатных справочника) читаются как первая волна — `200` или `424 not_published` с подсказкой «добавить
в Состав OData» (публикацию коннектор не делает, DECISIONS2 #8б), но не `501`. Вместе с уровнем A (PR 6–7) — все 71
ресурс второй волны PLAN2 §1.4. `501 resource_planned` (код и якорь остаются) реестр больше не отдаёт.

| Ресурсы | Методы | Запись |
|---|---|---|
| классификаторы, расчёты 1С, ЭДВС | `GET` списка и объекта, подресурсы как у первой волны (`/lines`, у документов `/entries`, `/movements`, `/history`, `/attachments`) | `POST`/`PUT`/`PATCH`/`DELETE`, `/lines` — `405 method_not_allowed` (`allow: ["GET"]`), действия — `404 action_unknown` (действий нет) |
| 17 регистров | `GET` списка записей | `GET /{id}` и запись — `405`, «регистры меняются проведением документов» |

**Почему только чтение** — новое поле реестра `readOnlyNote`: подсказка `405` (`detail`), `readOnlyNote` в
`/v1/schema/{ресурс}`, описание `GET` в OpenAPI. Тексты: классификатор;
**«Только чтение: расчёт 1С»** у `single-payment-calculations`, `penalty-calculations`,
`routine-operations`, `ipn-opv-tax-deductions` (DECISIONS #1). У расчётов ЕП и пени — `calculatedTables`
(`ИсчисленныйЕП`, `Удержания`; `ИсчислениеПени` — имена из `payroll-sums.ts` и `KZ_FLOW`), в схеме — `calculatedBy1c`.
ЭДВС: `useEndpoint: /v1/workflows/kitting-edvs` в `405` (запись ЭДВС через OData запрещена, `capabilities.ts`);
`Location` ЭДВС из сценария PR 5 теперь читается (`GET /v1/e-docs/virtual-warehouse-docs/{id}` — `200`/`424`).

**Регистры — только записи** (режимы `balance`/`turnover` не делаются, итоги не считаются, `limit ≤ 500`). Регистр,
подчинённый регистратору (в `$metadata` у объекта есть `RecordSet`), читается набором записей `<Регистр>_RecordType`
(`Period`, `Recorder`, `LineNumber`, `RecordType`, измерения, ресурсы — в `attributes`); независимый регистр сведений —
сам объект (как у регистров первой волны). Новое в ядре — `recordsEntitySet` (`engine.ts`), им же пользуется
`/v1/schema` (поля записей, `entitySet` = `_RecordType`); публикация — по самому объекту регистра. Отборы: общие
(`from`/`to` по `Period`, `recorder`, `organization`), измерение именем 1С (`?Склад_Key=…`), у складских регистров —
`item` и `warehouse`, у `item-accounts`/`item-gsvs-details` — `item`.

**OpenAPI** — 93 новых пути (`docs/openapi.json`, 380 путей): у справочников и документов уровня B — список и объект, у
регистров — список; операций записи нет.

**Стенд** (`src/scripts/live-rest.ts`, сценарий «PR 8»; только чтение, ни одного предпросмотра): для каждого из 55
ресурсов (`LEVEL_B_READS`) `GET ?limit=1` — `200` или `424 not_published` (иное, в т.ч. `501`, — провал); у
опубликованного справочника/документа — первый объект (не № 16) по id; `POST` в расчёт ЕП, депонирование, НДС за
нерезидента и ЭДВС — `405` (до 1С не доходит); `/v1/system/publication` — `planned` пуст. Последняя строка — таблица
«ресурс = да / not_published» для описания PR.

**Тесты** (подставная 1С): `rest-wave2-level-b.test.ts` — все 55 ресурсов `200` или `424` (список и объект), индекс без
`planned`, `publication`; регистр накопления — чтение только `_RecordType` (объект с `RecordSet` не запрашивается),
`item`, `warehouse`, измерение именем 1С, `from`, `recorder`, `mode=balance` — `422`; регистр сведений без регистратора —
сам объект; `GET /{id}` регистра и запись — `405`; расчёт ЕП — список, объект, строки; `POST`/`PATCH`/`DELETE`/`PATCH
lines` — `405` «Только чтение: расчёт 1С», в 1С ничего, `calculate` — `404`; схема — `readOnlyNote`, `calculatedBy1c`,
`postingHints`; зарплатный и налоговый документ — свои причины; ЭДВС — объект `200`, запись `405` с `useEndpoint`;
схема регистра — поля `_RecordType`. Обновлены `core-registry` (ни одного `wave: 2`, 55 ресурсов уровня B только для
чтения с причиной, регистры — `list`), `core-engine`, `rest-router` (уровень B — `424`, а не `501`), `live-rest`
(`LEVEL_B_READS` — 55, вместе с уровнем A — 71).

### Волна 2, PR 9 — вложения `POST …/attachments`

Вместо `501` у `POST /v1/{group}/{resource}/{id}/attachments` — предпросмотр (`202`, `operationId`) прикрепления файла
к объекту; записывает, как всё остальное, только confirm с `X-Confirm-Token` бэкенда, через шлюз `onec.request` —
только предпросмотр (confirm `403`). Решение владельца — DECISIONS2 #3 (в коннекторе, с предпросмотром и
подтверждением; типы pdf, jpg, png, xls/xlsx, doc/docx, xml, zip, txt; 10 МБ). Образца `attach_files` из rag-buh нет,
пробы на Aru из бокса нет (нет доступа к 1С) — устройство по метаданным БСП «ПрисоединенныеФайлы» и тому, что уже есть в
репозитории (`read.files.*`, расширение `extensions/1c-print-attachments`); живую проверку делает стенд (ниже).

| Запрос | Ответ |
|---|---|
| `POST …/{id}/attachments` с телом `{"name": "Счёт 12.pdf", "contentBase64": "…", "description": "…"}` | `202` операция вида `attachment` |
| confirm | `201`, `Location: …/{id}/attachments/{fileId}` (`fileId` = `plannedId`), `data.attachment`, `data.contentCheck` |
| `GET …/{id}/attachments/{fileId}` | те же байты (двоичный ответ, как раньше) |
| `PUT`/`DELETE …/attachments/{fileId}`, `PATCH …/attachments` | `405` — удаления и замены файла через REST нет (PLAN2 §5) |

**Проверки тела — до обращения к 1С** (`src/core/attachments.ts`, `parseAttachmentBody`): поля только `name`,
`contentBase64`, `description` (иное — `422 unknown_field`); `name` — имя с расширением до 150 символов без пути и
`\ / : * ? " < > |` (`422 invalid_value`); расширение не из списка — **`415 unsupported_media_type`** (новый код, якорь
в разделе 9, `allowedValues` — список); **тип по сигнатуре** содержимого: `%PDF-`, PNG, JPEG (`FF D8 FF`), ZIP (`PK`) —
zip, а xlsx/docx ещё и с частями `xl/` / `word/`, OLE (`D0 CF 11 E0…`) — xls/doc, XML — текст, начинающийся с `<`, txt
— текст без двоичных байтов; содержимое не того типа, что в имени (PDF как `.png`, exe как `.txt`) — тоже `415`; не
base64 или пустой файл — `422 invalid_value`, нет `contentBase64` — `422 missing_fields`; больше потолка
(`ODATA_REST_MAX_UPLOAD_BYTES`, 10 000 000 байт) — **`413 payload_too_large`** (по длине base64, до декодирования).
HTTP: только у этого маршрута тело до потолка в base64 + 64 КБ (`isAttachmentUpload` в `src/rest/http.ts`), у
остальных — по-прежнему 1 МБ. Параметры запроса — `422 unknown_filter`.

**Владелец и справочник файлов** (`prepareAttachment`): ресурс — с правкой (`PATCH` в реестре: документы и
справочники первой волны и уровня A); у остальных (только чтение, корректировка долга) — `405` с причиной. Объект
читается: нет — `404 object_not_found`, помечен на удаление — `409 deletion_marked`, проведён — можно (документ не
меняется и не перепроводится, пометка в карточке). Справочник файлов — `Catalog_<Объект>ПрисоединенныеФайлы` (как у
`read.files.list_attachments`): не опубликован — `424 not_published` с подсказкой «добавить в Состав OData»
(публикацию коннектор не делает, DECISIONS2 #8б); в `$metadata` нет `ВладелецФайла_Key` или
`ФайлХранилище_Base64Data` (содержимое хранится не в справочнике) — тоже `424`.

**Элемент справочника** (реквизиты БСП; чего нет в `$metadata` этой базы — не отправляется): `Ref_Key` = `plannedId`
(UUID v1, назначен в предпросмотре), `Description` — имя без расширения, `ВладелецФайла_Key` (и `ВладелецФайла_Type`,
если поле составное), `Расширение`, `Размер`, `ДатаСоздания` (время Казахстана), `ДатаМодификацииУниверсальная` (UTC),
`ТипХраненияФайла = ВИнформационнойБазе`, `Описание` — `description`; содержимое — `ФайлХранилище_Base64Data` (байты
файла в base64, как их отдаёт `read.files.get_attachment`).

**Предпросмотр:** `card.title` («Реализация товаров и услуг: прикрепить файл «Счёт 12.pdf»»), `card.attachment` —
`name`, `size`, `sha256`, `contentType`, `extension`, `owner {id, path, resource}`, `filesCatalog`; `plannedId`,
`location` будущего файла; `changes` — «Новый файл … (N байт)»; `payload` — реквизиты элемента **без содержимого**;
`card.notes` — тип проверен по содержимому, размер и sha256, документ не меняется, удаления через REST нет. Права — как
у справочника без своего инструмента создания: `equivalentTools: ["write.entity.update_entity"]` (белый список
`ODATA_HTTP_WRITE_TOOLS`, `READ_ONLY`, `writable` — `writeBlocked` в предпросмотре и `403` на confirm). Тот же файл
(имя, sha256, описание, объект) в течение 10 минут — прежняя операция; `Idempotency-Key` с другим файлом — `422`.

**Байты в журнале операций** (PR 1): в операции и её файле — только sha256; содержимое — отдельным файлом
`op_<id>.blob` рядом с `op_<id>.json` (0600, AES-256-GCM тем же ключом `.snapshot-key`, метка — id операции; в памяти —
своя карта у `MemoryOperationStore`). Живёт, пока операцию можно выполнить (`preview`, `executing`, `outcome_unknown`):
после результата (`applied`, `failed`) и отмены удаляется сразу, истёкший предпросмотр и осиротевший файл — уборкой
(при старте и раз в час); файл операции другого процесса на том же томе не трогается. Поэтому предпросмотр переживает
перезапуск (confirm после перезапуска пишет тот же файл).

**Confirm** (`executeAttachment` в `operations.ts`): байты из журнала сверяются с sha256 предпросмотра (нет или не те —
`409 operation_conflict`, операция `failed`, в 1С ничего, нужен новый предпросмотр) → POST элемента с назначенным
Ref_Key и `ФайлХранилище_Type: application/octet-stream` рядом с содержимым (без типа 1С — `400`; живой прогон на Aru,
отклонение 111) (сверка клиента OData после потерянного ответа — по нему же, без сравнения содержимого) → **перечитывание**
`ФайлХранилище_Base64Data` из 1С и сравнение sha256 (`attachmentBytes`: сырые байты или упакованные deflate):
`data.contentCheck = {verified, sha256Match, size, decoded?}`; не совпало или не читается — всё равно `201` (файл
записан), но с `instruction` «откройте файл в 1С; повторно не отправляем». Потерянный ответ — `outcome_unknown`
(байты сохраняются); повтор confirm сначала читает файл по `plannedId`: есть — `201` (`reconciled`) без второго POST,
нет — отправка с той же ссылкой. Повтор завершённой — `replayed: true`.

**Описание:** `GET /v1/schema/{ресурс}` с правкой — `attachments: {list, upload: {method, path, body, types, maxBytes,
note}}`; OpenAPI — `POST /v1/{group}/{resource}/{id}/attachments` на группу (перечень ресурсов с правкой), тело
`AttachmentBody`, ответы `202`, `413` (`PayloadTooLarge`), `415` (`UnsupportedMediaType`) и ошибки записи; у
`Operation.kind` — `attachment` (`docs/openapi.json`, путей по-прежнему 380 — метод добавлен к пути списка вложений).
Описание `onec.request` упоминает вложения.

**Стенд** (`src/scripts/live-rest.ts`, сценарий «PR 9»): реализация ZZ-TEST (черновик) → файл `.exe` — `415`, PDF под
именем `.png` — `415`, файл 10 000 001 байт — `413` (в 1С ничего) → PDF `ZZ-TEST PR9.pdf` (маленький настоящий PDF с
меткой стенда в тексте) — `202` (вид, имя, размер, sha256, `plannedId`); справочник файлов реализаций не опубликован
(`424`) — отметка «только юнит-тесты» → **перезапуск** → confirm `201`, `Location` файла, `contentCheck.verified` →
`GET` файла — те же байты (sha256) → повтор confirm — `replayed`, файл один. Уборка: файл помечается на удаление
**MCP-инструментом** `write.entity.mark_for_deletion` того же процесса (`/mcp`, предпросмотр → confirm с `operationId`),
перед пометкой — владелец ZZ-TEST (перечитывается, не № 16) и «ZZ-TEST» в имени файла; документ — как всё созданное
(непроведён, пометка). Защиты: прикрепляет только файл с «ZZ-TEST» в имени к объекту ZZ-TEST (`guardAttachmentBody`,
`guardedObjectPath` — владелец и для `…/attachments`). Именно стенд — проба формата хранилища 1С (план, шаг 0): байты,
отданные `GET` после записи, должны совпасть.

**Тесты** (подставная 1С): `rest-attachments.test.ts` — разрешённые типы, сигнатуры (pdf, png, jpg, zip/xlsx/docx,
xls/doc, xml с BOM, текст, exe), `415` (расширение, без расширения, PDF как `.png`, docx без `word/`, exe как `.txt`),
`413` до декодирования, `422` (не base64, пустой, путь в имени, лишнее поле, нет содержимого), base64 с переносами,
`ODATA_REST_MAX_UPLOAD_BYTES`; на обеих реализациях хранилища: предпросмотр (карточка, payload без содержимого, в 1С
ничего, байты в журнале) → confirm `201` (POST с назначенным Ref_Key и содержимым, документ не менялся, байты удалены) →
`GET` файла — те же байты, список вложений → повтор `replayed` без второго POST; дедупликация и `Idempotency-Key`;
отмена удаляет байты; потерянный ответ (не записан — повтор пишет один раз; записан — досверка без POST); 1С хранит
упакованно — `verified` с `decoded: inflated`, пустое содержимое — `201` с инструкцией; байты пропали — `409`, в 1С
ничего; проведённый владелец — можно, помеченный — `409`, нет — `404`, не GUID — `422`; справочник не опубликован / без
`ФайлХранилище` — `424`; реквизиты по `$metadata`; ошибки тела до 1С (ни одного GET); `405` (корректировка долга, PUT /
DELETE файла, PATCH списка); шлюз — confirm `403`; белый список и read-only база; схема и OpenAPI; журнал на диске —
перезапуск между предпросмотром и confirm, нет открытых байтов и описания в файлах, `.blob` удалён после результата и
уборкой после истечения, чужой ключ не расшифровывает. `rest-http.test.ts` — тело вложения больше 1 МБ принимается,
сверх потолка — `413`, байты не в логе, `ODATA_REST_MAX_UPLOAD_BYTES` в `restOptionsFrom`. `live-rest.test.ts` —
защиты PR 9, PDF стенда.

### Итог волны 2 (PLAN2 PR 1–9)

| PR | Что сделано | Где |
|---|---|---|
| 1 | Журнал операций REST на диске (`/data/rest-operations`, шифрование, замки, сроки 7 дней / год), якоря кодов ошибок, стенд `npm run test:live:rest` | `operation-store.ts`, раздел 9, `live-rest.ts` |
| 2 | Построчная правка `POST`/`PATCH`/`DELETE`/`PUT …/lines/{table}[/{n}]`; суммы строки присылает клиент (DECISIONS2 #4) | `prepareLines` |
| 3–5 | Сценарии `quick-invoice`, `quick-sale`, `reconciliation`, `services-receipt`, `import-receipt` (+ `copy-import-item`), `kitting-edvs` — вызов проверенных MCP-инструментов; `needs_input` без операции (#5), `batchKey` — `422` (#6) | `workflows.ts`, `tool-caller.ts` |
| 6–8 | Все 71 ресурс второй волны читаются (`200`/`424`, `planned` нет); уровень A пишется (черновик → провести, доп. расходы без распределения — #7, #8а); уровень B, налоговые и зарплатные — только чтение (#7, #13) | `resources.ts`, `write-rules.ts` |
| 9 | Вложения `POST …/attachments`: тип по сигнатуре, 10 МБ, предпросмотр → confirm (#3) | `attachments.ts` |

Не делались по решению владельца: PR 10–11 (действия-инструменты `copy`/`create-based-on`/…, проводки ручной операции
— DECISIONS2 #12), публикация объектов в OData (#8б — неопубликованное покрыто юнит-тестами), доработка rag-buh. Живой
прогон всех сценариев стенда на Aru Market — оркестратор после этапов (из бокса доступа к 1С нет).

### Волна 2 — живой прогон стенда на Aru Market (16.12.2026) и исправления

Оркестратор прогнал `dist/scripts/live-rest.js` на коммите `9364aae`: **171 из 176**, помечено на удаление 13 из 13
(№ 16 не тронут). Пять провалов и что сделано (один коммит «Волна 2: исправления по живому прогону на Aru»):

| # | Провал | Причина | Исправление |
|---|---|---|---|
| 1 | PR 9: confirm `POST …/attachments` → `422 onec_rejected` | **Баг коннектора.** 1С не принимает двоичное поле без поля типа: POST `Catalog_РеализацияТоваровУслугПрисоединенныеФайлы` с `ФайлХранилище_Base64Data` → `400` «Для свойства 'ФайлХранилище_Base64Data' составного или бинарного типа не найдено поле с указанием типа!» (проверено оркестратором напрямую). С `"ФайлХранилище_Type": "application/octet-stream"` → `201`, а `GET …?$select=ФайлХранилище_Base64Data,ФайлХранилище_Type` отдаёт тот же base64 (sha256 совпал) | `executeAttachment` (`operations.ts`) шлёт `ФайлХранилище_Type: application/octet-stream` рядом с содержимым (`FILE_CONTENT_TYPE` в `attachments.ts`). Тип ставит запись, а не план — его получат и предпросмотры, сохранённые в журнале до исправления. Сверка созданного (`client.create`) не сравнивает ни содержимое, ни его тип: содержимое проверяет перечитывание (`readBackCheck` — сырые base64-байты → `verified: true`). Подставная 1С теперь отвечает `400`, как Aru, на любое `…_Base64Data` без `…_Type` |
| 2 | PR 1: «лог старта: rest operations restored» не найден | **Окружение стенда.** Стенд запускает коннектор с `stdin: ignore` (не TTY); логгер (`src/logger.ts`) считает такой процесс stdio-клиентом и пишет в `<tmpdir>/1c-odata-mcp/server.log`, а не в stderr. В Docker-образе это закрыто `MCP_LOG_STDERR=1` (Dockerfile), у стенда переменной не было. Сама строка пишется всегда (`startRestOperations`, файловый журнал всегда даёт отчёт) | `connectorEnv` стенда — как у образа, с `MCP_LOG_STDERR=1`; выбор назначения логгера — чистая функция `logTarget`. Сбор лога стенда — целыми строками (кусок трубы мог разрезать JSON-строку). Проверка **строже**: строка разбирается как JSON pino, нужна строка на каждый старт и `loaded ≥ 1` после перезапусков |
| 3 | PR 4: `POST /v1/workflows/services-receipt` → `200 needs_input` | **Поведение коннектора верное** (DECISIONS2 #5). Договор ни при чём: без `contractRef` инструмент лишь пишет заметку «без договора 1С не проведёт». У счёта 7210 на Aru есть субконто «Статьи затрат», а тело стенда не передавало `costArticle` — `write.purchase.create_services_receipt` на предпросмотре отвечает `ready:false` с вопросом «укажите статью затрат для счёта 7210 (БУ), субконто N» | Стенд печатает, чего не хватило (вопросы `needs_input`), отдельной проверкой подтверждает «операции нет, вопросы перечислены» и отвечает: `costArticle` — статья затрат базы «ZZ-TEST …», иначе первая статья (`/v1/catalogs/cost-items`, только чтение; новых объектов не создаёт). Другие вопросы стенд не угадывает — печатает их, проверка `202` проваливается с текстом вопросов |
| 4 | PR 7: «goods-transfers: образец — проведённое перемещение со строкой не найден» | **Нет данных на базе** (на Aru проведённых перемещений нет: `goods-transfers=да (0)`) | Новый статус стенда `○ … пропущено (нет данных на базе): <причина>` (`t.skip`): не «✓» и не «✗», в итоге — отдельный счёт (`Итог: X из Y прошли; пропущено (нет данных на базе): Z; …`), код возврата не портит. Так же — «inventory-counts: склад базы» (складов нет). Строку перемещения из другого складского документа стенд не собирает (необязательно по заданию; запись перемещения покрыта юнит-тестами `rest-wave2-write.test.ts`) |
| 5 | PR 9: `contentCheck.verified` | Следствие п. 1 (записи не было) | После п. 1: подставная 1С хранит `ФайлХранилище_Type` и тот же base64 — `contentCheck = {verified: true, sha256Match: true, size}` |

Защиты стенда не менялись (только Aru, только ZZ-TEST, № 16 — никогда). Тесты: `rest-attachments.test.ts` — тело POST
файла с `ФайлХранилище_Type`, подставная 1С без типа — `400` как Aru, `verified: true`, тип не в плане и предпросмотре;
`live-rest.test.ts` — настоящий дочерний процесс с `stdin: ignore`: со средой стенда строка `rest operations restored`
в stderr, без `MCP_LOG_STDERR` — только в файле (причина провала), разбор строк старта, вопросы `needs_input` и ответ
статьёй затрат, итог со статусом «пропущено».

**CI на Node 20 (коммит «Волна 2: тест лога стенда совместим с Node 20 (CI)»).** Дочерний процесс этого теста
импортировал `src/logger.ts`; Node 20 не умеет снимать типы (локально Node 24 — проходило), и CI упал
(`expected 1 to be +0`). Теперь процесс берёт собранный `dist/logger.js` (в CI и у оркестратора build идёт до test),
как `startup.test.ts` — `dist/index.js`. Проверка не ослаблена: код выхода обоих запусков, строка в stderr со средой
стенда, без `MCP_LOG_STDERR` — только в файле. Без `dist/logger.js` проверка дочернего процесса явно пропускается
(`it.skipIf`, в названии — «нужен dist/logger.js: npm run build»), проверки `logTarget` и Dockerfile — отдельным
тестом, всегда. Других тестов, где дочерний процесс импортирует `.ts` напрямую, нет (`review-1211` запускает vitest,
он сам транслирует TS; `startup` — `dist/index.js`; остальные — `pdftotext`, `git`, Python).

### Допустимые значения полей в схеме (17.12.2026) — акт сверки целиком через REST

Цель — чтобы агент проводил акт сверки только через `onec.request` / `onec.schema`, не через `write.*` / `read.*`, и по
схеме видел, что можно передать в каждое поле.

- `GET /v1/schema/{ресурс}` с подключением: у реквизитов (`attributes`) и у колонок табличных частей
  (`tables[].columns`, новое) — допустимые значения из `$metadata` этой базы (`src/core/field-values.ts`):
  ссылка — `ref` (ресурс API цели, напр. `catalogs/users`), `valuesFrom` (GET-путь поиска вариантов) и `accepts`;
  ссылка на объект без ресурса — `refOnec`; перечисление — `enum` и `allowedValues`; составное поле — `composite`
  (поле `<имя>_Type`). Запросов к данным нет, только `$metadata`. Общее для всех ресурсов, не только для акта.
- Сценарии: у полей тела — `x-values` (`WorkflowDef.fieldValues`): `ref`, `accepts`, `lookup` (GET и параметры;
  `{поле}` — значение уже выбранного поля), `dependsOn`, `default`. Для `reconciliation`: `organization` (с
  подключением — организации базы в `allowedValues` и `options` с id и БИН), `counterparty`
  (`GET /v1/catalogs/counterparties?q=`), `contract` (`GET /v1/catalogs/contracts?owner={counterparty}&organization={organization}`,
  после контрагента и организации), `from` / `to` (умолчания). Попадает и в `docs/openapi.json`.
- У `reconciliation-acts` — `writeNotes`: новый акт — `POST /v1/workflows/reconciliation`, прямой POST строк не
  заполняет; правка готового — по `attributes` и `tables[].columns`.

Путь агента для акта сверки: `GET /v1/schema/reconciliation` → (при необходимости) `GET /v1/catalogs/counterparties?q=`
и `GET /v1/catalogs/contracts?owner=…&organization=…` → `POST /v1/workflows/reconciliation` (202 и карточка; 200
`needs_input` с вариантами) → confirm бэкендом по нажатию → `GET /v1/documents/reconciliation-acts/{id}` и
`GET …/{id}/print/reconciliation`.

### Сценарий `payroll` (17.12.2026) — начисление зарплаты за месяц через REST

Решение владельца: **суммы зарплаты, налоги и удержания считает 1С, коннектор их не считает.** Сценарий создаёт
НЕПРОВЕДЁННЫЙ документ «Начисление зарплаты работникам организаций» (`Document_НачислениеЗарплатыРаботникамОрганизаций`,
ресурс `accruals`) за месяц, как образец Aru Market № 1 от 31.01.2027: шапка — организация, `Date` = последний день
месяца 23:59:59, `ПериодРегистрации` = 1-е число, подразделение, способ отражения (только если задан), ответственный,
комментарий; строки «Начисления» — сотрудник, физлицо, вид расчёта, размер, подразделение, `ДатаНачала`/`ДатаОкончания`
(месяц, обрезанный датой приёма и увольнения). **Без «Результат» и отработанного времени** — их заполняет 1С кнопкой
«Рассчитать» (`POST /v1/payroll/accruals/{id}/actions/calculate` — onec-calc в rag-buh по ref документа, не коннектор).

| Путь | Инструмент | Тело | Документ (`data`) | Печать |
|---|---|---|---|---|
| `POST /v1/workflows/payroll` | `write.payroll.create_payroll_accrual` | `period` (обязательно, `YYYY-MM`), `organization`, `employees`, `accrualKind`, `department`, `reflection`, `responsibleRef`, `comment`, `allowDuplicate` | `accruals` (`data.document` — `{ref, number, date, posted:false}`, `data.period`, `data.employees`) | нет (`printForms: []`) |

**Откуда строки** — то же, что берёт «Автозаполнение» 1С и сервис onec-calc (проверено на проде): проведённые и не
помеченные на удаление документы организации (`Организация_Key eq guid'…' and Posted eq true`):

- «Приём на работу» (`Document_ПриемНаРаботуВОрганизацию`): `РаботникиОрганизации` (`Сотрудник_Key`, `ФизЛицо_Key`,
  `ПодразделениеОрганизации_Key`, `ДатаПриема`) и `ОсновныеНачисления` (`Сотрудник_Key`, `ВидРасчета_Key`, `Размер`) —
  событие на дату приёма;
- «Кадровое перемещение» (`Document_КадровоеПеремещениеОрганизаций`): `РаботникиОрганизации.ДатаНачала` и
  подразделение, `ОсновныеНачисления` с `Действие` («Прекратить» — размер 0);
- «Увольнение» (`Document_УвольнениеИзОрганизаций`): `РаботникиОрганизации.ДатаУвольнения`.

По сотруднику и виду расчёта события не позже конца месяца упорядочиваются; размер на 1-е число — последнее событие
≤ 1-го; изменение внутри месяца открывает новый отрезок; отрезки обрезаются периодом работы (приём — увольнение;
уволен и принят снова — новый период с нового приёма). Строка документа — ненулевой отрезок: `Размер`, `ДатаНачала`
/`ДатаОкончания` отрезка, подразделение из приёма/перемещения на начало отрезка (иначе текущее у сотрудника). Сотрудник
работает в месяце, если по этим документам принят не позже конца месяца и не уволен раньше начала; кадровых
документов по нему нет — даты карточки «Сотрудники организаций».

Запасные источники (пометка в `notes`, у строки `source`): нет событий по сотруднику — набор записей регистра
`InformationRegister_ПлановыеНачисленияРаботниковОрганизаций_RecordType` (регистр подчинён регистратору: у самого
EntitySet только `Recorder`/`RecordSet`, поля `Действие` нет) — последняя активная запись по сотруднику и виду с
`Period` ≤ конца месяца, `Размер` 0 — нет начисления; нет и её — строки последнего проведённого начисления
организации за 12 месяцев (кроме видов «по среднему» — отпуск, больничный). Нет ничего — сотрудник в `skipped` с
предупреждением (передайте `accrualKind`).

«Оклад от обратного» (на руки): сумму на руки 1С держит в `ДополнительныеДанные` строки. Если источник её даёт
(прошлое начисление) — переносится; иначе не заполняется, в предпросмотре предупреждение по таким сотрудникам: сумму
1С рассчитает при «Рассчитать»/«Автозаполнении».

**Поля тела и `x-values`** (`GET /v1/schema/payroll`, попадает и в `docs/openapi.json`):

- `organization` — как у всех сценариев (`X-Organization`, единственная организация, иначе `422 organization_required`);
  с подключением — организации базы в `allowedValues`/`options`.
- `period` — `YYYY-MM`; иной формат — `422 invalid_value` (`field: period`).
- `employees` — массив ФИО (часть) или id; `lookup` — `GET /v1/payroll/employees?q=<ФИО>&organization={organization}&status=all`,
  `dependsOn: [organization, period]`; не задано — все работающие в месяце. Неизвестный или неоднозначный — `422
  invalid_value` / `ambiguous_reference` с `allowedValues` («Имя (id)» работающих в месяце — их можно передать как есть)
  и `options` (`{id, name}`); ничего не создаётся.
- `accrualKind` — id или наименование вида из `GET /v1/payroll/accrual-types?q=` (только начисления зарплаты: отпуск
  и больничный по среднему — `422` со списком допустимых). Заменяет вид плановых начислений: строки (отрезки) и размер —
  основного планового начисления сотрудника.
- Ошибки ввода `employees`, `accrualKind`, `department`, `reflection`: в REST — `allowedValues` (до 50) и `options`;
  в тексте ответа MCP-инструмента — перечень до 30 допустимых значений «имя (id)» (дальше — «и ещё N»).
- `department` — `GET /v1/catalogs/departments?owner={organization}`; подразделение шапки и всех строк.
- `reflection` — `GET /v1/payroll/reflection-methods?q=` (новый ресурс только чтения,
  `Catalog_СпособыОтраженияЗарплатыВРеглУчете`); не задан — `СпособОтраженияВБухучете` не заполняется.
- `allowDuplicate` — `false` по умолчанию.

**Проверки до записи (блокеры).** Предпросмотр с блокерами — `200 needs_input` без операции: `blockers[]` (`code`,
`field`, `message`), `questions[]`, `possibleDuplicates`, `hint`; confirm с ними не проходит (MCP — `409
precondition_failed`, REST — блокер появился после предпросмотра — `412 version_mismatch`, в 1С ничего).

| `code` | Когда |
|---|---|
| `no_employees` | В месяце в организации никто не работает (например, месяц до первого приёма) |
| `employee_not_working` | Выбранный сотрудник принят позже или уволен раньше месяца |
| `nothing_to_accrue` | Ни для одного сотрудника нет строки (нет плановых начислений и прошлого начисления, `accrualKind` не задан) |
| `period_closed` | Даты запрета включены, и конец месяца ≤ общей даты запрета изменения |
| `duplicate_month` | За месяц уже есть начисление зарплаты организации (не помеченное на удаление; документы только с отпуском/больничным по среднему не считаются) — пока не передан `allowDuplicate=true` |

Дата запрета (БСП): `Constant_ИспользоватьДатыЗапретаИзменения` (`Value`) — `false`: запрета нет, пометка «даты запрета
изменения в базе не используются» (в Aru Market так: `Value=false`, одна запись 31.12.1979); `true`: из
`InformationRegister_ДатыЗапретаИзменения` берутся записи `Пользователь = «ДляВсехПользователей»` с пустым `Объект`,
разделом дат запрета или этой организацией — наибольшая `ДатаЗапрета`; конец месяца ≤ неё — блокер `period_closed`.
Личные даты пользователей не проверяются (пометка). Ни константа, ни регистр не опубликованы — пометка «Дата запрета
изменения не проверена», и 1С сама откажет при записи в закрытый период.

Пример предпросмотра (сокращено):

```http
POST /v1/workflows/payroll
{"period": "2027-01"}

202 Accepted
{
  "operationId": "op_…", "status": "preview", "resource": "payroll", "kind": "tool",
  "plannedId": "c5adf560-…", "location": "/v1/payroll/accruals/c5adf560-…",
  "card": {
    "title": "Начисление зарплаты: создать (без проведения)",
    "steps": [{"n": 1, "op": "create", "path": "/v1/payroll/accruals",
               "title": "Начисление зарплаты работникам организаций за месяц (без проведения и без расчёта)"}],
    "organization": {"id": "…", "name": "Aru Market ИП", "source": "single"},
    "summary": {
      "period": "01.2027",
      "employees": [
        {"employee": "Касымова Диана Сериковна", "accrualKind": "Оклад по дням", "size": 600000,
         "department": "Основное подразделение", "startDate": "2027-01-01", "endDate": "2027-01-31", "source": "planned"},
        {"employee": "Новенький Сотрудник", "accrualKind": "Оклад по дням", "size": 300000,
         "startDate": "2027-01-15", "endDate": "2027-01-31", "source": "planned"}
      ],
      "payload": {"Date": "2027-01-31T23:59:59", "ПериодРегистрации": "2027-01-01T00:00:00", "Начисления": […]}
    },
    "possibleDuplicates": [],
    "notes": ["Документ создаётся без проведения; суммы, налоги и удержания рассчитывает 1С: …",
              "Дата запрета изменения не проверена: …"]
  }
}
```

Confirm (бэкенд, `X-Confirm-Token`): `POST /v1/operations/{operationId}/confirm` → `201`, `Location:
/v1/payroll/accruals/{id}`, `posted: false`, `data.document` (`ref`, `number`, `date`, `posted`), `data.period`,
`data.employees`, `data.print: []`. Затем — «Рассчитать» (onec-calc) и проведение в 1С; проверка месяца —
`GET /v1/reports/payroll-month-check?month=YYYY-MM`.

Дубль месяца:

```http
POST /v1/workflows/payroll
{"period": "2027-02"}

200 OK
{"status": "needs_input", "resource": "payroll",
 "blockers": [{"code": "duplicate_month", "field": "allowDuplicate", "message": "За 02.2027 уже есть начисление …"}],
 "possibleDuplicates": [{"ref": "…", "number": "00000000008", "date": "2027-02-28", "posted": true}],
 "hint": "… нужен ещё один документ — повторите POST /v1/workflows/payroll с allowDuplicate=true."}
```

С `allowDuplicate: true` — обычный `202`, в карточке `possibleDuplicates` и предупреждение `possible_duplicate`.

Неизвестный сотрудник:

```http
422 application/problem+json
{"code": "invalid_value", "field": "employees",
 "detail": "Сотрудник организации «Aru Market ИП» «Иванов» не найден(о). …",
 "allowedValues": ["Касымова Диана Сериковна (00000000-…-711)", "Кот Котович (…)", "Новенький Сотрудник (…)"],
 "options": [{"id": "…", "name": "Касымова Диана Сериковна"}, …]}
```

Путь агента: `GET /v1/schema/payroll` → (при необходимости) `GET /v1/payroll/employees?q=…` и
`GET /v1/payroll/accrual-types?q=…` → `POST /v1/workflows/payroll` (`202` и карточка; `200 needs_input` с блокерами)
→ confirm бэкендом по нажатию → «Рассчитать» (onec-calc) → `GET /v1/payroll/accruals/{id}`. У `accruals` —
`writeNotes`: новое начисление месяца — этот сценарий. В `ODATA_HTTP_WRITE_TOOLS` нужен
`write.payroll.create_payroll_accrual`.

### Сценарий `supplier-invoice` (17.12.2026) — счёт на оплату поставщика через REST

Прод за 30 дней: агент создавал «Счёт на оплату поставщика» общим `write.document.create_document` и ошибался в ~40 %
вызовов (73 ошибки): английские и лишние имена полей (`content`, `vatRate`, `vatSum`, `incomingNumber`,
`sumIncludesVat`, `bankAccount`…) — 37; ссылка не найдена (номенклатура по названию из счёта, контрагент по БИН в
`Контрагент_Key`, «Без договора» при нескольких одноимённых, договор по части номера, валюта «Казахстанский тенге») — 24;
составной `СтруктурнаяЕдиница` без типа — 8; объект `{"name": …}` вместо ссылки — 3; «16%» в `СтавкаНДС_Key` — 1.
Сценарий делает всё это сам: НЕПРОВЕДЁННЫЙ `Document_СчетНаОплатуПоставщика` (ресурс `supplier-invoices`) через
`write.purchase.create_supplier_invoice`.

| Путь | Инструмент | Тело | Документ (`data`) | Печать |
|---|---|---|---|---|
| `POST /v1/workflows/supplier-invoice` | `write.purchase.create_supplier_invoice` | `supplier` (обязательно), `lines` (обязательно), `organization`, `contract`, `date`, `incomingNumber`, `incomingDate`, `amountIncludesVat`, `applyVat`, `currency`, `bankAccount`, `paymentCode`, `comment`, `warehouse`, `responsibleRef`, `allowDuplicate`, `total` | `supplier-invoices` (`data.document` — `{ref, number, date, total, posted:false}`, `data.supplier`, `data.contract`, `data.incomingNumber`, `data.lines`, `data.totals`) | нет (`printForms: []`) |

Строка `lines[]`: `nomenclature` (guid, код, название), `content` (содержание услуги), `quantity` (по умолчанию 1),
`unit` (только товары), `price`, `amount`, `vatRate` («16%», 16, «Без НДС», «0%», guid), `vatAmount`, `kind`
(`goods` | `services`). Товары и услуги передаются вместе — коннектор раскладывает их по «Товары» и «Услуги» (вид — из
`kind`, иначе по признаку «Услуга» номенклатуры, без номенклатуры — услуга).

**Синонимы и лишние поля.** В отличие от остальных сценариев тело нормализуется до проверки (`WorkflowDef.normalize`,
тот же код, что у MCP-инструмента до схемы SDK): английские и 1С-имена приводятся к полям инструмента, лишнее поле — не
`422 unknown_field`, а предупреждение `ignored_field` («поле X не используется — пропущено») в `card.warnings`;
переименования — одно предупреждение `autocorrected` со списком. Поля сервера (`confirm`, `operationId`, `database`,
`outputDir`, `batchKey`) — по-прежнему `422 unknown_field`.

| Поле инструмента | Синонимы |
|---|---|
| `supplier` | `counterparty`, `Контрагент`, `Контрагент_Key`, `vendor`, `поставщик` |
| `contract` | `ДоговорКонтрагента`, `ДоговорКонтрагента_Key`, `contractRef`, `договор` |
| `incomingNumber` / `incomingDate` | `НомерВходящегоДокумента`, `numberIncoming`, `invoiceNumber`, `number` / `ДатаВходящегоДокумента`, `invoiceDate` |
| `amountIncludesVat` / `applyVat` | `sumIncludesVat`, `СуммаВключаетНДС` / `УчитыватьНДС` |
| `currency`, `bankAccount`, `paymentCode` | `ВалютаДокумента(_Key)`; `СтруктурнаяЕдиница`, `iban`; `КодНазначенияПлатежа`, `knp` |
| `comment`, `warehouse`, `organization`, `total` | `Комментарий`; `Склад(_Key)`; `Организация`; `СуммаДокумента` |
| `lines` (с `kind`) | `items`; `goods`/`Товары` (`kind=goods`); `services`/`Услуги` (`kind=services`); `tables` create_document |
| строка | `Номенклатура(_Key)`/`name`, `Содержание`, `Количество`, `Цена`, `Сумма`/`sum`, `СтавкаНДС(_Key)`, `СуммаНДС`/`vatSum`, `ЕдиницаИзмерения(_Key)` |

Обёртка `create_document` (`entitySet` счёта поставщика, `fields`, `tables`) принимается; `entitySet` другого документа
— `422`. Объект `{"name": …}`, `{"ref": …}`, `{"guid": …}` вместо значения — значение (guid, затем БИН, код, название).
Числа строкой («11 200,00») и даты «ДД.ММ.ГГГГ» приводятся к числу и `YYYY-MM-DD`; `СтруктурнаяЕдиница_Type`, `LineNumber`,
`Коэффициент` пропускаются молча (их ставит коннектор).

**Поиск по справочникам этой базы** (`x-values` в `GET /v1/schema/supplier-invoice`, поля строк —
`lines.items.properties.*`):

- `supplier` — guid; 12 цифр — БИН/ИИН (`ИдентификационныйКодЛичности`), затем код; «Название (код)»; название — точное
  без регистра, кавычек и ОПФ («Товарищество с ограниченной ответственностью "X"» = «ТОО "X"»), затем вхождение
  (единственное — с предупреждением `approximate_match`). Несколько — `200 needs_input` (`choices`: название, БИН, guid).
  Не найден — тоже `200 needs_input` (не `422`): похожие по написанию и по словам (`options`, `allowedValues`); лучший —
  первым с `recommended: true` (без подстановки), если он единственный сильный по написанию или в его названии все слова
  запроса с точностью до окончаний, аббревиатура — по первым буквам слов («Биржа МФЦА» → «Частная компания «Биржа
  Международного финансового центра «Астана»»). Нет нужного или похожих нет вовсе (БИН/ИИН, guid) — `howTo` и
  `useTool: write.counterparty.create_counterparty` с переданным БИН/ИИН и названием. Пока поставщик не определён,
  договор и счёт организации не проверяются, номенклатура — да (все уточнения одним ответом).
- `contract` — среди договоров этого поставщика с этой организацией (не помеченных): guid, номер и дата («№1 от
  19.12.2025»), номер с хвостом «г.» и без пробелов, часть названия («миниоф56»), «Без договора» (одноимённых несколько —
  вид «С поставщиком»). Не задан — единственный «С поставщиком» или основной договор поставщика; «С поставщиком» нет —
  единственный вида «Прочее» с предупреждением `contract_kind` (так оформлен и образец Aru, 1С записывает — проверено);
  несколько — `needs_input`; только «С покупателем» или договоров нет — тоже `200 needs_input` (не `422`): `howTo` —
  `write.catalog.create_contract` (`counterpartyRef` поставщика, `kind=СПоставщиком`, организация), `useTool`, имеющиеся
  договоры — в `options` для справки (подходит один из них — передать `contract` явно, предупреждение `contract_kind`). Переданный договор не найден (чужой guid, другое название): у поставщика
  ровно один подходящий («С поставщиком», иначе единственный «Прочее») — он с предупреждением `contract_substituted`
  (переданное — в `from`); иначе `200 needs_input` со списком договоров поставщика (`choices[0].options`,
  `allowedValues`, `useTool: write.catalog.create_contract`); договоров с организацией нет вовсе — `needs_input` с `create_contract`. Валюта по
  умолчанию — валюта взаиморасчётов договора.
- `lines[].nomenclature` — guid; код; точное название (без регистра, ё, знаков); все слова запроса в названии; название
  из 2+ слов целиком в запросе (длинное название с моделью) — последние два с предупреждением `approximate_match`.
  Несколько — `needs_input` по строке (`field: lines[i].nomenclature`, варианты — название, код, услуга/товар, guid).
  Не найдена: услуга — строка БЕЗ номенклатуры с `Содержание` = названию и предупреждением `nomenclature_not_found`
  (явная услуга — `kind=services` или строка из `services`/«Услуги» — `nomenclature_not_found_service_content`; 1С
  записывает «Услуги» без `Номенклатура_Key` — проверено на Aru); товар, guid или код — `200 needs_input` по строке:
  похожие позиции (слова названия и написание, до 10), `useTool: write.catalog.create_nomenclature` и подсказка — для
  услуги передать строку без `nomenclature`, только `content`. Единственная позиция, в названии которой есть все
  значимые слова и числа запроса с точностью до окончаний («Стаканы 250мл», «стаканы 250 мл 10 шт» — «Стакан 10 шт
  250мл»), не подставляется: `200 needs_input` и без `kind` (явной услуге — только если кандидат — услуга), она первая
  в `options` и `questions[].options` с `recommended: true`. Услуга только с `content`, совпадающим с номенклатурой, — номенклатура
  подставляется (`nomenclature_from_content`). `Содержание` услуги с номенклатурой — её полное наименование, как форма 1С.
- `lines[].vatRate`, `currency`, `bankAccount`, `warehouse`, `lines[].unit`, `organization` — по справочникам базы;
  неизвестное — `422` с полным списком (до 30) в `allowedValues`. Ставка словами («16 %», «НДС 16», `0.16`, `16`)
  нормализуется; не найденная в справочнике — см. «Суммы и НДС». `bankAccount` — счёт ОРГАНИЗАЦИИ, с которого платят
  (`СтруктурнаяЕдиница` + `СтруктурнаяЕдиница_Type = StandardODATA.Catalog_БанковскиеСчета`): IBAN, часть, guid; по
  умолчанию — основной счёт в валюте счёта. Счёт самого поставщика — предупреждение `supplier_bank_account` и счёт
  организации; счёт третьего лица, неизвестный IBAN или несколько подходящих — `200 needs_input` (`field: bankAccount`,
  варианты — открытые счета организации, основной первым с `main: true`; чей это счёт — в `reason`); открытых счетов у
  организации нет — `422`. Склад (только товары) — заданный, единственный или «Основной склад».

**Суммы и НДС.** Только `amount` — количество 1 и цена = сумма; `quantity` и `price` — сумма = их произведение; цена и
сумма без количества — количество = сумма / цена. Сумма строки главная: `quantity × price` расходится с `amount` больше
чем на 0,01 — цена = сумма / количество, как форма 1С при вводе суммы, и предупреждение `price_recalculated` (`from` —
переданная цена, `to` — новая; прод: 266 × 680,08 = 180 901,28 при сумме 180 900). Частный случай — цена без НДС, сумма с
НДС (`amount ≈ quantity × price × (1 + ставка/100)` при `amountIncludesVat=true`, прод: 30,6 × 13 971,77 × 1,16 =
495 942,1) — так же, с пояснением в тексте. `422` — только если нет ни `amount`, ни `price`, или итог ≤ 0.
`applyVat` по умолчанию — есть ли в строках ставка или сумма НДС; ставка строки — заданная, номенклатуры, иначе 16 %
(`vat_rate_default`), при `applyVat=false` — «без НДС»; ставка при `applyVat=false` — `422 conflicting_params`.
Ставка по `vatAmount` (`vat_rate_inferred`): ставка не задана, а по номенклатуре или по умолчанию НДС не сходится
(например, номенклатура «без НДС»), или переданная ставка не найдена в справочнике (guid из другой базы, «20%») —
процент из отношения `vatAmount` к сумме строки (в т.ч. — `r/(100+r)`, сверху — `r/100`) и ближайшая ставка базы
(±0,5 п.п. или ±1 тенге НДС); прод: 518,4 от 3 758,4 → 16 %. guid ставки не найден и `vatAmount` нет — ставка
номенклатуры, иначе 16 % (`vat_rate_substituted`); текст, не найденный и без `vatAmount`, — `422`.
`vatAmount` не задан — по ставке и `amountIncludesVat` (по умолчанию `true`: «в т.ч.»), задан — как в счёте поставщика
(отличие от расчётного — `vat_differs`). Итог = сумма строк (+ НДС сверху); `total` — сверка (`422`, если расходится).
Курс и кратность — `1/1` для тенге, иначе срез регистра «Курсы валют» на дату по валюте договора.

**Проверки до записи (блокеры)** — как у `payroll`: `200 needs_input` с `blockers`, confirm с ними — MCP `409
precondition_failed`, REST — `412` (блокер после предпросмотра).

| `code` | Когда |
|---|---|
| `period_closed` | Дата счёта ≤ даты запрета изменения (константа и регистр БСП, как у `payroll`) |
| `duplicate_incoming_number` | У поставщика есть непомеченный счёт с тем же входящим номером (и датой, если обе заданы) — пока не передан `allowDuplicate=true` |

Счёт с той же суммой и датой — только `possibleDuplicates` и `possible_duplicate` в карточке (не блокер).

Пример (вызов, как его прислала модель на проде):

```http
POST /v1/workflows/supplier-invoice
{"Контрагент_Key": "980540002879", "ДоговорКонтрагента_Key": {"name": "Без договора"},
 "numberIncoming": "KC-2026-12", "ДатаВходящегоДокумента": "10.12.2026", "sumIncludesVat": true,
 "СтруктурнаяЕдиница": "KZ86125KZT1004100100",
 "items": [{"content": "Услуги связи за ноябрь", "sum": "11 200,00", "vatRate": 16, "vatSum": 1544.83}]}

202 Accepted
{
  "operationId": "op_…", "status": "preview", "resource": "supplier-invoice", "kind": "tool",
  "plannedId": "…", "location": "/v1/documents/supplier-invoices/…",
  "card": {
    "title": "Счёт на оплату поставщика: создать (без проведения)",
    "summary": {
      "supplier": {"name": "Кселл АО", "bin": "980540002879", "ref": "…"},
      "contract": {"name": "Без договора", "kind": "С поставщиком", "ref": "…"},
      "incomingNumber": "KC-2026-12", "incomingDate": "2026-12-10", "currency": "KZT (398)", "rate": "тенге, курс 1",
      "bankAccount": {"name": "Расчётный Kaspi (тест)", "number": "KZ86125KZT1004100100", "ref": "…"},
      "lines": [{"line": 1, "table": "Услуги", "nomenclature": null, "content": "Услуги связи за ноябрь",
                 "quantity": 1, "price": 11200, "amount": 11200, "vatRate": "16%", "vatAmount": 1544.83}],
      "totals": {"amount": 11200, "vat": 1544.83, "total": 11200},
      "payload": {"СтруктурнаяЕдиница": "…", "СтруктурнаяЕдиница_Type": "StandardODATA.Catalog_БанковскиеСчета", …}
    },
    "warnings": [{"code": "autocorrected", "detail": "Имена полей приведены к полям инструмента: Контрагент_Key → supplier; …"}]
  }
}
```

Неоднозначный или не найденный поставщик — `200 needs_input` (`choices[0].field: "supplier"`, варианты «Название (БИН …,
guid)» — их можно передать как есть; нет нужного — `useTool: write.counterparty.create_counterparty`); неизвестная ставка:

```http
422 application/problem+json
{"code": "invalid_value", "field": "lines[0].vatRate",
 "detail": "Ставка НДС «20%» не найдена в справочнике «Ставки НДС» этой базы. Допустимые значения lines[0].vatRate: 0%; 10%; …",
 "allowedValues": ["0%", "10%", "12%", "16%", "5%", "без НДС", "без НДС - не РК", "НДС 12%"]}
```

Confirm (бэкенд, `X-Confirm-Token`): `POST /v1/operations/{operationId}/confirm` → `201`, `Location:
/v1/documents/supplier-invoices/{id}`, `posted: false`, `data.document`, `data.supplier`, `data.lines`, `data.totals`.
Путь агента: `GET /v1/schema/supplier-invoice` → `POST /v1/workflows/supplier-invoice` (`202`; `200 needs_input` —
вопрос пользователю и повтор с выбранным `value`; `422` — исправить поле по `allowedValues`) → confirm по нажатию. У
`supplier-invoices` — `writeNotes`: новый счёт — этот сценарий. В `ODATA_HTTP_WRITE_TOOLS` нужен
`write.purchase.create_supplier_invoice`.

Живая проверка на Aru Market (17.12.2026): предпросмотры СМС-центр ТОО, Кселл АО (по БИН), СДЭК Центральная Азия (два
договора «Прочее» → выбор), Частная компания Ailat AI Ltd. (договор «№1 от 19.12.2025», услуга «Разработка дизайна и
макетов» без номенклатуры), TRADESPACE по полному наименованию (IBAN KZ04821LG4ME10000006 — счёт контрагента
«Real Estate Investment Trust SEVEN OEIC Ltd.», не организации → `422`), Magnum Cash&Carry ТОО (товары, договор «Прочее»);
две записи с последующей пометкой на удаление — 1С приняла «Услуги» без номенклатуры, `СтруктурнаяЕдиница` с типом,
договор «Прочее», товары с единицей и складом.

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
14. ~~Ссылки в ответе — `{id, type}` без `name`~~ — закрыто на этапе 3: `{id, name, type}` (пачками, с кешем). Даты —
    строкой 1С как есть (`2026-11-28T10:00:00`), без обрезки до дня.
15. **Фильтр `counterparty`** принимает id и БИН/ИИН; наименование — `422 invalid_value` с подсказкой искать через
    `/v1/catalogs/counterparties?q=` (неоднозначность имён — частая ошибка на проде).
16. **Перевод старых инструментов на ядро — частичный.** Тела `search_documents`, `get_document`, `list_catalog`,
    create/update/post/copy не переписаны на `engine.ts`: их ответы (структура, тексты, `nextOffset`, полный документ
    по умолчанию) — контракт для rag-buh и снапшот-тестов. Общими стали реестр алиасов, whitelist сортировок, пометка на
    удаление и организация; остальное — постепенно, когда REST станет основным входом (этап 5).
17. ~~Итоги `totals` в списке ядра пока не считаются~~ — закрыто на этапе 3 (у документов; см. отклонение 21).
18. **Конверт списка — `data`, а не `items`.** В задании этапа 3 конверт описан как «items, total/complete/hasMore/
    cursor»; оставлены имена плана §4 (`data`, `totals.count`, `page.complete/hasMore/nextCursor`): план важнее
    пересказа, и ядро этапа 2 уже отдаёт `data`.
19. **Параметры отчётов — только те, что умеет инструмент-источник.** План §2.5 перечисляет для `inventory`
    `warehouse`/`item`/`account`, для `payroll-salary-debts` — `employee`, для `trial-balance` — необязательный
    `account`; инструменты их не поддерживают (или требуют `account`). В реестре — ровно поддерживаемые параметры:
    неподдержанный даёт `422 unknown_filter`, а не тихий пропуск; `trial-balance` требует `account`.
20. **`debtors`/`creditors` считаются ядром, а не `read.analytics.get_debtors`.** MCP-инструмент (контракт прежний)
    показывает только 1210; REST-отчёт обязан показать авансы 3510 отдельным блоком без зачёта (§11 п.2), поэтому —
    своя функция поверх тех же `balanceByAccounts`/`resolveAccounts`. `includeAdvances` по умолчанию `true` (план не
    задаёт; так агент не примет долг за «сальдо»), `limit`/`cursor` — на каждый блок.
21. **Итоги списков — только у документов** (суммы и валюты есть только у них); потолок прохода для итогов — 5 000
    строк (`TOTALS_SCAN_ROWS`), а не `ODATA_ANALYTICS_MAX_ROWS` (200 000 — слишком дорого на каждый список); больше —
    `complete:false` без сумм. `totals=false` выключает.
22. **Запись через REST на этапе 3 — `501 not_implemented`** (с `useTool` — MCP-инструментом записи), а не
    предпросмотр `202`: предпросмотр без журнала операций и confirm превратился бы во второй, непроверенный путь
    записи. Ресурсы «только чтение» — `405` уже сейчас, как в плане.
23. **Токен подтверждения — заголовок `X-Confirm-Token`** поверх обычного `Authorization: Bearer <MCP_HTTP_TOKEN>`,
    а не отдельный Bearer-токен со scope (план §8: таблица токенов — позже). Так ключ `/mcp` у бэкенда один, а
    подтверждение — отдельный секрет; совпадение с `MCP_HTTP_TOKEN` запрещено при старте.
24. **OpenAPI: подресурсы описаны на группу** (`/v1/{group}/{resource}/{id}/entries` и т.п. с перечнем ресурсов), общие
    параметры и ответы — в `components`: по пути на ресурс документ весил 3,4 МБ, так — ~0,7 МБ. В контракте — только
    реализованные операции (GET) и правило confirm; запись добавится на этапе 4 (не ломая /v1). `info.version` —
    версия контракта (`1.0.0`), не пакета: иначе файл расходился бы после каждого релиза (version-bump).
25. **`/v1/accounting/entries` без вида документа**: GUID ищется среди частых документов (`locateRef`), иначе нужен
    `documentType`; `debitAccount`/`creditAccount` — только вместе с `document` (отбор внутри проводок, итог —
    в `filtered`), по счёту за период — карточка счёта (обе стороны). Без `document` и без `account+from+to` — `422`.
26. **Регистры — только записи** (`GET /v1/registers/…/{r}`); режимы `balance`, `turnover`, `slice-last` (план §2.3) —
    не на этом этапе (остатки — отчётами `inventory`, `debtors`, `currency-rates`).
27. **`/v1/{group}` без `X-OneC-Connection`** отдаёт статус по реестру (`published: true` у всех В1); с заголовком —
    по «Составу OData» базы.
28. **Шлюз `onec.*` пропускает префлайт профиля KZ** (у остальных инструментов он есть): маршрутизатор сам отвечает
    по реестру (`424`/`404`), а инструменты, которые он вызывает, префлайт проходят.
29. **Ajv в тесте OpenAPI** — транзитивная зависимость MCP SDK (в `node_modules` есть); в `devDependencies` не
    добавлен: без сети `package-lock.json` не обновить.
30. ~~Операции REST — в памяти процесса, а не в зашифрованном журнале записи на диске~~ — закрыто в волне 2, PR 1:
    журнал операций на диске (`FileOperationStore`, свой каталог `rest-operations` и формат; сам журнал MCP
    `write-journal.ts` не менялся, переиспользовано шифрование `WriteSnapshots`). Память — только stdio и откат.
31. **Права REST-записи — по белому списку инструментов `ODATA_HTTP_WRITE_TOOLS`**, а не по новому
    `ODATA_HTTP_WRITE_RESOURCES` (план §8): одна настройка для MCP и REST, «проверки записи существующих
    MCP-инструментов соблюдаются и в REST». Соответствие операций инструментам — таблица в разделе 5. POST справочника
    без своего инструмента создания (статьи затрат, склады…) требует `write.entity.update_entity` — ближайший общий
    пишущий инструмент (на проде их создавал `create_entity` rag-buh).
32. **Карточка предпросмотра без блока `references`** (план §7 п.1): ссылки в `payload`/`changes` — GUID и имена
    реквизитов 1С, как уйдут в 1С; названия — через `GET` объекта. `409 preview_stale` при смене источника/договора
    (план §7 п.4) — только через версию объекта (`412 version_mismatch` при confirm); сверка связанных карточек — вместе
    с действиями-инструментами (`copy`, `create-based-on`).
33. **Истёкший предпросмотр — `410 operation_expired`** (план срок задаёт, ответ — нет); неизвестная операция —
    `404 operation_not_found`; операция в другом состоянии — `409 operation_conflict`.
34. **Повторный DELETE и действие «уже в нужном состоянии» — сразу `200 already_applied`** без операции и без
    согласия (план: «повторный DELETE возвращает 200 и alreadyMarked:true»); то же для post проведённого, unpost
    непроведённого, restore непомеченного.
35. **`outcome_unknown` в ответе confirm — `200` с `retryable: true`** (план §7 п.6 и §5: `retryable` у записи — только
    при `outcome_unknown`); внутри — `problem` с исходной ошибкой 1С. Отмена такой операции запрещена (`409`): запись
    могла дойти.
36. **Признак зачёта аванса — эвристика по телу** (вид операции «Зачёт аванса…», пара `СчетДт 3510`/`СчетКт 1210`
    кодами счетов). Счёт, переданный GUID-ом, не распознаётся: полная проверка проводок `manual-entries` появится вместе
    с `PUT …/entries` (раздел 8).
37. **Запись — только в конфигурации для Казахстана** (`422 unsupported_profile`), как префлайт MCP-инструментов
    записи; чтение REST этой проверки не делает (этап 3).
38. **`X-Organization` при confirm не учитывается**: организация разрешается в предпросмотре и записана в `payload`;
    confirm пишет ровно план. Заголовок входит в отпечаток запроса (дедупликация предпросмотров).
39. **Шлюз `onec.request` остаётся с аннотацией `readOnlyHint: true`**: через него запись только готовится (операция в
    памяти коннектора), в 1С шлюз не пишет и подтвердить не может.
40. **Действие «провести» без эффекта** (2xx, а `Posted` прежний) — операция `failed` с `409 post_not_applied`; новый
    confirm той же операции не повторяет проведение — нужен новый предпросмотр после исправления в 1С.
41. **OpenAPI вырос до ~1,2 МБ** (операции записи на каждом ресурсе с общими `$ref`-ответами); действия
    `post`/`unpost`/`restore` описаны на группу (`/v1/{group}/{resource}/{id}/actions/{action}`), как подресурсы.

**Волна 2 (PLAN2 / DECISIONS2):**

42. **AAD записи журнала — все открытые поля**, а не только `id + connKey + kind` (PLAN2 PR 1): так нельзя руками
    подменить и статус («applied» → «preview» дал бы повторную запись). Подмена любого открытого поля = «повреждена»
    (confirm заблокирован). Каждый переход перешифровывает запись (3–4 раза на операцию).
43. **Открытое поле `objectId`** (GUID изменяемого объекта у PATCH/PUT/DELETE/действий) — сверх перечня плана: без него
    повреждённую операцию правки нечем сверить (у неё нет `plannedId`). Это ссылка, не бизнес-строка.
44. **Список `GET /v1/operations` в файловом хранилище — по индексу своего процесса** (загружен при старте + свои
    записи); `GET /{id}`, confirm и cancel всегда перечитывают файл. Дедупликация без `Idempotency-Key` — тоже по
    индексу своего процесса (как в плане). Для одного контейнера этого достаточно.
45. **Файл, который не разбирается как JSON** (нет `connKey`), виден по id любому подключению как `outcome_unknown`,
    `damaged: true` (confirm и cancel — `409`), в список не попадает; его id — в строке лога старта. id операции
    случаен и известен только получившему предпросмотр.
46. **Брошенный замок — не только по сроку 15 мин:** если процесс-владелец на этом же хосте мёртв (или это прежний запуск
    с тем же pid — перезапуск контейнера), замок перехватывается сразу. Иначе после падения коннектора confirm 15 минут
    отвечал бы `409`.
47. **Неверные `ODATA_REST_OPERATIONS_STORE` / `ODATA_REST_OPERATIONS_RETAIN_HOURS` — ошибка старта**;
    `ODATA_REST_PREVIEW_TTL_MINUTES` по-прежнему мягкая (иное значение — 30), как на этапе 4. Журнал на диске
    открывается только при `ODATA_REST_ENABLED=true`; в stdio — всегда память (`ODATA_REST_OPERATIONS_STORE` не
    читается).
48. **`operations` в `GET /v1/system/capabilities` — поле конверта**, рядом с `data` (там ответ MCP-инструмента
    `read.system.capabilities`, его контракт не меняем). В OpenAPI ответ системных ресурсов описан общим конвертом —
    `docs/openapi.json` не изменился.
49. **Сроки хранения памяти тоже новые**: завершённые — 7 дней (было 24 ч), неопределённые — год (раньше их вытеснял
    потолок), потолок 5 000 — только для завершённых.
50. **Стенд `live-rest` поднимает настоящий процесс `dist/http.js`** (перезапуск = перезапуск процесса), а не вызывает
    маршрутизатор в памяти: так проверяются загрузка журнала, строка лога старта и заголовки бэкенда. Документ № 16
    ищется среди реализаций и счетов (`number=16`); защита по номеру консервативна — отказ для любого номера,
    оканчивающегося на «16».
51. **`evilbruce666` остаётся в LICENSE, в атрибуции апстрима (README, строка 3), в ссылках релизов CHANGELOG и в
    исторической заметке этапа 4** — copyright MIT и релизные записи менять нельзя; метаданные пакета и ссылки «этого
    проекта» переведены (DECISIONS2 #1).
52. **`СуммаДокумента` при построчной правке ставит коннектор** — сумма присланных клиентом `Сумма` строк частей
    Товары/Услуги/ОС/НМА (+ их `СуммаНДС` при `СуммаВключаетНДС = false`). План не говорит, кто обновляет итог, а
    критерий PR 2 — «сумма документа в 1С совпадает с суммой строк, присланных клиентом»; MCP `update_document`
    требует передать итог самому. Это сложение чисел клиента, не расчёт НДС по ставке (DECISIONS2 #4 соблюдён); режим
    НДС неизвестен или сумма строки не число — итог не трогаем (заметка в карточке).
53. **Правило сумм строки — и для новых строк** (`POST`, строки `PUT …/lines`): план говорит «если меняется»; новая
    строка с количеством/ценой/номенклатурой без `Сумма`/`СуммаНДС` записалась бы в 1С с нулями. `СуммаСНДС` — тоже
    обязательна, если такая колонка есть у части. `PATCH /{id}` с `tables` (этап 4) не менялся — правило только у
    `/lines`.
54. **Тело `PUT …/lines/{table}` — `{"rows": [...]}`**, а не голый массив: тело записи во всём API — JSON-объект.
55. **Merge-patch строки переносит прежние колонки и при смене номенклатуры** (в отличие от `keepRowColumns` MCP,
    где при смене номенклатуры строка собирается заново) — так определён merge-patch в плане; карточка предупреждает
    «прочие колонки перенесены — проверьте». Суммы при смене номенклатуры обязательны (правило 53/DECISIONS2 #4).
56. **Конфликт досверки у построчной правки** (часть в 1С не совпала с планом после `outcome_unknown`) — как у `PATCH
    /{id}`: операция остаётся `outcome_unknown` с `problem.code = operation_conflict`, повторно не отправляем.
57. **`GET …/lines/{table}/{n}` — `404`**: отдельной строки по номеру в чтении нет (страница строк — `GET
    …/lines/{table}`); путь существует только для `PATCH`/`DELETE`.
58. **Исправлен `CALCULATED_COLUMN`** (вне плана PR 2): регистр учитывается — «СО» больше не ловит `Сотрудник_Key`.
59. **`needs_input` — только когда инструмент сам просит уточнений** (`ready: false`, `choices`, `questions`).
    Отказ инструмента «не найдено» (покупатель по БИН, договор, вне профиля РК) — problem+json с его кодом (`422
    invalid_input`), а не `needs_input`: вариантов для выбора у него нет.
60. **Организацию сценария разрешает коннектор до вызова инструмента** (`requestOrganization`, как у записи ядра): поле
    тела → `X-Organization` → единственная; в аргументы инструмента уходит Ref_Key. В многоорганизационной базе без
    заголовка — `422 organization_required` с `candidates`, а не текст инструмента.
61. **Любое поле тела вне входной схемы инструмента — `422 unknown_field`** (план называет только запрещённые поля):
    MCP SDK лишние ключи молча отбрасывает, а REST по плану §5 тихого пропуска не допускает. Значения проверяются той же
    схемой (zod) до вызова — `422 invalid_value` с путём поля.
62. **`creation_conflict` инструмента — операция `applied_with_conflict`**: `Ref_Key` назначен в предпросмотре, поэтому
    документ по нему — наш и запись состоялась. Коннектор сам перечитывает его и называет отличия в `verification` и
    `instruction`; прежнее расхождение, исправленное в 1С, при чтении статуса становится `applied`, удалённый документ —
    `failed` с кодом `not_written`. `incomplete` инструмента остаётся `outcome_unknown` (`toolOutcome`, шаги): состояние
    шагов знает журнал инструмента, повтор confirm только досверяет его (`write.operation.status`), ничего не отправляя.
    Отказ 1С по шагу (`rejected`) при досверке — `422 onec_rejected`.
63. **`payload` у операции `tool` нет** — вместо него `card.summary` (сводка инструмента) и `card.possibleDuplicates`;
    `changes` — «Создать: …» по шагам. Аргументы и operationId инструмента — только в зашифрованной части журнала, в
    ответах их нет. Если запись в базу закрыта (read-only / нет `writable`), инструмент группу не готовит — шаги карточки
    без `plannedId`, у операции нет `plannedId` (confirm всё равно `403`).
64. **Результат сценария — в `data`** (`invoice`, `ids` шагов, `print`, `createdObjects`, `possibleDuplicates`), как у
    результата ядра; `id`/`Location` — счёт; `resource` ответа — `quick-invoice`.
65. **В шлюзе `onec.request` пишущий вызывающий тоже отдельный** (свой MCP-сервер в памяти с `REST_TOOL_WRITES`), а не
    сервер шлюза: иначе предпросмотр сценария зависел бы от белого списка командного режима; белый список проверяет REST
    (`writeBlocked`, confirm — `403`). Импорт `tool-caller` в шлюзе ленивый (иначе цикл модулей `mcp/server`).
66. **Стенд PR 3 — покупатель ZZ-TEST стенда, а не «существующий покупатель Aru»** (DECISIONS2 #11: менять только
    объекты ZZ-TEST). Счёт без комментария (у инструмента его нет) стенд считает своим, если «ZZ-TEST» во всех строках;
    договор «Договор б/н», который инструмент создаёт контрагенту без договора, в имени метки не несёт — стенд помечает его
    на удаление, только если владелец — контрагент ZZ-TEST (план PR 3 требует убрать созданный договор).
67. **quick-sale с `basis`: организацию коннектор не разрешает** (отклонение 60 — не для этого режима): инструмент берёт
    её из счёта, а `organization` в этом режиме игнорирует. Поэтому `X-Organization` не применяется, в
    многоорганизационной базе нет `422 organization_required`, в карточке — пометка «Организация — из
    счёта-основания», `card.organization` нет.
68. **`412` у инструментов без `needsNewCard`** (акт сверки, общая обёртка поступления услуг) — по тексту отказа
    «… новый предпросмотр» **и** подтверждению журнала инструмента (`write.operation.status` → `prepared`, ничего не
    отправлено); лишний вызов статуса — только на таком отказе. Флаг `needsNewCard` в инструменты не добавлялся
    (инструменты не меняем).
69. **Печать quick-sale — по виду операции созданной реализации**, а не обе формы: «Услуги» — `service-act`, «Товары» —
    `invoice-waybill`, «ПродажаКомиссия» — обе (как `print_sale`). Поле тела `print` (у инструмента) разрешено: оно влияет
    только на PDF, который инструмент строит для ответа MCP (в REST не встраивается); `print: "none"` ускоряет confirm.
70. **У services-receipt печати нет** (`data.print: []`, `result.printForms: []`): у ресурса `purchases` в реестре нет
    печатных форм, а поступление по плану печатать не нужно.
71. **Результат services-receipt — `data.document`**: у общей обёртки нет ключа документа в ответе (`ref`, `number`,
    `date`, `total`, `posted` — в корне), шаг — `receipt`. Шаги карточки reconciliation и services-receipt — один шаг с
    заголовком сценария («Акт сверки (без проведения)», «Поступление товаров и услуг, вид операции «Услуги» (без
    проведения)»): `willCreate` инструмента — строка («… + PDF») или имя набора, а не список.
72. **`data.act.closing` акта сверки — не всегда**: инструмент возвращает его из печати или перечитывая акт
    (`ОстатокНаКонец` считает 1С); сальдо и обороты предпросмотра — в `card.summary` операции.
73. **Предупреждение `possible_duplicate` — общий текст** «Похожий документ уже есть (N: правило сценария)» вместо
    «У покупателя уже есть документ…» PR 3: правило дубля у каждого сценария своё (`duplicateRule`).
74. **Стенд PR 4 — поступление услуг от контрагента ZZ-TEST стенда**, а не «от поставщика Aru» (DECISIONS2 #11:
    менять только ZZ-TEST); услуга — номенклатура ZZ-TEST из PR 3 (без неё сценарий пропускается с отметкой). Акт сверки
    и реализация по счёту меток в теле не несут — стенд принимает основание и контрагента только Ref_Key и перечитывает их
    до предпросмотра (счёт — «ZZ-TEST» во всех строках, контрагент — в наименовании).
75. **`copy-import-item` — действие на коллекции** (`POST /v1/catalogs/items/actions/copy-import-item`, как в плане): в
    реестре волны 1 оно было действием объекта (`…/items/{id}/actions/…`) — теперь `collection: true` (создаёт новую
    карточку, а не меняет существующую). Тело и исполнение — как у сценария (`WorkflowDef` с `action`).
76. **`200 already_applied` без операции, если предпросмотр инструмента нашёл уже созданный объект** (поступление по той
    же ТОРГ-12, карточку артикула, ЭДВС по комплектации) — в плане не описано; форма — как у `already_applied` ядра
    (`id`, `path`, `existing`), расхождения с запросом — `warnings[] existing_differs`. На confirm «уже есть» с другим
    Ref_Key — `409 operation_conflict` (новый объект не создан), с назначенным — `applied` (`reconciled`).
77. **kitting-edvs: `ready` с первого запроса — сразу `202`** с планом подготовки (план PR 5: «когда тело содержит ответы и
    `proposedPlan`»). `proposedPlan` нужен только для пересмотренной карточки (`review` → `currentPlan`); куда класть
    ответ на вопрос — поле `answerIn` (`answers` / `lotChoices` / `warehouseRef` / `proposedPlan`).
78. **`organizationRef` импорта и ЭДВС в теле необязателен и принимает id, БИН/ИИН или наименование** (у инструментов —
    обязательный GUID): ссылку подставляет коннектор, как `organization` прочих сценариев (отклонение 60).
79. **Повтор ЭДВС после неизвестного исхода не продолжает запись**: только `write.operation.status`; неясно (в т.ч.
    `incomplete` — черновик записан без источника изделия) — `409 operation_conflict` при статусе операции
    `outcome_unknown` (хранится год, видна в `?status=outcome_unknown`). «Продолжите исходную операцию» инструмента
    (дозаполнение) через REST не выполняется — сверка и исправление черновика в 1С (`details.savedRef`); `operationId`
    инструмента REST не показывает (как PR 3).
80. **Порядок разбора ответа confirm**: признаки «запись могла дойти» (`outcome` неопределённый, `incomplete`, `unknown`,
    `manualReview`) проверяются раньше `needsNewCard` — у ЭДВС «черновик записан, карточка изменилась» приходит с обоими
    флагами и это `outcome_unknown`, а не `412`. Для PR 3–4 ничего не меняется (там флаги вместе не приходят).
81. **Шаги карточки ЭДВС — в порядке инструмента** (черновик → источник изделия → поля номенклатуры), а не «PATCH
    номенклатуры → POST ЭДВС → дозаполнение» плана: так их выполняет `create_kitting_edvs`. Шаг источника — «найти или
    создать» (1С может заполнить его сама при записи черновика).
82. **`Location` ЭДВС — `/v1/e-docs/virtual-warehouse-docs/{id}`**: ресурс второй волны, `GET` по нему — `501
    resource_planned` до PR 8 (чтение уровня B). Реквизиты созданного ЭДВС — в `data.document` результата.
83. **В `REST_TOOL_WRITES` — и инструмент чтения `read.warehouse.prepare_kitting_edvs`**: подготовку ЭДВС вызывает тот же
    вызывающий сценариев (другого у `previewTool` нет); записи он не делает.
84. **`200` сценариев в OpenAPI — `oneOf` `NeedsInput` / `AlreadyApplied`** (у всех сценариев, не только PR 5).
85. **Стенд PR 5: ЭДВС — только предпросмотр** при любых данных Aru (основание — комплектация базы, а не ZZ-TEST; запись
    меняет номенклатуру и справочник источников; ЭДВС — ресурс второй волны, через REST его не пометить): `previewOnly`
    в `workflowGuard`, `create_kitting_edvs` нет в `ODATA_HTTP_WRITE_TOOLS` стенда. Импорт — по реальному поставщику
    с проведённым «Импортом» (инструмент берёт образец его прошлого импорта, ZZ-TEST-поставщик без истории даёт только
    вопросы формы); создаются только поступление с ТОРГ-12 «ZZ-TEST-…» и карточка «ZZ-TEST …», поставщик и договор не
    меняются. Проверить данные Aru чтением до PR (план) из бокса нельзя (нет доступа к 1С) — стенд проверяет их сам и
    без данных ограничивается предпросмотром.
86. **Фильтры `item`, `fixedAsset`, `intangibleAsset` — по строкам табличной части** (план PR 6: «по реквизитам из
    `KZ_FLOW` и `$metadata`»): у документов уровня A товар и ОС — в строках, а не в шапке, и фильтр только по шапке был
    бы неприменим (`422`) почти везде. Ядро читает набор строк `<Объект>_<Часть>` (стандартный OData 1С); на Aru это не
    проверено из бокса — стенд PR 6 проверяет `?item=` на опубликованных документах. Отклонение 9 (`501
    resource_planned`) с PR 6 касается только уровня B.
87. **Имена реквизитов и частей — по конфигурации, без `$metadata` Aru** (`СкладОтправитель_Key`/`СкладПолучатель_Key`
    — как в ЭДВС, `ОсновноеСредство_Key`, `НематериальныйАктив_Key`, части «ОС», «НематериальныеАктивы»): в боксе нет
    доступа к 1С. Неверное имя не даёт тихого пропуска — фильтр по `$metadata` базы неприменим (`422 unknown_filter`,
    `applicable: false` в `/v1/schema`); у фильтров по строкам — по несколько кандидатов частей.
88. **`goods-transfers`: `warehouse` — склад-отправитель, плюс `targetWarehouse`** (склад-получатель): в плане один
    `warehouse`, а у перемещения склада два (отправитель и получатель).
89. **`securities` в PR 6 — только чтение** (в реестре волны 1 было `list, get, create` при `wave: 2`, т.е. фактически
    `501`): создание через REST — PR 7 (`write.catalog.create_security`), до него `POST` — `405`.
90. **`postingHints` в `/v1/schema` — у всех документов с описанием в `KZ_FLOW`**, не только уровня A: источник один, поле
    добавочное (у первой волны тоже закрывает хвост этапа 2 «описания схемы из `KZ_FLOW`»).
91. **Действие у документа уровня A — `404 action_unknown`** (пустой `allowedValues`), а не `405`: так же, как у
    документов первой волны только для чтения (`opening-balances`, `retail-sales-reports`). С PR 7 у них действия
    первой волны (`post`, `unpost`, `restore`, `copy` — `501`).
92. **Пишутся все шесть справочников уровня A**, а не только `POST securities` (план PR 7): DECISIONS2 #7 называет
    запись «справочников НМА, страны, ГТД, упаковки, ГСВС, ценные бумаги». Методы — как у справочников первой волны
    (`POST`/`PATCH`/`DELETE`, без `PUT`); своего инструмента создания у пяти из них нет — право `write.entity.update_entity`
    (отклонение 31).
93. **Проверка дубля — только у `securities`** и только в предпросмотре: так делает `write.catalog.create_security`
    (наименование без регистра и код → отказ). Confirm пишет план, не проверяя заново: дубль, созданный другим путём между
    предпросмотром и confirm (≤ 30 мин), не ловится. У остальных справочников уровня A (как у справочников первой волны
    без своего инструмента) проверки дубля нет: у упаковок одинаковые имена у разных владельцев — норма.
94. **Правило доп. расходов — по DECISIONS2 #8а, а не «422 до ответа» плана**: создание без распределения разрешено
    (заметка), `422` — только без суммы шапки и при несходящемся распределении клиента (сложение чисел клиента, не
    расчёт). `amount` у `additional-costs` ведёт на `Сумма` шапки (KZ_FLOW), а не на `СуммаДокумента`; построчная
    правка (PR 2) итог из сумм строк у них не собирает — отклонение 52 к доп. расходам не применяется. Имена
    `Сумма`/`СуммаНДС`/`СуммаРаспределения*` — по KZ_FLOW, без `$metadata` Aru (отклонение 87).
95. **Правила уровня A — заметки, а не запреты**, кроме доп. расходов: присланные клиентом суммы себестоимости или
    амортизации не отвергаются (колонки — по `$metadata`; несуществующая — `422 unknown_field`, как везде). Правило сумм
    строки DECISIONS2 #4 (`422 missing_fields`) — по-прежнему только у `/lines` (отклонение 53).
96. **`card.postingHints` — у всех документов с описанием в `KZ_FLOW`**, не только уровня A (источник один, как
    отклонение 90), и только у создания, правки и проведения. Поле реестра `writeNotes` — новое (план правила
    перечисляет, но не говорит, где их показывать).
97. **Стенд PR 7 — данные Aru только читаются, пишутся объекты ZZ-TEST** (DECISIONS2 #11): строка перемещения — копия
    строки проведённого перемещения базы, цены — только для услуги ZZ-TEST из PR 3, доп. расходы и принятие ОС —
    черновики без проведения, инвентаризация — без строк. Отказ 1С провести документ по данным базы (`onec_rejected`,
    `post_not_applied`) — отметка без провала, путь API проверен до проведения. Опубликованность уровня A на Aru из бокса
    не проверить — стенд отмечает неопубликованное и не пишет в него.
98. **Регистр, подчинённый регистратору, читается набором `<Регистр>_RecordType`** (план PR 8: «регистры — только
    записи», без набора). Объект `AccumulationRegister_<Имя>` в OData 1С — наборы записей регистратора (`Recorder` +
    коллекция `RecordSet`), список по нему отдал бы наборы, а не записи; так же читают регистры MCP-инструменты
    (`registers-info.ts`, `payroll-month.ts`). Опубликованность — по самому объекту регистра. На Aru не проверено из
    бокса — стенд PR 8 читает все 17 регистров.
99. **Причина «только чтение» — новое поле реестра `readOnlyNote`** (в `405` — `detail`, в `/v1/schema`, в OpenAPI);
    `useEndpoint` — только у ЭДВС (`/v1/workflows/kitting-edvs`): у прочих ресурсов уровня B пути записи через REST нет
    (DECISIONS2 #7, #13; расчёты — DECISIONS #1), поэтому `405` с подсказкой, без `useEndpoint`.
100. **`calculatedTables` — только у расчёта ЕП (`ИсчисленныйЕП`, `Удержания`) и пени (`ИсчислениеПени`)**: имена частей
    — из `payroll-sums.ts` и `KZ_FLOW`. У `routine-operations` и `ipn-opv-tax-deductions` части без `$metadata` Aru
    неизвестны — пометка «Только чтение: расчёт 1С» без списка частей (записи нет всё равно, `405`). Действия
    `calculate` (`external_action`) у расчётов второй волны нет — `404 action_unknown`: onec-calc для них не заявлен.
101. **Фильтры `item`/`warehouse` у складских регистров и `item` у `item-accounts`/`item-gsvs-details`** — сверх плана
    (там только общие отборы и измерения именем 1С); имена `Номенклатура_Key`/`Склад_Key` — по конфигурации, без
    `$metadata` Aru: нет реквизита — `422 unknown_filter` (`applicable: false` в схеме), тихого пропуска нет (как
    отклонение 87).
102. **Закрыты отклонения 9 и 82:** ни один ресурс реестра не отдаёт `501 resource_planned` (код и якорь остаются для
    явно отложенного, `wave: 2` в типе — тоже); `Location` ЭДВС сценария kitting-edvs читается.
103. **Сортировка записей регистра — по `Period`**, как у регистров первой волны: ключа записи (`Recorder` +
    `LineNumber`) в `$orderby` нет (составное поле `Recorder` в сортировке 1С ненадёжно), продолжение — по `$skip` в том
    же порядке.
104. **Шаг 0 плана PR 9 (проба на Aru и образец `attach_files`) не выполнен** — образца нет (DECISIONS2 #3), доступа к
    1С из бокса нет. Формат принят такой, какой читает `read.files.get_attachment`: в `ФайлХранилище_Base64Data` —
    байты файла в base64. Если 1С хранит иначе (сериализованное `ХранилищеЗначения`), запись пройдёт, но confirm
    покажет `contentCheck.verified: false` и инструкцию (тихой порчи нет), а стенд PR 9 провалит проверку «те же байты»
    — тогда формат дорабатывается по факту прогона (риск плана «оценка растёт до L»).
105. **Новый код `415 unsupported_media_type`** (плана «415 (тип не разрешён)» — без кода): тип не из списка и
    содержимое не того типа, что в имени. Якорь — в разделе 9. `413` — существующий `payload_too_large` (у файла — с
    `maxBytes`).
106. **Тома на диске — без `424` при записи** (план: «такая база получит `424`»): через OData файл всегда пишется в
    информационную базу (`ТипХраненияФайла = ВИнформационнойБазе`, так БСП допускает смешанное хранение), настройку
    тома (константы базы) коннектор не читает. `424` — только если справочник файлов не опубликован или в нём нет
    `ФайлХранилище_Base64Data`. Чтение файла из тома — как раньше: ошибка `read.files.get_attachment` с причиной.
107. **Право на вложение — `write.entity.update_entity`**: своего MCP-инструмента записи файлов в репозитории нет
    (`attach_files` — в rag-buh), файл — элемент справочника без профильного инструмента создания (правило этапа 4,
    отклонение 31). Ресурсы — только с правкой (`PATCH`), как у построчной правки (PR 2): у только-чтения и
    корректировки долга — `405`.
108. **Реквизиты элемента — по БСП, без `$metadata` Aru**: `Автор`, `ИндексКартинки`, `СтатусИзвлеченияТекста`,
    `ТекстХранилище` не заполняются (автор — пользователь OData неизвестен; пиктограмму и текст для поиска 1С строит
    сама при открытии/индексации). Чего нет в `$metadata` справочника этой базы — не отправляется; без
    `ВладелецФайла_Key` / `ФайлХранилище_Base64Data` — `424`.
109. **Пометка файла стендом — MCP-инструментом** `write.entity.mark_for_deletion`, а не REST: удаление вложений через
    REST план не делает (§5), `DELETE …/attachments/{fileId}` — `405`. Через REST файл только создаётся и читается.
110. **Предпросмотр вложения через шлюз `onec.request`** принимает тот же файл (тело MCP-сообщения — JSON с base64; в
    HTTP-режиме `/mcp` своего лимита тела нет, в stdio — тоже); потолок — тот же `ODATA_REST_MAX_UPLOAD_BYTES` (неверное
    значение в stdio — 10 МБ без ошибки). Confirm через шлюз — `403`, как у всех операций.
111. **Формат содержимого вложения — по пробе на Aru** (закрывает отклонение 104): `ФайлХранилище_Base64Data` — сырые
    байты файла в base64, рядом обязательно `ФайлХранилище_Type = application/octet-stream` (без него 1С — `400`).
    MIME-тип файла (`application/pdf` и т.п.) в поле типа не пишем: проверен только `application/octet-stream`; тип
    файла хранится в `Расширение`, при чтении — как раньше (`read.files.get_attachment`).
112. **Лог стенда — через `MCP_LOG_STDERR=1`**, как в Docker-образе. Логгер коннектора не менялся по поведению:
    процесс без TTY по-прежнему пишет в файл (иначе ломаются stdio-клиенты, которые считают stderr ошибкой); вынесена
    только функция выбора `logTarget`. HTTP-режим вне Docker без TTY (systemd, pm2) — тоже нужна `MCP_LOG_STDERR=1`
    (`docs/HTTP-MODE.md`).
113. **services-receipt на стенде — с ответом на `needs_input`**: стенд берёт существующую статью затрат базы (сначала
    «ZZ-TEST …»), а не создаёт новую — ссылка на справочник в документе ZZ-TEST его не меняет (как счета, организация,
    номенклатура образцов). Договор стенд не передаёт: поступление не проводится, а договор «СПоставщиком» у контрагента
    ZZ-TEST на Aru не нужен для проверяемого пути API.
114. **Статус стенда «пропущено (нет данных на базе)»** — только там, где у базы нет образца (перемещение, склад);
    провалы зависимостей стенда (нет услуги PR 3 и т. п.) остаются «✗». Отметки «только юнит-тесты» (ОС ZZ-TEST,
    неопубликованный справочник файлов) — как были, «✓» с пояснением.
115. **Название в реквизите-ссылке 1С (`Контрагент_Key: "ИП …"`, `Номенклатура_Key` в строке)** — ищется в
    справочнике так же, как в понятном поле (`counterparty`, `nomenclature`), с предупреждением `autocorrected` (в нём
    видно найденное название). Раньше текст уходил в 1С как есть, и 1С отвечала непонятной ошибкой. Несколько
    подходящих — `422 ambiguous_reference`, ни одного — `422 ref_not_found`, варианты — в `candidates`. Не ищутся:
    код счёта (`СчетЗатратБУ_Key: "7210"` — как раньше, по плану счетов) и текст в `ДоговорКонтрагента_Key`. Перед
    записью (POST, PUT/PATCH, `/lines`) любое поле `Edm.Guid` с текстом вместо id — `422` до операции и до 1С; текст в
    `ДоговорКонтрагента_Key` — `422 ref_not_found` со списком договоров контрагента в `candidates` (в REST подбора
    договора по тексту нет; договор по названию — полем `contract`). В MCP текст договора по-прежнему сопоставляется
    (`«б/н»`, `«Без договора»`).
116. **Договор — выбор, а не догадка** (решение владельца «по договорам предлагай выбор»). Сам договор подставляется,
    только когда он однозначен: id есть в базе; текст совпал ровно с одним договором; не указан, и подходящий один или
    среди нескольких есть основной договор контрагента (`contractAutoSelected`). Иначе договор не подставляется:
    - `POST/PUT/PATCH /v1/documents/…` с id договора, которого нет в этой базе (часто — из другой базы), —
      `422 ref_not_found` с договорами контрагента в `candidates` (подходящие виду документа — первыми), до операции и
      до 1С; прежнее значение договора при правке не проверяется;
    - сценарии `/v1/workflows/quick-invoice`, `quick-sale` (без `basis`) — несколько подходящих без основного,
      несколько под `contract` или `contract` не найден: `200 needs_input` с вариантом `choices[field=contract]`
      (`ref`, `name`, `number`, `date`, `kind`), без операции; `services-receipt` и прочие на `withDefaultContract` —
      `422 ambiguous_reference` / `ref_not_found` с `candidates`. «Последний по дате» больше не подставляется.
117. **Договор: одна граница по тексту и по виду** (уточнение 116). Текст договора сравнивается со всеми договорами
    контрагента любого вида и срока (номер/дата → полное название без учёта регистра → частичное совпадение). Одно
    совпадение подставляется (другого вида — с пометкой); из нескольких — только единственный в самом сильном ярусе
    договор подходящего вида, иначе выбор со всеми совпадениями (подходящие первыми, основной — `main: true`). «б/н» /
    «Без договора» сравниваются только с договорами подходящего вида. Договор не указан, подходящих нет, а есть другие —
    не подставляется и молча не создаётся. В REST:
    - `POST/PUT/PATCH /v1/documents/…` с `contract` текстом (или `{name}`), который подходит к нескольким договорам
      (например, полное название договора «Прочее» и часть названия договора «С покупателем»), — `422
      ambiguous_reference` с `candidates` (`id`, `name`, `number`, `date`, `kind`), до операции и до 1С; не найден —
      `422 ref_not_found`. Без `contract` подбора в REST нет, как раньше (решение 11);
    - `/v1/workflows/quick-invoice`, `quick-sale` (без `basis`): у покупателя нет договоров «С покупателем», но есть
      другие, `contract` не указан — `200 needs_input`, в `choices[field=contract]` его договоры (основной — `main`) и
      вариант `{action: "create", name: "Договор б/н", number: "б/н", kind: "СПокупателем", contract: "б/н"}`; повтор с
      `contract: "б/н"` — предпросмотр с созданием «Договор б/н». Договоров нет вовсе — «Договор б/н» создаётся, как
      раньше;
    - `services-receipt` и прочие на `withDefaultContract` — `422 ambiguous_reference` с `candidates`, `useTool:
      write.catalog.create_contract` и `details.create` (аргументы нового «Договор б/н» нужного вида); документ без
      договора — только явной пустой ссылкой `00000000-0000-0000-0000-000000000000`.

## 7. Контракт для rag-buh (этап 5, вне репозитория)

- Журнал вызовов: строки `msg = "tool call"` в логе контейнера `rag-onec-connector` (JSON pino) — забирать в
  rag-postgres для метрик §12. Поля — раздел 4; аргументы без секретов, но с бизнес-данными — хранить как логи.
- Ошибки инструментов: читать `structuredContent.error.code` вместо разбора текста; `useTool`/`steps` — что
  предложить агенту; `retryable` — можно ли повторить. `warnings[]` с `autocorrected` — показывать агенту, чтобы он
  запоминал правильные имена. `level: "info"` — справка (синоним имени, лишний `limit`): ответ от неё не меняется,
  полноту выборки она не отменяет; без `level` — предупреждение, которое нужно учесть.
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

**Этап 3 — как rag-buh читает через REST (внутренняя сеть, контейнер `rag-onec-connector`):**

- Включить у коннектора `ODATA_REST_ENABLED=true`. Запрос — `GET http://rag-onec-connector:8080/v1/…` с теми же
  `Authorization: Bearer <MCP_HTTP_TOKEN>` и `X-OneC-Connection`, что у `/mcp`, плюс `X-Organization: <id|БИН|имя>`
  выбранной организации клиента (тогда списки и отчёты отбираются по ней; без заголовка в многоорганизационной базе
  списки читаются по всем организациям — см. отклонение 11).
- Теневой режим (стоп-точка этапа 3): дублировать часть чтений агента через REST и сравнивать с MCP — соответствие:
  `search_documents` ↔ `GET /v1/documents/{r}?from&to&counterparty…`, `get_document` ↔ `GET /v1/documents/{r}/{id}?
  expand=tables`, `list_catalog` ↔ `GET /v1/catalogs/{r}?q&owner…`, `get_document_postings` ↔ `…/{id}/entries`,
  отчёты `read.*` ↔ `/v1/reports/*` (тот же инструмент — в `source.tool`).
- Агенту — инструменты `onec.request` и `onec.schema` (уже есть в MCP коннектора, в т.ч. в HTTP-режиме): путь из
  `GET /v1` → `/v1/{group}` → `/v1/schema/{r}`; ошибки читать по `structuredContent.error.code` / телу problem+json.
- Разбор ответа: `page.complete=false` → есть `page.nextCursor` (передать один `cursor`: отборы,
  сортировка и поля внутри; другие значения рядом с ним — `422 cursor_mismatch`); `totals.complete=false` → итога нет, не суммировать страницы самому; `warnings` с
  `response_truncated`/`totals_incomplete`/`autocorrected` — показывать агенту.
- Дебиторка: `/v1/reports/debtors` отдаёт `data.debts` (1210) и `data.advances` (3510) раздельно; не вычитать одно из
  другого в интерфейсе — зачёт делает бухгалтер документом.
- Запись: см. ниже (этап 4). Пока у коннектора нет `ODATA_REST_CONFIRM_TOKEN`, карточки согласования — как сейчас,
  MCP `write.*`.

**Этап 5 — HTTP-контракт записи для rag-buh (rag-backend → rag-onec-connector, внутренняя сеть):**

1. *Настройка коннектора:* `ODATA_REST_ENABLED=true`, `ODATA_REST_CONFIRM_TOKEN=<секрет ≥ 24 символов, не равный
   MCP_HTTP_TOKEN>` (хранить в секретах rag-backend, агенту и в промпт не передавать), `READ_ONLY=false`, в
   `ODATA_HTTP_WRITE_TOOLS` — инструменты, равнозначные нужным операциям (таблица в разделе 5, этап 4). Боевые базы —
   `writable: false` в `X-OneC-Connection` (предпросмотр работает, confirm — `403 database_read_only`).
2. *Общие заголовки каждого запроса:* `Authorization: Bearer <MCP_HTTP_TOKEN>`, `X-OneC-Connection: <base64url JSON
   {id, baseUrl, username, password, writable, label}>` (как у `/mcp`), `X-Organization: <id | БИН/ИИН | название>`
   организации клиента (DECISIONS #7: без него в базе с одной организацией берётся она; с несколькими запись — `422
   organization_required` с перечнем `candidates`), `Content-Type: application/json` у тел.
3. *Предпросмотр* готовит агент — через `onec.request` (MCP) или бэкенд напрямую:
   `POST /v1/documents/sales` `{"counterparty": "<id|БИН>", "contract": "<id>", "comment": "…", "tables": {"Товары":
   [...]}}` → `202` и операция (`operationId`, `card.title`, `card.steps`, `card.notes`, `card.warnings`, `changes`,
   `payload`, `writable`, `writeBlocked`, `plannedId`, `expiresAt`). Повтор с тем же `Idempotency-Key` (рекомендуется:
   id сообщения агента + номер вызова) — та же операция.
4. *Карточка согласования:* бэкенд показывает пользователю `card` и `changes` (для `postedPolicy=repost` — три шага и
   предупреждение «документ временно будет непроведён»; `advance_offset` — отдельным предупреждением). Если
   `writable: false` — кнопку подтверждения не показывать, вывести `writeBlocked.reason`.
5. *Подтверждение* — только бэкенд по нажатию пользователя: `POST /v1/operations/{operationId}/confirm` без тела, с
   общими заголовками того же подключения и `X-Confirm-Token: <ODATA_REST_CONFIRM_TOKEN>`. Ответы: `201` + `Location`
   (создано: `id` = `plannedId`, `posted: false`), `200` (`outcome: applied | already_applied | applied_with_conflict |
   incomplete | outcome_unknown`), problem+json (`403`, `404 operation_not_found`, `409`, `410 operation_expired`,
   `412 version_mismatch`, `422 onec_rejected`, `502/503/504`).
6. *Обработка исхода:* `incomplete` — показать `instruction` (документ изменён, но не проведён; повторно не проводить
   автоматически); `applied_with_conflict` — показать `instruction`, предложить открыть документ;
   `outcome_unknown` — **не создавать заново**: повторить тот же confirm (безопасно: досверка по `plannedId`/версии,
   второй записи не будет) или опросить `GET /v1/operations/{id}`; `410`/`412` — новый предпросмотр; `409
   document_posted` на PATCH — предложить `?postedPolicy=repost` (одна карточка) или шаги `restSteps`.
   *Строки (волна 2, PR 2):* правка одной строки — `PATCH …/{id}/lines/{table}/{n}`, добавление — `POST
   …/lines/{table}`, удаление — `DELETE …/lines/{table}/{n}`; меняя количество, цену, ставку или номенклатуру, бэкенд
   (или агент) присылает `Сумма` и `СуммаНДС` строки, рассчитанные как в форме 1С, — иначе `422 missing_fields`
   (коннектор не считает). Карточка — `changes[].text` («Услуги, строка 2: Количество 2 → 3»).
   *Сценарии (волна 2, PR 3):* `POST /v1/workflows/quick-invoice` с аргументами `write.sales.quick_invoice` (`buyer`,
   `lines`, …; без `batchKey`, `confirm`, `operationId`, `database`, `outputDir`). `200 needs_input` — операции нет:
   показать `choices`/`questions` агенту (пользователю), уточнить тело и повторить POST. `202` — карточка: `card.summary`
   (покупатель, договор, строки, итоги), `card.steps` (что будет создано), `card.possibleDuplicates` (не пуст — спросить
   «использовать существующий» или «создать ещё» **до** подтверждения), `card.notes` (НДС строки — по ставке, как в
   форме 1С). Confirm — как у всех операций: `201` + `Location` счёта, `data.ids`, `data.print[].path` (PDF — `GET` по
   ссылке); `412 version_mismatch` — данные изменились, новый предпросмотр; `outcome_unknown` — повторить confirm. В
   `ODATA_HTTP_WRITE_TOOLS` нужен `write.sales.quick_invoice`.
   *Сценарии (волна 2, PR 4)* — так же: `POST /v1/workflows/quick-sale` (`basis` — счёт, или `buyer` + `lines`; с
   `basis` организация — из счёта), `/reconciliation` (`counterparty`, `from`, `to`; цифры — из регистра 1С, в
   `card.summary`), `/services-receipt` (аргументы `create_services_receipt`; суммы и НДС строк присылает клиент). Документ
   создаётся непроведённым, провести — отдельная операция `…/actions/post`. Поступление по образцу (`sampleRef`) после
   перезапуска коннектора — `412`, новый предпросмотр. В `ODATA_HTTP_WRITE_TOOLS` — `write.sales.quick_sale`,
   `write.counterparty.quick_reconciliation`, `write.purchase.create_services_receipt`.
   *Начисление зарплаты за месяц (17.12.2026):* `POST /v1/workflows/payroll` (`period` `YYYY-MM`; `employees`,
   `accrualKind`, `department`, `reflection` — значения и где их взять — `x-values` в `GET /v1/schema/payroll`).
   Строки — плановые начисления сотрудников из кадровых данных 1С, без «Результат»; `200 needs_input` с `blockers`
   (никто не работает, сотрудник не работает, период закрыт, начисление месяца уже есть — показать пользователю;
   дубль — по его решению повторить с `allowDuplicate: true`). После confirm (`201`, `Location`
   `/v1/payroll/accruals/{id}`) бэкенд вызывает onec-calc «Рассчитать» по `id` — суммы, налоги и удержания считает 1С.
   В `ODATA_HTTP_WRITE_TOOLS` — `write.payroll.create_payroll_accrual`.
   *Счёт на оплату поставщика (17.12.2026):* `POST /v1/workflows/supplier-invoice` (`supplier`, `lines`; синонимы
   полей и 1С-имена принимаются, лишние поля — предупреждение в `card.warnings`, не `422`; значения и где их взять —
   `x-values` в `GET /v1/schema/supplier-invoice`). `200 needs_input` — несколько поставщиков, договоров или номенклатур,
   поставщик, договор «С поставщиком», номенклатура или счёт организации не найдены (вопрос пользователю, повтор с
   `value` варианта; нет нужного — `useTool`: `create_counterparty`, `create_contract`, `create_nomenclature`) или блокер (период закрыт; тот же входящий номер — по решению
   пользователя `allowDuplicate: true`). `422` — недопустимое значение (формат, сумма, ставка, валюта), поле и `allowedValues`: исправить одним повтором. После confirm (`201`,
   `Location` `/v1/documents/supplier-invoices/{id}`) документ непроведённый. В `ODATA_HTTP_WRITE_TOOLS` —
   `write.purchase.create_supplier_invoice`.
   *Сценарии (волна 2, PR 5):* `POST /v1/workflows/import-receipt` (аргументы `create_import_receipt`); `200
   needs_input` с `pendingItems` — сначала создать товары запросами из `actions` (`POST
   /v1/catalogs/items/actions/copy-import-item`, каждая — своя карточка и confirm), затем повторить тот же POST.
   `POST /v1/workflows/kitting-edvs` (`basisRef`, `date`, …): `needs_input` — показать `questions`, ответ положить в поле
   `answerIn`, пересмотренную карточку `currentPlan` — в `proposedPlan`. `200 already_applied` — объект уже есть,
   подтверждать нечего. ЭДВС после `outcome_unknown`: повтор confirm безопасен, но может ответить `409
   operation_conflict` — тогда сверить черновик в 1С, автоматически не повторять. В `ODATA_HTTP_WRITE_TOOLS` —
   `write.purchase.create_import_receipt`, `write.catalog.copy_import_item`, `write.warehouse.create_kitting_edvs`.
   *Уровень A второй волны (PR 7):* склад, ОС/НМА, возврат поставщику, доп. расходы, цены и их справочники — обычные
   `POST`/`PATCH`/`DELETE` и `actions/post` с теми же карточками; показывать пользователю `card.notes` (что 1С посчитает
   сама) и `card.postingHints` (ожидаемые проводки — подсказка). Доп. расходы: `Сумма`/`СуммаНДС` шапки — из документа
   поставщика; распределение по товарам коннектор не делает — либо прислать `СуммаРаспределения` строк (сумма = шапке,
   иначе `422`), либо распределить в 1С до проведения. Ценная бумага с тем же наименованием — `422 invalid_input`
   (предложить существующую). В `ODATA_HTTP_WRITE_TOOLS` — как у документов первой волны; ценные бумаги —
   `write.catalog.create_security`, прочие справочники — `write.entity.update_entity`.
   *Уровень B второй волны (PR 8)* — только `GET`: зарплатные, налоговые, регламентные документы, ЭДВС, их справочники
   и 17 регистров (записи; остатки и обороты не считаются — для остатков отчёты `/v1/reports/*`). Запись — `405
   method_not_allowed`, причина — в `detail` (и `readOnlyNote` схемы): показать пользователю, не повторять; ЭДВС
   комплектации — `useEndpoint` `/v1/workflows/kitting-edvs`.
   *Вложения (PR 9):* `POST /v1/{group}/{resource}/{id}/attachments` с телом `{"name": "Счёт 12.pdf",
   "contentBase64": "<base64>", "description": "…"}` (pdf, jpg, png, xls/xlsx, doc/docx, xml, zip, txt; до 10 МБ;
   `Content-Type: application/json`). Карточка — `card.attachment` (имя, размер, sha256, тип, владелец); confirm — `201`,
   `Location` файла, `data.contentCheck.verified` (false — показать `instruction`, проверить файл в 1С, не повторять).
   `415` — другой тип файла (или расширение не совпадает с содержимым), `413` — файл больше потолка, `424` — справочник
   файлов объекта не опубликован. Удалить файл через REST нельзя. В `ODATA_HTTP_WRITE_TOOLS` — `write.entity.update_entity`.
7. *Отмена:* `POST /v1/operations/{id}/cancel` (пользователь отказался) — операция `cancelled`, confirm по ней — `409`.
8. *Хранение (волна 2, PR 1):* операции — в журнале на томе коннектора (`/data/rest-operations`): предпросмотр 30 мин,
   результат 7 дней, неопределённый исход — год; перезапуск коннектора их не стирает (confirm прежнего предпросмотра
   работает, повтор — `replayed`). `409 operation_conflict` с `damaged: true` — запись журнала не читается: сверить
   объект по `plannedId`, новый предпросмотр. После сбоя — `GET /v1/operations?status=outcome_unknown`. Агент confirm
   вызвать не может: через `onec.request` — всегда `403 forbidden_scope`.
9. *Коды ошибок записи* (поле `code` в problem+json и в `structuredContent.error` шлюза): `document_posted`,
   `deletion_marked`, `folder_not_empty`, `version_mismatch`, `precondition_required`, `missing_fields`,
   `unknown_field`, `read_only_field`, `calculated_by_1c`, `offset_requires_consent`, `organization_required`,
   `ambiguous_reference`, `ref_not_found`, `write_disabled`, `write_not_allowed`, `database_read_only`,
   `unsupported_profile`, `idempotency_key_reused`, `operation_not_found`, `operation_conflict`, `operation_expired`,
   `post_not_applied`, `confirm_disabled`, `forbidden_scope`, `payload_too_large`, `unsupported_media_type` (вложение),
   `external_action` (calculate — onec-calc), `not_implemented` (с `useTool` — чем это сделать сейчас).

## 8. Что осталось

- Этап 1 (хвост): продолжение (`nextCursor`) во **всех** списках MCP (в REST — есть: списки, строки, отчёты с
  продолжением), разбиение периода при таймауте, `ODATA_MAX_RESPONSE_CHARS` для ответов MCP (в REST — есть), дедлайн
  вызова, лимит параллельности на базу в stdio-режиме (в HTTP и REST — пул), подсказки субсчетов для «счёт не найден».
- Этап 2 (хвост): keyset-курсор (риск R3 — проверка на Aru Market); примеры схемы (подсказки проводок `KZ_FLOW` в
  `/v1/schema` — есть с волны 2 PR 6); перевод тел
  `search_documents` / `get_document` / `list_catalog` / create/update/post/copy на ядро без изменения их ответов
  (отклонение 16).
- Этап 3 (хвост): `GET /v1/documents/similar` (поиск образца — замена `onec_similar_documents`); режимы регистров
  `balance` / `turnover` / `slice-last`; живая проверка на Aru Market (`published` всех ресурсов В1, `424` для
  неопубликованных) и теневой режим rag-buh на боевых базах (`writable:false`) — вне репозитория, нужен доступ к 1С;
  замер p95 REST против MCP.
- Этап 4 (хвост): все сценарии `/v1/workflows/*` подключены (волна 2, PR 3–5) и действие `copy-import-item` (PR 5);
  остальные действия-инструменты (`copy`, `create-based-on`, `move`, `create-folder`, `link-invoice`, `set-basis`,
  `create-import`, `link-import-receipt`) — `501` с `useTool` (PR 10 не делается, DECISIONS2 #12); прикрепление файлов
  `POST …/attachments` — сделано (волна 2, PR 9; удаления и замены файла через REST нет — PLAN2 §5); запись проводок
  `PUT /v1/documents/manual-entries/{id}/entries` (с полной проверкой зачёта 3510/1210 по счетам) — PR 11 не делается
  (DECISIONS2 #12), проводки — MCP `write.accounting.set_operation_entries`. Не делаются:
  `X-Batch-Key`/`batchKey` (DECISIONS2 #6 — в REST `422`), `409 preview_stale` (смена данных сценария —
  `412 version_mismatch`); общий журнал операций для нескольких
  экземпляров коннектора за пределами одного тома (Redis/БД — вне объёма: в проде один контейнер; на одном томе —
  файловые замки, волна 2 PR 1); таблица токенов со scope / `X-Consent-Token` (план §8, риск R5).
- Волна 2 (PLAN2, DECISIONS2): **все PR 1–9 сделаны** (итог — раздел 5, «Итог волны 2»); PR 10–11 не делаются
  (DECISIONS2 #12). Что осталось по волне 2 — только проверки на живой базе, их делает оркестратор (`npm run
  test:live:rest -- --db <Aru> --yes`, нужен доступ к 1С и локальная правка safe-fetch сборки стенда — PLAN2 §2):
  - первый прогон (16.12.2026, `9364aae`) — 171 из 176, все 5 провалов разобраны и исправлены (раздел 5, «Живой
    прогон стенда на Aru Market»); **повторный прогон** — после коммита исправлений: ожидаются зелёные PR 1 (лог старта),
    PR 4 (services-receipt — `needs_input` → ответ статьёй затрат → `202`), PR 9 (confirm `201`, `verified`, те же
    байты), перемещение — «пропущено (нет данных на базе)», код возврата 0;
  - сценарии стенда PR 1–9 зелёные, всё ZZ-TEST непроведено и помечено (в т.ч. файл PR 9), № 16 не тронут;
  - вложения (PR 9): формат `ФайлХранилище` на Aru проверен оркестратором напрямую (отклонение 111) — через стенд
    («те же байты», `contentCheck.verified`) подтверждается повторным прогоном;
  - опубликованность второй волны на Aru — таблицы из последних строк стенда PR 6 и PR 8; записи регистров через
    `_RecordType` (отклонение 98), имена реквизитов и частей уровня A (отклонение 87);
  - неопубликованные на Aru объекты не публикуются самостоятельно (DECISIONS2 #8б) — они проверены только юнит-тестами;
    публикация — по отдельной команде владельца.
  После прогона — merge PR волны 2 в main только после «да» владельца (DECISIONS §общие правила).
- Этап 5 (вне репозитория): rag-buh — карточка согласования по операции REST и confirm своим токеном (раздел 7),
  A/B REST ↔ MCP.
- Этап 6: вторая волна читается вся (уровень A — PR 6, уровень B — PR 8), уровень A и пишется (PR 7); запись уровня B
  не делается (DECISIONS2 #7, #13; расчёты 1С — DECISIONS #1). Режимы регистров `balance`/`turnover` — по запросу.
  Живая запись уровня A на Aru — стенд «PR 7» (оркестратор); неопубликованные на Aru ресурсы второй волны проверены
  только юнит-тестами.
- По запросу (вне волны 2): действия-инструменты PR 10 и проводки PR 11 (DECISIONS2 #12), `DELETE`/замена вложений,
  `move`/`create-folder`, режимы регистров, MIME-типы xls/doc/zip при чтении вложения (сейчас
  `application/octet-stream`, как у `read.files.get_attachment`).

## 9. Коды ошибок

Поле `type` в `application/problem+json` — ссылка на строку этой таблицы:
`https://github.com/malikyantizhanov/1c-odata-mcp-kz/blob/main/docs/REST.md#<code>` (`PROBLEM_TYPE_BASE` в
`src/core/problem-details.ts`). Те же коды — в `structuredContent.error.code` MCP-инструментов и шлюза
`onec.request`. Тест `test/docs-anchors.test.ts`: у каждого кода из `PROBLEM_CODES` есть якорь, лишних якорей нет.
`retryable: true` — только у 429/502/503/504 на чтении.

| Код | Статус | Что значит | Что делать |
|---|---|---|---|
| <a id="malformed_request"></a>`malformed_request` | 400 | Запрос не разобран: путь вне `/v1`, тело не JSON или не объект, неверная кодировка, заголовок `X-OneC-Connection`, тело у DELETE/действия/confirm, `Idempotency-Key` не ASCII | Исправить запрос по `detail` |
| <a id="unknown_filter"></a>`unknown_filter` | 422 | Неизвестный или неприменимый к ресурсу параметр (тихого пропуска нет) | Параметры — `allowedValues`, `GET /v1/schema/{r}` |
| <a id="unknown_field"></a>`unknown_field` | 422 | Неизвестное поле в теле записи или в `fields`; в теле сценария — поле вне схемы инструмента или поле сервера (`confirm`, `operationId`, `database`, `outputDir`, `batchKey`) | Ближайшее имя — `suggestion`; поля — `GET /v1/schema/{r}` |
| <a id="unknown_sort"></a>`unknown_sort` | 422 | Сортировка не из белого списка | `allowedValues` |
| <a id="invalid_value"></a>`invalid_value` | 422 | Значение не того типа или вне диапазона (дата, число, GUID, `limit`, `status`) | Исправить значение `field` |
| <a id="conflicting_params"></a>`conflicting_params` | 422 | Синоним и канонический параметр с разными значениями | Оставить один |
| <a id="resource_unknown"></a>`resource_unknown` | 404 | Нет такой группы или ресурса (на записи нечёткое имя не исправляется) | `suggestion`, `GET /v1/resolve?name=` |
| <a id="resource_planned"></a>`resource_planned` | 501 | Ресурс второй волны ещё не реализован (с волны 2 PR 8 таких в реестре нет — код для явно отложенных) | MCP-инструмент из `useTool` или позже |
| <a id="object_not_found"></a>`object_not_found` | 404 | Объекта с таким id нет (или он в другом ресурсе — подсказка) | Проверить id, `suggestion` |
| <a id="method_not_allowed"></a>`method_not_allowed` | 405 | Метод не поддерживается ресурсом (отчёты, регистры, классификаторы — только чтение) | `allow`, `useEndpoint` |
| <a id="document_posted"></a>`document_posted` | 409 | Правка или пометка проведённого документа | `?postedPolicy=repost` (одна операция, три шага) или шаги `restSteps` |
| <a id="deletion_marked"></a>`deletion_marked` | 409 | Объект помечен на удаление — проводить/править нельзя | Снять пометку: `actions/restore` |
| <a id="folder_not_empty"></a>`folder_not_empty` | 409 | Пометка папки с живыми элементами | Сначала элементы |
| <a id="version_mismatch"></a>`version_mismatch` | 412 | Объект изменился после предпросмотра (`If-Match`/`basisVersion`); у сценария — данные в 1С (покупатель, договор, номенклатура, дубли) изменились после предпросмотра, в 1С ничего не записано (`writeAttempted: false`) | Новый `GET` и новый предпросмотр |
| <a id="precondition_required"></a>`precondition_required` | 428 | `PUT` без `If-Match` | Передать ETag из `GET /{id}` |
| <a id="missing_fields"></a>`missing_fields` | 422 | Не хватает обязательных полей (`missing`) | Дополнить тело |
| <a id="read_only_field"></a>`read_only_field` | 422 | Поле только для чтения (`posted`, `deleted`, `id`, `version`) | Проведение — `actions/post`, пометка — `DELETE` |
| <a id="calculated_by_1c"></a>`calculated_by_1c` | 422 | Суммы расчётной части зарплаты пишет только 1С | Расчёт — onec-calc «Рассчитать» в rag-buh |
| <a id="organization_required"></a>`organization_required` | 422 | В базе несколько организаций, а `X-Organization` нет | Заголовок `X-Organization` из `candidates` |
| <a id="ambiguous_reference"></a>`ambiguous_reference` | 422 | Название ссылки подходит к нескольким объектам | Передать id из `candidates` |
| <a id="not_found"></a>`not_found` | 422 | Субконто счёта не найдено среди активных элементов | Уточнить счёт, название, БИН/ИИН или GUID |
| <a id="ref_not_found"></a>`ref_not_found` | 422 | Ссылка (id, БИН, название) не найдена | Проверить значение, найти через список ресурса |
| <a id="not_published"></a>`not_published` | 424 | Объект 1С не опубликован в составе OData этой базы | Добавить объект в состав OData (по просьбе владельца) |
| <a id="database_read_only"></a>`database_read_only` | 403 | `READ_ONLY=true` или `writable:false` у подключения | Включает администратор коннектора / бэкенд |
| <a id="write_disabled"></a>`write_disabled` | 403 | Запись этим путём отключена (корректировка долга — только предпросмотр, DECISIONS #11) | `manual-entries` с согласием |
| <a id="cursor_mismatch"></a>`cursor_mismatch` | 422 | Рядом с курсором переданы другие отборы, сортировка или поля | Передать один `cursor` |
| <a id="external_action"></a>`external_action` | 501 | Действие выполняется вне коннектора (`calculate` — onec-calc) | Вызвать onec-calc в rag-buh, затем `GET` |
| <a id="not_implemented"></a>`not_implemented` | 501 | Запись этим путём через REST пока не выполняется | MCP-инструмент из `useTool` |
| <a id="onec_rejected"></a>`onec_rejected` | 422 | 1С детерминированно отклонила запрос (реквизиты, XDTO, права на объект) | Исправить данные по `onec.message`; повтор без изменений не поможет |
| <a id="onec_unavailable"></a>`onec_unavailable` | 503 | 1С недоступна (сеть, публикация) | Повторить позже (`Retry-After`) |
| <a id="onec_timeout"></a>`onec_timeout` | 504 | 1С не ответила вовремя | Чтение — повторить; запись — смотреть статус операции |
| <a id="onec_bad_response"></a>`onec_bad_response` | 502 | Ответ 1С не разобран | Повторить; при повторении — в issue |
| <a id="too_many_requests"></a>`too_many_requests` | 429 | Лимит запросов 1С или коннектора | Повторить позже |
| <a id="internal_error"></a>`internal_error` | 500 | Сбой коннектора | `traceId` — в лог контейнера |
| <a id="unauthorized"></a>`unauthorized` | 401 | Нет или неверный `Authorization: Bearer <MCP_HTTP_TOKEN>` | Ключ `/mcp` |
| <a id="forbidden_scope"></a>`forbidden_scope` | 403 | Недостаточно прав: confirm через шлюз агента (всегда) или неверный `X-Confirm-Token` | Подтверждает только бэкенд по нажатию пользователя |
| <a id="confirm_disabled"></a>`confirm_disabled` | 403 | `ODATA_REST_CONFIRM_TOKEN` не задан — confirm через REST выключен | Запись — MCP-инструментами `write.*` |
| <a id="action_unknown"></a>`action_unknown` | 404 | У ресурса нет такого действия | `allowedValues` |
| <a id="invalid_input"></a>`invalid_input` | 422 | Неверные аргументы MCP-инструмента | Исправить по тексту ошибки |
| <a id="aggregate_overflow"></a>`aggregate_overflow` | 422 | Слишком много строк для точного итога | Сузить период или отбор |
| <a id="onec_error"></a>`onec_error` | 502 | Ошибка 1С (5xx) | Повторить чтение; запись — статус операции |
| <a id="onec_forbidden"></a>`onec_forbidden` | 403 | 1С отказала в доступе (логин, права пользователя OData) | Проверить учётку подключения |
| <a id="operation_not_found"></a>`operation_not_found` | 404 | Операции нет: неверный id, другое подключение, истёк срок хранения (журнал в памяти — ещё и перезапуск) | Новый предпросмотр; созданное ищите по `plannedId` |
| <a id="operation_conflict"></a>`operation_conflict` | 409 | Операция в другом состоянии (отменена, выполнена, исход не подтверждён), выполняется другим экземпляром коннектора или её запись в журнале повреждена (`damaged: true`) | По `detail`: `GET /v1/operations/{id}`; повреждена — сверить объект по `plannedId`, новый предпросмотр |
| <a id="operation_expired"></a>`operation_expired` | 410 | Срок предпросмотра истёк | Новый предпросмотр |
| <a id="idempotency_key_reused"></a>`idempotency_key_reused` | 422 | Тот же `Idempotency-Key` с другим запросом | Новый ключ; прежняя операция — `operationId` |
| <a id="write_not_allowed"></a>`write_not_allowed` | 403 | Нет равнозначного инструмента в `ODATA_HTTP_WRITE_TOOLS` | Включает администратор коннектора |
| <a id="unsupported_profile"></a>`unsupported_profile` | 422 | Конфигурация не подтверждена как «Бухгалтерия для Казахстана» — запись не выполняется | `GET /v1/system/capabilities` |
| <a id="offset_requires_consent"></a>`offset_requires_consent` | 422 | Тело похоже на зачёт аванса 3510/1210 без `offsetAdvance: true` | Явное решение бухгалтера; автозачёта нет |
| <a id="payload_too_large"></a>`payload_too_large` | 413 | Тело больше 1 МБ; у вложения (`POST …/attachments`) — файл больше потолка (10 МБ, `ODATA_REST_MAX_UPLOAD_BYTES`) | Разбить запись; файл — уменьшить |
| <a id="unsupported_media_type"></a>`unsupported_media_type` | 415 | Вложение: расширение не из разрешённых (pdf, jpg, png, xls/xlsx, doc/docx, xml, zip, txt) или содержимое (сигнатура) не того типа, что в имени | Прислать файл разрешённого типа с верным расширением |
| <a id="outcome_unknown"></a>`outcome_unknown` | 200 / ошибка MCP | Исход записи неизвестен (1С не ответила) | Не создавать заново: повторить confirm (досверка без дубля), список — `GET /v1/operations?status=outcome_unknown` |
| <a id="not_written"></a>`not_written` | 409 | 1С не ответила на запись, и через 15 минут записи в 1С нет | Новый предпросмотр |
| <a id="post_not_applied"></a>`post_not_applied` | 409 | 1С приняла проведение (отмену), но `Posted` не изменился | Исправить документ в 1С, новый предпросмотр действия |
| <a id="document_not_supported"></a>`document_not_supported` | 422 | MCP: вид документа не поддерживается профилем Казахстана | `read.system.capabilities` — доступные документы |
| <a id="precondition_failed"></a>`precondition_failed` | 409 | Запись с непройденными проверками до записи (начисление зарплаты: никто не работает в месяце, сотрудник не работает, период закрыт, начисление месяца уже есть) — `blockers`; в 1С ничего не записано. В REST предпросмотр с блокерами — `200 needs_input`, confirm — `412` | Исправить тело по `blockers` (дубль — `allowDuplicate=true`), новый предпросмотр |
