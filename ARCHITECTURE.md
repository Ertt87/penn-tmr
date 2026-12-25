# Архитектура системы «Анализ кормления» (v2.1.2)

Техническое описание архитектуры приложения для разработчиков и сопровождения. Документ отражает фактическое устройство кодовой базы версии **2.1.2**.

---

## 1. Обзор и архитектурные принципы

**«Анализ кормления»** — локально-сетевое (*LAN-first*, *offline-tolerant*) клиент-серверное приложение для зоотехнического и технологического контроля кормления КРС на молочной ферме.

### Ключевые архитектурные решения (Architectural Drivers)

1. **Zero-dependency runtime.** Сервер написан целиком на стандартной библиотеке Python 3.8+ (`http.server`, `sqlite3`, `urllib`, `ctypes`, `threading`) без сторонних фреймворков. Фронтенд написан на чистом ES5-совместимом JavaScript, HTML5 и инлайновом SVG без сборщиков (`webpack`/`vite`), Node-рантайма на сервере или UI-фреймворков. Единственные внешние Python-пакеты — вендоренный `xlsxwriter` в `app/vendor/` (для генерации Excel) и `openpyxl` (включается в `TMR.exe` для `--import`).
2. **Offline-first на клиенте + Single Source of Truth на сервере.** Полевые замеры вносятся со смартфонов в коровнике/на траншеях, где Wi-Fi может пропадать. Открытая вкладка браузера хранит полную локальную реплику базы в `IndexedDB` и очередь исходящих изменений (`outbox`) в `localStorage`, а серверный SQLite (`data/tmr.sqlite`) выступает центральной точкой консолидации и аудита.
3. **Изоморфное расчётное ядро (`UMD`).** Вся зоотехническая математика (ситовой анализ, `Dgm`/`Sgm`, `CV`, `pef`/`peNDF`, индекс сортировки, возрастные нормы молодняка, вместимость миксеров, `groupInsights`) вынесена в чистый модуль [app/static/core.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/core.js) без привязки к DOM и сети. Он одинаково исполняется в браузере и в Node.js-тестах ([app/tests/core.test.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/tests/core.test.js)), где сверяется с эталонными формулами книги Excel.
4. **Document-over-SQLite с ревизионной историей.** Предметные записи хранятся как JSON-документы (`rec.data`) в универсальной таблице `rec` без жёстких миграций колонок при добавлении новых полей форм. Структурная целостность обеспечивается строгой валидацией на границе API в [app/server.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/server.py), а любая перезапись сохраняет предыдущую ревизию в таблице `history`.
5. **Single-file Windows distribution.** Для развёртывания на фермах без установки Python проект собирается скриптом [build_exe.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/build_exe.py) в один исполняемый файл `dist/TMR.exe` (`PyInstaller --onefile --noconsole`) с нативным системным треем Win32 ([app/tray.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/tray.py)).

---

## 2. Высокоуровневая схема системы

```mermaid
flowchart TD
    subgraph Clients["Клиенты в локальной сети (Браузеры)"]
        PC["ПК зоотехника (localhost:8090)"]
        Phone["Смартфон в коровнике (Wi-Fi / Offline IndexedDB)"]
    end

    subgraph DesktopHost["Серверный узел Windows (app/server.py / dist/TMR.exe)"]
        HTTP["ThreadingHTTPServer + Handler (0.0.0.0:8090)"]
        Sec["Security & Schema Guard (Host / Origin / CSP / JSON Validator)"]
        Sync["Sync & Audit Engine (push / sync_since / history / restore)"]
        SQLite[("SQLite data/tmr.sqlite (rec, history, meta)")]
        Backups["Atomic Backup & Rotation (data/backup + backup_dir)"]
        Excel["Excel Generator (build_journal.py + xlsxwriter)"]
        Tray["Win32 Tray & Dialogs (app/tray.py, ctypes)"]
        Net["Win32 Network & VPN Detector (GetAdaptersAddresses)"]
        BFF["Outbound BFF Proxy (Kepler & Telegram)"]
    end

    subgraph External["Внешние сервисы (по интернету с ПК-сервера)"]
        Kepler["Kepler External API v1 (feeding-references/groups, unloads)"]
        TG["Telegram Bot API (sendPhoto)"]
    end

    PC -->|"HTTP GET/POST + JSON"| HTTP
    Phone -->|"HTTP GET/POST + JSON"| HTTP
    HTTP --> Sec
    Sec --> Sync
    Sec --> Excel
    Sec --> BFF
    Sync <-->|"db_tx (BEGIN IMMEDIATE)"| SQLite
    SQLite -->|"sqlite3.backup + integrity_check"| Backups
    Backups -->|"Экспорт / Зеркало"| ExtDir["Внешняя папка backup_dir"]
    Tray --- HTTP
    Net --- HTTP
    BFF -->|"HTTPS Bearer Token (из config.json)"| Kepler
    BFF -->|"HTTPS Multipart (PNG + подпись)"| TG
```

