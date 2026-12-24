# Общий HTTP-режим: один коннектор на много пользователей

Обычный режим (`1c-odata-mcp`, stdio) — один пользователь, базы в `.env` или файле баз. Общий HTTP-режим
(`1c-odata-mcp-http`, `src/http.ts`) нужен сервису, где **каждый пользователь подключает свою базу 1С**, а коннектор
один на всех: базы не настраиваются заранее, учётка приходит с каждым запросом.

```
сервис (бэкенд чата) ──POST /mcp, Bearer + X-OneC-Connection──► коннектор ──HTTPS/OData──► 1С пользователя
```

## Запуск

```bash
docker build -t 1c-odata-mcp-http .
docker run -d --name onec-connector -e MCP_HTTP_TOKEN=<случайная строка ≥ 24 символов> \
  -v onec_data:/data 1c-odata-mcp-http
```

Порт наружу не публикуйте: коннектор должен быть доступен только сервису (внутренняя сеть Docker).

| Переменная | По умолчанию в образе | Смысл |
|---|---|---|
| `MCP_HTTP_TOKEN` | — (обязательна) | Общий ключ: запрос без `Authorization: Bearer <ключ>` — 401 |
| `PORT` | `8080` | Порт HTTP |
| `READ_ONLY` | `true` | Запрет записи для всех баз; запись включается только явно `READ_ONLY=false` |
| `ODATA_HTTP_WRITE_TOOLS` | — (пусто) | Пишущие инструменты общего режима через запятую, напр. `write.sales.quick_invoice,write.sales.quick_sale`; пусто — ни одного |
| `ODATA_RETRIES` | `1` | Повторы запросов к 1С при сбоях |
| `ODATA_HEDGE_MS` | `6000` | Через сколько мс тишины 1С послать запасной запрос на чтение и взять первый ответ; `0` — не посылать. Записи не дублируются |
| `ODATA_WRITE_JOURNAL_DIR`, `ODATA_CACHE_DIR` | `/data/…` | Журнал записи и кеш `$metadata` — на томе `/data` |
| `MCP_LOG_STDERR` | `1` | Логи в stderr (`docker logs`), а не в файл, как под stdio-клиентом. Вне Docker процессу без TTY (systemd, pm2, стенд `live-rest`) тоже нужна, иначе лог — в `<tmpdir>/1c-odata-mcp/server.log` |
| `ODATA_REST_ENABLED` | `false` | `true` — поднять REST `/v1` (чтение; запись — предпросмотр + confirm бэкендом) в этом же процессе за тем же ключом `MCP_HTTP_TOKEN`; выключен — `/v1` отдаёт 404. Подробно — [REST.md](REST.md) |
| `ODATA_MCP_ENABLED` | `true` | `false` — закрыть `POST /mcp` (404): работает только REST `/v1`; требует `ODATA_REST_ENABLED=true` |
| `ODATA_REST_CONFIRM_TOKEN` | — | Токен бэкенда для `POST /v1/operations/{id}/confirm` (заголовок `X-Confirm-Token`, ≥ 24 символов, не равен `MCP_HTTP_TOKEN`); не задан — confirm через REST `403`, запись — MCP-инструментами |
| `ODATA_REST_PREVIEW_TTL_MINUTES` | `30` | Срок жизни предпросмотра записи REST (1–10080 мин) |
| `ODATA_REST_OPERATIONS_STORE` | `file` | Журнал операций записи REST: `file` — файл на операцию в каталоге ниже (предпросмотр и результат переживают перезапуск, повторный confirm не пишет второй раз); `memory` — в памяти процесса (откат) |
| `ODATA_REST_OPERATIONS_DIR` | `/data/rest-operations` | Каталог журнала (по умолчанию — `rest-operations` рядом с `ODATA_WRITE_JOURNAL_DIR`), права 0700, файлы 0600, данные операции зашифрованы (ключ `.snapshot-key` в каталоге). Каталог недоступен на запись: при заданном `ODATA_REST_CONFIRM_TOKEN` или явном `file` коннектор не стартует, иначе — предупреждение и память |
| `ODATA_REST_OPERATIONS_RETAIN_HOURS` | `168` | Сколько хранить завершённую операцию (1–8760 ч, 7 дней). Операции с неопределённым исходом (`outcome_unknown` и т.п.) хранятся год, нечитаемые записи не удаляются |
| `ODATA_REST_MAX_UPLOAD_BYTES` | `10000000` | Потолок файла вложения `POST /v1/…/{id}/attachments` (1–10 000 000 байт, 10 МБ; больше нельзя, иное — ошибка старта). Тело этого маршрута — до ~13,4 МБ (base64), остальных — 1 МБ. Байты файла до confirm — в каталоге журнала отдельным зашифрованным файлом `op_…blob` |
| `ODATA_MAX_RESPONSE_CHARS` | `200000` | Потолок данных одного ответа списка REST (символов JSON): остаток — продолжением `nextCursor` |

Остальные `ODATA_*` (таймаут, размер страницы, лимиты строк) — как в `.env.example`. Переменные баз
(`ODATA_BASE_URL`, `ODATA_DB_*`, `ODATA_CONFIG`) в этом режиме не читаются.

## Запрос

