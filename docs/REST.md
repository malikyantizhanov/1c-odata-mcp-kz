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
| `errorCode`, `errorKind`, `errorMessage` | код (`invalid_input`, `not_published`, `onec_not_found`, `internal_error`, …), класс и текст (обрезан до 300) |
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

## 6. Отклонения от плана

_(пока нет)_

## 7. Контракт для rag-buh (этап 5, вне репозитория)

- Журнал вызовов: строки `msg = "tool call"` в логе контейнера `rag-onec-connector` (JSON pino) — забирать в
  rag-postgres для метрик §12. Поля — раздел 4; аргументы без секретов, но с бизнес-данными — хранить как логи.