---

## 3. Карта модулей и границы ответственности

| Компонент / файл | Размер (строк) | Слой | Ответственность |
|---|---:|---|---|
| [app/server.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/server.py) + `app/srv/*` | ~180 + ~2 500 | Backend / Host | Точка входа (`server.py` с прозрачным прокси `_ServerModule` в `srv.state`) и пакет подсистем: `state.py` (пути/конфиг), `validator.py`, `db.py` (SQLite/синк/история), `backups.py`, `excel_io.py`, `kepler.py`, `telegram.py`, `win_net.py`, `http_api.py` |
| [app/tray.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/tray.py) | ~430 | Windows UI | Оконный цикл Win32 (`WNDCLASSEXW`, `Shell_NotifyIconW`), контекстное меню трея (локальный адрес, все LAN-адреса, предупреждение о VPN, папка данных, лог, выход), копирование URL в буфер обмена без зависимостей |
| [build_journal.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/build_journal.py) / [app/build_journal.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/build_journal.py) | ~2 210 | Reporting / Import | Генерация многолистовой книги Excel (`xlsxwriter`) с живыми формулами Excel и поддержкой до 120 групп; копия в `app/` упаковывается в `TMR.exe` (идентичность контролируется тестом) |
| [build_exe.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/build_exe.py) | ~90 | Build | Сборка `dist/TMR.exe` в изолированном venv (`PyInstaller 6.22.3`, `openpyxl 3.1.5`, `--collect-submodules srv`), генерация `.ico`, исключение ненужных модулей |
| [app/static/index.html](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/index.html) | ~61 | Frontend Shell | Каркас SPA, боковая и нижняя навигация, подстановка хэшей файлов сервером, последовательное подключение всех модулей |
| [app/static/core.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/core.js) | ~1 390 | Domain Core | Пространство `window.TMR` (UMD): справочники норм, ситовые расчёты, `Dgm`/`Sgm`, плотность миксеров, `HEIFER_TMR_NORMS`, `dmCalc`, `intakeCalc`, `walkCalc`, `manureCalc`, `groupInsights`, сопоставление групп Kepler |
| [app/static/charts.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/charts.js) | ~250 | Presentation (SVG) | Пространство `window.Charts`: генерация адаптивных SVG-графиков трендов с целевыми коридорами и разрывами `null` |
| [app/static/storage.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/storage.js) | ~290 | Browser Storage | Пространство `window.TMRStorage` (v2.3.4): копия базы в `IndexedDB`, неотправленные правки отдельными ключами `tmr.p.<id>` в `localStorage`, перенос прежней памяти, запасной режим без `IndexedDB` |
| [app/static/store.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/store.js) | ~880 | State & Sync | Пространство `window.Store`: записи в памяти, очередь `outbox`, расчёты с пересчётом только затронутого раздела, `sync()` / `syncSoon()`, `resetAndFullPull()`, нормализация `settings`, каскадное переименование групп/ям/миксеров, обёртки API бэкапов и Kepler |
| [app/static/ui.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/ui.js) | ~170 | UI Primitives | Пространство `window.UI`: селекторы `$`/`$$`, XSS-безопасный `esc()`, генерация тегов `tag()`, форматирование дат и подсказок графиков |
| `app/static/views-*.js` (12 модулей) | ~9 700 | Views / Controllers | Пространство `window.Views`: общий контекст `views-common.js` (`V._`) + модули экранов (`views-home.js`, `views-sift.js`, `views-analytics.js`, `views-compare.js` (сравнение групп), `views-shifts.js` (график смен), `views-diag.js`, `views-intake.js`, `views-dm.js`, `views-walk.js`, `views-settings.js`, `views-help.js`) |
| [app/static/app.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/app.js) | ~240 | Router & Lifecycle | Hash-маршрутизатор (`#/...`), `flushEdit()` при смене маршрута, отложенная перерисовка `pendingRemoteRender` при вводе, запуск первичной синхронизации и фонового поллинга |
| [app/static/style.css](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/style.css) | ~470 | Styles | Адаптивная сетка (боковая панель ≥ 900 px / нижняя панель < 900 px), `overscroll-behavior-y: contain` для защиты от pull-to-refresh |
| [app/tests/core.test.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/tests/core.test.js) | ~770 | Unit / Golden Tests | 38 тестов Node.js (`node --test`): сверка расчётов с Excel, пробы Oelberg & Stone, нормы молодняка, плотность миксеров, `dmCalc`, `walkCalc`, Kepler-матчинг |
| [app/tests/store.test.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/tests/store.test.js) | ~370 | Storage & Sync Tests | 15 тестов Node.js с поддельным браузером: перенос памяти, закрытие вкладки без связи, две вкладки, переполнение, слияние, зависший сервер, смена базы |
| [app/tests/test_server.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/tests/test_server.py) | ~810 | Integration Tests | 17 `unittest`-тестов: синк/конфликты, история/корзина, бэкапы/восстановление, Excel экспорт/импорт, заглушки Telegram и Kepler, CSRF/Host/CSP безопасность |