`POST /v1/tools/{имя}` — вызов одного инструмента без протокола MCP: тело — аргументы, ответ — `{content,
structuredContent, isError}`, как у `/mcp`; отказ инструмента — тоже `200`, статус говорит только о доставке. Список —
`GET /v1/tools`. Пишущий инструмент принимается только с `X-Confirm-Token` (если `ODATA_REST_CONFIRM_TOKEN` задан).
Ответ несёт `X-Connector-Version`. Агенту (шлюз `onec.request`, OpenAPI) этот вызов не показывается.

`POST /mcp` — Streamable HTTP без сессий (каждый запрос самостоятелен; `GET`/`DELETE` — 405). Заголовки:

- `Authorization: Bearer <MCP_HTTP_TOKEN>`;
- `X-OneC-Connection: <base64url(JSON)>`, где JSON:

```json
{ "id": "3f2c…", "baseUrl": "https://…/odata/standard.odata/", "username": "odata", "password": "…",
  "writable": false, "label": "ТОО «Ромашка»" }
```

`id` — идентификатор подключения в сервисе (латиница, цифры, `-`, `_`): из него имя базы `c_<id>` — параметр
`database` инструментов и папка журнала записи. Запись возможна, только если `writable: true` **и** `READ_ONLY=false`;
пишущие инструменты, как и в обычном режиме, сначала дают предпросмотр, а пишут при `confirm=true` с `operationId`.

`GET /healthz` — `{ "ok": true, "version": "…" }` без авторизации.

`GET /v1/…` (при `ODATA_REST_ENABLED=true`) — нормализованный REST: те же `Authorization` и `X-OneC-Connection`,
плюс `X-Organization` (организация по умолчанию). Ошибки — `application/problem+json`. Контракт — `GET /v1/openapi.json`
и [openapi.json](openapi.json), описание — [REST.md](REST.md). Запись через REST (`POST`/`PUT`/`PATCH`/`DELETE`) —
только предпросмотр (`202`, `operationId`); пишет `POST /v1/operations/{id}/confirm` с `X-Confirm-Token`, при тех же
`writable`, `READ_ONLY=false` и белом списке `ODATA_HTTP_WRITE_TOOLS` (соответствие инструментам — в REST.md).

## Чем отличается от обычного режима

- Шлюз `meta.list_tools` / `meta.call_tool` **есть**, но работает только с инструментами этого сервера после
  фильтра: неопубликованный `write.*` через `meta.call_tool` не вызвать (ответ объясняет, что инструмента нет в
  `ODATA_HTTP_WRITE_TOOLS`, и называет разрешённые). Печатные формы
  `read.document.print_*` и вложения `read.files.*` разрешены: PDF и файлы отдаются ресурсом MCP, на диск коннектора
  при `printToDisk=false` ничего не пишется; быстрые инструменты (`quick_invoice`, `quick_sale`, `quick_reconciliation`)
  при создании печатают PDF ресурсом в ответе записи (без диска). Вложения в общем режиме — не больше 10 МБ.
- **Запись** — только инструменты из `ODATA_HTTP_WRITE_TOOLS` (и `write.operation.status` вместе с ними), при
  `READ_ONLY=false` и `writable: true` у подключения. Почему запись выключена, показывает блок `write` в
  `read.system.capabilities` / `read.system.health_check` (`reason`: `read_only_env`, `writable_false_header`,
  `shared_no_write_tools` …) — с текстом, кто её включает.
- **Проверка новой версии** (`server.latest` в `health_check`/`capabilities`) ходит на `api.github.com` (≈2 с,
  кеш 6 ч); без выхода в интернет поставьте `ODATA_UPDATE_CHECK=false`.
- **Сеть:** адрес базы присылает пользователь, поэтому запросы к 1С не уходят во внутренние и служебные сети
  (`10/8`, `172.16/12`, `192.168/16`, `127/8`, `169.254/16`, `100.64/10`, IPv6-локальные) — проверяются все адреса из
  DNS в момент соединения; перенаправления (3xx) запрещены — укажите точный адрес OData.
- **Пул подключений:** подключение (с его кешами `$metadata`, плана счетов, субконто) переиспользуется между запросами,
  пока учётка та же; сменились адрес, логин, пароль или право записи — новое подключение. Не больше 4 одновременных
  запросов к одной базе, простаивающие подключения освобождаются через 30 минут.
- **Логи** без пароля, `Authorization` и `X-OneC-Connection`.

### Создание банка

Для `write.catalog.create_bank` добавьте точное имя в `ODATA_HTTP_WRITE_TOOLS` и в список разрешённых
инструментов вызывающего приложения. Инструмент не включается в общий HTTP-доступ автоматически.
Вход: `name` (проверенное наименование), `bik` (8/11 символов SWIFT или 9 цифр), `database?`.
Сначала предпросмотр, затем те же аргументы с `confirm=true` и `operationId` из ответа.
Банк создаётся отдельно от счёта: после него вызывается `write.counterparty.create_bank_account`.
Существующий БИК блокирует создание, в том числе если банк помечен на удаление; его карточку инструмент не меняет.
Внешний реестр банков не вызывается — достоверность исходных реквизитов должна быть проверена до запроса.