---

## 4. Слой данных и SQLite

### Схема базы данных (`data/tmr.sqlite`)

```sql
CREATE TABLE IF NOT EXISTS rec (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    data       TEXT NOT NULL,     -- сериализованный JSON документа
    rev        INTEGER NOT NULL,  -- монотонно растущий server_seq
    updated_at TEXT,              -- ISO timestamp
    author     TEXT,              -- имя оператора
    deleted    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS rec_rev ON rec(rev);

CREATE TABLE IF NOT EXISTS history (
    id          TEXT NOT NULL,
    rev         INTEGER NOT NULL,
    data        TEXT NOT NULL,
    updated_at  TEXT,
    author      TEXT,
    deleted     INTEGER,
    replaced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_id_rev ON history(id, rev);

CREATE TABLE IF NOT EXISTS meta (
    k TEXT PRIMARY KEY,
    v TEXT
);
```

- **`meta.db_id`** (`uuid4().hex`) — уникальный идентификатор экземпляра БД.
- **`meta.epoch`** — логическая эпоха базы; увеличивается на `1` функцией `_bump_epoch_value` при каждом восстановлении из бэкапа (`restore_backup_file`).
- **`meta.server_seq`** — монотонный счётчик глобальных ревизий, защищённый от отката при удалении последних записей (`max(cur_seq, max_rec, max_hist)`).
- **`PRAGMA user_version`** (`SCHEMA_VERSION = 1`) — контролирует миграции схемы; перед обновлением устаревшей БД выполняется обязательный бэкап `tmr-premigrate-*.sqlite`.

### Сущности домена (`VALID_KINDS`)

| `kind` | Назначение | Ключевые поля в `data` |
|---|---|---|
| `session` | Просев корма пенсильванским ситом | `date`, `kind` (TMR/силос/сенаж/солома), `group`, `feedId`, `mixer`, `loadkg`, `dm`, `oper`, `samples[]`, `refusal[]`, `refusalKg`, `refusalDm`, `comment`, `tag` |
| `intake` | Суточное потребление СВ группой | `date`, `group`, `heads`, `fedKg`, `refusalKg`, `refNone` (остатки не взвешивали), `dm`, `refdm`, `keplerFedKg`, `keplerSource`, `comment` |
| `dm` | Замер сухого вещества ямы или TMR | `date`, `feed`, `stage` / `group`, `method` (сушка/готовый %), `reps[]`, `directDm`, `rationDm`, `batchKg` (legacy), `applied`, `harvestYear` |
| `walk` | Полевой обход группы | `date`, `group`, `stage`, `afterFeedHours`, `chewing`, `resting`, `chewsPerBolus`, `scores[5]` (баллы 1–5) |
| `manure` | Промывка навоза через сита | `date`, `group`, `w[3]` (три сита, г), `starch`, `tags[]`, `comment` |
| `shift` | График смен: одна запись на сутки (`id = 'shift_<дата>'`, v2.3.3) | `date`, `crew{}` — `{миксер: механизатор}`; при анализе кормоцеха важнее `op` из Kepler и `oper` из просева |
| `settings` | Единственная запись настроек (`id = 'settings'`) | `normSets`, `activeNorm`, `forage`, `p`, `m`, `dm`, `w`, `feeds[]`, `groupTypes{}`, `mixerSpecs{}`, `keplerGroups{}`, `groups[]`, `mixers[]`, `opers[]`, `users[]` |

### Транзакционность, конкурентность и резервное копирование

- Все операции с БД идут через контекстный менеджер `db_tx(write=...)` (`isolation_level=None`, `PRAGMA busy_timeout = 15000`), который явно открывает `BEGIN` для чтения или `BEGIN IMMEDIATE` для записи.
- Разделение блокировок в памяти:
  - `LOCK` — сериализует критические секции записи, бэкапов и восстановления БД;
  - `EXPORT_LOCK` — предотвращает параллельную сборку тяжёлых `.xlsx`-отчётов;
  - `NET_LOCK` — защищает 2–3-секундный кэш сетевых адаптеров (`NET_INFO`).
- **Атомарный бэкап (`backup_db`):** использует нативный SQLite Online Backup API (`src.backup(dst)`) во временный файл `.tmp.<pid>.<tid>`, проверяет его через `PRAGMA integrity_check == 'ok'` и атомарно перемещает через `os.replace`.
- **Ротация и зеркалирование:**
  - локально в `data/backup/` хранится до 30 суточных (`tmr-YYYYMMDD.sqlite`), 20 ручных (`tmr-manual-*`) и 10 предвосстановительных (`tmr-prerestore-*`) копий;
  - фоновый поток `_backup_loop` проверяет раз в час наступление новых суток;
  - при наличии `CONFIG['backup_dir']` проверенный файл зеркалируется во внешнюю папку (`_mirror_backup_to_external`), ошибки внешней ФС фиксируются в `EXT_BACKUP_STATUS`, но не срывают основной бэкап.

---

## 5. Протокол синхронизации и офлайн-модель

### Поток синхронизации (`Store` ↔ `server.py`)

```mermaid
sequenceDiagram
    participant UI as "UI (views.js)"
    participant Store as "Store (IndexedDB + outbox)"
    participant API as "HTTP API (server.py)"
    participant DB as "SQLite (rec + history)"

    UI->>Store: "save(rec) / saveBatch(recs)"
    Store->>Store: "Сразу tmr.p.<id> в localStorage; в фоне — IndexedDB"
    Store->>Store: "syncSoon() (debounce 700 ms)"
    Store->>API: "POST /api/push {records с rev, dbId, epoch}"
    API->>DB: "BEGIN IMMEDIATE: проверка dbId/epoch"
    API->>DB: "rev устарел — слияние по полям; старая версия -> history; новая -> rec (rev = ++server_seq)"
    DB-->>API: "new rev"
    API-->>Store: "200 OK {ok, rev, dbId, epoch, saved[id, rev, data при слиянии]}"
    Store->>Store: "Удалить tmr.p.<id>; взять объединённую запись"
    Store->>API: "GET /api/sync?since=tmr.rev"
    API-->>Store: "{records[], rev, dbId, epoch}"
    Store->>Store: "Пропустить id из outbox; обновить локальный recs"
    Store-->>UI: "onRemoteCallback() (если нет активного ввода)"
```

### Обработка конфликтов и откатов базы

- **Конкурентная правка (трёхстороннее слияние, `v2.3.4`, [app/srv/merge.py](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/srv/merge.py)):** запись уходит с `rev`, с которой форму открыли. Если на сервере уже новее, сравниваются три версии — исходная (из `history`), серверная и присланная: поле, которое клиент не менял, остаётся серверным. Связанные поля (`FIELD_GROUPS`: поголовье и его источник, раздача, миксер, остатки) берутся целиком из одной версии, списки справочников объединяются по именам. Одно и то же поле изменили оба — остаётся присланное последним, вытесненная версия лежит в `history` с `replaced_at`, её можно вернуть. Повторно присланная уже принятая правка ничего не меняет. Две независимо созданные ведомости за одни сутки по группе сводятся в одну. `kepler_day` не сливается — это снимок целиком.
- **Защита неотправленных правок:** `applySyncResponse()` никогда не перезаписывает запись, чей `id` ещё находится в локальном `state.outbox`.
- **Защита от рассинхронизации после восстановления бэкапа (`dbId` / `epoch`):**
  - клиент передаёт в `/api/push` известные ему `dbId` и `epoch`; при несовпадении сервер отвечает `409 Conflict`;
  - в этом случае (или при смене `dbId`/`epoch` в ответе `/api/sync`) клиент вызывает `resetAndFullPull()` — очищает локальный кэш `recs`, сбрасывает `rev = 0`, **сохраняет неотправленный `outbox`** и заново вытягивает актуальное состояние базы.

### Офлайн-поведение и защита от устаревшего кэша

- **Автономность открытой вкладки в поле:** при потере Wi-Fi правка сразу пишется в `localStorage` отдельным ключом `tmr.p.<id>` (не пропадает при закрытии вкладки, вторая вкладка её не затирает), копия базы — в `IndexedDB`, одной транзакцией с номером последней ревизии. Правки закрытой вкладки отправляет любая открытая. Очередь уходит пакетами по 200 записей (предел сервера `MAX_RECORDS_PER_PUSH = 2000`) при возврате в сеть: раз в 20 с и по событию `online`. Запрос без ответа прерывается через 30 с (обмен — до 60–180 с, Kepler и обновление — дольше), и синхронизация продолжается.
- **Защита незавершённого обхода группы (`v2.1.1`):** в экране `viewWalk` каждый клик по счётчику жвачки или баллов навоза сохраняет незавершённую форму в `localStorage` под ключом `tmr.walkDraft` с отметкой времени; при случайной перезагрузке или пробуждении вкладки появляется баннер восстановления. Дополнительно в `style.css` выставлено `overscroll-behavior-y: contain`, отключающее случайный pull-to-refresh на мобильных экранах.
- **Ограничение plain HTTP для Service Worker:** файл [app/static/sw.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/sw.js) присутствует, но современные мобильные браузеры регистрируют Service Worker только на `https://` или `localhost`. При заходе с телефона по LAN IP (`http://192.168.x.x:8090`) SW неактивен, поэтому закрытие вкладки в коровнике без сети не позволит открыть страницу заново — эту роль закрывает сохранение уже открытой вкладки и `tmr.walkDraft`.
- **Контроль версий статики и сервера (`v2.1+`):**
  - `index.html` отдаётся с `Cache-Control: no-store`; сервер вписывает в него хэши содержимого (`app.js?v=<sha256>`), и такие файлы браузер хранит год (`immutable`), а без верного хэша — `no-store`;
  - `Store` сверяет `NEED_SERVER` с `/api/info.version` и при расхождении переводит индикатор статуса в предупреждение «Перезапустите приложение».

---

## 6. Контракт HTTP API и валидация

### Эндпоинты сервера

| Метод и путь | Назначение | Ключевые параметры / тело |
|---|---|---|
| `GET /api/info` | Метаданные сервера и сетевые адреса | `?refresh=1` — перечитать Win32-адаптеры; отдаёт `version`, `telegram`, `kepler`, `dbId`, `epoch`, `port`, `addrs[]`, `vpn` |
| `GET /api/sync` | Инкрементальная загрузка изменений | `?since=<int>` (`rev`) → `{records, rev, dbId, epoch}` |
| `POST /api/push` | Пакетная отправка локальных записей | `{records[≤2000], dbId, epoch}` → `{ok, rev, dbId, epoch}` или `409` |
| `GET /api/history` | Архив прошлых ревизий документа | `?id=<rid>` → список версий из `history` |
| `GET /api/trash` | Мягко удалённые записи (`deleted = 1`) | — |
| `POST /api/restore` | Откат версии или восстановление из корзины | `{id, rev?, author?}` |
| `GET /api/backups` | Список локальных/внешних копий и статус `backup_dir` | — |
| `GET /api/backup/download` | Скачать файл бэкапа или живой срез | `?current=1` (через временный `backup()`) или `?name=<safe_name>` |
| `POST /api/backup/create` | Ручное создание копии `tmr-manual-*` | `{}` |
| `POST /api/backup/config` | Настройка `backup_dir` в `config.json` | `{backupDir}` |
| `POST /api/backup/restore` | Восстановление БД из бэкапа (с предбэкапом и ростом `epoch`) | `{name}` |
| `GET /api/kepler/config` | Публичная конфигурация Kepler (`configured`, `url`, `tokenMask`) | Секретный токен никогда не отдаётся клиенту |
| `POST /api/kepler/config` | Сохранение / сброс `url` и `token` в `config.json` | `{url, token?, clear?}` |
| `GET /api/kepler/groups` | Прокси списка кормовых групп из Kepler | Запрос к `feeding-references/groups` |
| `GET /api/kepler/unloads` | Агрегированные суточные раздачи по группам | `?date=YYYY-MM-DD` |
| `GET \| POST /api/export` | Сборка `.xlsx` (со всеми формулами или фильтром) | `?from=...&to=...` / `{dateFrom, dateTo, sections, groups}` |
| `POST /api/telegram` | Отправка PNG-карточки отчёта и подписи в чат | `{text, png}` (base64 data URL) |

### Граничная валидация данных (`validate_record`)

- Лимит тела запроса: `MAX_BODY = 8 * 1024 * 1024` байт, `SOCKET_TIMEOUT = 60` сек.
- Строгий JSON: `json.loads(..., parse_constant=_reject_json_constant)` и `json.dumps(..., allow_nan=False)` полностью отвергают `NaN`, `Infinity`, `-Infinity`.
- Идентификаторы проверяются по `ID_RE = ^[A-Za-z0-9._-]{1,80}$`, даты — по `DATE_RE = ^\d{4}-\d{2}-\d{2}$` и календарной валидности `datetime.date`.
- Внутри `validate_record()` каждая из 6 сущностей проверяется по диапазонам: число сит (4 для корма, 3 для навоза), положительные навески, процент СВ `[0, 100]`, допустимые стадии `VALID_STAGES`, валидность настроек (`groupTypes`, `mixerSpecs` с `volumeM3` в `(0, 500]`, `keplerGroups` с `keplerId`, `keplerName`, `localGroup`, `enabled`). Любое нарушение возвращает `422 Unprocessable Entity` с человекочитаемым текстом `HttpError`.

---

## 7. Архитектура фронтенда и расчётного ядра

### Модульный конвейер в браузере

Скрипты загружаются в [index.html](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/index.html) строго в порядке зависимостей через IIFE и глобальные пространства имён:

```text
core.js (TMR) ──▶ charts.js (Charts) ──▶ store.js (Store) ──▶ ui.js (UI) ──▶ views-common.js + views-*.js (Views) ──▶ app.js (Router)
```

Отказ от транспиляторов и фреймворков обусловлен эксплуатацией: весь фронтенд редактируется и отлаживается напрямую, запускается за доли секунды и помещается в `static/` объёмом ~300 КБ без сторонних зависимостей.

### Предметное ядро (`app/static/core.js`)

Ключевые подсистемы расчётов:
- **Ситовой анализ и однородность:** `sampleCalc`, `batchCalc`, `dgm` / `sgm` по стандарту ASABE S424.1, коэффициент вариации `CV` по ситу 8 мм и сумме `4 мм + поддон` (цель ≤ 2,5 %, рабочий предел ≤ 5 %), `pef`, `pef8`, `peNDF`, индекс сортировки `sortIdx` (с отсечкой `≥ 0`).
- **Вместимость миксеров (`mixerFillCalc`):** по объёму бункера `mixerSpecs[mixer].volumeM3` и массе загрузки рассчитывает насыпную плотность корма `кг/м³` и `кг СВ/м³` с классификацией `< 100 кг/м³` (малый замес), `100–360` (рабочая зона), `> 360` (перегруз бункера).
- **Возрастные группы и молодняк:** `GROUP_TYPES` включает 4 взрослые стадии (`fresh`, `lact`, `dry1`, `dry2`) и 4 категории молодняка (`heif_3_6`, `heif_6_9`, `heif_9_12`, `heif_12`). `HEIFER_TMR_NORMS` задаёт отдельные целевые профили сит TMR, остатков, жвачки и балла навоза; функция `groupTypeFor()` также умеет автоматически определять категорию по скобочным возрастным диапазонам в названиях групп Kepler (например, `(3-4)`, `(6-12)`, `(18-21)`), не путая «Нетели перед отёлом» (`dry1`).
- **Контроль СВ кормов (`dmCalc`):** рассчитывает среднее СВ повторностей с вычетом тары и проверкой разброса ≤ 2 п.п.; сравнивает текущий замер с целевым `rationDm` («СВ в рационе (Kepler), %») и при расхождении `>|2|` п.п. формирует сигнал на обновление СВ в Kepler (без расчёта ручной поправки навески миксера, удалённого из UI в `v2.1.1`).
- **Межзвенный синтез (`groupInsights`):** связывает по одной группе 4 звена («Просев на столе → Потребление и остатки → Обход группы → Промывка навоза»), учитывает лаг переваривания (`lagDays = 3` дня) и отсекает устаревшие звенья старше 14 дней.
- **Kepler-матчинг:** `isKeplerWarehouseName()` фильтрует складские смеси (`/склад/i`), а `matchKeplerGroupToLocal()` сопоставляет группы по нормализованным именам.

### Управление состоянием и каскадные операции (`store.js` и `app.js`)

- Вся работа с настройками проходит через `settings()` (слияние `TMR.defaults()` с сохранённой записью `settings` и нормализацией старых форматов).
- Безопасное переименование (`renameGroup`, `renameFeed`, `renameMixer`) проходит по всем историческим записям всех затронутых типов (`session`, `intake`, `dm`, `walk`, `manure`, а также `groupTypes`, `keplerGroups`, `mixerSpecs`) и фиксируется атомарной пачкой через `saveBatch()`, сохраняя полную целостность ссылок и прошлых версий в серверной `history`.
- Маршрутизатор [app/static/app.js](file:///c:/Users/EVG/Documents/Ai/Penn_gemini/app/static/app.js) перед сменой экрана вызывает `V.flushEdit()` для досохранения незавершённых форм просева и ставит флаг защиты `pendingRemoteRender`: если фоновый `sync()` принёс обновления с другого устройства, пока пользователь печатает в форме, интерфейс не сбрасывает фокус и поля ввода, а перерисовывается после выхода из формы.

---

## 8. Подсистемы и интеграции

### Интеграция с Kepler External API v1 (паттерн BFF)

Взаимодействие с внешней системой учёта кормления **Kepler** (`https://farm.gstar.su`) реализовано строго через сервер (Backend-for-Frontend) по трём причинам:
1. Bearer-токен хранится только на сервере в `config.json` (при настройке через UI в браузер возвращается только маска `tokenMask`).
2. Обход браузерных ограничений CORS при обращении к внешнему домену.
3. Предварительная агрегация и фильтрация курсорных ответов на Python.

Технические особенности клиента в `app/server.py`:
- Запросы идут с префиксом `/api/external/v1/` к двум ресурсам: `feeding-references/groups` (именно справочник кормовых групп, а не `/groups`) и `unloads` с курсорной пагинацией (`per_page=200`, цикл по `meta.has_more` и `meta.next_cursor`, предохранитель до 30 страниц).
- Поле `occurred_at` в Kepler содержит местное время фермы с буквальным суффиксом `Z` — сервер извлекает дату простым срезом `occ[:10]` и время `occ[11:16]` **без конвертации часового пояса**, исключая смещение на границе суток.
- В UI (`viewIntake` → режим «Суточная ведомость») реализовано неразрушающее слияние: повторное нажатие «Подтянуть раздачи из Kepler» обновляет `fedKg` и справочные поля, не затирая уже введённые оператором `Остатки, кг`, `СВ` и ручное поголовье.

### Экспорт и импорт Excel (`build_journal.py`)

- В отличие от простых выгрузок статических значений, `build_journal.py` генерирует полноценную книгу Excel (`xlsxwriter`) с живыми формулами пересчёта на 120 групп, всеми сводными листами (включая «СВ кормов» и «Обход группы») и конструктором фильтрации (даты, разделы, группы).
- В `app/build_journal.py` поддерживается идентичная копия корневого файла для упаковки в `--onefile`-сборку PyInstaller; расхождение между копиями автоматически ловит автотест `test_server.py`.
- Импорт `--import` работает через `openpyxl` идемпотентно: генерирует детерминированные идентификаторы записей через `_import_id()`, что позволяет безопасно перезапускать импорт без дублирования строк.

### Windows Desktop оболочка и одноэкземплярность (`tray.py`, `server.py`)

- **Разделение путей при упаковке (`FROZEN`):** статика и вендоры читаются из временной директории распаковки `BUNDLE` (`sys._MEIPASS`), а пользовательская БД `data/tmr.sqlite`, логи (`data/server.log`) и `config.json` — всегда из директории рядом с `TMR.exe` (`ROOT`/`DATA`).
- **Блокировка дубликатов (`acquire_db_lock`):** поверх файла БД создаётся именованный Win32-мьютекс по SHA-256 хешу канонического пути `DB_PATH` (на POSIX — `fcntl.flock` по `.lock`-файлу).
- **Умный повторный запуск:** если база уже заблокирована работающим в трее процессом:
  1. новый процесс опрашивает локальные порты через `running_instance_info(port)` (`GET /api/info`);
  2. если версии совпадают — просто открывает браузер с работающим сервером и завершается;
  3. если в трее осталась старая версия (например, после обновления `TMR.exe`) — выводит диалоговое предупреждение с указанием работающей версии и порта и просит сначала закрыть старый экземпляр через трей (**Выход**).
- **Сетевые гарантии:** `Server.allow_reuse_address = False` запрещает двум процессам делить один порт; при занятом/зарезервированном Hyper-V порте выбирается следующий из списка `[want, 8090, 8080, 18090, 28090, 8091..8099, 0]`.
- **Быстрый опрос сети (`_win32_phone_addresses`):** опрос сетевых интерфейсов выполнен напрямую через `iphlpapi.GetAdaptersAddresses` вместо медленного запуска PowerShell; фильтрует виртуальные адаптеры (Hyper-V, WSL) и распознаёт активные VPN-туннели (`_VPN_DESC_RE`), предупреждая о возможном блокировании локального трафика от телефонов.

---

## 9. Модель безопасности

Модель угроз исходит из **доверенной локальной Wi-Fi сети фермы** (идентификация операторов без паролей для скорости работы в перчатках/в поле), но с **жёсткой защитой от атак через браузеры** (CSRF, DNS rebinding, XSS) при параллельном открытии внешних сайтов на том же компьютере или телефоне:

| Механизм | Реализация в коде | От чего защищает |
|---|---|---|
| **Host Allowlist** | `_is_allowed_host()` в `Handler.check_request_security` | От DNS rebinding: пропускает только `localhost`, `127.0.0.1`, `::1`, любые IP-литералы, hostname машины и `CONFIG['allowed_hosts']` |
| **CSRF-барьер** | Проверка `Origin == Host`, блокировка `Sec-Fetch-Site: cross-site`, обязательный `Content-Type: application/json` на всех `POST` | От подделки запросов (`POST /api/push`, `/api/backup/restore`, `/api/kepler/config`) с вредоносных сайтов |
| **Заголовки HTTP и CSP** | `CSP_HTML` (`script-src 'self'`, `frame-ancestors 'none'`, `connect-src 'self'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` | От внедрения сторонних скриптов, clickjacking и утечки внутренних путей |
| **XSS-защита в DOM** | Экранирование пользовательских строк через `UI.esc()` во всех шаблонах `views.js` | От выполнения скрипта через имена групп, комментарии или заметки |
| **Изоляция секретов** | Ключи Telegram и Kepler хранятся только в `config.json` (исключён в `.gitignore`), не попадают в SQLite/бэкапы/экспорт; в UI уходит только `tokenMask` | От утечки токенов при передаче базы `tmr.sqlite` или бэкапа |
| **Защита от Path Traversal** | `SAFE_BACKUP_FILE_RE` + проверка `abspath` в `_find_backup_file()` | От чтения произвольных файлов ОС через `/api/backup/download` и `/api/backup/restore` |
| **Excel Formula Injection** | Экранирование ведущих `=`, `+`, `-`, `@` при выгрузке текстовых полей | От выполнения формул Excel при открытии выгруженной книги |

---

## 10. Тестирование и контроль качества

Пирамида проверки перед выпуском каждой версии:

1. **Модульные и Golden-master тесты ядра (`node --test app/tests/core.test.js app/tests/store.test.js`, 69 тестов):**
   - посимвольная сверка расчётов JS-ядра с формулами книги Excel на 15 замесах и 122 строках потребления;
   - проверка эталонов Penn State, Oelberg & Stone (2014), возрастных норм молодняка, вместимости миксеров, `dmCalc`, `walkCalc`, `groupInsights` и сопоставления групп Kepler.
2. **Серверные интеграционные тесты (`python -X utf8 app/tests/test_server.py`, 40 тестов):**
   - подъем реального HTTP-сервера с изолированной SQLite-базой и локальными заглушками Telegram/Kepler;
   - проверка delta-синка, конфликтов `epoch`/`dbId`, истории и корзины, ротации и восстановления бэкапов, фильтрации и сборки Excel, идемпотентности `--import`, идентичности `build_journal.py`, а также CSRF/Host/XSS/JSON-инъекций.
3. **Сквозная браузерная проверка (Desktop + Mobile `320×700`):**
   - проверка в живом браузере сценариев ввода, рендера SVG, отсутствия ошибок консоли и сохранности `tmr.walkDraft` при перезагрузке.
4. **Статический аудит (`auditor.py`):**
   - сканирование на утечки секретов, незащищённые файлы и потенциальные уязвимости перед релизом.

---

## 11. Архитектурные компромиссы и пути развития

| Текущий компромисс | Почему принят сейчас | Что потребуется при дальнейшем росте |
|---|---|---|
| **Загрузка 14 `<script>` без бандлера (`views-common.js` + `views-*.js`)** | Выполнено в **v2.1.2**: монолиты `views.js` и `server.py` декомпозированы по модулям (`views-*.js` и `app/srv/*`) без введения транспиляторов и сборщиков | При росте сверх нескольких десятков экранов возможен переход на ES-модули (`type="module"`) |
| **Полная реплика базы в браузере (`IndexedDB`)** | Мгновенный старт и работа без связи; год записей крупной фермы (~12 тыс., 4,5 млн символов) открывается меньше чем за секунду | При архиве за 5+ лет отдавать клиенту скользящее окно последних 24 месяцев с подгрузкой остального по запросу |
| **Слияние по полям без CRDT** | Малое число одновременных пользователей в смене (1–4 чел.); пропасть может только одно и то же поле, изменённое обоими, и оно есть в `history` | Подсветка конфликтов в интерфейсе, если одно поле будут часто править двое |
| **Plain HTTP в LAN (без TLS)** | Самоподписанные сертификаты создают барьер для персонала на телефонах в поле | При необходимости полноценного PWA / Service Worker в коровнике — добавить опциональный локальный HTTPS (локальный CA / reverse proxy) |
| **Отсутствие парольной авторизации и RBAC** | Доверенная локальная сеть фермы, быстрый выбор имени оператора без логина | При вынесении сервера за пределы локальной сети — обязательная аутентификация (сессии/токены) и TLS-терминация |

---

## 12. Отложенные задачи (Бэклог)

- **Альтернативный канал отправки отчётов — собственный сервер Matrix (Element X):** у пользователя уже развёрнут свой Matrix homeserver на офисном ПК со статическим IP. Планируемая реализация: новый модуль `app/srv/matrix.py` (~70 строк на `urllib.request`, без сторонних библиотек, в дополнение к Telegram), настройка в «Настройках» (URL сервера, `room_id`, `access_token` бота в `config.json` с маскированием в UI, кнопка теста/авто-входа `/join`), отправка PNG-карточек и HTML-сводок. Перед внедрением уточнить: нешифрованная приватная комната vs E2EE, тип TLS-сертификата (домен/Let's Encrypt vs самоподписанный по IP) и набор отчётов (просев + при необходимости «СВ кормов» / «Обход группы»).
